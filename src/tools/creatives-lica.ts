import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, restPost, idFromResourceName } from "../gam/rest/client.js";
import { inList } from "../gam/rest/filter.js";
import { toNum } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * D5 gam_line_item_creatives — LICAs + creative detail + preview URLs, over REST
 * (rev 20261203 added networks.lineItems.creatives and networks.creatives; this
 * was SOAP before). Preview-on-page: POST {lica}:preview {siteUrl} returns an
 * on-site preview link injecting the creative into that page — a read-only
 * compute, nothing is created.
 */

export interface LicaRow {
  creativeId?: number;
  creativeSetId?: number;
  status?: string;
  sizes: string[];
  startTime?: string;
  endTime?: string;
  destinationUrl?: string;
  stats?: { impressions?: number; clicks?: number; viewableImpressions?: number };
}

export interface CreativeRow {
  id?: number;
  name?: string;
  advertiserId?: number;
  type?: string;
  size?: string;
  previewUrl?: string;
  lastModified?: string;
  destinationUrl?: string;
}

interface RawSize {
  width?: number;
  height?: number;
  sizeType?: string;
}

interface RawLica {
  name?: string;
  creative?: string;
  creativeSet?: string;
  status?: string;
  sizes?: RawSize[];
  startTime?: string;
  endTime?: string;
  destinationUrl?: string;
  stats?: { impressionsDelivered?: string; clicksDelivered?: string; viewableImpressionsDelivered?: string };
}

export interface RawCreative {
  name?: string;
  displayName?: string;
  advertiser?: string;
  size?: RawSize;
  previewUrl?: string;
  updateTime?: string;
  [detail: string]: unknown;
}

export function sizeText(size: RawSize | undefined): string | undefined {
  if (size?.width === undefined || size.height === undefined) return undefined;
  return size.sizeType && size.sizeType !== "PIXEL" ? `${size.width}x${size.height} (${size.sizeType})` : `${size.width}x${size.height}`;
}

const numId = (name: string | undefined) => {
  const id = idFromResourceName(name);
  return id ? Number(id) : undefined;
};

/**
 * REST models the creative subtype as ONE populated detail field (imageCreative,
 * thirdPartyCreative, …). Named in SOAP's spelling (ImageCreative, …) so callers
 * and older answers keep meaning the same thing.
 */
export function creativeType(raw: RawCreative): { type?: string; details?: Record<string, unknown> } {
  const key = Object.keys(raw).find((k) => /Creative$/.test(k) && raw[k] !== null && typeof raw[k] === "object");
  if (!key) return {};
  return { type: key.charAt(0).toUpperCase() + key.slice(1), details: raw[key] as Record<string, unknown> };
}

export function shapeCreative(raw: RawCreative): CreativeRow {
  const { type, details } = creativeType(raw);
  return {
    id: numId(raw.name),
    name: raw.displayName,
    advertiserId: numId(raw.advertiser),
    type,
    size: sizeText(raw.size),
    previewUrl: raw.previewUrl,
    lastModified: raw.updateTime,
    ...(typeof details?.destinationUrl === "string" && details.destinationUrl ? { destinationUrl: details.destinationUrl } : {}),
  };
}

export async function fetchLicas(networkCode: string, lineItemId: number): Promise<LicaRow[] & { truncated?: boolean }> {
  const { items, exhausted } = await restListAll<RawLica>(
    `networks/${networkCode}/lineItems/${Math.floor(lineItemId)}/creatives`,
    networkCode,
    "lineItemCreativeAssociations",
    { maxItems: 1000 },
  );
  const rows: LicaRow[] & { truncated?: boolean } = items.map((r) => ({
    creativeId: numId(r.creative),
    creativeSetId: numId(r.creativeSet),
    status: r.status,
    sizes: (r.sizes ?? []).map(sizeText).filter((s): s is string => Boolean(s)),
    startTime: r.startTime,
    endTime: r.endTime,
    destinationUrl: r.destinationUrl,
    ...(r.stats
      ? {
          stats: {
            impressions: toNum(r.stats.impressionsDelivered),
            clicks: toNum(r.stats.clicksDelivered),
            viewableImpressions: toNum(r.stats.viewableImpressionsDelivered),
          },
        }
      : {}),
  }));
  if (!exhausted) rows.truncated = true; // >1000 associations — callers must say the list is partial
  return rows;
}

