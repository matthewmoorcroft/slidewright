/* global document, window, ResizeObserver, MutationObserver, requestAnimationFrame */

// Keeps every slide's Edit-page toolbar on one line, whatever it holds and however narrow the
// frame is. `toolbarFit` is serialized with `toString()` into deck.review.html (like
// `reviewRuntime`), so it must stay self-contained: no imports, nothing outside its own body.
//
// The bar never wraps. When what it holds does not fit, it gives up room in this order, and each
// step is undone when room comes back:
//   1. tags go compact (`ls-compact`: "Skipped in presenting" becomes "Skipped"),
//   2. controls marked `data-ls-rank` move into the "More" menu, lowest rank first,
//   3. only when everything optional is in the menu, the title yields room (`ls-tight`).
// Nothing is removed, only moved, so every control stays one click or key away and the page's click
// handler, which looks controls up by `data-ls-op`, never knows the difference.
//
// A new control joins the bar by carrying `data-ls-rank` (its place in that order) inside one of
// the bar's groups; a new tag goes in `.ls-tools-tags` (give it a short form, or it is clipped).

/** Fit every slide toolbar now and again whenever one changes: its width, its content or the fonts. */
export function toolbarFit() {
  const BAR = ".ls-slide-tools[data-for]";
  /** @type {WeakMap<Element, any>} */
  const states = new WeakMap();

  function stateOf(bar) {
    let state = states.get(bar);
    if (state) return state;
    const items = Array.from(bar.querySelectorAll("[data-ls-rank]")).map((el) => ({
      el,
      home: el.parentElement,
      rank: Number(el.getAttribute("data-ls-rank")) || 0,
    }));
    state = {
      more: bar.querySelector(".ls-tools-more"),
      menu: bar.querySelector(".ls-tools-menu"),
      button: bar.querySelector("[data-ls-more]"),
      items,
      byRank: items.slice().sort((a, b) => a.rank - b.rank),
      homes: Array.from(new Set(items.map((item) => item.home))),
      width: -1,
      busy: false,
      observer: null,
    };
    states.set(bar, state);
    return state;
  }

  function overflows(bar) {
    return bar.scrollWidth > bar.clientWidth + 1;
  }

  // A group whose controls all moved to the menu leaves nothing to draw (its divider included).
  function syncHomes(state) {
    for (const home of state.homes) {
      home.hidden = !state.items.some((item) => item.home === home && item.el.parentElement === home);
    }
  }

  function closeMenu(state) {
    if (!state.menu) return;
    state.menu.hidden = true;
    if (state.button) state.button.setAttribute("aria-expanded", "false");
  }

  function fit(bar) {
    const state = stateOf(bar);
    if (state.busy || !state.more || !state.menu || !bar.clientWidth) return;
    state.busy = true;
    // Put back what the last fit moved, in its original order, then take away only what must go.
    const moved = state.items.filter((item) => item.el.parentElement !== item.home);
    for (const home of new Set(moved.map((item) => item.home))) {
      for (const item of state.items) if (item.home === home) home.appendChild(item.el);
    }
    bar.classList.remove("ls-compact", "ls-tight");
    state.more.hidden = true;
    syncHomes(state);
    if (overflows(bar)) {
      bar.classList.add("ls-compact");
      if (overflows(bar)) {
        state.more.hidden = false;
        for (const item of state.byRank) {
          state.menu.appendChild(item.el);
          syncHomes(state);
          if (!overflows(bar)) break;
        }
        for (const item of state.items) if (item.el.parentElement === state.menu) state.menu.appendChild(item.el);
        if (overflows(bar)) bar.classList.add("ls-tight");
      }
    }
    if (state.more.hidden) closeMenu(state);
    state.width = bar.clientWidth;
    state.busy = false;
    // Our own moves are not changes to react to.
    if (state.observer) state.observer.takeRecords();
  }

  const bars = () => Array.from(document.querySelectorAll(BAR));
  const fitAll = () => {
    for (const bar of bars()) fit(bar);
  };

  const sizes = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const state = stateOf(entry.target);
      if (state.width !== /** @type {HTMLElement} */ (entry.target).clientWidth) fit(entry.target);
    }
  });
  let queued = 0;
  for (const bar of bars()) {
    const state = stateOf(bar);
    // A tag appearing, a label changing or a control being enabled can change what fits.
    state.observer = new MutationObserver(() => {
      if (queued) return;
      queued = requestAnimationFrame(() => {
        queued = 0;
        fitAll();
      });
    });
    state.observer.observe(bar, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    sizes.observe(bar);
  }
  fitAll();
  if (document.fonts) {
    document.fonts.ready.then(fitAll);
    document.fonts.addEventListener("loadingdone", fitAll);
  }
  window.addEventListener("load", fitAll);

  // The More button opens the menu below the bar; Escape, a click elsewhere or any control in the
  // menu closes it.
  document.addEventListener("click", (event) => {
    const target = /** @type {Element} */ (event.target);
    const trigger = target.closest && target.closest("[data-ls-more]");
    for (const bar of bars()) {
      const state = stateOf(bar);
      if (!state.menu) continue;
      if (trigger && bar.contains(trigger)) {
        state.menu.hidden = !state.menu.hidden;
        state.button.setAttribute("aria-expanded", state.menu.hidden ? "false" : "true");
      } else if (!state.menu.hidden && !(state.menu.contains(target) && !target.closest("[data-ls-op]"))) {
        closeMenu(state);
      }
    }
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      for (const bar of bars()) {
        const state = stateOf(bar);
        if (!state.menu || state.menu.hidden) continue;
        closeMenu(state);
        state.button.focus();
        event.stopPropagation();
      }
    },
    true,
  );
}
