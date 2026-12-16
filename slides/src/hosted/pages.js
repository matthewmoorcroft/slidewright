// The hosting app's documents, as strings: one slide as a document of its own (the frame a deck
// is shown in), the presentation, and the small page that says a request failed. Nothing here
// reads a store or a caller; the server decides what a person may see and passes it in, so every
// document is a pure function of what it is given.
//
// Two rules hold on every document:
//   - Whatever a person or a deck wrote reaches the page through `esc`, never as markup.
//   - A deck's own markup and scripts run only in a document answered with a `sandbox` policy
//     without allow-same-origin (the same opaque origin the local app gives the artifact and
//     Present), so a deck cannot call this app as the person looking at it. The message page
//     carries no script.
import * as cheerio from "cheerio";

import { decoratePresent } from "../present.js";

/** The message page's policy: styles inline, no script, no frames, no forms. */
export const PAGE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** A slide's own document and every deck file: the artifact policy, so a top-level visit stays opaque. */
export const SLIDE_CONTENT_SECURITY_POLICY = "sandbox allow-scripts";
/** The slide document may be framed only by this app, never by another site. */
export const SLIDE_FRAME_POLICY = `${SLIDE_CONTENT_SECURITY_POLICY}; frame-ancestors 'self'`;
/** The presentation: it opens the presenter window, as the local Present does. */
export const PRESENT_CONTENT_SECURITY_POLICY = "sandbox allow-scripts allow-popups";

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text safe in element content and in a quoted attribute. */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** A deck's address, with its id as one path segment. */
export const deckUrl = (id) => `/deck/${encodeURIComponent(id)}`;

const STYLE = `
:root { color-scheme: light dark; --bg: #fafafa; --fg: #1d2125; }
@media (prefers-color-scheme: dark) { :root { --bg: #15181c; --fg: #e8eaed; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 640px; margin: 0 auto; padding: 24px 20px 64px; }
h1 { font-size: 24px; margin: 0 0 4px; }
`;

/** @param {{ title: string, body: string }} page */
export function layout({ title, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>
`;
}

/** A page that says something went wrong. */
export function messagePage({ title, message }) {
  return layout({ title, body: `<h1>${esc(title)}</h1><p>${esc(message)}</p>` });
}

/**
 * One slide as a document of its own: the deck's head (styles, scripts, fonts) and only that
 * slide, at its full 1280 by 720 size. Files resolve against this deck's own file route.
 * @param {string} html the deck's deck.html
 * @param {number} number 1-based slide number
 * @param {string} deckId
 * @returns {string | null} null when the deck has no such slide
 */
export function slideDocument(html, number, deckId) {
  const $ = cheerio.load(html);
  const all = $(".slide").toArray();
  const chosen = all[number - 1];
  if (!chosen) return null;
  const keep = new Set([chosen, ...$(chosen).parents().toArray(), ...$(chosen).find(".slide").toArray()]);
  for (const slide of all) if (!keep.has(slide)) $(slide).remove();
  $(".speaker-notes, .ls-add-slide, .ls-notes").remove();
  $('script[src^="/sdk.js"], script[data-ls-review-fit]').remove();
  pointFilesAtDeck($, deckId);
  $("head").append(
    `<style data-hosted-frame>html, body { margin: 0 !important; padding: 0 !important; width: 1280px; height: 720px; overflow: hidden !important; display: block !important; } .slide { margin: 0 !important; }</style>`,
  );
  return $.html();
}

/** The deck's presentation, its files served beside it by this app. */
export function presentDocument(html) {
  const $ = cheerio.load(html);
  $('script[src^="/sdk.js"]').remove();
  // No base tag: the presentation moves its own `#N` hash, which a base would resolve against the
  // files folder and leave the page at an address that no longer shows the deck. Its relative
  // files resolve against `/deck/<id>/present/`, which serves them.
  $("base").remove();
  const counts = decoratePresent($);
  return counts.slides === 0 ? null : $.html();
}

/** A deck's relative file references name its published files, whatever address the page has. */
function pointFilesAtDeck($, deckId) {
  $("base").remove();
  $("head").prepend(`<base href="${esc(deckUrl(deckId))}/files/">`);
}