export async function fetchCreatives(networkCode: string, creativeIds: number[]): Promise<Map<number, CreativeRow>> {
  const byId = new Map<number, CreativeRow>();
  const ids = [...new Set(creativeIds.map((id) => Math.floor(id)))];
  // name = A OR name = B … — chunked so the filter stays a sane URL length
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { items } = await restListAll<RawCreative>(`networks/${networkCode}/creatives`, networkCode, "creatives", {
      filter: inList("name", chunk.map((id) => `networks/${networkCode}/creatives/${id}`)),
      maxItems: chunk.length,
    });
    for (const raw of items) {
      const row = shapeCreative(raw);
      if (row.id !== undefined) byId.set(row.id, row);
    }
  }
  return byId;
}

async function fetchOnPagePreview(networkCode: string, lineItemId: number, creativeId: number, siteUrl: string): Promise<string | undefined> {
  const response = (await restPost(`networks/${networkCode}/lineItems/${Math.floor(lineItemId)}/creatives/${Math.floor(creativeId)}:preview`, networkCode, {
    siteUrl,
  })) as { previews?: Array<{ onSitePreviewUrl?: string }> };
  return response.previews?.[0]?.onSitePreviewUrl;
}

const MAX_ONPAGE_PREVIEWS = 5;

export const lineItemCreativesTool = defineTool({
  name: "gam_line_item_creatives",
  description:
    "MODE: read-only. UI: **Delivery → Line item → Creatives**. The creatives actually associated with a line item: per association — creative id/name/" +
    "type/size, association status (ACTIVE/INACTIVE), size overrides, flight overrides, destination URL, the " +
    "creative's standalone preview URL, and the association's OWN delivery stats (impressions, clicks, viewable " +
    "impressions served by THIS creative on THIS line item). Pass preview_site_url to ALSO get PREVIEW-ON-PAGE links (the creative " +
    `injected on that exact page — first ${MAX_ONPAGE_PREVIEWS} active creatives). ` +
    "OUTPUT: association rows joined with creative details. " +
    "WHEN TO USE: 'which creatives serve on this line item', 'which creative is doing the delivery', creative-size vs " +
    "placeholder checks, preview links for sales teams and clients. NOT the same as gam_get_line_item (that shows expected " +
    "placeholders, not actual creatives) or gam_find_creatives (network-wide search).",
  inputSchema: {
    line_item_id: z.string().regex(/^\d+$/).describe("The GAM line item id."),
    preview_site_url: z
      .string()
      .url()
      .optional()
      .describe(`Page URL for preview-on-page links (e.g. https://www.example.com) — adds up to ${MAX_ONPAGE_PREVIEWS} lookup calls.`),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const lineItemId = Number(args.line_item_id as string);
    const siteUrl = args.preview_site_url as string | undefined;

    const licas = await fetchLicas(networkCode, lineItemId);
    const creativeIds = licas.map((l) => l.creativeId).filter((id): id is number => id !== undefined);
    const creatives = await fetchCreatives(networkCode, creativeIds);

    let previewFailures = 0;
    // the first N ACTIVE associations — not the first N rows, which may all be inactive
    const previewFor = new Set(
      licas.filter((l) => l.status === "ACTIVE" && l.creativeId !== undefined).slice(0, MAX_ONPAGE_PREVIEWS).map((l) => l.creativeId),
    );
    const rows = await Promise.all(
      licas.map(async (lica) => {
        const creative = lica.creativeId !== undefined ? creatives.get(lica.creativeId) : undefined;
        let previewOnPage: string | undefined;
        if (siteUrl && lica.creativeId !== undefined && previewFor.has(lica.creativeId)) {
          try {
            previewOnPage = await fetchOnPagePreview(networkCode, lineItemId, lica.creativeId, siteUrl);
          } catch {
            previewFailures++; // a preview failure must not fail the listing — but it is reported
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
          destinationUrl: lica.destinationUrl ?? creative?.destinationUrl,
          advertiserId: creative?.advertiserId,
          previewUrl: creative?.previewUrl,
          ...(lica.stats ? { delivered: lica.stats } : {}),
          ...(previewOnPage ? { previewOnPage } : {}),
        };
      }),
    );

    const notes = [
      ...(siteUrl && rows.filter((r) => r.associationStatus === "ACTIVE").length > MAX_ONPAGE_PREVIEWS
        ? [`preview-on-page limited to the first ${MAX_ONPAGE_PREVIEWS} active creatives`]
        : []),
      ...(previewFailures > 0 ? [`${previewFailures} preview-on-page lookup(s) failed — those rows have no previewOnPage`] : []),
      ...(licas.truncated ? ["more than 1000 associations — list truncated"] : []),
    ];
    return {
      networkCode,
      lineItemId: args.line_item_id,
      associationCount: rows.length,
      ...(notes.length ? { note: notes.join("; ") } : {}),
      creatives: rows,
    };
  },
});
