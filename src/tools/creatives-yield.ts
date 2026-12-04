import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { soapCall, child, children, num, text, first, soapDateTimeNode } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE, type BindValue } from "../gam/soap/statement.js";
import { moneyFromMicros, page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * J1 gam_find_creatives — search creatives network-wide (SOAP CreativeService;
 * creatives are absent from the REST API).
 * J3 gam_yield_groups — yield groups + their ad sources (SOAP YieldGroupService).
 */

export const findCreativesTool = defineTool({
  name: "gam_find_creatives",
  description:
    "MODE: read-only. UI: **Delivery → Creatives**. Search creatives network-wide: by name substring, advertiser, specific ids, or exact " +
    "size. OUTPUT: creative rows — id, name, type (ImageCreative/ThirdPartyCreative/Html5Creative/…), size, " +
    "advertiser id, standalone preview URL, last modified. " +
    "WHEN TO USE: 'find the creative called X', 'all creatives for advertiser Y', size audits. " +
    "Creatives ON a specific line item (incl. preview-on-page) live on gam_line_item_creatives.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on creative name."),
    advertiser_id: z.string().regex(/^\d+$/).optional(),
    creative_ids: z.array(z.string().regex(/^\d+$/)).max(50).optional(),
    size: z
      .string()
      .regex(/^\d+x\d+$/)
      .optional()
      .describe('Exact creative size, e.g. "970x250".'),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;

    const conditions: string[] = [];
    const values: Record<string, BindValue> = {};
    if (args.search) {
      conditions.push("name LIKE :search");
      values.search = `%${args.search as string}%`;
    }
    if (args.advertiser_id) {
      conditions.push("advertiserId = :advertiserId");
      values.advertiserId = Number(args.advertiser_id);
    }
    if (args.creative_ids && (args.creative_ids as string[]).length > 0) {
      conditions.push(`id IN (${(args.creative_ids as string[]).join(", ")})`);
    }
    if (args.size) {
      const [width, height] = (args.size as string).split("x").map(Number);
      conditions.push("width = :width AND height = :height");
      values.width = width!;
      values.height = height!;
    }

    const result = await soapCall({
      service: "CreativeService",
      method: "getCreativesByStatement",
      bodyXml: `<filterStatement>${statementXml({
        where: conditions.join(" AND ") || undefined,
        orderBy: "id DESC",
        limit: Math.min(limit + 1, MAX_PAGE_SIZE),
        offset,
        values,
      })}</filterStatement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");
    const rows = children(rval, "results").map((r) => {
      const record = r as Record<string, unknown>;
      const attrs = record["$"] as Record<string, string> | undefined;
      const size = first<Record<string, unknown>>(record.size);
      const width = num(size ?? {}, "width");
      const height = num(size ?? {}, "height");
      return {
        id: num(record, "id"),
        name: text(record, "name"),
        type: attrs?.["xsi:type"]?.replace(/^\w+:/, ""),
        size: width !== undefined && height !== undefined ? `${width}x${height}` : undefined,
        advertiserId: num(record, "advertiserId"),
        previewUrl: text(record, "previewUrl"),
        lastModified: soapDateTimeNode(first(record.lastModifiedDateTime)),
      };
    });
    return { networkCode, ...page(rows, { limit, offset, total }) };
  },
});

export const yieldGroupsTool = defineTool({
  name: "gam_yield_groups",
  description:
    "MODE: read-only. UI: **Delivery → Yield groups**. The network's yield groups (open bidding / mediation): id, name, exchange status, format " +
    "(BANNER/VIDEO_VAST/NATIVE/…), environment (WEB/MOBILE/VIDEO_VAST), inventory-targeting counts (targeted/" +
    "excluded ad units + placements), and each group's AD SOURCES — partner company id, status, manual CPM " +
    "(converted to currency), dynamic-CPM override flag. " +
    "OUTPUT: yield group rows. Resolve partner company ids→names with gam_companies. " +
    "WHEN TO USE: 'what yield partners run on X', mediation/open-bidding setup audits, manual-CPM reviews.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on yield group name."),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;
    const search = (args.search as string | undefined)?.toLowerCase();

    // live-verified: yieldGroupName is NOT a filterable column (UNEXECUTABLE) —
    // networks carry few yield groups, so search filters client-side on a full page.
    // WSDL: this service's parameter element is <statement>, not <filterStatement>
    const result = await soapCall({
      service: "YieldGroupService",
      method: "getYieldGroupsByStatement",
      bodyXml: `<statement>${statementXml({
        limit: search ? MAX_PAGE_SIZE : Math.min(limit + 1, MAX_PAGE_SIZE),
        offset: search ? 0 : offset,
      })}</statement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");
    const rows = children(rval, "results").map((r) => {
      const record = r as Record<string, unknown>;
      const adSources = children(record, "adSources").map((s) => {
        const source = s as Record<string, unknown>;
        const cpm = first<Record<string, unknown>>(source.manualCpm);
        return {
          adSourceId: num(source, "adSourceId"),
          companyId: num(source, "companyId"),
          status: text(source, "status"),
          manualCpm: cpm
            ? moneyFromMicros(text(cpm, "currencyCode"), text(cpm, "microAmount"))
            : undefined,
          overrideDynamicCpm: text(source, "overrideDynamicCpm") === "true",
        };
      });
      // light inventory summary — ad units alone would misread placement-targeted groups as run-of-network
      const targeting = first<Record<string, unknown>>(record.targeting);
      const inventory = targeting ? first<Record<string, unknown>>(targeting.inventoryTargeting) : undefined;
      return {
        id: num(record, "yieldGroupId"),
        name: text(record, "yieldGroupName"),
        exchangeStatus: text(record, "exchangeStatus"),
        format: text(record, "format"),
        environment: text(record, "environmentType"),
        inventoryTargeting: {
          targetedAdUnits: inventory ? children(inventory, "targetedAdUnits").length : 0,
          excludedAdUnits: inventory ? children(inventory, "excludedAdUnits").length : 0,
          targetedPlacements: inventory ? children(inventory, "targetedPlacementIds").length : 0,
        },
        adSources,
      };
    });
    if (search) {
      const matches = rows.filter((r) => r.name?.toLowerCase().includes(search));
      return {
        networkCode,
        ...page(matches, { limit, total: matches.length }),
        ...(rows.length >= MAX_PAGE_SIZE ? { note: `search scanned the first ${MAX_PAGE_SIZE} yield groups only` } : {}),
      };
    }
    return { networkCode, ...page(rows, { limit, offset, total }) };
  },
});
