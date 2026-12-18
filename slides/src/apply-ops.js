// Applies direct edits to deck.html with no model: the Edit page applies its own at once
// (instant-edits.js), and a round from an older Edit page carries them queued. They are the slide
// toolbar's operations (`slide-op`: delete, duplicate, move, skip, play, keep-variant) and its
// direct text edits (`slide-text-edit`), plus the deck's one switch (`deck-op` motion, written to
// deck.json). `deck variant` uses the same path (the `variant` op) to
// make versions of a slide for the reviewer to choose between. Items name slides by data-slide-id, so they are applied in the order
// they were queued against the deck as it is now, whatever its numbering.
//
// Guard: every slide an item did not change hashes the same afterwards (a moved slide included),
// every duplicate hashes the same as its source, and nothing is written unless that holds. An item
// that cannot be applied exactly (its slide is gone, its text changed since the review build) is
// skipped with a reason and left for the agent.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { isBlank, ownScripts, precedingStyles } from "./apply.js";
import { parseArgs } from "./args.js";
import { syncChartScript } from "./charts.js";
import { DECK_FILE, DECK_HTML, deckDirFor, isHostedDeck } from "./deck-config.js";
import { editDeckJson } from "./rules-commands.js";
import { DECK_COMMAND } from "./identity.js";
import { PLAY_MODES } from "./motion.js";
import { remapReferences } from "./references.js";
import { renumberDeck } from "./renumber.js";
import { buildReviewHtml, reviewPathFor } from "./review.js";
import {
  acquireLock,
  assembleSplitDeck,
  buildSplitDeck,
  commitSplitDeck,
  isRetryableConflict,
  isSplitDeck,
  readSplitSource,
  renumberSlideFiles,
  writeFileAtomic,
} from "./slide-files.js";
import { slideContentHash } from "./slide-hash.js";
import { takeSnapshot } from "./snapshots.js";
import {
  NODE_ID_RE,
  SLIDE_ID_ATTR,
  SLIDE_ID_RE,
  mintSlideId,
  stampSlideIds,
  textUnits,
  unitText,
} from "./slide-ids.js";

export const DIRECT_EDIT_TYPES = Object.freeze(["slide-op", "slide-text-edit", "deck-op"]);

const INSTANT_SLIDE_OPS = new Set(["delete", "duplicate", "move", "skip", "play", "keep-variant"]);

/**
 * Whether a direct edit is one the Edit page's toolbar applies at once, on a local deck and on a
 * hosted one: the slide operations that need no judgement, in-place text edits and the motion
 * switch.
 */
export function isInstantEdit(target) {
  if (!target || typeof target !== "object") return false;
  if (target.type === "slide-op") return INSTANT_SLIDE_OPS.has(target.op);
  if (target.type === "slide-text-edit") return true;
  return target.type === "deck-op" && target.op === "motion";
}
const SLIDE_OPS = Object.freeze(["delete", "duplicate", "move", "skip", "play", "variant", "keep-variant"]);
// Versions of one slide carry data-variant="<the original slide's id>" until one is kept.
const VARIANT_ATTR = "data-variant";
const ROUNDS_DIR = ".rounds";
// Inline markup a rich text edit may keep; anything else is unwrapped to its text.
const INLINE_TAGS = new Set(
  "a abbr b bdi bdo br cite code data del dfn em i ins kbd mark q s samp small span strong sub sup time u var".split(
    " ",
  ),
);

/** @param {any} prompt */
export function isDirectEdit(prompt) {
  return DIRECT_EDIT_TYPES.includes(prompt?.target?.type);
}

/** The reading `unitText` gives, for a string: whitespace collapses per line, lines trimmed. */
export function normalizeText(value) {
  return String(value ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .trim();
}

function escapeText(value) {
  return value.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);
}

/** A one-line description of an item for reports. */
export function describeDirectEdit(target) {
  if (target?.type === "deck-op" && target.op === "motion") {
    return target.enabled === false ? "motion off for the deck (every slide still)" : "motion on for the deck";
  }
  if (target?.type === "slide-text-edit") {
    const clip = (text) => {
      const flat = normalizeText(text).replace(/\n/g, " / ");
      return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
    };
    return `text "${clip(target.before)}" -> "${clip(target.after)}"`;
  }
  if (target?.op === "move") {
    if (target.direction === "up" || target.direction === "down") return `move ${target.direction}`;
    if (!target.after) return "move to the start";
    return target.after_number
      ? `move after slide ${target.after_number} (${target.after})`
      : `move after ${target.after}`;
  }
  if (target?.op === "skip") return target.skip === false ? "show when presenting" : "skip when presenting";
  if (target?.op === "play") {
    if (target.play === "still") return "motion off (still)";
    return target.play === "cycle" ? "play as a cycle" : `play as ${target.play}`;
  }
  if (target?.op === "variant") {
    const copies = Number(target.copies) || 1;
    return `make ${copies} more version${copies === 1 ? "" : "s"} to compare`;
  }
  if (target?.op === "keep-variant") return "keep this version, delete the others";
  return String(target?.op ?? "unknown");
}

