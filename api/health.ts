import type { IncomingMessage, ServerResponse } from "node:http";
import { ALL_TOOLS } from "../src/tools/index.js";
import { SERVER_VERSION } from "../src/mcp-factory.js";

/** Unauthenticated liveness probe — reports readiness WITHOUT touching GAM. */
export default function handler(_req: IncomingMessage, res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      status: "ok",
      server: "google-ad-manager-mcp",
      version: SERVER_VERSION,
      tools: ALL_TOOLS.length,
      // config presence only — never the values
      configured: {
        gamCredentials: Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_PRIVATE_KEY),
        networkCode: Boolean(process.env.GOOGLE_AD_MANAGER_NETWORK_CODE),
        auth: Boolean(process.env.MCP_BEARER_TOKEN || process.env.JWT_SECRET),
      },
    }),
  );
}
