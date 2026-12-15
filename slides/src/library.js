// The deck library: every deck slidewright knows about, for the home page and `deck list`.
//
// A deck is a folder with a deck.html (deck.json is optional). The library is the union of
//   - the registry, `library.json` in the state folder: `deck add`, `deck new`, `deck review`,
//     `deck present` and opening a deck's HTML record the folder there, and `deck remove` drops it;
//   - every deck folder found under the library roots (default ~/Documents/decks, created when the
//     library is first listed), minus the ones `deck remove` hid.
// `deck remove` only takes a deck off the library; `deck delete` (trash.js) moves the folder to
// the trash.
// The library only reads deck folders. Nothing here writes into one; the actions that do (new,
// review, present) are the deck commands the user asked for.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { stateDir as defaultStateDir } from "../../src/paths.js";
import { DECK_FILE, DECK_HTML, readDeckConfig } from "./deck-config.js";
import { defaultPackName } from "./design-packs.js";
import { DECK_COMMAND, DECKS_DIR_ENV, DEFAULT_DECKS_DIR, USER_PACKS_DIR } from "./identity.js";

export const LIBRARY_FILE = "library.json";
// How deep below a root the scan looks for deck folders: root/deck and root/group/deck.
const SCAN_DEPTH = 2;
// Folders a deck keeps inside itself, plus the usual noise; never scanned for nested decks.
// Your own design packs (USER_PACKS_DIR) sit in the default root too.
const SKIP_DIRS = new Set(["node_modules", "theme", "materials", "snapshots", "assets", "fonts", USER_PACKS_DIR]);
const DECK_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u;

/** The library root "New deck" writes into when no roots are configured. */
export function defaultLibraryRoot(env = process.env) {
  const configured = env[DECKS_DIR_ENV]?.trim();
  return path.resolve(configured || path.join(os.homedir(), DEFAULT_DECKS_DIR));
}

