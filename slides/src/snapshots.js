// Deck versioning (docs/versioning.md). A snapshot is a full, timestamped copy of the deck folder
// in <deck>/snapshots/<YYYYMMDD-HHMMSS>-<trigger>/, so it opens in a browser as the deck looked
// then. snapshots/index.jsonl gets one line per snapshot and is only ever appended to;
// snapshots/INDEX.md is regenerated from it, newest first. No git, no database, and nothing here
// ever deletes a snapshot. The index also holds notes (`kind: "note"`): events worth seeing in the
// history, such as an export, that took no snapshot. Notes are never snapshots: nothing that
// resolves, restores, compares or links snapshots ever sees one.
//
// A file byte-identical to one already in a snapshot is hard-linked to it rather than copied.
// Links only ever join two snapshot files: a live deck file is never linked into a snapshot, and a
// restore copies, so editing the deck can never reach back into its history.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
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
import * as cheerio from "cheerio";

import { DECK_HTML, EXPORTS_DIR, ROUNDS_DIR, SNAPSHOTS_DIR, THEME_DIR, readDeckConfig } from "./deck-config.js";
import { APP_NAME, DECK_COMMAND } from "./identity.js";
import { buildReviewHtml, reviewPathFor } from "./review.js";
import { LOCKS_DIR, SLIDES_DIR, isSplitDeck, readDeckSource, unsplitDeck } from "./slide-files.js";
import { slideContentHash } from "./slide-hash.js";

export const INDEX_JSONL = "index.jsonl";
export const INDEX_MD = "INDEX.md";
export const SNAPSHOT_TRIGGERS = Object.freeze([
  "round",
  "apply",
  "before-restore",
  "manual",
  "imported",
  "split",
  "join",
  "build",
  "slide",
  "values",
  "motion",
  "edit",
  "pull",
]);

// Never part of a snapshot: the history itself, the append-only rounds, a split deck's edit locks,
// exports (rebuilt from the deck by `deck export`), version-control and dependency folders, and top-level files rebuilt from deck.html or kept as
// hand-made backups (which `deck snapshots import` adopts instead).
const SKIPPED_DIRS = new Set([SNAPSHOTS_DIR, ROUNDS_DIR, LOCKS_DIR, ".git", "node_modules"]);
const SKIPPED_FILES = new Set([".DS_Store"]);
const DERIVED_FILE = /\.(?:review|present)\.html$/i;
export const HAND_BACKUP_FILE = /^deck\.(.*backup.*)\.html$/i;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

/** Local `YYYYMMDD-HHMMSS`, the prefix of every snapshot id. */
export function snapshotStamp(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** "27 Sep 13:51", local time. */
export function displayTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso ?? "");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function snapshotsDir(deckDir) {
  return path.join(deckDir, SNAPSHOTS_DIR);
}

/** Deck-relative (posix) paths of every file a snapshot of `deckDir` holds, sorted. */
export function snapshotFileList(deckDir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(deckDir, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      // A symlink could point anywhere on disk; a snapshot holds only the deck's own files.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".tmp-")) continue;
        if (!rel && entry.name === EXPORTS_DIR) continue;
        walk(childRel);
      } else if (entry.isFile()) {
        if (SKIPPED_FILES.has(entry.name)) continue;
        if (!rel && (DERIVED_FILE.test(entry.name) || HAND_BACKUP_FILE.test(entry.name))) continue;
        out.push(childRel);
      }
    }
  };
  walk("");
  return out.sort();
}

function slideTitle($, element) {
  const heading = $(element).find("h1, h2, h3, .title, .slide-title").first();
  const text = (heading.length ? heading.text() : $(element).text()).replace(/\s+/g, " ").trim();
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

/** `[{ index, id, hash, title }]` for every top-level `.slide`, hashed the way `deck hash` does. */
export function slideRecords(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element, i) => ({
      index: i + 1,
      id: $(element).attr("id") ?? null,
      hash: slideContentHash($.html(element)),
      title: slideTitle($, element),
    }));
}