function slideNames($, style) {
  const css = $(style).text();
  const names = new Set();
  for (const match of css.matchAll(/#(slide-[\w-]+)/g)) names.add(`dom:${match[1]}`);
  for (const match of css.matchAll(/\[data-slide-id=["']?([0-9a-f]{8})["']?\]/g)) names.add(`id:${match[1]}`);
  return names;
}

/**
 * Keep the text of a rich edit's markup, dropping any tag that is not inline, event handler,
 * `javascript:` URL or editing attribute the browser left behind.
 */
export function sanitizeInlineHtml(html) {
  const $ = cheerio.load(`<div>${html}</div>`, null, false);
  const root = $.root().children().first();
  const clean = (node) => {
    for (const child of [...(node.children ?? [])]) {
      if (child.type === "comment" || child.type === "script" || child.type === "style") {
        $(child).remove();
        continue;
      }
      if (child.type !== "tag") continue;
      clean(child);
      if (!INLINE_TAGS.has(child.name)) {
        $(child).replaceWith($(child).contents());
        continue;
      }
      for (const name of Object.keys(child.attribs ?? {})) {
        const value = String(child.attribs[name]);
        if (
          name.startsWith("on") ||
          ["contenteditable", "spellcheck", "data-node-id"].includes(name) ||
          (/^(href|src|xlink:href|action|formaction)$/.test(name) && /^\s*javascript:/i.test(value))
        ) {
          $(child).removeAttr(name);
        }
      }
    }
  };
  clean(root[0]);
  return root.html() ?? "";
}

/**
 * @param {string} deckHtml
 * @param {Array<{ n: number, target: any }>} items
 * @param {{ random?: () => string }} [options]
 * @returns {{ html: string, numbers: Map<string, number>, report: Record<string, any> }}
 */
export function applyDirectEdits(deckHtml, items, { random } = {}) {
  const $ = cheerio.load(stampSlideIds(deckHtml, { random }).html);
  const slideById = (id) => (SLIDE_ID_RE.test(String(id)) ? $(`.slide[${SLIDE_ID_ATTR}="${id}"]`).first() : $([]));
  const allSlides = () => $(".slide").toArray();
  const taken = new Set(allSlides().map((element) => String($(element).attr(SLIDE_ID_ATTR))));

  /** @type {Map<string, string>} */
  const before = new Map(
    allSlides().map((element) => [String($(element).attr(SLIDE_ID_ATTR)), slideContentHash($.html(element))]),
  );
  const deleted = new Set();
  const changed = new Set();
  /** @type {Map<string, string | null>} copy id -> the hash it must have (null when canvases were renamed) */
  const copies = new Map();
  /** @type {Array<Record<string, any>>} */
  const applied = [];
  /** @type {Array<Record<string, any>>} */
  const skipped = [];
  const warnings = [];

  /** Styles before the slide that name it and no other slide. */
  const ownedStyles = (slide) => {
    const own = new Set([`dom:${$(slide).attr("id")}`, `id:${$(slide).attr(SLIDE_ID_ATTR)}`]);
    return precedingStyles(slide).filter((style) => {
      const names = slideNames($, style);
      return names.size > 0 && [...names].every((name) => own.has(name));
    });
  };
  /** Chart scripts for the slide's canvases that sit directly after it. */
  const trailingScripts = (slide) => {
    const own = new Set(ownScripts($, slide));
    const out = [];
    for (let next = slide.next; next; next = next.next) {
      if (isBlank(next)) continue;
      if (own.has(next)) out.push(next);
      else break;
    }
    return out;
  };
  const moveUnit = (slide) => [...ownedStyles(slide), slide, ...trailingScripts(slide)];
  /** Where a slide's block starts: the first of the style blocks just before it, or the slide. */
  const blockStart = (slide) => precedingStyles(slide)[0] ?? slide;
  const blockEnd = (slide) => trailingScripts(slide).at(-1) ?? slide;
  const detach = (nodes) => nodes.map((node) => $(node).remove());
  const insertBefore = (anchor, nodes) => nodes.forEach((node) => $(anchor).before(node).before("\n"));
  const insertAfter = (anchor, nodes) => {
    let last = anchor;
    for (const node of nodes) {
      $(last).after(node).after("\n");
      last = node;
    }
  };

  const skip = (item, reason) => skipped.push({ n: item.n, ...summary(item), reason });
  const summary = (item) => ({
    type: item.target?.type,
    slide_id: item.target?.slide_id ?? null,
    edit: describeDirectEdit(item.target),
  });

  for (const item of items) {
    const target = item.target ?? {};
    const slide = slideById(target.slide_id);
    if (!DIRECT_EDIT_TYPES.includes(target.type)) {
      skip(item, "not a direct edit");
      continue;
    }
    if (slide.length === 0) {
      skip(item, deleted.has(target.slide_id) ? "the slide was deleted earlier in this round" : "no slide has this id");
      continue;
    }
    const element = slide[0];
    const id = String(target.slide_id);

    if (target.type === "slide-text-edit") {
      const result = applyTextEdit($, element, target);
      if (result.skipped) skip(item, result.skipped);
      else {
        if (result.changed) changed.add(id);
        applied.push({ n: item.n, ...summary(item), ...(result.note ? { note: result.note } : {}) });
      }
      continue;
    }

    if (!SLIDE_OPS.includes(target.op)) {
      skip(item, `unknown slide operation ${target.op}`);
      continue;
    }
    if (target.op === "delete") {
      const group = slide.attr(VARIANT_ATTR);
      const scripts = ownScripts($, element);
      detach([...ownedStyles(element), element, ...scripts]);
      deleted.add(id);
      // Deleting a version down to the last one settles the choice: the survivor stops being a
      // version, so no lone version waits for a pick that the review can no longer offer.
      const left = group ? allSlides().filter((other) => $(other).attr(VARIANT_ATTR) === group) : [];
      if (left.length === 1) {
        const survivor = String($(left[0]).attr(SLIDE_ID_ATTR));
        $(left[0]).removeAttr(VARIANT_ATTR);
        changed.add(survivor);
        applied.push({ n: item.n, ...summary(item), resolved_variant: { kept: survivor, removed: [id] } });
      } else applied.push({ n: item.n, ...summary(item) });
    } else if (target.op === "skip") {
      const want = target.skip !== false;
      if (slide.is("[data-skip]") !== want) {
        if (want) slide.attr("data-skip", "");
        else slide.removeAttr("data-skip");
        changed.add(id);
      }
      applied.push({ n: item.n, ...summary(item) });
    } else if (target.op === "play") {
      // Only the attribute changes: a still slide keeps its build, so Steps or Cycle restores it.
      if (!PLAY_MODES.includes(target.play)) {
        skip(item, "play must be still, steps or cycle");
        continue;
      }
      if (slide.attr("data-play") !== target.play) {
        slide.attr("data-play", target.play);
        changed.add(id);
      }
      applied.push({ n: item.n, ...summary(item) });
    } else if (target.op === "variant") {
      const count = Number(target.copies ?? 1);
      if (!Number.isInteger(count) || count < 1 || count > 5) {
        skip(item, "copies must be a whole number from 1 to 5");
        continue;
      }
      const group = slide.attr(VARIANT_ATTR) || id;
      if (!slide.attr(VARIANT_ATTR)) {
        slide.attr(VARIANT_ATTR, group);
        changed.add(id);
      }
      const made = [];
      let anchor = element;
      for (let i = 0; i < count; i++) {
        const copyId = mintSlideId(taken, random);
        const renamed = duplicateSlide($, anchor, copyId, { ownedStyles, blockEnd });
        copies.set(copyId, renamed.length ? null : slideContentHash($.html(element)));
        made.push(copyId);
        anchor = slideById(copyId)[0] ?? anchor;
      }
      applied.push({ n: item.n, ...summary(item), group, new_slide_ids: made });
    } else if (target.op === "keep-variant") {
      const group = slide.attr(VARIANT_ATTR);
      if (!group) {
        skip(item, "the slide is not a version of another slide");
        continue;
      }
      const removed = [];
      for (const other of allSlides()) {
        if (other === element || $(other).attr(VARIANT_ATTR) !== group) continue;
        const otherId = String($(other).attr(SLIDE_ID_ATTR));
        detach([...ownedStyles(other), other, ...ownScripts($, other)]);
        deleted.add(otherId);
        removed.push(otherId);
      }
      slide.removeAttr(VARIANT_ATTR);
      changed.add(id);
      applied.push({
        n: item.n,
        ...summary(item),
        removed_slide_ids: removed,
        resolved_variant: { kept: id, removed },
      });
    } else if (target.op === "duplicate") {
      const copyId = mintSlideId(taken, random);
      const renamed = duplicateSlide($, element, copyId, { ownedStyles, blockEnd });
      copies.set(copyId, renamed.length ? null : slideContentHash($.html(element)));
      if (renamed.length) warnings.push(`the copy of ${id} renamed canvas ids ${renamed.join(", ")}`);
      applied.push({ n: item.n, ...summary(item), new_slide_id: copyId });
    } else {
      const slides = allSlides();
      const index = slides.indexOf(element);
      const unit = moveUnit(element);
      if (target.direction === "up" || target.direction === "down") {
        const neighbour = slides[index + (target.direction === "up" ? -1 : 1)];
        if (!neighbour) {
          skip(item, `the slide is already ${target.direction === "up" ? "first" : "last"}`);
          continue;
        }
        if (target.direction === "up") {
          const anchor = blockStart(neighbour);
          detach(unit);
          insertBefore(anchor, unit);
        } else {
          const anchor = blockEnd(neighbour);
          detach(unit);
          insertAfter(anchor, unit);
        }
      } else if (target.after) {
        if (target.after === id) {
          skip(item, "a slide cannot move after itself");
          continue;
        }
        const after = slideById(target.after);
        if (after.length === 0) {
          skip(item, `the slide to move after (${target.after}) is not in the deck`);
          continue;
        }
        detach(unit);
        insertAfter(blockEnd(after[0]), unit);
      } else {
        const first = slides[0];
        if (first === element) {
          applied.push({ n: item.n, ...summary(item), note: "already first" });
          continue;
        }
        const anchor = blockStart(first);
        detach(unit);
        insertBefore(anchor, unit);
      }
      applied.push({ n: item.n, ...summary(item) });
    }
  }

  // The guard: prove what should not have changed did not, before anything is written.
  const after = allSlides().map((element) => ({
    id: String($(element).attr(SLIDE_ID_ATTR)),
    hash: slideContentHash($.html(element)),
  }));
  const seen = new Set();
  let unchanged = 0;
  for (const { id, hash } of after) {
    if (seen.has(id)) throw new AxiError(`Two slides share the id ${id}; deck.html was not written`, "SERVER_ERROR");
    seen.add(id);
    if (before.has(id)) {
      if (!changed.has(id)) {
        if (hash !== before.get(id)) {
          throw new AxiError(
            `Applying the direct edits would change slide ${id}, which no item changed; deck.html was not written`,
            "SERVER_ERROR",
          );
        }
        unchanged++;
      }
    } else if (!copies.has(id)) {
      throw new AxiError(
        `Applying the direct edits produced an unexpected slide ${id}; deck.html was not written`,
        "SERVER_ERROR",
      );
    } else {
      const expected = copies.get(id);
      if (expected !== null && expected !== hash) {
        throw new AxiError(
          `The copy ${id} does not match the slide it duplicates; deck.html was not written`,
          "SERVER_ERROR",
        );
      }
    }
  }
  for (const id of before.keys()) {
    if (!deleted.has(id) && !seen.has(id)) {
      throw new AxiError(`Applying the direct edits lost slide ${id}; deck.html was not written`, "SERVER_ERROR");
    }
  }

  const { html } = renumberDeck($.html());
  const numbers = new Map(after.map(({ id }, i) => [id, i + 1]));
  return {
    html,
    numbers,
    report: {
      slides_before: before.size,
      slides_after: after.length,
      applied: applied.map((entry) => ({ ...entry, slide_now: numbers.get(entry.slide_id) ?? null })),
      skipped,
      changed: after.map(({ id }, i) => (changed.has(id) || copies.has(id) ? i + 1 : 0)).filter(Boolean),
      unchanged_verified: unchanged,
      warnings,
    },
  };
}

/** @returns {{ changed?: boolean, note?: string, skipped?: string }} */
function applyTextEdit($, slide, target) {
  const match = NODE_ID_RE.exec(String(target.node ?? ""));
  if (!match || match[1] !== target.slide_id) return { skipped: "the node id does not belong to this slide" };
  const beforeText = normalizeText(target.before);
  const afterText = normalizeText(target.after);
  const units = textUnits($, slide);
  let unit = units[Number(match[2]) - 1];
  let note;
  if (!unit || unitText(unit) !== beforeText) {
    const same = units.filter((candidate) => unitText(candidate) === beforeText);
    if (same.length !== 1) {
      return {
        skipped:
          same.length > 1
            ? "the node moved and its old text appears more than once on the slide"
            : "the text changed since the review build",
      };
    }
    unit = same[0];
    note = "found by its text; the slide changed since the review build";
  }
  if (afterText === beforeText) return { changed: false, note: "unchanged" };
  const rich = (unit.children ?? []).some((child) => child.type === "tag" && child.name !== "br");
  if (!rich) {
    $(unit).html(afterText.split("\n").map(escapeText).join("<br>"));
    return { changed: true, note };
  }
  if (typeof target.after_html !== "string") return { skipped: "the text has inline markup and the edit carries none" };
  const html = sanitizeInlineHtml(target.after_html);
  const probe = cheerio.load(`<div>${html}</div>`, null, false).root().children()[0];
  if (unitText(probe) !== afterText) return { skipped: "the edited markup does not read as the edited text" };
  $(unit).html(html);
  return { changed: true, note };
}

/** Insert a copy of a slide (its own styles, the slide, its chart scripts) right after it. */
function duplicateSlide($, slide, copyId, { ownedStyles, blockEnd }) {
  const canvases = $(slide)
    .find("canvas[id]")
    .map((_, el) => String($(el).attr("id")))
    .get();
  const rename = new Map(canvases.map((id) => [id, `${id}-${copyId}`]));
  const copy = cheerio.load($.html(slide), null, false);
  const root = copy.root().children().first();
  root.attr(SLIDE_ID_ATTR, copyId);
  root.find("canvas[id]").each((_, el) => {
    copy(el).attr("id", rename.get(String(copy(el).attr("id"))) ?? String(copy(el).attr("id")));
  });
  const scripts = ownScripts($, slide).map((script) => {
    let source = $.html(script);
    for (const [from, to] of rename) {
      const name = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      source = source
        .replace(new RegExp(`(["'\`])${name}\\1`, "g"), `$1${to}$1`)
        .replace(new RegExp(`(//\\s*Canvas:\\s*)${name}(?![\\w-])`, "g"), `$1${to}`);
    }
    return source;
  });
  // A copied `#slide-N` block re-targets the copy when renumber runs (it names the next slide);
  // a `[data-slide-id]` scope is pointed at the copy here.
  const sourceId = String($(slide).attr(SLIDE_ID_ATTR));
  const styles = ownedStyles(slide).map((style) =>
    $.html(style).replace(new RegExp(`(\\[data-slide-id=["']?)${sourceId}(["']?\\])`, "g"), `$1${copyId}$2`),
  );
  const lastScript = ownScripts($, slide).at(-1);
  const end = blockEnd(slide);
  $(end).after(`\n${[...styles, copy.html()].join("\n")}`);
  // Chart scripts run as they parse, so each copy goes after both the copied canvas and the
  // original script it was copied from.
  const order = $("*").toArray();
  const copied = $(`.slide[${SLIDE_ID_ATTR}="${copyId}"]`)[0];
  const anchor = lastScript && order.indexOf(lastScript) > order.indexOf(copied) ? lastScript : copied;
  if (scripts.length) $(anchor).after(`\n${scripts.join("\n")}`);
  return [...rename.keys()];
}

/**
 * What deck-level direct edit items ask for: today only `motion`, deck.json's motion.enabled, the
 * same switch as Present's M. Pure: the local command and the hosting app both apply the result.
 * @param {Array<{ n: number, target: any }>} items
 * @returns {{ applied: Array<Record<string, any>>, skipped: Array<Record<string, any>>, enabled: boolean | null }}
 */
export function planDeckOps(items) {
  /** @type {Array<Record<string, any>>} */
  const applied = [];
  /** @type {Array<Record<string, any>>} */
  const skipped = [];
  /** @type {boolean | null} */
  let enabled = null;
  for (const item of items) {
    const target = item.target ?? {};
    const summary = { n: item.n, type: "deck-op", slide_id: null, edit: describeDirectEdit(target) };
    if (target.op !== "motion") skipped.push({ ...summary, reason: `unknown deck operation ${target.op}` });
    else if (typeof target.enabled !== "boolean")
      skipped.push({ ...summary, reason: "motion needs enabled true or false" });
    else {
      enabled = target.enabled;
      applied.push(summary);
    }
  }
  return { applied, skipped, enabled };
}

/**
 * deck.json's motion field with `enabled` set, keeping its other keys, or null when it already
 * has that value.
 * @param {Record<string, any>} config
 * @param {boolean} enabled
 */
export function motionWith(config, enabled) {
  const motion = config.motion && typeof config.motion === "object" ? config.motion : {};
  return (motion.enabled !== false) === enabled ? null : { ...motion, enabled };
}

/**
 * The deck-level direct edits, written under the deck lock through editDeckJson, keeping every
 * other field.
 * @param {string} deckDir
 * @param {Array<{ n: number, target: any }>} items
 * @param {{ dryRun?: boolean }} options
 */
function applyDeckOps(deckDir, items, { dryRun }) {
  const { applied, skipped, enabled } = planDeckOps(items);
  let changed = false;
  if (enabled !== null && !dryRun) {
    ({ changed } = editDeckJson(deckDir, (raw) => {
      const motion = motionWith(raw, enabled);
      if (!motion) return { write: false, changed: false };
      raw.motion = motion;
      return { write: true, changed: true };
    }));
  }
  return { applied, skipped, changed };
}

/** The round file for "7", "0007" or a path to a round's .json. */
export function roundFileFor(deckDir, round) {
  const value = String(round ?? "");
  if (value.endsWith(".json")) return path.resolve(value);
  if (!/^\d+$/.test(value)) {
    throw new AxiError(`"${value}" is not a round number`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} apply-ops <deck> <round>\`, e.g. \`apply-ops mydeck 7\``,
    ]);
  }
  return path.join(deckDir, ROUNDS_DIR, `${value.padStart(4, "0")}.json`);
}

/** A round's direct edits, numbered as `deck poll` numbers its prompts. */
export function directEditsIn(record) {
  const prompts = Array.isArray(record?.prompts) ? record.prompts : [];
  return prompts.map((prompt, i) => ({ n: i + 1, prompt })).filter(({ prompt }) => isDirectEdit(prompt));
}

function writeJsonAtomic(file, value) {
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

/** A folder the app holds is a copy of its deck: a local edit would be lost at the next `hosted pull`. */
export function refuseHostedFolder(deckDir) {
  if (!isHostedDeck(deckDir)) return;
  throw new AxiError(
    "This deck is held by the app, so the folder is not its source: change it with the app's tools, then run `hosted pull`",
    "VALIDATION_ERROR",
  );
}

/**
 * Apply direct-edit items to a deck and write the result: a split deck writes back only the slide
 * files that changed (a move or delete is a deck.json order change), retrying from a fresh read
 * when another agent changed the order meanwhile; items name slides by id, so that is safe. A
 * single-file deck rewrites deck.html and its review build. A deck-op item changes deck.json
 * instead (and rebuilds the review). Nothing is written on a dry run.
 * @param {string} deckDir
 * @param {Array<{ n: number, target: any }>} allItems
 * @param {{ dryRun?: boolean, html?: string }} [options]  `html`: a single-file deck as the
 *   command read it with ids stamped in memory, so those ids are written with the edit or not at all
 */
export function commitDirectEdits(deckDir, allItems, { dryRun = false, html: base } = {}) {
  refuseHostedFolder(deckDir);
  const deckPath = path.join(deckDir, DECK_HTML);
  const split = isSplitDeck(deckDir);
  // The deck's own switch goes to deck.json; everything else edits slides.
  const deckOps = allItems.filter((item) => item.target?.type === "deck-op");
  const items = allItems.filter((item) => item.target?.type !== "deck-op");
  const attempt = () => {
    const source = split ? readSplitSource(deckDir) : null;
    const deckHtml = source ? assembleSplitDeck(source, { form: "edit" }) : (base ?? readFileSync(deckPath, "utf8"));
    const edited = applyDirectEdits(deckHtml, items);
    // Deleting the last chart slide drops Chart.js; a duplicated chart needs nothing new.
    return { source, ...edited, html: syncChartScript(edited.html).html };
  };
  let { source, html, numbers, report } = attempt();
  /** @type {Record<string, any> | null} */
  let files = null;
  if (items.length > 0 && source && !dryRun) {
    for (let tries = 1; ; tries++) {
      const copies = new Map();
      for (const entry of report.applied) {
        if (entry.new_slide_id) copies.set(entry.new_slide_id, entry.slide_id);
        for (const copyId of entry.new_slide_ids ?? []) copies.set(copyId, entry.slide_id);
      }
      try {
        files = commitSplitDeck(deckDir, source, html, { copies });
        break;
      } catch (error) {
        if (!isRetryableConflict(error) || tries >= 5) throw error;
        ({ source, html, numbers, report } = attempt());
      }
    }
    // Structural edits run before a round fans out, so bringing every file's number up to date
    // here costs no other agent a conflict and keeps shared `#slide-N` style blocks right.
    if (files?.order_changed) renumberSlideFiles(deckDir);
    buildSplitDeck(deckDir);
  }
  const deckReport = applyDeckOps(deckDir, deckOps, { dryRun });
  if (deckReport.applied.length || deckReport.skipped.length) {
    const byN = (a, b) => a.n - b.n;
    report = {
      ...report,
      applied: [...report.applied, ...deckReport.applied].sort(byN),
      skipped: [...report.skipped, ...deckReport.skipped].sort(byN),
      deck_changed: deckReport.changed,
    };
  }
  if ((items.length > 0 || deckReport.changed) && !source && !dryRun) {
    if (items.length > 0) writeFileSync(deckPath, html);
    const reviewPath = reviewPathFor(deckPath);
    if (existsSync(reviewPath)) writeFileSync(reviewPath, buildReviewHtml(html, { deckDir }));
  }
  // The review reads deck.json's motion, so a split deck builds again once it changed.
  if (deckReport.changed && source && !dryRun) buildSplitDeck(deckDir);
  // A settled version choice keeps the slide's metadata: the removed versions' references and
  // section starts (the original's, typically) move to the version that was kept.
  /** @type {Map<string, string>} */
  const kept = new Map();
  for (const entry of report.applied) {
    for (const removed of entry.resolved_variant?.removed ?? []) kept.set(removed, entry.resolved_variant.kept);
  }
  const remapped = kept.size && !dryRun ? remapSlideMetadata(deckDir, kept) : null;
  return { deckPath, source, html, numbers, report: remapped ? { ...report, remapped } : report, files };
}

/**
 * Point references.json entries and deck.json structure starts at new slide ids, for slides that
 * were replaced by another (a kept version). Each file is rewritten under its own lock, and only
 * when something moved.
 * @param {string} deckDir
 * @param {Map<string, string>} map  old slide id -> new slide id
 */
export function remapSlideMetadata(deckDir, map) {
  const references = remapReferences(deckDir, map);
  let structure = 0;
  const file = path.join(deckDir, DECK_FILE);
  const release = acquireLock(deckDir, "deck");
  try {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    for (const section of raw.structure?.sections ?? []) {
      for (const entry of [section, ...(section.subsections ?? [])]) {
        if (map.has(entry.start)) {
          entry.start = map.get(entry.start);
          structure++;
        }
      }
    }
    if (structure) writeFileAtomic(deckDir, file, `${JSON.stringify(raw, null, 2)}\n`);
  } finally {
    release();
  }
  return { references, structure };
}

/** @returns {Record<string, any>} */
export function runApplyOps(args) {
  const { positional, switches } = parseArgs(args, { booleans: ["dry-run", "force"] });
  const [deckArg, round] = positional;
  const usage = [`Run \`${DECK_COMMAND} apply-ops <deck> <round> [--dry-run] [--force]\``];
  if (!deckArg || !round) throw new AxiError("apply-ops needs a deck and a round number", "VALIDATION_ERROR", usage);
  const deckDir = deckDirFor(deckArg);
  const deckPath = path.join(deckDir, DECK_HTML);
  const roundFile = roundFileFor(deckDir, round);
  if (!existsSync(roundFile)) {
    throw new AxiError(`No saved round at ${roundFile}`, "NOT_FOUND", [
      `List rounds in ${path.join(deckDir, ROUNDS_DIR)}`,
    ]);
  }
  const record = JSON.parse(readFileSync(roundFile, "utf8"));
  if (record.direct_edits_applied && !switches.force && !switches["dry-run"]) {
    throw new AxiError(
      `Round ${record.round} direct edits were applied at ${record.direct_edits_applied.at}; applying them again would repeat them`,
      "VALIDATION_ERROR",
      ["Pass --force only if deck.html was restored to the state before they were applied"],
    );
  }
  const items = directEditsIn(record).map(({ n, prompt }) => ({ n, target: prompt.target }));
  const { numbers, report, files } = commitDirectEdits(deckDir, items, {
    dryRun: Boolean(switches["dry-run"]),
  });
  const directNumbers = new Set(items.map((item) => item.n));
  const skippedNumbers = new Set(report.skipped.map((entry) => entry.n));
  const remaining = (record.prompts ?? [])
    .map((prompt, i) => ({ n: i + 1, prompt }))
    .filter(({ n }) => !directNumbers.has(n) || skippedNumbers.has(n))
    .map(({ n, prompt }) => {
      const slideId = prompt.target?.slide_id ?? prompt.slide?.slide_id ?? null;
      return { n, slide_id: slideId, slide_now: slideId ? (numbers.get(slideId) ?? null) : null };
    });
  /** @type {Record<string, any>} */
  const output = {
    deck: deckPath,
    round: record.round,
    dry_run: Boolean(switches["dry-run"]),
    ...report,
    remaining,
  };
  if (switches["dry-run"]) {
    return {
      ...output,
      next_step: `Nothing was written. Run without --dry-run to apply ${report.applied.length} direct edits.`,
    };
  }
  writeJsonAtomic(roundFile, {
    ...record,
    direct_edits_applied: {
      at: new Date().toISOString(),
      applied: report.applied.map((entry) => entry.n),
      skipped: report.skipped.map(({ n, reason }) => ({ n, reason })),
    },
  });
  const rest = remaining.length
    ? `Handle the remaining ${remaining.length} prompt(s) (n ${remaining.map((entry) => entry.n).join(", ")}) with \`${DECK_COMMAND} prompt edit\` and \`${DECK_COMMAND} apply\`; slide numbers changed, so find each slide by slide_id (slide_now is its number now).`
    : "Nothing else in this round needs the model.";
  return {
    ...output,
    ...(files ? { files: { written: files.written, created: files.created, removed: files.removed } } : {}),
    review_rebuilt: items.length > 0 && existsSync(reviewPathFor(deckPath)),
    next_step: remaining.length
      ? `${rest} Then run \`${DECK_COMMAND} review ${deckDir}\` and reply with \`${DECK_COMMAND} poll ${deckDir} --agent-reply "…"\`.`
      : `${rest} Reply with \`${DECK_COMMAND} poll ${deckDir} --agent-reply "…"\`.`,
  };
}

/**
 * `deck variant <deck> <slide n|id> [--copies N]`: make N more versions of a slide (default 1),
 * right after it, so the agent can rework each and the reviewer compares them side by side. Every
 * version carries data-variant until the reviewer keeps one ("Keep this version" in the review),
 * which `deck apply-ops` applies by deleting the others.
 * @param {string[]} args
 */
/**
 * The deck's slide ids in order, with any missing ones stamped in memory (as review would), and,
 * for a single-file deck, the stamped document: the command edits that, so a slide named by number
 * or id here is the slide the edit finds, and the ids are written with the edit or not at all.
 * @param {string} deckDir
 * @returns {{ ids: string[], html?: string }}
 */
function slideIdsFor(deckDir) {
  const source = isSplitDeck(deckDir) ? readSplitSource(deckDir) : null;
  const { html } = stampSlideIds(
    source ? assembleSplitDeck(source, { form: "edit" }) : readFileSync(path.join(deckDir, DECK_HTML), "utf8"),
  );
  const $ = cheerio.load(html);
  const ids = $(".slide")
    .toArray()
    .map((slide) => String($(slide).attr(SLIDE_ID_ATTR) ?? ""));
  return source ? { ids } : { ids, html };
}

/** The id of the slide a command names by number ("3") or by data-slide-id. */
function slideIdOf(ids, slideArg, deckDir) {
  const value = String(slideArg);
  const slideId = /^\d+$/.test(value) ? (ids[Number(value) - 1] ?? "") : ids.includes(value) ? value : "";
  if (!SLIDE_ID_RE.test(slideId)) {
    throw new AxiError(`No slide ${value} with a data-slide-id in the deck`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} hash ${deckDir}\` to list the slides, then name one by number or id`,
    ]);
  }
  return slideId;
}

export function runVariant(args) {
  const { positional, flags } = parseArgs(args, { values: ["copies"] });
  const [deckArg, slideArg] = positional;
  if (!deckArg || !slideArg) {
    throw new AxiError("variant needs a deck and a slide", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} variant <deck> <slide n|id> [--copies 1]\``,
    ]);
  }
  const deckDir = deckDirFor(deckArg);
  const { ids, html } = slideIdsFor(deckDir);
  const slideId = slideIdOf(ids, slideArg, deckDir);
  const copies = flags.copies === undefined ? 1 : Number(flags.copies);
  const items = [{ n: 1, target: { type: "slide-op", op: "variant", slide_id: slideId, copies } }];
  const trial = commitDirectEdits(deckDir, items, { dryRun: true, html });
  if (trial.report.skipped.length) {
    throw new AxiError(`Could not make versions: ${trial.report.skipped[0].reason}`, "VALIDATION_ERROR");
  }
  const { report, numbers } = commitDirectEdits(deckDir, items, { html });
  const made = report.applied[0]?.new_slide_ids ?? [];
  return {
    deck: deckDir,
    slide: numbers.get(slideId) ?? null,
    slide_id: slideId,
    versions: [slideId, ...made].map((id) => ({ slide_id: id, slide: numbers.get(id) ?? null })),
    next_step: `Rework each new version (\`${DECK_COMMAND} prompt edit ${deckDir} --op EDIT --slides ${made.join(",")}\`), keeping the data-variant attribute, then \`${DECK_COMMAND} review ${deckDir}\`. The reviewer keeps one with "Keep this version"; \`${DECK_COMMAND} apply-ops\` then deletes the others.`,
  };
}

const SLIDE_ACTIONS = Object.freeze(["delete", "move", "duplicate", "skip", "play"]);

/**
 * `deck slide delete|move|duplicate|skip|play <deck> <slide n|id>`: one slide operation from the
 * command line, the same one the review toolbar queues, through the same guarded path
 * (`commitDirectEdits`): every other slide must hash the same afterwards, a slide's own <style>
 * blocks and chart scripts go with it, and a split deck writes only the files and order that
 * change. A snapshot is taken first, so the operation can be undone with `deck restore`.
 *   move: --after <slide n|id>, --to-start, --up or --down; skip: --off shows the slide again;
 *   play: still, steps or cycle after the slide (still is motion off for it, its build kept).
 * @param {string[]} args
 */
export function runSlide(args) {
  const { positional, flags, switches } = parseArgs(args, {
    values: ["after"],
    booleans: ["to-start", "up", "down", "off"],
  });
  const [action, deckArg, slideArg, play] = positional;
  const usage = [
    `Run \`${DECK_COMMAND} slide delete|duplicate <deck> <slide n|id>\``,
    `Run \`${DECK_COMMAND} slide move <deck> <slide n|id> --after <slide n|id> | --to-start | --up | --down\``,
    `Run \`${DECK_COMMAND} slide skip <deck> <slide n|id> [--off]\``,
    `Run \`${DECK_COMMAND} slide play <deck> <slide n|id> still|steps|cycle\``,
  ];
  if (!SLIDE_ACTIONS.includes(action)) {
    throw new AxiError(
      `slide needs delete, move, duplicate, skip or play, not ${action ?? "nothing"}`,
      "VALIDATION_ERROR",
      usage,
    );
  }
  if (!deckArg || !slideArg) throw new AxiError(`slide ${action} needs a deck and a slide`, "VALIDATION_ERROR", usage);
  if (action === "play" && !PLAY_MODES.includes(play)) {
    throw new AxiError(`slide play needs still, steps or cycle, not ${play ?? "nothing"}`, "VALIDATION_ERROR", usage);
  }
  const deckDir = deckDirFor(deckArg);
  // Everything is checked against the deck in memory; nothing is written until it all holds.
  const { ids, html } = slideIdsFor(deckDir);
  const slideId = slideIdOf(ids, slideArg, deckDir);
  /** @type {Record<string, any>} */
  const target = { type: "slide-op", op: action, slide_id: slideId };
  if (action === "skip") target.skip = !switches.off;
  if (action === "play") target.play = play;
  if (action === "move") {
    const where = [flags.after !== undefined, switches["to-start"], switches.up, switches.down].filter(Boolean).length;
    if (where !== 1) {
      throw new AxiError(
        "slide move needs one of --after <slide>, --to-start, --up or --down",
        "VALIDATION_ERROR",
        usage,
      );
    }
    if (flags.after !== undefined) {
      const after = String(flags.after);
      target.after = /^\d+$/.test(after) ? slideIdOf(ids, after, deckDir) : after;
    } else if (switches.up || switches.down) target.direction = switches.up ? "up" : "down";
  }
  const items = [{ n: 1, target }];
  // A dry run first: an operation that cannot apply exactly is refused before anything is written.
  const trial = commitDirectEdits(deckDir, items, { dryRun: true, html });
  if (trial.report.skipped.length) {
    throw new AxiError(`Could not ${action} slide ${slideArg}: ${trial.report.skipped[0].reason}`, "VALIDATION_ERROR");
  }
  const was = ids.indexOf(slideId) + 1;
  const taken = takeSnapshot(deckDir, {
    trigger: "slide",
    summary: `Before slide ${action} of slide ${was} (${slideId})`,
    skipIfUnchanged: true,
  });
  const { report, numbers, files } = commitDirectEdits(deckDir, items, { html });
  const applied = report.applied[0] ?? {};
  return {
    deck: deckDir,
    op: action,
    slide_id: slideId,
    slide_was: was,
    slide_now: numbers.get(slideId) ?? null,
    ...(applied.new_slide_id
      ? { new_slide_id: applied.new_slide_id, new_slide: numbers.get(applied.new_slide_id) }
      : {}),
    ...(applied.note ? { note: applied.note } : {}),
    slides: report.slides_after,
    unchanged_verified: report.unchanged_verified,
    snapshot: taken.skipped ? taken.unchanged_since : taken.id,
    ...(files ? { files: { written: files.written, created: files.created, removed: files.removed } } : {}),
    review_rebuilt: existsSync(reviewPathFor(path.join(deckDir, DECK_HTML))),
  };
}

/**
 * `deck motion <deck> on|off`: the deck's motion switch (deck.json motion.enabled), the same item
 * as the Edit page's deck switch, through the same path. Off shows every slide finished in
 * Present, with no build, cycle or morph; each slide keeps its own motion, so on brings it back.
 * A snapshot is taken first, so the change can be undone with `deck restore`.
 * @param {string[]} args
 */
export function runMotion(args) {
  const { positional } = parseArgs(args, {});
  const [deckArg, value] = positional;
  const usage = [`Run \`${DECK_COMMAND} motion <deck> on|off\``];
  if (!deckArg || (value !== "on" && value !== "off")) {
    throw new AxiError(`motion needs a deck and on or off, not ${value ?? "nothing"}`, "VALIDATION_ERROR", usage);
  }
  const deckDir = deckDirFor(deckArg);
  const items = [{ n: 1, target: { type: "deck-op", op: "motion", enabled: value === "on" } }];
  const taken = takeSnapshot(deckDir, {
    trigger: "motion",
    summary: `Before turning the deck's motion ${value}`,
    skipIfUnchanged: true,
  });
  const { report } = commitDirectEdits(deckDir, items);
  return {
    deck: deckDir,
    motion: value,
    changed: Boolean(report.deck_changed),
    snapshot: taken.skipped ? taken.unchanged_since : taken.id,
    review_rebuilt: existsSync(reviewPathFor(path.join(deckDir, DECK_HTML))),
  };
}
