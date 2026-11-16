// Applies a generated fragment to deck.html under the edit contract (re-implemented from tellr's
// EDIT / ADD / EXPAND operations, plus DRAFT for a first draft):
//
//   DRAFT   the fragment is the whole deck; it replaces every slide
//   EDIT    one revised slide per targeted slide, same count, same order
//   ADD     only new slides, inserted after slide N (0 inserts at the start)
//   EXPAND  a contiguous run of slides becomes at least as many slides
//
// Delete, reorder and duplicate are not generation operations; they are structural edits.
// Every slide the operation does not target is proven unchanged by content hash before anything
// is written.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { parseArgs } from "./args.js";
import { DECK_HTML, deckHtmlFor, themeTopUpFields, topUpTheme } from "./deck-config.js";
import { syncChartScript } from "./charts.js";
import { DECK_COMMAND } from "./identity.js";
import { clearFirstDraft } from "./new-deck.js";
import { renumberDeck } from "./renumber.js";
import { buildReviewHtml, reviewPathFor } from "./review.js";
import { slideContentHash } from "./slide-hash.js";
import {
  assembleSplitDeck,
  buildSplitDeck,
  checkBases,
  commitSplitDeck,
  isRetryableConflict,
  isSplitDeck,
  readSplitSource,
  scriptCanvasIds,
} from "./slide-files.js";
import { SLIDE_ID_ATTR, SLIDE_ID_RE, stampSlideIds } from "./slide-ids.js";
import { slideRangeText, takeSnapshot } from "./snapshots.js";

export const APPLY_OPERATIONS = Object.freeze(["DRAFT", "EDIT", "ADD", "EXPAND"]);

function invalid(message, suggestions = []) {
  return new AxiError(message, "VALIDATION_ERROR", suggestions);
}

/**
 * `--slides` naming slides by number ("3", "2-4") or by data-slide-id ("3f9a1c07,5b2e9d10"), as
 * sorted slide numbers in `ids` (the deck's data-slide-ids in order). Ids survive other agents'
 * inserts and moves; numbers do not.
 * @param {string} value
 * @param {Array<string | null>} ids
 */
