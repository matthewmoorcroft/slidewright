/* global document, location, window, ResizeObserver */

// The deck library page. It lists the decks the server reports, filters them as you type, runs a
// card's actions through /api/library, and keeps one live-events socket open so the server stays
// up while the page is open. Every value from a deck is written with textContent, never as HTML.
const config = JSON.parse(document.getElementById("library-config")?.textContent || "{}");
const APP_NAME = String(config.appName || "");
const CLI = String(config.cli || "");

const decksEl = document.getElementById("decks");
const emptyEl = document.getElementById("empty");
const countEl = document.getElementById("deckCount");
const searchEl = /** @type {HTMLInputElement} */ (document.getElementById("search"));
const rootsEl = document.getElementById("roots");
const hostedSection = document.getElementById("hostedSection");
const hostedDecksEl = document.getElementById("hostedDecks");
const hostedNoteEl = document.getElementById("hostedNote");
const bannerEl = document.getElementById("serverBanner");
const toastEl = document.getElementById("toast");
const newDialog = document.getElementById("newDialog");
const newForm = /** @type {HTMLFormElement} */ (document.getElementById("newForm"));
const newName = /** @type {HTMLInputElement} */ (document.getElementById("newName"));
const newTitle = /** @type {HTMLInputElement} */ (document.getElementById("newDeckTitle"));
const newPacks = document.getElementById("newPacks");
const newStyles = document.getElementById("newStyles");
const newStart = document.getElementById("newStart");
const newAbout = /** @type {HTMLTextAreaElement} */ (document.getElementById("newAbout"));
const newFile = /** @type {HTMLInputElement} */ (document.getElementById("newFile"));
const newLink = /** @type {HTMLInputElement} */ (document.getElementById("newLink"));
const newDone = document.getElementById("newDone");
const newDoneKicker = document.getElementById("newDoneKicker");
const newDoneTitle = document.getElementById("newDoneTitle");
const newDoneBody = document.getElementById("newDoneBody");
const newDoneOpen = /** @type {HTMLButtonElement} */ (document.getElementById("newDoneOpen"));
const newWhere = document.getElementById("newWhere");
const newStatus = document.getElementById("newStatus");
const newCreate = /** @type {HTMLButtonElement} */ (document.getElementById("newCreate"));
const trashLink = document.getElementById("trashLink");
const deleteDialog = document.getElementById("deleteDialog");
const deleteWhat = document.getElementById("deleteWhat");
const deleteStatus = document.getElementById("deleteStatus");
const deleteConfirm = /** @type {HTMLButtonElement} */ (document.getElementById("deleteConfirm"));

let library = { decks: [], roots: [], packs: [], new_deck_root: "", pages: {}, trash: 0 };
let loaded = false;
let highlightId = "";

const thumbObserver = new ResizeObserver((entries) => {
  for (const entry of entries) {
    const box = /** @type {HTMLElement} */ (entry.target);
    box.style.setProperty("--thumb-scale", String(box.clientWidth / 1280));
  }
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function relativeTime(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  return new Date(then).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function displayPath(dir) {
  const home = /^\/(?:Users|home)\/[^/]+/.exec(dir);
  return home ? `~${dir.slice(home[0].length)}` : dir;
}

let toastTimer = null;
function toast(message, { error = false } = {}) {
  toastEl.textContent = message;
  toastEl.classList.toggle("error", error);
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 6000);
}

async function postJson(url, body = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const help = Array.isArray(data.help) && data.help.length ? ` ${data.help.join(". ")}` : "";
    throw new Error(`${data.error || `Request failed (${response.status})`}.${help}`.replace(/\.\./g, "."));
  }
  return data;
}

async function runAction(button, work) {
  const label = [...button.childNodes];
  button.disabled = true;
  try {
    await work();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { error: true });
  } finally {
    button.disabled = false;
    button.replaceChildren(...label);
  }
}

