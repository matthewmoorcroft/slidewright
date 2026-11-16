// The deck trash: Delete moves a deck folder out of its place into <state dir>/trash/, where it
// waits 30 days for a Restore before it is removed for good.
//
//   <state dir>/trash/<id>/trashed.json   what was deleted, from where, and when (the marker)
//   <state dir>/trash/<id>/deck/          the deck folder itself
//
// Only an entry slidewright made is ever touched: a real folder (never a symlink) whose name is a
// trash id and whose trashed.json carries this app's name. The purge runs when the server starts
// and whenever the library or the trash is listed; there is no timer. `deck remove` is a different
// action: it only takes a deck off the library and never moves or deletes a file.
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { stateDir as defaultStateDir } from "../../src/paths.js";
import { APP_NAME, DECK_COMMAND } from "./identity.js";
import { addDeck, deckTitle, defaultLibraryRoot, isDeckFolder, readLibrary, unlistDeck } from "./library.js";

export const TRASH_DIR = "trash";
export const TRASH_META = "trashed.json";
export const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENTRY_DECK = "deck";
const TRASH_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{8}$/;

export function trashDir(stateDir = defaultStateDir()) {
  return path.join(stateDir, TRASH_DIR);
}

function canonical(dir) {
  try {
    return realpathSync(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

function inside(child, parent) {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function newTrashId(now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

/** An entry's metadata when slidewright made it, else null. Never follows a symlink. */
function readEntry(stateDir, id) {
  if (!TRASH_ID_RE.test(String(id))) return null;
  const entry = path.join(trashDir(stateDir), id);
  try {
    if (!lstatSync(entry).isDirectory()) return null;
    const metaFile = path.join(entry, TRASH_META);
    if (!lstatSync(metaFile).isFile()) return null;
    const meta = JSON.parse(readFileSync(metaFile, "utf8"));
    const deletedMs = Date.parse(meta?.deleted_at);
    if (meta?.app !== APP_NAME || meta.id !== id || typeof meta.dir !== "string" || !Number.isFinite(deletedMs)) {
      return null;
    }
    return { entry, meta, deletedMs };
  } catch {
    return null;
  }
}

function entryOrThrow(stateDir, id) {
  const found = readEntry(stateDir, id);
  if (!found) {
    throw new AxiError(`${id} is not in the trash`, "NOT_FOUND", [`Run \`${DECK_COMMAND} trash\` to list it`]);
  }
  return found;
}

// Every file, folder and link under a tree with its size or link target, to check a copy.
function treeShape(root) {
  const shape = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relName = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) shape.push(`l ${relName} ${readlinkSync(full)}`);
      else if (stat.isDirectory()) {
        shape.push(`d ${relName}`);
        walk(full, relName);
      } else shape.push(`f ${relName} ${stat.size}`);
    }
  };
  walk(root, "");
  return shape.join("\n");
}

const defaultCopy = (from, to) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true });

/**
 * Move a folder. A rename when both sides are on one volume; otherwise copy, check the copy has
 * every file at its size, and only then remove the original. A copy that does not match is
 * removed and the original stays.
 */
function moveFolder(from, to, { rename = renameSync, copy = defaultCopy } = {}) {
  try {
    rename(from, to);
    return;
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
  }
  try {
    copy(from, to);
    if (!existsSync(to) || treeShape(from) !== treeShape(to)) {
      throw new AxiError(`The copy of ${from} did not match the original`, "SERVER_ERROR", [
        "Nothing was moved; check the free space and try again",
      ]);
    }
  } catch (error) {
    rmSync(to, { recursive: true, force: true });
    throw error;
  }
  rmSync(from, { recursive: true, force: true });
}

function summarize({ meta, deletedMs }, now) {
  const purgeMs = deletedMs + TRASH_DAYS * DAY_MS;
  return {
    id: meta.id,
    title: meta.title,
    dir: meta.dir,
    deleted_at: meta.deleted_at,
    purge_after: new Date(purgeMs).toISOString(),
    days_left: Math.max(0, Math.ceil((purgeMs - now) / DAY_MS)),
  };
}

/**
 * Delete a deck: move its folder into the trash and take it off the library. Refuses a library
 * root, the folder holding the state folder, and anything already in the trash.
 * @param {string} target a deck folder or a file in it
 * @param {{ stateDir?: string, env?: NodeJS.ProcessEnv, now?: number, rename?: (from: string, to: string) => void, copy?: (from: string, to: string) => void }} [options]
 */
