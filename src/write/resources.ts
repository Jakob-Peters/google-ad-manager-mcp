import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG_DIR } from "../config.js";
import { restGet } from "../gam/rest/client.js";

/**
 * The entities the write engine knows, grouped into suites that are switched
 * on one at a time once verified (src/write/config.ts VERIFIED_SUITES).
 *
 * Which fields can be written is NOT hand-maintained: it is read from the
 * pinned discovery document. "Output only" fields are never sent; "Immutable"
 * fields may only be set on create. So when Google adds or locks a field,
 * re-pinning (npm run pin-discovery) updates the rules too.
 */

export type Operation =
  | "create"
  | "update"
  | "pause"
  | "resume"
  | "archive"
  | "unarchive"
  | "activate"
  | "deactivate"
  | "delete"
  | "submit"
  | "approve"
  | "disapprove"
  | "retract"
  | "reserve"
  | "release"
  | "reject"
  | "populate"
  | "enable_target_cpm"
  // proposals (programmatic guaranteed)
  | "request_buyer_review"
  | "request_buyer_accept"
  | "redraft"
  | "discard_draft"
  | "terminate"
  | "push_to_order"
  // child publishers (MCM)
  | "withdraw"
  | "renegotiate"
  | "resend_invitation"
  // live streams (DAI)
  | "pause_ads"
  | "refresh_playlists"
  // ad review center
  | "block"
  | "allow"
  | "label";

type Obj = Record<string, unknown>;

export interface ActionDef {
  /** REST batch method on the collection, e.g. "batchPause". */
  method: string;
  /** names: {names:[...]} · requests: {requests:[{name}]} */
  body: "names" | "requests";
  /**
   * The operation that undoes this one; undefined = cannot be undone (delete).
   * A function picks it from the state before (retract goes back to approved
   * or to pending, depending on where the order was).
   */
  inverse?: Operation | ((before: Obj) => Operation | undefined);
  /** What the read-back must show afterwards. */
  expect: Record<string, unknown>;
  /**
   * Fields GAM moves to one of several values (approve → APPROVED, or
   * PENDING_APPROVAL on networks with an approval workflow). The read-back
   * must show one of them; the plan shows the first.
   */
  allowed?: Record<string, string[]>;
  /** Statuses the action applies to; anything else is refused before sending. */
  from?: string[];
  /** Extra request fields the caller may set, e.g. allowOverbook. */
  options?: string[];
  /** The "...WithoutReservation(Changes)" method, used with options.withoutReservation. */
  withoutReservation?: string;
  /** Fields the action itself rewrites (enable_target_cpm rewrites the subrules): planned, not "unexpected". */
  touches?: string[];
  /** The method sits on another collection (targeting presets deactivate on "targetingPreset"). */
  collection?: string;
  /** A request body that is neither {names} nor {requests:[{name}]}: built from the name and the options. */
  build?: (name: string, options: Obj) => Obj;
  /** The options build() requires. */
  requiredOptions?: string[];
}

export interface EntityDef {
  key: string;
  /**
   * Nested collection: the parent field that holds the parent's resource name
   * (line item creative associations live under their line item). Ids for
   * these entities are "<parentId>/<id>".
   */
  parent?: { field: string; collection: string };
  suite: string;
  label: string;
  collection: string;
  schema: string;
  create: "single" | "batch" | "none";
  update: "patch" | "batch" | "none";
  actions: Partial<Record<Operation, ActionDef>>;
  /**
   * How "removing" a created entity is done, since GAM cannot delete most
   * things. undefined = GAM offers no archive or deactivate either: the only
   * honest undo is the " (archived)" name suffix.
   */
  removeWith?: Operation;
  /**
   * For entities with no display name, delete or archive (deals): the fields
   * that take a created one out of use, as its undo.
   */
  retire?: () => Obj;
  /** Read an object that has no GET (ad review center ads are only searchable). */
  read?: (resourceName: string, networkCode: string) => Promise<Obj>;
}

const LI_STATUSES = ["DRAFT", "PENDING_APPROVAL", "READY", "DELIVERING", "DELIVERY_EXTENDED", "INACTIVE", "PAUSED", "PAUSED_INVENTORY_RELEASED", "DISAPPROVED"];

const A = (
  method: string,
  inverse: ActionDef["inverse"],
  expect: Record<string, unknown>,
  body: "names" | "requests" = "names",
  more: Partial<ActionDef> = {},
): ActionDef => ({ method, body, inverse, expect, ...more });

