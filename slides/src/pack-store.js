// Your own design packs: duplicate, rename, export and import. They live in the user packs folder
// (design-packs.js `userPacksDir`), one folder per pack, named by the pack's id.
//
// - A pack's id is its folder name and never changes, so a deck's `design.pack` keeps resolving.
//   Its display name is the manifest's `name`, which renaming rewrites.
// - Built-in packs are read-only: renaming one first duplicates it into your packs, then renames
//   the copy. Decks that use the built-in keep using it.
// - Export writes the pack as one ZIP with the bundle at its root (the Claude Design / tellr
//   layout). Import takes such a ZIP, or a folder, into a staging folder, checks it with the
//   same rules as `deck pack` (validatePack), and only then moves it into place, so a pack that
//   fails is never listed.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import {
  listAllPacks,
  listPacks,
  loadPackDir,
  MANIFEST_FILE,
  manifestTokensFromCss,
  PACK_NAME_RE,
  readPackCss,
  resolvePack,
  userPacksDir,
  validatePack,
} from "./design-packs.js";
import { DECK_COMMAND } from "./identity.js";
import { loadPrinciples, PRINCIPLES_MD, renderPrinciplesMarkdown } from "./principles.js";
import { createZip, readZip } from "./zip.js";

const TITLE_MAX = 80;
// tellr's per-entry and whole-bundle import limits.
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 500 * 1024 * 1024;
// Archive noise that is never part of a pack.
const JUNK = /(?:^|\/)(?:__MACOSX\/|\.DS_Store$|Thumbs\.db$)/;

/** A display name: one line of text, at most 80 characters. */
export function normalizePackTitle(value) {
  const title = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) throw new AxiError("A design pack needs a name", "VALIDATION_ERROR");
  if (title.length > TITLE_MAX) {
    throw new AxiError(`A design pack name is at most ${TITLE_MAX} characters`, "VALIDATION_ERROR");
  }
  return title;
}

/** "Acme Brand 2" becomes "acme-brand-2"; a name with no letters or digits becomes "pack". */
export function packIdFromTitle(title) {
  const slug = String(title ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return PACK_NAME_RE.test(slug) ? slug : "pack";
}

/** An id no built-in or user pack uses yet: the base, else base-2, base-3, ... */
export function uniquePackId(base, env = process.env) {
  const taken = new Set(listPacks().map((pack) => pack.name));
  const root = userPacksDir(env);
  const free = (id) => !taken.has(id) && !existsSync(path.join(root, id));
  if (free(base)) return base;
  for (let n = 2; ; n++) if (free(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * A display name no listed pack shows yet: the base, else "base 2", "base 3", ... Used when the
 * name was not chosen (a default duplicate name, an import's own name), so the New deck dialog
 * never lists two packs under one name. A name the user types is kept as given.
 */
export function uniquePackTitle(base, env = process.env) {
  const taken = new Set(listAllPacks(env).map((pack) => pack.title.toLowerCase()));
  const free = (title) => !taken.has(title.toLowerCase());
  if (free(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const title = `${base.slice(0, TITLE_MAX - suffix.length).trimEnd()}${suffix}`;
    if (free(title)) return title;
  }
}

/** A listed pack (built-in or yours) by id, or a NOT_FOUND error. */
export function findPack(id, env = process.env) {
  const pack = listAllPacks(env).find((entry) => entry.name === id);
  if (!pack) {
    throw new AxiError(`No design pack with the id ${id}`, "NOT_FOUND", [`Run \`${DECK_COMMAND} packs\` to list them`]);
  }
  return pack;
}

/** A pack by id, or by folder path for the CLI. */
function packFor(ref, env) {
  if (PACK_NAME_RE.test(String(ref))) return findPack(ref, env);
  return resolvePack(ref, { env });
}

function writeManifest(dir, manifest) {
  writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

function setTitle(dir, title) {
  const manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), "utf8"));
  manifest.name = title;
  writeManifest(dir, manifest);
}

function summary(pack) {
  return { id: pack.name, name: pack.title, dir: pack.dir, source: pack.source };
}

/**
 * Copy a pack into your packs folder under a new id, named `title` (default "<name> copy").
 * @param {string} ref  a pack id, or a folder path
 * @param {{ title?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function duplicatePack(ref, { title, env = process.env } = {}) {
  const source = packFor(ref, env);
  const name =
    title === undefined ? uniquePackTitle(normalizePackTitle(`${source.title} copy`), env) : normalizePackTitle(title);
  const root = userPacksDir(env);
  mkdirSync(root, { recursive: true });
  const id = uniquePackId(packIdFromTitle(name), env);
  const dir = path.join(root, id);
  // A symlink in a pack is refused by validatePack; a copy never follows one out of the pack.
  cpSync(source.dir, dir, { recursive: true, filter: (from) => !lstatSync(from).isSymbolicLink() });
  setTitle(dir, name);
  return { ...summary(loadPackDir(dir, { user: true })), from: source.name };
}

/**
 * Rename a pack. Only the display name changes; the id, and so every deck that uses the pack,
 * stays. A built-in pack is duplicated first and the copy renamed.
 * @param {string} id
 * @param {string} title
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
export function renamePack(id, title, { env = process.env } = {}) {
  const name = normalizePackTitle(title);
  const pack = findPack(id, env);
  if (pack.builtIn) {
    return { ...duplicatePack(pack.name, { title: name, env }), duplicated: true };
  }
  setTitle(pack.dir, name);
  return { ...summary(loadPackDir(pack.dir, { user: true })), duplicated: false };
}

/** The files a pack exports, as ZIP entries: everything but dotfiles and archive noise. */
export function packFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join("/");
      if (entry.name.startsWith(".") || JUNK.test(rel) || lstatSync(full).isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ name: rel, data: readFileSync(full), mtime: statSync(full).mtime });
    }
  };
  walk(dir);
  return out;
}

