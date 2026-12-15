import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";

/**
 * Creative assets (images, HTML5 .zip bundles, template asset variables).
 *
 * GAM takes asset bytes inline (CreativeAsset.assetByteArray). A plan never
 * carries the bytes: anywhere in `fields`, `{ "file": "banner.png" }` names a
 * file in GAM_WRITE_ASSET_DIR. The plan stores file name, size and a SHA-256;
 * apply re-reads the file and refuses if it changed after the plan. Bytes never
 * appear in a diff, a confirmation dialog or the write log.
 *
 * Files outside GAM_WRITE_ASSET_DIR are refused, so a write tool cannot be
 * talked into uploading arbitrary files from the machine it runs on.
 */

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * What a file IS, from its first bytes; the extension can lie (an .html
 * renamed to .zip, a .zip handed to an image creative).
 */
export type Kind = "PNG" | "JPG" | "GIF" | "ZIP" | "unknown";
export function sniff(bytes: Buffer): Kind {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "PNG";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "JPG";
  if (bytes.subarray(0, 4).toString("latin1") === "GIF8") return "GIF";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return "ZIP";
  return "unknown";
}

const IMAGE: Kind[] = ["PNG", "JPG", "GIF"];

/** Pixel size from the image header, so a wrong size is refused before GAM sees it. */
export function dimensions(bytes: Buffer, kind: Kind): { width: number; height: number } | undefined {
  if (kind === "PNG" && bytes.length >= 24) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (kind === "GIF" && bytes.length >= 10) return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (kind === "JPG") {
    for (let i = 2; i + 9 < bytes.length; ) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const m = bytes[i + 1]!;
      // start-of-frame markers (not DHT C4, JPG C8, DAC CC) carry height, then width
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      i += 2 + bytes.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

const EXT: Record<string, Kind> = { ".png": "PNG", ".jpg": "JPG", ".jpeg": "JPG", ".gif": "GIF", ".zip": "ZIP" };

/** Which kinds a creative field accepts, by where the asset sits in the creative. */
function accepted(where: string, templateMimeTypes?: string[]): Kind[] | undefined {
  if (where.includes("html5Asset")) return ["ZIP"];
  if (where.includes("imageCreative") || where.includes("ImageAsset") || where.includes("aspectRatioImageCreative")) return IMAGE;
  if (where.includes("creativeTemplateVariableValues")) {
    const allowed = (templateMimeTypes ?? []).map((m) => m.toUpperCase().replace("JPEG", "JPG")) as Kind[];
    return allowed.length ? allowed : undefined;
  }
  return undefined;
}

export interface FileMarker {
  __file: string;
  fileName: string;
  size: number;
  sha256: string;
  /** what the content is, and its pixel size for images */
  kind?: Kind;
  width?: number;
  height?: number;
  /** said to the user in the plan: the name and the content disagree */
  note?: string;
}

function assetDir(): string {
  const dir = process.env.GAM_WRITE_ASSET_DIR?.trim();
  if (!dir) throw new Error("Asset files need GAM_WRITE_ASSET_DIR: the one folder write tools may read creative files from.");
  return realpathSync(dir);
}

function resolveInDir(file: string): string {
  const dir = assetDir();
  const path = isAbsolute(file) ? file : join(dir, file);
  if (!existsSync(path)) throw new Error(`Asset ${file} not found in ${dir}.`);
  const real = realpathSync(path);
  const rel = relative(dir, real);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Asset ${file} is outside GAM_WRITE_ASSET_DIR; refused.`);
  return real;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function marker(file: string, where: string, templateMimeTypes?: string[]): FileMarker {
  const path = resolveInDir(file);
  const size = statSync(path).size;
  if (size > MAX_BYTES) throw new Error(`Asset ${file} is ${size} bytes; the limit is ${MAX_BYTES}.`);
  const bytes = readFileSync(path);
  const kind = sniff(bytes);
  const ok = accepted(where, templateMimeTypes);
  if (ok && !ok.includes(kind)) {
    const text = kind === "unknown" && /^\s*</.test(bytes.subarray(0, 200).toString("utf8"));
    if (text && where.includes("html5Asset")) {
      const loose = /^\.html?$/i.test(extname(path));
      throw new Error(
        loose
          ? `${basename(path)} is a loose .html file; HTML5 creatives take a .zip bundle, never a loose .html: zip the HTML and its files, then use the .zip.`
          : `${basename(path)} is an HTML file renamed to ${extname(path) || "(no extension)"}, not a .zip bundle (by its content). Renaming does not make a bundle: zip the HTML and its files, then use the .zip.`,
      );
    }
    const what = kind === "unknown" ? "not an image or a .zip (by its content)" : `a ${kind} file (by its content)`;
    const hint = where.includes("html5Asset")
      ? "HTML5 creatives take a .zip bundle, never a loose .html."
      : where.includes("creativeTemplateVariableValues")
        ? `This template variable accepts ${ok.join(", ")}.`
        : `Image creatives take ${IMAGE.join(", ")}; an HTML5 .zip goes in html5Creative.`;
    throw new Error(`${basename(path)} is ${what} but ${where} needs ${ok.join("/")}. ${hint}`);
  }
  if (where.includes("html5Asset") && extname(path).toLowerCase() !== ".zip") {
    throw new Error(`HTML5 creatives take a .zip bundle; rename ${basename(path)} to .zip only if it is one.`);
  }
  // GAM's asset library wants unique names: keep the file's name, add a short unique part
  const ext = extname(path);
  const unique = `${basename(path, ext)}-${sha256(bytes).slice(0, 6)}${Date.now().toString(36)}${ext}`;
  const claimed = EXT[ext.toLowerCase()];
  const note = claimed && kind !== "unknown" && claimed !== kind ? `${basename(path)} is a ${kind} file named ${ext}; GAM takes it by content.` : undefined;
  return { __file: file, fileName: unique, size, sha256: sha256(bytes), kind, ...dimensions(bytes, kind), ...(note ? { note } : {}) };
}

const isFileRef = (v: unknown): v is { file: string } =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof (v as { file?: unknown }).file === "string" && Object.keys(v).length === 1);

const isMarker = (v: unknown): v is FileMarker => Boolean(v && typeof v === "object" && "__file" in (v as object));

/**
 * plan: `{file}` → marker (name, size, hash), after checking the file's real
 * type fits where it goes. `templateMimeTypes` maps a template variable's
 * unique name to the types the template allows for it.
 */
export function resolveFiles(
  value: unknown,
  where = "",
  templateMimeTypes: Record<string, string[]> = {},
  variable?: string,
): unknown {
  if (isFileRef(value)) return marker(value.file, where, variable ? templateMimeTypes[variable] : undefined);
  if (Array.isArray(value)) return value.map((v, i) => resolveFiles(v, `${where}[${i}]`, templateMimeTypes, variable));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const name = typeof o.uniqueName === "string" ? o.uniqueName : variable;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolveFiles(v, where ? `${where}.${k}` : k, templateMimeTypes, name)]));
  }
  return value;
}

/** apply: marker → {fileName, assetByteArray}, after checking the file did not change. */
export function materialize(value: unknown): unknown {
  if (isMarker(value)) {
    const bytes = readFileSync(resolveInDir(value.__file));
    if (sha256(bytes) !== value.sha256) throw new Error(`Asset ${value.__file} changed after the plan was made. Plan again.`);
    return { fileName: value.fileName, assetByteArray: bytes.toString("base64") };
  }
  if (Array.isArray(value)) return value.map(materialize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, materialize(v)]));
  return value;
}

/** What the read-back should show for an uploaded asset: GAM keeps the file name. */
export function comparable(value: unknown): unknown {
  if (isMarker(value)) return { fileName: value.fileName };
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, comparable(v)]));
  return value;
}

/** Every file marker in a value, with where it sits. */
export function filesIn(value: unknown, where = ""): Array<{ where: string; marker: FileMarker }> {
  if (isMarker(value)) return [{ where, marker: value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => filesIn(v, `${where}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => filesIn(v, where ? `${where}.${k}` : k));
  return [];
}

export function hasFiles(value: unknown): boolean {
  if (isMarker(value)) return true;
  if (Array.isArray(value)) return value.some(hasFiles);
  if (value && typeof value === "object") return Object.values(value).some(hasFiles);
  return false;
}

/** The asset folder's files: what each really is, and its pixel size for images. */
export function listAssets(): Array<{ file: string; bytes: number; kind: Kind; width?: number; height?: number; note?: string }> {
  const dir = assetDir();
  return readdirSync(dir)
    .filter((f) => !f.startsWith(".") && statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => {
      const bytes = readFileSync(join(dir, f));
      const kind = sniff(bytes);
      const claimed = EXT[extname(f).toLowerCase()];
      const text = kind === "unknown" && /^\s*</.test(bytes.subarray(0, 200).toString("utf8"));
      return {
        file: f, bytes: bytes.length, kind, ...dimensions(bytes, kind),
        ...(claimed && kind !== "unknown" && claimed !== kind ? { note: `a ${kind} file named ${extname(f)}` } : {}),
        ...(() => {
          const named = f.match(/(\d+)x(\d+)/);
          const dims = dimensions(bytes, kind);
          return named && dims && (Number(named[1]) !== dims.width || Number(named[2]) !== dims.height)
            ? { note: `named ${named[0]} but is ${dims.width}x${dims.height} pixels` } : {};
        })(),
        ...(text ? { note: extname(f).toLowerCase() === ".zip" ? "HTML renamed to .zip, not a bundle" : "HTML/text, not an uploadable creative on its own" } : {}),
      };
    });
}
