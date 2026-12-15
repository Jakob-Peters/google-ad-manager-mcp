import { parseStringPromise } from "xml2js";
import {
  APPLICATION_NAME,
  GAM_SOAP_API_VERSION,
  GAM_SOAP_ENDPOINT_BASE,
  GAM_SOAP_NAMESPACE,
  getTestNetworkCode,
} from "../../config.js";
import { getAccessToken } from "../auth.js";
import { isoFromSoapDateTime, type SoapDateTime } from "../shape.js";
import { GamError, translateError } from "../errors.js";
import { forecastQueue, gamQueue, testNetworkQueue, type RequestQueue } from "../queue.js";
import { log } from "../../log.js";

/**
 * Hand-rolled SOAP client : template-string envelopes POSTed
 * with fetch, parsed with xml2js (default options — every element is an array).
 *
 * Used only for the gap-filler services: Forecast, Creative, LICA, LineItem
 * (writes, v2), YieldGroup, Proposal(+LineItem), User(+TeamAssociation), PQL,
 * AdsTxt, Network (test-network ops).
 */

export interface SoapCallOptions {
  service: string; // e.g. "ForecastService"
  method: string; // e.g. "getAvailabilityForecast"
  /** Inner XML of the method element (children only). */
  bodyXml: string;
  networkCode: string;
  /** Which rate queue to ride. Default: derived (test network / general). */
  queue?: "general" | "forecast";
  /** A change: never resent after a timeout or 5xx (it may have landed). */
  write?: boolean;
}

export interface SoapResult {
  /** The parsed `<methodResponse>` element (xml2js object, array-valued). */
  response: Record<string, unknown>;
  requestId?: string;
  responseTimeMs?: number;
}

function buildEnvelope(options: SoapCallOptions): string {
  return `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soapenv:Header>
    <ns1:RequestHeader soapenv:actor="http://schemas.xmlsoap.org/soap/actor/next" soapenv:mustUnderstand="0" xmlns:ns1="${GAM_SOAP_NAMESPACE}">
      <ns1:networkCode>${options.networkCode}</ns1:networkCode>
      <ns1:applicationName>${APPLICATION_NAME}</ns1:applicationName>
    </ns1:RequestHeader>
  </soapenv:Header>
  <soapenv:Body>
    <${options.method} xmlns="${GAM_SOAP_NAMESPACE}">${options.bodyXml}</${options.method}>
  </soapenv:Body>
</soapenv:Envelope>`;
}

/** xml2js with default options wraps every element in an array. */
export function first<T = Record<string, unknown>>(node: unknown): T | undefined {
  if (Array.isArray(node)) return node[0] as T | undefined;
  return node as T | undefined;
}

/** Get child element (array-unwrapped) by name. */
export function child<T = Record<string, unknown>>(node: Record<string, unknown> | undefined, name: string): T | undefined {
  if (!node) return undefined;
  return first<T>(node[name]);
}

/** Get repeated child elements as a real array. */
export function children<T = Record<string, unknown>>(node: Record<string, unknown> | undefined, name: string): T[] {
  const value = node?.[name];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

/** Text content of a leaf element. */
export function text(node: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = first(node?.[name]);
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  // xml2js puts text of element-with-attrs under "_"
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    // element with attributes: text lives under "_"; attribute-only nodes have none
    return "_" in record ? String(record["_"]) : undefined;
  }
  return String(value);
}

/**
 * Parse an xml2js DateTime struct (every member still array-wrapped) into the
 * shape helper's ISO string. Members are extracted via text() so nodes that
 * carry attributes don't stringify to "[object Object]".
 */
export function soapDateTimeNode(dt: Record<string, unknown> | undefined): string | undefined {
  if (!dt) return undefined;
  const date = first<Record<string, unknown>>(dt.date);
  if (!date) return undefined;
  return isoFromSoapDateTime({
    date: { year: text(date, "year"), month: text(date, "month"), day: text(date, "day") },
    hour: text(dt, "hour"),
    minute: text(dt, "minute"),
    second: text(dt, "second"),
    timeZoneId: text(dt, "timeZoneId"),
  } as SoapDateTime);
}