/**
 * Align two slide lists by content hash. Slides in the longest common subsequence are unchanged;
 * an unmatched slide whose hash appears unmatched on the other side moved; the rest pair up by
 * position between unchanged slides as changed, and any left over were added or removed.
 * @param {{ hash: string }[]} before
 * @param {{ hash: string }[]} after
 */
export function diffSlides(before, after) {
  const n = before.length;
  const m = after.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = before[i].hash === after[j].hash ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (before[i].hash === after[j].hash) pairs.push([i++, j++]);
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  const matchedA = new Set(pairs.map(([a]) => a));
  const matchedB = new Set(pairs.map(([, b]) => b));
  const moved = [];
  const freeB = new Map();
  after.forEach((slide, j) => {
    if (matchedB.has(j)) return;
    if (!freeB.has(slide.hash)) freeB.set(slide.hash, []);
    freeB.get(slide.hash).push(j);
  });
  before.forEach((slide, i) => {
    if (matchedA.has(i)) return;
    const j = freeB.get(slide.hash)?.shift();
    if (j === undefined) return;
    moved.push({ a: i + 1, b: j + 1 });
    matchedA.add(i);
    matchedB.add(j);
  });
  const changed = [];
  const added = [];
  const removed = [];
  const bounds = [[-1, -1], ...pairs, [n, m]];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const gapA = [];
    const gapB = [];
    for (let i = bounds[k][0] + 1; i < bounds[k + 1][0]; i++) if (!matchedA.has(i)) gapA.push(i + 1);
    for (let j = bounds[k][1] + 1; j < bounds[k + 1][1]; j++) if (!matchedB.has(j)) gapB.push(j + 1);
    const paired = Math.min(gapA.length, gapB.length);
    for (let p = 0; p < paired; p++) changed.push({ a: gapA[p], b: gapB[p] });
    removed.push(...gapA.slice(paired));
    added.push(...gapB.slice(paired));
  }
  return { changed, added, removed, moved, unchanged: pairs.length };
}

/** The index form of a diff: slide numbers in the newer deck, removed ones in the older. */
function sinceFields(diff) {
  return {
    changed: diff.changed.map((entry) => entry.b),
    added: diff.added,
    removed: diff.removed,
    moved: diff.moved.map((entry) => entry.b),
  };
}

/** "3 slides changed, 1 added", for INDEX.md and listings. */
export function describeSince(since) {
  if (!since) return "First snapshot";
  const parts = [];
  const changed = since.changed?.length ?? 0;
  if (changed) parts.push(`${changed} ${changed === 1 ? "slide" : "slides"} changed`);
  if (since.added?.length) parts.push(`${since.added.length} added`);
  if (since.removed?.length) parts.push(`${since.removed.length} removed`);
  if (since.moved?.length) parts.push(`${since.moved.length} moved`);
  return parts.length ? parts.join(", ") : "No slide changes";
}

/** "slide 5", "slides 2-4, 9". */
export function slideRangeText(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const ranges = [];
  for (const n of sorted) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  const text =
    ranges.length > 6
      ? `${sorted[0]}-${sorted.at(-1)}`
      : ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ");
  return `${sorted.length === 1 ? "slide" : "slides"} ${text}`;
}

/**
 * Every index line, in the order written: snapshots in `entries`, notes in `notes`. A line that is
 * not JSON is skipped rather than failing the whole history, and counted in `unreadable`.
 * @param {string} deckDir
 */
export function readSnapshotIndex(deckDir) {
  const file = path.join(snapshotsDir(deckDir), INDEX_JSONL);
  if (!existsSync(file)) return { entries: [], notes: [], unreadable: 0 };
  const entries = [];
  const notes = [];
  let unreadable = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.id === "string") (entry.kind === "note" ? notes : entries).push(entry);
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  return { entries, notes, unreadable };
}

function byTime(entries) {
  return entries
    .map((entry, order) => ({ entry, order, at: Date.parse(entry.created_at) || 0 }))
    .sort((x, y) => x.at - y.at || x.order - y.order)
    .map(({ entry }) => entry);
}

/** Snapshots newest first, each with whether its folder is still on disk, and notes newest first. */
export function listSnapshots(deckDir) {
  const { entries, notes, unreadable } = readSnapshotIndex(deckDir);
  const snapshots = byTime(entries)
    .reverse()
    .map((entry) => ({ ...entry, exists: existsSync(path.join(snapshotsDir(deckDir), entry.id, DECK_HTML)) }));
  return { snapshots, notes: byTime(notes).reverse(), unreadable };
}

function markdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

/** Rebuild INDEX.md from index.jsonl, newest first. */
export function writeIndexMarkdown(deckDir) {
  const { snapshots, notes } = listSnapshots(deckDir);
  let title = path.basename(deckDir);
  try {
    title = readDeckConfig(deckDir).config.title || title;
  } catch {
    // An unreadable deck.json never blocks the history.
  }
  const rows = byTime([...snapshots, ...notes])
    .reverse()
    .map((entry) =>
      entry.kind === "note"
        ? `| ${displayTime(entry.created_at)} | ${markdownCell(noteLabel(entry))} | ${markdownCell(entry.summary)} | ${entry.slide_count ?? ""} | |`
        : `| ${displayTime(entry.created_at)} | \`${entry.id}\`${entry.exists ? "" : " (folder removed)"} | ${markdownCell(entry.summary)} | ${entry.slide_count ?? ""} | ${markdownCell(describeSince(entry.since_previous))} |`,
    );
  const text = `# Snapshots of ${markdownCell(title)}

Generated by ${APP_NAME} from \`index.jsonl\`, newest first. Each snapshot is a full copy of the deck folder: open \`<snapshot>/deck.html\` to see the deck as it was. Rows without a snapshot id are notes, such as an export, that took no snapshot. Restore one with \`${DECK_COMMAND} restore <deck> <snapshot>\`, which snapshots the current deck first, and compare with \`${DECK_COMMAND} diff <deck> <snapshot>\`. ${APP_NAME} never deletes a snapshot.

| When | Snapshot | Why | Slides | Since the previous snapshot |
| --- | --- | --- | --- | --- |
${rows.join("\n")}
`;
  const file = path.join(snapshotsDir(deckDir), INDEX_MD);
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, file);
  return file;
}

