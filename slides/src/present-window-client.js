/* global document, location, window */

// The browser half of presenting in a window of its own (present-window.js). `presentWindowClient`
// is serialized with `toString()` into the shared top bar (app-nav.js), so it must stay
// self-contained: no imports, no references to anything outside its own body.
//
// A plain click on any link to a deck's Present page (`/deck/<id>/present`, with its `#N` start
// slide) asks the server to open the presentation in an app window. When the server answers `tab`
// (no Chromium browser, the `tab` setting, another computer) or cannot be reached, the link is
// followed as before. A modified or middle click is the browser's own and is left alone, and so is
// a `data-present-here` link, which goes back to a presentation in the window it left.
export function presentWindowClient() {
  const flag = "__slidewrightPresentWindow";
  const scope = /** @type {any} */ (window);
  if (scope[flag]) return;
  scope[flag] = true;

  function notice(text) {
    const node = document.createElement("div");
    node.setAttribute("role", "status");
    node.textContent = text;
    node.style.cssText =
      "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:10px 16px;border-radius:8px;background:rgba(20,20,20,.9);color:#fff;font:500 14px/1.3 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25)";
    document.body.appendChild(node);
    window.setTimeout(() => node.remove(), 4000);
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = /** @type {HTMLElement | null} */ (event.target);
    const link = /** @type {HTMLAnchorElement | null} */ (target && target.closest ? target.closest("a[href]") : null);
    if (!link || (link.target && link.target !== "_self") || link.hasAttribute("data-present-here")) return;
    const url = new URL(link.href, location.href);
    const match = /^\/deck\/([0-9a-f]{16})\/present$/.exec(url.pathname);
    if (url.origin !== location.origin || !match) return;
    event.preventDefault();
    const slide = Number(url.hash.slice(1));
    const follow = () => location.assign(url.href);
    window
      .fetch("/api/present/" + match[1] + "/window", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Number.isInteger(slide) && slide > 0 ? { slide } : {}),
      })
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => {
        if (result && result.window === "app") notice("Presenting in its own window. Press F there for fullscreen.");
        else follow();
      })
      .catch(follow);
  });
}