// an order goes back to where it was before a retract
const unRetract = (before: Obj): Operation | undefined =>
  before.status === "APPROVED" ? "approve" : before.status === "PENDING_APPROVAL" ? "submit" : undefined;

export const ENTITIES: Record<string, EntityDef> = {
  company: {
    key: "company",
    suite: "campaign",
    label: "Company (advertiser / agency)",
    collection: "companies",
    schema: "GoogleAdsAdmanagerV1__Company",
    create: "single",
    update: "patch",
    actions: {},
  },
  order: {
    key: "order",
    suite: "campaign",
    label: "Order",
    collection: "orders",
    schema: "GoogleAdsAdmanagerV1__Order",
    create: "batch",
    update: "batch",
    actions: {
      // pausing an approved order pauses its line items; the order itself may stay APPROVED
      pause: A("batchPause", "resume", {}, "names", { allowed: { status: ["PAUSED", "APPROVED"] } }),
      resume: A("batchResume", "pause", {}, "names", { allowed: { status: ["APPROVED", "PENDING_APPROVAL", "DRAFT"] } }),
      archive: A("batchArchive", "unarchive", { archived: true }),
      unarchive: A("batchUnarchive", "archive", { archived: false }),
      delete: A("batchDelete", undefined, {}),
      // the approval workflow: draft → pending approval → approved (or disapproved)
      submit: A("batchSubmitForApproval", "retract", {}, "names", {
        allowed: { status: ["PENDING_APPROVAL", "APPROVED"] },
        options: ["skipInventoryCheck", "allowOverbook"],
        withoutReservation: "batchSubmitForApprovalWithoutReservationChanges",
      }),
      approve: A("batchApprove", "retract", {}, "names", {
        allowed: { status: ["APPROVED"] },
        options: ["skipInventoryCheck", "allowOverbook"],
        withoutReservation: "batchApproveWithoutReservation",
      }),
      disapprove: A("batchDisapprove", "submit", {}, "names", {
        allowed: { status: ["DISAPPROVED"] },
        withoutReservation: "batchDisapproveWithoutReservationChanges",
      }),
      retract: A("batchRetract", unRetract, {}, "names", {
        allowed: { status: ["DRAFT"] },
        withoutReservation: "batchRetractWithoutReservationChanges",
      }),
    },
    removeWith: "archive",
  },
  line_item: {
    key: "line_item",
    suite: "campaign",
    label: "Line item",
    collection: "lineItems",
    schema: "GoogleAdsAdmanagerV1__LineItem",
    create: "single",
    update: "patch",
    actions: {
      pause: A("batchPause", "resume", { status: "PAUSED" }),
      resume: A("batchResume", "pause", {}, "names", { allowed: { status: LI_STATUSES.filter((x) => x !== "PAUSED") } }),
      archive: A("batchArchive", "unarchive", { archived: true }),
      unarchive: A("batchUnarchive", "archive", { archived: false }),
      delete: A("batchDelete", undefined, {}),
      activate: A("batchActivate", "pause", {}, "names", { from: ["INACTIVE"], allowed: { status: ["READY", "DELIVERING", "DELIVERY_EXTENDED", "PENDING_APPROVAL"] } }),
      // reserving and releasing also move the computed status (INACTIVE → PAUSED_INVENTORY_RELEASED …)
      reserve: A("batchReserve", "release", { reservationStatus: "RESERVED" }, "names", { options: ["allowOverbook"], allowed: { status: LI_STATUSES } }),
      release: A("batchRelease", "reserve", { reservationStatus: "UNRESERVED" }, "names", { allowed: { status: LI_STATUSES } }),
    },
    removeWith: "archive",
  },
  contact: {
    key: "contact",
    suite: "campaign",
    label: "Contact (at an advertiser or agency)",
    collection: "contacts",
    schema: "GoogleAdsAdmanagerV1__Contact",
    create: "single",
    update: "patch",
    actions: {},
  },
  team: {
    key: "team",
    suite: "campaign",
    label: "Team",
    collection: "teams",
    schema: "GoogleAdsAdmanagerV1__Team",
    create: "single",
    update: "patch",
    actions: {
      activate: A("batchActivate", "deactivate", { status: "ACTIVE" }),
      deactivate: A("batchDeactivate", "activate", { status: "INACTIVE" }),
    },
    removeWith: "deactivate",
  },
  label: {
    key: "label",
    suite: "campaign",
    label: "Label",
    collection: "labels",
    schema: "GoogleAdsAdmanagerV1__Label",
    create: "single",
    update: "patch",
    actions: {
      activate: A("batchActivate", "deactivate", { active: true }),
      deactivate: A("batchDeactivate", "activate", { active: false }),
    },
    removeWith: "deactivate",
  },
  private_auction: {
    key: "private_auction",
    suite: "deals",
    label: "Private auction",
    collection: "privateAuctions",
    schema: "GoogleAdsAdmanagerV1__PrivateAuction",
    create: "single",
    update: "patch",
    actions: {},
  },
  private_auction_deal: {
    key: "private_auction_deal",
    suite: "deals",
    label: "Private auction deal",
    collection: "privateAuctionDeals",
    schema: "GoogleAdsAdmanagerV1__PrivateAuctionDeal",
    create: "single",
    update: "patch",
    actions: {},
    // a deal has no name, archive or delete in the API: undoing one ends it now
    retire: () => ({ endTime: new Date(Date.now() + 5 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "Z") }),
  },
  creative: {
    key: "creative",
    suite: "creatives",
    label: "Creative",
    collection: "creatives",
    schema: "GoogleAdsAdmanagerV1__Creative",
    create: "single",
    update: "patch",
    // needs the network feature ACTIVATE_AND_DEACTIVATE_CREATIVES (REST and SOAP alike);
    // without it GAM answers FEATURE_ERROR_MISSING_FEATURE
    actions: {
      activate: A("batchActivate", "deactivate", {}),
      deactivate: A("batchDeactivate", "activate", {}),
    },
    // GAM cannot delete creatives, and deactivating needs a network feature most
    // networks lack: removing one marks its name with the suffix
  },
  line_item_creative: {
    key: "line_item_creative",
    suite: "creatives",
    label: "Line item creative association",
    collection: "creatives",
    parent: { field: "lineItem", collection: "lineItems" },
    schema: "GoogleAdsAdmanagerV1__LineItemCreativeAssociation",
    create: "single",
    update: "patch",
    actions: {
      activate: A("batchActivate", "deactivate", { status: "ACTIVE" }),
      deactivate: A("batchDeactivate", "activate", { status: "INACTIVE" }),
      delete: A("batchDelete", undefined, {}),
    },
    removeWith: "deactivate",
  },
  custom_targeting_key: {
    key: "custom_targeting_key",
    suite: "key_values",
    label: "Key-value key",
    collection: "customTargetingKeys",
    schema: "GoogleAdsAdmanagerV1__CustomTargetingKey",
    create: "single",
    update: "patch",
    actions: {
      activate: A("batchActivate", "deactivate", { status: "ACTIVE" }),
      deactivate: A("batchDeactivate", "activate", { status: "INACTIVE" }),
    },
    removeWith: "deactivate",
  },
  custom_targeting_value: {
    key: "custom_targeting_value",
    suite: "key_values",
    label: "Key-value value",
    collection: "customTargetingValues",
    schema: "GoogleAdsAdmanagerV1__CustomTargetingValue",
    create: "single",
    update: "patch",
    actions: {
      activate: A("batchActivate", "deactivate", { status: "ACTIVE" }, "requests"),
      deactivate: A("batchDeactivate", "activate", { status: "INACTIVE" }, "requests"),
    },
    removeWith: "deactivate",
  },
};

