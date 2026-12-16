// How a hosted deck's versions are laid out and described. Pure: no files, no callers.
//
//   decks/<id>/<dir>/deck.html     the version's deck document
//   decks/<id>/<dir>/files.json    every file of the version: where its bytes are kept, its size and hash
//   decks/<id>/<dir>/<path>        only the files this version added or changed
//
// A version's file list points each unchanged theme file and asset at the folder of the version
// that wrote it, so one slide edit writes deck.html, the list and the record, not the whole deck.
// Versions are never deleted, so a pointer never dangles. A folder name carries a random suffix,
// which means two writers that both think they are making version 5 never write into the same
// folder: only the one whose record commit wins is listed, and the other's files are unreferenced.
import { createHash, randomBytes } from "node:crypto";

export const FILE_LIST = "files.json";
export const DECK_HTML_FILE = "deck.html";
const NOTE_MAX = 200;

/** @typedef {{ dir: string, bytes: number, sha256: string }} StoredFile */

export const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A new version's folder name. A version written before lists existed lives in `v<n>`. */
export function newVersionDir(version) {
  return `v${version}-${randomBytes(4).toString("hex")}`;
}

/** The folder of a version, from its record. */
export function versionDir(record) {
  return record.dir ?? `v${record.version}`;
}

/** A version note as one short line, never empty. */
export function cleanNote(note, fallback) {
  const line = String(note ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NOTE_MAX);
  return line || fallback;
}

/**
 * What to write for a new version, given the files it must hold and the files the previous
 * version listed: the files that are new or changed, and the paths to leave out.
 * @param {Map<string, StoredFile> | null} previous
 * @param {{ path: string, bytes: Buffer }[]} wanted
 */
export function diffFiles(previous, wanted) {
  const replace = new Map();
  const keep = new Set();
  for (const file of wanted) {
    keep.add(file.path);
    const before = previous?.get(file.path);
    if (!before || before.sha256 !== sha256Of(file.bytes)) replace.set(file.path, file.bytes);
  }
  const drop = new Set([...(previous?.keys() ?? [])].filter((path) => !keep.has(path)));
  return { replace, drop };
}

/** A file list as it is stored. */
export function encodeFileList(list) {
  return Buffer.from(`${JSON.stringify({ files: Object.fromEntries([...list].sort()) }, null, 2)}\n`);
}

/** @returns {Map<string, StoredFile> | null} null when the bytes are not a file list */
export function decodeFileList(bytes) {
  try {
    const files = JSON.parse(bytes.toString("utf8"))?.files;
    if (!files || typeof files !== "object") return null;
    return new Map(Object.entries(files));
  } catch {
    return null;
  }
}

/**
 * The slides a change touched: those added, removed or whose content differs, in the order they
 * stand in the new deck (removed ones last), plus any slide the change named that is still
 * there, so a move that changes no slide's content still says which slide moved.
 * @param {{ slide_id: string | null, hash: string }[]} before
 * @param {{ slide_id: string | null, hash: string }[]} after
 * @param {string[]} [named]
 */
export function slidesTouched(before, after, named = []) {
  const was = new Map(before.filter((s) => s.slide_id).map((s) => [s.slide_id, s.hash]));
  const now = new Map(after.filter((s) => s.slide_id).map((s) => [s.slide_id, s.hash]));
  const touched = [];
  for (const [id, hash] of now) if (was.get(id) !== hash) touched.push(id);
  for (const id of was.keys()) if (!now.has(id)) touched.push(id);
  for (const id of named) if (now.has(id) && !touched.includes(id)) touched.push(id);
  return touched;
}

/** The records of a deck's slides, as a version keeps them. */
export function slideRecords(slides) {
  return slides.map((slide) => ({ slide_id: slide.slide_id, hash: slide.hash, title: slide.title }));
}

/**
 * A version as the tools show it: who made it, when, what it did and which slides it touched.
 * @param {any} record
 */
export function describeVersion(record) {
  return {
    version: record.version,
    author: record.published_by,
    at: record.published_at,
    action: record.action ?? "publish",
    note: record.note ?? "",
    slides_touched: record.touched ?? [],
    slides: record.slides.length,
    ...(record.restored_from ? { restored_from: record.restored_from } : {}),
  };
}
