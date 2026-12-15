import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));

const { audited, auditEnabled, resetAuditChain, verifyAuditFile, withPlan } = await import("../../src/write/audit.js");
const { restPost, restGet } = await import("../../src/gam/rest/client.js");

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const lines = (f: string) => readFileSync(f, "utf-8").trim().split("\n").map((l) => JSON.parse(l));

describe("audit trail", () => {
  let file: string;
  beforeEach(() => {
    file = join(mkdtempSync(join(tmpdir(), "gama-")), "audit.jsonl");
    resetAuditChain();
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_AUDIT;
    delete process.env.GAM_WRITE_AUDIT_TOKEN;
  });

  it("is off by default and writes nothing", async () => {
    expect(auditEnabled()).toBe(false);
    vi.mocked(fetch).mockResolvedValueOnce(ok({ orders: [] }));
    await restPost("networks/2222/orders:batchUpdate", "2222", { requests: [] });
    expect(vi.mocked(fetch).mock.calls).toHaveLength(1);
  });

  it("records a write before it is sent and GAM's answer after, tied to the plan", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    vi.mocked(fetch).mockResolvedValueOnce(ok({ orders: [{ name: "networks/2222/orders/1" }] }));
    await withPlan("plan_x", () => restPost("networks/2222/orders:batchUpdate", "2222", { requests: [{ order: { notes: "x" } }] }));
    const [req, res] = lines(file);
    expect(req).toMatchObject({ phase: "request", planId: "plan_x", method: "POST", path: "networks/2222/orders:batchUpdate", body: { requests: [{ order: { notes: "x" } }] }, prev: null });
    expect(res).toMatchObject({ phase: "response", call: req.call, ok: true, response: { orders: [{ name: "networks/2222/orders/1" }] }, prev: req.hash });
  });

  it("records a refused write with GAM's error", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: { status: "INVALID_ARGUMENT", message: "bad" } }), { status: 400 }));
    await expect(restPost("networks/2222/orders:batchUpdate", "2222", {})).rejects.toThrow();
    expect(lines(file)[1]).toMatchObject({ phase: "response", ok: false, error: expect.stringMatching(/bad/) });
  });

  it("does not audit reads", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    vi.mocked(fetch).mockResolvedValueOnce(ok({}));
    await restGet("networks/2222/orders/1", "2222");
    expect(verifyAuditFile(file)).toEqual({ entries: 0, intact: true });
  });

  it("sends nothing to GAM when the audit cannot be written", async () => {
    process.env.GAM_WRITE_AUDIT = "https://audit.example.com/in";
    vi.mocked(fetch).mockResolvedValueOnce(new Response("no", { status: 503 }));
    await expect(restPost("networks/2222/orders:batchUpdate", "2222", {})).rejects.toThrow(/Not sent: the audit trail/);
    expect(vi.mocked(fetch).mock.calls.map(([u]) => String(u))).toEqual(["https://audit.example.com/in"]);
  });

  it("posts each entry to an https sink with the bearer token", async () => {
    process.env.GAM_WRITE_AUDIT = "https://audit.example.com/in";
    process.env.GAM_WRITE_AUDIT_TOKEN = "s3cret";
    vi.mocked(fetch).mockImplementation(async () => ok({}));
    await audited("POST", "networks/2222/orders:batchUpdate", "2222", {}, async () => ({ done: true }));
    const sinkCalls = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith("https://audit."));
    expect(sinkCalls).toHaveLength(2);
    expect((sinkCalls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer s3cret" });
  });

  it("never writes asset bytes, only their size", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    await audited("POST", "networks/2222/creatives", "2222", { imageCreative: { primaryImageAsset: { fileName: "a.png", assetByteArray: "AAAA" } } }, async () => ({}));
    expect(readFileSync(file, "utf-8")).not.toContain("AAAA");
    expect(lines(file)[0].body.imageCreative.primaryImageAsset.assetByteArray).toBe("<3 bytes>");
  });

  it("detects an edited, a removed and an inserted line", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    for (let i = 0; i < 3; i++) await audited("POST", `networks/2222/orders:batchUpdate`, "2222", { i }, async () => ({ i }));
    expect(verifyAuditFile(file)).toEqual({ entries: 6, intact: true });
    const original = readFileSync(file, "utf-8").trim().split("\n");

    writeFileSync(file, original.map((l, i) => (i === 2 ? l.replace('"i":1', '"i":9') : l)).join("\n"));
    expect(verifyAuditFile(file)).toMatchObject({ intact: false, brokenAtLine: 3, reason: expect.stringMatching(/edited/) });

    writeFileSync(file, original.filter((_, i) => i !== 2).join("\n"));
    expect(verifyAuditFile(file)).toMatchObject({ intact: false, brokenAtLine: 3, reason: expect.stringMatching(/removed or inserted/) });

    writeFileSync(file, [...original.slice(0, 2), original[0], ...original.slice(2)].join("\n"));
    expect(verifyAuditFile(file)).toMatchObject({ intact: false, brokenAtLine: 3 });
  });

  it("continues the chain of an existing file after a restart", async () => {
    process.env.GAM_WRITE_AUDIT = `file:${file}`;
    await audited("POST", "networks/2222/orders:batchUpdate", "2222", {}, async () => ({}));
    resetAuditChain();
    await audited("POST", "networks/2222/orders:batchUpdate", "2222", {}, async () => ({}));
    expect(verifyAuditFile(file)).toEqual({ entries: 4, intact: true });
  });
});
