import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AxiError } from "axi-sdk-js";

import { DECK_HTML, deckHtmlFor, resolveDeckDesign } from "./deck-config.js";
import { lintReport } from "./lint.js";
import { MOTION_CSS, applyStep, clearStep, stepTotal } from "./motion.js";
import { launchBrowser, loadPuppeteer } from "./browser.js";
import { DECK_COMMAND } from "./identity.js";
import { resolveRules } from "./rules.js";
import { buildSplitDeck, isSplitDeck } from "./slide-files.js";

// `deck check` exits 4 when it finds a defect and 5 when it could not measure the slides at all,
// so a script that runs `check && export` never mistakes "not checked" for "fine".
export const EXIT_FINDINGS = 4;
export const EXIT_UNMEASURED = 5;

// How far a content slide's content should reach, as fractions of the frame: its lowest edge
// against the height, and its width against the space between the side margins. A rules layer's
// checks.layout overrides either, and checks.layout.minTextPx the smallest text size (otherwise
// the pack's --fs-small). checks.layout.minContrast and mixedMidTones turn on the colour checks.
export const DEFAULT_LAYOUT = Object.freeze({ fillHeight: 0.75, fillWidth: 0.85 });
// A slide is flagged for small text only past this many characters, so a lone footnote mark or
// a short caption on a chart never trips it.
const SMALL_TEXT_CHARS = 30;

/**
 * Pure helper: given an array of slide measurements, return the slides whose
 * content exceeds maxHeight by more than 4px.
 *
 * @param {Array<{id:string|null, index:number, scrollHeight:number, clientHeight:number}>} measurements
 * @param {number} maxHeight  Fixed slide height in pixels (default 720).
 * @returns {Array<{id:string|null, index:number, overBy:number}>}
 */
export function findOverflow(measurements, maxHeight = 720) {
  return measurements
    .map((measurement) => ({
      id: measurement.id,
      index: measurement.index,
      overBy: measurement.scrollHeight - maxHeight,
    }))
    .filter((result) => result.overBy > 4);
}

/**
 * Pure helper: the layout findings for measured slides. Clipped text inside a box and text that
 * spills out of its box are errors; a content slide that leaves much of the frame empty, small
 * text, a short title that wraps and a big number that wraps are warnings.
 * @param {Array<Record<string, any>>} measurements  what the browser measured per slide
 * @param {{ layout?: Record<string, number>, titles?: { style?: string }, maxHeight?: number }} [options]
 */
export function findLayoutIssues(measurements, { layout = {}, titles = {}, maxHeight = 720 } = {}) {
  const limits = { ...DEFAULT_LAYOUT, ...layout };
  const findings = [];
  for (const slide of measurements) {
    const add = (check, severity, message) => findings.push({ slide: slide.index, check, severity, message });
    for (const box of slide.clipped ?? []) {
      add("clipped", "error", `text clipped by ${box.overBy}px inside a box: "${box.text}"`);
    }
    for (const box of slide.spills ?? []) {
      add(
        "spill",
        "error",
        `text spills ${box.overBy}px out of its box: "${box.text}"; widen the box, shorten the words or give the text room to wrap`,
      );
    }
    for (const loop of slide.loops ?? []) {
      add(
        "flow-return",
        "warning",
        `the return arrow${loop.text ? ` "${loop.text}"` : ""} has a leg at ${loop.legs.map((leg) => `${leg}%`).join(" and ")} under no node; set --from and --to to node centres (${loop.centres.map((centre) => `${centre}%`).join(", ")})`,
      );
    }
    for (const value of slide.wraps ?? []) {
      add(
        "one-line",
        "warning",
        `"${value.text}" wraps to ${value.lines} lines; a big number stays on one line: shorten it (1.3K, not 1,250) or give it a wider box`,
      );
    }
    for (const pair of slide.contrast ?? []) {
      add(
        "contrast",
        "warning",
        `text at ${pair.ratio}:1 contrast, ${pair.fg} on ${pair.bg} (needs ${pair.need}:1): "${pair.text}"; use a text colour that passes on that ground`,
      );
    }
    for (const pair of slide.midTones ?? []) {
      add(
        "colour",
        "warning",
        `${pair.what} ${pair.fg} sits on ${pair.bg}, two mid-tones of different hues: "${pair.text}"; put it on a neutral ground or use one hue family`,
      );
    }
    // The rest holds for content slides only: a cover or divider is meant to be spare.
    if (!slide.content || !slide.extent) continue;
    const { bottom, width, available } = slide.extent;
    if (bottom < limits.fillHeight * maxHeight) {
      add(
        "fill",
        "warning",
        `content ends at ${Math.round(bottom)}px of ${maxHeight}; give it a bigger layout rather than leaving the bottom empty`,
      );
    }
    if (available > 0 && width < limits.fillWidth * available) {
      add(
        "fill",
        "warning",
        `content spans ${Math.round(width)}px of the ${Math.round(available)}px between the margins; widen the layout`,
      );
    }
    const minText = slide.small?.floor;
    if (minText && slide.small && slide.small.chars >= SMALL_TEXT_CHARS && slide.small.smallest < minText) {
      add(
        "text-size",
        "warning",
        `${slide.small.chars} characters of text below ${minText}px (smallest ${slide.small.smallest}px); use a bigger layout or split the slide instead of shrinking the type`,
      );
    }
    if ((titles.style ?? "short") === "short" && slide.titleLines > 1) {
      add("title", "warning", `the title wraps to ${slide.titleLines} lines; shorten it to one`);
    }
  }
  return findings;
}