type Disc = {
  resources: { networks: { resources: Record<string, { methods: Record<string, { request?: { $ref: string }; response?: { $ref: string } }> }> } };
  schemas: Record<string, { properties?: Record<string, Prop> }>;
};
let discCache: Disc | undefined;
const disc = (): Disc => (discCache ??= JSON.parse(readFileSync(join(CATALOG_DIR, "discovery.json"), "utf-8")) as Disc);

/**
 * An entity built from the discovery document: create/patch and every
 * batch action it offers, with the inverse each one has and the status the
 * read-back must show. Used for the areas with no special rules.
 */
function generated(key: string, collection: string, suite: string, label: string): EntityDef {
  const d = disc();
  const methods = d.resources.networks.resources[collection]!.methods;
  const schema = methods.get!.response!.$ref;
  const props = d.schemas[schema]?.properties ?? {};
  const statusRef = props.status?.$ref;
  const statuses = (props.status?.enum ?? (statusRef ? (d.schemas[statusRef] as { enum?: string[] } | undefined)?.enum : undefined) ?? []).filter(
    (v) => !v.endsWith("_UNSPECIFIED"),
  );
  const has = (m: string) => Boolean(methods[m]);
  const body = (m: string): "names" | "requests" =>
    Object.keys(d.schemas[methods[m]!.request!.$ref]?.properties ?? {}).includes("names") ? "names" : "requests";
  const status = (...v: string[]) => (statuses.length ? { allowed: { status: v.filter((x) => statuses.includes(x)) } } : {});
  const actions: EntityDef["actions"] = {};
  if (has("batchActivate")) actions.activate = A("batchActivate", has("batchDeactivate") ? "deactivate" : has("batchArchive") ? "archive" : undefined, {}, body("batchActivate"), status("ACTIVE"));
  if (has("batchDeactivate")) actions.deactivate = A("batchDeactivate", has("batchActivate") ? "activate" : undefined, {}, body("batchDeactivate"), status("INACTIVE"));
  if (has("batchArchive")) {
    actions.archive = props.archived
      ? A("batchArchive", has("batchUnarchive") ? "unarchive" : undefined, { archived: true }, body("batchArchive"))
      : A("batchArchive", has("batchUnarchive") ? "unarchive" : has("batchActivate") ? "activate" : undefined, {}, body("batchArchive"), status("ARCHIVED"));
  }
  if (has("batchUnarchive")) actions.unarchive = A("batchUnarchive", "archive", props.archived ? { archived: false } : {}, body("batchUnarchive"));
  if (has("batchSubmitForApproval")) actions.submit = A("batchSubmitForApproval", has("batchDeactivate") ? "deactivate" : undefined, {}, body("batchSubmitForApproval"));
  if (has("batchApprove")) actions.approve = A("batchApprove", has("batchReject") ? "reject" : undefined, {}, body("batchApprove"));
  if (has("batchReject")) actions.reject = A("batchReject", has("batchApprove") ? "approve" : undefined, {}, body("batchReject"));
  if (has("batchPopulate")) actions.populate = A("batchPopulate", undefined, {}, body("batchPopulate"));
  if (has("batchEnableTargetCpm")) actions.enable_target_cpm = A("batchEnableTargetCpm", undefined, {}, body("batchEnableTargetCpm"), { touches: ["pricingSubrules"] });
  // which extra request fields an action takes, beside the names (allowOverbook, reason)
  const extra = (m: string) => Object.keys(d.schemas[methods[m]!.request!.$ref]?.properties ?? {}).filter((f) => f !== "names" && f !== "requests" && f !== "parent");
  const one = (m: string, op: Operation, inverse?: Operation, more: Partial<ActionDef> = {}) => {
    if (has(m)) actions[op] = A(m, inverse, {}, body(m), { ...(extra(m).length ? { options: extra(m) } : {}), ...more });
  };
  one("batchDelete", "delete");
  one("batchPause", "pause", has("batchResume") ? "resume" : undefined, status("PAUSED"));
  one("batchResume", "resume", has("batchPause") ? "pause" : undefined);
  one("batchReserve", "reserve", has("batchRelease") ? "release" : undefined);
  one("batchRelease", "release", has("batchReserve") ? "reserve" : undefined);
  one("batchRequestBuyerReview", "request_buyer_review");
  one("batchRequestBuyerAccept", "request_buyer_accept");
  one("batchRedraft", "redraft");
  one("batchDiscardDraft", "discard_draft");
  one("batchTerminate", "terminate");
  one("batchPushToOrder", "push_to_order");
  one("batchWithdraw", "withdraw");
  one("batchResendInvitationEmails", "resend_invitation");
  one("batchPauseAds", "pause_ads", has("batchActivate") ? "activate" : undefined, status("ADS_PAUSED"));
  one("batchRefreshMasterPlaylists", "refresh_playlists");
  if (has("batchRenegotiateAgreements")) {
    // a new revenue share (and/or delegation) for an MCM child: the request carries the new terms
    actions.renegotiate = A("batchRenegotiateAgreements", undefined, {}, "requests", {
      options: ["parentRevenueShareMillipercent", "delegationType", "sellerId", "emailAddress", "displayName", "network"],
      build: (name, o) => ({ requests: [{ name, ...o }] }),
    });
  }
  return {
    key,
    suite,
    label,
    collection,
    schema,
    create: has("create") ? "single" : has("batchCreate") ? "batch" : "none",
    update: has("patch") ? "patch" : has("batchUpdate") ? "batch" : "none",
    actions,
    removeWith: actions.archive ? "archive" : actions.deactivate ? "deactivate" : undefined,
  };
}

