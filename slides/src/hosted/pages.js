// The hosting app's browser pages, as strings: the list of decks, a deck with its comments, one
// slide as a document of its own, and the presentation. Nothing here reads a store or a caller;
// the server decides what a person may see and passes it in, so every page is a pure function of
// what it is given.
//
// Two rules hold on every page:
//   - Whatever a person or a deck wrote reaches the page through `esc`, never as markup.
//   - A deck's own markup and scripts run only inside a frame sandboxed without allow-same-origin
//     (the same opaque origin the local app gives the artifact and Present), so a deck cannot
//     call this app as the person looking at it. The pages themselves carry no script.
import * as cheerio from "cheerio";

import { COMMENT_LIMITS } from "./comments.js";
import { decoratePresent } from "../present.js";

/** The page documents' policy: styles inline, no script, frames only from this app, forms only to it. */
export const PAGE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-src 'self'",
  "form-action 'self'",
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

/** An ISO time as the page shows it: UTC, to the minute, with the exact value kept for tools. */
function timeTag(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return `<span>${esc(iso)}</span>`;
  const text = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `<time datetime="${esc(date.toISOString())}">${esc(text)}</time>`;
}

const STYLE = `
:root { color-scheme: light dark; --bg: #fafafa; --card: #fff; --fg: #1d2125; --muted: #5e6670; --line: #d5d9de; --accent: #1f5fbf; --flag: #9a5b00; --flag-bg: #fff4e0; --done: #2f7d32; }
@media (prefers-color-scheme: dark) { :root { --bg: #15181c; --card: #1d2126; --fg: #e8eaed; --muted: #a2a9b2; --line: #343a41; --accent: #7fb0ff; --flag: #f0b45c; --flag-bg: #332817; --done: #7fcf83; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 24px 20px 64px; }
a { color: var(--accent); }
h1 { font-size: 24px; margin: 0 0 4px; }
h2 { font-size: 18px; margin: 0 0 8px; }
.muted { color: var(--muted); }
.bar { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: baseline; margin-bottom: 20px; }
table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); }
th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; font-size: 13px; color: var(--muted); }
.slide-section { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin: 0 0 20px; }
.frame { box-sizing: content-box; --scale: .5; width: calc(1280px * var(--scale)); height: calc(720px * var(--scale)); max-width: 100%; overflow: hidden; border: 1px solid var(--line); background: #fff; }
@media (min-width: 1060px) { .frame { --scale: .75; } }
.frame iframe { width: 1280px; height: 720px; border: 0; transform: scale(var(--scale)); transform-origin: 0 0; }
.thread { border-top: 1px solid var(--line); padding: 12px 0; }
.thread.resolved { opacity: .8; }
.who { font-weight: 600; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0; }
.reply { margin: 8px 0 0 16px; padding-left: 12px; border-left: 2px solid var(--line); }
.badge { display: inline-block; font-size: 12px; padding: 0 8px; border-radius: 10px; border: 1px solid var(--line); margin-left: 6px; }
.badge.resolved { color: var(--done); border-color: var(--done); }
.flag { background: var(--flag-bg); color: var(--flag); border-radius: 6px; padding: 4px 8px; font-size: 13px; margin: 4px 0; }
form { margin: 8px 0 0; }
textarea { width: 100%; min-height: 64px; font: inherit; padding: 8px; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; }
button { font: inherit; padding: 5px 14px; margin-top: 6px; color: #fff; background: var(--accent); border: 0; border-radius: 6px; cursor: pointer; }
@media (prefers-color-scheme: dark) { button { color: #0b1d36; } }
`;

