import { listNamed } from "../gam/rest/names.js";

/**
 * Text for the user with every resource name GAM can name shown as
 * "Name" (ID: 123). Display only: plans, the log and undo keep the raw names.
 */

const PATH = String.raw`networks/\d+(?:/[A-Za-z]+/[\w~-]+)+`;
/** A quoted path, any other quoted string (kept whole, so a path inside a note is not rewritten), or a bare path. */
const TOKEN = new RegExp(String.raw`"(${PATH})"|"(?:[^"\\]|\\.)*"|(${PATH})`, "g");
/** A dialog waits for names this long at most. */
const MAX_WAIT_MS = 5000;

/** The objects a path names: an attachment (lineItems/1/creatives/2) is its line item and its creative. */
function objects(path: string): Array<{ collection: string; id: string; name: string }> {
  const [, network, ...rest] = path.split("/");
  return rest.flatMap((part, i) => (i % 2 ? [] : [{ collection: part, id: rest[i + 1]!, name: `networks/${network}/${part}/${rest[i + 1]}` }]));
}

/** Resource name → name, for every object of this network in the text. What is not known in time is left out. */
export async function namesIn(text: string, networkCode: string): Promise<Map<string, string>> {
  const wanted = new Map<string, Set<string>>();
  for (const m of text.matchAll(TOKEN)) {
    for (const o of objects(m[1] ?? m[2] ?? "")) {
      if (o.name.startsWith(`networks/${networkCode}/`)) wanted.set(o.collection, (wanted.get(o.collection) ?? new Set()).add(o.name));
    }
  }
  const names = new Map<string, string>();
  const lookups = [...wanted].map(async ([collection, set]) => {
    // a key or value may have only the name used in the ad tag
    const fields = collection.startsWith("customTargeting") ? "name,displayName,adTagName" : "name,displayName";
    for (const o of await listNamed(networkCode, collection, [...set], fields)) {
      const name = o.displayName || o.adTagName;
      if (o.name && name) names.set(o.name, name);
    }
  });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(lookups), new Promise((r) => { timer = setTimeout(r, MAX_WAIT_MS); })]);
  clearTimeout(timer);
  return new Map(names); // a late answer must not change it
}

/** "Name" (ID: 1); both sides of an attachment; undefined when a name is not known. */
export function label(path: string, names: Map<string, string>): string | undefined {
  const parts = objects(path);
  if (!parts.length || !parts.every((o) => names.has(o.name))) return undefined;
  return parts.map((o) => `${JSON.stringify(names.get(o.name))} (ID: ${o.id})`).join(" / ");
}

/** Invisible and text-reordering characters are written out (‮): the user must see what is really there. */
const visible = (text: string) => text.replace(/(?!\n)[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`);

export function rewrite(text: string, names: Map<string, string>): string {
  let out = text.replace(TOKEN, (token: string, quoted: string | undefined, bare: string | undefined, offset: number) => {
    const shown = label(quoted ?? bare ?? "", names);
    if (!shown) return token;
    // a | in a name would add a column to a report table
    return text.startsWith("| ", text.lastIndexOf("\n", offset) + 1) ? shown.replace(/\|/g, "\\|") : shown;
  });
  // warnings already add the name themselves: … (ID: 1) ("Name") says it twice
  for (const [path, name] of names) out = out.replaceAll(`${label(path, names)} (${JSON.stringify(name)})`, () => label(path, names)!);
  return visible(out);
}

export async function withNames(text: string, networkCode: string): Promise<string> {
  return rewrite(text, await namesIn(text, networkCode));
}
