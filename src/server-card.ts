// Discovery documents for the MCP server: an AI Catalog and the Server Card it points to.

import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { SITE_URL } from "./lib/md-pages";
import { MCP_PATH, SERVER_VERSION } from "./mcp";

export const CATALOG_PATH = "/.well-known/ai-catalog.json";
export const SERVER_CARD_PATH = `${MCP_PATH}/server-card`;
const CARD_TYPE = "application/mcp-server-card+json";

const card = {
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: "com.mattzcarey/site",
  version: SERVER_VERSION,
  title: "Matt Carey",
  description: "Read about Matt Carey and send him a message.",
  websiteUrl: SITE_URL,
  repository: { url: "https://github.com/mattzcarey/matt-site", source: "github" },
  remotes: [
    {
      type: "streamable-http",
      url: `${SITE_URL}${MCP_PATH}`,
      // The SDK constant lists the initialize-era versions; the handler also serves 2026-07-28.
      supportedProtocolVersions: ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS],
    },
  ],
};

const catalog = {
  specVersion: "1.0",
  entries: [
    {
      identifier: "urn:air:mattzcarey.com:mcp:site",
      type: CARD_TYPE,
      url: `${SITE_URL}${SERVER_CARD_PATH}`,
    },
  ],
};

function json(body: unknown, contentType: string): Response {
  return new Response(JSON.stringify(body, null, 2), {
    headers: {
      "content-type": contentType,
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=3600",
    },
  });
}

/** Answers the two discovery paths, or returns undefined for any other request. */
export function handleDiscovery(request: Request, pathname: string): Response | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  if (pathname === CATALOG_PATH) return json(catalog, "application/ai-catalog+json");
  if (pathname === SERVER_CARD_PATH) return json(card, CARD_TYPE);
  return undefined;
}