// Where the API's own actions fail (404 on these batch actions, verified on a
// test network), the removal falls back to what does work.
const REMOVE_WITH: Record<string, Operation | null> = { native_style: "deactivate", site: null };

// methods GAM files under another name (a typo in the API: "targetingPreset", singular).
// Its "batchDeactivate" removes the preset for good (it reads 404 afterwards): a delete.
const EXTRA_ACTIONS: Record<string, Partial<Record<Operation, ActionDef>>> = {
  targeting_preset: {
    delete: A("batchDeactivate", undefined, {}, "requests", { collection: "targetingPreset", build: (name) => ({ requests: [{ name }] }) }),
  },
};

const GENERATED: Array<[string, string, string, string]> = [
  ["ad_unit", "adUnits", "inventory", "Ad unit"],
  ["placement", "placements", "inventory", "Placement"],
  ["site", "sites", "inventory", "Site"],
  ["application", "applications", "inventory", "Mobile app"],
  ["pricing_rule", "pricingRules", "yield", "Pricing rule"],
  ["yield_group", "yieldGroups", "yield", "Yield group"],
  ["targeting_preset", "targetingPresets", "yield", "Targeting preset"],
  ["native_style", "nativeStyles", "creatives", "Native style"],
  ["creative_set", "creativeSets", "creatives", "Creative set"],
  ["custom_field", "customFields", "admin", "Custom field"],
  ["user", "users", "users", "User"],
  ["audience_segment", "audienceSegments", "audiences", "Audience segment"],
  ["viewability_provider", "viewabilityProviders", "admin", "Viewability provider"],
  ["cdn_config", "cdnConfigs", "video", "CDN config"],
  ["dai_authentication_key", "daiAuthenticationKeys", "video", "DAI authentication key"],
  ["dai_encoding_profile", "daiEncodingProfiles", "video", "DAI encoding profile"],
  ["entity_signals_mapping", "entitySignalsMappings", "audiences", "Entity signals mapping"],
  ["content_bundle", "contentBundles", "video", "Content bundle"],
  ["report", "reports", "admin", "Saved report"],
  ["suggested_ad_unit", "suggestedAdUnits", "extras", "Suggested ad unit"],
  ["creative_wrapper", "creativeWrappers", "extras", "Creative wrapper"],
  ["partner", "partners", "extras", "Partner"],
  ["forecast_adjustment", "forecastAdjustments", "forecasting", "Forecast adjustment"],
  ["traffic_forecast_segment", "trafficForecastSegments", "forecasting", "Traffic forecast segment"],
  ["proposal", "proposals", "proposals", "Proposal (programmatic guaranteed)"],
  ["proposal_line_item", "proposalLineItems", "proposals", "Proposal line item"],
  ["ad_product", "adProducts", "proposals", "Ad product"],
  ["child_publisher", "childPublishers", "mcm", "Child publisher (MCM)"],
  ["ad_rule", "adRules", "video", "Video ad rule"],
  ["ad_spot", "adSpots", "video", "Ad spot"],
  ["break_template", "breakTemplates", "video", "Break template"],
  ["live_stream", "liveStreams", "video", "Live stream (DAI)"],
  ["slate", "slates", "video", "Slate (DAI)"],
  ["cms_metadata_key", "cmsMetadataKeys", "video", "CMS metadata key"],
  ["cms_metadata_value", "cmsMetadataValues", "video", "CMS metadata value"],
];
for (const [key, collection, suite, label] of GENERATED) {
  const e = generated(key, collection, suite, label);
  Object.assign(e.actions, EXTRA_ACTIONS[key] ?? {});
  if (EXTRA_ACTIONS[key]?.delete && !e.removeWith) e.removeWith = "delete";
  if (key in REMOVE_WITH) e.removeWith = REMOVE_WITH[key] ?? undefined;
  // an archived native style reads 404, so an archive can never be verified
  if (key === "native_style") delete e.actions.archive;
  ENTITIES[key] = e;
}

