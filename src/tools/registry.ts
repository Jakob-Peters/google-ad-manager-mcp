import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { toolError } from "../gam/errors.js";
import { toolJson } from "../gam/shape.js";
import { log } from "../log.js";
import { annotationsFor, metaFor } from "./groups.js";

/**
 * defineTool pattern (lean):
 * - handlers return plain data; the registry serializes compact JSON
 * - every error is translated to {error: {type, message, hint}} — never a raw throw
 * - the server boots and lists tools without credentials; GAM access happens
 *   lazily inside handlers (missing creds → actionable error payload)
 * - every tool is advertised with MCP `annotations` (title, readOnlyHint, …) and
 *   `_meta["gam/group"]` from src/tools/groups.ts, so MCP clients and
 *   access-control proxies can tell read / reporting / write apart
 */

export interface ToolContext {
  /**
   * Ask the USER (not the model) to confirm, through the client's own dialog
   * (MCP elicitation). Resolves true only on an explicit yes. Throws when the
   * client cannot ask, so a write can never fall back to "assume yes".
   */
  confirm: (message: string) => Promise<boolean>;
}

export interface GamTool<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  description: string;
  inputSchema: Shape;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<Shape extends ZodRawShape>(tool: GamTool<Shape>): GamTool<Shape> {
  return tool;
}

async function confirmWithUser(server: McpServer, message: string): Promise<boolean> {
  if (!server.server.getClientCapabilities()?.elicitation) {
    throw new Error(
      "This client cannot ask you to confirm (no MCP elicitation support), so writes are refused. Use a client that supports elicitation.",
    );
  }
  const result = await server.server.elicitInput({
    message,
    requestedSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", title: "Apply these changes to Google Ad Manager?" } },
      required: ["confirm"],
    },
  });
  return result.action === "accept" && result.content?.confirm === true;
}

export function registerTools(server: McpServer, tools: Array<GamTool<ZodRawShape>>): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate tool name: ${tool.name}`);
    }
    seen.add(tool.name);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: annotationsFor(tool),
        _meta: metaFor(tool),
      },
      async (args: Record<string, unknown>) => {
        const startedAt = Date.now();
        try {
          const result = await tool.handler(args ?? {}, { confirm: (message) => confirmWithUser(server, message) });
          log.info("tool", `${tool.name} ok in ${Date.now() - startedAt}ms`);
          return { content: [{ type: "text" as const, text: toolJson(result ?? null) }] };
        } catch (error) {
          const payload = toolError(error);
          log.warn("tool", `${tool.name} error in ${Date.now() - startedAt}ms`, payload.error.message);
          return { content: [{ type: "text" as const, text: toolJson(payload) }], isError: true };
        }
      },
    );
  }
  log.info("registry", `registered ${tools.length} tools`);
}
