import { soapCall, child, children, first, text, soapDateTimeNode } from "./client.js";
import { statementXml, type StatementSpec } from "./statement.js";

/**
 * PublisherQueryLanguageService.select — shared engine for A2 gam_pql_query
 * and J2 gam_change_history. Parses the ResultSet's Value union (xsi:type)
 * into plain JSON.
 */

export type PqlScalar = string | number | boolean | null;
export type PqlValue = PqlScalar | PqlValue[] | { [key: string]: unknown };

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Empty elements (<value/>) parse as "" — that's a NULL cell, not 0/false. */
function nonEmpty(raw: string | undefined): string | undefined {
  return raw === undefined || raw === "" ? undefined : raw;
}

function parseDateStruct(node: Record<string, unknown> | undefined): string | null {
  if (!node) return null;
  const year = Number(nonEmpty(text(node, "year")) ?? NaN);
  const month = Number(nonEmpty(text(node, "month")) ?? NaN);
  const day = Number(nonEmpty(text(node, "day")) ?? NaN);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Generic xml2js → JSON for struct values (ObjectValue subtypes like
 * Line_Item's Targeting column). Single-element arrays unwrap; attributes
 * other than xsi:type are dropped; xsi:type is kept as "type".
 */
function structToJson(node: unknown): unknown {
  if (Array.isArray(node)) {
    const mapped = node.map(structToJson);
    return mapped.length === 1 ? mapped[0] : mapped;
  }
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const xsiType = (record["$"] as Record<string, string> | undefined)?.["xsi:type"];
    if (xsiType) out.type = xsiType.replace(/^\w+:/, "");
    for (const [key, value] of Object.entries(record)) {
      if (key === "$") continue;
      if (key === "_") return Object.keys(out).length > 0 ? { ...out, value: record["_"] } : record["_"];
      out[key] = structToJson(value);
    }
    return out;
  }
  return node;
}

export function parsePqlValue(node: Record<string, unknown>): PqlValue {
  const attrs = node["$"] as Record<string, string> | undefined;
  const type = attrs?.["xsi:type"]?.replace(/^\w+:/, "");
  switch (type) {
    case "BooleanValue": {
      const raw = nonEmpty(text(node, "value"));
      return raw === undefined ? null : raw === "true";
    }
    case "NumberValue": {
      const raw = nonEmpty(text(node, "value"));
      if (raw === undefined) return null;
      const n = Number(raw);
      // int64 ids beyond 2^53 must not silently lose precision — keep as string
      return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : raw;
    }
    case "DateValue":
      return parseDateStruct(first(node.value));
    case "DateTimeValue":
      return soapDateTimeNode(first(node.value)) ?? null;
    case "SetValue":
      return children(node, "values").map((v) => parsePqlValue(v));
    case "TextValue":
      return text(node, "value") ?? null;
    default: {
      // TextValue-shaped leaf, or an ObjectValue subtype (e.g. TargetingValue —
      // Line_Item's Targeting column): structs must NOT silently become null.
      const leaf = text(node, "value");
      if (leaf !== undefined) return leaf;
      const struct = first(node.value);
      if (struct !== null && typeof struct === "object") return structToJson(struct) as PqlValue;
      return null;
    }
  }
}

export interface PqlResult {
  columns: string[];
  rows: PqlValue[][];
}

/**
 * `selectText` must be composed ONLY from identifier-validated fragments
 * (registry regexes) or developer literals — never raw user text. Literal
 * VALUES ride as bind variables in `statement.values`.
 */
export async function pqlSelect(options: {
  selectText: string;
  statement: StatementSpec;
  networkCode: string;
}): Promise<PqlResult> {
  const result = await soapCall({
    service: "PublisherQueryLanguageService",
    method: "select",
    bodyXml: `<selectStatement>${statementXml(options.statement, { includeSelect: options.selectText })}</selectStatement>`,
    networkCode: options.networkCode,
  });
  const rval = child(result.response, "rval");
  const columns = children(rval, "columnTypes").map((c) => text(c, "labelName") ?? "");
  const rows = children(rval, "rows").map((r) => children(r, "values").map((v) => parsePqlValue(v)));
  return { columns, rows };
}