function openForReview(deck, button) {
  button.textContent = "Building…";
  // The Edit page builds the review file and redirects to the deck's review session.
  location.href = `/deck/${deck.id}/edit`;
  return new Promise(() => {});
}

function present(deck, button) {
  button.textContent = "Opening…";
  // The nav's Present page: the deck in the app, one slide at a time (slides/src/present-app.js).
  location.href = `/deck/${deck.id}/present`;
  return new Promise(() => {});
}

async function reveal(deck) {
  await postJson(`/api/library/${deck.id}/reveal`);
  toast(`Opened ${displayPath(deck.dir)} on this computer.`);
}

function pageLink(label, href) {
  const link = /** @type {HTMLAnchorElement} */ (el("a", "deck-action", label));
  link.href = href;
  return link;
}

function actionButton(label, className, handler) {
  const button = el("button", className, label);
  button.type = "button";
  button.addEventListener("click", () => runAction(button, () => handler(button)));
  return button;
}

// A constant icon, so building it from markup never touches deck data.
const FOLDER_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

const TRASH_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';

function folderButton(deck) {
  const button = actionButton("", "deck-action deck-action-icon", () => reveal(deck));
  button.innerHTML = FOLDER_ICON;
  button.title = "Show folder";
  button.setAttribute("aria-label", "Show folder");
  return button;
}

function deleteButton(deck) {
  const button = el("button", "deck-action deck-action-icon deck-delete");
  button.type = "button";
  button.innerHTML = TRASH_ICON;
  button.title = "Delete (move to Trash)";
  button.setAttribute("aria-label", `Delete ${deck.title}`);
  button.addEventListener("click", () => openDeleteDialog(deck));
  return button;
}

// The card's Export menu: the same formats as the Edit page's (export-routes.js). The export
// panel's script (/deck-export.js) opens over the library and starts the format clicked; without
// it each item links to the deck's Edit page with the panel open.
function exportMenu(deck) {
  const menu = el("details", "export-menu");
  menu.dataset.exportMenu = "";
  menu.dataset.deckId = deck.id;
  menu.dataset.deckTitle = deck.title || "";
  const summary = el("summary", "deck-action", "Export");
  summary.title = "Export this deck as PDF, PowerPoint or for Google Slides";
  const items = el("div", "export-menu-list");
  items.setAttribute("role", "menu");
  for (const { format, label, hint } of Array.isArray(config.exportMenu) ? config.exportMenu : []) {
    const link = /** @type {HTMLAnchorElement} */ (el("a", "", label));
    link.href = `/deck/${encodeURIComponent(deck.id)}/edit?export=${encodeURIComponent(format)}`;
    link.dataset.exportFormat = format;
    link.append(el("small", "", hint));
    items.append(link);
  }
  menu.append(summary, items);
  return menu;
}

function deckCard(deck) {
  const card = el("article", "deck-card");
  card.dataset.deckId = deck.id;
  if (deck.id === highlightId) card.classList.add("is-new");

  const thumb = el("div", "deck-thumb");
  if (deck.slides > 0) {
    const frame = document.createElement("iframe");
    frame.title = `First slide of ${deck.title}`;
    frame.loading = "lazy";
    frame.tabIndex = -1;
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.setAttribute("aria-hidden", "true");
    frame.src = `/library/thumb/${deck.id}?v=${encodeURIComponent(deck.edited)}`;
    thumb.append(frame);
    thumbObserver.observe(thumb);
  } else {
    thumb.append(el("span", "deck-thumb-empty", "No slides yet"));
  }
  card.append(thumb);

  const body = el("div", "deck-body");
  body.append(el("h2", "deck-title", deck.title));
  const meta = el("p", "deck-meta");
  const slides = `${deck.slides} slide${deck.slides === 1 ? "" : "s"}`;
  const design = deck.theme ? `${packLabel(deck.pack)} · ${deck.theme}` : packLabel(deck.pack);
  meta.append(el("span", "", slides), el("span", "deck-pack", design), el("span", "", relativeTime(deck.edited)));
  meta.lastElementChild.setAttribute("title", new Date(deck.edited).toLocaleString());
  body.append(meta);
  const where = el("p", "deck-path", displayPath(deck.dir));
  where.title = deck.dir;
  const whereRow = el("div", "deck-where");
  whereRow.append(where, folderButton(deck), deleteButton(deck));
  body.append(whereRow);
  if (deck.error) body.append(el("p", "deck-error", deck.error));

  const actions = el("div", "deck-actions");
  actions.append(
    // "Edit" is the nav's name for the review and edit page, so the card uses the same word.
    actionButton("Edit", "button", (button) => openForReview(deck, button)),
    // The in-app Present page when it exists; otherwise build deck.present.html and open it here.
    library.pages?.present
      ? pageLink("Present", `/deck/${deck.id}/present`)
      : actionButton("Present", "deck-action", (button) => present(deck, button)),
    ...(library.pages?.history ? [pageLink("History", `/deck/${deck.id}/history`)] : []),
    exportMenu(deck),
  );
  body.append(actions);
  card.append(body);
  return card;
}

