/**
 * PQL/Statement builder for SOAP `get*ByStatement` + PublisherQueryLanguageService.
 *
 * Injection safety: user-supplied VALUES never enter the query string — they
 * ride as typed bind variables (String_ValueMapEntry). The query text itself
 * is validated against a conservative charset and must not contain quotes.
 * Page size max 500 (GAM's practical cap).
 */

export type BindValue = string | number | boolean | DateTimeBind;

/** Binds as a PQL DateTimeValue (e.g. Change_History's ChangeDateTime bounds). */
export interface DateTimeBind {
  /** Local wall-clock time, "YYYY-MM-DDTHH:mm:ss" (no offset — timeZoneId carries it). */
  dateTime: string;
  timeZoneId: string;
}

export interface StatementSpec {
  /** WHERE clause WITHOUT the "WHERE" keyword, e.g. "status = :status AND orderId = :orderId". */
  where?: string;
  orderBy?: string;
  limit?: number;
  offset?: number;
  values?: Record<string, BindValue>;
}

export const MAX_PAGE_SIZE = 500;

// letters, digits, underscore, spaces, comparison ops, parens, comma, dot, colon (bind vars), percent (LIKE via bind).
const QUERY_SAFE = /^[A-Za-z0-9_\s=<>!(),.:%*-]*$/;
const BIND_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const ORDER_BY_SAFE = /^[A-Za-z][A-Za-z0-9_.]*( (ASC|DESC))?$/i;

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function assertSafeWhere(where: string): void {
  if (where.includes("'") || where.includes('"')) {
    throw new Error(
      "Quotes are not allowed in the WHERE clause — pass literal values as bind variables (values map) instead.",
    );
  }
  if (!QUERY_SAFE.test(where)) {
    throw new Error(`WHERE clause contains unsupported characters: ${where}`);
  }
}

/** NOTE: opts.includeSelect is trusted text — developer literals or identifier-validated fragments only, never raw user input. */
export function buildQueryText(spec: StatementSpec, opts: { includeSelect?: string } = {}): string {
  const parts: string[] = [];
  if (opts.includeSelect) parts.push(opts.includeSelect);
  if (spec.where && spec.where.trim()) {
    assertSafeWhere(spec.where.trim());
    parts.push(`WHERE ${spec.where.trim()}`);
  }
  if (spec.orderBy) {
    if (!ORDER_BY_SAFE.test(spec.orderBy.trim())) {
      throw new Error(`Invalid ORDER BY: ${spec.orderBy}`);
    }
    parts.push(`ORDER BY ${spec.orderBy.trim()}`);
  }
  const limit = Math.min(Math.max(1, Math.floor(spec.limit ?? MAX_PAGE_SIZE)), MAX_PAGE_SIZE);
  parts.push(`LIMIT ${limit}`);
  if (spec.offset && spec.offset > 0) parts.push(`OFFSET ${Math.floor(spec.offset)}`);
  return parts.join(" ");
}

const DATETIME_BIND = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;

function bindValueXml(value: BindValue): string {
  if (typeof value === "object") {
    const m = DATETIME_BIND.exec(value.dateTime);
    if (!m) throw new Error(`DateTime bind must be YYYY-MM-DDTHH:mm:ss, got: ${value.dateTime}`);
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
    return (
      `<value xsi:type="DateTimeValue"><value>` +
      `<date><year>${y}</year><month>${mo}</month><day>${d}</day></date>` +
      `<hour>${h}</hour><minute>${mi}</minute><second>${s}</second>` +
      `<timeZoneId>${escapeXml(value.timeZoneId)}</timeZoneId>` +
      `</value></value>`
    );
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number bind value");
    return `<value xsi:type="NumberValue"><value>${value}</value></value>`;
  }
  if (typeof value === "boolean") {
    return `<value xsi:type="BooleanValue"><value>${value}</value></value>`;
  }
  return `<value xsi:type="TextValue"><value>${escapeXml(value)}</value></value>`;
}

/**
 * Serialize a Statement as XML children for a wrapping element
 * (e.g. <filterStatement> or <statement> — caller provides the wrapper).
 */
export function statementXml(spec: StatementSpec, opts: { includeSelect?: string } = {}): string {
  const query = buildQueryText(spec, opts);
  const referenced = [...query.matchAll(/:([A-Za-z][A-Za-z0-9_]*)/g)].map((m) => m[1] as string);
  const values = spec.values ?? {};
  for (const name of referenced) {
    if (!(name in values)) throw new Error(`Bind variable :${name} referenced but not provided in values`);
  }
  const entries = Object.entries(values).map(([key, value]) => {
    if (!BIND_NAME.test(key)) throw new Error(`Invalid bind variable name: ${key}`);
    if (!referenced.includes(key)) throw new Error(`Bind variable :${key} provided but not referenced in the query`);
    return `<values><key>${escapeXml(key)}</key>${bindValueXml(value)}</values>`;
  });
  return `<query>${escapeXml(query)}</query>${entries.join("")}`;
}
