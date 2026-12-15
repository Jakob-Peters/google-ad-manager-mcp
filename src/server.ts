#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { hasCredentials, GAM_SOAP_API_VERSION } from "./config.js";
import { log } from "./log.js";
import { createGamMcpServer } from "./mcp-factory.js";

/**
 * google-ad-manager-mcp — stdio MCP server exposing the Google Ad Manager API as
 * neutral read tools (REST-first, SOAP gap-filler), plus opt-in write tools.
 *
 * Boots and lists tools WITHOUT credentials; GAM access is lazy per tool call.
 */

// same surface as the HTTP entry point (api/mcp.ts) — tools, instructions,
// prompts and resources all come from the shared factory
const server = createGamMcpServer();

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info(
    "server",
    `google-ad-manager-mcp started (SOAP ${GAM_SOAP_API_VERSION}, credentials ${hasCredentials() ? "configured" : "MISSING — tools will return an actionable error"})`,
  );
}

main().catch((error) => {
  log.error("server", "fatal", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
