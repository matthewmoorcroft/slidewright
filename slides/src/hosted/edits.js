// The changes an agent can make to a hosted deck through the app's MCP tools, as pure functions of
// the deck document: each takes the deck as it is now and returns the deck as it should be, using
// the same engine the local commands use (`applyDirectEdits` for `deck apply-ops` and the Edit
// page's instant edits, `applyOperation` for `deck apply`). The deck store checks the agent's
// per-slide hashes, runs one change at a time and writes the version; nothing here writes.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { applyOperation } from "../apply.js";
import { applyDirectEdits, describeDirectEdit, DIRECT_EDIT_TYPES } from "../apply-ops.js";
import { syncChartScript } from "../charts.js";
import { DECK_FILE, resolveDeckDesign } from "../deck-config.js";
import { lintReport } from "../lint.js";
import { SLIDE_ID_RE } from "../slide-ids.js";
import { assertDeckFilePath } from "./deck-store.js";
import { DECK_HTML_FILE } from "./versions.js";

// The most items one apply_ops call may carry, as on the Edit page.
export const MAX_ITEMS = 500;

/**
 * The items of an apply_ops call, in the shape `commitDirectEdits` takes: `{ n, target }`, where
 * the target is a slide-op, a slide-text-edit or the deck-op motion. An item may also be given as
 * the bare target.
 * @param {unknown} raw
 * @returns {{ n: number, target: Record<string, any> }[]}
 */
export function parseItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new AxiError("items must be a list with something in it", "VALIDATION_ERROR");
  if (raw.length > MAX_ITEMS) throw new AxiError(`At most ${MAX_ITEMS} items at once`, "VALIDATION_ERROR");
  return raw.map((item, i) => {
    const target = item && typeof item === "object" && item.target !== undefined ? item.target : item;
    if (!target || typeof target !== "object" || !DIRECT_EDIT_TYPES.includes(target.type)) {
      throw new AxiError(
        `Item ${i + 1} is not an edit: its type must be one of ${DIRECT_EDIT_TYPES.join(", ")}`,
        "VALIDATION_ERROR",
      );
    }
    const n = Number.isInteger(item?.n) && item.n > 0 ? item.n : i + 1;
    return { n, target };
  });
}

/** The slides a list of items touches: every slide they name, whatever they do to it. */
export function touchedBy(items) {
  const ids = items
    .filter(({ target }) => target.type !== "deck-op")
    .map(({ target }) => String(target.slide_id ?? ""));
  for (const id of ids) {
    if (!SLIDE_ID_RE.test(id))
      throw new AxiError(`"${id}" is not a slide id; use the ids read_deck gives`, "VALIDATION_ERROR");
  }
  return [...new Set(ids)];
}

/** What a set of applied items did, in a line: "slide 2: move up", or "3 changes on slides 1 and 4". */
function summarize(applied) {
  if (applied.length === 1) {
    const [only] = applied;
    return only.type === "deck-op"
      ? `the deck: ${only.edit}`
      : `slide ${only.slide_now ?? only.slide_id}: ${only.edit}`;
  }
  const slides = [...new Set(applied.filter((entry) => entry.type !== "deck-op").map((entry) => entry.slide_now))]
    .filter(Boolean)
    .sort((a, b) => a - b);
  return `${applied.length} changes on ${slides.length ? `slide${slides.length === 1 ? "" : "s"} ${slides.join(", ")}` : "the deck"}`;
}

/**
 * apply_ops: the items, applied all or none. An item that cannot be applied exactly (its slide
 * is gone, its text changed) refuses the whole call with the reason, so a change is never half
 * made.
 * @param {{ n: number, target: Record<string, any> }[]} items
 */