const HOSTED_ACCESS = { CAN_VIEW: "Can view", CAN_EDIT: "Can edit", CAN_MANAGE: "Can manage" };

// A deck in the hosting app: its Edit page and its presentation open there, where the hosting
// app's own sign-in applies, so the card is two links and no thumbnail.
function hostedCard(deck, base) {
  const card = el("article", "deck-card");
  card.dataset.hostedId = deck.id;
  const thumb = el("div", "deck-thumb");
  thumb.append(el("span", "deck-thumb-empty", "Hosted"));
  card.append(thumb);
  const body = el("div", "deck-body");
  body.append(el("h2", "deck-title", deck.title));
  const meta = el("p", "deck-meta");
  meta.append(el("span", "deck-pack", HOSTED_ACCESS[deck.access] || String(deck.access || "")));
  meta.append(el("span", "", `v${deck.version}`));
  if (deck.published_at) meta.append(el("span", "", relativeTime(deck.published_at)));
  body.append(meta);
  const root = `${base}/deck/${encodeURIComponent(deck.id)}`;
  const open = /** @type {HTMLAnchorElement} */ (el("a", "button", "Open"));
  open.href = `${root}/edit`;
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  const present = pageLink("Present", `${root}/present`);
  present.target = "_blank";
  present.rel = "noopener noreferrer";
  const actions = el("div", "deck-actions");
  actions.append(open, present);
  body.append(actions);
  card.append(body);
  return card;
}

function renderHosted(query) {
  const hosted = library.hosted;
  if (!hosted?.configured) {
    hostedSection.hidden = true;
    return;
  }
  const shown = (hosted.decks || []).filter((deck) => matches({ title: deck.title, dir: "", pack: "" }, query));
  hostedSection.hidden = false;
  hostedDecksEl.replaceChildren(...shown.map((deck) => hostedCard(deck, hosted.url)));
  hostedNoteEl.textContent = hosted.loading
    ? "Loading hosted decks…"
    : hosted.error
      ? hosted.error
      : shown.length === 0
        ? query
          ? "No hosted deck matches."
          : "No hosted decks have been shared with you yet."
        : "";
}

// A pack's display name (it can be renamed; the id in deck.json stays), or the id itself for a
// pack the library does not list, such as one in the deck's own folder.
function packLabel(id) {
  return library.packs?.find((pack) => pack.name === id)?.label ?? id;
}

