import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { capped, page } from "../gam/shape.js";
import { soapCall, text } from "../gam/soap/client.js";
import { downloadGamExport } from "../gam/auth.js";
import { defineTool } from "./registry.js";

/**
 * I7 gam_ads_txt_diagnostics — MCM supply-chain/ads.txt diagnostics (SOAP;
 * the service's single operation returns a time-limited CSV download URL).
 * J1b gam_creative_templates — creative templates + their variables (REST).
 */

/** Minimal RFC4180 reader — GAM quotes any field containing a comma or quote. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      field = "";
      // ignore the trailing blank line GAM emits
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/** CSV header → the key we expose. Unknown columns pass through camelised. */
const ADS_TXT_COLUMNS: Record<string, string> = {
  "#Inventory": "domain",
  "Child seller ID": "childSellerId",
  "Child network code": "childNetworkCode",
  "Child name": "childName",
  "Child publisher ID": "childPublisherId",
  "App-ads.txt or ads.txt URL": "adsTxtUrl",
  "Google sellers.json status for parent": "sellersJsonStatusForParent",
  "Parent sellers.json status for child": "parentSellersJsonStatusForChild",
  "Parent inventory authorization status": "parentAuthorizationStatus",
  "Child inventory authorization status": "childAuthorizationStatus",
  "Overall authorization status": "overallAuthorizationStatus",
};

function camelise(header: string): string {
  return header
    .replace(/[^A-Za-z0-9 ]/g, " ")
    .trim()
    .split(/\s+/)
    .map((w, i) => (i === 0 ? w.toLowerCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase()))
    .join("");
}

