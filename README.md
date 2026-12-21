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

```bash
pnpm wrangler d1 migrations apply DB --remote   # after adding a migration
pnpm wrangler secret put NOTIFY_EMAIL           # a verified destination address
```