/** The pack as one ZIP: the bundle at the archive root, as Claude Design and tellr import it. */
export function exportPackZip(ref, { env = process.env } = {}) {
  const pack = packFor(ref, env);
  return { pack, zip: createZip(packFiles(pack.dir)), filename: `${pack.name}.zip` };
}

/**
 * `deck design export <pack> [--out file.zip]`.
 * @param {string} ref
 * @param {{ out?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function exportPack(ref, { out, env = process.env } = {}) {
  const { pack, zip, filename } = exportPackZip(ref, { env });
  const target = path.resolve(out || filename);
  if (existsSync(target) && statSync(target).isDirectory()) {
    throw new AxiError(`${target} is a folder; name the .zip file to write`, "VALIDATION_ERROR");
  }
  writeFileSync(target, zip);
  return { pack: pack.name, name: pack.title, zip: target, bytes: zip.length, files: readZip(zip).length };
}

/** The folder in `dir` that holds the manifest: `dir` itself, or its one subfolder. */
function bundleRoot(dir) {
  if (existsSync(path.join(dir, MANIFEST_FILE))) return dir;
  const entries = readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith("."));
  if (entries.length === 1 && entries[0].isDirectory() && existsSync(path.join(dir, entries[0].name, MANIFEST_FILE))) {
    return path.join(dir, entries[0].name);
  }
  throw new AxiError(`No ${MANIFEST_FILE} at the root of the package`, "VALIDATION_ERROR", [
    "A design package holds _ds_manifest.json at its root, or inside one top folder",
  ]);
}

function refused(errors) {
  return new AxiError(
    `The design package does not pass the pack rules (${errors.length} problem${errors.length === 1 ? "" : "s"})`,
    "VALIDATION_ERROR",
    errors.slice(0, 12),
  );
}

/**
 * Import a design package from a ZIP (a Buffer, or a path to a .zip) or a folder into your packs.
 * It is checked in a staging folder first and lands only when it passes. Manifest tokens[] and
 * principles.md are regenerated when they drifted from their sources.
 * @param {Buffer | string} source
 * @param {{ title?: string, env?: NodeJS.ProcessEnv, filename?: string }} [options]
 */
