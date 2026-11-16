/* global document, window, location, history, ResizeObserver, requestAnimationFrame */

// The History page (/deck/<id>/history). `deckHistoryPage` is serialized with `toString()` and
// served as /deck-history.js, so it must stay self-contained: no imports, nothing from outside its
// own body. It builds every piece of its UI from text nodes, so a snapshot summary is never parsed
// as HTML. The URL hash (#preview=<id>, #compare=<id>) keeps the open view across a reload.

export function deckHistoryPage() {
  const configNode = document.getElementById("deck-history-config");
  const root = document.getElementById("deckHistoryRoot");
  if (!configNode || !root) return;
  /** @type {{ appName: string, id: string, title: string, editUrl: string }} */
  let config;
  try {
    config = JSON.parse(configNode.textContent || "{}");
  } catch {
    return;
  }
  const apiBase = "/api/deck-history/" + encodeURIComponent(config.id);
  const viewBase = "/deck-history/" + encodeURIComponent(config.id) + "/view/";
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const ICON_BACK =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 18l-6-6 6-6"/></svg>';

  const CSS = `
.dh-root{height:calc(100vh - var(--bar-h));height:calc(100dvh - var(--bar-h));min-width:0}
.dh-card{position:relative;box-sizing:border-box;min-width:0;display:flex;flex-direction:column;height:100%;background:var(--bg-panel);color:var(--fg);overflow:hidden;font-family:var(--font-sans)}
.dh-head{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid var(--border)}
.dh-head-text{flex:1 1 auto;min-width:0}
.dh-kicker{font-size:10px;font-weight:700;letter-spacing:var(--track-label);text-transform:uppercase;color:var(--fg-label)}
.dh-title{margin:2px 0 0;font-size:17px;font-weight:700}
.dh-sub{margin:2px 0 0;font-size:12px;color:var(--fg-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dh-icon-btn{display:flex;align-items:center;justify-content:center;flex:0 0 auto;width:30px;height:30px;border:1px solid var(--border);border-radius:var(--radius-pill);background:transparent;color:var(--fg-muted);cursor:pointer;padding:0}
.dh-icon-btn:hover{color:var(--fg);border-color:var(--border-strong)}
.dh-back{display:none}
.dh-ghost{border:1px solid var(--border);border-radius:var(--radius-md);background:transparent;color:var(--fg-muted);font:700 12px/1 var(--font-sans);padding:8px 11px;cursor:pointer;white-space:nowrap}
.dh-ghost:hover:not(:disabled){color:var(--fg);border-color:var(--border-strong)}
.dh-ghost:disabled{opacity:.5;cursor:not-allowed}
.dh-ghost.dh-danger{color:var(--danger)}
.dh-body{display:grid;grid-template-columns:minmax(300px,380px) minmax(0,1fr);flex:1 1 auto;min-height:0}
.dh-list{overflow-y:auto;border-right:1px solid var(--border);padding:6px 0}
.dh-empty{padding:18px 16px;font-size:13px;line-height:1.5;color:var(--fg-faint)}
.dh-row{padding:12px 16px;border-bottom:1px solid var(--border-subtle);cursor:pointer}
.dh-row:hover{background:var(--ink-600)}
.dh-row.dh-selected{background:var(--ink-600);box-shadow:inset 3px 0 0 var(--accent)}
.dh-row-top{display:flex;align-items:baseline;gap:8px}
.dh-when{font-size:13px;font-weight:700}
.dh-badge{margin-left:auto;padding:2px 7px;border-radius:var(--radius-pill);border:1px solid var(--border);font-size:10px;font-weight:700;letter-spacing:.04em;color:var(--fg-dim);white-space:nowrap}
.dh-badge.dh-round{border-color:var(--amber-700);color:var(--brass-400)}
.dh-badge.dh-manual{border-color:var(--sage-700);color:var(--sage-300)}
.dh-row.dh-note{cursor:default;background:transparent}
.dh-row.dh-note .dh-summary{color:var(--fg-dim)}
.dh-summary{margin:5px 0 0;font-size:12px;line-height:1.45;color:var(--fg-muted);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.dh-meta{margin-top:5px;font-size:11px;color:var(--fg-faint)}
.dh-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
.dh-detail{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--bg)}
.dh-detail-head{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--border-subtle);background:var(--bg-panel)}
.dh-detail-title{flex:1 1 auto;min-width:0;margin:0;font-size:13px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dh-detail-title span{color:var(--fg-faint);font-weight:500}
.dh-link{color:var(--fg-muted);font-size:12px;font-weight:700;text-decoration:none;white-space:nowrap}
.dh-link:hover{color:var(--accent-hover)}
.dh-detail-body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px}
.dh-placeholder{display:grid;place-items:center;height:100%;text-align:center;color:var(--fg-faint);font-size:13px;line-height:1.6;padding:24px}
.dh-placeholder strong{display:block;color:var(--fg);font-size:15px;margin-bottom:4px}
.dh-stage{position:relative;overflow:hidden;border-radius:var(--radius-md);background:var(--bg-bar);height:100%}
.dh-stage iframe{position:absolute;left:0;top:0;border:0;transform-origin:0 0;background:#fff}
.dh-compare-summary{margin:0 0 12px;font-size:13px;color:var(--fg-muted)}
.dh-group{margin:0 0 14px}
.dh-group h4{margin:0 0 6px;font-size:10px;font-weight:700;letter-spacing:var(--track-label);text-transform:uppercase;color:var(--fg-label)}
.dh-change{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;margin:0 0 4px;border:1px solid var(--border-subtle);border-radius:var(--radius-sm);background:var(--bg-panel);color:var(--fg);font:500 12px/1.35 var(--font-sans);text-align:left;cursor:pointer}
.dh-change:hover,.dh-change.dh-selected{border-color:var(--accent)}
.dh-change-num{flex:0 0 auto;min-width:64px;font-weight:700;color:var(--fg-dim);font-variant-numeric:tabular-nums}
.dh-change-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dh-pair-wrap{position:sticky;top:-16px;z-index:1;margin:0 -16px 12px;padding:4px 16px 12px;background:var(--bg);border-bottom:1px solid var(--border-subtle)}
.dh-pair-wrap:empty{display:none}
.dh-pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.dh-pane-label{margin:0 0 6px;font-size:11px;font-weight:700;color:var(--fg-dim)}
.dh-slide{position:relative;overflow:hidden;aspect-ratio:16/9;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-bar)}
.dh-slide iframe{position:absolute;left:0;top:0;width:1280px;height:720px;border:0;transform-origin:0 0;background:#fff}
.dh-slide-none{display:grid;place-items:center;height:100%;font-size:12px;color:var(--fg-faint)}
.dh-status{min-height:18px;line-height:18px;padding:8px 16px;border-top:1px solid var(--border);font-size:12px;color:var(--fg-faint)}
.dh-status.dh-error{color:var(--danger)}
.dh-confirm{position:absolute;inset:0;z-index:2;display:grid;place-items:center;padding:16px;background:rgba(15,17,21,.6)}
.dh-confirm[hidden]{display:none}
.dh-confirm-card{width:min(440px,100%);padding:20px;border:1px solid var(--border-strong);border-radius:var(--radius-lg);background:var(--bg-panel);box-shadow:var(--shadow-floating)}
.dh-confirm-card h3{margin:0 0 8px;font-size:16px}
.dh-confirm-card p{margin:0 0 10px;font-size:13px;line-height:1.5;color:var(--fg-muted)}
.dh-confirm-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.dh-toast{position:fixed;left:50%;bottom:52px;z-index:90;transform:translateX(-50%);max-width:calc(100vw - 32px);padding:10px 14px;border:1px solid var(--border-strong);border-radius:var(--radius-md);background:var(--bg-elevated);color:var(--fg);font:600 13px/1.4 var(--font-sans);box-shadow:var(--shadow-tooltip)}
.dh-toast[hidden]{display:none}
@media (max-width:860px){
  .dh-head{padding:10px 12px}
  .dh-body{grid-template-columns:minmax(0,1fr)}
  .dh-list{border-right:0}
  .dh-card.dh-showing-detail .dh-list{display:none}
  .dh-card:not(.dh-showing-detail) .dh-detail{display:none}
  .dh-card.dh-showing-detail .dh-back{display:flex}
  .dh-pair{grid-template-columns:minmax(0,1fr)}
  .dh-pair-wrap{position:static}
  .dh-snap-text{display:none}
}`;

  /**
   * @param {string} tag
   * @param {Record<string, any>} [props]
   * @param {(Node | string | null | undefined | false)[]} [children]
   */
  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (name === "className") node.className = value;
      else if (name === "text") node.textContent = value;
      else if (name === "html") node.innerHTML = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : String(value));
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function when(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso || "");
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const sameDay = (a, b) =>
      a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const clock = pad(date.getHours()) + ":" + pad(date.getMinutes());
    if (sameDay(date, today)) return "Today " + clock;
    if (sameDay(date, yesterday)) return "Yesterday " + clock;
    const year = date.getFullYear() === today.getFullYear() ? "" : " " + date.getFullYear();
    return date.getDate() + " " + MONTHS[date.getMonth()] + year + " " + clock;
  }

  function badge(entry) {
    if (entry.trigger === "round") return { text: "Round " + Number(entry.round || 0), cls: "dh-round" };
    if (entry.trigger === "apply") return { text: "Before apply", cls: "" };
    if (entry.trigger === "before-restore") return { text: "Before restore", cls: "" };
    if (entry.trigger === "imported") return { text: "Imported backup", cls: "" };
    if (entry.trigger === "split") return { text: "Before split", cls: "" };
    if (entry.trigger === "join") return { text: "Before join", cls: "" };
    if (entry.trigger === "build") return { text: "Before build", cls: "" };
    if (entry.trigger === "slide") return { text: "Before slide edit", cls: "" };
    if (entry.trigger === "values") return { text: "Before values refresh", cls: "" };
    if (entry.trigger === "motion") return { text: "Before motion change", cls: "" };
    if (entry.trigger === "edit") return { text: "Before Edit-page change", cls: "" };
    return { text: "Saved", cls: "dh-manual" };
  }

  async function api(path, options) {
    const response = await fetch(apiBase + path, {
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      ...options,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Request failed (" + response.status + ")");
    return body;
  }

  const style = el("style", { text: CSS });
  document.head.append(style);

  const subtitle = el("p", { className: "dh-sub", id: "deckHistorySub" });
  const snapButton = /** @type {HTMLButtonElement} */ (
    el(
      "button",
      {
        className: "dh-ghost",
        type: "button",
        title: "Take a snapshot of the deck as it is now",
        onclick: () => snapshotNow(),
      },
      ["Snapshot", el("span", { className: "dh-snap-text", text: " now" })],
    )
  );
  const backButton = el("button", {
    className: "dh-icon-btn dh-back",
    type: "button",
    "aria-label": "Back to the snapshot list",
    html: ICON_BACK,
    onclick: () => showList(),
  });
  const list = el("div", { className: "dh-list", role: "list", "aria-label": "Snapshots, newest first" });
  const detail = el("section", { className: "dh-detail", "aria-live": "polite" });
  const status = el("div", { className: "dh-status", role: "status" });
  const confirmTitle = el("h3", { id: "deckHistoryConfirmTitle", text: "Restore this snapshot?" });
  const confirmCopy = el("p");
  const confirmSafety = el("p", {
    text: "The deck as it is now is snapshotted first (Before restore), so you can undo this from History. Nothing is deleted.",
  });
  const confirmGo = /** @type {HTMLButtonElement} */ (
    el("button", { className: "button", type: "button", text: "Restore" })
  );
  const confirmCancel = el("button", {
    className: "dh-ghost",
    type: "button",
    text: "Cancel",
    onclick: () => hideConfirm(),
  });
  const confirm = el(
    "div",
    {
      className: "dh-confirm",
      role: "alertdialog",
      "aria-modal": "true",
      "aria-labelledby": "deckHistoryConfirmTitle",
      hidden: true,
    },
    [
      el("div", { className: "dh-confirm-card" }, [
        confirmTitle,
        confirmCopy,
        confirmSafety,
        el("div", { className: "dh-confirm-actions" }, [confirmCancel, confirmGo]),
      ]),
    ],
  );
  const card = el("div", { className: "dh-card" }, [
    el("header", { className: "dh-head" }, [
      backButton,
      el("div", { className: "dh-head-text" }, [
        el("h1", { className: "dh-title", id: "deckHistoryTitle", text: "History" }),
        subtitle,
      ]),
      snapButton,
    ]),
    el("div", { className: "dh-body" }, [list, detail]),
    status,
    confirm,
  ]);
  const toast = el("div", { className: "dh-toast", role: "status", hidden: true });
  root.append(card);
  document.body.append(toast);

  /** @type {any[]} */
  let snapshots = [];
  // Notes, such as exports: history rows with no snapshot behind them.
  /** @type {any[]} */
  let notes = [];
  let selectedId = "";
  let busy = false;
  /** @type {ResizeObserver | null} */
  let stageObserver = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let toastTimer;

  function setStatus(text, isError = false) {
    status.textContent = text || "";
    status.classList.toggle("dh-error", Boolean(isError));
  }

  function showToast(text) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 6000);
  }

  function applyListing(body) {
    snapshots = Array.isArray(body.snapshots) ? body.snapshots : [];
    notes = Array.isArray(body.notes) ? body.notes : [];
    const lastExport = notes.find((note) => note.trigger === "export");
    subtitle.textContent =
      (snapshots.length === 1 ? "1 snapshot" : snapshots.length + " snapshots") +
      " · full copies in snapshots/ beside deck.html, never deleted" +
      (lastExport ? " · last exported " + when(lastExport.created_at) : "");
    renderList();
  }

  async function refresh() {
    applyListing(await api(""));
  }

  function renderList() {
    list.replaceChildren();
    if (snapshots.length === 0) {
      list.append(
        el("div", { className: "dh-empty" }, [
          "No snapshots yet. " +
            config.appName +
            " takes one automatically before every review round and every apply; use Snapshot now to keep this version.",
        ]),
      );
      if (notes.length === 0) return;
    }
    // Newest first, notes among the snapshots at their own time.
    const rows = [...snapshots, ...notes].sort(
      (a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0),
    );
    for (const entry of rows) {
      if (entry.kind === "note") {
        list.append(
          el("div", { className: "dh-row dh-note", role: "listitem", "data-note": entry.id }, [
            el("div", { className: "dh-row-top" }, [
              el("span", { className: "dh-when", text: when(entry.created_at) }),
              el("span", { className: "dh-badge", text: entry.trigger === "export" ? "Export" : "Note" }),
            ]),
            el("p", { className: "dh-summary", text: entry.summary || "", title: entry.summary || "" }),
            el("div", { className: "dh-meta", text: "Noted in the history; no snapshot taken" }),
          ]),
        );
        continue;
      }
      const mark = badge(entry);
      const missing = entry.exists === false;
      const row = el(
        "div",
        {
          className: "dh-row" + (entry.id === selectedId ? " dh-selected" : ""),
          role: "listitem",
          "data-id": entry.id,
          onclick: (event) => {
            if (event.target instanceof window.HTMLButtonElement) return;
            if (!missing) showPreview(entry);
          },
        },
        [
          el("div", { className: "dh-row-top" }, [
            el("span", { className: "dh-when", text: when(entry.created_at), title: entry.id }),
            el("span", { className: "dh-badge " + mark.cls, text: mark.text }),
          ]),
          el("p", { className: "dh-summary", text: entry.summary || "Snapshot", title: entry.summary || "" }),
          el("div", {
            className: "dh-meta",
            text:
              (entry.slide_count === null ? "" : entry.slide_count + " slides · ") +
              (entry.since_previous || "") +
              (missing ? " · folder removed" : ""),
          }),
          el("div", { className: "dh-actions" }, [
            el("button", {
              className: "dh-ghost",
              type: "button",
              text: "Preview",
              disabled: missing,
              onclick: () => showPreview(entry),
            }),
            el("button", {
              className: "dh-ghost",
              type: "button",
              text: "Compare with current",
              disabled: missing,
              onclick: () => showCompare(entry),
            }),
            el("button", {
              className: "dh-ghost dh-danger",
              type: "button",
              text: "Restore",
              disabled: missing,
              onclick: () => askRestore(entry),
            }),
          ]),
        ],
      );
      list.append(row);
    }
  }

  function select(entry) {
    selectedId = entry ? entry.id : "";
    for (const row of list.querySelectorAll(".dh-row")) {
      row.classList.toggle("dh-selected", row.getAttribute("data-id") === selectedId);
    }
    card.classList.add("dh-showing-detail");
  }

  function showList() {
    card.classList.remove("dh-showing-detail");
  }

  function remember(view, entry) {
    try {
      history.replaceState(null, "", view ? "#" + view + "=" + encodeURIComponent(entry.id) : location.pathname);
    } catch {
      // The view still opens; only a reload forgets it.
    }
  }

  function placeholder() {
    stopObserving();
    detail.replaceChildren(
      el("div", { className: "dh-placeholder" }, [
        el("div", {}, [
          el("strong", { text: "Pick a snapshot" }),
          "Preview shows the deck exactly as it was. Compare lists the slides that changed since, side by side.",
        ]),
      ]),
    );
  }

  function stopObserving() {
    if (stageObserver) stageObserver.disconnect();
    stageObserver = null;
  }

  /** Keep 1280px-wide frames scaled to the width of their box. */
  function observeScale(boxes) {
    stopObserving();
    const fit = () => {
      for (const box of boxes) {
        const frame = box.querySelector("iframe");
        if (!frame) continue;
        const scale = box.clientWidth / 1280;
        frame.style.transform = "scale(" + scale + ")";
        if (box.classList.contains("dh-stage")) {
          frame.style.width = "1280px";
          frame.style.height = Math.ceil(box.clientHeight / scale) + "px";
        }
      }
    };
    stageObserver = new ResizeObserver(fit);
    for (const box of boxes) stageObserver.observe(box);
    requestAnimationFrame(fit);
  }

  function viewUrl(ref, slide) {
    return viewBase + encodeURIComponent(ref) + "/deck.html" + (slide ? "?slide=" + slide : "");
  }

  function frame(src, title) {
    return el("iframe", { src, title, sandbox: "allow-scripts", loading: "lazy", tabindex: "-1" });
  }

  function detailHead(title, meta, extra) {
    return el("div", { className: "dh-detail-head" }, [
      el("h3", { className: "dh-detail-title", title }, [title + " ", el("span", { text: meta })]),
      ...extra,
    ]);
  }

  function showPreview(entry) {
    select(entry);
    remember("preview", entry);
    const stage = el("div", { className: "dh-stage" }, [
      frame(viewUrl(entry.id), "Snapshot " + entry.id + ", read-only"),
    ]);
    detail.replaceChildren(
      detailHead("Preview", "· " + when(entry.created_at) + " · read-only", [
        el("a", {
          className: "dh-link",
          href: viewUrl(entry.id),
          target: "_blank",
          rel: "noopener",
          text: "Open in new tab",
        }),
        el("button", { className: "dh-ghost", type: "button", text: "Compare", onclick: () => showCompare(entry) }),
        el("button", {
          className: "dh-ghost dh-danger",
          type: "button",
          text: "Restore",
          onclick: () => askRestore(entry),
        }),
      ]),
      el("div", { className: "dh-detail-body" }, [stage]),
    );
    observeScale([stage]);
  }

  async function showCompare(entry) {
    select(entry);
    remember("compare", entry);
    stopObserving();
    const body = el("div", { className: "dh-detail-body" }, [
      el("p", { className: "dh-compare-summary", text: "Comparing…" }),
    ]);
    detail.replaceChildren(
      detailHead("Compare", "· " + when(entry.created_at) + " → current deck", [
        el("button", { className: "dh-ghost", type: "button", text: "Preview", onclick: () => showPreview(entry) }),
        el("button", {
          className: "dh-ghost dh-danger",
          type: "button",
          text: "Restore",
          onclick: () => askRestore(entry),
        }),
      ]),
      body,
    );
    let diff;
    try {
      diff = await api("/compare?a=" + encodeURIComponent(entry.id) + "&b=current");
    } catch (error) {
      body.replaceChildren(el("p", { className: "dh-compare-summary", text: String(error.message || error) }));
      return;
    }
    if (selectedId !== entry.id) return;
    const pair = el("div", { className: "dh-pair-wrap" });
    const summary =
      diff.summary === "No slide changes"
        ? "No slide has changed since this snapshot (" + diff.slides_b + " slides)."
        : diff.summary +
          " · " +
          diff.unchanged +
          " unchanged · " +
          diff.slides_a +
          " slides then, " +
          diff.slides_b +
          " now";
    const items = [];
    const group = (label, rows) => {
      if (!rows.length) return null;
      return el("div", { className: "dh-group" }, [
        el("h4", { text: label + " (" + rows.length + ")" }),
        ...rows.map((row) => {
          const item = el(
            "button",
            {
              className: "dh-change",
              type: "button",
              onclick: () => {
                for (const other of items) other.classList.toggle("dh-selected", other === item);
                showPair(pair, entry, row);
              },
            },
            [
              el("span", { className: "dh-change-num", text: row.num }),
              el("span", { className: "dh-change-title", text: row.title || "Untitled slide" }),
            ],
          );
          items.push(item);
          return item;
        }),
      ]);
    };
    body.replaceChildren(
      el("p", { className: "dh-compare-summary", text: summary }),
      pair,
      group(
        "Changed",
        diff.changed.map((row) => ({ ...row, num: row.a === row.b ? "Slide " + row.b : row.a + " → " + row.b })),
      ),
      group(
        "Added since",
        diff.added.map((row) => ({ ...row, num: "Slide " + row.b })),
      ),
      group(
        "Removed since",
        diff.removed.map((row) => ({ ...row, num: "Was " + row.a })),
      ),
      group(
        "Moved",
        diff.moved.map((row) => ({ ...row, num: row.a + " → " + row.b })),
      ),
    );
    if (items[0]) items[0].click();
  }

  function showPair(container, entry, row) {
    const pane = (label, ref, slide) =>
      el("div", {}, [
        el("p", { className: "dh-pane-label", text: label }),
        el(
          "div",
          { className: "dh-slide" },
          slide
            ? [frame(viewUrl(ref, slide), label)]
            : [el("div", { className: "dh-slide-none", text: "Not in this version" })],
        ),
      ]);
    const left = pane(
      row.a ? "Snapshot · slide " + row.a + " · " + when(entry.created_at) : "Snapshot",
      entry.id,
      row.a,
    );
    const right = pane(row.b ? "Current · slide " + row.b : "Current", "current", row.b);
    const grid = el("div", { className: "dh-pair" }, [left, right]);
    container.replaceChildren(grid);
    container.scrollIntoView({ block: "nearest" });
    observeScale([...grid.querySelectorAll(".dh-slide")]);
  }

  function askRestore(entry) {
    confirmTitle.textContent = "Restore " + when(entry.created_at) + "?";
    confirmCopy.textContent =
      (entry.summary || "Snapshot") + " · " + (entry.slide_count === null ? "" : entry.slide_count + " slides");
    confirmGo.onclick = () => restore(entry);
    confirm.hidden = false;
    confirmGo.focus();
  }

  function hideConfirm() {
    confirm.hidden = true;
  }

  async function restore(entry) {
    if (busy) return;
    busy = true;
    confirmGo.disabled = true;
    setStatus("Restoring " + entry.id + "…");
    try {
      const body = await api("/restore", { method: "POST", body: JSON.stringify({ id: entry.id }) });
      selectedId = "";
      applyListing(body);
      hideConfirm();
      showList();
      placeholder();
      remember("", entry);
      showToast(
        "Restored " +
          when(entry.created_at) +
          ". An open Edit tab reloads with it; the previous state is saved as Before restore.",
      );
      setStatus("Restored " + entry.id + ". ", false);
      status.append(el("a", { className: "dh-link", href: config.editUrl, text: "Open it in Edit" }));
    } catch (error) {
      setStatus(String(error.message || error), true);
    } finally {
      busy = false;
      confirmGo.disabled = false;
    }
  }

  async function snapshotNow() {
    if (busy) return;
    busy = true;
    snapButton.disabled = true;
    setStatus("Taking a snapshot…");
    try {
      const body = await api("/snapshot", { method: "POST", body: JSON.stringify({}) });
      applyListing(body);
      const entry = snapshots.find((item) => item.id === body.id);
      setStatus("Saved " + body.id + ".");
      if (entry) showPreview(entry);
    } catch (error) {
      setStatus(String(error.message || error), true);
    } finally {
      busy = false;
      snapButton.disabled = false;
    }
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !confirm.hidden) hideConfirm();
    },
    true,
  );

  placeholder();
  refresh()
    .then(() => {
      const match = /^#(preview|compare)=(.+)$/.exec(location.hash);
      const entry = match && snapshots.find((item) => item.id === decodeURIComponent(match[2]));
      if (!entry || entry.exists === false) return;
      if (match[1] === "compare") showCompare(entry);
      else showPreview(entry);
    })
    .catch((error) => setStatus(String(error.message || error), true));
}
