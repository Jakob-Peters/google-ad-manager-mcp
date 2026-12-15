import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { writeLogPath } from "./config.js";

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

export function append(record: LogRecord): void {
  appendFileSync(writeLogPath(), JSON.stringify(record) + "\n", { encoding: "utf-8", mode: 0o600 });
}

export function readAll(): LogRecord[] {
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

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
