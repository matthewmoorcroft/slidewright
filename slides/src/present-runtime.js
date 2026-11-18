/* global document, history, location, screen, window */

// The browser half of `deck present`. `presentRuntime` and `chartDefaults` are serialized with
// `toString()` into deck.present.html, so each must stay self-contained: no imports, no references
// to anything outside its own body. The step functions from motion.js reach the runtime as its
// second argument, serialized the same way.

// Runs at the start of <body>, after the head's libraries and before the slides' own chart scripts,
// so Chart.js draws still and at a resolution that stays sharp when the slide is scaled up.
export function chartDefaults(animations) {
  const Chart = /** @type {any} */ (window).Chart;
  if (!Chart || !Chart.defaults) return;
  if (!animations) Chart.defaults.animation = false;
  const backing = (window.devicePixelRatio || 1) * Math.max(1, (screen.width || 1280) / 1280);
  Chart.defaults.devicePixelRatio = Math.min(4, Math.max(2, backing));
}

/**
 * Runs at the end of <body>. One file serves three views, picked by `?view=`:
 * audience (default, the projector), presenter (notes, timer, current and next slide) and embed
 * (a bare slide the presenter view frames as its previews). The views keep in step by exchanging
 * `{index, blank, at}`; the newest `at` wins, and on a tie the audience view does.
 *
 * The first key or click in the audience view goes fullscreen, and a hint says so, because a
 * presentation opened in a browser tab still shows the address bar and tabs until then.
 * `leave` is set only when the app serves the deck: Esc in the audience view then closes the
 * presentation (and its presenter window) and goes back to where it was opened from: a window
 * opened for it closes, and the tab it replaced steps back to the page it left. The offline file
 * has no `leave`.
 * `alive` is set only when the app serves the deck: the audience and presenter views fetch it every
 * `aliveEveryMs` so the server knows a presentation is open and does not shut down mid-talk.
 * The toolbars carry no motion, play or export controls: how a deck and its slides move is set on
 * the Edit page, and exports are made on the Export page. M and A stay as keys, for a live change
 * mid-talk that is never saved.
 * `motion` ("on" or "off") is the deck's motion setting; M turns it off or on live, in both views.
 * Next and previous walk a slide's steps (motion.js) before they leave it, and going back lands on
 * the finished previous slide. Motion off is still: every slide shows finished, with no build,
 * cycle or morph, and next and previous move a slide at a time. A viewer who asks for reduced
 * motion keeps the steps, with fades instead of travel.
 * `play` and `every` are the deck's play mode for stepped slides that name no data-play: a slide
 * that cycles plays its steps by itself and starts again, and Next and previous leave it. A
 * switches the current slide between steps and a cycle until the slide changes. A cycle plays only
 * at full motion and while the screen shows; otherwise it is steps.
 * @param {{ title: string, leave?: { url: string, label?: string }, alive?: string,
 *   aliveEveryMs?: number, motion?: "on" | "off", play?: "steps" | "cycle", every?: number }} config
 * @param {{ applyStep: (slide: Element, n: number, forward?: boolean) => { step: number, total: number },
 *   stepTotal: (slide: Element) => number }} motion
 */