// Ad review center: ads under a web property (ca-pub code), found by search only.
// Block and allow answer with a long-running operation; apply waits for it.
ENTITIES.ad_review_center_ad = {
  key: "ad_review_center_ad",
  suite: "ad_review",
  label: "Ad review center ad",
  collection: "adReviewCenterAds",
  parent: { field: "webProperty", collection: "webProperties" },
  schema: "GoogleAdsAdmanagerV1__AdReviewCenterAd",
  create: "none",
  update: "none",
  actions: {
    block: A("batchBlock", "allow", { status: "BLOCKED" }),
    allow: A("batchAllow", "block", { status: "ALLOWED" }),
    // options: add / remove = label ids (fetchCustomLabels lists them)
    label: A("batchApplyCustomLabels", undefined, {}, "names", {
      options: ["add", "remove"],
      touches: ["labelIds"],
      build: (name, o) => ({
        ...(Array.isArray(o.add) && o.add.length ? { addLabels: { names: [name], labelIds: o.add } } : {}),
        ...(Array.isArray(o.remove) && o.remove.length ? { removeLabels: { names: [name], labelIds: o.remove } } : {}),
      }),
    }),
  },
  read: async (resourceName, networkCode) => {
    const [parent, id] = resourceName.split("/adReviewCenterAds/");
    const res = (await restGet(`${parent}/adReviewCenterAds:search`, networkCode, { params: { adReviewCenterAdId: id! } })) as { adReviewCenterAds?: Obj[] };
    const ad = res.adReviewCenterAds?.find((a) => a.name === resourceName);
    if (!ad) throw new Error(`404 NOT_FOUND: ad review center ad ${resourceName} was not found by search.`);
    return ad;
  },
};

