// MCP events for replies to send_message conversations.
//
// A Worker only runs while it handles a request, so one event type cannot serve
// both modes: webhooks are sent when the reply email arrives (emit-only), and
// poll reads the stored replies by cursor (check).

import {
  EventsError,
  EventsExtension,
  type WebhookSender,
  type WebhookSubscriptionRecord,
  type WebhookSubscriptionStore,
} from "@modelcontextprotocol/server/ext/events";
import { env as workerEnv } from "cloudflare:workers";
import * as z from "zod/v4";

export const REPLY_EVENT = "message.reply";
export const REPLY_POLL_EVENT = "message.reply.poll";

const env = workerEnv as Env;
const trustedOrigins = (env.WEBHOOK_TRUSTED_ORIGINS ?? "").split(",").filter(Boolean);

// Webhook subscriptions outlive the isolate that created them, so they live in D1.
const MAX_HOOKS_PER_CONVERSATION = 3;
const EXPIRY_GRACE_MS = 60 * 60_000;

const webhookStore: WebhookSubscriptionStore = {
  async get(id) {
    const row = await env.DB.prepare("SELECT record FROM webhook_subscriptions WHERE id = ?")
      .bind(id)
      .first<{ record: string }>();
    return row ? (JSON.parse(row.record) as WebhookSubscriptionRecord) : undefined;
  },
  async put(record) {
    const conversation = String(record.arguments.conversation ?? "");
    const now = Date.now();
    const [, others] = await env.DB.batch<{ n: number }>([
      env.DB.prepare("DELETE FROM webhook_subscriptions WHERE expires_at < ?").bind(
        now - EXPIRY_GRACE_MS,
      ),
      env.DB.prepare(
        "SELECT count(*) AS n FROM webhook_subscriptions WHERE conversation = ? AND id != ? AND expires_at > ?",
      ).bind(conversation, record.id, now),
    ]);
    if ((others.results[0]?.n ?? 0) >= MAX_HOOKS_PER_CONVERSATION) {
      throw new EventsError("resourceExhausted", "Too many webhooks for this conversation", {
        limit: "subscriptions",
        max: MAX_HOOKS_PER_CONVERSATION,
      });
    }
    await env.DB.prepare(
      "INSERT OR REPLACE INTO webhook_subscriptions (id, name, conversation, expires_at, record) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(record.id, record.name, conversation, record.expiresAt, JSON.stringify(record))
      .run();
  },
  async delete(id) {
    const result = await env.DB.prepare("DELETE FROM webhook_subscriptions WHERE id = ?")
      .bind(id)
      .run();
    return result.meta.changes > 0;
  },
  async *listByName(name) {
    const { results } = await env.DB.prepare(
      "SELECT record FROM webhook_subscriptions WHERE name = ? AND expires_at > ?",
    )
      .bind(name, Date.now() - EXPIRY_GRACE_MS)
      .all<{ record: string }>();
    for (const row of results) yield JSON.parse(row.record) as WebhookSubscriptionRecord;
  },
};

const MAX_RESPONSE_BYTES = 4096;
// Never a subscriber's endpoint: address literals, local names and this site itself.
const REFUSED_HOST = /^[\d.]+$|[[\]:]|\.$|\.(local|localhost|internal)$|(^|\.)mattzcarey\.com$/;

// Reads at most MAX_RESPONSE_BYTES, so a receiver cannot fill the isolate's memory.
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (size < MAX_RESPONSE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value.subarray(0, MAX_RESPONSE_BYTES - size), {
      stream: true,
    });
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return text;
}

const webhookSender: WebhookSender = async ({ url, headers, body, trusted, signal }) => {
  const { hostname } = new URL(url);
  if (!trusted && (!hostname.includes(".") || REFUSED_HOST.test(hostname))) {
    return { error: "connection_refused" };
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    return { status: response.status, body: await readCapped(response) };
  } catch (err) {
    return {
      error: (err as Error).name === "TimeoutError" ? "timeout" : "connection_refused",
    };
  }
};

