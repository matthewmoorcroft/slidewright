// The Edit page's instant edits: the slide toolbar's operations that need no judgement (move,
// delete, duplicate, skip in presenting, keep a version, Off / Steps / Cycle, the deck's motion
// switch) and in-place text edits apply when the reviewer makes them, through the same guarded
// path as `deck apply-ops` and `deck slide` (commitDirectEdits). Each is a version: a snapshot of
// the deck as it was is taken first, so Undo on the Edit page (the latest change) and History
// (any of them) bring it back. Only comments go to the agent, and the agent works on the deck as
// these edits left it.
//
// While the agent is applying a round, an instant edit is refused with a message saying why, so
// it can never land between the agent reading a slide and writing it back.
import { readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { commitDirectEdits, describeDirectEdit } from "./apply-ops.js";
import { DECK_HTML } from "./deck-config.js";
import { pendingRound } from "./poll.js";
import { assembleSplitDeck, isSplitDeck, readSplitSource } from "./slide-files.js";
import { SLIDE_ID_ATTR } from "./slide-ids.js";
import { listSnapshots, restoreSnapshot, takeSnapshot } from "./snapshots.js";

const INSTANT_SLIDE_OPS = new Set(["delete", "duplicate", "move", "skip", "play", "keep-variant"]);
// The most items one change may carry: a text-editing session with every text on a long deck.
const MAX_ITEMS = 500;

/** Whether a direct edit is one the Edit page applies at once. */
export function isInstantEdit(target) {
  if (!target || typeof target !== "object") return false;
  if (target.type === "slide-op") return INSTANT_SLIDE_OPS.has(target.op);
  if (target.type === "slide-text-edit") return true;
  return target.type === "deck-op" && target.op === "motion";
}

function refuseDuringRound(deckDir) {
  const round = pendingRound(deckDir);
  if (!round) return;
  throw new AxiError(
    `Your agent is working on round ${Number(round.round)}: try again when it replies. Nothing was changed.`,
    "CONFLICT",
  );
}

/** The deck's slide numbers by data-slide-id, as the reviewer sees them now. */
function slideNumbers(deckDir) {
  const html = isSplitDeck(deckDir)
    ? assembleSplitDeck(readSplitSource(deckDir), { form: "edit" })
    : readFileSync(path.join(deckDir, DECK_HTML), "utf8");
  const $ = cheerio.load(html);
  return new Map(
    $(".slide")
      .toArray()
      .filter((element) => $(element).parents(".slide").length === 0)
      .map((element, i) => [String($(element).attr(SLIDE_ID_ATTR) ?? ""), i + 1]),
  );
}

function listText(parts) {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What a change did, in a line: "slide 2: move up", or "3 changes on slides 1 and 4". */
function describeChange(targets, numbers) {
  const numberOf = (target) => numbers.get(String(target.slide_id)) ?? target.slide_id;
  if (targets.length === 1) {
    const [target] = targets;
    return target.type === "deck-op"
      ? `the deck: ${describeDirectEdit(target)}`
      : `slide ${numberOf(target)}: ${describeDirectEdit(target)}`;
  }
  const slides = [...new Set(targets.filter((target) => target.type !== "deck-op").map(numberOf))].sort(
    (a, b) => Number(a) - Number(b),
  );
  const where = [
    ...(slides.length ? [`${slides.length === 1 ? "slide" : "slides"} ${listText(slides.map(String))}`] : []),
    ...(targets.some((target) => target.type === "deck-op") ? ["the deck"] : []),
  ];
  return `${targets.length} changes on ${where.join(" and ")}`;
}

/**
 * Apply one change from the Edit page (one click, or one text-editing session) as a version.
 * Nothing is written unless every item applies exactly.
 * @param {string} deckDir
 * @param {Array<Record<string, any>>} targets
 */
export function applyInstantEdits(deckDir, targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new AxiError("There is nothing to change", "VALIDATION_ERROR");
  }
  if (targets.length > MAX_ITEMS) throw new AxiError(`At most ${MAX_ITEMS} changes at once`, "VALIDATION_ERROR");
  const refused = targets.find((target) => !isInstantEdit(target));
  if (refused) {
    throw new AxiError(`${describeDirectEdit(refused)} is not an Edit-page change`, "VALIDATION_ERROR");
  }
  refuseDuringRound(deckDir);
  const items = targets.map((target, i) => ({ n: i + 1, target }));
  const summary = describeChange(targets, slideNumbers(deckDir));
  const trial = commitDirectEdits(deckDir, items, { dryRun: true });
  if (trial.report.skipped.length) {
    throw new AxiError(
      `Could not apply ${summary}: ${trial.report.skipped[0].reason}. Nothing was changed; reload the page to see the deck as it is now.`,
      "VALIDATION_ERROR",
    );
  }
  const taken = takeSnapshot(deckDir, { trigger: "edit", summary: `Before ${summary}` });
  const { report } = commitDirectEdits(deckDir, items);
  return {
    status: "applied",
    summary,
    snapshot: taken.id,
    applied: report.applied,
    slides: report.slides_after,
  };
}

/**
 * The latest change made on the Edit page, while it is still the deck's latest version: Undo
 * offers it. Null once anything else (a round, the agent, a restore) took a version since.
 * @param {string} deckDir
 */
export function lastInstantEdit(deckDir) {
  const newest = listSnapshots(deckDir).snapshots[0];
  if (!newest || newest.trigger !== "edit") return null;
  return {
    snapshot: newest.id,
    summary: String(newest.summary ?? "").replace(/^Before /, ""),
    at: newest.created_at,
    undoable: !pendingRound(deckDir),
  };
}

/**
 * Undo the latest Edit-page change: restore the version taken just before it. The deck as it is
 * now is snapshotted first by the restore, so an undo is itself undoable from History.
 * @param {string} deckDir
 * @param {string} snapshotId
 */
export function undoInstantEdit(deckDir, snapshotId) {
  refuseDuringRound(deckDir);
  const last = lastInstantEdit(deckDir);
  if (!last || last.snapshot !== snapshotId) {
    throw new AxiError(
      "Undo can bring back only the latest change made on the Edit page; open History for older versions",
      "VALIDATION_ERROR",
    );
  }
  const restored = restoreSnapshot(deckDir, snapshotId);
  return { status: "undone", summary: last.summary, ...restored };
}
