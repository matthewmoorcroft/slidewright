import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { DECK_HTML } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { reviewPathFor } from "./review.js";

/**
 * Resolves a CSS locator against a deck HTML string and returns one of:
 *   - `{ addAfter: N }` when the resolved element is (or is inside) an add-zone bar
 *     (`.ls-add-slide`), where N is its data-add-after attribute value.
 *   - `{ id, index, slide_id }` when the element lives inside a `.slide` (`slide_id` is its
 *     data-slide-id, the identity that survives reordering; absent on an unstamped deck).
 *   - the same plus `notes: true` when it is in a slide's speaker-notes panel (`.ls-notes`).
 *   - `{ unmapped: true }` for chrome, unknown locators, or invalid CSS selectors.
 */
export function mapAnnotation(html, cssLocator) {
  const $ = cheerio.load(html);
  let target;
  try {
    target = $(cssLocator).first();
  } catch {
    return { unmapped: true };
  }
  if (!target || target.length === 0) return { unmapped: true };

  // Check whether the annotation landed on (or inside) an add-slide zone.
  const addZone = target.is(".ls-add-slide") ? target : target.closest(".ls-add-slide");
  if (addZone.length > 0) {
    const addAfterValue = addZone.attr("data-add-after");
    if (addAfterValue != null) return { addAfter: Number(addAfterValue) };
  }

  // A comment on a slide's speaker-notes panel belongs to that slide, and says it was the notes.
  const notesPanel = target.closest(".ls-notes");
  if (notesPanel.length > 0) {
    const owner = notesPanel.prevAll(".slide").first();
    if (owner.length === 0) return { unmapped: true };
    const ownerIndex = owner.attr("data-slide-index");
    return { id: owner.attr("id") ?? null, index: ownerIndex != null ? Number(ownerIndex) : null, notes: true };
  }

  const slide = target.closest(".slide");
  if (slide.length === 0) return { unmapped: true };
  const idx = slide.attr("data-slide-index");
  const slideId = slide.attr("data-slide-id");
  return {
    id: slide.attr("id") ?? null,
    index: idx != null ? Number(idx) : null,
    ...(slideId ? { slide_id: slideId } : {}),
  };
}

/**
 * Where a slide is now, by the data-slide-id an annotation carries (the SDK's slideTargetOf), so a
 * comment stays with its slide when the slide moved on the Edit page before the round was sent.
 * `part` is "notes" or "add-after" for a comment on the slide's notes panel or the add bar after
 * it. Returns the slide as mapAnnotation does, plus `dom` (the ids the comment's selector may
 * name now), or null when no slide has the id (it was deleted).
 * @param {string} html
 * @param {string} slideId
 * @param {string} [part]
 */
export function mapSlideId(html, slideId, part) {
  const $ = cheerio.load(html);
  const slides = $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0);
  const at = slides.findIndex((element) => $(element).attr("data-slide-id") === slideId);
  if (at === -1) return null;
  const slide = $(slides[at]);
  const indexAttr = slide.attr("data-slide-index");
  const index = indexAttr != null ? Number(indexAttr) : at + 1;
  const partId = (name) => $(`[data-ls-slide="${slideId}"][data-ls-part="${name}"]`).first().attr("id") ?? null;
  const dom = { slide: slide.attr("id") ?? null, notes: partId("notes"), "add-after": partId("add-after") };
  if (part === "add-after") return { slide: { addAfter: index, after_slide_id: slideId }, dom };
  return {
    slide: { id: dom.slide, index, slide_id: slideId, ...(part === "notes" ? { notes: true } : {}) },
    dom,
  };
}

/**
 * A comment's selector starts at its nearest ancestor with an id. When that is the slide (or its
 * notes panel or add bar) under the id it had before the slide moved, name the id it has now.
 * @param {string} selector
 * @param {{ slide: string | null, notes: string | null, "add-after": string | null }} dom
 */
export function rebaseSelector(selector, dom) {
  return selector.replace(/^([a-z][\w-]*)?#((slide|notes|add-after)-\d+)\b/i, (whole, tag, _id, kind) => {
    const now = dom[/** @type {"slide" | "notes" | "add-after"} */ (kind.toLowerCase())];
    return now ? `${tag ?? ""}#${now}` : whole;
  });
}

/** A deck folder maps against its review build when there is one, since that is what was annotated. */
export function annotatedFileFor(target) {
  const resolved = path.resolve(target);
  if (resolved.endsWith(".html")) return resolved;
  const review = reviewPathFor(path.join(resolved, DECK_HTML));
  return existsSync(review) ? review : path.join(resolved, DECK_HTML);
}

export function runMap(args) {
  const [deckPath, cssLocator] = args;
  if (!deckPath || !cssLocator) {
    throw new AxiError("map needs a deck file and a CSS locator", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} map <deck.html> "<cssLocator>"\``,
    ]);
  }
  const res = mapAnnotation(readFileSync(annotatedFileFor(deckPath), "utf8"), cssLocator);
  if (res.unmapped) process.exitCode = 3;
  return res;
}
