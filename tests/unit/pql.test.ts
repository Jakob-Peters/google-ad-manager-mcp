import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { pqlQueryTool, changeHistoryTool } = await import("../../src/tools/pql.js");
const { statementXml } = await import("../../src/gam/soap/statement.js");

function selectResponse(inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><selectResponse xmlns="ns"><rval>${inner}</rval></selectResponse></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

function soapUsers(inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getUsersByStatementResponse xmlns="ns"><rval>${inner}</rval></getUsersByStatementResponse></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

function networkJson(): Response {
  return new Response(
    JSON.stringify({ timeZone: "Europe/Berlin", effectiveRootAdUnit: "networks/1111/adUnits/42" }),
    { status: 200 },
  );
}

describe("statementXml — DateTimeValue binds", () => {
  it("serializes a DateTime bind with date struct + timeZoneId", () => {
    const xml = statementXml({
      where: "ChangeDateTime >= :start",
      values: { start: { dateTime: "2026-08-01T00:00:00", timeZoneId: "Europe/Berlin" } },
    });
    expect(xml).toContain(
      '<value xsi:type="DateTimeValue"><value><date><year>2026</year><month>8</month><day>1</day></date>' +
        "<hour>0</hour><minute>0</minute><second>0</second><timeZoneId>Europe/Berlin</timeZoneId></value></value>",
    );
  });

  it("rejects malformed DateTime binds", () => {
    expect(() =>
      statementXml({ where: "a = :x", values: { x: { dateTime: "2026-08-01 00:00", timeZoneId: "UTC" } } }),
    ).toThrow(/YYYY-MM-DDTHH:mm:ss/);
  });
});

describe("gam_pql_query", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  const RESULT_SET =
    "<columnTypes><labelName>id</labelName></columnTypes>" +
    "<columnTypes><labelName>name</labelName></columnTypes>" +
    "<columnTypes><labelName>active</labelName></columnTypes>" +
    "<columnTypes><labelName>bigid</labelName></columnTypes>" +
    "<columnTypes><labelName>flight</labelName></columnTypes>" +
    "<columnTypes><labelName>changed</labelName></columnTypes>" +
    "<columnTypes><labelName>tags</labelName></columnTypes>" +
    "<columnTypes><labelName>empty</labelName></columnTypes>" +
    "<rows>" +
    '<values xsi:type="NumberValue"><value>123</value></values>' +
    '<values xsi:type="TextValue"><value>RON &amp; friends</value></values>' +
    '<values xsi:type="BooleanValue"><value>true</value></values>' +
    '<values xsi:type="NumberValue"><value>92233720368547758070</value></values>' +
    '<values xsi:type="DateValue"><value><year>2026</year><month>8</month><day>3</day></value></values>' +
    '<values xsi:type="DateTimeValue"><value><date><year>2026</year><month>8</month><day>24</day></date><hour>14</hour><minute>5</minute><second>9</second><timeZoneId>Europe/Berlin</timeZoneId></value></values>' +
    '<values xsi:type="SetValue"><values xsi:type="NumberValue"><value>7</value></values><values xsi:type="NumberValue"><value>8</value></values></values>' +
    '<values xsi:type="TextValue"/>' +
    "</rows>";

  it("parses the full Value union incl. big int64s as strings and empty values as null", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(selectResponse(RESULT_SET));
    const result = (await pqlQueryTool.handler({ table: "Line_Item", columns: ["Id", "Name"] })) as {
      columns: string[];
      rows: unknown[][];
    };
    expect(result.columns).toEqual(["id", "name", "active", "bigid", "flight", "changed", "tags", "empty"]);
    const row = result.rows[0]!;
    expect(row[0]).toBe(123);
    expect(row[1]).toBe("RON & friends");
    expect(row[2]).toBe(true);
    expect(row[3]).toBe("92233720368547758070"); // beyond 2^53 — string, no precision loss
    expect(row[4]).toBe("2026-08-03");
    expect(row[5]).toBe("2026-08-24T14:05:09 Europe/Berlin"); // exact — TZ suffix must survive
    expect(row[6]).toEqual([7, 8]);
    expect(row[7]).toBeNull();
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("SELECT Id, Name FROM Line_Item");
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("PublisherQueryLanguageService");
  });

  it("binds values instead of interpolating and signals truncation via overfetch", async () => {
    const twoRows =
      "<columnTypes><labelName>id</labelName></columnTypes>" +
      '<rows><values xsi:type="NumberValue"><value>1</value></values></rows>' +
      '<rows><values xsi:type="NumberValue"><value>2</value></values></rows>';
    vi.mocked(fetch).mockResolvedValueOnce(selectResponse(twoRows));
    const result = (await pqlQueryTool.handler({
      table: "Line_Item",
      columns: ["Id"],
      where: "Name LIKE :pattern",
      values: { pattern: "%RON%" },
      limit: 1,
    })) as { rows: unknown[][]; truncated: boolean; note?: string };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("Name LIKE :pattern");
    expect(sent).toContain("<value>%RON%</value>");
    expect(sent).toContain("LIMIT 2"); // overfetch by one
    expect(result.rows).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.note).toContain("offset 1");
  });

  it("parses ObjectValue structs (e.g. Line_Item.Targeting) to JSON instead of null", async () => {
    const structRow =
      "<columnTypes><labelName>targeting</labelName></columnTypes>" +
      "<rows>" +
      '<values xsi:type="TargetingValue"><value>' +
      "<inventoryTargeting><targetedAdUnits><adUnitId>100001</adUnitId><includeDescendants>true</includeDescendants></targetedAdUnits></inventoryTargeting>" +
      "</value></values>" +
      "</rows>";
    vi.mocked(fetch).mockResolvedValueOnce(selectResponse(structRow));
    const result = (await pqlQueryTool.handler({ table: "Line_Item", columns: ["Targeting"] })) as {
      rows: unknown[][];
    };
    const targeting = result.rows[0]![0] as Record<string, Record<string, Record<string, unknown>>>;
    expect(targeting).not.toBeNull();
    expect(targeting.inventoryTargeting!.targetedAdUnits!.adUnitId).toBe("100001");
    expect(targeting.inventoryTargeting!.targetedAdUnits!.includeDescendants).toBe("true");
  });

  it("treats empty <value/> as null, never 0/false", async () => {
    const emptyRow =
      "<columnTypes><labelName>n</labelName></columnTypes><columnTypes><labelName>b</labelName></columnTypes>" +
      '<rows><values xsi:type="NumberValue"><value/></values><values xsi:type="BooleanValue"><value/></values></rows>';
    vi.mocked(fetch).mockResolvedValueOnce(selectResponse(emptyRow));
    const result = (await pqlQueryTool.handler({ table: "Line_Item", columns: ["Id"] })) as { rows: unknown[][] };
    expect(result.rows[0]).toEqual([null, null]);
  });

  it("at the 500 cap a full page still reports truncated (overfetch collapses)", async () => {
    const manyRows =
      "<columnTypes><labelName>id</labelName></columnTypes>" +
      Array.from({ length: 500 }, (_, i) => `<rows><values xsi:type="NumberValue"><value>${i}</value></values></rows>`).join("");
    vi.mocked(fetch).mockResolvedValueOnce(selectResponse(manyRows));
    const result = (await pqlQueryTool.handler({ table: "Line_Item", columns: ["Id"], limit: 500 })) as {
      rows: unknown[][];
      truncated: boolean;
    };
    expect(result.rows).toHaveLength(500);
    expect(result.truncated).toBe(true);
  });

  it("refuses Change_History, quoted literals, and hostile identifiers even past zod", async () => {
    await expect(pqlQueryTool.handler({ table: "Change_History", columns: ["Id"] })).rejects.toThrow(
      /gam_change_history/,
    );
    await expect(
      pqlQueryTool.handler({ table: "Line_Item", columns: ["Id"], where: "name = 'RON'" }),
    ).rejects.toThrow(/bind variables/);
    // handler-level re-validation: these bypass zod by calling the handler directly
    await expect(
      pqlQueryTool.handler({ table: "Line_Item WHERE 1=1 --", columns: ["Id"] }),
    ).rejects.toThrow(/Invalid table/);
    await expect(
      pqlQueryTool.handler({ table: "Change_History ", columns: ["Id"] }),
    ).rejects.toThrow(/Invalid table/);
    await expect(
      pqlQueryTool.handler({ table: "Line_Item", columns: ["Id, Name FROM Change_History"] }),
    ).rejects.toThrow(/Invalid column/);
    // and the zod schema itself rejects hostile table names
    const schema = z.object(pqlQueryTool.inputSchema as Record<string, z.ZodTypeAny>);
    expect(schema.safeParse({ table: "Change_History\n", columns: ["Id"] }).success).toBe(false);
    expect(schema.safeParse({ table: "Line_Item;DROP", columns: ["Id"] }).success).toBe(false);
  });
});

