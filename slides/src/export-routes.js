/* global document, location, history */
// The app's Export page and its routes, mounted with the library (library-routes.js):
//
//   GET  /deck/:id/export                         the Export page (?format=pdf|pptx|gslides starts one;
//                                                 gslides only from this app, never from another site)
//   GET  /deck-export.js                          its client script
//   GET  /api/deck-export/:id                     the deck's last exports, recent export notes, and
//                                                 which slides move (for steps, Animated and GIFs)
//   POST /api/deck-export/:id                     export the deck ({ format: "pdf" | "pptx" | "gslides",
//                                                 steps?: boolean, animated?: boolean }), or record one
//                                                 slide ({ format: "gif", slide: n })
//   GET  /api/deck-export/:id/download/:format    the last export of that format, as a download (a GIF
//                                                 by ?slide=n)
//
// The Export menus on the Edit page, the Present page and each library card (`exportMenuHtml`, and
// the same links in library-client.js and the present runtime) all lead here, so there is one place
// that exports and reports what happened. Only a library deck resolves by id; the id is not a
// secret, so an export requires a same-origin request and a download refuses another site. The Present page is an
// opaque-origin sandbox, so its menu navigates here instead of calling these routes.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import * as cheerio from "cheerio";

import { appBarStartHtml, deckDesignFor, deckPageUrl } from "./app-nav.js";
import { DECK_HTML, readDeckConfig } from "./deck-config.js";
import { defaultExportPath, DERIVED_COPY_NOTE, EXPORT_FORMATS, exportDeck, GOOGLE_SLIDES_STEPS } from "./export.js";
import { APP_MARK_SVG, APP_NAME } from "./identity.js";
import { deckTitle } from "./library.js";
import { steppedSlides } from "./motion.js";
import { movingSlides } from "./record.js";
import { isSplitDeck, readDeckSource } from "./slide-files.js";
import { displayTime, listSnapshots } from "./snapshots.js";

/** The formats the Export menus offer, in menu order. */
export const EXPORT_MENU = Object.freeze([
  { format: "pdf", label: "PDF", hint: "One page per slide, fonts and images embedded" },
  { format: "pptx", label: "PowerPoint (.pptx)", hint: "Editable slides with speaker notes" },
  { format: "gslides", label: "Google Slides", hint: "A new copy in your Google Drive, made from this deck" },
]);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The Export page URL for a deck, optionally starting one format. */
export function exportPageUrl(id, format) {
  return `${deckPageUrl(id, "export")}${format ? `?format=${encodeURIComponent(format)}` : ""}`;
}

export const EXPORT_MENU_STYLE = `<style data-export-menu>
.export-menu{position:relative}
.export-menu>summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:var(--radius-md,10px);border:1px solid var(--border,#555);color:var(--fg-muted,inherit);font:inherit;font-size:13px;font-weight:600;white-space:nowrap;user-select:none}
.export-menu>summary::-webkit-details-marker{display:none}
.export-menu>summary:hover,.export-menu[open]>summary{border-color:var(--border-strong,#777);color:var(--fg,inherit)}
.export-menu>summary.deck-action{padding:8px 12px;font-size:var(--text-sm,13px)}
.export-menu-list{position:absolute;right:0;top:calc(100% + 6px);z-index:60;min-width:260px;display:flex;flex-direction:column;padding:6px;border-radius:var(--radius-md,10px);border:1px solid var(--border,#555);background:var(--bg-elevated,#222);box-shadow:var(--shadow-floating,0 20px 70px rgba(0,0,0,.35))}
.deck-actions .export-menu[open]{flex-basis:100%}
.deck-actions .export-menu-list{position:static;margin-top:8px;box-shadow:none}
.export-menu-list a{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:7px;color:var(--fg,inherit);text-decoration:none;font-size:13px;font-weight:600;white-space:normal}
.export-menu-list a:hover,.export-menu-list a:focus-visible{background:color-mix(in srgb,currentColor 10%,transparent)}
.export-menu-list small{font-weight:400;color:var(--fg-dim,inherit)}
</style>`;

