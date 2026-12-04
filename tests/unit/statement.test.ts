import { describe, expect, it } from "vitest";
import { buildQueryText, statementXml } from "../../src/gam/soap/statement.js";

describe("SOAP Statement/PQL builder", () => {
  it("builds a WHERE query with LIMIT capped at 500", () => {
    expect(buildQueryText({ where: "status = :status", limit: 9999 })).toBe("WHERE status = :status LIMIT 500");
    expect(buildQueryText({ limit: 100, offset: 200 })).toBe("LIMIT 100 OFFSET 200");
  });

  it("supports ORDER BY with direction, rejecting garbage", () => {
    expect(buildQueryText({ orderBy: "id ASC", limit: 10 })).toBe("ORDER BY id ASC LIMIT 10");
    expect(() => buildQueryText({ orderBy: "id; DROP TABLE", limit: 10 })).toThrow(/Invalid ORDER BY/);
  });

  it("REJECTS quotes in WHERE — values must be bind variables", () => {
    expect(() => buildQueryText({ where: "name = 'sneaky'" })).toThrow(/bind variables/);
    expect(() => buildQueryText({ where: 'name = "x"' })).toThrow(/bind variables/);
  });

  it("rejects unsupported characters in WHERE", () => {
    expect(() => buildQueryText({ where: "id = :id; DELETE" })).toThrow(/unsupported characters/);
  });

  it("serializes typed bind variables", () => {
    const xml = statementXml({
      where: "orderId = :orderId AND name LIKE :name AND isArchived = :archived",
      limit: 50,
      values: { orderId: 123, name: "%front%", archived: false },
    });
    expect(xml).toContain("<query>WHERE orderId = :orderId AND name LIKE :name AND isArchived = :archived LIMIT 50</query>");
    expect(xml).toContain('<values><key>orderId</key><value xsi:type="NumberValue"><value>123</value></value></values>');
    expect(xml).toContain('<values><key>name</key><value xsi:type="TextValue"><value>%front%</value></value></values>');
    expect(xml).toContain('<values><key>archived</key><value xsi:type="BooleanValue"><value>false</value></value></values>');
  });

  it("XML-escapes string bind values", () => {
    const xml = statementXml({ where: "name = :name", limit: 1, values: { name: "a<b>&'\"" } });
    expect(xml).toContain("<value>a&lt;b&gt;&amp;&apos;&quot;</value>");
  });

  it("fails when a referenced bind variable is missing", () => {
    expect(() => statementXml({ where: "id = :id", limit: 1 })).toThrow(/:id referenced but not provided/);
  });

  it("fails when a provided bind variable is unreferenced (typo guard)", () => {
    expect(() => statementXml({ where: "id = :id", limit: 1, values: { id: 1, extra: 2 } })).toThrow(
      /:extra provided but not referenced/,
    );
  });
});