describe("gam_change_history", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  const CHANGES =
    "<columnTypes><labelName>Id</labelName></columnTypes>" +
    "<rows>" +
    '<values xsi:type="TextValue"><value>chg2</value></values>' +
    '<values xsi:type="DateTimeValue"><value><date><year>2026</year><month>8</month><day>24</day></date><hour>10</hour><minute>0</minute><second>0</second><timeZoneId>Europe/Berlin</timeZoneId></value></values>' +
    '<values xsi:type="TextValue"><value>LINE_ITEM</value></values>' +
    '<values xsi:type="NumberValue"><value>555</value></values>' +
    '<values xsi:type="TextValue"><value>UPDATE</value></values>' +
    '<values xsi:type="NumberValue"><value>9</value></values>' +
    "</rows>" +
    "<rows>" +
    '<values xsi:type="TextValue"><value>chg1</value></values>' +
    '<values xsi:type="DateTimeValue"><value><date><year>2026</year><month>8</month><day>23</day></date><hour>9</hour><minute>0</minute><second>0</second><timeZoneId>Europe/Berlin</timeZoneId></value></values>' +
    '<values xsi:type="TextValue"><value>ORDER</value></values>' +
    '<values xsi:type="NumberValue"><value>777</value></values>' +
    '<values xsi:type="TextValue"><value>CREATE</value></values>' +
    '<values xsi:type="NumberValue"><value>9</value></values>' +
    "</rows>";

  const LI_NAMES =
    "<columnTypes><labelName>Id</labelName></columnTypes>" +
    '<rows><values xsi:type="NumberValue"><value>555</value></values><values xsi:type="TextValue"><value>Sky RON</value></values></rows>';

  it("requires both bounds as DateTimeValue binds, resolves user + line-item names, pages by Id", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(networkJson()) // networkMeta
      .mockResolvedValueOnce(selectResponse(CHANGES)) // change history select
      .mockResolvedValueOnce(soapUsers("<results><id>9</id><name>Alice</name><isActive>true</isActive></results>"))
      .mockResolvedValueOnce(selectResponse(LI_NAMES)); // Line_Item name lookup

    const result = (await changeHistoryTool.handler({
      start_date: "2026-08-20",
      end_date: "2026-08-24",
      before_id: "chg9",
    })) as { changes: Array<Record<string, unknown>>; truncated: boolean };

    const pqlBody = String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body);
    // Google's documented pattern: ORDER BY ChangeDateTime + keyset on Id
    // (ORDER BY Id is refused live: PublisherQueryLanguageSyntaxError.UNPARSABLE)
    expect(pqlBody).toContain("FROM Change_History WHERE ChangeDateTime &gt;= :startTime AND ChangeDateTime &lt;= :endTime AND Id &lt; :beforeId ORDER BY ChangeDateTime DESC");
    expect(pqlBody).toContain('<value xsi:type="DateTimeValue">');
    expect(pqlBody).toContain("<timeZoneId>Europe/Berlin</timeZoneId>");
    // change ids are opaque strings (live-verified) — beforeId must bind as TextValue
    expect(pqlBody).toContain('<values><key>beforeId</key><value xsi:type="TextValue"><value>chg9</value></value></values>');

    expect(result.changes[0]).toMatchObject({
      id: "chg2",
      entityType: "LINE_ITEM",
      entityId: "555",
      entityName: "Sky RON",
      operation: "UPDATE",
      userId: "9",
      userName: "Alice",
    });
    // ORDER has no PQL name table — stays id-only, still carries the user name
    expect(result.changes[1]).toMatchObject({ entityType: "ORDER", entityId: "777", userName: "Alice" });
    expect(result.changes[1]!.entityName).toBeUndefined();
    expect(result.truncated).toBe(false);
  });

  it("overfetch signals more pages and hands back nextBeforeId; name-resolution failures never fail the listing", async () => {
    // networkMeta is cached from the previous test — no network mock here
    vi.mocked(fetch)
      .mockResolvedValueOnce(selectResponse(CHANGES))
      .mockRejectedValueOnce(new Error("user lookup down"))
      .mockRejectedValueOnce(new Error("pql down"));
    const result = (await changeHistoryTool.handler({
      start_date: "2026-08-20",
      end_date: "2026-08-24",
      limit: 1,
    })) as { changes: Array<Record<string, unknown>>; truncated: boolean; nextBeforeId?: string };
    expect(result.changes).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.nextBeforeId).toBe("chg2");
    expect(result.changes[0]!.userName).toBeUndefined(); // resolution failed, row survived
  });

  it("validates the date window", async () => {
    await expect(
      changeHistoryTool.handler({ start_date: "2026-08-24", end_date: "2026-08-20" }),
    ).rejects.toThrow(/end_date/);
  });
});
