import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { renderPath } from "../gam/shape.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * V2-P1 gam_admin_config — the network's configuration lookups behind one
 * `kind` switch (UI: Admin → Access & authorization / Global settings, and
 * Signals → publisher-provided signals), plus gam_suggested_ad_units.
 */

interface RestRole { name?: string; roleId?: string; displayName?: string; description?: string; builtIn?: boolean; status?: string }
interface RestCustomField {
  name?: string;
  customFieldId?: string;
  displayName?: string;
  description?: string;
  entityType?: string;
  dataType?: string;
  visibility?: string;
  status?: string;
  options?: Array<{ customFieldOptionId?: string; displayName?: string }>;
}
interface RestEntitySignalsMapping {
  name?: string;
  entitySignalsMappingId?: string;
  // current fields are resource names; the *Id ones are deprecated fallbacks
  taxonomyCategories?: string[];
  contentBundle?: string;
  customTargetingValue?: string;
  audienceSegment?: string;
  taxonomyCategoryIds?: string[];
  contentBundleId?: string;
  customTargetingValueId?: string;
  audienceSegmentId?: string;
}
interface RestViewabilityProvider {
  name?: string;
  displayName?: string;
  vendorKey?: string;
  verificationScriptUrl?: string;
  verificationScriptUrlParameters?: string;
  rejectionTrackerUrl?: string;
}
interface RestTargetingPreset { name?: string; displayName?: string; status?: string; targeting?: Record<string, unknown> }
interface RestLinkedDevice { name?: string; displayName?: string; owner?: string; visibility?: string }

type AdminRaw = RestRole & RestCustomField & RestEntitySignalsMapping & RestViewabilityProvider &
  RestTargetingPreset & RestLinkedDevice;

const ADMIN_KINDS = {
  roles: "roles",
  custom_fields: "customFields",
  signal_mappings: "entitySignalsMappings",
  viewability_providers: "viewabilityProviders",
  targeting_presets: "targetingPresets",
  linked_devices: "linkedDevices",
} as const;

type AdminKind = keyof typeof ADMIN_KINDS;

export const adminConfigTool = defineRestListTool<AdminRaw, Record<string, unknown>>({
  name: "gam_admin_config",
  description:
    "MODE: read-only. Network CONFIGURATION lookups, pick a `kind`: " +
    "roles (UI **Admin → Access & authorization** — resolves the roleId on gam_users); " +
    "custom_fields (the custom-field definitions that decode customFieldValues on line items, orders, creatives, proposals and proposal line items, " +
    "with their data type and dropdown options); " +
    "signal_mappings (UI **Signals → publisher-provided signals** — which taxonomy categories are mapped to a " +
    "content bundle, key-value or audience segment); " +
    "viewability_providers (third-party measurement vendors and their verification script URLs); " +
    "targeting_presets (UI **Inventory → Targeting presets** — saved targeting templates); " +
    "linked_devices (test devices registered for previewing creatives in apps). " +
    "OUTPUT: configuration rows. WHEN TO USE: resolving ids from other tools to names/definitions, and " +
    "auditing how the network is set up.",
  inputSchema: {
    kind: z.enum(Object.keys(ADMIN_KINDS) as [AdminKind, ...AdminKind[]]).describe("Which configuration catalog to list."),
    search: z.string().optional().describe("Substring match on the display name (not supported for signal_mappings)."),
    status: z.string().optional().describe("ACTIVE or INACTIVE. Applies to roles, custom_fields and targeting_presets only."),
  },
  defaultLimit: 100,
  resource: (ctx) => ADMIN_KINDS[ctx.args.kind as AdminKind],
  filter: (ctx) => {
    const kind = ctx.args.kind as AdminKind;
    const hasDisplayName = kind !== "signal_mappings";
    const hasStatus = kind === "roles" || kind === "custom_fields" || kind === "targeting_presets";
    return (
      and(
        ctx.args.search && hasDisplayName ? contains("displayName", ctx.args.search as string) : undefined,
        ctx.args.status && hasStatus ? cond("status", "=", ctx.args.status as string) : undefined,
      ) || undefined
    );
  },
  row: (raw, ctx) => {
    const kind = ctx.args.kind as AdminKind;
    const id = idFromResourceName(raw.name);
    switch (kind) {
      case "roles":
        return { id: raw.roleId ?? id, name: raw.displayName, description: raw.description || undefined, builtIn: raw.builtIn ?? false, status: raw.status };
      case "custom_fields":
        return {
          id: raw.customFieldId ?? id,
          name: raw.displayName,
          description: raw.description || undefined,
          entityType: raw.entityType,
          dataType: raw.dataType,
          visibility: raw.visibility,
          status: raw.status,
          options: (raw.options ?? []).map((o) => ({ id: o.customFieldOptionId, name: o.displayName })),
        };
      case "signal_mappings": {
        const ref = (current?: string, legacy?: string) => (current ? idFromResourceName(current) : legacy);
        const contentBundleId = ref(raw.contentBundle, raw.contentBundleId);
        const customTargetingValueId = ref(raw.customTargetingValue, raw.customTargetingValueId);
        const audienceSegmentId = ref(raw.audienceSegment, raw.audienceSegmentId);
        return {
          id,
          taxonomyCategoryIds: raw.taxonomyCategories?.map(idFromResourceName) ?? raw.taxonomyCategoryIds ?? [],
          // exactly one of these identifies the mapped entity
          ...(contentBundleId ? { contentBundleId } : {}),
          ...(customTargetingValueId ? { customTargetingValueId } : {}),
          ...(audienceSegmentId ? { audienceSegmentId } : {}),
        };
      }
      case "viewability_providers":
        return {
          id,
          name: raw.displayName,
          vendorKey: raw.vendorKey,
          verificationScriptUrl: raw.verificationScriptUrl,
          verificationScriptUrlParameters: raw.verificationScriptUrlParameters || undefined,
          rejectionTrackerUrl: raw.rejectionTrackerUrl || undefined,
        };
      case "targeting_presets":
        return { id, name: raw.displayName, status: raw.status, targetingDimensions: raw.targeting ? Object.keys(raw.targeting) : [] };
      default:
        return { id, name: raw.displayName, ownerId: idFromResourceName(raw.owner), visibility: raw.visibility };
    }
  },
  extra: (_rows, ctx) => ({ kind: ctx.args.kind }),
  ignoredInputs: (ctx) => {
    const kind = ctx.args.kind as AdminKind;
    const hasStatus = kind === "roles" || kind === "custom_fields" || kind === "targeting_presets";
    return [
      ...(ctx.args.search && kind === "signal_mappings" ? ["search (this resource has no display name)"] : []),
      ...(ctx.args.status && !hasStatus ? ["status"] : []),
    ];
  },
});