function matches(deck, query) {
  if (!query) return true;
  const haystack = `${deck.title} ${deck.dir} ${deck.pack} ${packLabel(deck.pack)} ${deck.theme || ""}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

function render() {
  const query = searchEl.value.trim();
  const shown = library.decks.filter((deck) => matches(deck, query));
  thumbObserver.disconnect();
  decksEl.replaceChildren(...shown.map(deckCard));
  renderHosted(query);
  const total = library.decks.length;
  countEl.textContent = !loaded
    ? ""
    : query
      ? `${shown.length} of ${total} deck${total === 1 ? "" : "s"}`
      : `${total} deck${total === 1 ? "" : "s"}`;
  emptyEl.hidden = !loaded || shown.length > 0;
  if (loaded && total === 0) {
    emptyEl.replaceChildren(
      el("h2", "", "No decks yet"),
      el(
        "p",
        "",
        `Create one with New deck, add an existing folder with \`${CLI} deck add <folder>\`, or put deck folders in ${displayPath(library.new_deck_root)}.`,
      ),
    );
  } else if (loaded && shown.length === 0) {
    emptyEl.replaceChildren(el("h2", "", "No matching decks"), el("p", "", "Try another word, or clear the search."));
  }
  trashLink.textContent = library.trash ? `Trash (${library.trash})` : "Trash";
  rootsEl.textContent = library.roots.length
    ? `Scanning ${library.roots.map(displayPath).join(", ")} for deck folders. Add others with \`${CLI} deck add <folder>\`.`
    : "";
}

async function load() {
  try {
    const response = await fetch("/api/library", { cache: "no-store" });
    if (!response.ok) throw new Error(`The library could not be read (${response.status})`);
    library = await response.json();
    loaded = true;
    render();
    // The hosting app is read in the background: the local decks show at once and the hosted ones
    // follow when the server has them.
    if (library.hosted?.loading) setTimeout(load, 1500);
  } catch (error) {
    if (!loaded) toast(error instanceof Error ? error.message : String(error), { error: true });
  }
}

// ---- New deck --------------------------------------------------------------------------------

// The pack the New deck dialog has selected.
function chosenPack() {
  const checked = /** @type {HTMLInputElement | null} */ (newPacks.querySelector("input:checked"));
  return checked ? checked.value : "";
}

// One pack in the New deck dialog: its name, colours and principles summary, and a link to it.
function packOption(pack, checked) {
  const label = el("label", "np-pack");
  const input = /** @type {HTMLInputElement} */ (el("input"));
  input.type = "radio";
  input.name = "pack";
  input.value = pack.name;
  input.checked = checked;
  input.addEventListener("change", fillThemes);
  const name = el("span", "np-pack-name", pack.label);
  if (pack.source === "user") name.append(document.createTextNode(" "), el("span", "dz-badge is-yours", "Yours"));
  label.append(input, name);
  if (pack.swatches?.length) {
    const strip = el("span", "dz-swatches");
    strip.setAttribute("aria-hidden", "true");
    for (const swatch of pack.swatches) {
      const chip = el("span");
      chip.style.backgroundColor = swatch.value;
      strip.append(chip);
    }
    label.append(strip);
  }
  if (pack.summary) label.append(el("span", "np-pack-summary", pack.summary));
  const more = /** @type {HTMLAnchorElement} */ (el("a", "np-pack-link", "See its principles"));
  more.href = `/designs/${encodeURIComponent(pack.name)}#principles`;
  label.append(more);
  return label;
}

// The colour style the New deck dialog has selected ("" for the pack's default).
function chosenStyle() {
  const checked = /** @type {HTMLInputElement | null} */ (newStyles.querySelector("input:checked"));
  return checked ? checked.value : "";
}

