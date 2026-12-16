import { z } from "zod";
import { describe, expect, it } from "vitest";

const { ALL_TOOLS } = await import("../../src/tools/index.js");

/** Paths of object schemas that accept unknown fields (they would be dropped silently). */
function openObjects(node: any, path: string): string[] {
  if (!node || typeof node !== "object") return [];
  const own = node.properties && node.additionalProperties !== false ? [path] : [];
  return own.concat(Object.entries(node).flatMap(([key, child]) => openObjects(child, `${path}.${key}`)));
}

describe("tool input schemas", () => {
  it("refuse unknown fields at every level", () => {
    const open = ALL_TOOLS.flatMap((t) => openObjects(z.toJSONSchema(z.strictObject(t.inputSchema), { io: "input" }), t.name));
    expect(open).toEqual([]);
  });

  it("name the misspelled field in a nested filter", () => {
    const report = ALL_TOOLS.find((t) => t.name === "gam_run_report")!;
    const result = z.strictObject(report.inputSchema).safeParse({
      dimensions: ["DATE"], metrics: ["IMPRESSIONS"], where: [{ dimension: "ORDER_ID", values: ["1"], oprator: "NOT_IN" }],
    });
    expect(result.error?.issues.some((i) => i.code === "unrecognized_keys" && i.keys.includes("oprator"))).toBe(true);
  });

  it("say how long an overlong feedback message was", () => {
    const feedback = ALL_TOOLS.find((t) => t.name === "gam_submit_feedback")!;
    const result = z.object(feedback.inputSchema).safeParse({ message: "x".repeat(4001), severity: "annoyance" });
    expect(result.error?.issues[0].message).toContain("received 4001");
  });
});
