import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { contains } from "../gam/rest/filter.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * V2-P1 gam_technology_targets — the 11 flat device/browser/OS catalogs behind
 * one `kind` switch. They are homogeneous id+name lookups feeding forecast and
 * line-item targeting, so one tool keeps the agent's tool list (and its
 * decision load) small.
 */

// interfaces are per-schema so the phantom-field linter can validate every field
interface RestBrowser { name?: string; displayName?: string; majorVersion?: string; minorVersion?: string }
interface RestMobileCarrier { name?: string; displayName?: string; regionCode?: string }
interface RestMobileDevice { name?: string; displayName?: string; manufacturer?: string }
interface RestMobileDeviceSubmodel { name?: string; displayName?: string; mobileDevice?: string }
interface RestOperatingSystemVersion { name?: string; majorVersion?: number; minorVersion?: number; microVersion?: number }
interface RestDeviceCategory { name?: string; displayName?: string }

type TechRaw = RestBrowser & RestMobileCarrier & RestMobileDevice & RestMobileDeviceSubmodel &
  RestOperatingSystemVersion & RestDeviceCategory;

const KINDS = {
  browsers: "browsers",
  browser_languages: "browserLanguages",
  bandwidth_groups: "bandwidthGroups",
  device_capabilities: "deviceCapabilities",
  device_categories: "deviceCategories",
  device_manufacturers: "deviceManufacturers",
  mobile_carriers: "mobileCarriers",
  mobile_devices: "mobileDevices",
  mobile_device_submodels: "mobileDeviceSubmodels",
  operating_systems: "operatingSystems",
  operating_system_versions: "operatingSystemVersions",
} as const;

type Kind = keyof typeof KINDS;

/**
 * operatingSystemVersions carries no displayName — compose one from the version
 * parts. GAM uses -1 as its "unspecified" sentinel here (same convention as the
 * negative built-in team/role ids), so "2.0.-1" must render as "2.0".
 */
function versionLabel(raw: RestOperatingSystemVersion): string | undefined {
  const parts: number[] = [];
  for (const part of [raw.majorVersion, raw.minorVersion, raw.microVersion]) {
    if (part === undefined || part < 0) break; // a sentinel ends the meaningful version
    parts.push(part);
  }
  return parts.length ? parts.join(".") : undefined;
}

export const technologyTargetsTool = defineRestListTool<TechRaw, Record<string, unknown>>({
  name: "gam_technology_targets",
  description:
    "MODE: read-only. The network's TECHNOLOGY TARGETING catalogs — the ids you pass as device/browser/OS " +
    "targeting on forecasts and line items. One tool, pick a `kind`: browsers, browser_languages, " +
    "bandwidth_groups, device_capabilities, device_categories, device_manufacturers, mobile_carriers, " +
    "mobile_devices, mobile_device_submodels, operating_systems, operating_system_versions (NOTE: version rows " +
    "carry no parent-OS reference — GAM does not expose one on that resource). " +
    "OUTPUT: id + name rows (plus kind-specific detail: browser/OS version numbers, carrier region, device " +
    "manufacturer). WHEN TO USE: resolving a device/browser/OS name to the id targeting needs, or listing what " +
    "can be targeted. Geo targets live on gam_geo_lookup; key-values on gam_targeting_keys.",
  inputSchema: {
    kind: z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]).describe("Which catalog to list."),
    search: z
      .string()
      .optional()
      .describe("Substring match on the display name (not supported for operating_system_versions, which has none)."),
  },
  defaultLimit: 100,
  maxLimit: 1000,
  resource: (ctx) => KINDS[ctx.args.kind as Kind],
  filter: (ctx) => {
    const search = ctx.args.search as string | undefined;
    if (!search || ctx.args.kind === "operating_system_versions") return undefined;
    return contains("displayName", search);
  },
  row: (raw, ctx) => {
    const kind = ctx.args.kind as Kind;
    return {
      id: idFromResourceName(raw.name),
      name: kind === "operating_system_versions" ? versionLabel(raw) : raw.displayName,
      // -1 is GAM's "unspecified" sentinel, not a version number. Emitting
      // micro:-1 invites arithmetic on it; omit the component instead.
      ...(raw.majorVersion !== undefined
        ? {
            version: {
              major: raw.majorVersion,
              ...(raw.minorVersion !== undefined && raw.minorVersion >= 0 ? { minor: raw.minorVersion } : {}),
              ...(raw.microVersion !== undefined && raw.microVersion >= 0 ? { micro: raw.microVersion } : {}),
            },
          }
        : {}),
      ...(raw.regionCode ? { regionCode: raw.regionCode } : {}),
      ...(raw.manufacturer ? { manufacturerId: idFromResourceName(raw.manufacturer) } : {}),
      ...(raw.mobileDevice ? { mobileDeviceId: idFromResourceName(raw.mobileDevice) } : {}),
    };
  },
  extra: (_rows, ctx) => ({
    kind: ctx.args.kind,
    // The OperatingSystemVersion resource carries ONLY major/minor/micro and
    // its own id — no reference to the operating system it belongs to. That is
    // a gap in GAM's API, not an omission here, and saying so beats letting a
    // caller conclude the rows are simply malformed.
    ...(ctx.args.kind === "operating_system_versions"
      ? {
          note:
            "GAM's OperatingSystemVersion resource carries NO reference to its parent operating system — the API " +
            "does not expose it on this endpoint, so a bare version like \"2.0\" cannot be attributed to an OS here. " +
            "Use kind=operating_systems for the OS list; for targeting, an OS id alone is usually what is wanted.",
        }
      : {}),
  }),
  ignoredInputs: (ctx) =>
    ctx.args.search && ctx.args.kind === "operating_system_versions" ? ["search (this resource has no display name)"] : [],
});
