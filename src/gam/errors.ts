/**
 * Error translation: GAM faults / REST error payloads → {type, message, hint}.
 * Raw SOAP envelopes and stack traces never reach the model.
 */

export interface GamErrorShape {
  type: string;
  message: string;
  hint?: string;
  requestId?: string;
  /** REST only: the field paths GAM rejected, with its reason codes. */
  violations?: Array<{ field?: string; reason?: string; description?: string }>;
}

export class GamError extends Error {
  readonly shape: GamErrorShape;
  constructor(shape: GamErrorShape) {
    super(shape.message);
    this.name = "GamError";
    this.shape = shape;
  }
}

const HINTS: Array<{ pattern: RegExp; type: string; hint: string }> = [
  {
    pattern: /EXCEEDED_QUOTA|RESOURCE_EXHAUSTED|^\s*429\b/i,
    type: "QUOTA",
    hint: "GAM quota hit (shared per network / per user). Wait ~5s and retry; reduce request rate.",
  },
  {
    pattern: /NETWORK_API_ACCESS_DISABLED/i,
    type: "PERMISSION",
    hint: "API access is disabled on this network. Enable it under Admin → Global settings → Network settings.",
  },
  {
    pattern: /PERMISSION|PERMISSION_DENIED|AuthenticationError/i,
    type: "PERMISSION",
    hint: "The service account lacks access. Check it is added as a user on this network with a sufficient role, and that API access is enabled (Admin → Global settings).",
  },
  {
    pattern: /customTargetingKeyId/i,
    type: "MISSING_KEY_SCOPE",
    hint: "Custom targeting values must be queried per key — include the key id.",
  },
  {
    pattern: /REPORT_ERROR_CONSTRAINTS_INCOMPATIBILITY|are not compatible/i,
    type: "REPORT_INCOMPATIBLE",
    hint: "Dimension/metric combination not allowed, filters included (already retried with expanded compatibility). Most common cause: AD_REQUESTS, UNFILLED_IMPRESSIONS or FILL_RATE with an advertiser, order or line item dimension or filter. Split the report: those metrics in one, the rest in another.",
  },
  {
    pattern: /NOT_FOUND|does not exist|^\s*404\b/i,
    type: "NOT_FOUND",
    hint: "Entity not found on this network. Verify the id and the network code.",
  },
  {
    pattern: /INVALID_ARGUMENT|^\s*400\b|PublisherQueryLanguageSyntaxError/i,
    type: "INVALID_ARGUMENT",
    hint: "The request was rejected as invalid. Check filter syntax, enum names (case-sensitive), and id formats.",
  },
  {
    pattern: /UNAUTHENTICATED|^\s*401\b|invalid_grant/i,
    type: "AUTH",
    hint: "Authentication failed. Check GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY in .env (private key needs \\n escapes intact).",
  },
];

export function translateError(raw: string, requestId?: string): GamErrorShape {
  for (const { pattern, type, hint } of HINTS) {
    if (pattern.test(raw)) {
      return { type, message: compact(raw), hint, ...(requestId ? { requestId } : {}) };
    }
  }
  return { type: "GAM_ERROR", message: compact(raw), ...(requestId ? { requestId } : {}) };
}

/** Errors must stay under control, but never lose the part that TEACHES. */
const ERROR_MAX = 600;
const ERROR_MAX_WITH_CANDIDATES = 2000;

/**
 * GAM answers an unknown PQL column with the valid set:
 *
 *   "Unknown mapping for column 'ParentPath'. Possibilities:
 *    [TargetableIsFluid, AdSenseEnabled, … ]"
 *
 * which is the single most useful thing it ever says — and a blanket 600-char
 * slice cut it mid-token ("… targetableS"), turning a self-correcting error
 * into a dead end. A message carrying a candidate list gets the room to finish
 * it, and if even that is too long we truncate at a SEPARATOR so the last name
 * in the list is a whole name.
 */
function compact(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  const teaches = /Possibilities:|Did you mean|Valid values|valid options|Unknown column|Unknown mapping/i.test(flat);
  const cap = teaches ? ERROR_MAX_WITH_CANDIDATES : ERROR_MAX;
  if (flat.length <= cap) return flat;
  if (!teaches) return flat.slice(0, cap);
  // cut on a list separator so we never end mid-name
  const head = flat.slice(0, cap);
  const lastBreak = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "));
  const cut = lastBreak > cap * 0.5 ? head.slice(0, lastBreak) : head;
  return `${cut}, … (list truncated at a name boundary)`;
}

/** Uniform error payload a tool returns to the model. */
export function toolError(error: unknown): { error: GamErrorShape } {
  if (error instanceof GamError) return { error: error.shape };
  const message = error instanceof Error ? error.message : String(error);
  return { error: translateError(message) };
}
