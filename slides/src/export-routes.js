/* global document, location, history, window, Element, HTMLElement */
// Exporting a deck from the deck view, and the routes behind it, mounted with the library
// (library-routes.js):
//
//   GET  /deck-export.js                          the export panel's client script
//   GET  /api/deck-export/:id                     the deck's last exports, recent export notes, and
//                                                 which slides move (for steps, animations and GIFs)
//   POST /api/deck-export/:id                     export the deck ({ format: "pdf" | "pptx" | "gslides",
//                                                 still?: boolean, steps?: boolean, animated?: boolean }),
//                                                 or record one slide ({ format: "gif", slide: n })
//   GET  /api/deck-export/:id/download/:format    the last export of that format, as a download (a GIF
//                                                 by ?slide=n)
//   GET  /deck/:id/export                         an old Export page link: lands on the deck's Edit
//                                                 page with the export panel open, starting nothing
//
// The Export menus on the Edit page and each library card (`exportMenuHtml`, and the same menu in
// library-client.js) open the export panel over the page they are on (`deckExportClient`), so a
// deck exports without leaving it: formats, how slides that move export, a GIF of one slide,
// progress, the result and recent exports. Only a library deck resolves by id; the id is not a
// secret, so an export requires a same-origin request and a download refuses another site. A
// Google Slides upload starts only from a click in this app, never from a link. The Present page
// is an opaque-origin sandbox that cannot call these routes, so it has no export menu: Exit
// returns to the deck view.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { deckPageUrl } from "./app-nav.js";
import { DECK_HTML, readDeckConfig } from "./deck-config.js";
import { defaultExportPath, DERIVED_COPY_NOTE, EXPORT_FORMATS, exportDeck } from "./export.js";
import { steppedSlides } from "./motion.js";
import { movingSlides } from "./record.js";
import { deckTitle } from "./library.js";
import { isSplitDeck, readDeckSource } from "./slide-files.js";
import { displayTime, listSnapshots } from "./snapshots.js";

/** The formats the Export menus offer, in menu order. */
export const EXPORT_MENU = Object.freeze([
  { format: "pdf", label: "PDF", hint: "One page per slide, fonts and images embedded" },
  { format: "pptx", label: "PowerPoint (.pptx)", hint: "Editable slides with notes, animated where they move" },
  { format: "gslides", label: "Google Slides", hint: "A new copy in your Google Drive, made from this deck" },
]);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Where a link to a deck's exporting lands: its Edit page with the export panel open, showing
 * `format` when one is named. Opening the panel from a link starts nothing.
 * @param {string} id
 * @param {string} [format]
 */
