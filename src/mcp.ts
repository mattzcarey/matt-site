// MCP server for mattzcarey.com, served at /mcp.

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { env as workerEnv } from "cloudflare:workers";
import * as z from "zod/v4";
import { SITE_URL, homeMd, projectsMd, workMd } from "./lib/md-pages";
import { FROM_ADDRESS, replyAddress } from "./reply";

export const MCP_PATH = "/mcp";
// Past this many notification emails in a day, messages are stored only.
const DAILY_EMAIL_CAP = 50;
const REPLY_EVENT = "message.reply";

// One extension serves every per-request server, so it reads bindings from the module-level env.
const events = new EventsExtension();

async function conversationId(conversation: string): Promise<number> {
  const original = await (workerEnv as Env).DB.prepare("SELECT id FROM messages WHERE token = ?")
    .bind(conversation)
    .first<{ id: number }>();
  if (!original) throw new EventsError("notFound", "Unknown conversation");
  return original.id;
}

events.registerEvent(REPLY_EVENT, {
  description:
    'Matt replied to a message sent with send_message. Subscribe with cursor "0" to include replies already made.',
  inputSchema: z.object({
    conversation: z.string().describe("The conversation id returned by send_message."),
  }),
  payloadSchema: z.object({ reply: z.string() }),
  // Poll only: a Worker request is too short-lived to hold a push stream open for a reply.
  delivery: { push: false },
  // Refusing here releases the poll lease an unknown conversation would otherwise hold.
  onSubscribe: async (_ctx, { conversation }) => {
    await conversationId(conversation);
  },
  check: async (ctx, { conversation }, cursor) => {
    const id = await conversationId(conversation);
    const db = (workerEnv as Env).DB;

    if (cursor === null) {
      const last = await db
        .prepare("SELECT coalesce(max(id), 0) AS id FROM replies WHERE message_id = ?")
        .bind(id)
        .first<{ id: number }>();
      return { events: [], cursor: String(last?.id ?? 0) };
    }

    const limit = ctx.maxEvents ?? 100;
    const { results } = await db
      .prepare(
        "SELECT id, created_at, body FROM replies WHERE message_id = ? AND id > ? ORDER BY id LIMIT ?",
      )
      .bind(id, Number(cursor) || 0, limit + 1)
      .all<{ id: number; created_at: string; body: string }>();
    const page = results.slice(0, limit);
    return {
      events: page.map((r) => ({
        eventId: `reply-${r.id}`,
        timestamp: r.created_at,
        data: { reply: r.body },
      })),
      cursor: page.length ? String(page[page.length - 1].id) : cursor,
      hasMore: results.length > limit,
    };
  },
});

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function buildServer(env: Env, request?: Request): McpServer {
  const server = new McpServer(
    { name: "mattzcarey.com", version: "1.0.0" },
    { extensions: [events] },
  );

  server.registerTool(
    "about_me",
    {
      title: "About Matt Carey",
      description:
        "Who Matt Carey is: what he works on now, his work history, projects and where to find him online.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => ({
      content: [
        {
          type: "text",
          text: [homeMd(), workMd(), projectsMd(), `Blog: ${SITE_URL}/blog.md`].join("\n"),
        },
      ],
    }),
  );

  server.registerTool(
    "send_message",
    {
      title: "Send Matt a message",
      description: `Send a message to Matt Carey. It lands in his inbox and he replies by email to the address given. The result may carry a conversation id for the "${REPLY_EVENT}" event.`,
      inputSchema: z.object({
        message: z.string().trim().min(1).max(4000).describe("The message for Matt."),
        email: z.email().max(320).describe("The sender's email address, where Matt will reply."),
        name: z.string().trim().max(200).optional().describe("Who the message is from."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ message, email, name }) => {
      const ip = request?.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.MESSAGE_LIMIT.limit({ key: ip });
      if (!success) {
        return {
          isError: true,
          content: [{ type: "text", text: "Too many messages, try again in a minute." }],
        };
      }

      // Store and notify independently, so one failing backend does not drop the message.
      const token = crypto.randomUUID().replaceAll("-", "");
      const replyTo = replyAddress(env, token);
      let id: number | undefined;
      let underCap = true;
      try {
        const row = await env.DB.prepare(
          "INSERT INTO messages (name, email, message, user_agent, token) VALUES (?, ?, ?, ?, ?) RETURNING id",
        )
          .bind(
            name || null,
            email,
            message,
            request?.headers.get("user-agent")?.slice(0, 500) ?? null,
            token,
          )
          .first<{ id: number }>();
        id = row?.id;
        const sent = await env.DB.prepare(
          "SELECT count(*) AS n FROM messages WHERE emailed = 1 AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')",
        ).first<{ n: number }>();
        underCap = (sent?.n ?? 0) < DAILY_EMAIL_CAP;
      } catch (err) {
        console.error("send_message: storing the message failed", err);
      }

      let emailed = false;
      if (underCap) {
        try {
          const from = name ? oneLine(name) : "someone";
          await env.EMAIL.send({
            from: { email: FROM_ADDRESS, name: "mattzcarey.com MCP" },
            to: env.NOTIFY_EMAIL,
            subject: `New message from ${from} via mattzcarey.com/mcp`.slice(0, 200),
            text: `From: ${from} <${email}>\n\n${message}\n`,
            replyTo: replyTo ?? email,
          });
          emailed = true;
          if (id !== undefined)
            await env.DB.prepare("UPDATE messages SET emailed = 1 WHERE id = ?").bind(id).run();
        } catch (err) {
          console.error("send_message: email notification failed", err);
        }
      }

      if (id === undefined && !emailed) {
        return {
          isError: true,
          content: [{ type: "text", text: "Could not deliver the message, try again later." }],
        };
      }
      // Replies only come back as events when the message was stored and inbound mail is set up.
      if (id === undefined || !replyTo) {
        return { content: [{ type: "text", text: "Message sent to Matt." }] };
      }
      return {
        content: [
          {
            type: "text",
            text: `Message sent to Matt. Conversation id: ${token}. He replies by email to ${email}; to receive the reply here too, subscribe to the "${REPLY_EVENT}" event with this conversation id and cursor "0".`,
          },
        ],
        structuredContent: { conversation: token, cursor: "0" },
      };
    },
  );

  return server;
}

// Open to browser-based clients: the server is public and uses no cookies.
function withCors(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "POST, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    request.headers.get("access-control-request-headers") ?? "content-type, accept",
  );
  headers.set("access-control-expose-headers", "mcp-protocol-version");
  return new Response(response.body, { status: response.status, headers });
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), request);
  // The factory runs once per request, so the tools can close over env.
  const handler = createMcpHandler((ctx) => buildServer(env, ctx.requestInfo));
  return withCors(await handler.fetch(request), request);
}