export function trashDeck(
  target,
  { stateDir = defaultStateDir(), env = process.env, now = Date.now(), rename, copy } = {},
) {
  const resolved = path.resolve(target);
  const dir = canonical(resolved.endsWith(".html") ? path.dirname(resolved) : resolved);
  if (!isDeckFolder(dir)) {
    throw new AxiError(`No deck at ${dir}`, "NOT_FOUND", [`Run \`${DECK_COMMAND} list\` to see the library`]);
  }
  const roots = (readLibrary(stateDir).roots ?? [defaultLibraryRoot(env)]).map(canonical);
  if (roots.includes(dir)) {
    throw new AxiError(`${dir} is a library root, not a deck to delete`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} roots remove ${dir}\` to stop scanning it`,
    ]);
  }
  const state = canonical(stateDir);
  if (inside(state, dir) || inside(dir, state)) {
    throw new AxiError(`${dir} holds or sits in the ${APP_NAME} state folder`, "VALIDATION_ERROR", [
      "Move the deck to its own folder first",
    ]);
  }
  const title = deckTitle(dir);
  const id = newTrashId(now);
  const entry = path.join(trashDir(stateDir), id);
  mkdirSync(entry, { recursive: true });
  const meta = { app: APP_NAME, version: 1, id, dir, title, deleted_at: new Date(now).toISOString() };
  writeFileSync(path.join(entry, TRASH_META), `${JSON.stringify(meta, null, 2)}\n`);
  try {
    moveFolder(dir, path.join(entry, ENTRY_DECK), { rename, copy });
  } catch (error) {
    rmSync(entry, { recursive: true, force: true });
    throw error;
  }
  unlistDeck(dir, stateDir);
  return summarize({ meta, deletedMs: now }, now);
}

/** Remove every entry deleted at least 30 days before `now`. Returns the ids removed. */
export function purgeTrash({ stateDir = defaultStateDir(), now = Date.now() } = {}) {
  let names;
  try {
    names = readdirSync(trashDir(stateDir));
  } catch {
    return [];
  }
  const purged = [];
  for (const name of names.sort()) {
    const found = readEntry(stateDir, name);
    if (!found || now - found.deletedMs < TRASH_DAYS * DAY_MS) continue;
    rmSync(found.entry, { recursive: true, force: true });
    purged.push(name);
  }
  return purged;
}

/** Purge, but never let a purge failure break the listing that triggered it. */
export function purgeTrashQuietly(options) {
  try {
    return purgeTrash(options);
  } catch {
    return [];
  }
}

/** The trashed decks, most recently deleted first, after purging the ones that are due. */
export function listTrash({ stateDir = defaultStateDir(), now = Date.now() } = {}) {
  purgeTrashQuietly({ stateDir, now });
  let names;
  try {
    names = readdirSync(trashDir(stateDir));
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    const found = readEntry(stateDir, name);
    if (found && existsSync(path.join(found.entry, ENTRY_DECK))) entries.push(summarize(found, now));
  }
  return entries.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at) || a.title.localeCompare(b.title));
}

/**
 * Move a trashed deck back to its folder and into the library. Refuses when that path is taken.
 * @param {string} id
 * @param {{ stateDir?: string, rename?: (from: string, to: string) => void, copy?: (from: string, to: string) => void }} [options]
 */
export function restoreDeck(id, { stateDir = defaultStateDir(), rename, copy } = {}) {
  const found = entryOrThrow(stateDir, id);
  const { dir, title } = found.meta;
  let taken = true;
  try {
    lstatSync(dir);
  } catch (error) {
    taken = error?.code !== "ENOENT";
  }
  if (taken) {
    throw new AxiError(`${dir} already exists, so "${title}" cannot go back there`, "CONFLICT", [
      "Move or rename what is there now, then restore again",
    ]);
  }
  mkdirSync(path.dirname(dir), { recursive: true });
  moveFolder(path.join(found.entry, ENTRY_DECK), dir, { rename, copy });
  rmSync(found.entry, { recursive: true, force: true });
  return { dir, title, deck_id: addDeck(dir, stateDir).id };
}

/** Remove a trashed deck for good. */
export function deleteForever(id, { stateDir = defaultStateDir() } = {}) {
  const found = entryOrThrow(stateDir, id);
  rmSync(found.entry, { recursive: true, force: true });
  return { id, title: found.meta.title, dir: found.meta.dir, deleted: true };
}
