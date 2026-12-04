import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createGamMcpServer } from "../src/mcp-factory.js";
import { authenticate, sendAuthChallenge, canonicalHost } from "./lib/oauth-auth.js";

/**
 * MCP over Streamable HTTP, STATELESS.
 *
 * Stateless (`sessionIdGenerator: undefined`) is mandatory on serverless: a
 * session created in one lambda during `initialize` cannot be recovered by the
 * next request, which lands on a different instance. A fresh server+transport
 * is therefore built per request.
 *
 * Exported as `default` so Vercel invokes it Node-style with
 * (IncomingMessage, ServerResponse) — the shape the SDK transport requires.
 * Named GET/POST exports would be called Web-style with a `Request`, which the
 * transport cannot consume.
 */

export const config = { maxDuration: 300 };

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const auth = await authenticate(req);
  if (!auth.ok) {
    sendAuthChallenge(res, auth, canonicalHost(req), "/mcp");
    return;
  }

  const server = createGamMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("[mcp] request failed", error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
}
