import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import {
  DECK_HTML,
  deckHtmlFor,
  isHostedDeck,
  readDeckConfig,
  resolveDeckDesign,
  themeTopUpFields,
  topUpTheme,
} from "./deck-config.js";
import { syncChartScript, syncSplitDeckCharts } from "./charts.js";
import { CLI_BIN, DECK_COMMAND } from "./identity.js";
import { lintReport } from "./lint.js";
import { MOTION_CSS, normalizeMotion } from "./motion.js";
import { addReviewTools } from "./review-tools.js";
import { buildSplitDeck, isSplitDeck } from "./slide-files.js";
import { stampSlideIds } from "./slide-ids.js";

// Slides are fixed 1280x720 frames, and the review frame beside the conversation panel is
// narrower at most window sizes. A deck that centres its slides then clips both edges with no way
// to scroll to the left one, so the review build zooms each top-level slide (and each add bar's
// width) down to fit the frame. `zoom` shrinks the layout box too, so nothing overflows, and it
// leaves the deck's DOM unchanged. The script sits in <head> so no body child selector shifts.
const REVIEW_FIT_SCRIPT = `<script data-ls-review-fit>
(function () {
  var root = document.documentElement;
  function fit() {
    var scale = Math.min(1, (root.clientWidth - 32) / 1280, (root.clientHeight - 64) / 720);
    root.style.setProperty("--ls-fit", String(Math.max(0.05, scale)));
  }
  fit();
  addEventListener("resize", fit);
  addEventListener("DOMContentLoaded", fit);
  if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(root);
})();
</script>`;

// The motion layer rides along so a deck whose theme predates it still shows its finished slides
// (motion.js); `deck present` drops this block with the rest of the review chrome.
const ADD_SLIDE_STYLE = `<style>${MOTION_CSS}
.slide:not(.slide .slide){zoom:var(--ls-fit,1)}
.ls-add-slide{margin:0 auto calc(28px * var(--ls-fit,1));width:calc(1280px * var(--ls-fit,1));max-width:calc(100vw - 32px);box-sizing:border-box;border:2px dashed var(--accent,#2563eb);border-radius:10px;color:var(--accent,#2563eb);font:600 15px/1 var(--font-sans,system-ui,sans-serif);padding:18px;text-align:center;cursor:pointer;background:color-mix(in srgb,var(--accent,#2563eb) 5%,transparent)}
.ls-notes{margin:0 auto calc(12px * var(--ls-fit,1));width:calc(1280px * var(--ls-fit,1));max-width:calc(100vw - 32px);box-sizing:border-box;border:1px solid color-mix(in srgb,var(--text,#1f2937) 16%,transparent);border-radius:10px;background:var(--slide-bg,#fff);color:var(--text,#1f2937);font:400 17px/1.5 var(--font-sans,system-ui,sans-serif)}
.ls-notes>summary{cursor:pointer;padding:10px 16px;font-weight:600;font-size:14px;letter-spacing:.02em;color:color-mix(in srgb,var(--text,#1f2937) 70%,transparent)}
.ls-notes-body{padding:0 20px 14px;border-top:1px solid color-mix(in srgb,var(--text,#1f2937) 10%,transparent)}
.ls-notes-body>:first-child{margin-top:12px}
.ls-notes-body p,.ls-notes-body ul,.ls-notes-body ol{margin:0 0 .6em}
.ls-notes-body ul,.ls-notes-body ol{padding-left:1.3em}
.ls-notes-empty{margin-top:12px;font-style:italic;opacity:.7}
@media print{.ls-add-slide,.ls-notes{display:none!important}}
</style>`;

/**
 * A slide's speaker notes, in the convention `deck present` reads: a `.speaker-notes` element
 * inside the slide, or the element right after it.
 * @param {cheerio.CheerioAPI} $
 * @param {cheerio.Cheerio<any>} slideEl
 */
export function speakerNotesFor($, slideEl) {
  const inside = slideEl.find(".speaker-notes").first();
  if (inside.length > 0) return inside;
  const next = slideEl.next();
  return next.is(".speaker-notes") ? next : null;
}