interface RestSuggestedAdUnit {
  name?: string;
  weeklyRequestCount?: string;
  targetPlatform?: string;
  targetWindow?: string;
  newCodePath?: string[];
  // AdUnitParent objects, not strings — live smoke caught this rendering as [object Object]
  existingCodePath?: Array<{ parentAdUnit?: string; displayName?: string; adUnitCode?: string }>;
  adUnitSizes?: Array<{ size?: { width?: number; height?: number; sizeType?: string }; environmentType?: string }>;
}

export const suggestedAdUnitsTool = defineRestListTool<RestSuggestedAdUnit, Record<string, unknown>>({
  name: "gam_suggested_ad_units",
  description:
    "MODE: read-only. Ad units GAM SUGGESTS creating, derived from ad requests that arrived for codes not yet " +
    "defined in your inventory: weekly request volume, the code path that would be created, where it would hang " +
    "off existing inventory, target platform/window and the sizes seen. " +
    "OUTPUT: suggestion rows, highest volume first is not guaranteed — sort client-side on weeklyRequestCount. " +
    "WHEN TO USE: inventory-gap discovery — 'are we losing requests to undefined ad units'. " +
    "Existing inventory is on gam_ad_unit_tree.",
  inputSchema: {},
  defaultLimit: 100,
  resource: "suggestedAdUnits",
  row: (raw) => ({
    id: idFromResourceName(raw.name),
    weeklyRequestCount: Number(raw.weeklyRequestCount ?? 0),
    ...(() => {
      const rendered = renderPath(raw.newCodePath ?? []);
      return { newCodePath: rendered.path, newCodePathSegments: rendered.pathSegments };
    })(),
    // This endpoint returns the ad unit CODE in BOTH displayName and
    // adUnitCode ("news" where the unit is really named "News"), so
    // its labels cannot be made to match gam_ad_unit_tree no matter how they
    // are rendered — and the audit's "three incompatible path renderings" was
    // partly this: same ad unit ids, different label vocabulary.
    // The ids DO match, so they are what a join must use.
    ...(() => {
      const rendered = renderPath(raw.existingCodePath ?? []);
      return {
        existingPath: rendered.path,
        existingPathSegments: rendered.pathSegments,
        existingPathAdUnitIds: (raw.existingCodePath ?? [])
          .map((p) => idFromResourceName(p.parentAdUnit))
          .filter((id): id is string => Boolean(id)),
      };
    })(),
    parentAdUnitId: raw.existingCodePath?.length ? idFromResourceName(raw.existingCodePath[raw.existingCodePath.length - 1]!.parentAdUnit) : undefined,
    targetPlatform: raw.targetPlatform,
    targetWindow: raw.targetWindow,
    sizes: (raw.adUnitSizes ?? [])
      .map((s) => (s.size?.width !== undefined ? `${s.size.width}x${s.size.height}` : undefined))
      .filter(Boolean),
  }),
});
