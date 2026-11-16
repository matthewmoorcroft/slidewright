// Motion on slides: step builds, scenes that change per step, and their presenting.
//
// The rule everything else rests on: the deck file is the finished slide. A slide with no step
// state (the Edit page, `deck check`, PDF and PPTX export, tellr) shows every [data-step] element
// and none of its [data-step-out] elements, and nothing on it moves. Only a slide carrying step
// state (`data-step-now`, which the presenter sets, and export and check set while they step it)
// hides what has not happened yet, and only the presenter animates the change.
//
// The vocabulary (README's "This fork: slide decks" section owns the contract):
//   data-step="N"       the element arrives at step N
//   data-step-out="N"   the element leaves at step N, so it is not in the finished slide
//   data-effect="…"     how it arrives: rise (the default), fade, draw, draw-down, grow, slide-out
//   data-steps="N"      on the slide: it has at least N steps (a scene whose CSS reads the step)
//   data-spotlight      on the slide: earlier steps settle back while the build runs
//   data-step-transition="morph"   on the slide: a reflowing scene. What is not shown takes no
//                       space, and each forward step runs as a view transition, so what moves glides
//   data-transition="morph"        on the slide: entering it (or leaving it backwards) morphs the
//                       elements the two slides both name with data-morph="…"
//   data-morph-text     on a morphing element holding text: it crossfades at its own size instead
//                       of stretching with its box
//   data-play="…"       on the slide: steps (the presenter walks them), cycle (it plays itself and
//                       starts again) or still (motion off: the finished slide, with its build kept
//                       so Steps or Cycle brings it back); absent means the deck's motion.play
//   data-play-every="ms"  on a cycling slide: how long each step holds
//   data-hold<N>="k"    on a cycling slide: step N holds k times as long (the finished slide holds
//                       twice as long unless it says otherwise)
// A slide with step state carries data-step-now="n", data-before="n+1 … total" (the steps still
// to come, so a scene's CSS can say how the slide looks before step k with
// `[data-before~="k"]`) and data-complete once the build is done; each of its step elements
// carries data-shown when it is on the slide and data-current when it arrived at this step.
import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

// Durations and distances are the pack's to set: these defaults sit in :where(:root), so any
// pack or deck token wins. Only the presenter (html.dp-on) animates; a still render steps
// instantly. Animations off is duration 0 (present.js), never `animation: none`. A view
// transition scales each snapshot to its new box, so a shape stretches (block-size: 100%) and
// text marked data-morph-text (view-transition-class sw-text) keeps its natural size: without
// that, a label inside a box that changes shape balloons mid-move.
export const MOTION_CSS = `
:where(:root) { --motion-duration: 450ms; --motion-ease: cubic-bezier(0.2, 0.7, 0.2, 1); --motion-distance: 12px; --motion-stagger: 90ms; --motion-dim: 0.32; --morph-duration: 750ms; }
.slide:not([data-step-now]) [data-step-out] { visibility: hidden; }
.slide[data-step-transition="morph"]:not([data-step-now]) [data-step-out] { display: none !important; }
.slide[data-step-now] :is([data-step], [data-step-out]):not([data-shown]) { opacity: 0; visibility: hidden; transform: translateY(var(--motion-distance)); pointer-events: none; }
.slide[data-step-now] [data-effect="fade"]:not([data-shown]) { transform: none; }
.slide[data-step-now] [data-effect="draw"], .slide[data-step-now] [data-effect="draw-down"] { clip-path: inset(-20px -20px -20px -20px); }
.slide[data-step-now] [data-effect="draw"]:not([data-shown]) { clip-path: inset(-20px 100% -20px -20px); transform: none; opacity: 1; }
.slide[data-step-now] [data-effect="draw-down"]:not([data-shown]) { clip-path: inset(-20px -20px 100% -20px); transform: none; opacity: 1; }
.slide[data-step-now] [data-effect="grow"]:not([data-shown]) { transform: scale(0.92); }
.slide[data-step-now] [data-effect="slide-out"]:not([data-shown]) { transform: translateX(48px); }
.slide[data-step-now][data-step-transition="morph"] :is([data-step], [data-step-out]):not([data-shown]) { display: none !important; }
.slide[data-step-now][data-spotlight]:not([data-complete]) [data-step][data-shown]:not([data-current]) { opacity: var(--motion-dim); }
html.dp-on .slide[data-step-now] :is([data-step], [data-step-out]) { transition: opacity var(--motion-duration) var(--motion-ease), transform var(--motion-duration) var(--motion-ease), clip-path var(--motion-duration) var(--motion-ease), visibility 0s linear 0s; transition-delay: calc(var(--i, 0) * var(--motion-stagger)); }
html.dp-on .slide[data-step-now] :is([data-step], [data-step-out]):not([data-shown]) { transition-delay: 0s, 0s, 0s, var(--motion-duration); }
html.dp-on[data-motion="reduced"] .slide[data-step-now] :is([data-step], [data-step-out]) { --motion-duration: 180ms; --motion-stagger: 0ms; }
html.dp-on[data-motion="reduced"] .slide[data-step-now] :is([data-step], [data-step-out]):not([data-shown]) { transform: none; clip-path: none; opacity: 0; }
::view-transition-group(*) { animation-duration: var(--morph-duration); animation-timing-function: var(--motion-ease); }
::view-transition-old(*), ::view-transition-new(*) { animation-duration: var(--morph-duration); block-size: 100%; }
::view-transition-old(root), ::view-transition-new(root) { animation-duration: 320ms; }
::view-transition-old(*.sw-text), ::view-transition-new(*.sw-text) { inline-size: auto; block-size: auto; inset-block-start: 50%; translate: 0 -50%; }
`;

