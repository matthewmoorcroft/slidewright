// The hosting app's pages that are not the Edit page: the library of decks a person can see, the
// page that says something went wrong, one slide as a document of its own, and the presentation.
// (The Edit page is review-page.js, the local app's own chrome.) Nothing here reads a store or a
// caller; the server decides what a person may see and passes it in, so every page is a pure
// function of what it is given.
//
// Two rules hold on every page:
//   - Whatever a person or a deck wrote reaches the page through `esc`, never as markup.
//   - A deck's own markup and scripts run only inside a frame sandboxed without allow-same-origin
//     (the same opaque origin the local app gives the artifact and Present), so a deck cannot
//     call this app as the person looking at it.
import * as cheerio from "cheerio";

import { appBarStartHtml } from "../app-nav.js";
import { APP_MARK_SVG, APP_NAME } from "../identity.js";
import { decoratePresent } from "../present.js";

/** The message page's policy: styles inline, no script, no frames, no forms. */
export const PAGE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** A slide's own document and every deck file: the artifact policy, so a top-level visit stays opaque. */
export const SLIDE_CONTENT_SECURITY_POLICY = "sandbox allow-scripts";
/** The slide document is also refused outside this app's own pages. */
export const SLIDE_FRAME_POLICY = `${SLIDE_CONTENT_SECURITY_POLICY}; frame-ancestors 'self'`;
/** The presentation: it opens the presenter window, as the local Present does. */
export const PRESENT_CONTENT_SECURITY_POLICY = "sandbox allow-scripts allow-popups";
/** The iframe attribute that matches `SLIDE_CONTENT_SECURITY_POLICY`; never add allow-same-origin. */
export const FRAME_SANDBOX = "allow-scripts";

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text safe in element content and in a quoted attribute. */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** A deck's address, with its id as one path segment. */
export const deckUrl = (id) => `/deck/${encodeURIComponent(id)}`;

const ACCESS_WORDS = { CAN_VIEW: "Can view", CAN_EDIT: "Can edit", CAN_MANAGE: "Can manage" };

/** The library's policy: this app's own styles and one script, frames only from this app, no forms. */
export const LIBRARY_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "img-src data:",
  "frame-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** The library's script: scale each thumbnail to its card, and filter the cards by the search box. */
export const LIBRARY_SCRIPT = `(() => {
  const cards = [...document.querySelectorAll(".deck-card")];
  const scale = new ResizeObserver((entries) => {
    for (const entry of entries) entry.target.style.setProperty("--thumb-scale", String(entry.target.clientWidth / 1280));
  });
  for (const thumb of document.querySelectorAll(".deck-thumb")) scale.observe(thumb);
  const search = document.getElementById("search");
  const count = document.getElementById("deckCount");
  const empty = document.getElementById("empty");
  function filter() {
    const words = search.value.toLowerCase().split(/\\s+/).filter(Boolean);
    let shown = 0;
    for (const card of cards) {
      const match = words.every((word) => card.dataset.search.includes(word));
      card.hidden = !match;
      if (match) shown += 1;
    }
    count.textContent = shown + " of " + cards.length + " deck" + (cards.length === 1 ? "" : "s");
    empty.hidden = shown > 0 || cards.length === 0;
  }
  search.addEventListener("input", filter);
  filter();
})();`;

/** An ISO time as the page shows it: UTC, to the minute, with the exact value kept for tools. */
function timeTag(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return `<span>${esc(iso)}</span>`;
  const text = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `<time datetime="${esc(date.toISOString())}">${esc(text)}</time>`;
}

/**
 * The library: every deck the person can see, as the local library shows its decks (the same
 * cards, thumbnails and top bar), each opening the Edit page.
 * @param {{ you: string, decks: { id: string, title: string, owner: string, access: string, slides: number, version: number, published_at: string, open_comments: number }[] }} view
 */
