import { describe, expect, it } from "vitest";
import { checkRestFields } from "../../scripts/check-rest-fields.js";

/**
 * Guards the phantom-field bug class: v1 shipped four fields the REST API does
 * not define (`creativeSizeType`, `parentPath.adUnit`, `uniqueName`/
 * `isRequired`, `childNetwork`). Each cost a review round; one of them would
 * have reported healthy line items as BROKEN. TypeScript cannot see it — the
 * interface is ours — so we validate against Google's own discovery schema.
 */
describe("REST response interfaces match the pinned discovery schema", () => {
  const result = checkRestFields(process.cwd());

  it("declares no fields the API does not define", () => {
    const phantoms = result.issues.map(
      (i) => `${i.file} ${i.iface}.${i.path ? i.path + "." : ""}${i.field} not in ${i.schema}`,
    );
    expect(phantoms).toEqual([]);
  });

  it("maps every Rest* interface to a schema (add @gam-schema when the name differs)", () => {
    expect(result.unchecked).toEqual([]);
  });

  it("actually checks a meaningful number of interfaces", () => {
    expect(result.checked.length).toBeGreaterThanOrEqual(20);
  });
});