const EXPORT_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';

/**
 * The Export menu for a deck's top bar: a disclosure listing each format, each a link to the
 * Export page that starts it. `newTab` keeps the page it sits on (the Edit page's review) open.
 * @param {{ id: string }} deck
 * @param {{ newTab?: boolean }} [options]
 */
export function exportMenuHtml(deck, { newTab = false } = {}) {
  const target = newTab ? ' target="_blank" rel="noopener"' : "";
  const items = EXPORT_MENU.map(
    ({ format, label, hint }) =>
      `<a href="${escapeHtml(exportPageUrl(deck.id, format))}"${target} data-export-format="${format}">${escapeHtml(label)}<small>${escapeHtml(hint)}</small></a>`,
  ).join("");
  return `${EXPORT_MENU_STYLE}<details class="export-menu" data-export-menu><summary title="Export this deck">${EXPORT_ICON}<span>Export</span></summary><div class="export-menu-list" role="menu">${items}<a href="${escapeHtml(exportPageUrl(deck.id))}"${target}>All export options<small>Last exports and how to open them</small></a></div></details>`;
}

/**
 * The Export page: the shared top bar, then the panel the client script builds.
 * @param {{ id: string, title: string, design?: any, uploadFromLink?: boolean }} deck `uploadFromLink`: `?format=gslides` may start an upload
 */