export function importPack(source, { title, env = process.env, filename = "" } = {}) {
  const root = userPacksDir(env);
  mkdirSync(root, { recursive: true });
  const staging = path.join(root, `.import-${process.pid}-${Date.now().toString(36)}`);
  mkdirSync(staging);
  try {
    let label = filename;
    if (Buffer.isBuffer(source) || String(source).toLowerCase().endsWith(".zip")) {
      const buffer = Buffer.isBuffer(source) ? source : readFileSync(path.resolve(source));
      if (!Buffer.isBuffer(source)) label = path.basename(String(source));
      const files = readZip(buffer, { maxEntryBytes: MAX_ENTRY_BYTES, maxTotalBytes: MAX_BUNDLE_BYTES }).filter(
        (file) => !JUNK.test(file.name),
      );
      const seen = new Set();
      for (const file of files) {
        const lower = file.name.toLowerCase();
        if (seen.has(lower)) throw refused([`${file.name} differs from another entry only in case`]);
        seen.add(lower);
        const target = path.join(staging, file.name);
        if (!target.startsWith(`${staging}${path.sep}`)) throw refused([`${file.name}: path escape`]);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, file.data);
      }
    } else {
      const from = path.resolve(String(source));
      if (!existsSync(from) || !statSync(from).isDirectory()) {
        throw new AxiError(`No folder or .zip at ${from}`, "NOT_FOUND");
      }
      const { errors } = validatePack(bundleRoot(from));
      if (errors.length) throw refused(errors);
      cpSync(bundleRoot(from), path.join(staging, "pack"), { recursive: true });
      label = path.basename(from);
    }
    const dir = bundleRoot(staging);
    const warnings = repairDerivedFiles(dir);
    const { errors, warnings: more } = validatePack(dir);
    if (errors.length) throw refused(errors);
    const manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), "utf8"));
    const name =
      title === undefined
        ? uniquePackTitle(
            normalizePackTitle(
              typeof manifest.name === "string" && manifest.name.trim()
                ? manifest.name
                : label.replace(/\.zip$/i, "") || "Imported pack",
            ),
            env,
          )
        : normalizePackTitle(title);
    if (name !== manifest.name) setTitle(dir, name);
    const id = uniquePackId(packIdFromTitle(name), env);
    renameSync(dir, path.join(root, id));
    const pack = loadPackDir(path.join(root, id), { user: true });
    return { ...summary(pack), warnings: [...warnings, ...more] };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * The two files this app derives from others, rewritten when they drifted: tellr dedups the
 * manifest's tokens against the CSS, and principles.md mirrors principles.json.
 */
function repairDerivedFiles(dir) {
  const warnings = [];
  let pack;
  try {
    pack = loadPackDir(dir, { user: true });
  } catch {
    return warnings;
  }
  const tokens = manifestTokensFromCss(readPackCss(pack));
  const key = (token) => `${token.name}\u0000${token.value}\u0000${token.kind}`;
  const declared = Array.isArray(pack.manifest.tokens) ? pack.manifest.tokens : [];
  if (declared.map(key).sort().join("\n") !== tokens.map(key).sort().join("\n")) {
    writeManifest(dir, { ...pack.manifest, tokens });
    warnings.push("manifest tokens[] were regenerated from the CSS");
  }
  try {
    const principles = loadPrinciples(pack);
    if (principles) {
      const markdown = renderPrinciplesMarkdown(principles);
      const file = path.join(dir, PRINCIPLES_MD);
      if (!existsSync(file) || readFileSync(file, "utf8") !== markdown) {
        writeFileSync(file, markdown);
        warnings.push(`${PRINCIPLES_MD} was regenerated from principles.json`);
      }
    }
  } catch {
    // validatePack reports a malformed principles.json.
  }
  return warnings;
}
