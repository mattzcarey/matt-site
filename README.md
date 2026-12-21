# Matt Site

## Getting Started

install dependencies:

```bash
pnpm i
```

run the development server:

```bash
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

deploy to cloudflare workers by pushing to main.

## MCP server

`https://mattzcarey.com/mcp` is served by the same worker (`src/mcp.ts`) with two tools: `about_me` and `send_message`. Messages are stored in the `matt-site` D1 database and emailed to the address in the `NOTIFY_EMAIL` secret.

The server is discoverable: `/.well-known/ai-catalog.json` is an AI Catalog whose one entry points to the MCP Server Card at `/mcp/server-card`.

Replying to that email reaches the worker's `email` handler through the Email Routing rule for `reply@mcp.mattzcarey.com`. The reply is stored, forwarded to the sender's email, and served to their agent as the `message.reply` MCP event, by poll or webhook. One event type serving both needs `checkNow()`, which is not in the published SDK yet, so `vendor/` holds a build of `@modelcontextprotocol/server` from the branch for typescript-sdk issue 3394. Email replies to that forwarded message are relayed back to the owner, whatever address they come from.

```bash
pnpm wrangler d1 migrations apply DB --remote   # after adding a migration
pnpm wrangler secret put NOTIFY_EMAIL           # a verified destination address
```