export function exportPanelUrl(id, format) {
  return `${deckPageUrl(id, "edit")}?export=${encodeURIComponent(format || "all")}`;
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

/** The script tag that loads the export panel; it loads once however many menus a page has. */
export const EXPORT_PANEL_SCRIPT = '<script src="/deck-export.js" defer></script>';

/**
 * The Export menu for a deck's top bar: a disclosure listing each format. Each item opens the
 * export panel over the page and starts that format; "All export options" only opens it. Without
 * the panel's script the items are links to the deck's Edit page with the panel open.
 * `hosted` is the hosting app's menu, which has no Google Slides item: that upload uses the
 * person's own Google sign-in, which only their computer holds.
 * @param {{ id: string, title?: string }} deck
 * @param {{ hosted?: boolean }} [options]
 */
export function exportMenuHtml(deck, { hosted = false } = {}) {
  const items = EXPORT_MENU.filter(({ format }) => !(hosted && format === "gslides"))
    .map(
      ({ format, label, hint }) =>
        `<a href="${escapeHtml(exportPanelUrl(deck.id, format))}" data-export-format="${format}">${escapeHtml(label)}<small>${escapeHtml(hint)}</small></a>`,
    )
    .join("");
  return `${EXPORT_MENU_STYLE}<details class="export-menu" data-export-menu data-deck-id="${escapeHtml(deck.id)}" data-deck-title="${escapeHtml(deck.title ?? "")}"><summary title="Export this deck">${EXPORT_ICON}<span>Export</span></summary><div class="export-menu-list" role="menu">${items}<a href="${escapeHtml(exportPanelUrl(deck.id))}" data-export-open>All export options<small>Animations, a GIF of one slide, last exports</small></a></div></details>${EXPORT_PANEL_SCRIPT}`;
}

/**
 * The export panel (served as /deck-export.js, serialized with toString): a dialog over the page
 * that exports one deck. Any `[data-export-menu]` naming a deck opens it; an item with
 * `data-export-format` starts that format at once, since the click is the user's own in this app.
 * A page opened with `?export=<format>` (an old Export page link) opens the panel and starts
 * nothing, so a link from anywhere never uploads to Google.
 * @param {{ derivedCopy: string, hosted?: { keepMinutes: number } }} config `hosted` is the hosting
 *   app's panel: no Google Slides, each export is a job that is asked for until it is done, and
 *   a file is kept for `keepMinutes` instead of being saved in the deck's folder.
 */
export function deckExportClient(config) {
  const win = /** @type {any} */ (window);
  if (win.__slidewrightExport) return;
  win.__slidewrightExport = true;

  const style = document.createElement("style");
  style.textContent = `
.dx-overlay .share-card{width:min(860px,100%)}
.dx-panel{display:flex;flex-direction:column;gap:14px;font-size:14px}
.dx-lede{margin:0;color:var(--fg-muted)}
.dx-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.dx-card{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--border);border-radius:10px;color:var(--fg)}
.dx-card h3{margin:0;font-size:15px}
.dx-card p{margin:0;font-size:13px;line-height:1.45;color:var(--fg-muted)}
.dx-card[hidden],.dx-options[hidden],.dx-result[hidden]{display:none}
.dx-actions{margin-top:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dx-last{font-size:12px;color:var(--fg-dim)}
.dx-options{display:flex;flex-direction:column;gap:6px;margin:0;padding:10px 12px;border:1px solid var(--border);border-radius:10px}
.dx-options legend{padding:0 6px;font-weight:600}
.dx-options small{color:var(--fg-muted)}
.dx-card select{font:inherit;padding:4px 6px;border-radius:6px}
.dx-result{padding:12px;border-radius:10px;border:1px solid var(--border);line-height:1.5}
.dx-result[data-state="error"]{border-color:var(--danger,#d92d20)}
.dx-result h3{margin:0 0 6px;font-size:15px}
.dx-result ul{margin:4px 0 8px;padding-left:20px}
.dx-result p{margin:0 0 6px}
.dx-result code{font-size:12px;word-break:break-all}
.dx-result .button{display:inline-block;margin:4px 0 8px;text-decoration:none}
.dx-recent h3{font-size:14px;margin:0 0 6px}
.dx-recent ol{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px;font-size:13px}
.dx-recent li{display:flex;gap:10px}
.dx-recent time{min-width:92px;opacity:.7;font-variant-numeric:tabular-nums}
`;
  document.head.append(style);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const overlay = el("div", "share-overlay dx-overlay");
  overlay.hidden = true;
  overlay.dataset.exportPanel = "";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  const card = el("div", "share-card");
  overlay.append(card);
  document.body.append(overlay);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !overlay.hidden) close();
  });
  let opener = null;
  function close() {
    overlay.hidden = true;
    if (opener && typeof opener.focus === "function") opener.focus();
  }

  // One panel per deck, kept while the page is open, so an export keeps running and showing its
  // progress when the panel is closed and opened again.
  /** @type {Map<string, { root: HTMLElement, run: (format: string) => void, show: (format?: string) => void }>} */
  const panels = new Map();

  // `from` is what gets focus back when the panel closes: a menu's own button, since focusing an
  // item inside a closed menu would open the menu again.
  function open(deck, { format = "", start = false, from = null } = {}) {
    let panel = panels.get(deck.id);
    if (!panel) {
      panel = createPanel(deck);
      panels.set(deck.id, panel);
    }
    opener = from ?? document.activeElement;
    card.replaceChildren(panel.root);
    overlay.setAttribute("aria-label", `Export ${deck.title || "this deck"}`);
    overlay.hidden = false;
    panel.show(format);
    if (start && format) panel.run(format);
  }
  win.slidewrightExport = { open };

  function createPanel(deck) {
    const api = `/api/deck-export/${encodeURIComponent(deck.id)}`;
    let busy = false;
    const root = el("div", "dx-panel");
    const head = el("div", "share-head");
    const titles = el("div");
    titles.append(el("div", "share-kicker", "Export"), el("h2", "", deck.title || "This deck"));
    const closeButton = /** @type {HTMLButtonElement} */ (el("button", "share-close"));
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "Close export");
    closeButton.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    closeButton.addEventListener("click", close);
    head.append(titles, closeButton);
    const lede = el(
      "p",
      "dx-lede",
      config.hosted
        ? `The app builds each export from the deck's current version and keeps the file for ${config.hosted.keepMinutes} minutes. Nothing is saved in the deck.`
        : "Exports are written to the deck's exports/ folder and noted in its History.",
    );

    // Only for a deck whose slides move: how those slides export in PowerPoint and Google Slides.
    const options = el("fieldset", "dx-options");
    options.hidden = true;
    options.append(el("legend", "", "Slides that move"));
    const modeLabels = new Map();
    for (const [value, text] of [
      ["native", "Animated: native animations where PowerPoint or Google Slides can play them, a GIF where not"],
      ["still", "No animations: every slide finished and editable"],
      ["steps", "Steps as slides: one slide or page per step"],
    ]) {
      const label = el("label");
      const input = /** @type {HTMLInputElement} */ (el("input"));
      input.type = "radio";
      input.name = `dxMode-${deck.id}`;
      input.value = value;
      input.checked = value === "native";
      label.append(input, ` ${text}`);
      modeLabels.set(value, label);
      options.append(label);
    }
    const optionsNote = el("small");
    options.append(optionsNote);
    const mode = () =>
      options.hidden
        ? "native"
        : /** @type {HTMLInputElement | null} */ (options.querySelector("input:checked"))?.value || "native";

    const cards = el("div", "dx-cards");
    const result = el("section", "dx-result");
    result.hidden = true;
    result.setAttribute("role", "status");
    const recent = el("section", "dx-recent");
    root.append(head, lede, options, cards, result, recent);

    const CARDS = [
      {
        format: "pdf",
        title: "PDF",
        text: "One 1280x720 page per slide, in order. Skipped slides are left out; text stays text and the deck's fonts and images are embedded. A PDF never moves: each slide is finished, or one page per step.",
        button: "Export PDF",
      },
      {
        format: "pptx",
        title: "PowerPoint",
        text: "An editable .pptx: text boxes, bullets, shapes and pictures, speaker notes and the deck's fonts. A slide that builds plays its steps as PowerPoint animations, one click per step.",
        button: "Export PowerPoint",
      },
      {
        format: "gslides",
        title: "Google Slides",
        text: "A new, private Google Slides file in your own Drive, named with the export time and the deck version it came from. Builds become Google Slides animations where Google has the effect. It is a copy: edits there do not come back here.",
        button: "Open in Google Slides",
      },
    ];
    const buttons = new Map();
    const lastLines = new Map();
    // A Google Slides copy uploads with the person's own Google sign-in, which only their computer holds.
    const shown = config.hosted ? CARDS.filter((entry) => entry.format !== "gslides") : CARDS;
    for (const entry of shown) {
      const box = el("article", "dx-card");
      box.dataset.format = entry.format;
      box.append(el("h3", "", entry.title), el("p", "", entry.text));
      const actions = el("div", "dx-actions");
      const button = /** @type {HTMLButtonElement} */ (el("button", "button", entry.button));
      button.type = "button";
      button.addEventListener("click", () => run(entry.format));
      buttons.set(entry.format, button);
      const last = el("span", "dx-last");
      lastLines.set(entry.format, last);
      actions.append(button, last);
      box.append(actions);
      cards.append(box);
    }

    // Record one slide as a GIF: only for a deck with a slide that moves.
    const gifCard = el("article", "dx-card");
    gifCard.dataset.format = "gif";
    gifCard.hidden = true;
    const gifSlide = /** @type {HTMLSelectElement} */ (el("select"));
    gifSlide.setAttribute("aria-label", "Slide to record");
    gifCard.append(
      el("h3", "", "Animated GIF"),
      el(
        "p",
        "",
        "Record one slide as a GIF for anywhere else: it plays the slide as Present does, loops, and opens on the finished slide.",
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

    function download(url) {
      const link = document.createElement("a");
      link.href = url;
      link.download = "";
      document.body.append(link);
      link.click();
      link.remove();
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

    function renderState(state) {
      const stepped = Number(state.stepped_slides) || 0;
      const moving = Array.isArray(state.moving_slides) ? state.moving_slides : [];
      options.hidden = moving.length === 0;
      modeLabels.get("steps").hidden = stepped === 0;
      optionsNote.textContent = `${moving.length === 1 ? "Slide" : "Slides"} ${moving.join(", ")} ${moving.length === 1 ? "moves" : "move"} when presented. The result lists which slides became native animations and which became GIFs, and why.`;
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
      for (const entry of shown) {
        const line = lastLines.get(entry.format);
        const file = state.files?.[entry.format];
        line.replaceChildren();
        if (entry.format === "gslides") {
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
      // The app keeps no history of exports: each card above lists the person's own file still held.
      if (config.hosted) {
        recent.replaceChildren();
        return;
      }
      recent.replaceChildren(el("h3", "", "Recent exports"));
      if (!state.recent?.length) {
        recent.append(el("p", "dx-last", "This deck has not been exported yet."));
        return;
      }
      const rows = el("ol");
      for (const entry of state.recent) {
        const row = el("li");
        const text = el("span", "", entry.summary);
        if (entry.google) text.append(" ", googleLink(entry.google, "Open the copy"));
        row.append(el("time", "", entry.when), text);
        rows.append(row);
      }
      recent.append(rows);
    }

    let ready = Promise.resolve();
    async function refresh() {
      try {
        const response = await fetch(api, { headers: { accept: "application/json" } });
        if (response.ok) renderState(await response.json());
      } catch {
        // The panel still exports; the list fills in on the next refresh.
      }
    }

    function showResult(format, data) {
      result.hidden = false;
      result.dataset.state = "done";
      result.replaceChildren();
      const label =
        format === "pdf"
          ? "PDF"
          : format === "gslides"
            ? "Google Slides copy"
            : format === "gif"
              ? "GIF"
              : "PowerPoint";
      result.append(el("h3", "", `${label} ready`));
      if (format === "gslides" && data.google_slides) {
        const openCopy = googleLink(data.google_slides.url, "Open in Google Slides");
        openCopy.className = "button";
        result.append(openCopy);
        result.append(
          el("p", "", `A new private file in your Google Drive: ${data.google_slides.name}. Made from ${data.source}.`),
        );
        result.append(el("p", "dx-last", config.derivedCopy));
      }
      const where = el("p");
      where.append(
        config.hosted ? "Built " : "Saved to ",
        el("code", "", config.hosted ? data.name : data.file),
        `. ${Math.round(data.bytes / 1024)} KB, ${(data.took_ms / 1000).toFixed(1)} s.`,
      );
      result.append(where);
      if (data.stepped_slides?.length) {
        result.append(el("p", "", `Step by step: slides ${data.stepped_slides.join(", ")}, ending on each finished.`));
      }
      if (data.animations === "none") result.append(el("p", "", "No animations: every slide is finished."));
      if (data.native_slides?.length) {
        result.append(el("p", "", "Native animations, still editable (one click per step):"));
        result.append(
          list(
            data.native_slides,
            (entry) =>
              `Slide ${entry.slide}: ${entry.clicks} ${entry.clicks === 1 ? "click" : "clicks"}, ${entry.effects.join(", ")}`,
          ),
        );
      }
      if (data.gif_slides?.length) {
        result.append(el("p", "", "As GIFs, which play in a slide show but are not editable:"));
        result.append(list(data.gif_slides, (entry) => `Slide ${entry.slide}: ${entry.reason}`));
      }
      if (data.finished_slides?.length) {
        result.append(el("p", "", "Finished, with no motion:"));
        result.append(list(data.finished_slides, (entry) => `Slide ${entry.slide}: ${entry.reason}`));
      }
      if (data.animated_slides?.length) {
        result.append(el("p", "", `As GIFs: slides ${data.animated_slides.join(", ")}.`));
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
            `${data.exported_slides ?? data.slides} slides: ${data.editable_slides} editable, ${data.picture_slides?.length ?? 0} as pictures. Speaker notes on ${data.speaker_notes}.${data.skipped_slides_hidden ? ` Skipped slides kept as hidden slides: ${data.skipped_slides_hidden.join(", ")}.` : ""}`,
          ),
        );
        if (data.picture_slides?.length) {
          result.append(el("p", "", "One picture each (they look like the deck, but their text is not editable):"));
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
      result.replaceChildren(el("h3", "", format === "gslides" ? "Not uploaded to Google Slides" : "Export failed"));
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
      if (busy || !buttons.has(format)) return;
      busy = true;
      root.dataset.busy = format;
      const button = buttons.get(format);
      const label = button.textContent;
      for (const other of buttons.values()) other.disabled = true;
      button.textContent = format === "gif" ? "Recording…" : "Exporting…";
      result.hidden = false;
      result.dataset.state = "working";
      const moving = format !== "pdf" && mode() === "native" && !options.hidden;
      result.replaceChildren(
        el(
          "p",
          "",
          format === "gif" || moving
            ? "Rendering every slide in a headless browser, and playing each slide that moves a frame at a time. A slide that becomes a GIF takes a few seconds."
            : "Rendering every slide in a headless browser. A long deck takes a few seconds.",
        ),
      );
      try {
        if (format === "gif") await ready;
        let response = await fetch(api, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(
            format === "gif"
              ? { format, slide: Number(gifSlide.value) }
              : { format, steps: mode() === "steps", still: format !== "pdf" && mode() === "still" },
          ),
        });
        let data = await response.json().catch(() => ({}));
        // The hosting app answers with a job to ask for until it is done: its proxy would end a
        // request that waits for a long export.
        while (response.ok && data.job) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          response = await fetch(`${api}/jobs/${encodeURIComponent(data.job)}`, {
            headers: { accept: "application/json" },
          });
          const next = await response.json().catch(() => ({}));
          if (response.ok && next.state === "failed") {
            failed(format, next.error || "Export failed", next);
            return;
          }
          // A poll the app refuses (the job is gone after a restart) ends the wait with the app's words.
          data = !response.ok || next.state === "done" ? next : { job: data.job };
        }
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
        delete root.dataset.busy;
        button.textContent = label;
        for (const other of buttons.values()) other.disabled = false;
        refresh();
      }
    }

    function show(format) {
      ready = refresh();
      const button = buttons.get(format);
      if (button && !busy) ready.then(() => button.focus());
    }

    return { root, run, show };
  }

  // A menu item opens the panel over this page; the item's format starts at once.
  document.addEventListener("click", (event) => {
    const target = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
    const item = target?.closest("[data-export-menu] [data-export-format], [data-export-menu] [data-export-open]");
    const menu = item?.closest("[data-export-menu]");
    if (!item || !(menu instanceof HTMLElement) || !menu.dataset.deckId) return;
    event.preventDefault();
    menu.removeAttribute("open");
    const format = item.getAttribute("data-export-format") || "";
    open(
      { id: menu.dataset.deckId, title: menu.dataset.deckTitle || "" },
      { format, start: Boolean(format), from: menu.querySelector("summary") },
    );
  });

  // An old Export page link, or "All export options" without this script, lands with ?export=.
  const params = new URLSearchParams(location.search);
  const wanted = params.get("export");
  const pageMenu = /** @type {HTMLElement | null} */ (document.querySelector("[data-export-menu][data-deck-id]"));
  if (wanted !== null && pageMenu?.dataset.deckId) {
    params.delete("export");
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    open({ id: pageMenu.dataset.deckId, title: pageMenu.dataset.deckTitle || "" }, { format: wanted, start: false });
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
 * What an export request asks for, checked: the exporter's options, and a GIF's slide. Local and
 * hosted exports take the same body, so both answer a bad one in the same words.
 * @param {any} body
 * @returns {{ format: string, slide?: number, options: Parameters<typeof exportDeck>[1] }}
 */
export function parseExportRequest(body) {
  const bad = (message) => new AxiError(message, "VALIDATION_ERROR");
  const format = String(body?.format ?? "");
  if (!Object.hasOwn(EXPORT_FORMATS, format)) {
    throw bad(`Unknown export format "${format}"; use pdf, pptx, gslides or gif`);
  }
  const steps = body?.steps ?? false;
  const animated = body?.animated ?? false;
  const still = body?.still ?? false;
  if (typeof steps !== "boolean" || typeof animated !== "boolean" || typeof still !== "boolean") {
    throw bad("steps, animated and still must be true or false");
  }
  const slide = body?.slide;
  if (format === "gif") {
    if (!Number.isInteger(slide) || slide < 1)
      throw bad("A GIF records one slide: slide must be a whole number from 1");
    return { format, slide, options: { format, slide } };
  }
  if (animated && format === "pdf") throw bad("A PDF cannot move: animated applies to PowerPoint and Google Slides");
  if (still && format === "pdf") throw bad("A PDF never moves: still applies to PowerPoint and Google Slides");
  if ([steps, animated, still].filter(Boolean).length > 1) throw bad("Export one of steps, animated or still");
  return {
    format,
    options: { format: /** @type {"pdf" | "pptx" | "gslides"} */ (format), steps, animated, still },
  };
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
  const clientScript = `(${deckExportClient.toString()})(${JSON.stringify({ derivedCopy: DERIVED_COPY_NOTE }).replaceAll("<", "\\u003c")});\n`;
  // One export at a time per deck, so two clicks never write the same file at once.
  const running = new Map();

  function deckFor(req, res) {
    const dir = resolveDeck(String(req.params.id));
    if (!dir) res.status(404).json({ error: "That deck is not in the library" });
    return dir;
  }

  // The Export page is now a panel on the deck view: an old link lands on the Edit page with the
  // panel open, naming the format it asked for but starting nothing.
  app.get("/deck/:id/export", (req, res) => {
    const id = String(req.params.id);
    if (!resolveDeck(id)) {
      res.redirect(303, "/");
      return;
    }
    const format = String(req.query.format ?? "");
    res.redirect(303, exportPanelUrl(id, Object.hasOwn(EXPORT_FORMATS, format) ? format : ""));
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
    let parsed;
    try {
      parsed = parseExportRequest(req.body);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const { format, options, slide } = parsed;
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