// While a slide is measured at a step, a part that has not arrived rests where it will land: it
// waits a few pixels lower in the presenter (motion.js), which is not running off the frame.
const STEP_CHECK_CSS = `.slide[data-step-now] :is([data-step], [data-step-out]):not([data-shown]) { transform: none !important; clip-path: none !important; }`;

// Runs in the page before anything is measured: the motion layer, so the finished frame is right
// even under a theme generated before motion existed, and the rule above.
function addCheckStyles(css) {
  const style = globalThis.document.createElement("style");
  style.textContent = css;
  globalThis.document.head.append(style);
}

// Runs in the page: measures every top-level slide, or with `only` the one slide at that position
// (1-based). Kept as one function so puppeteer can serialise it. `minTextPx` is the smallest copy
// size the rules allow (0: the pack's --fs-small); `minContrast` (0: off) the contrast text
// needs, and `mixedMidTones` whether to flag a mid-tone on a mid-tone of another hue.
function measureSlides({ minTextPx = 0, minContrast = 0, mixedMidTones = false, only = 0 } = {}) {
  const doc = globalThis.document;
  const view = globalThis.window;
  // Eyebrows, labels, kickers, badges and captions may sit below the copy floor.
  const EXEMPT_TEXT =
    ".eyebrow, .tag, .status, .badge, .applies, .chip, .kicker, .label, .step-num, .flow-arrow, .flow-group-label, .lane-label, .lane-link, .milestone-when, .matrix-axis, .from-to-head, .card-num, .slide-footer, .footer-num, figcaption, .caption, sup, sub, .speaker-notes, svg, .chart-container, .deck-logo";
  // Text whose colour is not its CSS color, or that sits on a picture.
  const NO_COLOUR_CHECK = "svg, canvas, .chart-container, img, .speaker-notes";
  const NOT_CONTENT = ".speaker-notes, .slide-footer, .footer-num, .deck-logo, script, style, template";
  const px = (value) => Number.parseFloat(value) || 0;
  // A deck whose theme defines no --fs-small (an older or imported deck) is held to 14px.
  const rootSmall = minTextPx || px(view.getComputedStyle(doc.documentElement).getPropertyValue("--fs-small")) || 14;
  const slides = [...doc.querySelectorAll(".slide")].filter((slide) => !slide.parentElement?.closest(".slide"));
  return slides.flatMap((slide, i) => {
    if (only && i + 1 !== only) return [];
    const frame = slide.getBoundingClientRect();
    const style = view.getComputedStyle(slide);
    const content = !slide.matches(".slide-cover, .slide-section, .slide-closing");
    let bottom = 0;
    let left = Infinity;
    let right = -Infinity;
    for (const element of slide.querySelectorAll("*")) {
      if (element.closest(NOT_CONTENT)) continue;
      const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim());
      const media = element.matches("img, svg, canvas, video");
      if (!own && !media) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (view.getComputedStyle(element).visibility === "hidden") continue;
      bottom = Math.max(bottom, Math.min(rect.bottom, frame.bottom) - frame.top);
      left = Math.min(left, Math.max(rect.left, frame.left) - frame.left);
      right = Math.max(right, Math.min(rect.right, frame.right) - frame.left);
    }
    const available = frame.width - px(style.paddingLeft) - px(style.paddingRight);
    const extent = right > left ? { bottom, width: right - left, available } : null;

    let chars = 0;
    let smallest = Infinity;
    const walker = doc.createTreeWalker(slide, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.trim();
      const parent = node.parentElement;
      if (!text || !parent || parent.closest(EXEMPT_TEXT) || parent.closest(NOT_CONTENT)) continue;
      const size = px(view.getComputedStyle(parent).fontSize);
      if (rootSmall && size < rootSmall - 0.5) {
        chars += text.length;
        smallest = Math.min(smallest, size);
      }
    }

    const clipped = [];
    for (const element of slide.querySelectorAll("*")) {
      if (element.closest(".speaker-notes")) continue;
      const cs = view.getComputedStyle(element);
      const hides = (value) => value === "hidden" || value === "clip";
      if (!hides(cs.overflowX) && !hides(cs.overflowY)) continue;
      if (cs.textOverflow === "ellipsis" || (cs.webkitLineClamp && cs.webkitLineClamp !== "none")) continue;
      if (!element.textContent.trim() || element.clientHeight === 0) continue;
      const overBy = Math.max(
        hides(cs.overflowY) ? element.scrollHeight - element.clientHeight : 0,
        hides(cs.overflowX) ? element.scrollWidth - element.clientWidth : 0,
      );
      if (overBy > 2) clipped.push({ overBy, text: element.textContent.replace(/\s+/g, " ").trim().slice(0, 60) });
    }

    // Text that runs out of the box it sits in while the box lets it overflow visibly, such as a
    // long word in a narrow flow node. A box is an element with a visible edge (a fill or a
    // border); text in an absolutely positioned element without one was placed there on purpose.
    const spills = [];
    const boxes = new Map();
    const visible = (value) => {
      const match = /rgba?\(([^)]+)\)/.exec(value);
      if (!match) return value !== "transparent";
      const parts = match[1].split(/[\s,/]+/).filter(Boolean);
      return parts.length < 4 || Number.parseFloat(parts[3]) > 0;
    };
    const isBox = (element) => {
      if (boxes.has(element)) return boxes.get(element);
      const cs = view.getComputedStyle(element);
      const edged = ["Top", "Right", "Bottom", "Left"].some(
        (side) =>
          px(cs[`border${side}Width`]) > 0 && cs[`border${side}Style`] !== "none" && visible(cs[`border${side}Color`]),
      );
      const filled = visible(cs.backgroundColor) || cs.backgroundImage !== "none";
      const open = cs.overflowX === "visible" && cs.overflowY === "visible";
      const box = !["inline", "contents"].includes(cs.display) && open && (edged || filled);
      boxes.set(element, box);
      return box;
    };
    const spilled = new Map();
    const spillWalker = doc.createTreeWalker(slide, 4);
    for (let node = spillWalker.nextNode(); node; node = spillWalker.nextNode()) {
      const parent = node.parentElement;
      if (!node.textContent.trim() || !parent || parent.closest(NOT_CONTENT) || parent.closest(NO_COLOUR_CHECK))
        continue;
      let box = null;
      for (let element = parent; element && element !== slide; element = element.parentElement) {
        if (isBox(element)) {
          box = element;
          break;
        }
        if (["absolute", "fixed"].includes(view.getComputedStyle(element).position)) break;
      }
      if (!box) continue;
      const cs = view.getComputedStyle(box);
      const outer = box.getBoundingClientRect();
      const inner = {
        left: outer.left + px(cs.borderLeftWidth),
        right: outer.right - px(cs.borderRightWidth),
        top: outer.top + px(cs.borderTopWidth),
        bottom: outer.bottom - px(cs.borderBottomWidth),
      };
      // A glyph box is taller than a tight line, so the edge above and below allows for it.
      const slack = px(view.getComputedStyle(parent).fontSize) * 0.3;
      const range = doc.createRange();
      range.selectNodeContents(node);
      let overBy = 0;
      for (const rect of range.getClientRects()) {
        if (rect.width === 0 || rect.height === 0) continue;
        overBy = Math.max(
          overBy,
          inner.left - rect.left,
          rect.right - inner.right,
          inner.top - rect.top - slack,
          rect.bottom - inner.bottom - slack,
        );
      }
      if (overBy > 2) spilled.set(box, Math.max(spilled.get(box) ?? 0, Math.round(overBy)));
    }
    for (const [box, overBy] of spilled) {
      spills.push({ overBy, text: box.textContent.replace(/\s+/g, " ").trim().slice(0, 60) });
    }

    // A big number that must stay on one line: the metric strip's values, a hero metric's value,
    // or anything marked one-line. Lines are counted from where the text's own boxes sit.
    const wraps = [];
    for (const element of slide.querySelectorAll(".metric-value, .hero-value, .one-line, [data-one-line]")) {
      if (element.closest(NOT_CONTENT) || !element.textContent.trim()) continue;
      const range = doc.createRange();
      range.selectNodeContents(element);
      // Boxes on one line overlap by at least half the smaller one's height, so a smaller unit
      // set beside the number joins its line while the next line of a wrap does not.
      const lines = [];
      for (const rect of range.getClientRects()) {
        if (rect.width === 0 || rect.height === 0) continue;
        const line = lines.find(
          (entry) =>
            Math.min(entry.bottom, rect.bottom) - Math.max(entry.top, rect.top) >=
            Math.min(entry.bottom - entry.top, rect.height) / 2,
        );
        if (line) {
          line.top = Math.min(line.top, rect.top);
          line.bottom = Math.max(line.bottom, rect.bottom);
        } else lines.push({ top: rect.top, bottom: rect.bottom });
      }
      if (lines.length > 1) {
        wraps.push({ lines: lines.length, text: element.textContent.replace(/\s+/g, " ").trim().slice(0, 40) });
      }
    }

    // A return arrow's legs must stand under nodes of the flow it loops on; when one does not,
    // say where the node centres are, as the share of the width --from and --to take.
    const loops = [];
    for (const arrow of slide.querySelectorAll(".flow-loop > .flow-return")) {
      const loop = arrow.parentElement;
      const box = loop.getBoundingClientRect();
      const nodes = [...loop.querySelectorAll(":scope > .flow .flow-node")]
        .map((nodeEl) => nodeEl.getBoundingClientRect())
        .filter((rect) => rect.width > 0);
      const rect = arrow.getBoundingClientRect();
      if (!nodes.length || box.width === 0 || rect.width === 0) continue;
      const share = (x) => Math.round(((x - box.left) / box.width) * 100);
      const stray = [rect.left + 1, rect.right - 1].filter(
        (x) => !nodes.some((node) => x >= node.left + 4 && x <= node.right - 4),
      );
      if (stray.length) {
        loops.push({
          legs: stray.map(share),
          centres: nodes.map((node) => share((node.left + node.right) / 2)),
          text: arrow.textContent.replace(/\s+/g, " ").trim().slice(0, 40),
        });
      }
    }

    // Colour: what each piece of text, and each coloured box, sits on.
    const contrast = [];
    const midTones = [];
    if (minContrast || mixedMidTones) {
      const parse = (value) => {
        const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
        const srgb = /^color\(srgb ([^)]+)\)$/.exec(value);
        const parts = (rgb || srgb)?.[1]
          .split(/[\s,/]+/)
          .filter(Boolean)
          .map((part) => (part.endsWith("%") ? Number.parseFloat(part) / 100 : Number.parseFloat(part)));
        if (!parts || parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
        const scale = srgb ? 255 : 1;
        return [parts[0] * scale, parts[1] * scale, parts[2] * scale, parts[3] ?? 1];
      };
      const over = (top, under) => {
        const a = top[3];
        return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1);
      };
      // The colour behind an element, composited up to the first opaque fill; null when a picture
      // or an unreadable colour is in the way.
      const backgroundOf = (element) => {
        const layers = [];
        for (let node = element; node; node = node.parentElement) {
          const cs = view.getComputedStyle(node);
          if (cs.backgroundImage !== "none") return null;
          const colour = parse(cs.backgroundColor);
          if (!colour) return null;
          if (colour[3] > 0) layers.push(colour);
          if (colour[3] >= 1 || node === slide) break;
        }
        let out = [255, 255, 255, 1];
        for (const layer of layers.reverse()) out = over(layer, out);
        return out;
      };
      const luminance = (c) => {
        const [r, g, b] = c.slice(0, 3).map((v) => {
          const x = v / 255;
          return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a, b) => {
        const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
      };
      const hex = (c) =>
        `#${c
          .slice(0, 3)
          .map((v) => Math.round(v).toString(16).padStart(2, "0"))
          .join("")}`;
      // A mid-tone: a saturated colour that is neither a pale tint nor a deep shade. Its hue, or null.
      const midHue = (c) => {
        const [r, g, b] = c.slice(0, 3).map((v) => v / 255);
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const light = (max + min) / 2;
        const sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * light - 1));
        if (sat < 0.3 || light < 0.25 || light > 0.75) return null;
        const d = max - min;
        const hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        return (hue * 60 + 360) % 360;
      };
      const clash = (a, b) => {
        const x = midHue(a);
        const y = midHue(b);
        if (x === null || y === null) return false;
        const apart = Math.abs(x - y);
        return Math.min(apart, 360 - apart) >= 30;
      };
      const excerpt = (element) => element.textContent.replace(/\s+/g, " ").trim().slice(0, 50);
      const seen = new Set();
      const textWalker = doc.createTreeWalker(slide, 4);
      for (let node = textWalker.nextNode(); node; node = textWalker.nextNode()) {
        const parent = node.parentElement;
        if (!node.textContent.trim() || !parent || parent.closest(NOT_CONTENT) || parent.closest(NO_COLOUR_CHECK))
          continue;
        const rect = parent.getBoundingClientRect();
        const cs = view.getComputedStyle(parent);
        if (rect.width === 0 || rect.height === 0 || cs.visibility === "hidden") continue;
        const bg = backgroundOf(parent);
        const colour = parse(cs.color);
        if (!bg || !colour) continue;
        const fg = over(colour, bg);
        const key = `${hex(fg)}|${hex(bg)}`;
        if (seen.has(key)) continue;
        const size = px(cs.fontSize);
        const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
        const need = large ? Math.min(3, minContrast) : minContrast;
        const measured = ratio(fg, bg);
        if (minContrast && measured < need - 0.05) {
          seen.add(key);
          contrast.push({ ratio: measured.toFixed(1), need, fg: hex(fg), bg: hex(bg), text: excerpt(parent) });
        } else if (mixedMidTones && clash(fg, bg)) {
          seen.add(key);
          midTones.push({ what: "text", fg: hex(fg), bg: hex(bg), text: excerpt(parent) });
        }
      }
      if (mixedMidTones) {
        for (const element of slide.querySelectorAll("*")) {
          if (element.closest(NOT_CONTENT) || element.closest(NO_COLOUR_CHECK)) continue;
          const fill = parse(view.getComputedStyle(element).backgroundColor);
          if (!fill || fill[3] < 0.5 || !element.parentElement) continue;
          const under = backgroundOf(element.parentElement);
          if (!under) continue;
          const top = over(fill, under);
          const key = `fill ${hex(top)}|${hex(under)}`;
          if (seen.has(key) || !clash(top, under)) continue;
          seen.add(key);
          midTones.push({ what: "a box in", fg: hex(top), bg: hex(under), text: excerpt(element) });
        }
      }
    }

    let titleLines = 0;
    const title = slide.querySelector("h1, h2");
    if (content && title) {
      const cs = view.getComputedStyle(title);
      const lineHeight = px(cs.lineHeight) || px(cs.fontSize) * 1.2;
      if (lineHeight) titleLines = Math.round(title.getBoundingClientRect().height / lineHeight);
    }

    return {
      id: slide.id || null,
      index: i + 1,
      scrollHeight: slide.scrollHeight,
      clientHeight: slide.clientHeight,
      content,
      extent,
      small: { chars, smallest: Number.isFinite(smallest) ? smallest : null, floor: rootSmall || null },
      clipped,
      spills: spills.slice(0, 5),
      loops,
      wraps,
      titleLines,
      contrast: contrast.slice(0, 3),
      midTones: midTones.slice(0, 3),
    };
  });
}

