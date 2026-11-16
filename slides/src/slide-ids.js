// Stable slide identity and the text units direct edits address.
//
// A slide's `id="slide-N"` and `data-slide-index` are positional: renumber rewrites them after
// every structural change. `data-slide-id` is the slide's identity: 8 hex characters minted once,
// kept through edits, moves and renumbering, and never reused. Review items (slide operations and
// text edits) name a slide by it, so they still find the right slide after the deck is reordered.
//
// A text unit is an element inside a slide that holds text directly and sits inside no other
// unit. The review build stamps each with `data-node-id="n-<slide id>-<k>"`, k counting from 1 in
// document order, and `deck apply-ops` enumerates the same units from deck.html to find node k.
import { randomBytes } from "node:crypto";

import * as cheerio from "cheerio";

export const SLIDE_ID_ATTR = "data-slide-id";
export const NODE_ID_ATTR = "data-node-id";
export const SLIDE_ID_RE = /^[0-9a-f]{8}$/;
export const NODE_ID_RE = /^n-([0-9a-f]{8})-(\d+)$/;
const NO_UNITS = "script,style,svg,canvas,noscript,template,textarea,select,iframe,math";

/** Mint an id that is not in `taken`, and add it there. */
export function mintSlideId(taken, random = () => randomBytes(4).toString("hex")) {
  for (;;) {
    const id = random();
    if (SLIDE_ID_RE.test(id) && !taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/**
 * Give every `.slide` without a valid, unique `data-slide-id` a fresh one. Slides that already
 * have one keep it, so this is idempotent; the second of two slides sharing an id (a slide copied
 * by hand) gets a new one. Only the attribute changes, so the deck renders exactly as before.
 * @param {string} html
 * @param {{ random?: () => string }} [options]
 */
export function stampSlideIds(html, { random } = {}) {
  const $ = cheerio.load(html);
  const slides = $(".slide").toArray();
  const taken = new Set();
  const needs = [];
  for (const element of slides) {
    const id = $(element).attr(SLIDE_ID_ATTR) ?? "";
    if (SLIDE_ID_RE.test(id) && !taken.has(id)) taken.add(id);
    else needs.push(element);
  }
  for (const element of needs) $(element).attr(SLIDE_ID_ATTR, mintSlideId(taken, random));
  return { html: needs.length ? $.html() : html, stamped: needs.length, slides: slides.length };
}

/** `node` holds non-whitespace text itself, not only through its children. */
function holdsText(node) {
  return (node.children ?? []).some((child) => child.type === "text" && child.data.trim());
}

/**
 * The text units of one slide, in document order. Works on a cheerio node or a DOM element, so
 * the review build and apply-ops enumerate identically.
 * @param {import("cheerio").CheerioAPI} $
 * @param {any} slide
 */
export function textUnits($, slide) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (child.type !== "tag") continue;
      if ($(child).is(NO_UNITS)) continue;
      if (holdsText(child)) out.push(child);
      else walk(child);
    }
  };
  walk(slide);
  return out;
}

export function nodeIdFor(slideId, k) {
  return `n-${slideId}-${k}`;
}

/**
 * A unit's text as the reader sees it: whitespace runs collapse to one space, `<br>` is a line
 * break, and each line is trimmed. The review runtime computes the same thing in the browser.
 * @param {any} node
 */
export function unitText(node) {
  let text = "";
  const walk = (current) => {
    for (const child of current.children ?? []) {
      if (child.type === "text") text += child.data.replace(/\s+/g, " ");
      else if (child.type === "tag" && child.name === "br") text += "\n";
      else if (child.type === "tag" && !["script", "style"].includes(child.name)) walk(child);
    }
  };
  walk(node);
  return text
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
}
