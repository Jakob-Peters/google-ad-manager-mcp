/**
 * Standard live smoke runner — replaces v1's per-tool throwaway scripts.
 *   npx tsx scripts/smoke.ts gam_labels '{"limit":3}'
 *   npx tsx scripts/smoke.ts gam_technology_targets '{"kind":"browsers"}' --full
 * Read-only: it just invokes a registered tool against the live network.
 */
import { ALL_TOOLS } from "../src/tools/index.js";

const [, , name, rawArgs, ...flags] = process.argv;
const full = flags.includes("--full");

if (!name) {
  console.error("usage: npx tsx scripts/smoke.ts <tool_name> '<json args>' [--full]");
  console.error("tools:", ALL_TOOLS.map((t) => t.name).join(", "));
  process.exit(1);
}

const tool = ALL_TOOLS.find((t) => t.name === name);
if (!tool) {
  console.error(`unknown tool: ${name}`);
  console.error("tools:", ALL_TOOLS.map((t) => t.name).join(", "));
  process.exit(1);
}

const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
const startedAt = Date.now();
try {
  const result = await tool.handler(args);
  const json = JSON.stringify(result, null, full ? 2 : 0);
  console.error(`✓ ${name} in ${Date.now() - startedAt}ms`);
  console.error(full ? json : json.slice(0, 1500) + (json.length > 1500 ? `\n… (${json.length} chars, --full for all)` : ""));
} catch (error) {
  console.error(`✗ ${name} failed in ${Date.now() - startedAt}ms:`, error instanceof Error ? error.message : error);
  process.exit(1);
}