// The pack's colour styles, each as the same sample slide rendered in it, so the choice shows
// how a slide will look. A pack with no styles offers none; one with no default style also
// offers its plain look as "Default".
function fillThemes() {
  const pack = library.packs.find((entry) => entry.name === chosenPack());
  const styles = pack?.styles || [];
  const choices = styles.some((style) => style.default)
    ? styles
    : styles.length
      ? [{ name: "", label: "Default", description: "The pack without a colour style", default: true }, ...styles]
      : [];
  newStyles.hidden = choices.length === 0;
  const options = choices.map((style) => {
    const label = el("label", "np-style");
    const input = /** @type {HTMLInputElement} */ (el("input"));
    input.type = "radio";
    input.name = "theme";
    input.value = style.name;
    input.checked = style.default;
    label.append(input);
    if (pack.sample_template) {
      const thumb = el("span", "deck-thumb np-style-thumb");
      const frame = document.createElement("iframe");
      frame.title = `${style.label} colour style`;
      frame.tabIndex = -1;
      frame.setAttribute("sandbox", "allow-same-origin");
      frame.setAttribute("aria-hidden", "true");
      const query = style.name ? `&theme=${encodeURIComponent(style.name)}` : "";
      frame.src = `/designs/${encodeURIComponent(pack.name)}/files/templates/${encodeURIComponent(pack.sample_template)}/index.html?preview${query}`;
      thumb.append(frame);
      label.append(thumb);
      thumbObserver.observe(thumb);
    }
    label.append(el("span", "np-style-name", style.label));
    if (style.description) label.append(el("span", "np-style-desc", style.description));
    return label;
  });
  newStyles.replaceChildren(el("legend", "", "Colour style"), ...options);
}

function chosenStart() {
  const checked = /** @type {HTMLInputElement | null} */ (newStart.querySelector("input:checked"));
  return checked ? checked.value : "starter";
}

const CREATE_LABELS = { starter: "Create deck", prompt: "Create and queue the first draft", existing: "Import deck" };

function showStart() {
  const start = chosenStart();
  for (const section of newForm.querySelectorAll(".np-section")) {
    /** @type {HTMLElement} */ (section).hidden = /** @type {HTMLElement} */ (section).dataset.start !== start;
  }
  newAbout.required = start === "prompt";
  newCreate.textContent = CREATE_LABELS[start] || CREATE_LABELS.starter;
}

function openNewDialog(preferred = "") {
  const wanted = [preferred, chosenPack(), library.default_pack].find((name) =>
    library.packs.some((pack) => pack.name === name),
  );
  const selected = wanted || library.packs[0]?.name || "";
  newPacks.replaceChildren(
    el("legend", "", "Design pack"),
    ...library.packs.map((pack) => packOption(pack, pack.name === selected)),
  );
  fillThemes();
  showStart();
  newWhere.textContent = library.new_deck_root ? `Created in ${displayPath(library.new_deck_root)}.` : "";
  newStatus.textContent = "";
  newStatus.classList.remove("error");
  newForm.hidden = false;
  newDone.hidden = true;
  newDialog.hidden = false;
  newName.focus();
}

function closeNewDialog() {
  newDialog.hidden = true;
}

// Queue the first-draft request where the Edit page keeps its queued notes, so it opens with the
// request waiting as the user's own note. Returns false when this browser keeps no tab storage.
function queueFirstDraft(firstDraft) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(firstDraft.storage_key) || "[]");
    const queue = Array.isArray(stored) ? stored : [];
    if (!queue.some((item) => item && item.prompt === firstDraft.prompt.prompt)) queue.push(firstDraft.prompt);
    sessionStorage.setItem(firstDraft.storage_key, JSON.stringify(queue));
    return true;
  } catch {
    return false;
  }
}

function copyRow(text) {
  const row = el("div", "np-copy");
  row.append(el("code", "", text));
  const button = el("button", "deck-action", "Copy");
  button.type = "button";
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy";
    }
  });
  row.append(button);
  return row;
}

let doneDeckId = "";

function showDone({ kicker, title, body, deckId }) {
  doneDeckId = deckId;
  newDoneKicker.textContent = kicker;
  newDoneTitle.textContent = title;
  newDoneBody.replaceChildren(...body);
  newForm.hidden = true;
  newDone.hidden = false;
  newDoneOpen.focus();
}

