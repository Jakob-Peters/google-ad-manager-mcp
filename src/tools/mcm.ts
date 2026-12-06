import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { page, moneyFromRest } from "../gam/shape.js";
import { adUnitMatches, loadAdUnits } from "./inventory.js";
import { defineTool } from "./registry.js";

/**
 * I4 gam_sites · I5 gam_child_publishers (+ MCM earnings) · I6 gam_mobile_apps
 * — the MCM/inventory-origin surface (REST).
 */

interface RestSite {
  name?: string;
  url?: string;
  childNetworkCode?: string;
  approvalStatus?: string;
  disapprovalReasons?: Array<{ type?: string; details?: string }>;
  approvalStatusUpdateTime?: string;
}

export const sitesTool = defineTool({
  name: "gam_sites",
  description:
    "MODE: read-only. UI: **Inventory → Sites**. The network's registered sites: url, approval status, disapproval reasons, and ORIGIN — " +
    "own & operated (no childNetworkCode) vs a child publisher's site (childNetworkCode set, MCM). " +
    "OUTPUT: site rows. WHEN TO USE: 'is site X approved', O&O vs child inventory questions, " +
    "onboarding/approval audits. Child publisher detail lives on gam_child_publishers.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on the site URL."),
    approval_status: z.enum(["DRAFT", "UNCHECKED", "APPROVED", "DISAPPROVED", "REQUIRES_REVIEW"]).optional().describe("Only sites with this Google review status: DRAFT (not submitted), UNCHECKED (submitted, in review, cannot serve), APPROVED, DISAPPROVED, REQUIRES_REVIEW (deactivated for dormancy, must be resubmitted)."),
    origin: z.enum(["OWN_AND_OPERATED", "CHILD", "ALL"]).optional().describe("Default ALL (origin is derived client-side)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 100;
    const origin = (args.origin as string | undefined) ?? "ALL";
    const filter = and(
      (args.search as string | undefined) ? contains("url", args.search as string) : undefined,
      (args.approval_status as string | undefined) ? cond("approvalStatus", "=", args.approval_status as string) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestSite>(
      `networks/${networkCode}/sites`,
      networkCode,
      "sites",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    let rows = items.map((s) => ({
      id: idFromResourceName(s.name),
      url: s.url,
      origin: s.childNetworkCode ? "CHILD" : "OWN_AND_OPERATED",
      childNetworkCode: s.childNetworkCode || undefined,
      approvalStatus: s.approvalStatus,
      disapprovalReasons: (s.disapprovalReasons ?? []).map((r) => ({ type: r.type, details: r.details })),
      approvalStatusUpdateTime: s.approvalStatusUpdateTime,
    }));
    const originFiltered = origin !== "ALL";
    if (originFiltered) rows = rows.filter((r) => r.origin === origin);

    // D9: this endpoint only knows about REGISTERED sites. Own & operated
    // inventory served under parent ad units never appears here, so an empty
    // result reads as "no such site" when the truth is "not registered for
    // site approval". one domain returned 0 sites and 110 ad units. Say which.
    let scopeNote: string | undefined;
    if (rows.length === 0 && (args.search as string | undefined)) {
      const term = (args.search as string).toLowerCase();
      try {
        const cache = await loadAdUnits(networkCode, false);
        // the SAME predicate gam_ad_unit_tree uses, so this count cannot
        // disagree with the tool it tells the caller to go and use
        const matches = cache.rows.filter((u) => adUnitMatches(u, term));
        scopeNote =
          matches.length > 0
            ? `no REGISTERED site matches "${args.search as string}", but ${matches.length} ad unit(s) do ` +
              `(e.g. ${matches.slice(0, 3).map((m) => m.name ?? m.code).join(", ")}) — this is very likely own & operated ` +
              `inventory that was never registered for site approval, NOT a domain that does not exist. ` +
              `Site approval status simply does not apply to it; use gam_ad_unit_tree for the inventory itself.`
            : `no registered site AND no ad unit matches "${args.search as string}" — this name is not in the network`;
      } catch {
        scopeNote =
          `no REGISTERED site matches "${args.search as string}". gam_sites covers only sites registered for ` +
          `approval (MCM child sites and registered O&O) — own & operated inventory under parent ad units never ` +
          `appears here. Cross-check gam_ad_unit_tree before concluding the domain does not exist.`;
      }
    }

    return {
      networkCode,
      ...page(rows, { limit, total: originFiltered ? undefined : totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
      ...(scopeNote ? { scopeNote } : {}),
      ...(originFiltered && !exhausted
        ? { note: "origin filters client-side per page — follow next_page_token for the rest of the matches" }
        : {}),
    };
  },
});

interface RestChildPublisher {
  name?: string;
  displayName?: string;
  email?: string;
  childNetwork?: string;
  approvalStatus?: string;
  accountStatus?: string;
  invitationStatus?: string;
  delegationType?: string;
  parentRevenueShareMillipercent?: string | number;
  approvedManageAccountRevenueShareMillipercent?: string | number;
  sellerId?: string;
  identityVerificationStatus?: string;
  addressVerificationStatus?: string;
  readinessStatus?: string;
  pendingOnboardingTasks?: string[];
}

function millipercentToPct(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n / 1000 : undefined;
}

export const childPublishersTool = defineTool({
  name: "gam_child_publishers",
  description:
    "MODE: read-only. UI: **Admin → Multiple Customer Management** (Ad Manager 360 only). MCM child publishers: name, email, child network code, approval/account/invitation status, " +
    "delegation type (MANAGE_ACCOUNT/MANAGE_INVENTORY), parent revenue share %, seller id, verification + " +
    "onboarding readiness. Pass earnings_month (YYYY-MM) to INSTEAD fetch that month's MCM EARNINGS per child — " +
    "total earnings, parent payment, child payment, deductions (currency-converted). " +
    "OUTPUT: child publisher rows, or earnings rows. WHEN TO USE: MCM roster/status checks, onboarding audits, " +
    "'what did we earn from child X in July'.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on child publisher name."),
    earnings_month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("Fetch MCM earnings for this month instead of the roster."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 100;

    if (args.earnings_month) {
      const [year, month] = (args.earnings_month as string).split("-").map(Number);
      const response = (await restGet(`networks/${networkCode}/mcmEarnings:fetch`, networkCode, {
        params: {
          "month.year": String(year),
          "month.month": String(month),
          "month.day": "1",
          pageSize: String(Math.min(limit, 1000)),
          ...(args.page_token ? { pageToken: args.page_token as string } : {}),
        },
      })) as { mcmEarnings?: Array<Record<string, unknown>>; totalSize?: number; nextPageToken?: string };
      const rows = (response.mcmEarnings ?? []).map((e) => ({
        // discovery: the field is `child` (McmEarnings has no childNetwork)
        childNetworkCode: idFromResourceName(e.child as string | undefined),
        childName: e.childDisplayName as string | undefined,
        delegationType: e.delegationType as string | undefined,
        totalEarnings: moneyFromRest(e.totalEarnings),
        parentPayment: moneyFromRest(e.parentPayment),
        childPayment: moneyFromRest(e.childPayment),
        deductions: moneyFromRest(e.deductions),
      }));
      return {
        networkCode,
        month: args.earnings_month,
        earningsCount: rows.length,
        total: response.totalSize,
        truncated: Boolean(response.nextPageToken),
        ...(response.nextPageToken ? { next_page_token: response.nextPageToken } : {}),
        ...(args.search ? { note: "earnings cannot be filtered by name — search was IGNORED; every child publisher's earnings are listed" } : {}),
        earnings: rows,
      };
    }

    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestChildPublisher>(
      `networks/${networkCode}/childPublishers`,
      networkCode,
      "childPublishers",
      {
        filter: (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
        maxItems: limit,
        pageToken: args.page_token as string | undefined,
      },
    );
    const rows = items.map((c) => ({
      id: idFromResourceName(c.name),
      name: c.displayName,
      email: c.email || undefined,
      childNetworkCode: idFromResourceName(c.childNetwork) ?? undefined,
      approvalStatus: c.approvalStatus,
      accountStatus: c.accountStatus,
      invitationStatus: c.invitationStatus,
      delegationType: c.delegationType,
      parentRevenueSharePct: millipercentToPct(c.parentRevenueShareMillipercent),
      approvedManageAccountRevenueSharePct: millipercentToPct(c.approvedManageAccountRevenueShareMillipercent),
      sellerId: c.sellerId || undefined,
      identityVerificationStatus: c.identityVerificationStatus,
      addressVerificationStatus: c.addressVerificationStatus,
      readinessStatus: c.readinessStatus,
      pendingOnboardingTasks: c.pendingOnboardingTasks ?? [],
    }));
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});

interface RestApplication {
  name?: string;
  displayName?: string;
  applicationCode?: string;
  appStoreId?: string;
  appStores?: string[];
  appStoreDisplayName?: string;
  platform?: string;
  approvalStatus?: string;
  archived?: boolean;
  free?: boolean;
  downloadUrl?: string;
  developer?: string;
}

export const mobileAppsTool = defineTool({
  name: "gam_mobile_apps",
  description:
    "MODE: read-only. UI: **Inventory → Apps**. The network's claimed apps — mobile (Android/iOS) and CTV/console (Roku, Fire TV, Samsung/LG TV, Xbox, PlayStation): name, application code (the UI's App ID), app store id(s), " +
    "platform, approval status (DRAFT/UNCHECKED/APPROVED/DISAPPROVED/APPEALING), developer, download URL. " +
    "OUTPUT: app rows. WHEN TO USE: 'is app X claimed/approved', app inventory setup checks, " +
    "resolving in-app ad unit ownership.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on app name."),
    include_archived: z.boolean().optional().describe("Default false."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 100;
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      args.include_archived ? undefined : cond("archived", "=", false),
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestApplication>(
      `networks/${networkCode}/applications`,
      networkCode,
      "applications",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((a) => ({
      id: idFromResourceName(a.name),
      name: a.displayName,
      code: a.applicationCode,
      appStoreId: a.appStoreId || undefined,
      appStores: a.appStores ?? [],
      platform: a.platform,
      approvalStatus: a.approvalStatus,
      developer: a.developer || undefined,
      free: a.free,
      downloadUrl: a.downloadUrl || undefined,
      archived: a.archived ?? false,
    }));
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
      ...(args.include_archived ? {} : { defaults_applied: ["include_archived not set → unarchived apps only"] }),
    };
  },
});