/** Does this entity have a display name (so a removal can be marked with the suffix)? */
export function hasDisplayName(entity: EntityDef): boolean {
  return Boolean(schemas()[entity.schema]?.properties?.displayName);
}

/**
 * Has this object ever delivered? Deleting erases it from GAM's history, so
 * only something that never served may be deleted; anything else is archived.
 */
export function hasServed(entity: EntityDef, obj: Record<string, unknown>): boolean {
  if (entity.key === "order") return Number(obj.impressionsDelivered ?? 0) > 0;
  if (entity.key === "line_item") return Number((obj.stats as { impressionsDelivered?: string } | undefined)?.impressionsDelivered ?? 0) > 0;
  return false;
}

/** Suffix added to the display name when something is archived as a "removal". */
export const ARCHIVED_SUFFIX = " (archived)";

interface FieldRule {
  outputOnly: boolean;
  immutable: boolean;
  required: boolean;
  /** allowed values for an enum field (the *_UNSPECIFIED placeholder left out) */
  values?: string[];
}

type Prop = { description?: string; enum?: string[]; type?: string; $ref?: string; items?: { $ref?: string; enum?: string[] } };
let schemaCache: Record<string, { properties?: Record<string, Prop> }> | undefined;

function schemas() {
  if (!schemaCache) {
    const doc = JSON.parse(readFileSync(join(CATALOG_DIR, "discovery.json"), "utf-8")) as {
      schemas: Record<string, { properties?: Record<string, Prop> }>;
    };
    schemaCache = doc.schemas;
  }
  return schemaCache;
}

export function fieldRules(entity: EntityDef): Record<string, FieldRule> {
  const props = schemas()[entity.schema]?.properties ?? {};
  const out: Record<string, FieldRule> = {};
  for (const [field, def] of Object.entries(props)) {
    const d = def.description ?? "";
    out[field] = {
      outputOnly: /^Output only\./i.test(d),
      immutable: /\bImmutable\b/.test(d),
      required: /^Required\./.test(d),
      ...((def.enum ?? def.items?.enum) ? { values: (def.enum ?? def.items!.enum!).filter((v) => !v.endsWith("_UNSPECIFIED")) } : {}),
    };
  }
  return out;
}

/**
 * Drops output-only fields nested inside an object (top-level ones such as
 * status stay: actions are verified on them). GAM regenerates some on every
 * read, e.g. a VAST creative's signed vastPreviewUrl, which would otherwise
 * look like someone changed the object between plan and apply.
 */