/**
 * Takes an HTML string for a deck and returns a new HTML string with, after each slide div, a
 * collapsed copy of its speaker notes and a dashed "+ Add a slide here" bar, plus injected styles.
 *
 * The injected bars carry a data-add-after attribute equal to the slide's
 * data-slide-index (or its document-order position when that attribute is absent), and a
 * matching `add-after-N` id so an annotation's selector names the bar rather than its position.
 * The notes panel carries `notes-N` and `data-notes-for="N"` the same way, so a comment on the
 * notes maps back to its slide.
 * Slides with a `data-slide-id` also get the slide toolbar and text-edit stamps (review-tools.js).
 * `deckDir` is the deck folder, whose deck.json motion setting the toolbar's motion controls read.
 * `viewOnly` builds the page the hosting app shows to someone who cannot edit: the same frame and
 * notes panels, but no slide toolbars, text-edit stamps or add bars. A hosted deck has no folder,
 * so an editor's build takes the deck's motion setting as `motion` and each slide's hash in
 * `slideHashes` (slide id to hash): the toolbar sends the hash of a slide as the page showed it
 * with the change, so a slide that changed since is refused.
 * The local page of a folder the app holds is built view-only too, so the folder is never edited.
 * @param {string} html
 * @param {{ deckDir?: string, viewOnly?: boolean, motion?: ReturnType<typeof normalizeMotion>, slideHashes?: Map<string, string> }} [options]
 */
export function buildReviewHtml(html, { deckDir, viewOnly = false, motion, slideHashes } = {}) {
  viewOnly ||= Boolean(deckDir) && isHostedDeck(/** @type {string} */ (deckDir));
  const $ = cheerio.load(html);

  // Inject the style block once, before the first .slide (or into <head> if present).
  if ($("head").length > 0) {
    $("head").append(ADD_SLIDE_STYLE + REVIEW_FIT_SCRIPT);
  } else {
    $("body").prepend(ADD_SLIDE_STYLE + REVIEW_FIT_SCRIPT);
  }

  const slides = $(".slide").toArray();

  slides.forEach((slideElement, documentIndex) => {
    const slideEl = $(slideElement);
    const slideIndex =
      slideElement.attribs["data-slide-index"] != null
        ? Number(slideElement.attribs["data-slide-index"])
        : documentIndex + 1;

    // A comment on the notes or the add bar names the slide by id too (the SDK's slideTargetOf), so
    // it stays with the slide when the Edit page moves it before the round is sent.
    const slideId = slideElement.attribs["data-slide-id"];
    const hash = slideId ? slideHashes?.get(slideId) : undefined;
    if (hash) slideEl.attr("data-ls-hash", hash);
    const owner = (part) => (slideId ? ` data-ls-slide="${slideId}" data-ls-part="${part}"` : "");
    const addZone = viewOnly
      ? ""
      : `<div class="ls-add-slide" id="add-after-${slideIndex}" data-add-after="${slideIndex}"${owner("add-after")}>+ Add a slide here</div>`;
    const notes = speakerNotesFor($, slideEl);
    const notesHtml = notes ? (notes.html() ?? "").trim() : "";
    const body = notesHtml || '<p class="ls-notes-empty">No speaker notes yet</p>';
    const notesPanel = `<details class="ls-notes" id="notes-${slideIndex}" data-notes-for="${slideIndex}"${owner("notes")}><summary>Speaker notes</summary><div class="ls-notes-body">${body}</div></details>`;
    // A sibling notes element stays where it is (hidden by the pack), so the panel goes after it.
    const anchor = notes && slideEl.find(".speaker-notes").length === 0 ? notes : slideEl;
    anchor.after(notesPanel + addZone);
  });
  if (!viewOnly) addReviewTools($, { motion: motion ?? deckMotion(deckDir) });

  return $.html();
}

/** deck.json's motion setting; a loose file, or a deck.json that does not read, has the defaults. */
function deckMotion(deckDir) {
  try {
    if (deckDir) return readDeckConfig(deckDir).config.motion;
  } catch {
    // The review still builds; its motion controls show the defaults.
  }
  return normalizeMotion(undefined, "deck.json");
}

export function reviewPathFor(deckPath) {
  const absoluteDeckPath = resolve(deckPath);
  const reviewBasename = basename(absoluteDeckPath).replace(/\.html$/, "") + ".review.html";
  return join(dirname(absoluteDeckPath), reviewBasename);
}

/**
 * Reads the deck, writes a `<name>.review.html` next to it, and returns the output path
 * plus the command that opens it for review.
 * @returns {Promise<Record<string, any>>}
 */
