import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { soapCall, child, children, num, text, first, soapDateTimeNode } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE, escapeXml } from "../gam/soap/statement.js";
import { defineTool } from "./registry.js";

/**
 * D5 gam_line_item_creatives — LICAs + creative detail + preview URLs (SOAP;
 * creatives and LICAs are absent from the REST API).
 * Preview-on-page: LICAService.getPreviewUrl(lineItemId, creativeId, siteUrl)
 * returns an insite preview link injecting the creative on the given page
 * (requires an existing association — WSDL-verified).
 */

export interface LicaRow {
  creativeId?: number;
  creativeSetId?: number;
  status?: string;
  sizes: string[];
  startTime?: string;
  endTime?: string;
  destinationUrl?: string;
}

export interface CreativeRow {
  id?: number;
  name?: string;
  advertiserId?: number;
  type?: string;
  size?: string;
  previewUrl?: string;
  lastModified?: string;
}

function sizeText(node: Record<string, unknown>): string | undefined {
  const width = num(node, "width");
  const height = num(node, "height");
  return width !== undefined && height !== undefined ? `${width}x${height}` : undefined;
}

function soapDate(node: Record<string, unknown> | undefined, name: string): string | undefined {
  return soapDateTimeNode(first(node?.[name]));
}

export async function fetchLicas(networkCode: string, lineItemId: number): Promise<LicaRow[]> {
  const result = await soapCall({
    service: "LineItemCreativeAssociationService",
    method: "getLineItemCreativeAssociationsByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: "lineItemId = :lineItemId", limit: MAX_PAGE_SIZE, values: { lineItemId } })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  return children(rval, "results").map((r) => {
    const record = r as Record<string, unknown>;
    return {
      creativeId: num(record, "creativeId"),
      creativeSetId: num(record, "creativeSetId"),
      status: text(record, "status"),
      sizes: children(record, "sizes")
        .map((s) => sizeText(s as Record<string, unknown>))
        .filter((s): s is string => Boolean(s)),
      startTime: soapDate(record, "startDateTime"),
      endTime: soapDate(record, "endDateTime"),
      destinationUrl: text(record, "destinationUrl"),
    };
  });
}

export async function fetchCreatives(networkCode: string, creativeIds: number[]): Promise<Map<number, CreativeRow>> {
  const byId = new Map<number, CreativeRow>();
  if (creativeIds.length === 0) return byId;
  const idList = creativeIds.map((id) => Math.floor(id)).join(", ");
  const result = await soapCall({
    service: "CreativeService",
    method: "getCreativesByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: `id IN (${idList})`, limit: MAX_PAGE_SIZE })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  for (const r of children(rval, "results")) {
    const record = r as Record<string, unknown>;
    const id = num(record, "id");
    if (id === undefined) continue;
    // creative subtype (ImageCreative, ThirdPartyCreative, …) rides the xsi:type attribute
    const attrs = record["$"] as Record<string, string> | undefined;
    byId.set(id, {
      id,
      name: text(record, "name"),
      advertiserId: num(record, "advertiserId"),
      type: attrs?.["xsi:type"]?.replace(/^\w+:/, ""),
      size: sizeText((first(record.size) as Record<string, unknown>) ?? {}),
      previewUrl: text(record, "previewUrl"),
      lastModified: soapDate(record, "lastModifiedDateTime"),
    });
  }
  return byId;
}

async function fetchOnPagePreview(networkCode: string, lineItemId: number, creativeId: number, siteUrl: string): Promise<string | undefined> {
  const result = await soapCall({
    service: "LineItemCreativeAssociationService",
    method: "getPreviewUrl",
    bodyXml: `<lineItemId>${Math.floor(lineItemId)}</lineItemId><creativeId>${Math.floor(creativeId)}</creativeId><siteUrl>${escapeXml(siteUrl)}</siteUrl>`,
    networkCode,
  });
  return text(result.response, "rval");
}

const MAX_ONPAGE_PREVIEWS = 5;

export const lineItemCreativesTool = defineTool({
  name: "gam_line_item_creatives",
  description:
    "MODE: read-only. UI: **Delivery → Creatives**. The creatives actually associated with a line item: per association — creative id/name/" +
    "type/size, association status (ACTIVE/INACTIVE), size overrides, flight overrides, destination URL, and the " +
    "creative's standalone preview URL. Pass preview_site_url to ALSO get PREVIEW-ON-PAGE links (the creative " +
    `injected on that exact page — first ${MAX_ONPAGE_PREVIEWS} active creatives). ` +
    "OUTPUT: association rows joined with creative details. " +
    "WHEN TO USE: 'which creatives serve on this line item', creative-size vs placeholder checks, preview links " +
    "for sales teams and clients. NOT the same as gam_get_line_item (that shows expected placeholders, not actual creatives).",
  inputSchema: {
    line_item_id: z.string().regex(/^\d+$/).describe("The GAM line item id."),
    preview_site_url: z
      .string()
      .url()
      .optional()
      .describe(`Page URL for preview-on-page links (e.g. https://www.example.com) — adds up to ${MAX_ONPAGE_PREVIEWS} lookup calls.`),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const lineItemId = Number(args.line_item_id as string);
    const siteUrl = args.preview_site_url as string | undefined;

    const licas = await fetchLicas(networkCode, lineItemId);
    const creativeIds = licas.map((l) => l.creativeId).filter((id): id is number => id !== undefined);
    const creatives = await fetchCreatives(networkCode, creativeIds);

    const rows = await Promise.all(
      licas.map(async (lica, index) => {
        const creative = lica.creativeId !== undefined ? creatives.get(lica.creativeId) : undefined;
        let previewOnPage: string | undefined;
        if (siteUrl && lica.creativeId !== undefined && lica.status === "ACTIVE" && index < MAX_ONPAGE_PREVIEWS) {
          try {
            previewOnPage = await fetchOnPagePreview(networkCode, lineItemId, lica.creativeId, siteUrl);
          } catch (error) {
            previewOnPage = undefined; // preview failure must not fail the listing
            void error;
          }
        }
        return {
          creativeId: lica.creativeId,
          creativeSetId: lica.creativeSetId,
          name: creative?.name,
          type: creative?.type,
          creativeSize: creative?.size,
          associationStatus: lica.status,
          sizeOverrides: lica.sizes,
          startTimeOverride: lica.startTime,
          endTimeOverride: lica.endTime,
          destinationUrl: lica.destinationUrl,
          advertiserId: creative?.advertiserId,
          previewUrl: creative?.previewUrl,
          ...(previewOnPage ? { previewOnPage } : {}),
        };
      }),
    );

    return {
      networkCode,
      lineItemId: args.line_item_id,
      associationCount: rows.length,
      ...(siteUrl && rows.filter((r) => r.associationStatus === "ACTIVE").length > MAX_ONPAGE_PREVIEWS
        ? { note: `preview-on-page limited to the first ${MAX_ONPAGE_PREVIEWS} active creatives` }
        : {}),
      creatives: rows,
    };
  },
});