/**
 * How many steps a slide has: the highest step any element arrives or leaves at, or the slide's
 * own data-steps when that is higher. Serialized into pages with toString(), so it uses nothing
 * outside its own body.
 * @param {Element} slide
 */
export function stepTotal(slide) {
  const num = (value) => (value == null || value === "" || !Number.isFinite(Number(value)) ? 0 : Number(value));
  let total = num(slide.getAttribute("data-steps"));
  for (const el of slide.querySelectorAll("[data-step], [data-step-out]")) {
    total = Math.max(total, num(el.getAttribute("data-step")), num(el.getAttribute("data-step-out")));
  }
  return Math.max(0, Math.floor(total));
}

/**
 * Put one slide at step n (clamped to its range) by setting the attributes the motion layer
 * reads. `forward` staggers the elements arriving together. Serialized into pages with
 * toString(), so it uses nothing outside its own body.
 * @param {Element} slide
 * @param {number} n
 * @param {boolean} [forward]
 * @returns {{ step: number, total: number }}
 */
export function applyStep(slide, n, forward = false) {
  const num = (value) =>
    value == null || value === "" || !Number.isFinite(Number(value)) ? null : Math.floor(Number(value));
  const marks = Array.from(slide.querySelectorAll("[data-step], [data-step-out]"));
  let total = num(slide.getAttribute("data-steps")) ?? 0;
  for (const el of marks) {
    total = Math.max(total, num(el.getAttribute("data-step")) ?? 0, num(el.getAttribute("data-step-out")) ?? 0);
  }
  const step = Math.max(0, Math.min(total, Math.floor(Number(n) || 0)));
  slide.setAttribute("data-step-now", String(step));
  const before = [];
  for (let i = step + 1; i <= total; i++) before.push(i);
  slide.setAttribute("data-before", before.join(" "));
  slide.toggleAttribute("data-complete", step >= total);
  let order = 0;
  for (const el of marks) {
    const at = num(el.getAttribute("data-step")) ?? 0;
    const out = num(el.getAttribute("data-step-out"));
    const shown = at <= step && (out === null || step < out);
    const arriving = forward && shown && at === step && !el.hasAttribute("data-shown");
    /** @type {HTMLElement} */ (el).style.setProperty("--i", arriving ? String(order++) : "0");
    el.toggleAttribute("data-shown", shown);
    el.toggleAttribute("data-current", shown && at === step && step > 0);
  }
  return { step, total };
}

/**
 * Take a slide's step state away, so it is the finished slide again, exactly as the deck file has
 * it. Serialized into pages with toString(), so it uses nothing outside its own body.
 * @param {Element} slide
 */
export function clearStep(slide) {
  for (const name of ["data-step-now", "data-before", "data-complete"]) slide.removeAttribute(name);
  for (const el of Array.from(slide.querySelectorAll("[data-step], [data-step-out]"))) {
    el.removeAttribute("data-shown");
    el.removeAttribute("data-current");
    /** @type {HTMLElement} */ (el).style.removeProperty("--i");
  }
}

// The same rules over a parsed (cheerio) slide, for Node code that has no DOM: the lint reads a
// slide as the presenter shows it at a step, and export finds the slides it expands.

