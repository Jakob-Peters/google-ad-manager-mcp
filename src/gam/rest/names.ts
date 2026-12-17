import { restGet } from "./client.js";
import { inList } from "./filter.js";

export type Named = { name?: string; adTagName?: string; displayName?: string };

/** Objects by full resource name, 100 to a request. A failed lookup is left out, never thrown: names are a courtesy. */
export async function listNamed(networkCode: string, collection: string, names: string[]): Promise<Named[]> {
  // a key or value may have only the name used in the ad tag
  const fields = collection.startsWith("customTargeting") ? "name,displayName,adTagName" : "name,displayName";
  const chunks = Array.from({ length: Math.ceil(names.length / 100) }, (_, i) => names.slice(i * 100, i * 100 + 100));
  const pages = await Promise.all(
    chunks.map((chunk) =>
      restGet(`networks/${networkCode}/${collection}`, networkCode, {
        filter: inList("name", chunk), pageSize: 100, params: { $fields: `${collection}(${fields})` },
      }).catch(() => ({})),
    ),
  );
  return pages.flatMap((p) => (p as Record<string, Named[]>)[collection] ?? []);
}
