import { GAM_REST_BASE, getTestNetworkCode } from "../../config.js";
import { getAccessToken } from "../auth.js";
import { GamError, translateError } from "../errors.js";
import { forecastQueue, gamQueue, testNetworkQueue, type RequestQueue } from "../queue.js";
import { log } from "../../log.js";
import { audited } from "../../write/audit.js";

/**
 * Thin fetch wrapper for admanager.googleapis.com/v1 (Beta).
 * - Same bearer token as SOAP.
 * - Every call rides a rate-limit queue (test network has its own).
 * - REST error payloads are translated; never surfaced raw.
 */

export interface RestListOptions {
  filter?: string;
  orderBy?: string;
  pageSize?: number;
  pageToken?: string;
  /** Extra query params, e.g. { $fields: "totalSize,lineItems" } */
  params?: Record<string, string>;
}

/** Forecast methods have their own GAM quota (2 rps) — same rule as the SOAP ForecastService. */
const FORECAST_METHOD = /:(runAvailabilityForecast|runDeliveryForecast|runTrafficData)$/;

function queueFor(networkCode: string, path = ""): RequestQueue {
  if (FORECAST_METHOD.test(path)) return forecastQueue;
  return networkCode === getTestNetworkCode() ? testNetworkQueue : gamQueue;
}

interface RestErrorBody {
  error?: {
    message?: string;
    status?: string;
    details?: Array<{
      "@type"?: string;
      reason?: string;
      requestId?: string;
      fieldViolations?: Array<{ field?: string; reason?: string; description?: string }>;
    }>;
  };
}

/** Exported for tests: REST error payload → GamError with field paths kept. */
export function restError(status: number, text: string): GamError {
  let body: RestErrorBody | undefined;
  try {
    body = JSON.parse(text) as RestErrorBody;
  } catch {
    return new GamError(translateError(`${status} ${text}`));
  }
  const err = body.error ?? {};
  const details = err.details ?? [];
  const requestId = details.find((d) => d.requestId)?.requestId;
  const violations = details.flatMap((d) => d.fieldViolations ?? []).map((v) => ({
    field: v.field,
    reason: v.reason,
    description: v.description,
  }));
  const reason = details.find((d) => d.reason)?.reason;
  // GAM's message alone ("Entity was not found.") never says WHICH input — the field path does.
  const where = violations.filter((v) => v.field).map((v) => `${v.field}: ${v.description ?? v.reason ?? ""}`.trim());
  const detail = [`${status} ${err.status ?? ""} ${err.message ?? text}`, reason, ...where].filter(Boolean).join(" | ");
  const shape = translateError(detail, requestId);
  return new GamError(violations.length ? { ...shape, violations } : shape);
}

async function doFetch(url: string, init: RequestInit, label: string): Promise<unknown> {
  const token = await getAccessToken();
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    const error = restError(response.status, text);
    log.warn("rest", `${label} failed`, error.message.slice(0, 300));
    throw error;
  }
  return text ? (JSON.parse(text) as unknown) : {};
}

/** GET {base}/{path}. `path` is relative, e.g. `networks/123/lineItems`. */
/** The URL of a path, refused when it resolves to another network than the one the caller checked. */
function urlFor(path: string, networkCode: string): URL {
  const url = new URL(`${GAM_REST_BASE}/${path}`);
  const [, , collection, network = ""] = url.pathname.split("/"); // after URL has resolved any ".."
  if (collection !== "networks" || network.split(":")[0] !== networkCode) throw new Error(`Refused: ${path} is not on network ${networkCode}.`);
  return url;
}

export async function restGet(path: string, networkCode: string, options: RestListOptions = {}): Promise<unknown> {
  const url = urlFor(path, networkCode);
  if (options.filter) url.searchParams.set("filter", options.filter);
  if (options.orderBy) url.searchParams.set("orderBy", options.orderBy);
  if (options.pageSize) url.searchParams.set("pageSize", String(Math.min(options.pageSize, 1000)));
  if (options.pageToken) url.searchParams.set("pageToken", options.pageToken);
  for (const [k, v] of Object.entries(options.params ?? {})) url.searchParams.set(k, v);
  return queueFor(networkCode).add(() => doFetch(url.toString(), { method: "GET" }, `GET ${path}`), `GET ${path}`);
}

/** POSTs that change GAM: creates (no ":verb") and batch actions. Forecasts and report runs are reads. */
const isWritePost = (path: string) => !path.includes(":") || /:batch/.test(path);

export async function restPost(path: string, networkCode: string, body?: unknown): Promise<unknown> {
  const url = urlFor(path, networkCode).toString();
  const send = () =>
    queueFor(networkCode, path).add(
      () => doFetch(url, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }, `POST ${path}`),
      `POST ${path}`,
      isWritePost(path),
    );
  return isWritePost(path) ? audited("POST", path, networkCode, body, send) : send();
}

/** PATCH {base}/{path}?updateMask=… — only the masked fields change. */
export async function restPatch(path: string, networkCode: string, body: unknown, updateMask: string[]): Promise<unknown> {
  const url = urlFor(path, networkCode);
  url.searchParams.set("updateMask", updateMask.join(","));
  return audited("PATCH", `${path}?updateMask=${updateMask.join(",")}`, networkCode, body, () =>
    queueFor(networkCode, path).add(
      () => doFetch(url.toString(), { method: "PATCH", body: JSON.stringify(body) }, `PATCH ${path}`),
      `PATCH ${path}`,
      true,
    ),
  );
}

/**
 * Page through a REST list endpoint. `itemsKey` is the array field in the
 * response (e.g. "lineItems"). Stops at `maxItems` or when pages run out.
 */
export async function restListAll<T>(
  path: string,
  networkCode: string,
  itemsKey: string,
  options: RestListOptions & { maxItems?: number } = {},
): Promise<{ items: T[]; totalSize?: number; exhausted: boolean; nextPageToken?: string }> {
  const maxItems = options.maxItems ?? 500;
  const items: T[] = [];
  let pageToken: string | undefined = options.pageToken;
  let totalSize: number | undefined;
  let exhausted = false;

  while (items.length < maxItems) {
    const pageSize = Math.min(1000, maxItems - items.length);
    const response = (await restGet(path, networkCode, {
      ...options,
      pageSize,
      pageToken,
      params: { $fields: `nextPageToken,totalSize,${itemsKey}`, ...(options.params ?? {}) },
    })) as Record<string, unknown>;
    const batch = (response[itemsKey] as T[] | undefined) ?? [];
    items.push(...batch);
    if (typeof response.totalSize === "number") totalSize = response.totalSize;
    pageToken = response.nextPageToken as string | undefined;
    // AIP-158 allows an empty page WITH a token (sparse server-side filters).
    // Only the absence of a token proves exhaustion — treating an empty batch
    // as the end would drop the cursor and hide remaining rows.
    if (!pageToken) {
      exhausted = true;
      break;
    }
    if (batch.length === 0) break;
  }
  return { items, totalSize, exhausted, ...(exhausted ? {} : { nextPageToken: pageToken }) };
}

/** Resource-name helpers: "networks/123/adUnits/456" ⇄ id. */
export function idFromResourceName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const last = name.split("/").pop();
  return last || undefined;
}