/** The Snapshot column of a note's INDEX.md row: "Export (no snapshot)". */
function noteLabel(entry) {
  const what = String(entry.trigger || "note");
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} (no snapshot)`;
}

export const NOTE_TRIGGERS = Object.freeze(["export", "import"]);

/**
 * Record a note in the history: an index line with no snapshot folder, for an event such as an
 * export that changed nothing in the deck. The id ends in `-note-<trigger>` and is never a
 * snapshot id, so it can never be restored or compared.
 * @param {string} deckDir
 * @param {{ trigger: string, summary: string, details?: Record<string, any>, slideCount?: number,
 *   now?: () => Date }} options
 */
export function recordNote(deckDir, { trigger, summary, details = {}, slideCount, now = () => new Date() }) {
  if (!NOTE_TRIGGERS.includes(trigger)) throw new AxiError(`Unknown note trigger ${trigger}`, "VALIDATION_ERROR");
  const created = now();
  mkdirSync(snapshotsDir(deckDir), { recursive: true });
  const entry = {
    id: `${snapshotStamp(created)}-note-${trigger}`,
    kind: "note",
    created_at: created.toISOString(),
    trigger,
    summary,
    ...(Number.isInteger(slideCount) ? { slide_count: slideCount } : {}),
    ...details,
  };
  appendEntry(deckDir, entry);
  writeIndexMarkdown(deckDir);
  return entry;
}

/** sha256 -> a snapshot file already holding those bytes, newest snapshot first. */
function linkCandidates(deckDir, entries) {
  const out = new Map();
  for (const entry of byTime(entries).reverse()) {
    for (const file of Array.isArray(entry.files) ? entry.files : []) {
      if (!file?.sha256 || out.has(file.sha256)) continue;
      out.set(file.sha256, { path: path.join(snapshotsDir(deckDir), entry.id, file.path), size: file.size });
    }
  }
  return out;
}

/** Link to an existing snapshot copy when it still holds exactly these bytes, else copy. */
function placeFile(source, target, sha, candidates) {
  const candidate = candidates.get(sha);
  if (candidate && existsSync(candidate.path)) {
    try {
      if (statSync(candidate.path).size === statSync(source).size && sha256File(candidate.path) === sha) {
        linkSync(candidate.path, target);
        return "linked";
      }
    } catch {
      // A filesystem without hard links falls back to a copy.
    }
  }
  copyFileSync(source, target);
  return "copied";
}

/** Move a finished temp folder to `<id>`, or `<id>-2`, `<id>-3`… when that id is taken. */
function claimSnapshotFolder(dir, temp, id) {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? id : `${id}-${n}`;
    const target = path.join(dir, candidate);
    if (existsSync(target)) continue;
    try {
      renameSync(temp, target);
      return candidate;
    } catch (error) {
      if (error?.code === "EEXIST" || error?.code === "ENOTEMPTY") continue;
      throw error;
    }
  }
}

function sameFiles(a, b) {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const known = new Map(a.map((file) => [file.path, file.sha256]));
  return b.every((file) => known.get(file.path) === file.sha256);
}

function appendEntry(deckDir, entry) {
  appendFileSync(path.join(snapshotsDir(deckDir), INDEX_JSONL), `${JSON.stringify(entry)}\n`);
}

/**
 * Snapshot the deck folder.
 * @param {string} deckDir
 * @param {{ trigger: string, round?: string | null, summary: string, label?: string,
 *   skipIfUnchanged?: boolean, now?: () => Date }} options
 */
export function takeSnapshot(
  deckDir,
  { trigger, round = null, summary, label, skipIfUnchanged = false, now = () => new Date() },
) {
  if (!SNAPSHOT_TRIGGERS.includes(trigger))
    throw new AxiError(`Unknown snapshot trigger ${trigger}`, "VALIDATION_ERROR");
  const deckHtml = path.join(deckDir, DECK_HTML);
  if (!existsSync(deckHtml)) {
    throw new AxiError(`No ${DECK_HTML} in ${deckDir}`, "NOT_FOUND", [
      `Create a deck with \`${DECK_COMMAND} new <dir>\``,
    ]);
  }
  const files = snapshotFileList(deckDir).map((rel) => {
    const abs = path.join(deckDir, rel);
    return { path: rel, sha256: sha256File(abs), size: statSync(abs).size };
  });
  const { entries } = readSnapshotIndex(deckDir);
  const previous = byTime(entries).at(-1) ?? null;
  if (skipIfUnchanged && previous && sameFiles(previous.files, files)) {
    return { skipped: true, unchanged_since: previous.id };
  }

  const created = now();
  const dir = snapshotsDir(deckDir);
  mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.tmp-${snapshotStamp(created)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(temp);
  const candidates = linkCandidates(deckDir, entries);
  let linked = 0;
  let copied = 0;
  try {
    for (const file of files) {
      const target = path.join(temp, file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      if (placeFile(path.join(deckDir, file.path), target, file.sha256, candidates) === "linked") linked++;
      else copied++;
    }
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  const slides = slideRecords(readFileSync(path.join(temp, DECK_HTML), "utf8"));
  const name = trigger === "round" && round ? `round-${round}` : trigger;
  const id = claimSnapshotFolder(dir, temp, `${snapshotStamp(created)}-${name}`);
  const entry = {
    id,
    created_at: created.toISOString(),
    trigger,
    round: round ?? null,
    summary,
    ...(label ? { label } : {}),
    slide_count: slides.length,
    since_previous: previous ? sinceFields(diffSlides(previous.slides ?? [], slides)) : null,
    files,
    slides,
  };
  appendEntry(deckDir, entry);
  writeIndexMarkdown(deckDir);
  return { skipped: false, id, path: path.join(dir, id), entry, linked, copied };
}

/**
 * Which version of the deck this is, for a derived copy such as a Google Slides export: the
 * newest snapshot and whether the deck still matches it file for file (the files a snapshot would
 * hold), plus a short hash of those files, so a copy made between snapshots is still traceable.
 * Reads only; it never takes a snapshot.
 * @param {string} deckDir
 * @returns {{ snapshot: string | null, matches_snapshot: boolean, content_hash: string, label: string }}
 */
export function deckSource(deckDir) {
  const files = snapshotFileList(deckDir).map((rel) => {
    const abs = path.join(deckDir, rel);
    return { path: rel, sha256: sha256File(abs), size: statSync(abs).size };
  });
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.sha256}\n`);
  }
  const contentHash = hash.digest("hex").slice(0, 12);
  const latest = byTime(readSnapshotIndex(deckDir).entries).at(-1) ?? null;
  const matches = Boolean(latest && sameFiles(latest.files, files));
  const label = matches
    ? `snapshot ${latest?.id}`
    : latest
      ? `deck ${contentHash}, changed since snapshot ${latest.id}`
      : `deck ${contentHash}, no snapshot yet`;
  return { snapshot: latest?.id ?? null, matches_snapshot: matches, content_hash: contentHash, label };
}

/**
 * The index entry for a snapshot reference: an exact id, a unique id prefix, or `latest`.
 * @param {string} deckDir
 * @param {string} ref
 */
export function resolveSnapshot(deckDir, ref) {
  const { snapshots } = listSnapshots(deckDir);
  const wanted = String(ref ?? "").trim();
  const hint = [`List them with \`${DECK_COMMAND} snapshots ${deckDir}\``];
  if (!wanted) throw new AxiError("Name a snapshot", "VALIDATION_ERROR", hint);
  if (snapshots.length === 0) throw new AxiError(`${deckDir} has no snapshots yet`, "NOT_FOUND", hint);
  const found =
    wanted === "latest"
      ? [snapshots[0]]
      : (() => {
          const exact = snapshots.filter((entry) => entry.id === wanted);
          return exact.length ? exact : snapshots.filter((entry) => entry.id.startsWith(wanted));
        })();
  if (found.length === 0) throw new AxiError(`No snapshot matches "${wanted}"`, "NOT_FOUND", hint);
  if (found.length > 1) {
    throw new AxiError(`"${wanted}" matches ${found.length} snapshots`, "VALIDATION_ERROR", [
      `Use more of the id: ${found
        .slice(0, 4)
        .map((entry) => entry.id)
        .join(", ")}`,
    ]);
  }
  return found[0];
}

