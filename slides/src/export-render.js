/* global document, window, requestAnimationFrame, getComputedStyle */
// Rendering a deck for export. The deck's own deck.html (built first when it is split) opens from
// file:// in headless Chrome, so its fonts, images and styles load exactly as they do in a browser,
// and remote libraries such as Chart.js load from the network. The page is then flattened into the
// print layout: the top-level slides stacked edge to edge at 1280x720, everything else hidden. A
// steps export first lays each stepped slide out step by step (expandSteps).
import path from "node:path";
import { pathToFileURL } from "node:url";

import { DECK_HTML } from "./deck-config.js";
import { DEFAULT_PLAY, MOTION_CSS, applyStep, clearStep, playOf, stepTotal } from "./motion.js";

export const SLIDE_WIDTH = 1280;
export const SLIDE_HEIGHT = 720;
const LOAD_TIMEOUT_MS = 60_000;
const NETWORK_IDLE_MS = 15_000;

const EXPORT_STYLE = `
@page { size: ${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px; margin: 0; }
html, body { background: transparent !important; }
[data-sw-path] { margin: 0 !important; padding: 0 !important; border: 0 !important; gap: 0 !important; display: block !important; width: ${SLIDE_WIDTH}px !important; min-width: 0 !important; max-width: none !important; height: auto !important; min-height: 0 !important; transform: none !important; zoom: 1 !important; overflow: visible !important; box-shadow: none !important; background: transparent !important; position: static !important; }
[data-sw-hide] { display: none !important; }
.slide[data-sw-top] { margin: 0 !important; zoom: 1 !important; box-shadow: none !important; flex-shrink: 0; break-after: page; break-inside: avoid; }
html[data-sw-solo] .slide[data-sw-top]:not([data-sw-current]) { display: none !important; }
*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; caret-color: transparent !important; }
html[data-sw-isolate] * { visibility: hidden !important; }
.slide[data-sw-every-step] [data-step-out] { visibility: visible !important; }
html[data-sw-isolate="whole"] [data-sw-shot-now], html[data-sw-isolate="whole"] [data-sw-shot-now] * { visibility: visible !important; }
html[data-sw-isolate="own"] [data-sw-shot-now] { visibility: visible !important; -webkit-text-fill-color: transparent !important; }
html[data-sw-isolate="own"] [data-sw-shot-now]::before, html[data-sw-isolate="own"] [data-sw-shot-now]::after { visibility: visible !important; -webkit-text-fill-color: currentcolor !important; }
`;

// Runs before the deck's scripts: charts draw at once, with no entry animation to wait for.
function stillCharts() {
  let chart;
  Object.defineProperty(window, "Chart", {
    configurable: true,
    get: () => chart,
    set: (value) => {
      chart = value;
      try {
        value.defaults.animation = false;
      } catch {
        // Not Chart.js after all.
      }
    },
  });
}

// Runs in the page before it is flattened, for a steps export: each stepped slide that plays as
// steps (a cycle and a still slide export finished) gets a copy per earlier step in front of it, put at
// that step, so the build reads page by page or slide by slide and ends on the slide itself,
// finished. Only the finished slide keeps its speaker notes. A canvas does not copy its picture,
// so each copy's canvases are painted from the slide's own. The step functions and the deck's
// play mode come in as arguments.
function expandSteps(apply, totalOf, playFor, deckPlay) {
  const top = Array.from(document.querySelectorAll(".slide")).filter(
    (el) => !(el.parentElement && el.parentElement.closest(".slide")),
  );
  for (const slide of top) {
    const total = playFor(slide.getAttribute("data-play"), deckPlay) === "steps" ? totalOf(slide) : 0;
    const canvases = Array.from(slide.querySelectorAll("canvas"));
    for (let step = 0; step < total; step++) {
      const copy = /** @type {HTMLElement} */ (slide.cloneNode(true));
      copy.querySelectorAll(".speaker-notes").forEach((notes) => notes.remove());
      copy.setAttribute("data-sw-step", String(step));
      copy.querySelectorAll("canvas").forEach((canvas, i) => {
        const from = canvases[i];
        if (from && from.width && from.height) canvas.getContext("2d")?.drawImage(from, 0, 0);
      });
      slide.before(copy);
      apply(copy, step);
    }
  }
}