function promptDone(created) {
  const queued = queueFirstDraft(created.first_draft);
  const body = [
    el(
      "p",
      "share-note",
      queued
        ? "The first-draft request is queued on the deck's Edit page as your note. Send it when your agent is listening; you can remove it or add more first."
        : `Open the Edit page and send this note: “${created.first_draft.prompt.prompt}”.`,
    ),
    el("p", "share-note", "No agent is listening to this deck yet. Ask your agent:"),
    copyRow(created.first_draft.ask),
    el("p", "share-note", "or run this where your agent works, so it picks up the request:"),
    copyRow(created.first_draft.command),
  ];
  if (created.guidelines?.length) {
    body.push(el("p", "share-note", `Deck guidelines added: ${created.guidelines.join("; ")}.`));
  }
  showDone({ kicker: "From a prompt", title: `Created ${displayPath(created.dir)}`, body, deckId: created.id });
}

function importDone(imported) {
  const kinds = Object.entries(imported.imported_as || {})
    .map(([kind, count]) => `${count} ${kind}`)
    .join(", ");
  const body = [
    el(
      "p",
      "share-note",
      `Imported ${imported.slides} slide${imported.slides === 1 ? "" : "s"}${kinds ? ` (${kinds})` : ""}.`,
    ),
  ];
  if (imported.lost?.length) {
    body.push(el("p", "share-note", "Did not carry over, listed in import-report.md for the first round:"));
    const list = el("ul", "np-lost");
    for (const line of imported.lost) list.append(el("li", "", line));
    body.push(list);
  } else {
    body.push(el("p", "share-note", "Everything carried over."));
  }
  showDone({
    kicker: "From an existing deck",
    title: `Created ${displayPath(imported.dir)}`,
    body,
    deckId: imported.id,
  });
}

async function importDeck(fields) {
  const file = newFile.files?.[0];
  const link = newLink.value.trim();
  if (file && link) throw new Error("Choose a file or paste a link, not both.");
  if (link) return postJson("/api/library/import", { ...fields, link });
  if (!file) throw new Error("Choose a .pptx file or paste a Google Slides link.");
  const query = new URLSearchParams({ ...fields, file: file.name });
  const response = await fetch(`/api/library/import?${query}`, {
    method: "POST",
    headers: { "content-type": String(config.pptxMime || "application/octet-stream") },
    body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const help = Array.isArray(data.help) && data.help.length ? ` ${data.help.join(". ")}` : "";
    throw new Error(`${data.error || `Request failed (${response.status})`}.${help}`.replace(/\.\./g, "."));
  }
  return data;
}

newName.addEventListener("input", () => {
  newTitle.placeholder = newName.value.trim() || "Shown on the cover slide";
});
newStart.addEventListener("change", showStart);
newFile.addEventListener("change", () => {
  const file = newFile.files?.[0];
  if (file && !newName.value.trim()) newName.value = file.name.replace(/\.pptx$/i, "");
});
document.getElementById("newDeck").addEventListener("click", () => openNewDialog());
document.getElementById("newClose").addEventListener("click", closeNewDialog);
document.getElementById("newCancel").addEventListener("click", closeNewDialog);
document.getElementById("newDoneClose").addEventListener("click", closeNewDialog);
newDoneOpen.addEventListener("click", () => {
  if (doneDeckId) location.href = `/deck/${doneDeckId}/edit`;
});
newDialog.addEventListener("click", (event) => {
  if (event.target === newDialog) closeNewDialog();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !newDialog.hidden) closeNewDialog();
});
newForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const start = chosenStart();
  newCreate.disabled = true;
  newStatus.classList.remove("error");
  newStatus.textContent = start === "existing" ? "Importing…" : "Creating…";
  try {
    const fields = { name: newName.value, title: newTitle.value, pack: chosenPack(), theme: chosenStyle() };
    let created;
    if (start === "existing") created = await importDeck(fields);
    else if (start === "prompt") {
      created = await postJson("/api/library/new", {
        ...fields,
        start,
        about: newAbout.value,
        audience: /** @type {HTMLInputElement} */ (document.getElementById("newAudience")).value,
        goal: /** @type {HTMLInputElement} */ (document.getElementById("newGoal")).value,
        points: /** @type {HTMLTextAreaElement} */ (document.getElementById("newPoints")).value,
        length: /** @type {HTMLSelectElement} */ (document.getElementById("newLength")).value,
        context: /** @type {HTMLTextAreaElement} */ (document.getElementById("newContext")).value,
        notes: /** @type {HTMLTextAreaElement} */ (document.getElementById("newNotes")).value,
      });
    } else created = await postJson("/api/library/new", fields);
    highlightId = created.id;
    newForm.reset();
    searchEl.value = "";
    await load();
    if (start === "prompt") promptDone(created);
    else if (start === "existing") importDone(created);
    else {
      closeNewDialog();
      toast(`Created ${displayPath(created.dir)}. Open it for review, or ask your agent to draft it.`);
      document.querySelector(`[data-deck-id="${created.id}"]`)?.scrollIntoView({ block: "nearest" });
    }
  } catch (error) {
    newStatus.classList.add("error");
    newStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    newCreate.disabled = false;
  }
});

