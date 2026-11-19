/* global document, window, requestAnimationFrame */
// Recording one slide's motion as an animated GIF (gif.js), for `deck export --gif <slide>` and
// the PowerPoint and Google Slides exports' slides that cannot animate natively. The slide plays in the real presenter
// (decoratePresent, so builds, scenes, spotlights and morphs look as they do in Present) in
// headless Chrome at 1280x720. Each press pauses every animation it starts and moves them on a
// frame at a time, so a recording never depends on how fast the machine is.
//
// The GIF opens on the finished slide, so anything that shows only its first frame (print, a
// thumbnail, PowerPoint for the web) shows the slide as the deck file has it. It then plays the
// build from the start, and its last frame is the finished slide again, so the loop is seamless.
// A slide entered by a morph (data-transition="morph") starts on the slide before it, finished.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { DECK_HTML } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./export-render.js";
import { encodeGif } from "./gif.js";
import { DEFAULT_PLAY_EVERY_MS, parsedStepTotal } from "./motion.js";
import { decodePng } from "./png.js";
import { decoratePresent } from "./present.js";

export const RECORD_FPS = 20;
// The longest one press may animate for; a deck's own endless CSS animation stops here.
const MAX_PRESS_MS = 4000;
const HIDE_PRESENTER_CHROME = `#dp-toast, #dp-bar, #dp-counter, #dp-blank-screen { display: none !important; }`;

/**
 * What a slide does that a recording can show: its steps, and whether it is entered by a morph.
 * A still slide (data-play="still", motion off for it) shows neither in Present.
 * @param {string} html
 * @param {number} number 1-based, as in the deck
 */
export function slideMotion(html, number) {
  const $ = cheerio.load(html);
  const slides = $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0);
  const slide = slides[number - 1];
  if (!slide) return null;
  const steps = parsedStepTotal($, slide);
  const morphIn = number > 1 && $(slide).attr("data-transition") === "morph";
  const still = $(slide).attr("data-play") === "still";
  return { slides: slides.length, steps, morphIn, still, every: Number($(slide).attr("data-play-every")) || 0 };
}

/** Which deck slides move when presented: steps, or a morph into them, and not still. */
export function movingSlides(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element, i) => ({ number: i + 1, element }))
    .filter(
      ({ number, element }) =>
        $(element).attr("data-play") !== "still" &&
        (parsedStepTotal($, element) > 0 || (number > 1 && $(element).attr("data-transition") === "morph")),
    )
    .map(({ number }) => number);
}

// Runs in the page after a press: waits for what it starts (CSS transitions at once, a view
// transition a frame or two later), pauses all of it and returns how long it runs.
async function freeze(maxMs) {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const doc = /** @type {any} */ (document);
  for (let i = 0; i < 6 && !doc.activeViewTransition && document.getAnimations().length === 0; i++) await frame();
  if (doc.activeViewTransition) await doc.activeViewTransition.ready.catch(() => {});
  const running = document.getAnimations();
  for (const animation of running) animation.pause();
  /** @type {any} */ (window).__swFrozen = running;
  const ends = running.map((animation) => Number(animation.effect?.getComputedTiming().endTime) || 0);
  return Math.min(maxMs, Math.max(0, ...ends.map((end) => (Number.isFinite(end) ? end : maxMs))));
}