// Flatten the page to the stacked slides and report each top-level slide: its place on the page
// (`number`), the deck slide it shows (`slide`) and, for a steps export's copy, its step.
function flatten() {
  const top = Array.from(document.querySelectorAll(".slide")).filter(
    (el) => !(el.parentElement && el.parentElement.closest(".slide")),
  );
  const keep = new Set();
  for (const slide of top) {
    slide.setAttribute("data-sw-top", "");
    for (let el = slide.parentElement; el && el !== document.documentElement; el = el.parentElement) {
      el.setAttribute("data-sw-path", "");
      keep.add(el);
    }
  }
  const hideOutside = (parent) => {
    for (const child of parent.children) {
      if (child.hasAttribute("data-sw-top")) continue;
      if (keep.has(child)) hideOutside(child);
      else child.setAttribute("data-sw-hide", "");
    }
  };
  hideOutside(document.body);
  let deckSlides = 0;
  return top.map((slide, i) => {
    const skip = slide.getAttribute("data-skip");
    const step = slide.getAttribute("data-sw-step");
    // A slide's copies come just before it, so they show the next deck slide.
    if (step === null) deckSlides += 1;
    return {
      number: i + 1,
      slide: step === null ? deckSlides : deckSlides + 1,
      step: step === null ? null : Number(step),
      id: slide.getAttribute("data-slide-id") || slide.id || "",
      skipped: skip !== null && skip !== "false",
    };
  });
}

/**
 * Open a deck folder's deck.html for export. The caller builds a split deck first.
 * @param {any} browser a puppeteer Browser
 * @param {string} deckDir
 * @param {{ scale?: number, steps?: boolean, deckPlay?: "steps" | "cycle" }} [options] `scale` is
 *   the device pixel ratio of photographed parts; `steps` lays stepped slides out step by step,
 *   and `deckPlay` is deck.json motion.play, for the slides that name no data-play
 */
export async function openDeck(browser, deckDir, { scale = 2, steps = false, deckPlay = DEFAULT_PLAY } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, deviceScaleFactor: scale });
  await page.evaluateOnNewDocument(stillCharts);
  await page.goto(pathToFileURL(path.join(deckDir, DECK_HTML)).href, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
  // A CDN that never answers must not hold the export forever; charts that did load still draw.
  await page.waitForNetworkIdle({ idleTime: 300, timeout: NETWORK_IDLE_MS }).catch(() => {});
  // The motion layer comes along even when theme.css has it, so a theme generated before motion
  // existed still exports the finished slide whole.
  await page.addStyleTag({ content: `${MOTION_CSS}\n${EXPORT_STYLE}` });
  if (steps) {
    await page.evaluate(`(${expandSteps})(${applyStep}, ${stepTotal}, ${playOf}, ${JSON.stringify(deckPlay)})`);
  }
  const slides = await page.evaluate(flatten);
  await settle(page);
  return { page, slides };
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images).map((img) => (img.decode ? img.decode().catch(() => {}) : null)));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/**
 * A box-shadow or text-shadow value with every blur radius set to 0, keeping the offsets, spread,
 * colour and inset. Chrome prints a blurred shadow as a soft-masked bitmap, which Preview and
 * Quick Look draw as a grey box behind the element; a sharp shadow prints as vector. Runs in the
 * page too (see `sharpenShadows`), so it closes over nothing.
 * @param {string} value a computed shadow value
 */
export function sharpShadow(value) {
  if (!value || value === "none") return value;
  return value
    .split(/,(?![^(]*\))/)
    .map((layer) => {
      let n = 0;
      // Colours are rgb()/rgba() in a computed value, so the only px lengths are x, y, blur, spread.
      return layer.replace(/-?\d*\.?\d+px/g, (length) => (++n === 3 ? "0px" : length));
    })
    .join(",");
}