// Runs in the page after the finished frame is measured: puts each stepped slide at each earlier
// step in turn, measures it there and leaves it finished again. The step functions and the
// measure come in as arguments, serialised like this function.
function measureSteps(apply, totalOf, clear, measure, options) {
  const slides = [...globalThis.document.querySelectorAll(".slide")].filter(
    (slide) => !slide.parentElement?.closest(".slide"),
  );
  const out = [];
  slides.forEach((slide, i) => {
    const total = totalOf(slide);
    for (let step = 0; step < total; step++) {
      apply(slide, step);
      for (const measured of measure({ ...options, only: i + 1 })) out.push({ ...measured, step });
    }
    if (total) clear(slide);
  });
  return out;
}

/**
 * Pure helper: the defects a stepped slide has only at some of its steps, each named with them.
 * Only errors count (running off the frame, clipped or spilling text): an earlier step is meant
 * to be emptier, so fill, text-size and title warnings stay with the finished frame. A defect the
 * finished frame already reports is not repeated.
 * @param {Array<any>} measurements  the finished frame, one entry per slide
 * @param {Array<any>} stepped  per-step measurements, each with its `step`
 * @param {{ layout?: Record<string, number>, titles?: { style?: string }, maxHeight?: number }} [options]
 * @returns {{ layout: Array<Record<string, any>>,
 *   overflowing: Array<{ id: string | null, index: number, overBy: number, steps: number[] }> }}
 */
