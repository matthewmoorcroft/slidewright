// The one slidewright top bar every page shares: the brand, the app nav
//   Library · Designs · Edit · Present · History
// and the title of the deck the page is about, with its design pack linking to the pack's
// principles. Every page renders it with `appBarStartHtml`, so the app reads as one product and
// every page is one click from every other.
//
// Deck pages live at /deck/<id>/<page>, where <id> is the library's deck id (library.js
// `deckId`). A page whose route is not built yet renders as a disabled item: the slice that adds
// the route flips its flag in DECK_PAGES (and nothing else here changes).
import path from "node:path";

import { readDeckConfig } from "./deck-config.js";
import { resolvePack } from "./design-packs.js";
import { APP_MARK_SVG, APP_NAME } from "./identity.js";
import { deckUrl } from "./hosted/pages.js";
import { deckId, deckTitle, isDeckFolder } from "./library.js";
import { presentWindowClient } from "./present-window-client.js";

/** Which deck pages have a route. Flip a flag when that page's route lands. */
export const DECK_PAGES = Object.freeze({
  edit: true,
  present: true,
  history: true,
});

const NAV_ITEMS = [
  { page: "library", label: "Library", hint: "All decks" },
  { page: "designs", label: "Designs", hint: "Design packs and their principles" },
  { page: "edit", label: "Edit", hint: "Review and edit this deck" },
  { page: "present", label: "Present", hint: "Present this deck" },
  { page: "history", label: "History", hint: "Backups of this deck" },
];