// Runs in the page: every shadow on the slides, made sharp for print.
function sharpenShadows(sharp) {
  for (const el of document.querySelectorAll(".slide[data-sw-top], .slide[data-sw-top] *")) {
    const cs = getComputedStyle(el);
    for (const [property, name] of [
      ["boxShadow", "box-shadow"],
      ["textShadow", "text-shadow"],
    ]) {
      const value = cs[property];
      const next = sharp(value);
      if (next !== value) /** @type {HTMLElement} */ (el).style.setProperty(name, next, "important");
    }
  }
}

/**
 * One PDF page per slide, in order, with skipped slides left out and every shadow printed sharp
 * (`sharpShadow`).
 * @param {any} page
 * @param {Array<{ number: number, skipped: boolean }>} slides
 */
export async function renderPdf(page, slides) {
  await page.evaluate(
    (skipped) => {
      const top = document.querySelectorAll(".slide[data-sw-top]");
      for (const n of skipped) top[n - 1]?.setAttribute("data-sw-hide", "");
    },
    slides.filter((slide) => slide.skipped).map((slide) => slide.number),
  );
  await page.evaluate(`(${sharpenShadows})(${sharpShadow})`);
  await settle(page);
  await page.emulateMediaType("screen");
  return page.pdf({
    width: `${SLIDE_WIDTH}px`,
    height: `${SLIDE_HEIGHT}px`,
    printBackground: true,
    preferCSSPageSize: true,
    timeout: 0,
  });
}

// Runs in the page: whether a stepped slide is a pure build, where each step only shows or hides
// whole parts, or a scene, whose CSS changes how shown parts look or where they sit from one step
// to the next (a scene reading data-before, a reflowing step transition, a spotlight). Every part
// on the slide at a step must look and sit exactly as it does at the first step it is on. The
// step functions come in as arguments; the slide ends finished, with no step state.
function stepScene(apply, clear, number) {
  const slide = document.querySelectorAll(".slide[data-sw-top]")[number - 1];
  if (!slide) return null;
  const marks = Array.from(slide.querySelectorAll("[data-step], [data-step-out]"));
  const all = Array.from(slide.querySelectorAll("*"));
  const signature = (el) => {
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return [
      Math.round(box.left),
      Math.round(box.top),
      Math.round(box.width),
      Math.round(box.height),
      cs.opacity,
      cs.transform,
      cs.color,
      cs.backgroundColor,
      cs.borderTopColor,
      cs.clipPath,
      cs.filter,
      cs.fontSize,
      cs.fontWeight,
      cs.fill,
      cs.stroke,
    ].join("|");
  };
  const first = new Map();
  let changed = null;
  const total = apply(slide, 0).total;
  for (let step = 0; step <= total && !changed; step++) {
    apply(slide, step);
    const hidden = new Set(marks.filter((mark) => !mark.hasAttribute("data-shown")));
    for (const el of all) {
      let off = false;
      for (let node = el; node && node !== slide; node = node.parentElement) {
        if (hidden.has(node)) {
          off = true;
          break;
        }
      }
      if (off) continue;
      const now = signature(el);
      if (!first.has(el)) first.set(el, now);
      else if (first.get(el) !== now) {
        changed = { step, tag: el.tagName.toLowerCase() };
        break;
      }
    }
  }
  clear(slide);
  return changed;
}

/**
 * Whether slide `n` (its place on the page) is a scene rather than a pure build: null for a pure
 * build, or the first step at which a part already on the slide changes.
 * @param {any} page
 * @param {number} n
 * @returns {Promise<{ step: number, tag: string } | null>}
 */
export async function sceneChange(page, n) {
  return page.evaluate(`(${stepScene})(${applyStep}, ${clearStep}, ${Number(n)})`);
}

