import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Phantom-field linter.
 *
 * v1 shipped fields that do not exist in the REST API four times
 * (`creativeSizeType`, `parentPath.adUnit`, `uniqueName`/`isRequired`,
 * `childNetwork`). Each cost a review round, and one of them silently
 * mislabeled healthy line items as BROKEN. TypeScript cannot catch it — the
 * interface is our own invention — so we check the interfaces against Google's
 * own machine-readable schema instead.
 *
 * Convention: an interface named `RestFoo` is validated against the discovery
 * schema `GoogleAdsAdmanagerV1__Foo`. Override with `@gam-schema <Name>` in a
 * comment directly above the interface. Interfaces that resolve to no schema
 * are reported as unchecked rather than failing.
 */

export interface FieldIssue {
  file: string;
  iface: string;
  schema: string;
  path: string;
  field: string;
}

export interface CheckResult {
  checked: Array<{ iface: string; schema: string; fields: number }>;
  unchecked: string[];
  issues: FieldIssue[];
}

interface DiscoverySchema {
  properties?: Record<string, { $ref?: string; type?: string; items?: { $ref?: string } }>;
}

const SCHEMA_PREFIX = "GoogleAdsAdmanagerV1__";

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** Collect declared field names with their nesting path from an interface body. */
function collectFields(body: string): Array<{ path: string[]; field: string }> {
  const out: Array<{ path: string[]; field: string }> = [];
  const stack: string[] = [];
  let i = 0;
  let pendingKey: string | null = null;
  while (i < body.length) {
    const rest = body.slice(i);
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\??\s*:/.exec(rest);
    if (m) {
      out.push({ path: [...stack], field: m[1] as string });
      pendingKey = m[1] as string;
      i += m[0].length;
      continue;
    }
    const ch = body[i];
    if (ch === "{") {
      stack.push(pendingKey ?? "");
      pendingKey = null;
    } else if (ch === "}") {
      stack.pop();
    }
    i += 1;
  }
  return out;
}

/** Resolve the discovery schema that a nested path belongs to. */
function resolveSchema(
  schemas: Record<string, DiscoverySchema>,
  root: string,
  path: string[],
): DiscoverySchema | undefined {
  let current = schemas[root];
  for (const segment of path) {
    if (!current || !segment) return undefined;
    const prop = current.properties?.[segment];
    if (!prop) return undefined;
    const ref = prop.$ref ?? prop.items?.$ref;
    if (!ref) return undefined; // inline shape we cannot resolve — skip
    current = schemas[ref];
  }
  return current;
}

export function checkRestFields(root = process.cwd()): CheckResult {
  const discovery = JSON.parse(readFileSync(join(root, "catalog/discovery.json"), "utf8")) as {
    schemas: Record<string, DiscoverySchema>;
  };
  const schemas = discovery.schemas;
  const toolsDir = join(root, "src/tools");
  const result: CheckResult = { checked: [], unchecked: [], issues: [] };

  for (const file of readdirSync(toolsDir).filter((f) => f.endsWith(".ts"))) {
    const raw = readFileSync(join(toolsDir, file), "utf8");
    // capture an optional @gam-schema override from the comment above the interface
    const ifaceRe = /(?:@gam-schema\s+([A-Za-z0-9_]+)[\s\S]{0,400}?)?\binterface\s+(Rest[A-Za-z0-9_]*)\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = ifaceRe.exec(raw))) {
      const override = match[1];
      const ifaceName = match[2] as string;
      // slice the interface body by brace matching from the opening brace
      const start = match.index + match[0].length - 1;
      let depth = 0;
      let end = start;
      for (let i = start; i < raw.length; i += 1) {
        if (raw[i] === "{") depth += 1;
        else if (raw[i] === "}") {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      const body = stripComments(raw.slice(start + 1, end));
      const schemaName = SCHEMA_PREFIX + (override ?? ifaceName.replace(/^Rest/, ""));
      if (!schemas[schemaName]) {
        result.unchecked.push(`${file}:${ifaceName} (no schema ${schemaName})`);
        continue;
      }
      const fields = collectFields(body);
      result.checked.push({ iface: `${file}:${ifaceName}`, schema: schemaName, fields: fields.length });
      for (const { path, field } of fields) {
        const target = resolveSchema(schemas, schemaName, path);
        if (!target?.properties) continue; // unresolvable nesting — not a finding
        if (!(field in target.properties)) {
          result.issues.push({
            file,
            iface: ifaceName,
            schema: schemaName,
            path: path.filter(Boolean).join("."),
            field,
          });
        }
      }
    }
  }
  return result;
}

// standalone: npx tsx scripts/check-rest-fields.ts
if (process.argv[1]?.endsWith("check-rest-fields.ts")) {
  const r = checkRestFields();
  console.error(`checked ${r.checked.length} interfaces · ${r.unchecked.length} unchecked · ${r.issues.length} issues`);
  for (const u of r.unchecked) console.error("  unchecked:", u);
  for (const i of r.issues) console.error(`  PHANTOM: ${i.file} ${i.iface}.${i.path ? i.path + "." : ""}${i.field} not in ${i.schema}`);
  process.exit(r.issues.length ? 1 : 0);
}