function canonical(dir) {
  try {
    return realpathSync(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

/** A deck's stable id in URLs: a hash of its canonical folder, like a session key. Not a secret. */
export function deckId(dir) {
  return createHash("sha256").update(nativeCanonical(dir)).digest("hex").slice(0, 16);
}

// The native realpath, as the session store resolves a reviewed file: on Windows the JS realpath
// keeps an 8.3 short name (RUNNER~1), so a library folder and the same folder reached through its
// review session would get two ids, and the review's nav and /present would not find the deck.
function nativeCanonical(dir) {
  try {
    return realpathSync.native(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

export function isDeckFolder(dir) {
  try {
    return statSync(path.join(dir, DECK_HTML)).isFile();
  } catch {
    return false;
  }
}

function libraryFile(stateDir) {
  return path.join(stateDir, LIBRARY_FILE);
}

/**
 * The registry. A missing or unreadable file is an empty library with the default root; a
 * corrupt file is never overwritten silently by a read.
 * @param {string} stateDir
 * @returns {{ decks: string[], hidden: string[], roots: string[] | null }}
 */
export function readLibrary(stateDir = defaultStateDir()) {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(libraryFile(stateDir), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new AxiError(`${libraryFile(stateDir)} is not valid JSON (${error.message})`, "VALIDATION_ERROR", [
        "Fix or delete the file; the library rebuilds from the library roots",
      ]);
    }
  }
  const strings = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []);
  return {
    decks: strings(raw.decks),
    hidden: strings(raw.hidden),
    roots: Array.isArray(raw.roots) ? strings(raw.roots) : null,
  };
}

function writeLibrary(stateDir, library) {
  mkdirSync(stateDir, { recursive: true });
  const file = libraryFile(stateDir);
  const temporary = `${file}.${process.pid}.tmp`;
  const body = { version: 1, decks: library.decks, hidden: library.hidden };
  if (library.roots) body.roots = library.roots;
  writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(temporary, file);
}

/** The folders scanned for decks: the configured roots, or the default root. */
export function libraryRoots(stateDir = defaultStateDir(), env = process.env) {
  return readLibrary(stateDir).roots ?? [defaultLibraryRoot(env)];
}

function deckFolderFor(target) {
  const resolved = path.resolve(target);
  return resolved.endsWith(".html") ? path.dirname(resolved) : resolved;
}

/** Register a deck folder (or a file in it). The folder must hold a deck.html. */
export function addDeck(target, stateDir = defaultStateDir()) {
  const dir = canonical(deckFolderFor(target));
  if (!isDeckFolder(dir)) {
    throw new AxiError(`No deck at ${dir} (a deck folder holds a ${DECK_HTML})`, "NOT_FOUND", [
      `Create one with \`${DECK_COMMAND} new ${target}\``,
    ]);
  }
  const library = readLibrary(stateDir);
  const added = !library.decks.includes(dir);
  if (added) library.decks.push(dir);
  library.hidden = library.hidden.filter((entry) => entry !== dir);
  writeLibrary(stateDir, library);
  return { dir, id: deckId(dir), added };
}

/**
 * Unregister a deck. A deck under a library root would be found again by the next scan, so it is
 * hidden instead; `deck add` brings it back. Nothing in the folder is touched.
 */
export function removeDeck(target, stateDir = defaultStateDir(), env = process.env) {
  const dir = canonical(deckFolderFor(target));
  const library = readLibrary(stateDir);
  const registered = library.decks.includes(dir);
  library.decks = library.decks.filter((entry) => entry !== dir);
  const roots = (library.roots ?? [defaultLibraryRoot(env)]).map(canonical);
  const underRoot = roots.some((root) => dir === root || dir.startsWith(`${root}${path.sep}`));
  if (underRoot && !library.hidden.includes(dir)) library.hidden.push(dir);
  if (!registered && !underRoot) {
    throw new AxiError(`${dir} is not in the library`, "NOT_FOUND", [
      `Run \`${DECK_COMMAND} list\` to see the library`,
    ]);
  }
  writeLibrary(stateDir, library);
  return { dir, removed: true, ...(underRoot ? { hidden: true } : {}) };
}

/** Forget a deck folder that is gone (deleted to the trash): neither registered nor hidden. */
export function unlistDeck(dir, stateDir = defaultStateDir()) {
  const library = readLibrary(stateDir);
  const decks = library.decks.filter((entry) => entry !== dir);
  const hidden = library.hidden.filter((entry) => entry !== dir);
  if (decks.length === library.decks.length && hidden.length === library.hidden.length) return;
  writeLibrary(stateDir, { ...library, decks, hidden });
}

/**
 * Record the deck an opened file belongs to. Best effort: a file outside any deck folder, or a
 * state folder that cannot be written, is ignored so it never breaks the command that opened it.
 */
export function registerDeckForFile(file, stateDir = defaultStateDir()) {
  try {
    const dir = deckFolderFor(file);
    if (!isDeckFolder(dir)) return null;
    const canonicalDir = canonical(dir);
    const library = readLibrary(stateDir);
    if (library.decks.includes(canonicalDir) && !library.hidden.includes(canonicalDir)) return canonicalDir;
    return addDeck(canonicalDir, stateDir).dir;
  } catch {
    return null;
  }
}

export function addRoot(target, stateDir = defaultStateDir(), env = process.env) {
  const dir = path.resolve(target);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new AxiError(`No folder at ${dir}`, "NOT_FOUND", ["A library root must be an existing folder"]);
  }
  const library = readLibrary(stateDir);
  const roots = library.roots ?? [defaultLibraryRoot(env)];
  if (!roots.includes(dir)) roots.push(dir);
  library.roots = roots;
  writeLibrary(stateDir, library);
  return { roots };
}

export function removeRoot(target, stateDir = defaultStateDir(), env = process.env) {
  const dir = path.resolve(target);
  const library = readLibrary(stateDir);
  const roots = library.roots ?? [defaultLibraryRoot(env)];
  if (!roots.includes(dir)) {
    throw new AxiError(`${dir} is not a library root`, "NOT_FOUND", [`Run \`${DECK_COMMAND} roots\` to list them`]);
  }
  library.roots = roots.filter((entry) => entry !== dir);
  writeLibrary(stateDir, library);
  return { roots: library.roots };
}

function scanRoot(root, depth, found) {
  if (isDeckFolder(root)) found.add(canonical(root));
  if (depth === 0) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    scanRoot(path.join(root, entry.name), depth - 1, found);
  }
}

/**
 * Every deck folder in the library: registered decks that still exist, then decks under the roots
 * that were not hidden. The default root is created when missing, so "New deck" has a home.
 */
export function discoverDecks(stateDir = defaultStateDir(), env = process.env) {
  const library = readLibrary(stateDir);
  const roots = library.roots ?? [defaultLibraryRoot(env)];
  if (!library.roots) mkdirSync(roots[0], { recursive: true });
  const found = new Set();
  for (const dir of library.decks) if (isDeckFolder(dir)) found.add(canonical(dir));
  for (const root of roots) scanRoot(root, SCAN_DEPTH, found);
  for (const dir of library.hidden) found.delete(dir);
  return [...found];
}

// Parsing a large deck is the slow part of listing, so a summary is kept until the file changes.
const parseCache = new Map();

function parsedDeck(file) {
  const stat = statSync(file);
  const cached = parseCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const html = readFileSync(file, "utf8");
  const $ = cheerio.load(html);
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    title: $("title").first().text().trim(),
    slides: $(".slide").length,
    thumbnail: null,
  };
  parseCache.set(file, entry);
  return entry;
}

function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** A deck's display title: deck.json's title, else deck.html's <title>, else the folder name. */
export function deckTitle(dir) {
  let title = "";
  try {
    title = readDeckConfig(dir).config.title;
  } catch {
    // A broken deck.json falls back to the HTML title.
  }
  return title || parsedDeck(path.join(dir, DECK_HTML)).title || path.basename(dir);
}

/**
 * What a library card shows for one deck folder. A deck whose deck.json is broken still lists,
 * with the problem in `error`, so the user can find and fix it.
 */
export function summarizeDeck(dir) {
  const deckHtml = path.join(dir, DECK_HTML);
  const parsed = parsedDeck(deckHtml);
  let config = null;
  let error;
  try {
    config = readDeckConfig(dir).config;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const edited = Math.max(parsed.mtimeMs, mtimeOf(path.join(dir, DECK_FILE)));
  return {
    id: deckId(dir),
    dir,
    title: config?.title || parsed.title || path.basename(dir),
    slides: parsed.slides,
    pack: config?.design?.pack || defaultPackName(),
    theme: config?.design?.theme || null,
    edited: new Date(edited).toISOString(),
    ...(error ? { error } : {}),
  };
}

/** Every deck in the library, most recently edited first. */
export function listLibrary(stateDir = defaultStateDir(), env = process.env) {
  const decks = [];
  for (const dir of discoverDecks(stateDir, env)) {
    try {
      decks.push(summarizeDeck(dir));
    } catch {
      // A deck that vanished or became unreadable mid-listing is left out of this listing.
    }
  }
  return decks.sort((a, b) => b.edited.localeCompare(a.edited) || a.title.localeCompare(b.title));
}

/** The library deck with this id, or null. Only a deck in the library resolves. */
export function findDeck(id, stateDir = defaultStateDir(), env = process.env) {
  if (!/^[0-9a-f]{16}$/.test(String(id))) return null;
  return discoverDecks(stateDir, env).find((dir) => deckId(dir) === id) ?? null;
}

// The thumbnail document pins slide 1 to the top-left of a 1280x720 viewport; the home page scales
// the frame down. Scripts are dropped (the frame is sandboxed without scripts anyway).
const THUMB_STYLE = `<style>html,body{margin:0!important;padding:0!important;width:1280px!important;height:720px!important;min-height:0!important;overflow:hidden!important;display:block!important}.slide{margin:0!important;box-shadow:none!important}</style>`;

/** The first slide of a deck as a standalone document whose relative URLs resolve under `baseHref`. */
export function thumbnailHtml(dir, baseHref) {
  const deckHtml = path.join(dir, DECK_HTML);
  const parsed = parsedDeck(deckHtml);
  if (parsed.thumbnail?.baseHref === baseHref) return parsed.thumbnail.html;
  const $ = cheerio.load(readFileSync(deckHtml, "utf8"));
  $("script").remove();
  $(".slide").slice(1).remove();
  $("head").prepend(`<base href="${baseHref.replaceAll('"', "%22")}">`);
  $("head").append(THUMB_STYLE);
  parsed.thumbnail = { baseHref, html: $.html() };
  return parsed.thumbnail.html;
}

/** Turn a deck name into its folder name: "Acme QBR" becomes "acme-qbr". */
export function deckFolderName(name) {
  const trimmed = String(name ?? "").trim();
  if (!DECK_NAME_RE.test(trimmed) || trimmed.includes("..")) {
    throw new AxiError(
      "A deck name uses letters, numbers, spaces, dots, dashes and underscores (up to 80)",
      "VALIDATION_ERROR",
    );
  }
  return trimmed.toLowerCase().replace(/\s+/g, "-").replace(/-{2,}/g, "-");
}

/** Where "New deck" puts a deck with this name: a folder in the first library root. */
export function newDeckFolder(name, stateDir = defaultStateDir(), env = process.env) {
  const [root] = libraryRoots(stateDir, env);
  if (!root) {
    throw new AxiError("The library has no roots to create a deck in", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} roots add <folder>\``,
    ]);
  }
  mkdirSync(root, { recursive: true });
  const dir = path.join(root, deckFolderName(name));
  if (existsSync(dir)) {
    throw new AxiError(`${dir} already exists`, "VALIDATION_ERROR", ["Pick another name for the new deck"]);
  }
  return dir;
}
