// Chart.js, loaded by a deck only while one of its slides has a chart. `deck new` writes no
// Chart.js tag; `deck apply`, `deck apply-ops`, `deck build` and `deck review` add one pinned tag
// to the deck's <head> when a slide gains a chart and drop it when the last chart goes, so a deck
// with no chart makes no request for it (the export and the offline present file included).
//
// Only the tag this app writes is managed: the pinned URL below, and the unpinned
// cdn.jsdelivr.net/npm/chart.js that decks were scaffolded with before. A deck that loads Chart.js
// any other way (a vendored copy, another CDN) keeps its own tag, and none is added beside it.
import * as cheerio from "cheerio";

import { assembleSplitDeck, commitSplitDeck, isRetryableConflict, readSplitSource } from "./slide-files.js";

export const CHART_JS_VERSION = "4.5.1";
export const CHART_JS_URL = `https://cdn.jsdelivr.net/npm/chart.js@${CHART_JS_VERSION}/dist/chart.umd.min.js`;

const MANAGED_TAG =
  /[ \t]*<script\s+src="https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js(?:@[\w.-]+\/dist\/chart\.umd(?:\.min)?\.js)?"\s*>\s*<\/script>[ \t]*\r?\n?/gi;
const OTHER_CHART_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["'][^"']*chart(?:\.umd)?(?:\.min)?\.js[^"']*["']/i;
const THEME_LINK = /<link\b[^>]*\bhref=["']theme\/theme\.css["'][^>]*>/i;

/** Whether any slide draws a chart: a canvas or chart container in a slide, or a Chart.js call. */
export function deckHasCharts(html) {
  const $ = cheerio.load(html);
  if ($(".slide canvas, .slide .chart-container").length > 0) return true;
  return $("script:not([src])")
    .toArray()
    .some((element) => /\bnew\s+Chart\s*\(/.test($(element).text()));
}

/** Whether a slide draws a chart while nothing in the deck loads Chart.js (a hand edit not yet reviewed). */
export function chartJsMissing(html) {
  return deckHasCharts(html) && !(html.match(MANAGED_TAG) ?? []).length && !OTHER_CHART_SCRIPT.test(html);
}

/**
 * The deck with its managed Chart.js tag in step with its slides, and what changed: "added",
 * "pinned" (an unpinned tag now names the pinned version), "removed" or null. Everything else in
 * the document keeps its bytes.
 * @param {string} html
 * @returns {{ html: string, change: "added" | "pinned" | "removed" | null }}
 */
export function syncChartScript(html) {
  const wanted = deckHasCharts(html);
  const tags = html.match(MANAGED_TAG) ?? [];
  const pinned = (tag) => tag.includes(`"${CHART_JS_URL}"`);
  if (wanted && tags.length === 1 && pinned(tags[0])) return { html, change: null };
  if (!wanted && tags.length === 0) return { html, change: null };

  const others = OTHER_CHART_SCRIPT.test(html.replace(MANAGED_TAG, ""));
  let kept = false;
  const out = html.replace(MANAGED_TAG, (tag) => {
    if (!wanted || others || kept) return "";
    kept = true;
    return tag.replace(/src="[^"]*"/, `src="${CHART_JS_URL}"`);
  });
  if (!wanted) return { html: out, change: "removed" };
  // An unpinned tag now names the pinned version (and a second copy of the tag is gone).
  if (kept) return { html: out, change: "pinned" };
  if (others) return { html: out, change: tags.length ? "removed" : null };
  const tag = `<script src="${CHART_JS_URL}"></script>\n`;
  if (THEME_LINK.test(out)) return { html: out.replace(THEME_LINK, (link) => `${tag}${link}`), change: "added" };
  if (/<\/head>/i.test(out)) return { html: out.replace(/<\/head>/i, `${tag}</head>`), change: "added" };
  return { html: out, change: null };
}

/**
 * Bring a split deck's shell in step with its slides (`syncChartScript`), writing only the shell
 * through `commitSplitDeck`. Returns the change, or null when there was none.
 * @param {string} deckDir
 */
export function syncSplitDeckCharts(deckDir) {
  for (let attempt = 1; ; attempt++) {
    const source = readSplitSource(deckDir);
    const { html, change } = syncChartScript(assembleSplitDeck(source, { form: "edit" }));
    if (!change) return null;
    try {
      commitSplitDeck(deckDir, source, html);
      return change;
    } catch (error) {
      if (!isRetryableConflict(error) || attempt >= 5) throw error;
    }
  }
}