// Runs in the page: every paused animation at `t` ms from the press, then one frame painted.
async function seek(t) {
  for (const animation of /** @type {any} */ (window).__swFrozen ?? []) animation.currentTime = t;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// Runs in the page: lets every paused animation finish (an endless one plays on), then waits
// until no view transition is left.
async function release() {
  for (const animation of /** @type {any} */ (window).__swFrozen ?? []) {
    const end = Number(animation.effect?.getComputedTiming().endTime);
    if (Number.isFinite(end)) animation.finish();
    else animation.play();
  }
  /** @type {any} */ (window).__swFrozen = [];
  const doc = /** @type {any} */ (document);
  if (doc.activeViewTransition) await doc.activeViewTransition.finished.catch(() => {});
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

/**
 * Press a key in a presenter page and capture what it animates, a frame at a time: every
 * animation the press starts is paused, then moved on by 1000 / fps ms before each `capture`.
 * The README's animation (scripts/record-demo.js) records its motion the same way.
 * @param {any} page a puppeteer Page showing a presenter page
 * @param {string} key
 * @param {{ fps?: number, capture?: ((frameMs: number) => Promise<void>) | null }} [options]
 *   without `capture` the press plays through unrecorded
 */
export async function playPress(page, key, { fps = RECORD_FPS, capture = null } = {}) {
  await page.keyboard.press(key);
  const length = await page.evaluate(freeze, MAX_PRESS_MS);
  const frameMs = 1000 / fps;
  for (let t = 0; capture && t < length + frameMs; t += frameMs) {
    await page.evaluate(seek, Math.min(t, length));
    await capture(frameMs);
  }
  await page.evaluate(release);
}

/**
 * Record a slide's motion and encode it as a GIF.
 * @param {any} browser a puppeteer Browser (not closed)
 * @param {string} deckDir a deck folder whose deck.html is built (a split deck's caller builds it)
 * @param {number} number the slide, 1-based
 * @param {{ every?: number, fps?: number }} [options] `every` is deck.json motion.every, how long
 *   each step holds when the slide names no data-play-every
 * @returns {Promise<{ gif: Buffer, frames: number, duration_ms: number, steps: number, morph_in: boolean }>}
 */
export async function recordSlideGif(
  browser,
  deckDir,
  number,
  { every = DEFAULT_PLAY_EVERY_MS, fps = RECORD_FPS } = {},
) {
  const html = readFileSync(path.join(deckDir, DECK_HTML), "utf8");
  const motion = slideMotion(html, number);
  if (!motion) {
    throw new AxiError(`The deck has no slide ${number}`, "VALIDATION_ERROR", ["Pass a slide number from the deck"]);
  }
  if (motion.still) {
    throw new AxiError(`Slide ${number} is still: its motion is off`, "VALIDATION_ERROR", [
      `Set it to steps first (Steps on the Edit page, or \`${DECK_COMMAND} slide play <deck> ${number} steps\`), or record a slide that moves`,
    ]);
  }
  if (!motion.steps && !motion.morphIn) {
    throw new AxiError(
      `Slide ${number} does not move: it has no steps and is not entered by a morph`,
      "VALIDATION_ERROR",
      ['Give its parts data-step="N" (the README\'s "Slides that move"), or record a slide that has them'],
    );
  }
  const $ = cheerio.load(html);
  // Every slide walks its steps here, so a slide that cycles is recorded one press at a time, and
  // none is skipped, since Present steps over a skipped slide and would record its neighbour.
  $('.slide[data-play]:not([data-play="still"])').attr("data-play", "steps");
  $(".slide[data-skip]").removeAttr("data-skip");
  decoratePresent($, { animations: true });
  $("head").prepend(`<base href="${pathToFileURL(deckDir).href}/">`);
  $("head").append(`<style>${HIDE_PRESENTER_CHROME}</style>`);
  const scratch = mkdtempSync(path.join(tmpdir(), "slidewright-record-"));
  const file = path.join(scratch, "present.html");
  writeFileSync(file, $.html());

  const base = motion.every >= 100 ? motion.every : every;
  const slide = $(".slide").filter((_, element) => $(element).parents(".slide").length === 0)[number - 1];
  const holdFor = (step) => {
    const hold = Number($(slide).attr(`data-hold${step}`));
    return base * (hold > 0 ? hold : step >= motion.steps ? 2 : 1);
  };
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
    // The presenter's first key asks for fullscreen, which in headless Chrome resizes the page.
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(window.Element.prototype, "requestFullscreen", { value: undefined, configurable: true });
    });
    await page.goto(`${pathToFileURL(file).href}#${number}`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForNetworkIdle({ idleTime: 300, timeout: 15_000 }).catch(() => {});
    await page.evaluate(release);
    const shot = async () =>
      decodePng(
        Buffer.from(
          await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: SLIDE_WIDTH, height: SLIDE_HEIGHT } }),
        ),
      );
    const press = async (key, { record = true } = {}) => {
      /** @type {Array<{ image: import("./png.js").RgbImage, delayMs: number }>} */
      const frames = [];
      const capture = async (delayMs) => {
        frames.push({ image: await shot(), delayMs });
      };
      await playPress(page, key, { fps, capture: record ? capture : null });
      return frames;
    };

    /** @type {Array<{ image: import("./png.js").RgbImage, delayMs: number }>} */
    const played = [];
    if (motion.morphIn) {
      // Back from step 0 lands on the slide before, finished; that glide is not recorded.
      await press("ArrowLeft", { record: false });
      played.push({ image: await shot(), delayMs: base });
      played.push(...(await press("ArrowRight")));
    }
    if (motion.steps) {
      // The slide at step 0 holds before its build starts.
      if (motion.morphIn) played[played.length - 1].delayMs += holdFor(0);
      else played.push({ image: await shot(), delayMs: holdFor(0) });
      for (let step = 1; step <= motion.steps; step++) {
        const frames = await press("ArrowRight");
        if (step < motion.steps) frames[frames.length - 1].delayMs += holdFor(step);
        played.push(...frames);
      }
    }
    // The finished slide comes first and holds; the recording's last frame is the same picture.
    const finished = { image: played[played.length - 1].image, delayMs: holdFor(motion.steps) };
    const frames = [finished, ...played];
    const gif = encodeGif(frames);
    return {
      gif,
      frames: frames.length,
      duration_ms: Math.round(frames.reduce((sum, frame) => sum + frame.delayMs, 0)),
      steps: motion.steps,
      morph_in: motion.morphIn,
    };
  } finally {
    await page.close().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
}
