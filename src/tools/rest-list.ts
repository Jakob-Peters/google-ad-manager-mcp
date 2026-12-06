import { z, type ZodRawShape } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll } from "../gam/rest/client.js";
import { page } from "../gam/shape.js";
import { defineTool, type GamTool } from "./registry.js";

/**
 * defineRestListTool — the one place REST list paging is implemented.
 *
 * v1 shipped the same paging bug twice: tools over-fetched `limit + 1` while
 * returning the upstream `nextPageToken` that sits AFTER the discarded row, so
 * exactly one row vanished per page boundary. The invariant is now structural:
 *
 *   - fetch EXACTLY `limit` (never limit + 1) so the token stays positioned
 *     immediately after the last row we actually show
 *   - `hasMore` comes from upstream exhaustion, never from row arithmetic
 *   - client-side filters run AFTER the fetch, so they can drop rows but can
 *     never move the cursor; when one is active `total` is suppressed (it would
 *     describe the unfiltered set) and a paging note is emitted
 */

export interface ListContext {
  networkCode: string;
  args: Record<string, unknown>;
  limit: number;
}

export interface RestListToolSpec<Raw, Row> {
  name: string;
  description: string;
  /** Collection under networks/{code}/ — a string, or derived from args (e.g. a `kind` switch). */
  resource: string | ((ctx: ListContext) => string);
  /** Array key in the REST response (e.g. "browsers"). Defaults to the resource's last path segment. */
  itemsKey?: string | ((ctx: ListContext) => string);
  /** Tool-specific inputs; `limit`, `page_token` and `network_code` are added automatically. */
  inputSchema?: ZodRawShape;
  defaultLimit?: number;
  maxLimit?: number;
  /** AIP-160 filter — build it with cond/and/contains, never by interpolation. */
  filter?: (ctx: ListContext) => string | undefined;
  /** Extra query params (e.g. a $fields mask). */
  params?: (ctx: ListContext) => Record<string, string> | undefined;
  /** AIP-132 orderBy, e.g. "updateTime desc". */
  orderBy?: (ctx: ListContext) => string | undefined;
  /** Shape one raw API record into an output row. */
  row: (raw: Raw, ctx: ListContext) => Row;
  /** Async post-step on the shaped page (e.g. resolve names with one extra call). Never changes row count. */
  enrich?: (rows: Row[], ctx: ListContext) => Promise<Row[]>;
  /** Client-side predicate applied after fetching (for fields the API cannot filter). */
  postFilter?: (row: Row, ctx: ListContext) => boolean;
  /** Whether the client-side filter applies to THIS call (default: always). Totals are only suppressed when it does. */
  postFilterActive?: (ctx: ListContext) => boolean;
  /** Human-readable name of the client-side filter, used in the paging note. */
  postFilterLabel?: string;
  /** Extra top-level fields on the response envelope (cannot overwrite reserved keys). */
  extra?: (rows: Row[], ctx: ListContext) => Record<string, unknown>;
  /**
   * Inputs this call cannot honour (e.g. a `search` on a resource with no
   * displayName). Returning them makes the tool say so instead of silently
   * answering a different question.
   */
  ignoredInputs?: (ctx: ListContext) => string[];
}

export function defineRestListTool<Raw, Row>(spec: RestListToolSpec<Raw, Row>): GamTool<ZodRawShape> {
  const defaultLimit = spec.defaultLimit ?? 50;
  const maxLimit = spec.maxLimit ?? 500;

  return defineTool({
    name: spec.name,
    description: spec.description,
    inputSchema: {
      ...(spec.inputSchema ?? {}),
      limit: z.number().int().min(1).max(maxLimit).optional().describe(`Default ${defaultLimit}.`),
      page_token: z.string().optional().describe("Continue a previous listing."),
      network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
    } as ZodRawShape,
    handler: async (args) => {
      const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
      assertAllowedNetwork(networkCode);
      const limit = (args.limit as number | undefined) ?? defaultLimit;
      const ctx: ListContext = { networkCode, args, limit };

      const resource = typeof spec.resource === "function" ? spec.resource(ctx) : spec.resource;
      const itemsKey =
        typeof spec.itemsKey === "function"
          ? spec.itemsKey(ctx)
          : (spec.itemsKey ?? (resource.split("/").pop() as string));

      const { items, totalSize, exhausted, nextPageToken } = await restListAll<Raw>(
        `networks/${networkCode}/${resource}`,
        networkCode,
        itemsKey,
        {
          filter: spec.filter?.(ctx) || undefined,
          // EXACTLY limit — see the invariant above. Do not "optimize" this to limit + 1.
          maxItems: limit,
          pageToken: args.page_token as string | undefined,
          params: spec.params?.(ctx),
          orderBy: spec.orderBy?.(ctx),
        },
      );

      let rows = items.map((raw) => spec.row(raw, ctx));
      if (spec.enrich) rows = await spec.enrich(rows, ctx);
      const filtering = Boolean(spec.postFilter) && (spec.postFilterActive?.(ctx) ?? true);
      if (filtering) rows = rows.filter((row) => spec.postFilter!(row, ctx));

      const ignored = spec.ignoredInputs?.(ctx) ?? [];
      const notes = [
        ...(filtering && !exhausted
          ? [`${spec.postFilterLabel ?? "filter"} is applied per page — follow next_page_token for the rest of the matches`]
          : []),
        ...(ignored.length > 0
          ? [`this resource does not support ${ignored.join(", ")} — the input was IGNORED, results are unfiltered by it`]
          : []),
      ];

      const extra = spec.extra?.(rows, ctx) ?? {};
      // a spec's own note must survive alongside the envelope's notes, not be overwritten by them
      if (typeof extra.note === "string") notes.unshift(extra.note);
      return {
        networkCode,
        // extra spreads FIRST so a spec can never overwrite the paging envelope
        ...extra,
        ...page(rows, {
          limit,
          // a client-side filter makes the upstream total describe a different set
          total: filtering ? undefined : totalSize,
          hasMore: !exhausted,
        }),
        ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };
    },
  });
}
