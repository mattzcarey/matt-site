// The email half of a send_message conversation, received through Email Routing:
// Matt's replies go to the sender, whose own email replies then reach Matt directly.

import PostalMime from "postal-mime";
import { emitReply, settleWebhooks } from "./events";

export const FROM_ADDRESS = "hello@mcp.mattzcarey.com";
const TOKEN_RE = /\+([0-9a-f]{32})@/;

/** The Reply-To that routes a reply back to its conversation. */
export function replyAddress(env: Env, token: string): string | undefined {
  const [local, domain] = (env.REPLY_ADDRESS ?? "").split("@");
  return local && domain ? `${local}+${token}@${domain}` : undefined;
}

/** The reply without the quoted original that mail clients append below it. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // Cut at the attribution line or separator that introduces the quoted original.
  let end = lines.findIndex(
    (line, i) =>
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(line.trim()) ||
      /^_{10,}$/.test(line.trim()) ||
      (/^From:\s/.test(line) && lines.slice(i + 1, i + 5).some((l) => /^(Sent|Date):\s/.test(l))) ||
      // "On <date>, <name> wrote:", which clients may wrap onto a second line.
      (/^On .+/.test(line) &&
        /wrote:\s*$/.test(/wrote:\s*$/.test(line) ? line : (lines[i + 1] ?? ""))),
  );
  if (end === -1) end = lines.length;
  // Drop a trailing quote block, keeping quotes that are answered inline.
  while (end > 0 && (lines[end - 1].startsWith(">") || !lines[end - 1].trim())) end--;
  return lines.slice(0, end).join("\n").trim();
}

function sameAddress(a: string | undefined, b: string): boolean {
  return a?.trim().toLowerCase() === b.trim().toLowerCase();
}

export async function handleReply(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const token = TOKEN_RE.exec(message.to.toLowerCase())?.[1];
  const original = token
    ? await env.DB.prepare("SELECT id, email FROM messages WHERE token = ?")
        .bind(token)
        .first<{ id: number; email: string }>()
    : null;
  if (!token || !original) {
    message.setReject("Address does not exist");
    return;
  }

  const parsed = await PostalMime.parse(message.raw);
  const headerFrom = parsed.from?.address;
  const fromOwner =
    sameAddress(message.from, env.NOTIFY_EMAIL) && sameAddress(headerFrom, env.NOTIFY_EMAIL);
  const fromSender =
    sameAddress(message.from, original.email) && sameAddress(headerFrom, original.email);
  // Email Routing prepends its own Authentication-Results; later ones came with the message.
  const auth = (message.headers.get("authentication-results") ?? "").split(/,\s*(?=[\w.-]+;)/)[0];
  const authenticated = /^\s*mx\.cloudflare\.net;/i.test(auth) && /\bdmarc=pass\b/i.test(auth);
  if ((!fromOwner && !fromSender) || !authenticated) {
    message.setReject("Address does not exist");
    return;
  }
  // Auto-replies and bounces end here, so the two sides cannot loop.
  const autoSubmitted = message.headers.get("auto-submitted");
  if (autoSubmitted && autoSubmitted.toLowerCase() !== "no") return;

  const raw = (parsed.text ?? "").trim();
  const body = (stripQuoted(raw) || raw).replaceAll(env.NOTIFY_EMAIL, "Matt").slice(0, 10_000);
  if (!body) {
    message.setReject("Empty message");
    return;
  }
  const subject = (parsed.subject ?? "Message via mattzcarey.com").slice(0, 200);

  try {
    if (fromOwner) {
      // A redelivery of the same email is stored and forwarded once.
      const stored = await env.DB.prepare(
        "INSERT OR IGNORE INTO replies (message_id, body, email_id) VALUES (?, ?, ?)",
      )
        .bind(original.id, body, parsed.messageId ?? null)
        .run();
      if (!stored.meta.changes) return;
      await emitReply(stored.meta.last_row_id, token, body);
      settleWebhooks(ctx);
      await env.EMAIL.send({
        from: { email: FROM_ADDRESS, name: "Matt Carey" },
        to: original.email,
        subject,
        text: `${body}\n`,
        // Straight to Matt: the relay only accepts the address the sender gave, which bounces others.
        replyTo: env.NOTIFY_EMAIL,
      });
    } else {
      await env.EMAIL.send({
        from: { email: FROM_ADDRESS, name: "mattzcarey.com MCP" },
        to: env.NOTIFY_EMAIL,
        subject,
        text: `From: ${original.email}\n\n${body}\n`,
        replyTo: message.to,
      });
    }
  } catch (err) {
    console.error("reply: forwarding failed", err);
    if (!fromOwner) return;
    try {
      await env.EMAIL.send({
        from: { email: FROM_ADDRESS, name: "mattzcarey.com MCP" },
        to: env.NOTIFY_EMAIL,
        subject: "Your reply could not be emailed on to the sender",
        text: `Your reply was saved and is available to the sender's agent, but emailing it to ${original.email} failed. Write to them directly if it matters.\n`,
      });
    } catch (noticeErr) {
      console.error("reply: failure notice failed", noticeErr);
    }
  }
}