export function createExportHtml({ id, title, design = null, uploadFromLink = true }) {
  const config = JSON.stringify({
    appName: APP_NAME,
    id,
    title,
    presentUrl: deckPageUrl(id, "present"),
    googleSteps: GOOGLE_SLIDES_STEPS,
    derivedCopy: DERIVED_COPY_NOTE,
    uploadFromLink,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Export · ${escapeHtml(title)} · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
<style>
.dx-root{max-width:960px;margin:0 auto;padding:28px 24px 64px;display:flex;flex-direction:column;gap:22px}
.dx-root h1{margin:0;font-size:22px}
.dx-lede{margin:4px 0 0;opacity:.75}
.dx-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}
.dx-card{display:flex;flex-direction:column;gap:10px;padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--bg-panel);color:var(--fg)}
.dx-card h2{margin:0;font-size:16px}
.dx-card p{margin:0;font-size:13px;line-height:1.45;color:var(--fg-muted)}
.dx-card .dx-actions{margin-top:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dx-last{font-size:12px;color:var(--fg-dim)}
#dxBack[hidden]{display:none}
.dx-result{padding:16px;border-radius:12px;border:1px solid var(--border);background:var(--bg-panel);font-size:14px;line-height:1.5}
.dx-result[data-state="error"]{border-color:var(--danger,#d92d20);color:var(--danger,#f97066)}
.dx-result h2{margin:0 0 6px;font-size:16px}
.dx-result ul{margin:6px 0 0;padding-left:20px}
.dx-result code,.dx-card code{font-size:12px;word-break:break-all}
.dx-steps{margin:8px 0 0;padding-left:20px}
.dx-result .button{display:inline-block;margin:4px 0 8px;text-decoration:none}
.dx-derived{font-size:13px;color:var(--fg-muted)}
.dx-options{display:flex;flex-wrap:wrap;gap:6px 18px;align-items:baseline;margin:0;padding:12px 16px;border:1px solid var(--border);border-radius:12px;font-size:14px}
.dx-options[hidden],.dx-options label[hidden],.dx-card[hidden]{display:none}
.dx-options legend{padding:0 6px;font-weight:600}
.dx-options small{flex-basis:100%;color:var(--fg-muted)}
.dx-card select{font:inherit;padding:4px 6px;border-radius:6px}
.dx-recent{font-size:13px}
.dx-recent h2{font-size:15px;margin:0 0 8px}
.dx-recent ol{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px}
.dx-recent li{display:flex;gap:10px}
.dx-recent time{min-width:92px;opacity:.7;font-variant-numeric:tabular-nums}
</style>
</head>
<body class="lavish library deck-export">
<div class="bar">${appBarStartHtml({ active: "export", deck: { id, title, design } })}<div class="spacer" aria-hidden="true"></div><a class="deck-action" id="dxBack" href="${escapeHtml(deckPageUrl(id, "edit"))}" hidden>Back</a></div>
<main id="deckExportRoot" class="dx-root"></main>
<script id="deck-export-config" type="application/json">${config}</script>
<script src="/deck-export.js"></script>
</body>
</html>`;
}

/** Runs in the browser on the Export page (serialized with toString). */
export function deckExportPage() {
  const config = JSON.parse(document.getElementById("deck-export-config")?.textContent || "{}");
  const root = /** @type {HTMLElement} */ (document.getElementById("deckExportRoot"));
  const params = new URLSearchParams(location.search);
  const api = `/api/deck-export/${config.id}`;
  let busy = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Back to presenting when the Present page sent us here, at the slide it was on.
  const back = /** @type {HTMLAnchorElement | null} */ (document.getElementById("dxBack"));
  if (back && params.get("from") === "present") {
    const slide = Number(params.get("slide"));
    back.href = config.presentUrl + (Number.isInteger(slide) && slide > 0 ? `#${slide}` : "");
    back.textContent = "Back to presenting";
    // This window is the presentation's own, so going back stays in it (present-window-client.js).
    back.dataset.presentHere = "";
    back.hidden = false;
  }

  const CARDS = [
    {
      format: "pdf",
      title: "PDF",
      text: "One 1280x720 page per slide, in order. Skipped slides are left out; text stays text and the deck's fonts and images are embedded.",
      button: "Export PDF",
    },
    {
      format: "pptx",
      title: "PowerPoint",
      text: "An editable .pptx: text boxes, bullets, shapes and pictures, with speaker notes in the notes pane and the deck's fonts embedded. A slide too complex to map, such as a large diagram, becomes one picture, and the result lists which.",
      button: "Export PowerPoint",
    },
    {
      format: "gslides",
      title: "Google Slides",
      text: "Uploads the deck to your own Google Drive as a new, private Google Slides file, named with the export time and the version of the deck it came from. It is a copy: the HTML deck stays the source of truth, edits made in Google Slides do not come back here, and each export makes a new copy.",
      button: "Open in Google Slides",
    },
  ];

  const header = el("header");
  header.append(el("h1", "", `Export ${config.title}`));
  header.append(el("p", "dx-lede", "Exports are written to the deck's exports/ folder and noted in its History."));
  // Only for a deck whose slides move: how those slides export. A PDF cannot move, so Animated
  // leaves PDF out.
  const options = el("fieldset", "dx-options");
  options.hidden = true;
  options.append(el("legend", "", "Slides that move"));
  const modeLabels = new Map();
  for (const [value, text] of [
    ["finished", "Finished"],
    ["steps", "One page or slide per step"],
    ["animated", "Animated: each one a GIF (PowerPoint and Google Slides)"],
  ]) {
    const label = el("label");
    const input = /** @type {HTMLInputElement} */ (el("input"));
    input.type = "radio";
    input.name = "dxMode";
    input.value = value;
    input.checked = value === "finished";
    input.addEventListener("change", syncMode);
    label.append(input, ` ${text}`);
    modeLabels.set(value, label);
    options.append(label);
  }
  const optionsNote = el("small");
  options.append(optionsNote);
  const mode = () =>
    options.hidden
      ? "finished"
      : /** @type {HTMLInputElement | null} */ (root.querySelector('input[name="dxMode"]:checked'))?.value ||
        "finished";
  const cards = el("div", "dx-cards");
  const result = el("section", "dx-result");
  result.hidden = true;
  result.setAttribute("role", "status");
  const recent = el("section", "dx-recent");
  root.append(header, options, cards, result, recent);

  const buttons = new Map();
  const lastLines = new Map();
  for (const card of CARDS) {
    const box = el("article", "dx-card");
    box.dataset.format = card.format;
    box.append(el("h2", "", card.title), el("p", "", card.text));
    const actions = el("div", "dx-actions");
    const button = /** @type {HTMLButtonElement} */ (el("button", "button", card.button));
    button.type = "button";
    button.addEventListener("click", () => run(card.format));
    buttons.set(card.format, button);
    const last = el("span", "dx-last");
    lastLines.set(card.format, last);
    actions.append(button, last);
    box.append(actions);
    cards.append(box);
  }

  // Record a slide as a GIF: only for a deck with a slide that moves.
  const gifCard = el("article", "dx-card");
  gifCard.dataset.format = "gif";
  gifCard.hidden = true;
  const gifSlide = /** @type {HTMLSelectElement} */ (el("select"));
  gifSlide.setAttribute("aria-label", "Slide to record");
  gifCard.append(
    el("h2", "", "Animated GIF"),
    el(
      "p",
      "",
      "Record a slide as a GIF: it plays the slide's build as Present does, loops, and opens on the finished slide, so a still view shows it whole. PowerPoint and Google Slides play it in a slide show.",
    ),
  );
  const gifActions = el("div", "dx-actions");
  const gifButton = /** @type {HTMLButtonElement} */ (el("button", "button", "Record GIF"));
  gifButton.type = "button";
  gifButton.addEventListener("click", () => run("gif"));
  buttons.set("gif", gifButton);
  const gifLast = el("span", "dx-last");
  gifActions.append(gifSlide, gifButton, gifLast);
  gifCard.append(gifActions);
  cards.append(gifCard);

  function syncMode() {
    const pdf = buttons.get("pdf");
    const animated = mode() === "animated";
    if (!busy) pdf.disabled = animated;
    pdf.title = animated ? "A PDF cannot move: pick Finished or One page or slide per step" : "";
  }

  function download(url) {
    const link = document.createElement("a");
    link.href = url;
    link.download = "";
    document.body.append(link);
    link.click();
    link.remove();
  }

  function renderState(state) {
    const stepped = Number(state.stepped_slides) || 0;
    const moving = Array.isArray(state.moving_slides) ? state.moving_slides : [];
    options.hidden = moving.length === 0;
    modeLabels.get("steps").hidden = stepped === 0;
    optionsNote.textContent = `${moving.length === 1 ? "Slide" : "Slides"} ${moving.join(", ")} ${moving.length === 1 ? "moves" : "move"} when presented. Finished exports each as it ends; a slide that cycles exports finished, step by step too.`;
    syncMode();
    gifCard.hidden = moving.length === 0;
    const chosen = gifSlide.value;
    gifSlide.replaceChildren(
      ...moving.map((number) => {
        const option = /** @type {HTMLOptionElement} */ (el("option", "", `Slide ${number}`));
        option.value = String(number);
        return option;
      }),
    );
    if (moving.includes(Number(chosen))) gifSlide.value = chosen;
    gifLast.replaceChildren();
    if (state.gif) {
      gifLast.append(`Last: slide ${state.gif.slide}, ${state.gif.when} · `);
      const link = /** @type {HTMLAnchorElement} */ (el("a", "deck-link", "Download"));
      link.href = state.gif.download;
      link.download = "";
      gifLast.append(link);
    }
    for (const card of CARDS) {
      const line = lastLines.get(card.format);
      const file = state.files?.[card.format];
      line.replaceChildren();
      if (card.format === "gslides") {
        if (!state.google) continue;
        line.append(`Last copy: ${state.google.when} · `);
        line.append(googleLink(state.google.url, "Open"));
        continue;
      }
      if (!file) continue;
      line.append(`Last: ${file.when} · `);
      const link = /** @type {HTMLAnchorElement} */ (el("a", "deck-link", "Download"));
      link.href = file.download;
      link.download = "";
      line.append(link);
    }
    recent.replaceChildren();
    recent.append(el("h2", "", "Recent exports"));
    if (!state.recent?.length) {
      recent.append(el("p", "dx-last", "This deck has not been exported yet."));
      return;
    }
    const list = el("ol");
    for (const entry of state.recent) {
      const row = el("li");
      const text = el("span", "", entry.summary);
      if (entry.google) text.append(" ", googleLink(entry.google, "Open the copy"));
      row.append(el("time", "", entry.when), text);
      list.append(row);
    }
    recent.append(list);
  }

  async function refresh() {
    try {
      const response = await fetch(api, { headers: { accept: "application/json" } });
      if (response.ok) renderState(await response.json());
    } catch {
      // The page still exports; the list fills in on the next refresh.
    }
  }

  function googleLink(url, text) {
    const link = /** @type {HTMLAnchorElement} */ (el("a", "deck-link", text));
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function list(items, format) {
    const ul = el("ul");
    for (const item of items) ul.append(el("li", "", format(item)));
    return ul;
  }

  function showResult(format, data) {
    result.hidden = false;
    result.dataset.state = "done";
    result.replaceChildren();
    const label =
      format === "pdf" ? "PDF" : format === "gslides" ? "Google Slides copy" : format === "gif" ? "GIF" : "PowerPoint";
    result.append(el("h2", "", `${label} ready`));
    if (format === "gslides" && data.google_slides) {
      const open = googleLink(data.google_slides.url, "Open in Google Slides");
      open.className = "button";
      result.append(open);
      result.append(
        el("p", "", `A new private file in your Google Drive: ${data.google_slides.name}. Made from ${data.source}.`),
      );
      result.append(el("p", "dx-derived", config.derivedCopy));
    }
    const where = el("p");
    where.append(
      "Saved to ",
      el("code", "", data.file),
      `. ${Math.round(data.bytes / 1024)} KB, ${(data.took_ms / 1000).toFixed(1)} s.`,
    );
    result.append(where);
    if (data.stepped_slides?.length) {
      result.append(el("p", "", `Step by step: slides ${data.stepped_slides.join(", ")}, ending on each finished.`));
    }
    if (data.animated_slides?.length) {
      result.append(
        el(
          "p",
          "",
          `Animated: slides ${data.animated_slides.join(", ")} are each a GIF, which plays in a slide show but is not editable.`,
        ),
      );
    }
    if (format === "gif") {
      result.append(
        el(
          "p",
          "",
          `Slide ${data.slide}: ${data.frames} frames, ${(data.duration_ms / 1000).toFixed(1)} s, looping. It opens on the finished slide.`,
        ),
      );
    } else if (format === "pdf") {
      result.append(
        el(
          "p",
          "",
          `${data.pages} pages.${data.skipped_slides_left_out ? ` Skipped slides left out: ${data.skipped_slides_left_out.join(", ")}.` : ""}`,
        ),
      );
    } else {
      result.append(
        el(
          "p",
          "",
          `${data.exported_slides ?? data.slides} slides: ${data.editable_slides} editable,${data.animated_slides?.length ? ` ${data.animated_slides.length} animated,` : ""} ${data.picture_slides?.length ?? 0} as pictures. Speaker notes on ${data.speaker_notes}.${data.skipped_slides_hidden ? ` Skipped slides kept as hidden slides: ${data.skipped_slides_hidden.join(", ")}.` : ""}`,
        ),
      );
      if (data.picture_slides?.length) {
        result.append(
          el(
            "p",
            "",
            "These slides are one picture each (they look exactly like the deck, but their text is not editable):",
          ),
        );
        result.append(list(data.picture_slides, (entry) => `Slide ${entry.slide}: ${entry.reason}`));
      }
      if (data.text_in_pictures?.length) {
        const slides = data.text_in_pictures.map((entry) => entry.slide).join(", ");
        result.append(
          el("p", "", `Editable, with some text inside a picture (such as a diagram's labels): slides ${slides}.`),
        );
      }
      if (data.fonts_embedded?.length) {
        result.append(el("p", "", `Fonts embedded for PowerPoint: ${data.fonts_embedded.join(", ")}.`));
      }
    }
    const again = /** @type {HTMLAnchorElement} */ (
      el("a", "deck-link", format === "gslides" ? "Download the .pptx it was made from" : "Download again")
    );
    again.href = data.download;
    again.download = "";
    result.append(again);
  }

  function failed(format, message, data) {
    result.hidden = false;
    result.dataset.state = "error";
    result.replaceChildren(el("h2", "", format === "gslides" ? "Not uploaded to Google Slides" : "Export failed"));
    result.append(el("p", "", message));
    if (data.help?.length) result.append(list(data.help, (line) => line));
    if (format === "gslides" && data.download) {
      const link = /** @type {HTMLAnchorElement} */ (el("a", "deck-link", "Download the Google Slides .pptx"));
      link.href = data.download;
      link.download = "";
      result.append(link);
    }
  }

  async function run(format) {
    if (busy) return;
    busy = true;
    const button = buttons.get(format);
    const label = button.textContent;
    for (const other of buttons.values()) other.disabled = true;
    button.textContent = format === "gif" ? "Recording…" : "Exporting…";
    result.hidden = false;
    result.dataset.state = "working";
    result.replaceChildren(
      el(
        "p",
        "",
        format === "gif" || mode() === "animated"
          ? "Playing each slide that moves in a headless browser, a frame at a time. Each takes a few seconds."
          : "Rendering every slide in a headless browser. A long deck takes a few seconds.",
      ),
    );
    try {
      const response = await fetch(api, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(
          format === "gif"
            ? { format, slide: Number(gifSlide.value) }
            : { format, steps: mode() === "steps", animated: mode() === "animated" },
        ),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        failed(format, data.error || `Export failed (${response.status})`, data);
        return;
      }
      showResult(format, data);
      // A Google Slides copy opens from its link; only file exports download.
      if (format !== "gslides") download(data.download);
    } catch (error) {
      failed(format, error instanceof Error ? error.message : String(error), {});
    } finally {
      busy = false;
      button.textContent = label;
      for (const other of buttons.values()) other.disabled = false;
      syncMode();
      refresh();
    }
  }

  const ready = refresh();
  const wanted = params.get("format");
  if (wanted && buttons.has(wanted)) {
    // Reloading the page must not export again.
    params.delete("format");
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    // An upload to Google starts from a link only inside this app; from anywhere else it waits
    // for a click here. A GIF waits for the list of slides that move, and records the slide the
    // link names (the Present page's own).
    if (wanted === "gif") {
      ready.then(() => {
        const slide = params.get("slide");
        if (slide && [...gifSlide.options].some((option) => option.value === slide)) gifSlide.value = slide;
        if (!gifCard.hidden) run("gif");
      });
    } else if (wanted !== "gslides" || config.uploadFromLink) run(wanted);
    else buttons.get(wanted)?.focus();
  }
}

function lastExports(deckDir, id) {
  const files = {};
  for (const format of Object.keys(EXPORT_FORMATS)) {
    if (format === "gif") continue;
    const file = defaultExportPath(deckDir, format);
    if (!existsSync(file)) continue;
    const stat = statSync(file);
    files[format] = {
      name: file.split(/[\\/]/).pop(),
      bytes: stat.size,
      when: displayTime(stat.mtime.toISOString()),
      download: `/api/deck-export/${id}/download/${format}`,
    };
  }
  const notes = listSnapshots(deckDir).notes.filter((note) => note.trigger === "export");
  const recent = notes.slice(0, 12).map((note) => ({
    when: displayTime(note.created_at),
    format: note.export?.format ?? "",
    summary: note.summary,
    ...(googleUrl(note) ? { google: googleUrl(note) } : {}),
  }));
  const lastCopy = notes.find((note) => googleUrl(note));
  const google = lastCopy
    ? { url: googleUrl(lastCopy), when: displayTime(lastCopy.created_at), source: lastCopy.export?.source?.label ?? "" }
    : null;
  // The last GIF recorded, while its file is still at the slide's default path.
  const lastGif = notes.find((note) => note.export?.format === "gif" && Number.isInteger(note.export?.slide));
  const gifSlide = lastGif ? Number(lastGif.export.slide) : 0;
  const gif =
    gifSlide && existsSync(defaultExportPath(deckDir, "gif", gifSlide))
      ? { slide: gifSlide, when: displayTime(lastGif.created_at), download: gifDownload(id, gifSlide) }
      : null;
  return { files, recent, google, gif, ...motionOf(deckDir) };
}

const gifDownload = (id, slide) => `/api/deck-export/${id}/download/gif?slide=${slide}`;

// Which slides move and how many a steps export lays out step by step; none when the deck does
// not read.
function motionOf(deckDir) {
  try {
    const html = isSplitDeck(deckDir) ? readDeckSource(deckDir) : readFileSync(path.join(deckDir, DECK_HTML), "utf8");
    const moving = movingSlides(html);
    return {
      slides: cheerioSlideCount(html),
      moving_slides: moving,
      stepped_slides: steppedSlides(html, readDeckConfig(deckDir).config.motion.play).length,
    };
  } catch {
    return { slides: 0, moving_slides: [], stepped_slides: 0 };
  }
}

function cheerioSlideCount(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0).length;
}

// A Google Slides copy's link from an export note; only an https Google address is ever linked.
function googleUrl(note) {
  const url = String(note?.export?.google_slides?.url ?? "");
  return /^https:\/\/(docs|drive)\.google\.com\//.test(url) ? url : "";
}

/**
 * @param {import("express").Express} app
 * @param {{
 *   resolveDeck: (id: string) => string | null,
 *   isSameOrigin: (req: import("express").Request) => boolean,
 *   exportImpl?: typeof exportDeck,
 * }} options
 */
export function mountDeckExport(app, { resolveDeck, isSameOrigin, exportImpl = exportDeck }) {
  const clientScript = `(${deckExportPage.toString()})();\n`;
  // One export at a time per deck, so two clicks never write the same file at once.
  const running = new Map();

  function deckFor(req, res) {
    const dir = resolveDeck(String(req.params.id));
    if (!dir) res.status(404).json({ error: "That deck is not in the library" });
    return dir;
  }

  app.get("/deck/:id/export", (req, res) => {
    const dir = resolveDeck(String(req.params.id));
    if (!dir) {
      res.redirect(303, "/");
      return;
    }
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
    // `?format=gslides` uploads the deck to Google, so it starts by itself only when this app (or the
    // address bar) opened the page; a link on another site gets the page with the button to click.
    const site = String(req.get("sec-fetch-site") || "none");
    res.type("html").send(
      createExportHtml({
        id: req.params.id,
        title: deckTitle(dir),
        design: deckDesignFor(dir),
        uploadFromLink: site === "same-origin" || site === "none",
      }),
    );
  });

  app.get("/deck-export.js", (_req, res) => {
    res.type("application/javascript").set("cache-control", "no-cache").send(clientScript);
  });

  app.get("/api/deck-export/:id", (req, res) => {
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    res.json({ title: deckTitle(deckDir), ...lastExports(deckDir, req.params.id) });
  });

  app.post("/api/deck-export/:id", async (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: "cross-origin export rejected" });
      return;
    }
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    const format = String(req.body?.format ?? "");
    if (!Object.hasOwn(EXPORT_FORMATS, format)) {
      res.status(400).json({ error: `Unknown export format "${format}"; use pdf, pptx, gslides or gif` });
      return;
    }
    const steps = req.body?.steps ?? false;
    const animated = req.body?.animated ?? false;
    if (typeof steps !== "boolean" || typeof animated !== "boolean") {
      res.status(400).json({ error: "steps and animated must be true or false" });
      return;
    }
    const slide = req.body?.slide;
    /** @type {Parameters<typeof exportDeck>[1]} */
    let options;
    if (format === "gif") {
      if (!Number.isInteger(slide) || slide < 1) {
        res.status(400).json({ error: "A GIF records one slide: slide must be a whole number from 1" });
        return;
      }
      options = { format, slide };
    } else {
      if (animated && format === "pdf") {
        res.status(400).json({ error: "A PDF cannot move: animated applies to PowerPoint and Google Slides" });
        return;
      }
      if (steps && animated) {
        res.status(400).json({ error: "Export steps or animated, not both" });
        return;
      }
      options = { format: /** @type {"pdf" | "pptx" | "gslides"} */ (format), steps, animated };
    }
    const previous = running.get(deckDir) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => exportImpl(deckDir, options));
    running.set(deckDir, job);
    try {
      const result = await job;
      const download =
        format === "gif" ? gifDownload(req.params.id, slide) : `/api/deck-export/${req.params.id}/download/${format}`;
      res.json({ ...result, download });
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      const status =
        code === "NOT_FOUND"
          ? 404
          : code === "VALIDATION_ERROR" || code === "CONFLICT"
            ? 400
            : code === "AUTH_REQUIRED"
              ? 401
              : 500;
      // A failed Google upload still wrote the .pptx, which the page offers to upload by hand.
      const written = format === "gslides" && existsSync(defaultExportPath(deckDir, format));
      res.status(status).json({
        error: error instanceof Error ? error.message : String(error),
        help: /** @type {any} */ (error)?.suggestions ?? [],
        ...(written ? { download: `/api/deck-export/${req.params.id}/download/${format}` } : {}),
      });
    } finally {
      if (running.get(deckDir) === job) running.delete(deckDir);
    }
  });

  // A download only reads a file the user made, but another site may not start one: browsers mark
  // its requests with Sec-Fetch-Site, as for the Edit page.
  app.get("/api/deck-export/:id/download/:format", (req, res) => {
    const site = String(req.get("sec-fetch-site") || "");
    if (site === "cross-site" || site === "same-site") {
      res.status(403).json({ error: "cross-site download rejected" });
      return;
    }
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    const format = String(req.params.format);
    if (!Object.hasOwn(EXPORT_FORMATS, format)) {
      res.status(404).json({ error: "No such export" });
      return;
    }
    // The file is always the deck's default export path; nothing from the request names it but
    // a GIF's slide number.
    const slide = String(req.query.slide ?? "");
    if (format === "gif" && !/^[1-9]\d{0,3}$/.test(slide)) {
      res.status(404).json({ error: "Name the GIF's slide: ?slide=<number>" });
      return;
    }
    const file =
      format === "gif" ? defaultExportPath(deckDir, format, Number(slide)) : defaultExportPath(deckDir, format);
    if (!existsSync(file)) {
      res.status(404).json({ error: `This deck has no ${EXPORT_FORMATS[format].label} export yet` });
      return;
    }
    res.setHeader("cache-control", "no-store");
    res.type(EXPORT_FORMATS[format].mime);
    res.download(file, file.split(/[\\/]/).pop() ?? `deck${EXPORT_FORMATS[format].ext}`, { dotfiles: "allow" });
  });
}
