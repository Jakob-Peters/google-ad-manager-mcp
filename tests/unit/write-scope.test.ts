import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertInScope } from "../../src/write/scope.js";
import { ENTITIES } from "../../src/write/resources.js";

const PROD = "1111";
const ADV = `networks/${PROD}/companies/42`;

describe("production sandbox: writes confined to named objects under one advertiser", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_AD_MANAGER_NETWORK_CODE", PROD);
    vi.stubEnv("GAM_WRITE_SCOPE_PREFIX", "SANDBOX – ");
    vi.stubEnv("GAM_WRITE_SCOPE_ADVERTISER", "42");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("does not apply to other networks", async () => {
    await expect(assertInScope("2222", ENTITIES.order!, "update", {}, { displayName: "anything" })).resolves.toBeUndefined();
  });
  it("refuses production writes when no sandbox is set", async () => {
    vi.stubEnv("GAM_WRITE_SCOPE_PREFIX", "");
    await expect(assertInScope(PROD, ENTITIES.team!, "create", { displayName: "SANDBOX – t" }, undefined)).rejects.toThrow(/need a sandbox/);
  });
  it("allows a named create under the advertiser", async () => {
    await expect(assertInScope(PROD, ENTITIES.creative!, "create", { displayName: "SANDBOX – c", advertiser: ADV }, undefined)).resolves.toBeUndefined();
  });
  it("refuses unnamed objects, other advertisers and renames out of the sandbox", async () => {
    await expect(assertInScope(PROD, ENTITIES.order!, "update", { notes: "x" }, { displayName: "TEST", advertiser: ADV })).rejects.toThrow(/not named SANDBOX/);
    await expect(assertInScope(PROD, ENTITIES.creative!, "create", { displayName: "SANDBOX – c", advertiser: `networks/${PROD}/companies/7` }, undefined)).rejects.toThrow(/advertiser/);
    await expect(assertInScope(PROD, ENTITIES.team!, "update", { displayName: "Sales" }, { displayName: "SANDBOX – t" })).rejects.toThrow(/out of the sandbox/);
  });
});

describe("production sandbox: inventory stays inside the sandbox ad unit", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_AD_MANAGER_NETWORK_CODE", PROD);
    vi.stubEnv("GAM_WRITE_SCOPE_PREFIX", "SANDBOX – ");
    vi.stubEnv("GAM_WRITE_SCOPE_ADVERTISER", "42");
    vi.stubEnv("GAM_WRITE_SCOPE_AD_UNIT", "900");
  });
  afterEach(() => vi.unstubAllEnvs());
  const floor = (targeting: unknown) => ({ displayName: "SANDBOX – floor", targeting, pricingSubrules: [] });

  it("allows a floor on the sandbox ad unit", async () => {
    await expect(assertInScope(PROD, ENTITIES.pricing_rule!, "create", floor({ inventoryTargeting: { targetedAdUnits: [{ adUnit: `networks/${PROD}/adUnits/900` }] } }), undefined)).resolves.toBeUndefined();
  });
  it("refuses a floor across the whole network, even when named for the sandbox", async () => {
    await expect(assertInScope(PROD, ENTITIES.pricing_rule!, "create", floor({ geoTargeting: { targetedGeos: ["g/1"] } }), undefined)).rejects.toThrow(/whole network/);
  });
  it("refuses targeting anything without the sandbox ad unit set", async () => {
    vi.stubEnv("GAM_WRITE_SCOPE_AD_UNIT", "");
    await expect(assertInScope(PROD, ENTITIES.pricing_rule!, "create", floor({ inventoryTargeting: { targetedAdUnits: [{ adUnit: `networks/${PROD}/adUnits/900` }] } }), undefined)).rejects.toThrow(/GAM_WRITE_SCOPE_AD_UNIT/);
  });
});
