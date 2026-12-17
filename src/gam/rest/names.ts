import { restGet } from "./client.js";
import { inList } from "./filter.js";

export type Named = { name?: string; adTagName?: string; displayName?: string };

/** Objects by full resource name, 50 to a request. A failed lookup is left out, never thrown: names are a courtesy. */
export async function listNamed(networkCode: string, collection: string, names: string[], fields?: string): Promise<Named[]> {
  const chunks = Array.from({ length: Math.ceil(names.length / 50) }, (_, i) => names.slice(i * 50, i * 50 + 50));
  const pages = await Promise.all(
    chunks.map((chunk) =>
      restGet(`networks/${networkCode}/${collection}`, networkCode, {
        filter: inList("name", chunk), pageSize: 50, ...(fields ? { params: { $fields: `${collection}(${fields})` } } : {}),
      }).catch(() => ({})),
    ),
  );
  return pages.flatMap((p) => (p as Record<string, Named[]>)[collection] ?? []);
}
