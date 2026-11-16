/* global document, location, window */

// The Trash page. It lists the decks the server reports as trashed, with the days left before
// each is removed for good, and runs Restore and Delete forever through /api/trash. Like the
// library page it keeps one live-events socket open so the server stays up while it is open.
// Every value from a deck is written with textContent, never as HTML.
const config = JSON.parse(document.getElementById("trash-config")?.textContent || "{}");
const APP_NAME = String(config.appName || "");
const CLI = String(config.cli || "");

const entriesEl = document.getElementById("entries");
const emptyEl = document.getElementById("empty");
const bannerEl = document.getElementById("serverBanner");
const toastEl = document.getElementById("toast");
const forgetDialog = document.getElementById("forgetDialog");
const forgetWhat = document.getElementById("forgetWhat");
const forgetStatus = document.getElementById("forgetStatus");
const forgetConfirm = /** @type {HTMLButtonElement} */ (document.getElementById("forgetConfirm"));

let entries = [];
let forgetting = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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

async function postJson(url) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const help = Array.isArray(data.help) && data.help.length ? ` ${data.help.join(". ")}` : "";
    throw new Error(`${data.error || `Request failed (${response.status})`}.${help}`.replace(/\.\./g, "."));
  }
  return data;
}

function daysLeft(entry) {
  if (entry.days_left <= 0) return "Removed the next time the Trash is listed";
  return `Removed for good in ${entry.days_left} day${entry.days_left === 1 ? "" : "s"}`;
}

function entryRow(entry) {
  const row = el("article", "trash-entry");
  row.dataset.trashId = entry.id;
  const body = el("div", "trash-entry-body");
  body.append(el("h2", "deck-title", entry.title));
  const meta = el("p", "deck-meta");
  const deleted = new Date(entry.deleted_at);
  meta.append(
    el("span", "", `Deleted ${deleted.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`),
    el("span", "", daysLeft(entry)),
  );
  meta.firstElementChild.setAttribute("title", deleted.toLocaleString());
  const where = el("p", "deck-path", displayPath(entry.dir));
  where.title = entry.dir;
  body.append(meta, where);

  const actions = el("div", "deck-actions");
  const restore = el("button", "button", "Restore");
  restore.type = "button";
  restore.addEventListener("click", async () => {
    restore.disabled = true;
    try {
      const restored = await postJson(`/api/trash/${entry.id}/restore`);
      await load();
      toast(`Restored “${restored.title}” to ${displayPath(restored.dir)}.`);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { error: true });
    } finally {
      restore.disabled = false;
    }
  });
  const forget = el("button", "deck-action deck-delete", "Delete forever");
  forget.type = "button";
  forget.addEventListener("click", () => openForgetDialog(entry));
  actions.append(restore, forget);
  row.append(body, actions);
  return row;
}

function render() {
  entriesEl.replaceChildren(...entries.map(entryRow));
  emptyEl.hidden = entries.length > 0;
}

async function load() {
  try {
    const response = await fetch("/api/trash", { cache: "no-store" });
    if (!response.ok) throw new Error(`The Trash could not be read (${response.status})`);
    entries = (await response.json()).entries;
    render();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { error: true });
  }
}

function openForgetDialog(entry) {
  forgetting = entry;
  forgetWhat.textContent = `“${entry.title}”, deleted from ${displayPath(entry.dir)}`;
  forgetStatus.textContent = "";
  forgetStatus.classList.remove("error");
  forgetDialog.hidden = false;
  forgetConfirm.focus();
}

function closeForgetDialog() {
  forgetDialog.hidden = true;
  forgetting = null;
}

document.getElementById("forgetCancel").addEventListener("click", closeForgetDialog);
forgetDialog.addEventListener("click", (event) => {
  if (event.target === forgetDialog) closeForgetDialog();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !forgetDialog.hidden) closeForgetDialog();
});
forgetConfirm.addEventListener("click", async () => {
  if (!forgetting) return;
  const entry = forgetting;
  forgetConfirm.disabled = true;
  try {
    await postJson(`/api/trash/${entry.id}/delete`);
    closeForgetDialog();
    await load();
    toast(`Removed “${entry.title}” for good.`);
  } catch (error) {
    forgetStatus.classList.add("error");
    forgetStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    forgetConfirm.disabled = false;
  }
});

// ---- Server lifetime (as on the library page) ------------------------------------------------

let socket = null;
let retryTimer = null;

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
  current.addEventListener("open", () => {
    bannerEl.hidden = true;
  });
  current.addEventListener("close", () => {
    if (socket !== current) return;
    socket = null;
    bannerEl.textContent = `The ${APP_NAME} server is not running. Run \`${CLI}\` to start it; this page reconnects on its own.`;
    bannerEl.hidden = false;
    scheduleReconnect();
  });
}

window.addEventListener("focus", () => {
  if (socket) load();
});

connect();
load();
