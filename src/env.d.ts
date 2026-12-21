/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

type Runtime = import("@astrojs/cloudflare").Runtime<Env>;

declare namespace App {
  interface Locals extends Runtime {}
}

// Secret: where send_message notifications go.
interface Env {
  NOTIFY_EMAIL: string;
  // Development only: comma-separated origins exempt from the webhook https rule.
  WEBHOOK_TRUSTED_ORIGINS?: string;
}