/**
 * Put slide `n` in its every-step state for extraction, or back: everything that arrives or
 * leaves with a step shows, so each part becomes a shape a native build can show and hide.
 * @param {any} page
 * @param {number} n
 * @param {boolean} on
 */
export async function showEveryStep(page, n, on) {
  await page.evaluate(
    (number, value) => {
      document.querySelectorAll(".slide[data-sw-top]")[number - 1]?.toggleAttribute("data-sw-every-step", value);
    },
    n,
    on,
  );
}

/**
 * The deck's motion tokens on slide `n`, in ms and px: how long a part takes to arrive, how far
 * apart arrivals start and how far a part travels (MOTION_CSS, which a pack or deck may set).
 * @param {any} page
 * @param {number} n
 */
export async function motionTokens(page, n) {
  return page.evaluate((number) => {
    const slide = document.querySelectorAll(".slide[data-sw-top]")[number - 1];
    if (!slide) return {};
    const cs = getComputedStyle(slide);
    const time = (name) => {
      const value = cs.getPropertyValue(name).trim();
      const n = parseFloat(value);
      if (!Number.isFinite(n)) return undefined;
      return /ms$/.test(value) ? n : /s$/.test(value) ? n * 1000 : n;
    };
    const distance = parseFloat(cs.getPropertyValue("--motion-distance"));
    return {
      duration: time("--motion-duration"),
      stagger: time("--motion-stagger"),
      ...(Number.isFinite(distance) ? { distance } : {}),
    };
  }, n);
}

/** Show only slide `n`, at the top-left of the viewport. */
export async function showOnly(page, n) {
  await page.evaluate((number) => {
    document.documentElement.setAttribute("data-sw-solo", "");
    const top = document.querySelectorAll(".slide[data-sw-top]");
    top.forEach((slide, i) => {
      if (i === number - 1) slide.setAttribute("data-sw-current", "");
      else slide.removeAttribute("data-sw-current");
    });
    window.scrollTo(0, 0);
  }, n);
  await settle(page);
}

/**
 * A PNG of part of the current slide. `mode` is null for everything there, `whole` for one element
 * and everything in it, `own` for only that element's own painting; the rest of the slide is
 * transparent in the last two.
 * @param {any} page
 * @param {{ x: number, y: number, w: number, h: number }} rect slide pixels
 * @param {{ token?: string, mode?: "whole" | "own" | null }} [options]
 */
export async function photograph(page, rect, { token, mode = null } = {}) {
  const origin = await page.evaluate(
    (shot, isolate) => {
      const root = document.documentElement;
      document.querySelectorAll("[data-sw-shot-now]").forEach((el) => el.removeAttribute("data-sw-shot-now"));
      if (shot) document.querySelector(`[data-sw-shot="${shot}"]`)?.setAttribute("data-sw-shot-now", "");
      if (isolate) root.setAttribute("data-sw-isolate", isolate);
      else root.removeAttribute("data-sw-isolate");
      const slide = document.querySelector(".slide[data-sw-current]");
      const box = slide ? slide.getBoundingClientRect() : { left: 0, top: 0 };
      return { x: box.left, y: box.top };
    },
    token ?? "",
    mode ?? "",
  );
  const x = Math.max(0, Math.floor(origin.x + rect.x));
  const y = Math.max(0, Math.floor(origin.y + rect.y));
  const clip = {
    x,
    y,
    width: Math.max(1, Math.min(SLIDE_WIDTH, Math.ceil(origin.x + rect.x + rect.w)) - x),
    height: Math.max(1, Math.min(SLIDE_HEIGHT, Math.ceil(origin.y + rect.y + rect.h)) - y),
  };
  try {
    const png = await page.screenshot({ type: "png", clip, omitBackground: Boolean(mode) });
    return {
      png: Buffer.from(png),
      rect: { x: clip.x - origin.x, y: clip.y - origin.y, w: clip.width, h: clip.height },
    };
  } finally {
    await page.evaluate(() => document.documentElement.removeAttribute("data-sw-isolate"));
  }
}