export function num(node: Record<string, unknown> | undefined, name: string): number | undefined {
  const t = text(node, name);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

function findEnvelopeBody(parsed: Record<string, unknown>): { body?: Record<string, unknown>; header?: Record<string, unknown> } {
  // Guard both soap: and soapenv: prefixes.
  for (const envKey of Object.keys(parsed)) {
    if (!/Envelope$/i.test(envKey)) continue;
    const envelope = first<Record<string, unknown>>(parsed[envKey]);
    if (!envelope) continue;
    let body: Record<string, unknown> | undefined;
    let header: Record<string, unknown> | undefined;
    for (const key of Object.keys(envelope)) {
      if (/Body$/i.test(key)) body = first<Record<string, unknown>>(envelope[key]);
      if (/Header$/i.test(key)) header = first<Record<string, unknown>>(envelope[key]);
    }
    return { body, header };
  }
  return {};
}

function extractFault(body: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(body)) {
    if (/Fault$/i.test(key)) {
      const fault = first<Record<string, unknown>>(body[key]);
      return text(fault, "faultstring") ?? "SOAP fault (no faultstring)";
    }
  }
  return undefined;
}

function extractRequestId(header: Record<string, unknown> | undefined): { requestId?: string; responseTimeMs?: number } {
  if (!header) return {};
  for (const key of Object.keys(header)) {
    if (/ResponseHeader$/i.test(key)) {
      const rh = first<Record<string, unknown>>(header[key]);
      return { requestId: text(rh, "requestId"), responseTimeMs: num(rh, "responseTime") };
    }
  }
  return {};
}

function queueFor(options: SoapCallOptions): RequestQueue {
  // ForecastService has its own GAM quota — always ride the forecast queue,
  // even if the caller forgot to say so.
  if (options.queue === "forecast" || options.service === "ForecastService") return forecastQueue;
  if (options.networkCode === getTestNetworkCode()) return testNetworkQueue;
  return gamQueue;
}

export async function soapCall(options: SoapCallOptions): Promise<SoapResult> {
  const url = `${GAM_SOAP_ENDPOINT_BASE}/${GAM_SOAP_API_VERSION}/${options.service}`;
  const envelope = buildEnvelope(options);
  const label = `${options.service}.${options.method}`;

  return queueFor(options).add(async () => {
    const token = await getAccessToken();
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml;charset=UTF-8",
        Authorization: `Bearer ${token}`,
        "Accept-Encoding": "gzip",
        SOAPAction: "",
      },
      body: envelope,
    });
    const responseText = await response.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = (await parseStringPromise(responseText)) as Record<string, unknown>;
    } catch {
      throw new GamError(
        translateError(`${label}: HTTP ${response.status} — response was not parseable XML: ${responseText.slice(0, 200)}`),
      );
    }
    const { body, header } = findEnvelopeBody(parsed);
    const { requestId, responseTimeMs } = extractRequestId(header);
    if (!body) {
      throw new GamError(translateError(`${label}: SOAP envelope had no Body (HTTP ${response.status})`, requestId));
    }
    const fault = extractFault(body);
    if (fault) {
      log.warn("soap", `${label} fault`, { fault: fault.slice(0, 300), requestId });
      throw new GamError(translateError(fault, requestId));
    }
    const responseKey = Object.keys(body).find((k) => k.endsWith(`${options.method}Response`));
    if (!responseKey) {
      throw new GamError(translateError(`${label}: no ${options.method}Response element in SOAP body`, requestId));
    }
    const methodResponse = first<Record<string, unknown>>(body[responseKey]);
    if (requestId) log.debug("soap", `${label} ok`, { requestId, responseTimeMs });
    return { response: methodResponse ?? {}, requestId, responseTimeMs };
  }, label, options.write ?? false);
}