function icon(paths) {
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

const NAV_ICONS = {
  library: icon(
    '<rect x="3" y="4" width="8" height="6" rx="1"/><rect x="13" y="4" width="8" height="6" rx="1"/><rect x="3" y="14" width="8" height="6" rx="1"/><rect x="13" y="14" width="8" height="6" rx="1"/>',
  ),
  edit: icon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  present: icon(
    '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/><path d="m10 8 5 2.5-5 2.5z"/>',
  ),
  history: icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>'),
  designs: icon(
    '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.9 1.8-1.9 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4c0-4.3-4-7.7-9-7.7z"/><circle cx="7.5" cy="11" r="1.2"/><circle cx="10.5" cy="7.2" r="1.2"/><circle cx="15" cy="7.8" r="1.2"/>',
  ),
};
// Pages that belong to the app rather than to one deck.
const APP_PAGES = { library: "/", designs: "/designs" };

// Every page with the bar opens a deck's Present page in a window of its own, so the one handler
// travels with the bar (present-window-client.js).
const PRESENT_WINDOW_SCRIPT = `<script data-present-window>(${presentWindowClient.toString()})();</script>`;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The URL of one page of a deck. */
export function deckPageUrl(id, page) {
  return `/deck/${encodeURIComponent(id)}/${page}`;
}

/**
 * The design pack a deck uses, for the top bar: `{ id, title, href }`, where `href` is the pack's
 * principles on the Designs page (empty for a pack in a folder of the deck's own, which the
 * Designs page does not list). Null when the deck's design does not resolve.
 * @param {string} dir
 */
export function deckDesignFor(dir) {
  try {
    const pack = resolvePack(readDeckConfig(dir).config.design.pack, { baseDir: dir });
    const href = pack.source === "folder" ? "" : `/designs/${encodeURIComponent(pack.name)}#principles`;
    return { id: pack.name, title: pack.title, href };
  } catch {
    return null;
  }
}

/**
 * The hosting app that holds this folder's deck, from deck.json's `hosted`: `{ url, id }`, or null
 * for a deck whose source is the folder (or a deck.json that does not read).
 * @param {string} dir
 */
export function deckHostedFor(dir) {
  try {
    return readDeckConfig(dir).config.hosted ?? null;
  } catch {
    return null;
  }
}

/** Where the app serves a hosted deck's Edit page. */
export function hostedEditUrl({ url, id }) {
  return `${url}${deckUrl(id)}/edit`;
}

/**
 * The strip a deck's local Edit page shows when the app holds the deck, or "" for any other deck.
 * It says where shared comments are made, and that notes typed on this page stay with the person's
 * own agent: the local server never posts one to the app.
 * @param {{ hosted?: { url: string, id: string } | null } | null} deck
 */
export function hostedNoticeHtml(deck) {
  if (!deck?.hosted) return "";
  const href = escapeHtml(hostedEditUrl(deck.hosted));
  return `<div class="presence-banner hosted-notice" id="hostedNotice" role="note"><span>This deck is held by the app. Notes typed here go only to your own agent. To comment for everyone, use the deck's Edit page in the app.</span> <a class="hosted-notice-link" href="${href}" target="_blank" rel="noopener noreferrer">Open in the app</a></div>`;
}

/**
 * The deck an open file belongs to, for the top bar: `{ id, title, dir, design, hosted }` when the file
 * sits in a deck folder (deck.html, deck.review.html, ...), otherwise null.
 * @param {string} file
 */
export function deckNavContext(file) {
  const dir = path.dirname(path.resolve(String(file || "")));
  if (!isDeckFolder(dir)) return null;
  try {
    return { id: deckId(dir), title: deckTitle(dir), dir, design: deckDesignFor(dir), hosted: deckHostedFor(dir) };
  } catch {
    return null;
  }
}

/**
 * The start of the shared top bar: brand, nav, deck title and the deck's design pack. Pages put
 * their own controls after it inside the same `<div class="bar">`.
 * @param {{
 *   active: "library" | "designs" | "edit" | "present" | "history",
 *   deck?: { id: string, title: string, design?: { id: string, title: string, href: string } | null } | null,
 *   localOnly?: string[],
 *   editOnly?: string[],
 *   presentWindow?: boolean,
 * }} options `localOnly` names pages the hosting app does not have; they render disabled, whatever
 *   DECK_PAGES says. `editOnly` names pages the hosting app has but this person may not open,
 *   disabled with that reason instead. `presentWindow: false` leaves out the inline script that opens
 *   Present on another screen, for a page whose policy allows no inline script.
 */
export function appBarStartHtml({ active, deck = null, localOnly = [], editOnly = [], presentWindow = true }) {
  const items = NAV_ITEMS.map(({ page, label, hint }) => {
    const current = page === active;
    const hereOnly = localOnly.includes(page);
    const needsEdit = editOnly.includes(page);
    const href =
      hereOnly || needsEdit ? "" : (APP_PAGES[page] ?? (deck && DECK_PAGES[page] ? deckPageUrl(deck.id, page) : ""));
    const content = `${NAV_ICONS[page]}<span class="app-nav-label">${label}</span>`;
    const attrs = `class="app-nav-item${current ? " is-current" : ""}" data-app-nav="${page}"`;
    if (current)
      return `<a ${attrs} href="${href || "#"}" aria-current="page" title="${escapeHtml(hint)}">${content}</a>`;
    if (!href) {
      const why = hereOnly
        ? `${label} is in your local ${APP_NAME}, not in the hosting app`
        : needsEdit
          ? `${label} needs edit access to this deck`
          : page === "library"
            ? hint
            : deck
              ? `${label} is coming soon`
              : "Open a deck from the library first";
      return `<span ${attrs} aria-disabled="true" title="${escapeHtml(why)}">${content}</span>`;
    }
    return `<a ${attrs} href="${href}" title="${escapeHtml(hint)}">${content}</a>`;
  }).join("");
  const design = deck?.design;
  const designChip = design
    ? design.href
      ? `<a class="app-deck-design" href="${escapeHtml(design.href)}" title="Design: ${escapeHtml(design.title)}. Open its principles">${NAV_ICONS.designs}<span class="app-deck-design-label">${escapeHtml(design.title)}</span></a>`
      : `<span class="app-deck-design" title="Design: ${escapeHtml(design.title)}, a pack in the deck's own folder">${NAV_ICONS.designs}<span class="app-deck-design-label">${escapeHtml(design.title)}</span></span>`
    : "";
  const title = deck
    ? `<span class="app-deck-title" title="${escapeHtml(deck.title)}">${escapeHtml(deck.title)}</span>${designChip}`
    : "";
  return `<a class="brand" href="/" title="${escapeHtml(APP_NAME)} library"><img class="brand-logo" src="data:image/svg+xml,${APP_MARK_SVG}" alt="" width="22" height="22"><span class="brand-mark">${escapeHtml(APP_NAME)}</span></a><nav class="app-nav" aria-label="${escapeHtml(APP_NAME)}">${items}</nav>${title}${presentWindow ? PRESENT_WINDOW_SCRIPT : ""}`;
}
