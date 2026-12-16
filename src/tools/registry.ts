import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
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

/** The `network_code` input every tool takes; resolveNetwork() reads it. */
export const networkCodeInput = z
  .string()
  .optional()
  .describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed.");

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

/** How long the user has to answer the confirmation dialog (the SDK's default, 60 s, is too short to read a diff). */
const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

async function confirmWithUser(server: McpServer, message: string, signal?: AbortSignal): Promise<boolean> {
  if (!server.server.getClientCapabilities()?.elicitation) {
    throw new Error(
      "This client cannot ask you to confirm (no MCP elicitation support), so writes are refused. Use a client that supports elicitation.",
    );
  }
  let result;
  try {
    result = await server.server.elicitInput(
      {
        message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Apply these changes to Google Ad Manager?" } },
          required: ["confirm"],
        },
      },
      // the client cancelling the tool call cancels the dialog too: a late "yes" can never apply unseen
      { timeout: CONFIRM_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
  } catch (error) {
    const why = signal?.aborted ? "the client stopped waiting" : /timed out/i.test(String(error)) ? `no answer within ${CONFIRM_TIMEOUT_MS / 60000} minutes` : String(error instanceof Error ? error.message : error);
    throw new Error(`Not applied: the confirmation was not answered (${why}). Nothing was sent to GAM; the plan is unchanged and can be applied again until it expires.`);
  }
  // answered after the client gave up: refuse, so nothing changes without the chat seeing it
  if (signal?.aborted) throw new Error("Not applied: the client stopped waiting before the confirmation came back. Nothing was sent to GAM.");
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
        // strict: a misspelled `where` must fail, not return unfiltered network-wide data
        inputSchema: z.strictObject(tool.inputSchema),
        annotations: annotationsFor(tool),
        _meta: metaFor(tool),
      },
      async (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) => {
        const startedAt = Date.now();
        try {
          const result = await tool.handler(args ?? {}, { confirm: (message) => confirmWithUser(server, message, extra?.signal) });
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