export function findStepIssues(measurements, stepped, { maxHeight = 720, ...options } = {}) {
  const finished = new Set(
    findLayoutIssues(measurements, { maxHeight, ...options }).map((finding) => `${finding.slide}\n${finding.message}`),
  );
  const overflowing = new Set(findOverflow(measurements, maxHeight).map((offender) => offender.index));
  /** @type {Map<string, { finding: Record<string, any>, steps: number[] }>} */
  const layout = new Map();
  /** @type {Map<number, { id: string | null, index: number, overBy: number, steps: number[] }>} */
  const overflow = new Map();
  for (const measured of stepped) {
    for (const finding of findLayoutIssues([measured], { maxHeight, ...options })) {
      const key = `${finding.slide}\n${finding.message}`;
      if (finding.severity !== "error" || finished.has(key)) continue;
      const entry = layout.get(key) ?? { finding, steps: [] };
      entry.steps.push(measured.step);
      layout.set(key, entry);
    }
    for (const offender of findOverflow([measured], maxHeight)) {
      if (overflowing.has(offender.index)) continue;
      const entry = overflow.get(offender.index) ?? { ...offender, overBy: 0, steps: [] };
      entry.overBy = Math.max(entry.overBy, offender.overBy);
      entry.steps.push(measured.step);
      overflow.set(offender.index, entry);
    }
  }
  const named = (steps) => `at step${steps.length > 1 ? "s" : ""} ${steps.join(", ")}`;
  return {
    layout: [...layout.values()].map(({ finding, steps }) => ({
      ...finding,
      message: `${named(steps)}: ${finding.message}`,
    })),
    overflowing: [...overflow.values()],
  };
}