export const events = new EventsExtension({
  // A human reply can take days, and only a client refresh extends the grant.
  webhookTtlMs: 7 * 24 * 60 * 60_000,
  webhookSender,
  webhookStore,
  // The server is open, against SEP-3415's rule for webhooks: the conversation id scopes a subscription.
  getPrincipal: () => "public",
  // Three 5 s attempts and these waits fit the waitUntil budget of the request that emitted.
  webhookRetryDelaysMs: [1000, 3000],
  trustedOrigins,
});

async function conversationId(conversation: string): Promise<number> {
  const original = await env.DB.prepare("SELECT id FROM messages WHERE token = ?")
    .bind(conversation)
    .first<{ id: number }>();
  if (!original) throw new EventsError("notFound", "Unknown conversation");
  return original.id;
}

// Strict, and checked against the database, so only a real conversation reaches endpoint verification.
const inputSchema = z.strictObject({
  conversation: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .refine(
      (c) =>
        conversationId(c).then(
          () => true,
          () => false,
        ),
      "Unknown conversation",
    )
    .describe("The conversation id returned by send_message."),
});
const payloadSchema = z.object({ conversation: z.string(), reply: z.string() });

const replies = events.registerEvent(REPLY_EVENT, {
  emitOnly: true,
  description:
    "Matt replied to a message sent with send_message. Delivered to a webhook when his reply arrives.",
  inputSchema,
  payloadSchema,
  // No buffer survives between requests, so there is nothing to replay or poll.
  replay: false,
  delivery: { poll: false, push: false },
  match: (_ctx, event, { conversation }) => event.data.conversation === conversation,
  onSubscribe: async (_ctx, { conversation }) => {
    await conversationId(conversation);
  },
});

events.registerEvent(REPLY_POLL_EVENT, {
  description: `The same replies as "${REPLY_EVENT}", for clients that poll. Subscribe with cursor "0" to include replies already made.`,
  inputSchema,
  payloadSchema,
  delivery: { push: false, webhook: false },
  // Refusing here releases the poll lease an unknown conversation would otherwise hold.
  onSubscribe: async (_ctx, { conversation }) => {
    await conversationId(conversation);
  },
  check: async (ctx, { conversation }, cursor) => {
    const id = await conversationId(conversation);

    if (cursor === null) {
      const last = await env.DB.prepare(
        "SELECT coalesce(max(id), 0) AS id FROM replies WHERE message_id = ?",
      )
        .bind(id)
        .first<{ id: number }>();
      return { events: [], cursor: String(last?.id ?? 0) };
    }

    const limit = ctx.maxEvents ?? 100;
    const { results } = await env.DB.prepare(
      "SELECT id, created_at, body FROM replies WHERE message_id = ? AND id > ? ORDER BY id LIMIT ?",
    )
      .bind(id, Number(cursor) || 0, limit + 1)
      .all<{ id: number; created_at: string; body: string }>();
    const page = results.slice(0, limit);
    return {
      events: page.map((r) => ({
        eventId: `reply-${r.id}`,
        timestamp: r.created_at,
        data: { conversation, reply: r.body },
      })),
      cursor: page.length ? String(page[page.length - 1].id) : cursor,
      hasMore: results.length > limit,
    };
  },
});

/** Sends a stored reply to the conversation's webhook subscribers. */
export function emitReply(replyId: number, conversation: string, reply: string): Promise<void> {
  return replies.emit({
    eventId: `reply-${replyId}`,
    data: { conversation, reply },
  });
}

/** Keeps the request alive until the webhook work it started has finished. */
export function settleWebhooks(ctx: ExecutionContext): void {
  ctx.waitUntil(events.settled({ signal: AbortSignal.timeout(25_000) }).catch(() => {}));
}