export function libraryPage({ you, decks }) {
  const cards = decks
    .map((deck) => {
      const open = `${deckUrl(deck.id)}/edit`;
      const search = `${deck.title} ${deck.owner}`.toLowerCase();
      const thumb =
        deck.slides > 0
          ? `<iframe title="First slide of ${esc(deck.title)}" src="${esc(deckUrl(deck.id))}/slides/1" sandbox="${FRAME_SANDBOX}" loading="lazy" tabindex="-1" aria-hidden="true"></iframe>`
          : `<span class="deck-thumb-empty">No slides yet</span>`;
      return `<article class="deck-card" data-deck-id="${esc(deck.id)}" data-search="${esc(search)}">
<div class="deck-thumb">${thumb}</div>
<div class="deck-body">
<h2 class="deck-title">${esc(deck.title)}</h2>
<p class="deck-meta"><span>${esc(deck.slides)} slide${deck.slides === 1 ? "" : "s"}</span><span class="deck-pack">${esc(ACCESS_WORDS[deck.access] ?? deck.access)}</span><span>v${esc(deck.version)}, ${timeTag(deck.published_at)}</span></p>
<p class="deck-path">${esc(deck.owner)}, ${esc(deck.open_comments)} open comment${deck.open_comments === 1 ? "" : "s"}</p>
<div class="deck-actions"><a class="button" href="${esc(open)}">Open</a><a class="deck-action" href="${esc(deckUrl(deck.id))}/present">Present</a></div>
</div>
</article>`;
    })
    .join("\n");
  const empty = decks.length
    ? `<div class="library-empty" id="empty" hidden><h2>No matching decks</h2><p>Try another word, or clear the search.</p></div>`
    : `<div class="library-empty" id="empty"><h2>No decks yet</h2><p>Decks shared with you appear here.</p></div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Library · ${esc(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
</head>
<body class="lavish library">
<div class="bar">${appBarStartHtml({ active: "library", localOnly: ["designs"], presentWindow: false })}<div class="spacer" aria-hidden="true"></div><span class="library-count">Signed in as ${esc(you)}</span></div>
<main class="library-main">
<div class="library-tools"><input class="library-search" id="search" type="search" placeholder="Search decks" aria-label="Search decks" autocomplete="off"><span class="library-count" id="deckCount" role="status" aria-live="polite"></span></div>
<div class="library-grid" id="decks">
${cards}
</div>
${empty}
</main>
<script src="/hosted-library.js"></script>
</body>
</html>
`;
}

const MESSAGE_STYLE = `
:root { color-scheme: light dark; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 640px; margin: 0 auto; padding: 48px 20px; }
h1 { font-size: 24px; margin: 0 0 8px; }
`;

/** A page that says something went wrong, with a way back. */
export function messagePage({ title, message, back = { href: "/", label: "All decks" } }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${MESSAGE_STYLE}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="${esc(back.href)}">${esc(back.label)}</a></p></main></body></html>
`;
}

/**
 * One slide as a document of its own: the deck's head (styles, scripts, fonts) and only that
 * slide, at its full 1280 by 720 size. Files resolve against this deck's own file route.
 * @param {string} html the deck's deck.html
 * @param {number} number 1-based slide number
 * @param {string} deckId
 * @param {string} [filesBase] where the slide's relative files are served, by default the deck's
 *   current files; a past version names its own folder so its slide shows as it was
 * @returns {string | null} null when the deck has no such slide
 */
export function slideDocument(html, number, deckId, filesBase = `${deckUrl(deckId)}/files/`) {
  const $ = cheerio.load(html);
  const all = $(".slide").toArray();
  const chosen = all[number - 1];
  if (!chosen) return null;
  const keep = new Set([chosen, ...$(chosen).parents().toArray(), ...$(chosen).find(".slide").toArray()]);
  for (const slide of all) if (!keep.has(slide)) $(slide).remove();
  $(".speaker-notes, .ls-add-slide, .ls-notes").remove();
  $('script[src^="/sdk.js"], script[data-ls-review-fit]').remove();
  pointFilesAt($, filesBase);
  $("head").append(
    `<style data-hosted-frame>html, body { margin: 0 !important; padding: 0 !important; width: 1280px; height: 720px; overflow: hidden !important; display: block !important; } .slide { margin: 0 !important; }</style>`,
  );
  return $.html();
}

/** The deck's presentation, its files served beside it by this app. */
export function presentDocument(html, deckId) {
  const $ = cheerio.load(html);
  $('script[src^="/sdk.js"]').remove();
  // No base tag: the presentation moves its own `#N` hash, which a base would resolve against the
  // files folder and leave the page at an address that no longer shows the deck. Its relative
  // files resolve against `/deck/<id>/present/`, which serves them.
  $("base").remove();
  const counts = decoratePresent($, { leave: { url: deckUrl(deckId), label: "Exit" } });
  return counts.slides === 0 ? null : $.html();
}

/** A deck's relative file references name its published files, whatever address the page has. */
function pointFilesAt($, filesBase) {
  $("base").remove();
  $("head").prepend(`<base href="${esc(filesBase)}">`);
}