export async function runReview(args) {
  const [deckPath] = args;
  if (!deckPath) {
    throw new AxiError("review needs a deck folder or file", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} review <deck-dir|deck.html>\``,
    ]);
  }

  const absoluteDeckPath = deckHtmlFor(deckPath);
  // A split deck builds deck.html and the review file from its slide files, whose names are the ids.
  if (basename(absoluteDeckPath) === DECK_HTML && isSplitDeck(dirname(absoluteDeckPath))) {
    const chartJs = syncSplitDeckCharts(dirname(absoluteDeckPath));
    const built = buildSplitDeck(dirname(absoluteDeckPath), { review: "always" });
    const theme = topUpTheme(dirname(absoluteDeckPath), built.html);
    const principles = principlesSummary(absoluteDeckPath, built.html);
    return {
      review: /** @type {string} */ (built.review),
      open: `${CLI_BIN} ${built.review}`,
      poll: `${DECK_COMMAND} poll ${dirname(absoluteDeckPath)}`,
      split: true,
      ...(built.orphans ? { orphans: built.orphans } : {}),
      ...(chartJs ? { chart_js: chartJs } : {}),
      ...themeTopUpFields(theme),
      ...(principles ? { principles } : {}),
    };
  }
  // Slide operations and text edits name slides by data-slide-id, so deck.html must carry the
  // same ids as the review build. Stamping only adds the attribute where it is missing.
  const read = readFileSync(absoluteDeckPath, "utf8");
  const stamp = stampSlideIds(read);
  const { stamped } = stamp;
  // A deck folder's Chart.js tag follows its slides; a loose HTML file is left as it is.
  const { html, change: chartJs } =
    basename(absoluteDeckPath) === DECK_HTML ? syncChartScript(stamp.html) : { html: stamp.html, change: null };
  if (html !== read) writeFileSync(absoluteDeckPath, html, "utf8");
  const reviewPath = reviewPathFor(absoluteDeckPath);
  writeFileSync(reviewPath, buildReviewHtml(html, { deckDir: dirname(absoluteDeckPath) }), "utf8");
  const theme = basename(absoluteDeckPath) === DECK_HTML ? topUpTheme(dirname(absoluteDeckPath), html) : null;

  const principles = principlesSummary(absoluteDeckPath, html);
  return {
    review: reviewPath,
    open: `${CLI_BIN} ${reviewPath}`,
    // A deck folder's review is polled through `deck poll`; a loose review file has no rounds folder.
    ...(basename(absoluteDeckPath) === DECK_HTML ? { poll: `${DECK_COMMAND} poll ${dirname(absoluteDeckPath)}` } : {}),
    ...(stamped ? { slide_ids_stamped: stamped } : {}),
    ...(chartJs ? { chart_js: chartJs } : {}),
    ...(theme ? themeTopUpFields(theme) : {}),
    ...(principles ? { principles } : {}),
  };
}

/**
 * One line on how the deck stands against its pack's principles, when anything is off, so each
 * review round shows it. Best effort: a deck whose design cannot resolve still gets its review.
 */
function principlesSummary(deckFile, html) {
  try {
    const design = resolveDeckDesign(dirname(deckFile));
    const { errors, warnings } = lintReport(design, html);
    if (errors + warnings === 0) return null;
    const counts = [
      errors ? `${errors} error${errors === 1 ? "" : "s"}` : "",
      warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}` : "",
    ]
      .filter(Boolean)
      .join(" and ");
    return `${counts} against the ${design.pack.title} design principles; run \`${DECK_COMMAND} lint ${dirname(deckFile)}\``;
  } catch {
    return null;
  }
}

/** `deck stamp-ids`: give every slide a data-slide-id, writing deck.html only when one was missing. */
export function runStampIds(args) {
  const [deckPath] = args;
  const absoluteDeckPath = deckHtmlFor(deckPath);
  // A split deck's ids are its slide file names; the build stamps them.
  if (basename(absoluteDeckPath) === DECK_HTML && isSplitDeck(dirname(absoluteDeckPath))) {
    const built = buildSplitDeck(dirname(absoluteDeckPath));
    return { deck: absoluteDeckPath, slides: built.slides, stamped: 0, split: true };
  }
  const { html, stamped, slides } = stampSlideIds(readFileSync(absoluteDeckPath, "utf8"));
  if (stamped) writeFileSync(absoluteDeckPath, html, "utf8");
  return { deck: absoluteDeckPath, slides, stamped };
}
