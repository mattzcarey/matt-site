// MCP server for mattzcarey.com, served at /mcp.

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { SITE_URL, homeMd, projectsMd, workMd } from "./lib/md-pages";

export const MCP_PATH = "/mcp";
// Past this many notification emails in a day, messages are stored only.
const DAILY_EMAIL_CAP = 50;
const FROM = { email: "hello@mcp.mattzcarey.com", name: "mattzcarey.com MCP" };

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function buildServer(env: Env, request?: Request): McpServer {
  const server = new McpServer({ name: "mattzcarey.com", version: "1.0.0" });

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
      description:
        "Send a message to Matt Carey. It lands in his inbox and he replies by email to the address given.",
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
      let id: number | undefined;
      let underCap = true;
      try {
        const row = await env.DB.prepare(
          "INSERT INTO messages (name, email, message, user_agent) VALUES (?, ?, ?, ?) RETURNING id",
        )
          .bind(
            name || null,
            email,
            message,
            request?.headers.get("user-agent")?.slice(0, 500) ?? null,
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
            from: FROM,
            to: env.NOTIFY_EMAIL,
            subject: `New message from ${from} via mattzcarey.com/mcp`.slice(0, 200),
            text: `From: ${from} <${email}>\n\n${message}\n`,
            replyTo: email,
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
      return { content: [{ type: "text", text: "Message sent to Matt." }] };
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
