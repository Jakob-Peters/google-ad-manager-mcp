import { describe, expect, it } from "vitest";
import { RequestQueue } from "../../src/gam/queue.js";

describe("RequestQueue", () => {
  it("serializes requests with minimum spacing", async () => {
    const queue = new RequestQueue("test", 25);
    const stamps: number[] = [];
    await Promise.all([
      queue.add(async () => stamps.push(Date.now())),
      queue.add(async () => stamps.push(Date.now())),
      queue.add(async () => stamps.push(Date.now())),
    ]);
    expect(stamps.length).toBe(3);
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(20);
    expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(20);
  });

  it("retries transient failures (429/503) with backoff, then succeeds", async () => {
    const queue = new RequestQueue("test", 1, 3);
    let attempts = 0;
    const result = await queue.add(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("HTTP 429 RESOURCE_EXHAUSTED");
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  }, 15_000);

  it("never resends a write after a timeout or 5xx (it may have landed), but retries a write refused for quota", async () => {
    const queue = new RequestQueue("test", 1, 3);
    let attempts = 0;
    await expect(queue.add(async () => { attempts += 1; throw new Error("HTTP 503 UNAVAILABLE"); }, "POST create", true)).rejects.toThrow(/503/);
    expect(attempts).toBe(1);
    attempts = 0;
    const ok = await queue.add(async () => { attempts += 1; if (attempts < 2) throw new Error("HTTP 429 RESOURCE_EXHAUSTED"); return "ok"; }, "POST create", true);
    expect(ok).toBe("ok");
    expect(attempts).toBe(2);
  }, 15_000);

  it("does NOT retry non-transient failures", async () => {
    const queue = new RequestQueue("test", 1, 3);
    let attempts = 0;
    await expect(
      queue.add(async () => {
        attempts += 1;
        throw new Error("INVALID_ARGUMENT: bad filter");
      }),
    ).rejects.toThrow(/INVALID_ARGUMENT/);
    expect(attempts).toBe(1);
  });

  it("gives up after maxRetries on persistent transient failures", async () => {
    const queue = new RequestQueue("test", 1, 2);
    let attempts = 0;
    await expect(
      queue.add(async () => {
        attempts += 1;
        throw new Error("503 Service Unavailable");
      }),
    ).rejects.toThrow(/503/);
    expect(attempts).toBe(3); // 1 initial + 2 retries
  }, 15_000);

  it("retries GamError-translated QUOTA messages (locks the RETRYABLE/translateError coupling)", async () => {
    const queue = new RequestQueue("test", 1, 1);
    let attempts = 0;
    const result = await queue.add(async () => {
      attempts += 1;
      if (attempts < 2) throw new Error("GAM quota hit EXCEEDED_QUOTA (shared per network). Wait ~5s");
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  }, 15_000);

  it("does NOT retry when a bare 429 appears inside an entity id", async () => {
    const queue = new RequestQueue("test", 1, 3);
    let attempts = 0;
    await expect(
      queue.add(async () => {
        attempts += 1;
        throw new Error("NOT_FOUND: order 429 does not exist");
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    expect(attempts).toBe(1);
  });

  it("keeps later tasks alive when an earlier one fails", async () => {
    const queue = new RequestQueue("test", 1, 0);
    const failing = queue.add(async () => {
      throw new Error("boom");
    });
    const ok = queue.add(async () => "fine");
    await expect(failing).rejects.toThrow("boom");
    await expect(ok).resolves.toBe("fine");
  });
});