/** @param {{ title: string, body: string }} page */
export function layout({ title, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>
`;
}

/**
 * The list of decks a person can see.
 * @param {{ you: string, appName: string, decks: { id: string, title: string, owner: string, access: string, version: number, published_at: string, open_comments: number }[] }} view
 */
export function listPage({ you, appName, decks }) {
  const rows = decks
    .map(
      (deck) => `<tr>
<td><a href="${esc(deckUrl(deck.id))}">${esc(deck.title)}</a></td>
<td>${esc(deck.owner)}</td>
<td>${esc(ACCESS_WORDS[deck.access] ?? deck.access)}</td>
<td>v${esc(deck.version)}, ${timeTag(deck.published_at)}</td>
<td>${esc(deck.open_comments)}</td>
</tr>`,
    )
    .join("\n");
  const body = decks.length
    ? `<table><thead><tr><th>Deck</th><th>Owner</th><th>Your access</th><th>Published</th><th>Open comments</th></tr></thead><tbody>
${rows}
</tbody></table>`
    : `<p class="muted">No decks have been shared with you yet.</p>`;
  return layout({
    title: `${appName}: decks for review`,
    body: `<div class="bar"><h1>Decks for review</h1><span class="muted">Signed in as ${esc(you)}</span></div>
${body}`,
  });
}

function threadHtml(deck, thread) {
  const flagged = thread.flagged
    ? `<div class="flag">${
        thread.anchor.state === "deleted"
          ? `This slide has been removed from the deck${thread.anchor.since_version ? ` (since version ${esc(thread.anchor.since_version)})` : ""}.`
          : `This slide has changed since the comment was made${thread.anchor.since_version ? ` (since version ${esc(thread.anchor.since_version)})` : ""}.`
      }</div>`
    : "";
  const replies = thread.replies
    .map(
      (reply) => `<div class="reply" id="${esc(reply.reply_id)}">
<span class="who">${esc(reply.author)}</span> <span class="muted">${timeTag(reply.at)}</span>
<div class="text">${esc(reply.text)}</div></div>`,
    )
    .join("\n");
  const resolution = thread.resolution
    ? `<div class="muted">Resolved by ${esc(thread.resolution.by)} ${timeTag(thread.resolution.at)}${
        thread.resolution.note ? `: ${esc(thread.resolution.note)}` : ""
      }</div>`
    : "";
  const reopened =
    thread.reopened && thread.status === "open"
      ? `<div class="muted">Reopened by ${esc(thread.reopened.by)} ${timeTag(thread.reopened.at)}${
          thread.reopened.note ? `: ${esc(thread.reopened.note)}` : ""
        }</div>`
      : "";
  return `<div class="thread ${esc(thread.status)}" id="${esc(thread.comment_id)}">
<div><span class="who">${esc(thread.author)}</span> <span class="muted">${timeTag(thread.created_at)}, on version ${esc(thread.version)}</span>
<span class="badge ${esc(thread.status)}">${esc(thread.status)}</span></div>
${flagged}
<div class="text">${esc(thread.text)}</div>
${replies}
${resolution}${reopened}
<form method="post" action="${esc(deckUrl(deck.id))}/comments/${esc(encodeURIComponent(thread.comment_id))}/replies">
<label class="muted" for="reply-${esc(thread.comment_id)}">Reply</label>
<textarea id="reply-${esc(thread.comment_id)}" name="text" required maxlength="${COMMENT_LIMITS.maxTextChars}"></textarea>
<button type="submit">Reply</button></form>
</div>`;
}

/**
 * A deck with each slide, its comments and the forms to comment and reply.
 * @param {{ deck: { id: string, title: string, owner: string, version: number, published_at: string },
 *   access: string, slides: { number: number, slide_id: string | null, title: string }[],
 *   threads: any[], truncated: boolean, notice?: string }} view
 */
export function deckPage({ deck, access, slides, threads, truncated, notice }) {
  const base = deckUrl(deck.id);
  const bySlide = new Map();
  const orphans = [];
  const liveIds = new Set(slides.map((slide) => slide.slide_id).filter(Boolean));
  for (const thread of threads) {
    if (liveIds.has(thread.slide_id)) {
      if (!bySlide.has(thread.slide_id)) bySlide.set(thread.slide_id, []);
      bySlide.get(thread.slide_id).push(thread);
    } else {
      orphans.push(thread);
    }
  }
  const open = threads.filter((thread) => thread.status === "open").length;
  const sections = slides
    .map((slide) => {
      const here = (slide.slide_id && bySlide.get(slide.slide_id)) || [];
      const form = slide.slide_id
        ? `<form method="post" action="${esc(base)}/comments">
<label class="muted" for="comment-${slide.number}">Comment on this slide</label>
<textarea id="comment-${slide.number}" name="text" required maxlength="${COMMENT_LIMITS.maxTextChars}"></textarea>
<input type="hidden" name="slide" value="${esc(slide.slide_id)}">
<input type="hidden" name="version" value="${esc(deck.version)}">
<button type="submit">Add comment</button></form>`
        : `<p class="muted">This slide has no slide id, so it cannot be commented on until the owner rebuilds the deck.</p>`;
      return `<section class="slide-section" id="slide-${slide.number}">
<h2>${slide.number}. ${esc(slide.title)}</h2>
<div class="frame"><iframe src="${esc(base)}/slides/${slide.number}" sandbox="${FRAME_SANDBOX}" loading="lazy" title="Slide ${slide.number}: ${esc(slide.title)}"></iframe></div>
${here.map((thread) => threadHtml(deck, thread)).join("\n")}
${form}
</section>`;
    })
    .join("\n");
  const removed = orphans.length
    ? `<section class="slide-section" id="removed-slides"><h2>Comments on slides no longer in the deck</h2>
${orphans.map((thread) => threadHtml(deck, thread)).join("\n")}</section>`
    : "";
  return layout({
    title: deck.title,
    body: `<p><a href="/">All decks</a></p>
<div class="bar"><h1>${esc(deck.title)}</h1>
<span class="muted">Version ${esc(deck.version)}, published ${timeTag(deck.published_at)}</span>
<span class="muted">Owner ${esc(deck.owner)}</span>
<span class="muted">${esc(ACCESS_WORDS[access] ?? access)}</span>
<a href="${esc(base)}/present/">Present</a></div>
<p class="muted">${open} open comment${open === 1 ? "" : "s"}${truncated ? `; showing the first ${threads.length}` : ""}.</p>
${notice ? `<p class="flag" role="status">${esc(notice)}</p>` : ""}
${sections}
${removed}`,
  });
}

/** A page that says something went wrong, with a way back. */
export function messagePage({ title, message, back = { href: "/", label: "All decks" } }) {
  return layout({
    title,
    body: `<h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="${esc(back.href)}">${esc(back.label)}</a></p>`,
  });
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
function pointFilesAtDeck($, deckId) {
  $("base").remove();
  $("head").prepend(`<base href="${esc(deckUrl(deckId))}/files/">`);
}
