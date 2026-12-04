/* global document, location, window */

// The browser half of how Present opens (present-window.js). `presentWindowClient` is serialized
// with `toString()` into the shared top bar (app-nav.js), so it must stay self-contained: no
// imports, no references to anything outside its own body.
//
// A plain click on any link to a deck's Present page (`/deck/<id>/present`, with its `#N` start
// slide) asks the server how to present. By default it answers `tab` and the link is followed in
// the same tab (the presentation goes fullscreen on its first key or click, and Esc comes back).
// When the user chose `app`, the server opens an app window and the page stays where it is. A
// failed or unreachable server also follows the link. A modified or middle click is the browser's
// own and is left alone, and so is a `data-present-here` link, which goes back to a presentation
// in the window it left.
//
// Hovering or focusing the nav's Present item shows "Present on another screen": a new window
// the page opens itself, placed on another display when the browser's Window Management API
// (`getScreenDetails`) is there and the user allows it, and otherwise a window to drag. The page
// the click came from stays as it is. That choice makes no request to the server.
export function presentWindowClient() {
  const flag = "__slidewrightPresentWindow";
  const scope = /** @type {any} */ (window);
  if (scope[flag]) return;
  scope[flag] = true;

  const PRESENT_PATH = /^\/deck\/([0-9a-f]{16})\/present$/;

  function notice(text) {
    const node = document.createElement("div");
    node.setAttribute("role", "status");
    node.textContent = text;
    node.style.cssText =
      "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:10px 16px;border-radius:8px;background:rgba(20,20,20,.9);color:#fff;font:500 14px/1.3 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25)";
    document.body.appendChild(node);
    window.setTimeout(() => node.remove(), 5000);
  }

  /** Where the Present link points now (the review keeps its `#N` at the slide in view). */
  function presentUrl(link) {
    const url = new URL(link.href, location.href);
    return url.origin === location.origin && PRESENT_PATH.test(url.pathname) ? url : null;
  }

  // ---- Present on another screen.
  const SCREEN_WINDOW = "slidewright-present-screen";

  function presentOnAnotherScreen(url) {
    // Open before any await: a pop-up needs the click that asked for it.
    const win = window.open("about:blank", SCREEN_WINDOW, "popup,width=1280,height=720");
    if (!win) {
      notice("The browser blocked the new window. Allow pop-ups for this page and try again.");
      return;
    }
    const go = (message) => {
      try {
        win.location.replace(url.href);
      } catch {
        win.location.href = url.href;
      }
      notice(message);
    };
    const drag = "Presenting in a new window. Drag it to the other screen, then press F for fullscreen.";
    const details = scope.getScreenDetails;
    const extended = window.screen && /** @type {any} */ (window.screen).isExtended;
    if (typeof details !== "function" || extended === false) {
      go(extended === false ? "Only one screen found. Presenting in a new window you can move." : drag);
      return;
    }
    details
      .call(window)
      .then((info) => {
        const here = info.currentScreen;
        const other = info.screens.find(
          (screen) => screen !== here && (screen.left !== here.left || screen.top !== here.top),
        );
        if (!other) {
          go("Only one screen found. Presenting in a new window you can move.");
          return;
        }
        try {
          win.moveTo(other.availLeft, other.availTop);
          win.resizeTo(other.availWidth, other.availHeight);
        } catch {
          /* the browser keeps the window where it is; the user can drag it */
        }
        go("Presenting on the other screen. Click there and press F for fullscreen.");
      })
      .catch(() => go(drag));
  }

  // ---- The Present item's second choice, shown on hover and keyboard focus.
  /** @type {HTMLElement | null} */
  let menu = null;
  /** @type {HTMLAnchorElement | null} */
  let owner = null;
  let hideTimer = 0;

  function hideMenu() {
    window.clearTimeout(hideTimer);
    if (menu) menu.hidden = true;
    if (owner) owner.removeAttribute("aria-expanded");
  }
  function hideSoon() {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hideMenu, 250);
  }
  function showMenu(link) {
    window.clearTimeout(hideTimer);
    if (!presentUrl(link)) return;
    if (!menu) {
      const node = document.createElement("div");
      node.setAttribute("role", "menu");
      node.setAttribute("data-present-menu", "");
      node.style.cssText =
        "position:fixed;z-index:2147483646;min-width:200px;padding:4px;border-radius:8px;background:#fff;color:#1c1b19;border:1px solid rgba(0,0,0,.15);box-shadow:0 6px 20px rgba(0,0,0,.18);font:500 13px/1.3 system-ui,-apple-system,sans-serif";
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.setAttribute("data-present-screen", "");
      item.textContent = "Present on another screen";
      item.style.cssText =
        "display:block;width:100%;text-align:left;padding:8px 10px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer";
      item.addEventListener("pointerenter", () => (item.style.background = "rgba(0,0,0,.08)"));
      item.addEventListener("pointerleave", () => (item.style.background = "transparent"));
      item.addEventListener("focus", () => (item.style.background = "rgba(0,0,0,.08)"));
      item.addEventListener("blur", () => (item.style.background = "transparent"));
      item.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const from = owner;
        hideMenu();
        const url = from && presentUrl(from);
        if (url) presentOnAnotherScreen(url);
      });
      node.appendChild(item);
      node.addEventListener("pointerenter", () => window.clearTimeout(hideTimer));
      node.addEventListener("pointerleave", hideSoon);
      node.addEventListener("focusout", (event) => {
        const next = /** @type {Node | null} */ (event.relatedTarget);
        if (!next || (!node.contains(next) && next !== owner)) hideSoon();
      });
      menu = node;
    }
    owner = link;
    // Right after the link, so Tab from Present lands on the choice.
    if (menu.previousElementSibling !== link) link.insertAdjacentElement("afterend", menu);
    const box = link.getBoundingClientRect();
    menu.hidden = false;
    menu.style.top = Math.round(box.bottom + 4) + "px";
    menu.style.left = Math.max(8, Math.round(Math.min(box.left, window.innerWidth - 220))) + "px";
    link.setAttribute("aria-expanded", "true");
  }

  /** @param {EventTarget | null} target */
  function presentNavLink(target) {
    const node = /** @type {HTMLElement | null} */ (target);
    const link = node && node.closest ? node.closest('a[data-app-nav="present"]') : null;
    return /** @type {HTMLAnchorElement | null} */ (link && !link.hasAttribute("aria-current") ? link : null);
  }

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const link = presentNavLink(event.target);
    if (link) showMenu(link);
  });
  document.addEventListener("pointerout", (event) => {
    if (presentNavLink(event.target)) hideSoon();
  });
  // Escape closes the menu and hands focus back to the link, which must not open it again.
  let restoringFocus = false;
  document.addEventListener("focusin", (event) => {
    const link = presentNavLink(event.target);
    if (link && !restoringFocus) showMenu(link);
  });
  document.addEventListener("focusout", (event) => {
    if (!presentNavLink(event.target)) return;
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (!next || !menu || !menu.contains(next)) hideSoon();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !menu || menu.hidden) return;
      const back = owner;
      const inside = menu.contains(document.activeElement);
      hideMenu();
      if (back && inside) {
        restoringFocus = true;
        back.focus();
        restoringFocus = false;
      }
    },
    true,
  );

  // ---- A plain click on Present.
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = /** @type {HTMLElement | null} */ (event.target);
    const link = /** @type {HTMLAnchorElement | null} */ (target && target.closest ? target.closest("a[href]") : null);
    if (!link || (link.target && link.target !== "_self") || link.hasAttribute("data-present-here")) return;
    const url = presentUrl(link);
    const match = url && PRESENT_PATH.exec(url.pathname);
    if (!url || !match) return;
    event.preventDefault();
    hideMenu();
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