export function applyOpsProducer(items) {
  return async ({ html, readFile }) => {
    const slideItems = items.filter(({ target }) => target.type !== "deck-op");
    const deckItems = items.filter(({ target }) => target.type === "deck-op");
    const edited = applyDirectEdits(html, slideItems);
    const skipped = [...edited.report.skipped];
    let enabled = null;
    const applied = [...edited.report.applied];
    for (const { n, target } of deckItems) {
      const entry = { n, type: "deck-op", slide_id: null, edit: describeDirectEdit(target) };
      if (target.op !== "motion") skipped.push({ ...entry, reason: `unknown deck operation ${target.op}` });
      else if (typeof target.enabled !== "boolean")
        skipped.push({ ...entry, reason: "motion needs enabled true or false" });
      else {
        enabled = target.enabled;
        applied.push(entry);
      }
    }
    if (skipped.length) {
      const error = new AxiError(
        `Nothing was changed. Item ${skipped[0].n} could not be applied: ${skipped[0].reason}`,
        "VALIDATION_ERROR",
        ["Read the deck again for the slides as they are now"],
      );
      throw error;
    }
    const files = new Map();
    if (enabled !== null) {
      const current = await readFile(DECK_FILE);
      let config;
      try {
        config = current ? JSON.parse(current.toString("utf8")) : {};
      } catch {
        throw new AxiError("deck.json is not valid JSON, so the motion switch cannot be changed", "VALIDATION_ERROR");
      }
      const motion = config.motion && typeof config.motion === "object" ? config.motion : {};
      if ((motion.enabled !== false) !== enabled) {
        files.set(
          DECK_FILE,
          Buffer.from(`${JSON.stringify({ ...config, motion: { ...motion, enabled } }, null, 2)}\n`),
        );
      }
    }
    applied.sort((a, b) => a.n - b.n);
    return {
      html: syncChartScript(edited.html).html,
      files,
      summary: summarize(applied),
      report: { ...edited.report, applied, skipped: [] },
    };
  };
}

/**
 * write_slide: replace one slide with new markup (EDIT, the slide keeps its id), or add a slide
 * after another (ADD, with a new id). The markup is one `<div class="slide">`, with the
 * `<style>` blocks before it and the `<script data-slide-scripts>` after it that it owns.
 * @param {{ slide?: string, html: string, after?: string }} request
 */
export function writeSlideProducer({ slide, html: fragment, after }) {
  return ({ html, slides }) => {
    const ids = slides.map((candidate) => candidate.slide_id);
    let request;
    if (slide) {
      request = { op: "EDIT", slides: [ids.indexOf(slide) + 1], fragment };
      if (request.slides[0] === 0) throw new AxiError(`No slide has the id ${slide}`, "NOT_FOUND");
    } else {
      const position =
        after === undefined || after === null || after === ""
          ? ids.length
          : after === "start"
            ? 0
            : ids.indexOf(after) + 1;
      if (after && after !== "start" && position === 0) throw new AxiError(`No slide has the id ${after}`, "NOT_FOUND");
      request = { op: "ADD", after: position, fragment };
    }
    const applied = applyOperation(html, request);
    return {
      html: syncChartScript(applied.html).html,
      summary: slide ? `Rewrote slide ${request.slides[0]}` : `Added a slide after slide ${request.after}`,
      report: applied.report,
    };
  };
}

/**
 * check_deck: the deck's lint (the rules of its design pack, the deck's own rules and its
 * structure), the part of `deck check` that needs no browser. The layout measurements need
 * Chrome, so they run on the agent's own computer after `deck hosted pull`.
 * @param {{ html: string, readFile: (path: string) => Promise<Buffer | null> }} deck
 */
export async function lintHostedDeck({ html, readFile }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-lint-"));
  try {
    writeFileSync(path.join(dir, DECK_HTML_FILE), html);
    const config = await readFile(DECK_FILE);
    if (config) writeFileSync(path.join(dir, DECK_FILE), config);
    let valuesFile = null;
    try {
      valuesFile = JSON.parse(config?.toString("utf8") ?? "{}")?.values;
    } catch {
      // deck.json that is not JSON is reported by resolveDeckDesign below.
    }
    if (typeof valuesFile === "string") {
      const bytes = await readFile(assertDeckFilePath(valuesFile));
      if (bytes) {
        mkdirSync(path.dirname(path.join(dir, valuesFile)), { recursive: true });
        writeFileSync(path.join(dir, valuesFile), bytes);
      }
    }
    const design = resolveDeckDesign(dir);
    return {
      ...lintReport(design, html),
      layout_checked: false,
      note: "Layout measurements need Chrome: run `deck hosted pull`, then `deck check` on your computer",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