export const adsTxtDiagnosticsTool = defineTool({
  name: "gam_ads_txt_diagnostics",
  description:
    "MODE: read-only. UI: **Admin → Ads.txt management**. MCM supply-chain diagnostics: for every child-publisher domain, its " +
    "ads.txt/app-ads.txt authorization state — sellers.json status both ways, parent and child inventory " +
    "authorization, and the OVERALL status. The report is fetched and parsed server-side and returned as rows. " +
    "OUTPUT: `summary` (counts by overall status across ALL domains, never truncated), `items` (domain rows, " +
    "filterable), and `downloadUrl` for the raw CSV. " +
    "WHEN TO USE: 'which child sites have ads.txt problems', supply-chain revenue-loss audits, onboarding checks. " +
    "Filter with status=… (e.g. the non-AUTHORIZED values in `summary`) or search=<domain>.",
  inputSchema: {
    status: z
      .string()
      .optional()
      .describe("Only rows whose OVERALL authorization status equals this (see `summary` for the values present)."),
    search: z.string().optional().describe("Substring match on the domain."),
    limit: z.number().int().min(1).max(1000).optional().describe("Row cap (default 100). `summary` always covers every row."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 100;
    const result = await soapCall({
      service: "AdsTxtService",
      method: "getMcmSupplyChainDiagnosticsDownloadUrl",
      bodyXml: "",
      networkCode,
    });
    const url = text(result.response, "rval");
    if (!url) throw new Error("GAM returned no diagnostics URL");

    // GAM hands out a storage.cloud.google.com link, which is the interactive
    // BROWSER host — it redirects to a Google sign-in page, so an API caller
    // that follows it gets 906KB of HTML instead of the report. Fetch the same
    // object from the API host with a storage-scoped token instead.
    const download = await downloadGamExport(url);
    if ("error" in download) {
      return {
        networkCode,
        downloadUrl: url,
        rowsUnavailable: download.error,
        note:
          "the diagnostics CSV could not be fetched server-side, so only the URL is returned — note that URL is the " +
          "interactive browser endpoint and requires a signed-in Google session; it cannot be fetched programmatically",
      };
    }

    const table = parseCsv(download.body);
    const header = table[0] ?? [];
    const keys = header.map((h) => ADS_TXT_COLUMNS[h] ?? camelise(h));
    const all = table.slice(1).map((cells) => {
      const row: Record<string, string> = {};
      keys.forEach((k, i) => {
        if (cells[i] !== undefined && cells[i] !== "") row[k] = cells[i]!;
      });
      return row;
    });

    // the summary covers EVERY row even when items are capped, so a truncated
    // list can never be mistaken for the whole picture
    const summary: Record<string, number> = {};
    for (const row of all) {
      const key = row.overallAuthorizationStatus ?? "UNKNOWN";
      summary[key] = (summary[key] ?? 0) + 1;
    }

    const status = args.status as string | undefined;
    const search = (args.search as string | undefined)?.toLowerCase();
    const matched = all.filter(
      (r) =>
        (!status || r.overallAuthorizationStatus === status) &&
        (!search || (r.domain ?? "").toLowerCase().includes(search)),
    );
    const shown = capped(matched, limit, "domain rows");

    return {
      networkCode,
      totalDomains: all.length,
      summary,
      ...(status || search ? { matched: matched.length } : {}),
      items: shown.items,
      truncated: shown.truncated,
      ...(shown.note ? { note: shown.note } : {}),
      downloadUrl: url,
      valueNotes: ["downloadUrl is GAM's interactive browser link and needs a signed-in Google session — the rows above are the same report, fetched server-side"],
    };
  },
});

interface RestCreativeTemplateVariable {
  // discovery names: uniqueDisplayName + required (uniqueName/isRequired are the SOAP names)
  uniqueDisplayName?: string;
  label?: string;
  required?: boolean;
  stringVariable?: unknown;
  longVariable?: unknown;
  urlVariable?: unknown;
  assetVariable?: unknown;
  listStringVariable?: unknown;
}

interface RestCreativeTemplate {
  name?: string;
  displayName?: string;
  description?: string;
  type?: string;
  status?: string;
  snippet?: string;
  safeFrameCompatible?: boolean;
  nativeEligible?: boolean;
  interstitial?: boolean;
  nativeVideoEligible?: boolean;
  variables?: RestCreativeTemplateVariable[];
}

function variableKind(v: RestCreativeTemplateVariable): string {
  if (v.stringVariable) return "STRING";
  if (v.longVariable) return "LONG";
  if (v.urlVariable) return "URL";
  if (v.assetVariable) return "ASSET";
  if (v.listStringVariable) return "LIST_STRING";
  return "UNKNOWN";
}

export const creativeTemplatesTool = defineTool({
  name: "gam_creative_templates",
  description:
    "MODE: read-only. UI: **Delivery → Creatives** (formats). Creative templates (system + user-defined): id, name, type, status, capability flags " +
    "(safe-frame/native/interstitial), and each template's VARIABLES (unique name, kind, required) — the fields " +
    "a creative built from the template must fill. Pass template_id for one template incl. its HTML snippet. " +
    "OUTPUT: template rows. WHEN TO USE: 'what custom creative formats exist' (type CUSTOM = user-built), template variable lookups before " +
    "building/debugging template-based creatives (gam_find_creatives for the creatives themselves).",
  inputSchema: {
    template_id: z.string().regex(/^\d+$/).optional().describe("ONE template with full variables + snippet."),
    search: z.string().optional().describe("Substring match on template name."),
    type: z.enum(["STANDARD", "CUSTOM"]).optional().describe("STANDARD = templates included in Ad Manager by default; CUSTOM = templates created by a user in the network. Default: both."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);

    const shape = (t: RestCreativeTemplate, includeSnippet: boolean) => ({
      id: idFromResourceName(t.name),
      name: t.displayName,
      description: t.description || undefined,
      type: t.type,
      status: t.status,
      safeFrameCompatible: t.safeFrameCompatible,
      nativeEligible: t.nativeEligible,
      nativeVideoEligible: t.nativeVideoEligible,
      interstitial: t.interstitial,
      variables: (t.variables ?? []).map((v) => ({
        uniqueName: v.uniqueDisplayName,
        label: v.label,
        kind: variableKind(v),
        required: v.required ?? false,
      })),
      ...(includeSnippet && t.snippet ? { snippet: t.snippet.slice(0, 4000), snippetTruncated: t.snippet.length > 4000 } : {}),
    });

    if (args.template_id) {
      const template = (await restGet(
        `networks/${networkCode}/creativeTemplates/${args.template_id as string}`,
        networkCode,
      )) as RestCreativeTemplate;
      return { networkCode, template: shape(template, true) };
    }

    const limit = (args.limit as number | undefined) ?? 50;
    const type = args.type as string | undefined;
    // D12: this used to filter type CLIENT-side, so a page could return fewer
    // rows than `limit` and `total` was dropped exactly when filtering made it
    // most needed. The comment blamed quoting ("the type field rejects quoted
    // enum values") — RE-VERIFIED LIVE 2026-08-26 and that is not true: `type =
    // CUSTOM`, `type = "CUSTOM"` and `type="CUSTOM"` all work and all return a
    // correct totalSize. The original failure was an invalid enum VALUE
    // (SYSTEM/USER_DEFINED, which do not exist — the values are STANDARD and
    // CUSTOM), misdiagnosed as a quoting problem. Filter server-side.
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      type ? cond("type", "=", type) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestCreativeTemplate>(
      `networks/${networkCode}/creativeTemplates`,
      networkCode,
      "creativeTemplates",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((t) => shape(t, false));
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});
