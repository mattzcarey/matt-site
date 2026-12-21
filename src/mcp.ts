// MCP server for mattzcarey.com, served at /mcp.

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { SITE_URL, homeMd, projectsMd, workMd } from "./lib/md-pages";

export const MCP_PATH = "/mcp";
const FROM = { email: "hello@mcp.mattzcarey.com", name: "mattzcarey.com MCP" };
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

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
        "Send a message to Matt Carey. It lands in his inbox. Include a way to reach the sender in `contact` if they want a reply.",
      inputSchema: z.object({
        message: z.string().trim().min(1).max(4000).describe("The message for Matt."),
        name: z.string().trim().max(200).optional().describe("Who the message is from."),
        contact: z
          .string()
          .trim()
          .max(320)
          .optional()
          .describe("How Matt can reply: an email address, handle or URL."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ message, name, contact }) => {
      const ip = request?.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.MESSAGE_LIMIT.limit({ key: ip });
      if (!success) {
        return {
          isError: true,
          content: [{ type: "text", text: "Too many messages, try again in a minute." }],
        };
      }

      const row = await env.DB.prepare(
        "INSERT INTO messages (name, contact, message, user_agent) VALUES (?, ?, ?, ?) RETURNING id",
      )
        .bind(
          name || null,
          contact || null,
          message,
          request?.headers.get("user-agent")?.slice(0, 500) ?? null,
        )
        .first<{ id: number }>();

      try {
        const from = name ? oneLine(name) : "someone";
        await env.EMAIL.send({
          from: FROM,
          to: env.NOTIFY_EMAIL,
          subject: `New message from ${from} via mattzcarey.com/mcp`.slice(0, 200),
          text: `From: ${from}\nContact: ${contact ? oneLine(contact) : "not given"}\n\n${message}\n`,
          ...(contact && EMAIL_RE.test(contact) ? { replyTo: contact } : {}),
        });
        if (row)
          await env.DB.prepare("UPDATE messages SET emailed = 1 WHERE id = ?").bind(row.id).run();
      } catch (err) {
        // The message is stored either way; the email is only a notification.
        console.error("send_message: email notification failed", err);
      }

      return { content: [{ type: "text", text: "Message sent to Matt." }] };
    },
  );

  return server;
}

export function handleMcp(request: Request, env: Env): Promise<Response> {
  // The factory runs once per request, so the tools can close over env.
  return createMcpHandler((ctx) => buildServer(env, ctx.requestInfo)).fetch(request);
}
