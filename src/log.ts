/**
 * stdio MCP servers must NEVER write to stdout — it corrupts JSON-RPC.
 * All logging goes to stderr via console.error.
 */
type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const rawLevel = process.env.GAM_MCP_LOG_LEVEL;
const MIN_LEVEL: Level = rawLevel && rawLevel in LEVEL_ORDER ? (rawLevel as Level) : "info";

function emit(level: Level, scope: string, message: string, extra?: unknown): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;
  const ts = new Date().toISOString();
  const suffix = extra === undefined ? "" : ` ${safeStringify(extra)}`;
  console.error(`${ts} [${level}] [${scope}] ${message}${suffix}`);
}

function safeStringify(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const log = {
  debug: (scope: string, message: string, extra?: unknown) => emit("debug", scope, message, extra),
  info: (scope: string, message: string, extra?: unknown) => emit("info", scope, message, extra),
  warn: (scope: string, message: string, extra?: unknown) => emit("warn", scope, message, extra),
  error: (scope: string, message: string, extra?: unknown) => emit("error", scope, message, extra),
};