export function resolveSlideRefs(value, ids) {
  const parts = String(value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const numbers = new Set();
  const plain = [];
  for (const part of parts) {
    if (!SLIDE_ID_RE.test(part)) {
      plain.push(part);
      continue;
    }
    const at = ids.indexOf(part);
    if (at === -1) throw invalid(`No slide has the id ${part}`, [`List them with \`${DECK_COMMAND} hash <deck>\``]);
    numbers.add(at + 1);
  }
  if (plain.length) for (const n of parseSlideList(plain.join(","))) numbers.add(n);
  if (numbers.size === 0) throw invalid(`"${value}" is not a slide list; use 3, 2,4, 2-5 or slide ids`);
  return [...numbers].sort((a, b) => a - b);
}

/** Whether a `--slides` or `--after` value names slides only by id (or is absent). */
export function namesSlidesById(value) {
  if (value === undefined) return true;
  return String(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => SLIDE_ID_RE.test(part));
}

/** `--after N` or `--after <slide id>` as a slide number (0 inserts at the start). */
export function resolveAfter(value, ids) {
  if (value === undefined) return undefined;
  if (SLIDE_ID_RE.test(String(value))) return resolveSlideRefs(String(value), ids)[0];
  return Number(value);
}

/** "3", "2,4" and "2-4,6" become sorted, de-duplicated slide numbers. */
export function parseSlideList(value) {
  const out = new Set();
  for (const part of String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw invalid(`"${value}" is not a slide list; use 3, 2,4 or 2-5`);
    const from = Number(match[1]);
    const to = match[2] ? Number(match[2]) : from;
    if (from < 1 || to < 1) throw invalid("slide numbers start at 1");
    if (to < from) throw invalid(`"${part}" is a backwards range`);
    for (let n = from; n <= to; n++) out.add(n);
  }
  if (out.size === 0) throw invalid(`"${value}" is not a slide list; use 3, 2,4 or 2-5`);
  return [...out].sort((a, b) => a - b);
}

/**
 * Split generated output into slide units (each slide with the `<style>` blocks just before it)
 * and chart scripts. A surrounding code fence is tolerated; anything else is refused.
 * @param {string} text
 */
export function parseFragment(text) {
  let source = String(text ?? "").trim();
  const fence = /^```[\w-]*\s*\n([\s\S]*?)\n?```$/.exec(source);
  if (fence) source = fence[1].trim();
  if (!source) throw invalid("The fragment has no slides");
  if (/<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i.test(source)) {
    throw invalid("The fragment is a whole HTML document; return only slide divs");
  }
  const $ = cheerio.load(source, null, false);
  const slides = [];
  const scripts = [];
  let styles = [];
  for (const node of $.root().contents().toArray()) {
    if (node.type === "text") {
      if (node.data.trim()) throw invalid("The fragment may contain only slide divs; found loose text");
      continue;
    }
    if (node.type === "comment") continue;
    const name = "name" in node ? node.name : "";
    if (name === "style") styles.push($.html(node));
    else if (name === "script" && $(node).is("[data-slide-scripts]")) scripts.push($.html(node));
    else if (name === "div" && $(node).hasClass("slide")) {
      slides.push({ styles, slide: $.html(node) });
      styles = [];
    } else {
      throw invalid(
        `The fragment may contain only slide divs, per-slide <style> blocks and <script data-slide-scripts> blocks; found <${name}>`,
      );
    }
  }
  if (styles.length) throw invalid("A <style> block at the end of the fragment belongs to no slide");
  if (slides.length === 0) throw invalid("The fragment has no slides");
  return { slides, scripts };
}

function canvasIds(html) {
  const $ = cheerio.load(html, null, false);
  return $("canvas[id]")
    .map((_, el) => $(el).attr("id"))
    .get();
}

export function isBlank(node) {
  return node.type === "text" && !node.data.trim();
}

/** The `<style>` siblings directly before a slide, which scope its bespoke CSS. */
export function precedingStyles(element) {
  const out = [];
  for (let prev = element.prev; prev; prev = prev.prev) {
    if (isBlank(prev)) continue;
    if ("name" in prev && prev.name === "style") out.unshift(prev);
    else break;
  }
  return out;
}

/** The deck's chart scripts that initialise a canvas inside this slide. */
export function ownScripts($, element) {
  const ids = new Set(
    $(element)
      .find("canvas[id]")
      .map((_, el) => $(el).attr("id"))
      .get(),
  );
  if (ids.size === 0) return [];
  return $("script[data-slide-scripts]")
    .toArray()
    .filter((script) => [...scriptCanvasIds($(script).html() || "")].some((id) => ids.has(id)));
}

/** A returned slide's markup with its data-slide-id set to `id`, or removed when there is none. */
function withSlideId(slideHtml, id) {
  const $ = cheerio.load(slideHtml, null, false);
  const root = $.root().children().first();
  if (id) root.attr(SLIDE_ID_ATTR, id);
  else root.removeAttr(SLIDE_ID_ATTR);
  return $.html();
}

function unitHtml(units, scripts) {
  const placed = new Set();
  const blocks = units.map((unit) => {
    const own = canvasIds(unit.slide);
    const mine = scripts.filter((script) => {
      if (placed.has(script)) return false;
      const hit = [...scriptCanvasIds(script)].some((id) => own.includes(id));
      if (hit) placed.add(script);
      return hit;
    });
    return [...unit.styles, unit.slide, ...mine].join("\n");
  });
  const leftovers = scripts.filter((script) => !placed.has(script));
  if (leftovers.length) blocks[blocks.length - 1] += `\n${leftovers.join("\n")}`;
  return blocks;
}

/**
 * @param {string} deckHtml
 * @param {{ op: string, slides?: number[], after?: number, fragment: string }} request
 */
export function applyOperation(deckHtml, { op, slides = [], after, fragment }) {
  const operation = String(op || "").toUpperCase();
  if (!APPLY_OPERATIONS.includes(operation)) {
    throw invalid(`Unknown operation ${op}; use one of ${APPLY_OPERATIONS.join(", ")}`, [
      "Delete, reorder and duplicate are structural: edit deck.html directly, then run renumber",
    ]);
  }
  const parsed = parseFragment(fragment);
  const $ = cheerio.load(deckHtml);
  const existing = $(".slide").toArray();
  const count = existing.length;
  const before = existing.map((element) => slideContentHash($.html(element)));
  const targets = [...new Set(slides)].sort((a, b) => a - b);

  if (operation === "EDIT" || operation === "EXPAND") {
    if (targets.length === 0) throw invalid(`${operation} needs --slides`);
    const outOfRange = targets.find((n) => n > count);
    if (outOfRange) throw invalid(`The deck has ${count} slides; there is no slide ${outOfRange}`);
  }
  if (operation === "EDIT" && parsed.slides.length !== targets.length) {
    throw invalid(
      `EDIT returns one slide per slide it was given: expected ${targets.length}, got ${parsed.slides.length}`,
      ["Use EXPAND to split slides into more, or ADD for new slides"],
    );
  }
  if (operation === "EXPAND") {
    if (targets.some((n, i) => n !== targets[0] + i)) throw invalid("EXPAND needs a contiguous run of slides");
    if (parsed.slides.length < targets.length) {
      throw invalid(`EXPAND returns at least ${targets.length} slides; got ${parsed.slides.length}`);
    }
  }
  let position = count;
  if (operation === "ADD") {
    position = after === undefined ? count : after;
    if (!Number.isInteger(position) || position < 0 || position > count) {
      throw invalid(`--after must be between 0 and ${count}`);
    }
  }

  // Identity: an edited slide keeps its data-slide-id, and so does each slide of an expanded run
  // in order; every other returned slide gets a fresh one, so a copied id never takes over an
  // existing slide's identity. DRAFT replaces the whole deck and keeps the ids it was given.
  if (operation !== "DRAFT") {
    parsed.slides.forEach((unit, i) => {
      const keep = operation === "ADD" ? undefined : $(existing[targets[i] - 1] ?? []).attr(SLIDE_ID_ATTR);
      unit.slide = withSlideId(unit.slide, keep);
    });
  }
  const blocks = unitHtml(parsed.slides, parsed.scripts);
  // Work out what each existing slide owns before inserting anything, so a new chart script that
  // reuses a canvas id is never mistaken for the old one.
  const owned = existing.map((element) => [...precedingStyles(element), ...ownScripts($, element), element]);
  const anchors = existing.map((element) => precedingStyles(element)[0] ?? element);
  const oldScripts = $("script[data-slide-scripts]").toArray();
  const removeSlide = (n) => owned[n - 1].forEach((node) => $(node).remove());
  const block = blocks.join("\n");
  /** Final layout: `old:<index>` for kept slides, `new` for inserted ones. */
  let layout;

  if (operation === "DRAFT") {
    if (count > 0) $(anchors[0]).before(`${block}\n`);
    else $("body").append(`\n${block}\n`);
    existing.forEach((_, i) => removeSlide(i + 1));
    oldScripts.forEach((script) => $(script).remove());
    layout = blocks.map(() => "new");
  } else if (operation === "EDIT") {
    targets.forEach((n, i) => $(anchors[n - 1]).before(`${blocks[i]}\n`));
    targets.forEach((n) => removeSlide(n));
    layout = existing.map((_, i) => (targets.includes(i + 1) ? "new" : `old:${i}`));
  } else if (operation === "EXPAND") {
    $(anchors[targets[0] - 1]).before(`${block}\n`);
    targets.forEach((n) => removeSlide(n));
    layout = [];
    existing.forEach((_, i) => {
      if (i + 1 === targets[0]) layout.push(...blocks.map(() => "new"));
      if (!targets.includes(i + 1)) layout.push(`old:${i}`);
    });
  } else {
    if (count === 0) $("body").append(`\n${block}\n`);
    else if (position === 0) $(anchors[0]).before(`${block}\n`);
    else {
      /** @type {any} */
      let last = existing[position - 1];
      for (let next = last.next; next; next = next.next) {
        if (isBlank(next)) continue;
        if ("name" in next && next.name === "script" && $(next).is("[data-slide-scripts]")) last = next;
        else break;
      }
      $(last).after(`\n${block}`);
    }
    layout = existing.map((_, i) => `old:${i}`);
    layout.splice(position, 0, ...blocks.map(() => "new"));
  }

  const { html } = stampSlideIds(renumberDeck($.html()).html);
  const $after = cheerio.load(html);
  const afterHashes = $after(".slide")
    .toArray()
    .map((element) => slideContentHash($after.html(element)));
  if (afterHashes.length !== layout.length) {
    throw new AxiError(
      "Applying the fragment produced an unexpected slide count; deck.html was not written",
      "SERVER_ERROR",
    );
  }
  let unchanged = 0;
  layout.forEach((entry, i) => {
    if (!entry.startsWith("old:")) return;
    const original = Number(entry.slice(4));
    if (afterHashes[i] !== before[original]) {
      throw new AxiError(
        `Applying the fragment would change slide ${original + 1}, which ${operation} did not target; deck.html was not written`,
        "SERVER_ERROR",
      );
    }
    unchanged++;
  });

  const scriptIds = new Set(parsed.scripts.flatMap((script) => [...scriptCanvasIds(script)]));
  const warnings = parsed.slides
    .flatMap((unit) => canvasIds(unit.slide))
    .filter((id) => !scriptIds.has(id))
    .map((id) => `canvas #${id} has no <script data-slide-scripts> that initialises it`);

  return {
    html,
    report: {
      op: operation,
      slides_before: count,
      slides_after: layout.length,
      changed: layout.map((entry, i) => (entry === "new" ? i + 1 : 0)).filter(Boolean),
      unchanged_verified: unchanged,
      warnings,
    },
  };
}

async function readFragmentSource(from) {
  if (from === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  return readFileSync(from, "utf8");
}

/** @returns {Promise<Record<string, any>>} */
export async function runApply(args) {
  const { positional, flags, switches } = parseArgs(args, {
    values: ["op", "slides", "after", "from", "base"],
    booleans: ["no-build", "no-snapshot"],
  });
  const usage = [
    `Run \`${DECK_COMMAND} apply <deck> --op DRAFT|EDIT|ADD|EXPAND [--slides 2-3|<ids>] [--after N|<id>] [--base <hash,…>] --from <file|->\``,
  ];
  if (!flags.op || !flags.from) throw invalid("apply needs --op and --from", usage);
  const deckPath = deckHtmlFor(positional[0]);
  const fragment = await readFragmentSource(flags.from);
  const options = { build: !switches["no-build"], snapshot: !switches["no-snapshot"] };
  if (path.basename(deckPath) === DECK_HTML && isSplitDeck(path.dirname(deckPath))) {
    return applyToSlideFiles(path.dirname(deckPath), { flags, fragment, ...options });
  }
  if (flags.base) {
    throw invalid("--base is for decks split into one file per slide", [`Run \`${DECK_COMMAND} split <deck>\` first`]);
  }
  const deckHtml = readFileSync(deckPath, "utf8");
  const ids = slideIdsOf(deckHtml);
  const request = {
    op: flags.op,
    slides: flags.slides ? resolveSlideRefs(flags.slides, ids) : [],
    after: resolveAfter(flags.after, ids),
    fragment,
  };
  const applied = applyOperation(deckHtml, request);
  const { report } = applied;
  // Chart.js loads only while a slide has a chart.
  const { html, change: chartJs } = syncChartScript(applied.html);
  // Snapshot before rewriting a deck folder's deck.html (docs/versioning.md), unless nothing changed
  // since the latest snapshot. A snapshot that cannot be taken stops the apply.
  let snapshot = null;
  if (options.snapshot && path.basename(deckPath) === DECK_HTML) {
    const taken = takeSnapshot(path.dirname(deckPath), {
      trigger: "apply",
      summary: applySummary(report.op, request),
      skipIfUnchanged: true,
    });
    snapshot = taken.skipped ? taken.unchanged_since : taken.id;
  }
  writeFileSync(deckPath, html);
  const theme = path.basename(deckPath) === DECK_HTML ? topUpTheme(path.dirname(deckPath), html) : null;
  const reviewPath = reviewPathFor(deckPath);
  const reviewRebuilt = options.build && existsSync(reviewPath);
  if (reviewRebuilt) writeFileSync(reviewPath, buildReviewHtml(html, { deckDir: path.dirname(deckPath) }));
  const firstDraft =
    report.op === "DRAFT" && path.basename(deckPath) === DECK_HTML && clearFirstDraft(path.dirname(deckPath));
  return {
    deck: deckPath,
    ...report,
    review_rebuilt: reviewRebuilt,
    snapshot,
    ...(firstDraft ? { first_draft: "done" } : {}),
    ...(chartJs ? { chart_js: chartJs } : {}),
    ...(theme ? themeTopUpFields(theme) : {}),
  };
}

function slideIdsOf(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .map((element) => $(element).attr(SLIDE_ID_ATTR) ?? null);
}

const MAX_ATTEMPTS = 5;

/**
 * `deck apply` on a split deck: the same edit contract and content-hash proof, written back only
 * to the slide files that changed (commitSplitDeck). With `--base`, a targeted slide someone else
 * changed since the agent read it is refused. When only the order moved underneath (another
 * agent's insert or move) and every slide is named by id, the edit is re-run from a fresh read.
 */
function applyToSlideFiles(deckDir, { flags, fragment, build, snapshot }) {
  const byId = namesSlidesById(flags.slides) && namesSlidesById(flags.after);
  let snapshotId = null;
  for (let attempt = 1; ; attempt++) {
    const source = readSplitSource(deckDir);
    const request = {
      op: flags.op,
      slides: flags.slides ? resolveSlideRefs(flags.slides, source.order) : [],
      after: resolveAfter(flags.after, source.order),
      fragment,
    };
    const targets = request.slides.map((n) => source.order[n - 1]).filter(Boolean);
    const bases = new Map();
    if (flags.base) {
      const values = String(flags.base)
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      if (values.length !== targets.length) {
        throw invalid(
          `--base needs one hash per targeted slide: ${targets.length} slide(s), ${values.length} hash(es)`,
        );
      }
      targets.forEach((id, i) => bases.set(id, values[i]));
      checkBases(deckDir, bases);
    }
    const applied = applyOperation(assembleSplitDeck(source, { form: "edit" }), request);
    const { report } = applied;
    const { html, change: chartJs } = syncChartScript(applied.html);
    if (snapshot && attempt === 1) {
      const taken = takeSnapshot(deckDir, {
        trigger: "apply",
        summary: applySummary(report.op, request),
        skipIfUnchanged: true,
      });
      snapshotId = taken.skipped ? taken.unchanged_since : taken.id;
    }
    let files;
    try {
      files = commitSplitDeck(deckDir, source, html, { bases });
    } catch (error) {
      if (isRetryableConflict(error) && byId && attempt < MAX_ATTEMPTS) continue;
      if (isRetryableConflict(error) && !byId) {
        throw invalid(`${error instanceof Error ? error.message : String(error)}. Slide numbers may have shifted`, [
          "Name the slides by data-slide-id in --slides and --after, then run it again",
        ]);
      }
      throw error;
    }
    const built = build ? buildSplitDeck(deckDir) : null;
    const theme = topUpTheme(deckDir, html);
    // A first draft from the New deck dialog has landed (new-deck.js).
    const firstDraft = report.op === "DRAFT" && clearFirstDraft(deckDir);
    return {
      deck: path.join(deckDir, DECK_HTML),
      ...report,
      ...(firstDraft ? { first_draft: "done" } : {}),
      files: { written: files.written, created: files.created, removed: files.removed },
      ...(files.order_changed ? { order_changed: true } : {}),
      built: Boolean(built),
      review_rebuilt: Boolean(built?.review),
      snapshot: snapshotId,
      ...(attempt > 1 ? { retried: attempt - 1 } : {}),
      ...(chartJs ? { chart_js: chartJs } : {}),
      ...themeTopUpFields(theme),
    };
  }
}

function applySummary(op, { slides, after }) {
  if (op === "DRAFT") return "Before apply DRAFT: a new first draft of the whole deck";
  if (op === "ADD") return `Before apply ADD: new slides after slide ${after ?? "the last"}`;
  return `Before apply ${op} of ${slideRangeText(slides)}`;
}