/** A step attribute's number, or null when it has none. */
export function stepNumber(value) {
  return value === undefined || value === null || value === "" || !Number.isFinite(Number(value))
    ? null
    : Math.floor(Number(value));
}

/** stepTotal over a parsed slide. */
export function parsedStepTotal($, element) {
  let total = stepNumber($(element).attr("data-steps")) ?? 0;
  $(element)
    .find("[data-step], [data-step-out]")
    .each((_, node) => {
      const own = $(node);
      total = Math.max(total, stepNumber(own.attr("data-step")) ?? 0, stepNumber(own.attr("data-step-out")) ?? 0);
    });
  return Math.max(0, total);
}

/** Whether a parsed step element is on its slide at `step`, by applyStep's rule. */
export function parsedShownAt($, node, step) {
  const at = stepNumber($(node).attr("data-step")) ?? 0;
  const out = stepNumber($(node).attr("data-step-out"));
  return at <= step && (out === null || step < out);
}

/** The values a slide's data-play may take; still is motion off for that slide. */
export const PLAY_MODES = Object.freeze(["still", "steps", "cycle"]);

/**
 * How a slide plays: its own data-play, else the deck's motion.play, else steps. Serialized into
 * pages with toString(), so it uses nothing outside its own body.
 * @param {string | null | undefined} play
 * @param {string} [deckPlay]
 * @returns {"still" | "steps" | "cycle"}
 */
export function playOf(play, deckPlay) {
  return play === "still" || play === "steps" || play === "cycle" ? play : deckPlay === "cycle" ? "cycle" : "steps";
}

/**
 * The slides a steps export lays out step by step: the top-level slides with steps that play as
 * steps (a cycle and a still slide export finished), numbered as in the deck.
 * @param {string} html
 * @param {"steps" | "cycle"} [deckPlay] deck.json motion.play
 * @returns {Array<{ slide: number, steps: number }>}
 */
export function steppedSlides(html, deckPlay = DEFAULT_PLAY) {
  const $ = cheerio.load(html);
  const out = [];
  $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .forEach((element, i) => {
      const steps = parsedStepTotal($, element);
      if (steps && playOf($(element).attr("data-play"), deckPlay) === "steps") out.push({ slide: i + 1, steps });
    });
  return out;
}

function invalid(message, file) {
  return new AxiError(`${file}: ${message}`, "VALIDATION_ERROR", [
    "Fix deck.json; the README's deck configuration section describes the motion setting",
  ]);
}

/** How a stepped slide plays when neither it nor the deck says, and how long a cycle holds a step. */
export const DEFAULT_PLAY = "steps";
export const DEFAULT_PLAY_EVERY_MS = 1500;
const PLAY_EVERY_RANGE_MS = [100, 60_000];

/**
 * deck.json `motion`: `{ enabled, play, every }`. `enabled: false` presents the deck still: every
 * slide shows finished, with no build, cycle or morph, as a slide's own data-play="still" does;
 * absent means on. `play` is how a stepped slide that
 * names no data-play of its own plays: "steps" (the default) or "cycle". `every` is how long a
 * cycle holds each step, in milliseconds.
 * @param {unknown} raw
 * @param {string} file
 * @returns {{ enabled: boolean, play: "steps" | "cycle", every: number }}
 */
export function normalizeMotion(raw, file) {
  if (raw === undefined || raw === null) return { enabled: true, play: DEFAULT_PLAY, every: DEFAULT_PLAY_EVERY_MS };
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("motion must be an object", file);
  const motion = /** @type {Record<string, unknown>} */ (raw);
  if (motion.enabled !== undefined && typeof motion.enabled !== "boolean") {
    throw invalid("motion.enabled must be true or false", file);
  }
  if (motion.play !== undefined && motion.play !== "steps" && motion.play !== "cycle") {
    throw invalid('motion.play must be "steps" or "cycle"', file);
  }
  const [least, most] = PLAY_EVERY_RANGE_MS;
  if (
    motion.every !== undefined &&
    (typeof motion.every !== "number" || !Number.isFinite(motion.every) || motion.every < least || motion.every > most)
  ) {
    throw invalid(`motion.every must be a number of milliseconds from ${least} to ${most}`, file);
  }
  return {
    enabled: motion.enabled !== false,
    play: motion.play === "cycle" ? "cycle" : DEFAULT_PLAY,
    every: typeof motion.every === "number" ? Math.round(motion.every) : DEFAULT_PLAY_EVERY_MS,
  };
}
