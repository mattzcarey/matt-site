// Matt's email replies to send_message notifications, received through Email Routing.

import PostalMime from "postal-mime";

export const FROM = { email: "hello@mcp.mattzcarey.com", name: "Matt Carey" };
const TOKEN_RE = /\+([0-9a-f]{32})@/;

/** The Reply-To that routes a reply back to its conversation, when inbound mail is set up. */
export function replyAddress(env: Env, token: string): string | undefined {
  const [local, domain] = (env.REPLY_ADDRESS ?? "").split("@");
  return local && domain ? `${local}+${token}@${domain}` : undefined;
}

/** The reply without the quoted original that mail clients append. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const end = lines.findIndex(
    (line, i) =>
      line.startsWith(">") ||
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(line.trim()) ||
      // "On <date>, <name> wrote:", which clients may wrap onto a second line.
      (/^On .+/.test(line) && /wrote:\s*$/.test(`${line} ${lines[i + 1] ?? ""}`)),
  );
  return (end === -1 ? lines : lines.slice(0, end)).join("\n").trim();
}

export async function handleReply(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const token = TOKEN_RE.exec(message.to.toLowerCase())?.[1];
  if (!token || message.from.toLowerCase() !== env.NOTIFY_EMAIL.toLowerCase()) {
    message.setReject("Address does not exist");
    return;
  }
  const original = await env.DB.prepare("SELECT id, email FROM messages WHERE token = ?")
    .bind(token)
    .first<{ id: number; email: string }>();
  if (!original) {
    message.setReject("Unknown conversation");
    return;
  }

  const parsed = await PostalMime.parse(message.raw);
  const body = stripQuoted(parsed.text ?? "").slice(0, 10_000);
  if (!body) {
    message.setReject("Empty reply");
    return;
  }

  await env.DB.prepare("INSERT INTO replies (message_id, body) VALUES (?, ?)")
    .bind(original.id, body)
    .run();

  try {
    await env.EMAIL.send({
      from: FROM,
      to: original.email,
      subject: (parsed.subject ?? "Reply from Matt Carey").slice(0, 200),
      text: `${body}\n`,
      replyTo: message.to,
    });
  } catch (err) {
    console.error("reply: forwarding to the sender failed", err);
    await env.EMAIL.send({
      from: FROM,
      to: env.NOTIFY_EMAIL,
      subject: "Your reply could not be emailed on to the sender",
      text: `Your reply was saved and is available to the sender's agent, but emailing it to ${original.email} failed. Write to them directly if it matters.\n`,
    });
  }
}