export function withoutNestedOutputOnly(entity: EntityDef, obj: Obj): Obj {
  const all = schemas();
  const strip = (schema: string | undefined, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((v) => strip(schema, v));
    const props = schema ? all[schema]?.properties : undefined;
    if (!props || !value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Obj)
        .filter(([k]) => !/^Output only\./i.test(props[k]?.description ?? ""))
        .map(([k, v]) => [k, strip(props[k]?.$ref ?? props[k]?.items?.$ref, v)]),
    );
  };
  const props = all[entity.schema]?.properties ?? {};
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, strip(props[k]?.$ref ?? props[k]?.items?.$ref, v)]));
}

/** Fields a plan compares and verifies: everything the API lets us write. */
export function comparableFields(entity: EntityDef): string[] {
  return Object.entries(fieldRules(entity))
    .filter(([f, r]) => !r.outputOnly && f !== "name")
    .map(([f]) => f);
}

/**
 * Rejects fields the API would ignore or refuse, before anything is sent, so a
 * plan never shows a change that cannot happen.
 */
export function assertWritableFields(entity: EntityDef, fields: Record<string, unknown>, operation: "create" | "update"): void {
  const rules = fieldRules(entity);
  const problems: string[] = [];
  for (const field of Object.keys(fields)) {
    const rule = rules[field];
    if (!rule) problems.push(`${field}: not a field of ${entity.label}`);
    else if (rule.outputOnly) {
      // say which field to write instead, when there is one (endTime → targetEndTime)
      const instead = Object.keys(rules).find((f) => f.toLowerCase() === `target${field}`.toLowerCase() && !rules[f]!.outputOnly);
      problems.push(`${field}: output only, GAM sets it${instead ? `; write ${instead} instead` : ""}`);
    }
    else if (rule.immutable && operation === "update") problems.push(`${field}: immutable, can only be set on create`);
    else if (field === "name") problems.push("name: the resource name is set by GAM");
    else if (rule.values) {
      const given = Array.isArray(fields[field]) ? (fields[field] as unknown[]) : [fields[field]];
      const bad = given.filter((v) => typeof v === "string" && !rule.values!.includes(v));
      if (bad.length) problems.push(`${field}: "${bad.join('", "')}" is not one of ${rule.values.join(", ")}`);
    }
  }
  // inside objects too: GAM refuses an unknown or output-only nested field only at apply
  const props = schemas()[entity.schema]?.properties ?? {};
  for (const [field, value] of Object.entries(fields)) {
    const ref = props[field]?.$ref ?? props[field]?.items?.$ref;
    if (ref) problems.push(...nestedProblems(ref, value, field));
  }
  if (operation === "create") {
    for (const [field, rule] of Object.entries(rules)) {
      if (rule.required && !rule.outputOnly && field !== "name" && fields[field] === undefined) problems.push(`${field}: required`);
    }
  }
  if (problems.length) {
    throw new Error(`Cannot ${operation} ${entity.label}: ${problems.join("; ")}.`);
  }
}

/** Unknown, output-only and bad enum fields at any depth below a top-level field. */
function nestedProblems(schema: string, value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => nestedProblems(schema, v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  const o = value as Record<string, unknown>;
  if ("__file" in o || ("file" in o && Object.keys(o).length === 1)) return []; // an asset file reference
  const props = schemas()[schema]?.properties;
  if (!props || !Object.keys(props).length) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    const prop = props[k];
    const at = `${path}.${k}`;
    if (!prop) { out.push(`${at}: not a field here (known: ${Object.keys(props).join(", ")})`); continue; }
    if (/^Output only\./i.test(prop.description ?? "")) { out.push(`${at}: output only, GAM sets it`); continue; }
    const values = (prop.enum ?? prop.items?.enum)?.filter((x) => !x.endsWith("_UNSPECIFIED"));
    if (values) {
      const bad = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && !values.includes(x));
      if (bad.length) out.push(`${at}: "${bad.join('", "')}" is not one of ${values.join(", ")}`);
    }
    const ref = prop.$ref ?? prop.items?.$ref;
    if (ref) out.push(...nestedProblems(ref, v, at));
  }
  return out;
}

export function entityFor(key: string, suites: string[]): EntityDef {
  const entity = ENTITIES[key];
  if (!entity) throw new Error(`Unknown entity "${key}". Known: ${Object.keys(ENTITIES).join(", ")}.`);
  if (!suites.includes(entity.suite)) {
    throw new Error(`The "${entity.suite}" write suite is not enabled (GAM_WRITE_SUITES=${suites.join(",")}).`);
  }
  return entity;
}