searchEl.addEventListener("input", render);

// ---- Delete ----------------------------------------------------------------------------------
// Delete moves the deck folder to the Trash after one confirmation; the Trash page restores it.

let deleting = null;

function openDeleteDialog(deck) {
  deleting = deck;
  deleteWhat.textContent = `“${deck.title}” in ${displayPath(deck.dir)}`;
  deleteStatus.textContent = "";
  deleteStatus.classList.remove("error");
  deleteDialog.hidden = false;
  deleteConfirm.focus();
}

function closeDeleteDialog() {
  deleteDialog.hidden = true;
  deleting = null;
}

document.getElementById("deleteCancel").addEventListener("click", closeDeleteDialog);
deleteDialog.addEventListener("click", (event) => {
  if (event.target === deleteDialog) closeDeleteDialog();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !deleteDialog.hidden) closeDeleteDialog();
});
deleteConfirm.addEventListener("click", async () => {
  if (!deleting) return;
  const deck = deleting;
  deleteConfirm.disabled = true;
  deleteStatus.textContent = "Moving to Trash…";
  try {
    const trashed = await postJson(`/api/library/${deck.id}/delete`);
    closeDeleteDialog();
    await load();
    toast(`Moved “${trashed.title}” to the Trash. It is removed for good after ${trashed.days_left} days.`);
  } catch (error) {
    deleteStatus.classList.add("error");
    deleteStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    deleteConfirm.disabled = false;
  }
});

// ---- Server lifetime -------------------------------------------------------------------------
// The open socket is what keeps the server from idling out. When the server goes away (it was
// stopped, or replaced by a newer one), the page says so and reconnects once /health answers.

let socket = null;
let retryTimer = null;

function showBanner(message) {
  bannerEl.textContent = message;
  bannerEl.hidden = !message;
}

async function healthy() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch("/health", { cache: "no-store", signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (await healthy()) {
      connect();
      load();
    } else {
      scheduleReconnect();
    }
  }, 3000);
}

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const current = new WebSocket(`${protocol}//${location.host}/events/${encodeURIComponent(config.eventsKey)}`);
  socket = current;
  current.addEventListener("open", () => showBanner(""));
  current.addEventListener("close", () => {
    if (socket !== current) return;
    socket = null;
    showBanner(`The ${APP_NAME} server is not running. Run \`${CLI}\` to start it; this page reconnects on its own.`);
    scheduleReconnect();
  });
}

// Decks change outside this page (the agent drafts, a new folder lands in a root), so coming back
// to the tab refreshes the list.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && socket) load();
});
window.addEventListener("focus", () => {
  if (socket) load();
});

connect();
// `/?new=<pack>` (the Designs page's "New deck with this design") opens New deck on that pack.
const requestedPack = new URLSearchParams(location.search).get("new");
load().then(() => {
  if (requestedPack === null) return;
  window.history.replaceState(null, "", "/");
  openNewDialog(requestedPack);
});
