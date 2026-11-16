// Where each slide's claims come from. Sources never go on the slide; they live beside the deck in
// <deck>/references.json, keyed by the slide's stable data-slide-id, so they follow the slide when
// it moves and are snapshotted with the deck:
//
//   { "version": 1,
//     "slides": {
//       "3f9a1c07": [
//         { "source": "https://docs.example.com/feature", "kind": "external",
//           "claim": "Feature X is in Beta", "checked": "2026-10-06" }
//       ] } }
//
// `kind` is external (public docs, papers) or internal (wikis, tickets, test runs); `checked` is
// the day someone last confirmed the source still says it. `deck refs` lists them and names the
// sources not checked recently.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { parseArgs } from "./args.js";
import { deckDirFor } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { acquireLock, readDeckSource, writeFileAtomic } from "./slide-files.js";
import { SLIDE_ID_ATTR, SLIDE_ID_RE } from "./slide-ids.js";

export const REFERENCES_FILE = "references.json";
export const REFERENCE_KINDS = Object.freeze(["external", "internal"]);
// A source not confirmed for this long is listed as due for a recheck.
export const STALE_AFTER_DAYS = 180;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A YYYY-MM-DD string that names a real day (2026-02-30 does not). */
export function isCalendarDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function invalid(message, file) {
  return new AxiError(`${file}: ${message}`, "VALIDATION_ERROR", [
    `Change references with \`${DECK_COMMAND} refs add|remove <deck>\``,
  ]);
}

/**
 * Validate a parsed references.json.
 * @param {any} raw
 * @param {string} file
 */
export function normalizeReferences(raw, file) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("must be a JSON object", file);
  if (raw.version !== 1) throw invalid("version must be 1", file);
  const slides = raw.slides ?? {};
  if (typeof slides !== "object" || Array.isArray(slides)) throw invalid("slides must be an object", file);
  /** @type {Record<string, Array<{ source: string, kind: string, claim?: string, checked?: string }>>} */
  const out = {};
  for (const [id, list] of Object.entries(slides)) {
    if (!SLIDE_ID_RE.test(id)) throw invalid(`slides key ${id} is not an 8-hex slide id`, file);
    if (!Array.isArray(list)) throw invalid(`slides.${id} must be a list`, file);
    out[id] = list.map((entry, index) => {
      const at = `slides.${id}[${index}]`;
      if (!entry || typeof entry !== "object") throw invalid(`${at} must be an object`, file);
      if (typeof entry.source !== "string" || !entry.source.trim()) throw invalid(`${at}.source must be text`, file);
      const kind = entry.kind ?? "external";
      if (!REFERENCE_KINDS.includes(kind)) throw invalid(`${at}.kind must be external or internal`, file);
      if (entry.claim !== undefined && typeof entry.claim !== "string") throw invalid(`${at}.claim must be text`, file);
      if (entry.checked !== undefined && !isCalendarDate(entry.checked)) {
        throw invalid(`${at}.checked must be a real YYYY-MM-DD date`, file);
      }
      return {
        source: entry.source.trim(),
        kind,
        ...(entry.claim?.trim() ? { claim: entry.claim.trim() } : {}),
        ...(entry.checked ? { checked: entry.checked } : {}),
      };
    });
  }
  return { version: 1, slides: out };
}

/** The deck's references; a deck without the file has none. */
export function readReferences(deckDir) {
  const file = path.join(deckDir, REFERENCES_FILE);
  if (!existsSync(file)) return { file, exists: false, references: { version: 1, slides: {} } };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid(`is not valid JSON (${/** @type {Error} */ (error).message})`, file);
  }
  return { file, exists: true, references: normalizeReferences(raw, file) };
}

/** The deck's slides in order: number, id and title. */
function deckSlides(deckDir) {
  const $ = cheerio.load(readDeckSource(deckDir));
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element, i) => ({
      n: i + 1,
      id: String($(element).attr(SLIDE_ID_ATTR) ?? ""),
      title: $(element).find("h1, h2").first().text().replace(/\s+/g, " ").trim() || "(untitled)",
    }));
}

function resolveSlide(slides, value) {
  const wanted = String(value ?? "");
  const slide = /^\d+$/.test(wanted) ? slides[Number(wanted) - 1] : slides.find((entry) => entry.id === wanted);
  if (!slide) {
    throw new AxiError(`No slide ${wanted} in the deck`, "VALIDATION_ERROR", [
      "Name the slide by its number or its data-slide-id",
    ]);
  }
  if (!SLIDE_ID_RE.test(slide.id)) {
    throw new AxiError(`Slide ${slide.n} has no data-slide-id yet`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} review <deck>\` or \`${DECK_COMMAND} stamp-ids <deck>\` first`,
    ]);
  }
  return slide;
}