export function presentRuntime(config, motion) {
  const NS = "deck-present";
  const params = new URLSearchParams(location.search);
  const requested = params.get("view");
  const VIEW = requested === "presenter" || requested === "embed" ? requested : "audience";
  const root = document.documentElement;
  root.classList.add("dp-on", "dp-view-" + VIEW);

  // Every top-level slide, skipped ones included, so slide N (`#N`, the review's start slide, a
  // typed number) is the deck's slide N.
  const slides = Array.from(document.querySelectorAll(".slide")).filter(
    (el) => !(el.parentElement && el.parentElement.closest(".slide")),
  );
  const total = slides.length;
  if (total === 0) return;

  // A slide marked `data-skip` stays in the deck but is stepped over when presenting; typing its
  // number still shows it.
  const skipped = slides.map((slide) => slide.hasAttribute("data-skip") && slide.getAttribute("data-skip") !== "false");
  const notes = slides.map((slide) => {
    let aside = slide.querySelector(".speaker-notes");
    const sibling = slide.nextElementSibling;
    if (!aside && sibling && sibling.matches(".speaker-notes")) aside = sibling;
    return aside ? aside.innerHTML.trim() : "";
  });

  // Steps: each slide's build runs before the slide moves on. Previews (embeds) never animate. A
  // still slide (data-play="still", its motion off on the Edit page) has none: it shows finished,
  // and with the deck's motion off every slide does (`walks`).
  const still = slides.map((slide) => slide.getAttribute("data-play") === "still");
  const stepTotals = slides.map((slide, i) => (still[i] ? 0 : motion.stepTotal(slide)));
  const reduceQuery =
    typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  function showMotion(on) {
    root.dataset.motion = !on ? "off" : reduceQuery && reduceQuery.matches ? "reduced" : "full";
    root.dataset.presentAnimations = on ? "on" : "off";
  }

  // Morphs: a change into (or, going back, out of) a slide marked data-transition="morph", or a
  // forward step on a slide marked data-step-transition="morph", runs inside a view transition,
  // which pairs elements sharing a data-morph name. The names exist only while one runs, so a
  // name repeated on every slide never collides. Reduced motion crossfades with no names; motion
  // off, or a browser without the API, changes at once.
  function morphNames(slide, on) {
    for (const el of Array.from(slide.querySelectorAll("[data-morph]"))) {
      const node = /** @type {HTMLElement} */ (el);
      node.style.setProperty("view-transition-name", on ? "m-" + node.getAttribute("data-morph") : "");
      if (node.hasAttribute("data-morph-text")) node.style.setProperty("view-transition-class", on ? "sw-text" : "");
    }
  }
  function transitionTo(fromIndex, fromStep, apply) {
    const from = slides[fromIndex];
    const to = slides[state.index];
    const forward = state.index > fromIndex || (state.index === fromIndex && state.step > fromStep);
    const morph =
      VIEW !== "embed" &&
      state.motion &&
      typeof (/** @type {any} */ (document).startViewTransition) === "function" &&
      ((state.index !== fromIndex &&
        (forward ? to : from).getAttribute("data-transition") === "morph" &&
        !still[forward ? state.index : fromIndex]) ||
        (state.index === fromIndex && forward && to.getAttribute("data-step-transition") === "morph"));
    if (!morph) return apply();
    const named = root.dataset.motion === "full";
    if (named) morphNames(from, true);
    const transition = /** @type {any} */ (document).startViewTransition(() => {
      if (named) {
        morphNames(from, false);
        morphNames(to, true);
      }
      apply();
    });
    transition.finished.finally(() => morphNames(to, false));
  }

  // Anything in <body> that is neither a slide, nor holds one, nor a script or style would show
  // behind the letterbox; hide it.
  for (const child of Array.from(document.body.children)) {
    if (/^(SCRIPT|STYLE|TEMPLATE)$/.test(child.tagName)) continue;
    if (child.matches(".slide") || child.querySelector(".slide")) continue;
    child.classList.add("dp-hidden");
  }

  const baseUrl = location.href.split(/[?#]/)[0];
  const clamp = (i) => Math.max(0, Math.min(total - 1, i));
  // Storage is named, not passed: in the app the page has an opaque origin, where merely reading
  // `window.localStorage` throws.
  const readStore = (name, key) => {
    try {
      return /** @type {Storage} */ (/** @type {any} */ (window)[name]).getItem(key);
    } catch {
      return null;
    }
  };
  const writeStore = (name, key, value) => {
    try {
      /** @type {Storage} */ (/** @type {any} */ (window)[name]).setItem(key, value);
    } catch {
      /* storage can be unavailable; the setting simply is not remembered */
    }
  };
  const el = (tag, attrs, text) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
    if (text) node.textContent = text;
    return node;
  };

  function indexFromHash() {
    const match = /^#(\d+)$/.exec(location.hash);
    return match ? clamp(Number(match[1]) - 1) : null;
  }

  // The nearest slide that is not skipped, looking from `from` in `step` direction (from included).
  function shown(from, step) {
    for (let i = from; i >= 0 && i < total; i += step) if (!skipped[i]) return i;
    return null;
  }
  const firstShown = () => shown(0, 1) ?? 0;
  const lastShown = () => shown(total - 1, -1) ?? total - 1;

  // `play` is the presenter's live choice for the current slide (A); null means the slide's own.
  const state = {
    index: indexFromHash() ?? 0,
    step: 0,
    blank: false,
    motion: config.motion !== "off" && VIEW !== "embed",
    play: /** @type {"steps" | "cycle" | null} */ (null),
    at: 0,
  };
  // Whether next and back walk a slide's steps: with motion off they move a slide at a time, and
  // a slide lands at its last step, which is the finished slide.
  const walks = () => state.motion;
  const landingStep = (index) => (walks() ? 0 : stepTotals[index]);
  if (VIEW !== "embed") state.step = landingStep(state.index);
  showMotion(state.motion);
  if (reduceQuery && typeof reduceQuery.addEventListener === "function") {
    reduceQuery.addEventListener("change", () => {
      showMotion(state.motion);
      schedulePlay();
    });
  }

  // ---- Play modes: a slide's data-play, else the deck's; A overrides it for the current slide.
  const playOf = (index) => {
    const own = slides[index].getAttribute("data-play");
    const chosen = index === state.index && state.play ? state.play : own === "steps" || own === "cycle" ? own : null;
    return chosen || (config.play === "cycle" ? "cycle" : "steps");
  };
  // Whether a slide plays itself right now: a cycle at full motion. Reduced motion or motion off
  // makes it steps the presenter walks, so nothing on the screen moves on its own.
  const cycles = (index) =>
    stepTotals[index] > 0 && playOf(index) === "cycle" && state.motion && root.dataset.motion === "full";
  // Only one window drives a cycle: the audience view, or a presenter view that has no audience.
  let heardAudience = false;
  let playTimer = 0;
  function schedulePlay() {
    window.clearTimeout(playTimer);
    if (VIEW === "embed" || (VIEW === "presenter" && heardAudience)) return;
    if (state.blank || !cycles(state.index)) return;
    const slide = slides[state.index];
    const own = Number(slide.getAttribute("data-play-every"));
    const every = own >= 100 ? own : Number(config.every) >= 100 ? Number(config.every) : 1500;
    const last = state.step >= stepTotals[state.index];
    const hold = Number(slide.getAttribute("data-hold" + state.step));
    playTimer = window.setTimeout(
      () => change({ step: last ? 0 : state.step + 1, auto: true }),
      every * (hold > 0 ? hold : last ? 2 : 1),
    );
  }
  // Opening on a skipped slide (a start link from the review) begins at the next one shown.
  if (VIEW === "audience" && skipped[state.index]) state.index = shown(state.index, 1) ?? shown(state.index, -1) ?? 0;
  /** @type {HTMLElement | null} */
  let counter = null;
  // Digits typed so far for number + Enter.
  let jump = "";

  // ---- Scaling: fit the 16:9 frame into the window, letterboxed, re-rasterized at full size.
  function fit() {
    const slide = /** @type {HTMLElement} */ (slides[state.index]);
    const width = slide.offsetWidth || 1280;
    const height = slide.offsetHeight || 720;
    const scale = Math.min(window.innerWidth / width, window.innerHeight / height);
    root.style.setProperty("--dp-scale", String(scale));
  }

  // `forward` staggers what arrives together; a jump, a step back or a sync lands at once.
  function render(forward) {
    slides.forEach((slide, i) => slide.classList.toggle("dp-current", i === state.index));
    if (stepTotals[state.index]) motion.applyStep(slides[state.index], state.step, Boolean(forward));
    showMotion(state.motion);
    root.classList.toggle("dp-blank", state.blank);
    if (VIEW !== "embed") {
      const hash = "#" + (state.index + 1);
      if (location.hash !== hash) history.replaceState(null, "", hash);
    }
    fit();
    if (VIEW === "presenter") renderPresenter();
    if (counter) counter.textContent = jump ? "Go to " + jump + "…" : state.index + 1 + " / " + total;
    schedulePlay();
  }

  // ---- Embed: a bare slide driven only by its parent (the presenter view).
  if (VIEW === "embed") {
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (event.source !== window.parent || !data || data.ns !== NS || data.type !== "show") return;
      state.index = clamp(Number(data.index) || 0);
      state.step = Math.max(0, Number(data.step) || 0);
      render();
    });
    window.addEventListener("hashchange", () => {
      const index = indexFromHash();
      if (index !== null) {
        state.index = index;
        render();
      }
    });
    window.addEventListener("resize", fit);
    render();
    return;
  }

  // ---- Sync between the audience and presenter windows.
  let peer = null;
  let synced = false;
  let channel = null;
  try {
    channel = new BroadcastChannel(NS + ":" + location.pathname);
  } catch {
    channel = null;
  }

  function send() {
    const message = {
      ns: NS,
      path: location.pathname,
      type: "state",
      view: VIEW,
      index: state.index,
      step: state.step,
      blank: state.blank,
      motion: state.motion,
      play: state.play,
      at: state.at,
    };
    const targets = new Set();
    if (peer && !peer.closed) targets.add(peer);
    if (VIEW === "presenter" && window.opener && !window.opener.closed) targets.add(window.opener);
    for (const target of targets) {
      try {
        target.postMessage(message, "*");
      } catch {
        /* the other window is gone; the channel or its next heartbeat recovers */
      }
    }
    if (channel) {
      try {
        channel.postMessage(message);
      } catch {
        /* ignore */
      }
    }
  }

  function receive(data) {
    if (!data || data.ns !== NS || data.type !== "state" || data.path !== location.pathname) return;
    if (data.view === VIEW) return;
    if (data.view === "audience") heardAudience = true;
    const motionOn = data.motion !== false;
    const play = data.play === "steps" || data.play === "cycle" ? data.play : null;
    const differs =
      data.index !== state.index ||
      (Number(data.step) || 0) !== state.step ||
      Boolean(data.blank) !== state.blank ||
      motionOn !== state.motion ||
      play !== state.play;
    const newer = data.at > state.at || (data.at === state.at && data.view === "audience" && differs);
    if (newer) {
      const moved = data.index !== state.index;
      const index = clamp(Number(data.index) || 0);
      const stepTo = Math.max(0, Number(data.step) || 0);
      const forward = synced && (index > state.index || (index === state.index && stepTo > state.step));
      const fromIndex = state.index;
      const fromStep = state.step;
      state.index = index;
      state.step = stepTo;
      state.blank = Boolean(data.blank);
      state.motion = motionOn;
      state.play = play;
      state.at = data.at;
      // The first state only brings a new presenter window into line; later moves start the timer.
      if (VIEW === "presenter" && synced && moved) startTimerOnMove();
      // The first state only lines a window up; later ones animate like a local move.
      if (synced) transitionTo(fromIndex, fromStep, () => render(forward));
      else render(forward);
    } else if (differs) {
      send();
    }
    synced = true;
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.ns !== NS) return;
    if (VIEW === "audience" && event.source && event.source !== window) peer = event.source;
    receive(data);
  });
  if (channel) channel.onmessage = (event) => receive(event.data);

  // `auto` marks a cycle's own step, which is not the presenter moving (it starts no timer).
  function change(next) {
    const index = clamp(next.index ?? state.index);
    const stepTo = next.step ?? (index === state.index ? state.step : 0);
    const blank = next.blank ?? state.blank;
    const motionOn = next.motion ?? state.motion;
    // The live play choice belongs to the slide it was made on.
    const play = next.play !== undefined ? next.play : index === state.index ? state.play : null;
    if (
      index === state.index &&
      stepTo === state.step &&
      blank === state.blank &&
      motionOn === state.motion &&
      play === state.play
    ) {
      return;
    }
    const forward = index > state.index || (index === state.index && stepTo > state.step);
    const moved = index !== state.index || stepTo !== state.step;
    const fromIndex = state.index;
    const fromStep = state.step;
    state.index = index;
    state.step = stepTo;
    state.blank = blank;
    state.motion = motionOn;
    state.play = play;
    state.at = Math.max(Date.now(), state.at + 1);
    if (VIEW === "presenter" && moved && !next.auto) startTimerOnMove();
    transitionTo(fromIndex, fromStep, () => render(forward));
    send();
  }

  // While the screen is blanked, the first press only brings the current slide back. A jump lands
  // at the start of its slide's build.
  const go = (index) => change(state.blank ? { blank: false } : { index, step: landingStep(index) });
  // Next and previous walk the slide's steps first, unless it is playing itself; going back lands
  // on the finished slide.
  function step(direction) {
    if (state.blank) return change({ blank: false });
    if (walks() && !cycles(state.index)) {
      if (direction > 0 && state.step < stepTotals[state.index]) return change({ step: state.step + 1 });
      if (direction < 0 && state.step > 0) return change({ step: state.step - 1 });
    }
    const target = shown(state.index + direction, direction);
    if (target === null) return;
    change({ index: target, step: direction > 0 ? landingStep(target) : stepTotals[target] });
  }
  // Turning motion off or on leaves the slide finished, where it would land either way.
  function toggleMotion() {
    change({ motion: !state.motion, step: stepTotals[state.index] });
    toast(state.motion ? "Motion on" : "Motion off: every slide shows finished (M turns it back on)", "dp-hint");
  }
  function togglePlay() {
    if (still[state.index]) return toast("This slide is still: its motion is off (set it on the Edit page)", "dp-hint");
    if (!stepTotals[state.index]) return toast("This slide has no steps to play", "dp-hint");
    change({ play: playOf(state.index) === "cycle" ? "steps" : "cycle" });
    toast(
      playOf(state.index) === "steps"
        ? "Steps: next and back walk this slide (A plays it on a cycle)"
        : cycles(state.index)
          ? "Cycle: the slide plays itself, next moves on (A for steps)"
          : "A cycle plays only with full motion; next and back walk it",
      "dp-hint",
    );
  }

  function toggleFullscreen() {
    fullscreenOffered = true;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
  }

  // The click that opened the presentation cannot make this new page fullscreen, so the first key or
  // click here does it. Leaving fullscreen after that is respected.
  let fullscreenOffered = VIEW !== "audience";
  function enterFullscreenOnce() {
    if (fullscreenOffered) return;
    fullscreenOffered = true;
    if (!document.fullscreenElement) toggleFullscreen();
  }

  function leave() {
    if (peer && !peer.closed) {
      try {
        peer.close();
      } catch {
        /* the presenter window is already gone */
      }
    }
    // A tab that can close itself (one opened on its own) does. One reached from another app page
    // (the library, the Edit page) steps back to it, and any other goes to `leave`.
    window.close();
    let fromApp = false;
    try {
      fromApp = history.length > 1 && new URL(document.referrer).host === location.host;
    } catch {
      fromApp = false;
    }
    window.setTimeout(() => {
      if (fromApp) history.back();
      else location.assign(config.leave ? config.leave.url : "/");
    }, 150);
  }

  function openPresenter() {
    if (peer && !peer.closed) {
      peer.focus();
      return;
    }
    const url = baseUrl + "?view=presenter#" + (state.index + 1);
    const opened = window.open(url, NS + ":" + location.pathname, "popup,width=1280,height=800");
    if (opened) peer = opened;
    else toast("Pop-up blocked. Allow pop-ups for this " + (config.leave ? "page" : "file") + ", or open: " + url);
  }

  // ---- Keyboard: arrows, space, PageUp/PageDown (clickers), Home/End, number + Enter.
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = /** @type {HTMLElement} */ (event.target);
      if (target && target.closest && target.closest("input, textarea, select, [contenteditable]")) return;
      const key = event.key;
      let handled = true;
      if (/^[0-9]$/.test(key)) {
        jump = (jump + key).slice(-4);
      } else if (key === "Enter" && jump) {
        const n = Number(jump);
        jump = "";
        if (n >= 1) go(n - 1);
      } else if (key === "Escape" && jump) {
        jump = "";
      } else if (key === "Escape" && config.leave && VIEW === "audience") {
        leave();
      } else if (key === "Backspace" && jump) {
        jump = jump.slice(0, -1);
      } else if (
        key === "ArrowRight" ||
        key === "ArrowDown" ||
        key === "PageDown" ||
        key === "Enter" ||
        key === "n" ||
        key === "N" ||
        (key === " " && !event.shiftKey)
      ) {
        step(1);
      } else if (
        key === "ArrowLeft" ||
        key === "ArrowUp" ||
        key === "PageUp" ||
        key === "Backspace" ||
        (key === " " && event.shiftKey)
      ) {
        step(-1);
      } else if (key === "Home") {
        go(firstShown());
      } else if (key === "End") {
        go(lastShown());
      } else if (key === "f" || key === "F") {
        toggleFullscreen();
      } else if ((key === "p" || key === "P") && VIEW === "audience") {
        openPresenter();
      } else if ((key === "c" || key === "C") && VIEW === "audience") {
        toggleCounter();
      } else if (key === "b" || key === "B" || key === ".") {
        change({ blank: !state.blank });
      } else if (key === "m" || key === "M") {
        toggleMotion();
      } else if (key === "a" || key === "A") {
        togglePlay();
      } else {
        handled = false;
      }
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
        if (key !== "Escape" && key !== "f" && key !== "F" && key !== "p" && key !== "P") enterFullscreenOnce();
        // Only the typed-number counter: a full render here would undo the stagger of what just
        // arrived, and would change the slide under a pending view transition.
        if (counter) counter.textContent = jump ? "Go to " + jump + "…" : state.index + 1 + " / " + total;
      }
    },
    true,
  );

  // A click on the slide (not on the toolbar, whose buttons do their own thing) goes fullscreen too.
  window.addEventListener(
    "click",
    (event) => {
      const target = /** @type {HTMLElement} */ (event.target);
      if (target && target.closest && target.closest("#dp-bar, #dp-toast")) return;
      enterFullscreenOnce();
    },
    true,
  );

  window.addEventListener("hashchange", () => {
    const index = indexFromHash();
    if (index !== null && index !== state.index) go(index);
  });
  window.addEventListener("resize", fit);
  document.addEventListener("fullscreenchange", fit);

  // The app's heartbeat: a no-cors GET, which an opaque-origin page may send and never reads.
  if (config.alive) {
    const beat = () => {
      window.fetch(config.alive, { mode: "no-cors", cache: "no-store" }).catch(() => {});
    };
    beat();
    window.setInterval(beat, config.aliveEveryMs || 20000);
  }

  function button(label, title, onClick) {
    const node = el("button", { type: "button", class: "dp-button", title }, label);
    node.addEventListener("mousedown", (event) => event.preventDefault());
    node.addEventListener("click", (event) => {
      event.preventDefault();
      node.blur();
      onClick();
    });
    return node;
  }

  let toastTimer = 0;
  const toastNode = el("div", { id: "dp-toast", role: "status" });
  document.body.appendChild(toastNode);
  function toast(text, kind) {
    toastNode.textContent = text;
    toastNode.classList.toggle("dp-hint", kind === "dp-hint");
    toastNode.classList.add("dp-show");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastNode.classList.remove("dp-show"), kind === "dp-hint" ? 4000 : 6000);
  }

  // ---- Audience view: counter, auto-hiding toolbar, idle cursor.
  function toggleCounter() {
    const hidden = !root.classList.contains("dp-counter-hidden");
    root.classList.toggle("dp-counter-hidden", hidden);
    writeStore("localStorage", NS + ":counter-hidden", hidden ? "1" : "0");
  }

  if (VIEW === "audience") {
    document.body.appendChild(el("div", { id: "dp-blank-screen" }));
    counter = el("div", { id: "dp-counter", "aria-live": "polite" });
    document.body.appendChild(counter);
    if (readStore("localStorage", NS + ":counter-hidden") === "1") root.classList.add("dp-counter-hidden");

    const bar = el("div", { id: "dp-bar" });
    bar.append(
      button("‹", "Previous slide (←)", () => step(-1)),
      button("›", "Next slide (→, space)", () => step(1)),
      button("#", "Show or hide the slide counter (C)", toggleCounter),
      button("⛶", "Fullscreen (F)", toggleFullscreen),
      button("Presenter view", "Open the presenter view in a second window (P)", openPresenter),
    );
    if (config.leave) bar.append(button(config.leave.label || "Exit", "Stop presenting and go back (Esc)", leave));
    document.body.appendChild(bar);
    if (!document.fullscreenElement) {
      toast("Press F for fullscreen · P presenter view" + (config.leave ? " · Esc to stop presenting" : ""), "dp-hint");
    }

    let idleTimer = 0;
    const wake = () => {
      root.classList.remove("dp-idle");
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => root.classList.add("dp-idle"), 2500);
    };
    window.addEventListener("mousemove", wake);
    root.classList.add("dp-idle");
  }

  // ---- Presenter view: current and next slide, notes, elapsed timer and clock.
  const timerKey = NS + ":timer:" + location.pathname;
  const timer = (() => {
    try {
      const saved = JSON.parse(readStore("sessionStorage", timerKey) || "null");
      if (saved && typeof saved.elapsed === "number") return saved;
    } catch {
      /* start fresh */
    }
    return { elapsed: 0, startedAt: null };
  })();
  const saveTimer = () => writeStore("sessionStorage", timerKey, JSON.stringify(timer));
  const elapsedMs = () => timer.elapsed + (timer.startedAt ? Date.now() - timer.startedAt : 0);
  let timerTouched = timer.startedAt !== null || timer.elapsed > 0;
  function startTimerOnMove() {
    if (timerTouched) return;
    timerTouched = true;
    timer.startedAt = Date.now();
    saveTimer();
  }

  let ui = null;
  function renderPresenter() {
    if (!ui) return;
    ui.position.textContent =
      "Slide " +
      (state.index + 1) +
      " of " +
      total +
      (stepTotals[state.index] && walks() ? " · step " + state.step + " of " + stepTotals[state.index] : "") +
      (cycles(state.index) ? " · cycling" : "") +
      (skipped[state.index] ? " · skipped" : "") +
      (state.motion ? "" : " · motion off") +
      (state.blank ? " · screen blanked" : "");
    showIn(ui.current, state.index, state.step);
    // The next preview shows what the next press does: this slide's next step, or the next slide.
    const more = walks() && !cycles(state.index) && state.step < stepTotals[state.index];
    const upcoming = more ? state.index : shown(state.index + 1, 1);
    if (upcoming !== null) {
      ui.nextWrap.classList.remove("dp-end");
      showIn(ui.next, upcoming, more ? state.step + 1 : landingStep(upcoming));
    } else {
      ui.nextWrap.classList.add("dp-end");
    }
    // Only a new slide replaces the notes: a step (a cycle steps on its own) keeps their scroll.
    if (ui.notesIndex !== state.index) {
      ui.notesIndex = state.index;
      ui.notes.innerHTML = notes[state.index];
      ui.notes.scrollTop = 0;
    }
  }

  function showIn(frame, index, at) {
    frame.dataset.index = String(index);
    frame.dataset.step = String(at || 0);
    try {
      frame.contentWindow.postMessage({ ns: NS, type: "show", index, step: at || 0 }, "*");
    } catch {
      /* not loaded yet; its load handler sends the index */
    }
  }

  function preview(className) {
    const frame = /** @type {HTMLIFrameElement} */ (
      el("iframe", { class: className, tabindex: "-1", "aria-hidden": "true", src: baseUrl + "?view=embed#1" })
    );
    frame.addEventListener("load", () =>
      showIn(frame, Number(frame.dataset.index) || 0, Number(frame.dataset.step) || 0),
    );
    return frame;
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function tick() {
    if (!ui) return;
    const seconds = Math.floor(elapsedMs() / 1000);
    ui.elapsed.textContent =
      pad(Math.floor(seconds / 3600)) + ":" + pad(Math.floor(seconds / 60) % 60) + ":" + pad(seconds % 60);
    ui.pause.textContent = timer.startedAt ? "Pause" : timerTouched ? "Resume" : "Start";
    const now = new Date();
    ui.clock.textContent = pad(now.getHours()) + ":" + pad(now.getMinutes());
  }

  if (VIEW === "presenter") {
    document.title = "Presenter · " + (config.title || document.title);
    const shell = el("div", { id: "dp-presenter" });
    const header = el("header", { class: "dp-top" });
    const elapsed = el("span", { class: "dp-elapsed", title: "Elapsed time" }, "00:00:00");
    const pause = button("Start", "Start or pause the timer", () => {
      timerTouched = true;
      if (timer.startedAt) {
        timer.elapsed += Date.now() - timer.startedAt;
        timer.startedAt = null;
      } else {
        timer.startedAt = Date.now();
      }
      saveTimer();
      tick();
    });
    const reset = button("Reset", "Reset the timer", () => {
      timer.elapsed = 0;
      timer.startedAt = timer.startedAt ? Date.now() : null;
      saveTimer();
      tick();
    });
    const position = el("span", { class: "dp-position" });
    const clock = el("span", { class: "dp-clock", title: "Time now" });
    const timerGroup = el("div", { class: "dp-group" });
    timerGroup.append(elapsed, pause, reset);
    const navGroup = el("div", { class: "dp-group" });
    navGroup.append(
      button("‹", "Previous slide (←)", () => step(-1)),
      position,
      button("›", "Next slide (→, space)", () => step(1)),
      button("Blank", "Blank the audience screen (B)", () => change({ blank: !state.blank })),
    );
    header.append(timerGroup, navGroup, clock);

    const current = preview("dp-frame");
    const currentWrap = el("section", { class: "dp-current-wrap" });
    currentWrap.append(el("div", { class: "dp-label" }, "Current"), boxed(current));

    const next = preview("dp-frame");
    const nextWrap = el("section", { class: "dp-next-wrap" });
    nextWrap.append(
      el("div", { class: "dp-label" }, "Next"),
      boxed(next),
      el("div", { class: "dp-end-note" }, "End of deck"),
    );

    const notesNode = el("div", { class: "dp-notes" });
    const notesWrap = el("section", { class: "dp-notes-wrap" });
    const notesHead = el("div", { class: "dp-label" }, "Notes");
    let noteSize = Number(readStore("localStorage", NS + ":note-size")) || 22;
    const applyNoteSize = () => {
      notesNode.style.fontSize = noteSize + "px";
      writeStore("localStorage", NS + ":note-size", String(noteSize));
    };
    notesHead.append(
      button("A−", "Smaller notes", () => {
        noteSize = Math.max(12, noteSize - 2);
        applyNoteSize();
      }),
      button("A+", "Larger notes", () => {
        noteSize = Math.min(48, noteSize + 2);
        applyNoteSize();
      }),
    );
    applyNoteSize();
    notesWrap.append(notesHead, notesNode);

    const side = el("div", { class: "dp-side" });
    side.append(nextWrap, notesWrap);
    const main = el("main", { class: "dp-main" });
    main.append(currentWrap, side);
    shell.append(header, main);
    document.body.appendChild(shell);

    ui = { elapsed, pause, position, clock, current, next, nextWrap, notes: notesNode, notesIndex: -1 };
    window.setInterval(tick, 500);
    // The heartbeat doubles as the hello: it reaches a reloaded audience window, which learns
    // this window from the message and answers if it holds a different slide.
    window.setInterval(send, 1000);
    tick();
  }

  function boxed(frame) {
    const box = el("div", { class: "dp-box" });
    box.appendChild(frame);
    return box;
  }

  render();
  send();
}