/**
 * CLI entry point for `deck check <deck.html> [--max-height N]`.
 *
 * Runs the lint, then loads the deck headlessly at 1280x720 and measures every slide: overflow of
 * the frame, text clipped inside a box or spilling out of one (errors, exit 4), and how much of
 * the frame a content slide uses, small text, wrapping titles and big numbers that wrap
 * (warnings). When no browser can measure the slides, the
 * result says so and the exit code is 5.
 *
 * @param {string[]} args  CLI arguments after "check".
 * @param {{ load?: () => Promise<any> }} [options]  tests replace the puppeteer loader
 */
export async function runCheck(args, { load = loadPuppeteer } = {}) {
  const { deckPath, maxHeight } = parseArgs(args);
  const deckFile = deckHtmlFor(deckPath);
  // The browser loads deck.html, which a split deck builds from its slide files first.
  if (path.basename(deckFile) === DECK_HTML && isSplitDeck(path.dirname(deckFile)))
    buildSplitDeck(path.dirname(deckFile));
  const design = resolveDeckDesign(path.dirname(deckFile));
  // The design-principle checks need no browser, so they run with or without Puppeteer.
  const principles = lintReport(design, readFileSync(deckFile, "utf8"), { setExitCode: true });

  const unmeasured = (reason, help) => {
    process.exitCode = EXIT_UNMEASURED;
    return { checked: false, reason, principles, help };
  };
  const puppeteer = await load();
  if (!puppeteer) {
    return unmeasured(`Puppeteer is required for the layout check of \`${DECK_COMMAND} check\` but is not installed.`, [
      "Install it with `pnpm add -D puppeteer`",
      "The slides were not measured, so this exits 5; the lint above still ran",
    ]);
  }

  const fileUrl = pathToFileURL(deckFile).href;
  const rules = resolveRules(design);
  let browser;
  try {
    browser = await launchBrowser({ puppeteer });
  } catch (error) {
    if (!(error instanceof AxiError)) throw error;
    return unmeasured(error.message, [...(error.suggestions ?? []), "The slides were not measured, so this exits 5"]);
  }
  let measurements;
  /** @type {Array<Record<string, any>>} */
  let stepped = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: maxHeight });
    await page.goto(fileUrl, { waitUntil: "networkidle0" });
    const { minTextPx = 0, minContrast = 0, mixedMidTones = false } = rules.checks.layout;
    const options = { minTextPx, minContrast, mixedMidTones };
    await page.evaluate(addCheckStyles, `${MOTION_CSS}\n${STEP_CHECK_CSS}`);
    measurements = await page.evaluate(measureSlides, options);
    if (measurements.length > 0) {
      stepped = await page.evaluate(
        `(${measureSteps})(${applyStep}, ${stepTotal}, ${clearStep}, ${measureSlides}, ${JSON.stringify(options)})`,
      );
    }
  } finally {
    await browser.close();
  }

  if (measurements.length === 0) {
    return unmeasured(`No slides to measure in ${deckFile}: the deck has no top-level .slide`, [
      "A deck with no slides is not a deck that passed; the slides were not measured, so this exits 5",
    ]);
  }
  const limits = { layout: rules.checks.layout, titles: rules.titles, maxHeight };
  const atSteps = findStepIssues(measurements, stepped, limits);
  /** @type {Array<{ id: string | null, index: number, overBy: number, steps?: number[] }>} */
  const offenders = [...findOverflow(measurements, maxHeight), ...atSteps.overflowing].sort(
    (a, b) => b.overBy - a.overBy,
  );
  const layout = [...findLayoutIssues(measurements, limits), ...atSteps.layout].sort((a, b) => a.slide - b.slide);
  if (offenders.length > 0 || layout.some((finding) => finding.severity === "error")) {
    process.exitCode = EXIT_FINDINGS;
  }
  return {
    checked: true,
    slides: measurements.length,
    overflowing: offenders.map((offender) => ({
      slide: offender.id ?? `slide-${offender.index}`,
      over_by_px: offender.overBy,
      ...(offender.steps ? { steps: offender.steps } : {}),
    })),
    layout,
    principles,
  };
}

/**
 * Parse the positional <deck.html> argument and optional --max-height flag
 * out of the raw args array.
 *
 * @param {string[]} args
 * @returns {{ deckPath: string, maxHeight: number }}
 */
function parseArgs(args) {
  let deckPath = null;
  let maxHeight = 720;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max-height" && args[i + 1] !== undefined) {
      maxHeight = parseInt(args[i + 1], 10);
      i++;
    } else if (!args[i].startsWith("-")) {
      deckPath = args[i];
    }
  }

  if (!deckPath) {
    throw new AxiError("check needs a deck file", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} check <deck.html> [--max-height 720]\``,
    ]);
  }

  return { deckPath, maxHeight };
}