/** Folder a snapshot's deck.html lives in; an imported one resolves its assets against the deck. */
export function snapshotFolder(deckDir, entry) {
  return path.join(snapshotsDir(deckDir), entry.id);
}

function walkFiles(root) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk("");
  return out;
}

/** Replace a live file by writing a temp copy and renaming it, so no other link to it changes. */
function replaceFile(source, target) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-restore-${process.pid}`;
  copyFileSync(source, temp);
  renameSync(temp, target);
}

/**
 * Restore a snapshot: snapshot the current deck first (`before-restore`), copy the snapshot's
 * files back (theme/ as a whole), rebuild the review file, and leave snapshots/ and .rounds/ alone.
 * Files the snapshot does not hold are kept.
 * @param {string} deckDir
 * @param {string} ref
 * @param {{ now?: () => Date }} [options]
 */
export function restoreSnapshot(deckDir, ref, { now = () => new Date() } = {}) {
  const entry = resolveSnapshot(deckDir, ref);
  const from = snapshotFolder(deckDir, entry);
  if (!existsSync(path.join(from, DECK_HTML))) {
    throw new AxiError(`The folder for snapshot ${entry.id} is missing`, "NOT_FOUND", [
      `Its row stays in ${path.join(snapshotsDir(deckDir), INDEX_MD)}; pick another snapshot`,
    ]);
  }
  const before = takeSnapshot(deckDir, {
    trigger: "before-restore",
    summary: `Before restoring ${displayTime(entry.created_at)} (${entry.id})`,
    now,
  });
  const files = walkFiles(from);
  // theme/ and a split deck's slides/ are restored as a whole, so no file from another state of
  // the deck is left among them.
  const wholeDirs = [THEME_DIR, SLIDES_DIR];
  let restored = 0;
  for (const rel of files) {
    if (wholeDirs.includes(rel.split("/")[0])) continue;
    replaceFile(path.join(from, rel), path.join(deckDir, rel));
    restored++;
  }
  const themeRestored = existsSync(path.join(from, THEME_DIR));
  for (const dir of wholeDirs) {
    if (!existsSync(path.join(from, dir))) continue;
    rmSync(path.join(deckDir, dir), { recursive: true, force: true });
    cpSync(path.join(from, dir), path.join(deckDir, dir), { recursive: true });
    restored += files.filter((rel) => rel.split("/")[0] === dir).length;
  }
  // A snapshot from before the deck was split restores one deck.html: the deck stops being split.
  if (!existsSync(path.join(from, SLIDES_DIR)) && isSplitDeck(deckDir)) unsplitDeck(deckDir);
  const deckPath = path.join(deckDir, DECK_HTML);
  const reviewPath = reviewPathFor(deckPath);
  const reviewRebuilt = existsSync(reviewPath);
  const html = readFileSync(deckPath, "utf8");
  if (reviewRebuilt) writeFileSync(reviewPath, buildReviewHtml(html, { deckDir }));
  return {
    restored: entry.id,
    before_restore: before.id,
    files_restored: restored,
    theme_restored: themeRestored,
    slides: slideRecords(html).length,
    review_rebuilt: reviewRebuilt,
  };
}

/** Slides of a snapshot (from its index row) or of the current deck (`current`). */
export function slidesFor(deckDir, ref) {
  if (ref === "current") {
    return { id: "current", slides: slideRecords(readDeckSource(deckDir)) };
  }
  const entry = resolveSnapshot(deckDir, ref);
  const file = path.join(snapshotFolder(deckDir, entry), DECK_HTML);
  const slides = Array.isArray(entry.slides)
    ? entry.slides
    : existsSync(file)
      ? slideRecords(readFileSync(file, "utf8"))
      : [];
  return { id: entry.id, entry, slides };
}

/**
 * Which slides differ between two snapshots, or a snapshot and the current deck.
 * @param {string} deckDir
 * @param {string} a
 * @param {string} [b]
 */
export function compareSnapshots(deckDir, a, b = "current") {
  const left = slidesFor(deckDir, a);
  const right = slidesFor(deckDir, b);
  const diff = diffSlides(left.slides, right.slides);
  const titleA = (n) => left.slides[n - 1]?.title ?? "";
  const titleB = (n) => right.slides[n - 1]?.title ?? "";
  return {
    a: left.id,
    b: right.id,
    slides_a: left.slides.length,
    slides_b: right.slides.length,
    summary: describeSince(sinceFields(diff)),
    unchanged: diff.unchanged,
    changed: diff.changed.map((entry) => ({ a: entry.a, b: entry.b, title: titleB(entry.b) || titleA(entry.a) })),
    added: diff.added.map((n) => ({ b: n, title: titleB(n) })),
    removed: diff.removed.map((n) => ({ a: n, title: titleA(n) })),
    moved: diff.moved.map((entry) => ({ a: entry.a, b: entry.b, title: titleB(entry.b) })),
  };
}

/** "Before round 7: 33 comments on slides 2-41" for a saved `.rounds/NNNN.json` record. */
export function summarizeRound(record) {
  const prompts = Array.isArray(record?.prompts) ? record.prompts : [];
  const count = prompts.length || Number(record?.declared) || 0;
  const slides = prompts.map((prompt) => prompt?.slide?.index).filter((n) => Number.isInteger(n));
  const where = slides.length ? ` on ${slideRangeText(slides)}` : "";
  return `Before round ${Number(record?.round) || record?.round}: ${count} ${count === 1 ? "comment" : "comments"}${where}`;
}

/** Summaries by file name from a hand-kept BACKUPS.md: a table row or any line naming the file. */
export function parseBackupsLog(text) {
  const out = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const names = [...line.matchAll(/deck\.[\w.-]*backup[\w.-]*\.html/gi)].map((match) => match[0]);
    if (names.length !== 1) continue;
    const [name] = names;
    let summary;
    if (line.trim().startsWith("|")) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.replace(/`/g, "").trim());
      const at = cells.findIndex((cell) => cell.includes(name));
      let rest = cells.slice(at + 1).filter(Boolean);
      // The column after the file name is usually when it was taken, which the id already says.
      if (rest.length > 1 && /\b(?:\d{1,2}:\d{2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(rest[0])) {
        rest = rest.slice(1);
      }
      summary = rest.join(": ");
    } else {
      summary = line
        .replace(/`/g, "")
        .replace(name, "")
        .replace(/^[\s>*+-]+/, "")
        .replace(/^[\s:–—-]+/, "")
        .trim();
    }
    if (summary) out.set(name, summary.replace(/\s+/g, " "));
  }
  return out;
}

/** When a hand-made backup was taken: the stamp in its name (local time), else its mtime. */
export function backupTime(name, mtime) {
  const match = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})?(?!\d)/.exec(name);
  if (match) {
    const [, y, mo, d, h, mi, s] = match;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
    if (!Number.isNaN(date.getTime())) return { date, from: "name" };
  }
  return { date: mtime, from: "mtime" };
}

/** `pre-live-edit` from `deck.pre-live-edit-backup-20260925-1517.html`. */
function backupLabel(name) {
  const inner = HAND_BACKUP_FILE.exec(name)?.[1] ?? name;
  return inner.replace(/-?\d{8}-\d{4,6}$/, "").replace(/-?backup$/i, "") || "backup";
}

/**
 * Adopt the hand-made `deck.*backup*.html` files beside a deck as `imported` snapshots. The files
 * are never moved or changed: each is linked (or copied) into its own snapshot folder. A file
 * already imported is skipped, so this is safe to run again.
 * @param {string} deckDir
 * @param {{ now?: () => Date }} [options]
 */
export function importBackups(deckDir, { now = () => new Date() } = {}) {
  const { entries } = readSnapshotIndex(deckDir);
  const already = new Set(entries.map((entry) => entry.source).filter(Boolean));
  const logFile = path.join(deckDir, "BACKUPS.md");
  const log = existsSync(logFile) ? parseBackupsLog(readFileSync(logFile, "utf8")) : new Map();
  const found = readdirSync(deckDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && HAND_BACKUP_FILE.test(entry.name))
    .map((entry) => entry.name);
  const skipped = found.filter((name) => already.has(name));
  const fresh = found
    .filter((name) => !already.has(name))
    .map((name) => {
      const abs = path.join(deckDir, name);
      return { name, abs, ...backupTime(name, statSync(abs).mtime) };
    })
    .sort((x, y) => x.date.getTime() - y.date.getTime());
  if (fresh.length === 0) return { imported: [], skipped, log: existsSync(logFile) ? logFile : null };

  const dir = snapshotsDir(deckDir);
  mkdirSync(dir, { recursive: true });
  const candidates = linkCandidates(deckDir, entries);
  const timeline = byTime(entries);
  const imported = [];
  for (const backup of fresh) {
    const sha = sha256File(backup.abs);
    const temp = path.join(dir, `.tmp-import-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(temp);
    const target = path.join(temp, DECK_HTML);
    try {
      linkSync(backup.abs, target);
    } catch {
      placeFile(backup.abs, target, sha, candidates);
    }
    const slides = slideRecords(readFileSync(target, "utf8"));
    const size = statSync(target).size;
    const id = claimSnapshotFolder(dir, temp, `${snapshotStamp(backup.date)}-imported`);
    const previous = timeline.filter((entry) => (Date.parse(entry.created_at) || 0) <= backup.date.getTime()).at(-1);
    const label = backupLabel(backup.name);
    const entry = {
      id,
      created_at: backup.date.toISOString(),
      trigger: "imported",
      round: null,
      summary: log.get(backup.name) || `Hand-made backup (${label})`,
      label,
      source: backup.name,
      time_from: backup.from,
      // Only deck.html was backed up; its images and fonts resolve against the deck folder.
      assets: "deck",
      slide_count: slides.length,
      since_previous: previous ? sinceFields(diffSlides(previous.slides ?? [], slides)) : null,
      files: [{ path: DECK_HTML, sha256: sha, size }],
      slides,
      imported_at: now().toISOString(),
    };
    appendEntry(deckDir, entry);
    timeline.push(entry);
    timeline.sort((x, y) => (Date.parse(x.created_at) || 0) - (Date.parse(y.created_at) || 0));
    imported.push(entry);
  }
  writeIndexMarkdown(deckDir);
  return { imported, skipped, log: existsSync(logFile) ? logFile : null };
}
