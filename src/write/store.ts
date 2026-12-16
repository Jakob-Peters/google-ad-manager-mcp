import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { writeLogOff, writeLogPath } from "./config.js";

/**
 * Append-only JSONL log of every plan and every applied change. Rollback reads
 * the "before" snapshot from here, so entries are never rewritten: a plan that
 * is applied gets a separate "change" record that points back to it.
 */

export interface LogRecord {
  kind: "plan" | "change";
  id: string;
  at: string;
  [key: string]: unknown;
}

/** GAM_WRITE_LOG=off: the log lives here, for this process only. */
const memory: LogRecord[] = [];

export function append(record: LogRecord): void {
  if (writeLogOff()) {
    memory.push(JSON.parse(JSON.stringify(record)) as LogRecord);
    return;
  }
  appendFileSync(writeLogPath(), JSON.stringify(record) + "\n", { encoding: "utf-8", mode: 0o600 });
}

export function readAll(): LogRecord[] {
  if (writeLogOff()) return [...memory];
  const path = writeLogPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as LogRecord);
}

export function find(kind: LogRecord["kind"], id: string): LogRecord | undefined {
  return readAll().find((r) => r.kind === kind && r.id === id);
}

export function changeForPlan(planId: string): LogRecord | undefined {
  return readAll().find((r) => r.kind === "change" && r.planId === planId);
}

/** How long a plan can be applied. */
export const PLAN_TTL_MS = 15 * 60 * 1000;

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