function daysSince(date, now) {
  return Math.floor((now.getTime() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
}

/** The references of some slides, as prompt lines (for an edit context). */
export function describeReferences(deckDir, ids) {
  const { references } = readReferences(deckDir);
  const lines = [];
  for (const id of ids) {
    for (const entry of references.slides[id] ?? []) {
      lines.push(
        `- ${id}: ${entry.claim ? `${entry.claim} ` : ""}(${entry.kind}: ${entry.source}${entry.checked ? `, checked ${entry.checked}` : ", not checked"})`,
      );
    }
  }
  return lines;
}

/**
 * `deck refs <deck>`, `deck refs add <deck> --slide <n|id> --source <link> [--claim "…"]
 * [--internal] [--checked YYYY-MM-DD]` and `deck refs remove <deck> --slide <n|id> --source <link>`.
 * @param {string[]} args
 * @param {{ now?: Date }} [options]
 */
export function runRefs(args, { now = new Date() } = {}) {
  const action = ["add", "remove"].includes(args[0]) ? args[0] : "list";
  const { positional, flags, switches } = parseArgs(action === "list" ? args : args.slice(1), {
    values: ["slide", "source", "claim", "checked"],
    booleans: ["internal"],
  });
  const deckDir = deckDirFor(positional[0]);
  const slides = deckSlides(deckDir);
  if (action === "list") {
    const { file, references } = readReferences(deckDir);
    const byId = new Map(slides.map((slide) => [slide.id, slide]));
    const rows = [];
    const due = [];
    for (const [id, list] of Object.entries(references.slides)) {
      const slide = byId.get(id);
      for (const entry of list) {
        const row = { slide: slide?.n ?? null, slide_id: id, ...entry };
        rows.push(row);
        if (!entry.checked || daysSince(entry.checked, now) > STALE_AFTER_DAYS) due.push(row);
      }
    }
    rows.sort((a, b) => (a.slide ?? Infinity) - (b.slide ?? Infinity));
    const orphans = Object.keys(references.slides).filter((id) => !byId.has(id));
    return {
      file,
      references: rows,
      slides_with_references: new Set(rows.map((row) => row.slide_id)).size,
      slides: slides.length,
      ...(due.length
        ? { recheck: due.map((row) => ({ slide: row.slide, source: row.source, checked: row.checked ?? "never" })) }
        : {}),
      ...(orphans.length ? { orphaned: orphans } : {}),
      help: [
        `Add one with \`${DECK_COMMAND} refs add <deck> --slide <n|id> --source <link> --claim "…" --checked <date>\``,
      ],
    };
  }
  const source = flags.source?.trim();
  if (!flags.slide || !source) {
    throw new AxiError(`refs ${action} needs --slide and --source`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} refs ${action} <deck> --slide <n|id> --source <link>\``,
    ]);
  }
  if (flags.checked !== undefined && !isCalendarDate(flags.checked)) {
    throw new AxiError("--checked must be a real YYYY-MM-DD date", "VALIDATION_ERROR");
  }
  const slide = resolveSlide(slides, flags.slide);
  const release = acquireLock(deckDir, "references");
  try {
    const { file, references } = readReferences(deckDir);
    const list = references.slides[slide.id] ?? [];
    let changed;
    if (action === "add") {
      const entry = {
        source,
        kind: switches.internal ? "internal" : "external",
        ...(flags.claim?.trim() ? { claim: flags.claim.trim() } : {}),
        ...(flags.checked ? { checked: flags.checked } : {}),
      };
      const same = list.findIndex((item) => item.source === source && (item.claim ?? "") === (entry.claim ?? ""));
      if (same === -1) list.push(entry);
      else list[same] = entry;
      references.slides[slide.id] = list;
      changed = same === -1 ? "added" : "updated";
    } else {
      const kept = list.filter((item) => item.source !== source);
      changed = kept.length === list.length ? "nothing to remove" : "removed";
      if (kept.length) references.slides[slide.id] = kept;
      else delete references.slides[slide.id];
    }
    if (changed !== "nothing to remove") {
      writeFileAtomic(deckDir, file, `${JSON.stringify(normalizeReferences(references, file), null, 2)}\n`);
    }
    return {
      file,
      slide: slide.n,
      slide_id: slide.id,
      [action === "add" ? "reference" : "source"]: source,
      result: changed,
    };
  } finally {
    release();
  }
}

/**
 * Move references from old slide ids to new ones (a kept version replacing the original),
 * merging with what the new slide already has. Returns how many entries moved.
 * @param {string} deckDir
 * @param {Map<string, string>} map  old slide id -> new slide id
 */
export function remapReferences(deckDir, map) {
  const release = acquireLock(deckDir, "references");
  try {
    const { file, exists, references } = readReferences(deckDir);
    if (!exists) return 0;
    let moved = 0;
    for (const [from, to] of map) {
      const list = references.slides[from];
      if (!list || from === to) continue;
      const target = references.slides[to] ?? [];
      for (const entry of list) {
        const same = target.some((item) => item.source === entry.source && (item.claim ?? "") === (entry.claim ?? ""));
        if (!same) target.push(entry);
        moved++;
      }
      references.slides[to] = target;
      delete references.slides[from];
    }
    if (moved) writeFileAtomic(deckDir, file, `${JSON.stringify(normalizeReferences(references, file), null, 2)}\n`);
    return moved;
  } finally {
    release();
  }
}
