/* global document, window */

// The browser half of the review build's direct-manipulation channels: the per-slide toolbar and
// direct text editing. `reviewRuntime` is serialized with `toString()` into deck.review.html, so it
// must stay self-contained: no imports, no references to anything outside its own body. The step
// functions from motion.js reach it as its second argument, serialized the same way.
//
// Every toolbar action and text edit is an instant edit (slides/src/instant-edits.js): it goes
// through `window.lavish.deckEdit`, which asks the chrome to apply it to the deck as a version,
// with a typed target (`slide-op`, `slide-text-edit` or `deck-op`) naming the slide by its
// data-slide-id. The page then reloads with the deck as it is, and its "Last change" note can
// undo it. Nothing here goes into the round sent to the agent; only comments do. The motion
// preview is not an edit at all: it puts a slide at a step on the live page only, as Present
// does, and a reload, Edit text or the finished end of the preview shows the slide finished again.

/**
 * @param {{ appName: string, every?: number }} config `every` is deck.json motion.every, how long
 *   Play holds a step on a slide that names no data-play-every
 * @param {{ applyStep: (slide: Element, n: number, forward?: boolean) => { step: number, total: number },
 *   stepTotal: (slide: Element) => number, clearStep: (slide: Element) => void }} motion
 */
export function reviewRuntime(config, motion) {
  const root = document.documentElement;
  const statusEl = document.getElementById("ls-review-status");
  const bannerEl = document.getElementById("ls-edit-banner");
  const lastEl = document.getElementById("ls-last-edit");
  /** @type {Map<string, string>} node id -> its text as built, the `before` of every edit */
  const originals = new Map();
  /** @type {Map<string, Record<string, unknown>>} node id -> its text edit, saved on Done editing */
  const pendingText = new Map();
  let editing = false;
  let saving = false;
  let statusTimer = 0;
  /** @type {{ node: Element, html: string } | null} */
  let focused = null;

  function slides() {
    return Array.from(document.querySelectorAll(".slide[data-slide-id]"));
  }

  function toolsFor(slideId) {
    return document.querySelector('.ls-slide-tools[data-for="' + slideId + '"]');
  }

  function say(message, ms) {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.hidden = false;
    window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => {
      statusEl.hidden = true;
    }, ms || 4000);
  }

  function short(text, max) {
    const flat = String(text).replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
  }

  function describe(slide) {
    const id = slide.getAttribute("data-slide-id") || "";
    const tools = toolsFor(id);
    const title = tools ? tools.getAttribute("data-title") || "" : "";
    const number = slides().indexOf(slide) + 1;
    return { id, number, title, name: "slide " + number + (title ? ' ("' + short(title, 48) + '")' : "") };
  }

  function deckEditApi() {
    const lavish = /** @type {any} */ (window).lavish;
    return lavish && typeof lavish.deckEdit === "function" ? lavish.deckEdit : null;
  }

  // Apply one change at once, as one version. Text edited but not yet saved goes with it, since
  // the page reloads afterwards. Resolves true when the deck changed.
  async function change(items) {
    const deckEdit = deckEditApi();
    if (!deckEdit) {
      say("Open this page in " + config.appName + " to change slides.", 6000);
      return false;
    }
    if (saving) {
      say("Still saving the last change…");
      return false;
    }
    const all = [...pendingText.values(), ...items];
    if (all.length === 0) return false;
    saving = true;
    say("Saving…", 30000);
    // On a hosted deck each slide carries the hash it had when this page was built, which the app
    // checks before it changes the slide: a slide someone changed since is refused, not overwritten.
    const base = {};
    for (const item of all) {
      const id = String(item.slide_id || "");
      const hash = id
        ? slides()
            .find((slide) => slide.getAttribute("data-slide-id") === id)
            ?.getAttribute("data-ls-hash")
        : "";
      if (hash) base[id] = hash;
    }
    const result = await deckEdit({ op: "apply", items: all, base });
    saving = false;
    if (!result || result.error) {
      say("Not changed: " + ((result && result.error) || "no answer from the app"), 9000);
      return false;
    }
    pendingText.clear();
    // The save ends the session as far as the page's reload hold goes: the page reloads after it.
    if (editing) announceEditing(false, true);
    say("Saved: " + result.summary + ". The page updates with it.", 6000);
    return true;
  }

  // The latest Edit-page change, while Undo can still bring the deck back to before it.
  async function showLastChange() {
    const deckEdit = deckEditApi();
    if (!deckEdit || !lastEl) return;
    const answer = await deckEdit({ op: "last" });
    const last = answer && answer.last;
    if (!last || !last.undoable) return;
    const text = lastEl.querySelector(".ls-last-edit-text");
    if (text) text.textContent = "Last change: " + last.summary;
    lastEl.setAttribute("data-snapshot", String(last.snapshot));
    lastEl.hidden = false;
  }

  async function undo() {
    const deckEdit = deckEditApi();
    const snapshot = lastEl ? lastEl.getAttribute("data-snapshot") || "" : "";
    if (!deckEdit || !snapshot || saving) return;
    saving = true;
    const result = await deckEdit({ op: "undo", snapshot });
    saving = false;
    if (!result || result.error) return say("Not undone: " + ((result && result.error) || "no answer"), 9000);
    if (lastEl) lastEl.hidden = true;
    say("Undone: " + result.summary + ". The page updates with it.", 6000);
  }

  // ----- Slide operations -----

  function slideOp(slide, op) {
    const info = describe(slide);
    const target = { type: "slide-op", op, slide_id: info.id, slide_number: info.number };
    if (op === "delete" || op === "keep-variant" || op === "duplicate") change([target]);
    else if (op === "move-up" || op === "move-down") {
      change([{ ...target, op: "move", direction: op === "move-up" ? "up" : "down" }]);
    } else if (op === "skip") change([{ ...target, skip: !slide.hasAttribute("data-skip") }]);
  }

  // ----- Motion: how a slide moves (an instant edit) and a preview of its build -----

  async function playOp(slide, button) {
    const play = button.getAttribute("data-play") || "";
    if (!["still", "steps", "cycle"].includes(play) || button.getAttribute("aria-pressed") === "true") return;
    const info = describe(slide);
    const target = { type: "slide-op", op: "play", play, slide_id: info.id, slide_number: info.number };
    if (!(await change([target]))) return;
    const modes = button.parentElement ? Array.from(button.parentElement.querySelectorAll('[data-ls-op="play"]')) : [];
    // The pressed button shows the choice; a chip beside it would widen the bar.
    for (const mode of modes) mode.setAttribute("aria-pressed", mode === button ? "true" : "false");
  }

  // The deck's switch: deck.json motion.enabled.
  async function deckMotionOp(button) {
    if (button.getAttribute("aria-pressed") === "true") return;
    const enabled = button.getAttribute("data-enabled") === "true";
    const strip = button.closest("#ls-deck-motion");
    if (!strip || !(await change([{ type: "deck-op", op: "motion", enabled }]))) return;
    for (const mode of Array.from(strip.querySelectorAll('[data-ls-op="deck-motion"]')))
      mode.setAttribute("aria-pressed", mode === button ? "true" : "false");
    root.classList.toggle("ls-deck-still", !enabled);
  }

  function jumpTo(slideId) {
    const tools = toolsFor(slideId);
    if (tools) tools.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  /** @type {Map<Element, { step: number, timer: number }>} slides held at a step by the preview */
  const held = new Map();
  const reduceQuery =
    typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  // The motion layer animates only under html.dp-on, as in Present; a viewer who asks for reduced
  // motion gets its fades.
  function animateSteps() {
    root.classList.add("dp-on");
    root.dataset.motion = reduceQuery && reduceQuery.matches ? "reduced" : "full";
  }

  function stepState(slide) {
    const entry = held.get(slide);
    return { total: motion.stepTotal(slide), step: entry ? entry.step : null, playing: !!(entry && entry.timer) };
  }

  function showStep(slide) {
    const tools = toolsFor(slide.getAttribute("data-slide-id") || "");
    if (!tools) return;
    const { total, step, playing } = stepState(slide);
    const label = tools.querySelector(".ls-step-now");
    if (label) {
      label.textContent =
        step === null ? "Finished · " + total + " step" + (total === 1 ? "" : "s") : "Step " + step + " of " + total;
      if (step === null) label.removeAttribute("title");
      else label.setAttribute("title", "Comments on this slide now are about step " + step + " of " + total);
    }
    const prev = tools.querySelector('[data-ls-op="step-prev"]');
    const next = tools.querySelector('[data-ls-op="step-next"]');
    const play = tools.querySelector('[data-ls-op="step-play"]');
    if (prev) /** @type {HTMLButtonElement} */ (prev).disabled = step === 0;
    if (next) /** @type {HTMLButtonElement} */ (next).disabled = step === null;
    if (play) play.textContent = playing ? "❚❚ Pause" : "▶ Play";
    tools.toggleAttribute("data-held", step !== null);
  }

  // A reflowing scene's forward step glides what moved, inside a view transition that names the
  // slide's [data-morph] parts only while it runs (as Present's transitionTo does).
  function morphNames(slide, on) {
    for (const el of Array.from(slide.querySelectorAll("[data-morph]"))) {
      const node = /** @type {HTMLElement} */ (el);
      node.style.setProperty("view-transition-name", on ? "m-" + node.getAttribute("data-morph") : "");
      if (node.hasAttribute("data-morph-text")) node.style.setProperty("view-transition-class", on ? "sw-text" : "");
    }
  }

  function applyAt(slide, n, forward) {
    const apply = () => motion.applyStep(slide, n, forward);
    const doc = /** @type {any} */ (document);
    if (
      !forward ||
      slide.getAttribute("data-step-transition") !== "morph" ||
      typeof doc.startViewTransition !== "function"
    )
      return apply();
    const named = root.dataset.motion === "full";
    if (named) morphNames(slide, true);
    doc.startViewTransition(apply).finished.finally(() => {
      if (named) morphNames(slide, false);
    });
  }

  /** Hold a slide at step n; past its last step it is the finished slide again. */
  function holdAt(slide, n, forward) {
    const { total } = stepState(slide);
    const entry = held.get(slide) || { step: 0, timer: 0 };
    if (n >= total) return finish(slide, forward);
    animateSteps();
    entry.step = Math.max(0, n);
    held.set(slide, entry);
    slide.setAttribute("data-ls-held", "");
    applyAt(slide, entry.step, forward);
    showStep(slide);
  }

  // Back to the finished slide, exactly as the deck file has it. Going forward, the last step
  // still animates in first, and the step state goes once it has arrived.
  function finish(slide, animate) {
    const entry = held.get(slide);
    if (entry) window.clearTimeout(entry.timer);
    held.delete(slide);
    slide.removeAttribute("data-ls-held");
    if (animate && slide.hasAttribute("data-step-now")) {
      applyAt(slide, motion.stepTotal(slide), true);
      window.setTimeout(() => {
        if (!held.has(slide)) motion.clearStep(slide);
      }, 900);
    } else {
      motion.clearStep(slide);
    }
    showStep(slide);
  }

  function pause(slide) {
    const entry = held.get(slide);
    if (!entry || !entry.timer) return;
    window.clearTimeout(entry.timer);
    entry.timer = 0;
    showStep(slide);
  }

  // Play runs the build once from the start (or from where it was paused) to the finished slide,
  // at the slide's data-play-every, else the deck's motion.every.
  function play(slide) {
    const state = stepState(slide);
    if (state.playing) return pause(slide);
    const own = Number(slide.getAttribute("data-play-every"));
    const every = own >= 100 ? own : Number(config.every) >= 100 ? Number(config.every) : 1500;
    if (state.step === null) holdAt(slide, 0, false);
    const entry = held.get(slide);
    if (!entry) return;
    const tick = () => {
      const current = held.get(slide);
      if (current !== entry) return;
      const hold = Number(slide.getAttribute("data-hold" + entry.step));
      entry.timer = window.setTimeout(
        () => {
          if (held.get(slide) !== entry) return;
          holdAt(slide, entry.step + 1, true);
          if (held.get(slide) === entry) tick();
        },
        every * (hold > 0 ? hold : 1),
      );
      showStep(slide);
    };
    tick();
  }

  function stepOp(slide, op) {
    const { total, step } = stepState(slide);
    if (!total) return;
    if (op === "step-play") return play(slide);
    pause(slide);
    if (op === "step-prev") holdAt(slide, step === null ? total - 1 : step - 1, false);
    else if (op === "step-next" && step !== null) holdAt(slide, step + 1, true);
  }

  function finishAll() {
    for (const slide of Array.from(held.keys())) finish(slide, false);
  }

  // Pointing at a slide while it plays stops it at that step, so the comment is about that moment.
  document.addEventListener(
    "pointerdown",
    (event) => {
      const slide =
        /** @type {Element} */ (event.target).closest &&
        /** @type {Element} */ (event.target).closest(".slide[data-ls-held]");
      if (slide) pause(slide);
    },
    true,
  );

  function syncSkip(slide) {
    const tools = toolsFor(slide.getAttribute("data-slide-id") || "");
    if (!tools) return;
    const skipped = slide.hasAttribute("data-skip");
    const badge = /** @type {HTMLElement | null} */ (tools.querySelector(".ls-tools-badge"));
    if (badge) badge.hidden = !skipped;
    const button = tools.querySelector('[data-ls-op="skip"]');
    if (button) {
      button.textContent = skipped ? "Show in presenting" : "Skip in presenting";
      button.setAttribute("aria-pressed", skipped ? "true" : "false");
    }
  }

  // Move after…: a list of the places the slide can go. Picking one moves it at once, with no
  // second confirmation (Undo in the "Last change" note takes it back).
  function openMovePicker(slide) {
    const info = describe(slide);
    const tools = toolsFor(info.id);
    if (!tools) return;
    const picker = /** @type {HTMLElement | null} */ (tools.querySelector(".ls-tools-move"));
    const list = picker && picker.querySelector(".ls-tools-move-list");
    if (!picker || !list) return;
    list.textContent = "";
    const all = slides();
    const index = all.indexOf(slide);
    const place = (after, label) => {
      const option = document.createElement("button");
      option.type = "button";
      option.setAttribute("data-ls-op", "move-to");
      option.setAttribute("data-after", after);
      option.textContent = label;
      list.appendChild(option);
      return option;
    };
    // The slide's current place is shown but cannot be picked, since choosing it moves nothing.
    const here = index > 0 ? all[index - 1].getAttribute("data-slide-id") || "" : "";
    const marked = place("", "To the start");
    all.forEach((other, i) => {
      if (other === slide) return;
      const otherInfo = describe(other);
      const option = place(
        otherInfo.id,
        "After " + (i + 1) + (otherInfo.title ? " · " + short(otherInfo.title, 40) : ""),
      );
      if (otherInfo.id === here) {
        option.disabled = true;
        option.title = "Where this slide is now";
      }
    });
    if (index === 0) {
      marked.disabled = true;
      marked.title = "Where this slide is now";
    }
    picker.hidden = false;
    const first = list.querySelector("button:not(:disabled)");
    if (first) /** @type {HTMLElement} */ (first).focus();
  }

  function moveTo(slide, after) {
    const info = describe(slide);
    const tools = toolsFor(info.id);
    const picker = /** @type {HTMLElement | null} */ (tools && tools.querySelector(".ls-tools-move"));
    const afterSlide = after ? document.querySelector('.slide[data-slide-id="' + after + '"]') : null;
    const target = {
      type: "slide-op",
      op: "move",
      slide_id: info.id,
      slide_number: info.number,
      after: after || null,
      ...(afterSlide ? { after_number: describe(afterSlide).number } : {}),
    };
    if (picker) picker.hidden = true;
    change([target]);
  }

  document.addEventListener("click", (event) => {
    const button =
      /** @type {Element} */ (event.target).closest && /** @type {Element} */ (event.target).closest("[data-ls-op]");
    if (!button) return;
    const tools = button.closest(".ls-slide-tools");
    const slideId = tools ? tools.getAttribute("data-for") : "";
    const slide = slideId ? document.querySelector('.slide[data-slide-id="' + slideId + '"]') : null;
    const op = button.getAttribute("data-ls-op") || "";
    event.preventDefault();
    if (op === "edit-text") return setEditing(!editing);
    if (op === "deck-motion") return deckMotionOp(button);
    if (op === "jump") return jumpTo(button.getAttribute("data-to") || "");
    if (op === "undo") return undo();
    if (!slide) return;
    if (op === "play") return playOp(slide, button);
    if (op === "step-prev" || op === "step-next" || op === "step-play") return stepOp(slide, op);
    if (op === "move-after") return openMovePicker(slide);
    if (op === "move-to") return moveTo(slide, button.getAttribute("data-after") || "");
    if (op === "move-cancel") {
      const picker = tools && tools.querySelector(".ls-tools-move");
      if (picker) /** @type {HTMLElement} */ (picker).hidden = true;
      return;
    }
    slideOp(slide, op);
  });

  // ----- Direct text edits -----

  function units() {
    return Array.from(document.querySelectorAll(".slide [data-node-id]"));
  }

  // The same reading as `unitText` in slide-ids.js: whitespace collapses, <br> breaks a line.
  function textOf(node) {
    let text = "";
    const walk = (current) => {
      for (const child of Array.from(current.childNodes)) {
        if (child.nodeType === 3) text += String(child.nodeValue).replace(/\s+/g, " ");
        else if (child.nodeType === 1) {
          const name = /** @type {Element} */ (child).tagName.toLowerCase();
          if (name === "br") text += "\n";
          else if (name !== "script" && name !== "style") walk(child);
        }
      }
    };
    walk(node);
    return text
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .trim();
  }

  function isRich(node) {
    return Array.from(node.children).some((child) => child.tagName.toLowerCase() !== "br");
  }

  function makeEditable(node) {
    try {
      node.contentEditable = "plaintext-only";
    } catch {
      node.contentEditable = "true";
    }
    if (node.contentEditable !== "plaintext-only") node.contentEditable = "true";
    node.spellcheck = true;
  }

  function setEditing(on) {
    if (!on && focused) /** @type {HTMLElement} */ (focused.node).blur();
    // Text edits act on the finished slide.
    if (on) finishAll();
    editing = on;
    root.classList.toggle("ls-editing", on);
    for (const node of units()) {
      const id = node.getAttribute("data-node-id") || "";
      if (on) {
        if (!originals.has(id)) originals.set(id, textOf(node));
        makeEditable(node);
      } else {
        node.removeAttribute("contenteditable");
      }
    }
    for (const button of Array.from(document.querySelectorAll('[data-ls-op="edit-text"]'))) {
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.textContent = on ? "Done editing" : "Edit text";
    }
    if (bannerEl) bannerEl.hidden = !on;
    // A text-editing session is one change, saved when it ends. A hosted page holds its reload
    // while the session is open and catches up once the save is answered.
    if (!on && pendingText.size) change([]).then((saved) => announceEditing(false, saved));
    else announceEditing(on, true);
  }

  function announceEditing(on, saved) {
    const api = /** @type {any} */ (window).lavish;
    if (api && typeof api.editing === "function") api.editing(on, saved);
  }

  function commit(node) {
    const id = node.getAttribute("data-node-id") || "";
    const before = originals.get(id);
    if (before === undefined) return;
    const after = textOf(node);
    if (after === before) {
      pendingText.delete(id);
      return;
    }
    const slide = node.closest(".slide");
    if (!slide) return;
    const info = describe(slide);
    /** @type {Record<string, unknown>} */
    const target = { type: "slide-text-edit", slide_id: info.id, slide_number: info.number, node: id, before, after };
    if (isRich(node)) {
      const copy = /** @type {Element} */ (node.cloneNode(true));
      for (const el of [copy, ...Array.from(copy.querySelectorAll("[contenteditable]"))])
        el.removeAttribute("contenteditable");
      if (copy.innerHTML.length <= 20000) target.after_html = copy.innerHTML;
    }
    pendingText.set(id, target);
  }

  document.addEventListener(
    "focusin",
    (event) => {
      const node =
        /** @type {Element} */ (event.target).closest &&
        /** @type {Element} */ (event.target).closest("[data-node-id]");
      focused = node && editing ? { node, html: node.innerHTML } : null;
    },
    true,
  );

  document.addEventListener(
    "focusout",
    (event) => {
      const node =
        /** @type {Element} */ (event.target).closest &&
        /** @type {Element} */ (event.target).closest("[data-node-id]");
      if (node && editing) commit(node);
      focused = null;
    },
    true,
  );

  function isTyping(el) {
    if (!el || !el.closest) return false;
    if (el.closest("[data-lavish-ui]")) return true;
    return !!el.closest("input,textarea,select,[contenteditable]:not([contenteditable='false'])");
  }

  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const origin = /** @type {Element} */ (event.composedPath ? event.composedPath()[0] : event.target);
    if (focused && origin === focused.node) {
      // Enter finishes a one-line text; Shift+Enter still breaks the line. Escape drops the edit.
      if (event.key === "Enter" && !event.shiftKey && !focused.node.querySelector("br")) {
        event.preventDefault();
        /** @type {HTMLElement} */ (focused.node).blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        focused.node.innerHTML = focused.html;
        /** @type {HTMLElement} */ (focused.node).blur();
      }
      return;
    }
    if (isTyping(origin)) return;
    if (event.key === "e" || event.key === "E") {
      event.preventDefault();
      setEditing(!editing);
    } else if (event.key === "Escape") {
      const open = Array.from(
        /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".ls-tools-move")),
      ).filter((el) => !el.hidden);
      for (const picker of open) picker.hidden = true;
      if (!open.length && editing) setEditing(false);
    }
  });

  for (const slide of slides()) syncSkip(slide);
  // The SDK's script comes after this one (the app adds it at the end of the body), so the latest
  // change is asked for once the page has loaded.
  if (document.readyState === "complete") showLastChange();
  else window.addEventListener("load", () => showLastChange());
}
