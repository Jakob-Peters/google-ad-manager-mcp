import type { IncomingMessage, ServerResponse } from "node:http";
import { canonicalHost } from "./lib/oauth-auth.js";

/**
 * OAuth 2.0 Protected Resource Metadata (RFC 9728).
 *
 * Tells an MCP client (e.g. Claude Desktop) where to obtain authorization for
 * this endpoint. Only served when OAUTH_AUTHORIZATION_SERVER is set; the
 * `resource` is derived from the request host so preview URLs work too.
 */

const AUTHORIZATION_SERVER = process.env.OAUTH_AUTHORIZATION_SERVER;
const SCOPES = (process.env.OAUTH_SCOPES || "read offline_access").split(/\s+/).filter(Boolean);

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Content-Type", "application/json");
  if (!AUTHORIZATION_SERVER) {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found", error_description: "No OAuth authorization server is configured." }));
    return;
  }
  res.statusCode = 200;
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.end(
    JSON.stringify(
      {
        resource: `https://${canonicalHost(req)}/mcp`,
        authorization_servers: [AUTHORIZATION_SERVER],
        bearer_methods_supported: ["header"],
        // must be scopes the authorization server actually supports, or it
        // rejects the client with invalid_scope before reaching this server
        scopes_supported: SCOPES,
      },
      null,
      2,
    ),
  );
}
