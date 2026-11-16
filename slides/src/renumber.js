import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { DECK_HTML, deckHtmlFor } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { buildSplitDeck, isSplitDeck, renumberSlideFiles } from "./slide-files.js";

/**
 * Renumber every `.slide` to slide-1..N in document order AND re-sync each per-slide
 * `<style>` block's `#slide-…` selectors to the slide it targets.
 *
 * Why the re-sync matters: authored decks scope bespoke CSS by slide id (e.g. `#slide-7 .flow`),
 * and the per-slide `<style>` sits immediately BEFORE the slide it styles. If you renumber the
 * `.slide` ids without rewriting those selectors, every bespoke layout silently points at the
 * wrong slide and collapses. So after assigning new ids, we walk the body in order and rewrite
 * each `<style>`'s `#slide-…` references to the id of the next `.slide` sibling. A shared block
 * that names several slides is remapped from each slide's old id to its new one instead, and so
 * is a one-slide block that names a slide other than the next one, when exactly one slide had
 * that id: a block written after its slide keeps styling that slide, never the one after it.
 *
 * Returns the rewritten HTML and a small summary.
 */
export function renumberDeck(html) {
  const $ = cheerio.load(html);
  const slides = $(".slide");
  /** @type {Map<string, string>} old id -> new id, for style blocks that name several slides */
  const renamed = new Map();
  /** @type {Map<string, number>} how many slides had each old id */
  const held = new Map();
  /** @type {Map<any, string | undefined>} each slide's id before renumbering */
  const oldIds = new Map();
  slides.each((i, el) => {
    const id = `slide-${i + 1}`;
    const previous = $(el).attr("id");
    oldIds.set(el, previous);
    if (previous) held.set(previous, (held.get(previous) ?? 0) + 1);
    if (previous && !renamed.has(previous)) renamed.set(previous, id);
    $(el).attr("id", id);
    $(el).attr("data-slide-index", String(i + 1));
  });
  // Re-sync per-slide <style> scopes: a block that names one slide targets the NEXT .slide
  // sibling; a block that names several (a shared block) is remapped slide by slide instead.
  let resynced = 0;
  const kids = $("body").children().toArray();
  for (let i = 0; i < kids.length; i++) {
    if (kids[i].tagName !== "style") continue;
    const css = $(kids[i]).text();
    const named = new Set(css.match(/#slide-[\w-]+/g) ?? []);
    if (named.size === 0) continue;
    let rewritten;
    if (named.size > 1) {
      rewritten = css.replace(/#(slide-[\w-]+)/g, (whole, id) => (renamed.has(id) ? `#${renamed.get(id)}` : whole));
    } else {
      let next = null;
      for (let j = i + 1; j < kids.length; j++) {
        if ($(kids[j]).hasClass("slide")) {
          next = kids[j];
          break;
        }
      }
      const [name] = [...named].map((selector) => selector.slice(1));
      // The next slide's own block, or one for a new slide whose id is temporary: it follows the
      // next slide. A block naming another slide that exists stays with that slide.
      const target =
        next && (oldIds.get(next) === name || held.get(name) !== 1) ? $(next).attr("id") : renamed.get(name);
      if (!target) continue;
      rewritten = css.replace(/#slide-[\w-]+/g, `#${target}`);
    }
    if (rewritten !== css) {
      $(kids[i]).text(rewritten);
      resynced++;
    }
  }
  return { html: $.html(), slideCount: slides.length, stylesResynced: resynced };
}

export function runRenumber(args) {
  const deckPath = args[0];
  if (!deckPath) {
    throw new AxiError("renumber needs a deck file", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} renumber <deck.html>\``,
    ]);
  }
  const abs = deckHtmlFor(deckPath);
  // A split deck is numbered by its build; renumbering only tidies stale ids in the slide files.
  if (path.basename(abs) === DECK_HTML && isSplitDeck(path.dirname(abs))) {
    const { slides, files_rewritten } = renumberSlideFiles(path.dirname(abs));
    buildSplitDeck(path.dirname(abs));
    return { deck: abs, slides, files_rewritten };
  }
  const { html, slideCount, stylesResynced } = renumberDeck(readFileSync(abs, "utf8"));
  writeFileSync(abs, html);
  return { deck: abs, slides: slideCount, styles_resynced: stylesResynced };
}
