import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG_DIR } from "./config.js";
import { registerTools } from "./tools/registry.js";
import { ALL_TOOLS } from "./tools/index.js";
import { WRITE_TOOLS } from "./tools/write.js";
import { confirmMode, reportMode, writesEnabled } from "./write/config.js";
import { serverInstructions } from "./instructions.js";
import { PROMPTS } from "./prompts.js";

/**
 * Builds a fully configured MCP server — tools, instructions, prompts and
 * resources — so the stdio entry point (src/server.ts) and the HTTP entry
 * point (api/mcp.ts) expose exactly the same surface.
 */

export const SERVER_NAME = "google-ad-manager-mcp";
export const SERVER_VERSION = "1.2.0";

function catalogResource(file: string): string {
  return readFileSync(join(CATALOG_DIR, file), "utf-8");
}

export function createGamMcpServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(writesEnabled(), { confirm: confirmMode(), report: reportMode() }) },
  );

  // write tools exist only when switched on (GAM_WRITE_ENABLED=true); off, a client never sees them
  registerTools(server, writesEnabled() ? [...ALL_TOOLS, ...WRITE_TOOLS] : ALL_TOOLS);

  for (const prompt of PROMPTS) {
    server.registerPrompt(
      prompt.name,
      { title: prompt.title, description: prompt.description, argsSchema: prompt.argsSchema },
      (args: Record<string, unknown>) => ({
        messages: [
          {
            role: "user" as const,
            content: { type: "text" as const, text: prompt.build(args as Record<string, string | undefined>) },
          },
        ],
      }),
    );
  }

  // Report metadata as readable resources: attaching these beats round-tripping
  // gam_report_metadata when the model is composing a report definition.
  const resources: Array<{ id: string; file: string; title: string; description: string }> = [
    {
      id: "report-dimensions",
      file: "report-dimensions.json",
      title: "Report dimensions",
      description: "Every dimension available to Interactive Reports (exact enum names).",
    },
    {
      id: "report-metrics",
      file: "report-metrics.json",
      title: "Report metrics",
      description: "Every metric available to Interactive Reports (exact enum names).",
    },
    {
      id: "report-date-ranges",
      file: "report-date-ranges.json",
      title: "Report date ranges",
      description: "Relative date-range enums accepted by reports.",
    },
  ];
  for (const r of resources) {
    server.registerResource(
      r.id,
      `gam://catalog/${r.id}`,
      { title: r.title, description: r.description, mimeType: "application/json" },
      async (uri: URL) => ({
        contents: [{ uri: uri.href, mimeType: "application/json", text: catalogResource(r.file) }],
      }),
    );
  }

  return server;
}
