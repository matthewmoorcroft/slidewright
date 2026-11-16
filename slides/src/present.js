import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { buildSelfContainedHtml } from "../../src/export-bundle.js";
import { parseArgs } from "./args.js";
import { DECK_HTML, deckHtmlFor, readDeckConfig } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { DEFAULT_PLAY, DEFAULT_PLAY_EVERY_MS, MOTION_CSS, applyStep, stepTotal } from "./motion.js";
import { buildSplitDeck, isSplitDeck } from "./slide-files.js";
import { chartDefaults, presentRuntime } from "./present-runtime.js";

const REMOTE_FETCH_TIMEOUT_MS = 15_000;
const REMOTE_REF = /^(?:https?:)?\/\//i;
const GENERATED = /\.(?:present|review)\.html$/i;

// Everything is scoped under `html.dp-on`, which only the runtime sets, so the deck's own rules
// still style the slides and the file degrades to the plain stacked deck if the script never runs.
const PRESENT_CSS = `
html.dp-on, html.dp-on body { margin: 0 !important; padding: 0 !important; width: 100% !important; height: 100% !important; overflow: hidden !important; background: #000 !important; }
html.dp-on body { display: block !important; gap: 0 !important; min-height: 0 !important; }
html.dp-on .dp-hidden, html.dp-on .speaker-notes { display: none !important; }
html.dp-on .slide:not(.dp-current) { display: none !important; }
html.dp-on .slide.dp-current { position: fixed !important; left: 50% !important; top: 50% !important; margin: 0 !important; z-index: 1; flex-shrink: 0; transform-origin: 50% 50% !important; transform: translate(-50%, -50%) scale(var(--dp-scale, 1)) !important; }
html.dp-view-presenter .slide { display: none !important; }
html.dp-on.dp-idle, html.dp-on.dp-idle * { cursor: none !important; }
html[data-present-animations="off"] *, html[data-present-animations="off"] *::before, html[data-present-animations="off"] *::after { animation-duration: 0.01ms !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; transition-delay: 0s !important; scroll-behavior: auto !important; }
#dp-blank-screen { display: none; position: fixed; inset: 0; background: #000; z-index: 20; }
html.dp-blank #dp-blank-screen { display: block; }
#dp-counter, #dp-bar, #dp-toast, #dp-presenter { font: 500 14px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; box-sizing: border-box; }
#dp-counter { position: fixed; right: 14px; bottom: 10px; z-index: 30; padding: 3px 9px; border-radius: 6px; color: rgba(255,255,255,.85); background: rgba(0,0,0,.45); font-variant-numeric: tabular-nums; pointer-events: none; }
html.dp-counter-hidden #dp-counter { display: none; }
#dp-bar { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 40; display: flex; gap: 6px; padding: 6px; border-radius: 10px; background: rgba(20,20,20,.82); transition: opacity .2s; }
html.dp-idle #dp-bar { opacity: 0; pointer-events: none; }
.dp-button { font: inherit; color: #f2f2f2; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.18); border-radius: 7px; padding: 5px 11px; cursor: pointer; margin: 0; }
.dp-button:hover { background: rgba(255,255,255,.2); }
#dp-toast { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); z-index: 50; max-width: 80vw; padding: 10px 14px; border-radius: 8px; color: #fff; background: #b42318; display: none; word-break: break-all; }
#dp-toast.dp-show { display: block; }
#dp-toast.dp-hint { background: rgba(20,20,20,.82); word-break: normal; }
#dp-presenter { position: fixed; inset: 0; z-index: 10; display: flex; flex-direction: column; gap: 12px; padding: 14px 18px 18px; color: #eee; background: #161616; }
#dp-presenter .dp-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
#dp-presenter .dp-group { display: flex; align-items: center; gap: 8px; }
#dp-presenter .dp-elapsed, #dp-presenter .dp-clock { font-size: 34px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: .02em; }
#dp-presenter .dp-elapsed { margin-right: 6px; }
#dp-presenter .dp-position { min-width: 150px; text-align: center; font-size: 18px; }
#dp-presenter .dp-main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 62fr) minmax(0, 38fr); gap: 18px; }
#dp-presenter section { display: flex; flex-direction: column; gap: 6px; min-height: 0; }
#dp-presenter .dp-side { display: flex; flex-direction: column; gap: 18px; min-height: 0; }
#dp-presenter .dp-label { display: flex; align-items: center; gap: 8px; font-size: 13px; text-transform: uppercase; letter-spacing: .08em; color: #9a9a9a; }
#dp-presenter .dp-label .dp-button { padding: 1px 8px; text-transform: none; letter-spacing: 0; }
#dp-presenter .dp-box { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #000; border-radius: 6px; overflow: hidden; outline: 1px solid #333; }
#dp-presenter .dp-current-wrap .dp-box { outline: 2px solid #4a90e2; }
#dp-presenter .dp-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; pointer-events: none; }
#dp-presenter .dp-end-note { display: none; }
#dp-presenter .dp-next-wrap.dp-end .dp-box { display: none; }
#dp-presenter .dp-next-wrap.dp-end .dp-end-note { display: flex; align-items: center; justify-content: center; aspect-ratio: 16 / 9; border-radius: 6px; background: #000; color: #777; font-size: 20px; }
#dp-presenter .dp-notes-wrap { flex: 1; }
#dp-presenter .dp-notes { flex: 1; overflow: auto; padding: 12px 14px; border-radius: 6px; background: #222; line-height: 1.45; color: #f4f4f4; }
#dp-presenter .dp-notes:empty::before { content: "No notes for this slide"; color: #777; }
#dp-presenter .dp-notes p, #dp-presenter .dp-notes ul, #dp-presenter .dp-notes ol { margin: 0 0 .6em; }
#dp-presenter .dp-notes ul, #dp-presenter .dp-notes ol { padding-left: 1.3em; }
`;

// Escape the sequences that would end or confuse a raw-text element when a fetched library is
// inlined as <script> or <style> text.
function rawText(text, tag) {
  return text.replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1").replace(/<!--/g, "<\\!--");
}

async function fetchText(url, fetchImpl) {
  const absolute = url.startsWith("//") ? `https:${url}` : url;
  const response = await fetchImpl(absolute, { signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function topLevelSlides($) {
  return $(".slide")
    .toArray()
    .filter((el) => $(el).parents(".slide").length === 0);
}

/**
 * The presentation layer both presenters share: review chrome removed, the presenter stylesheet
 * and runtime added. `deck present` then bundles the result into one offline file, and the app
 * serves it as is (present-app.js), so the two show the same slides the same way.
 * @param {cheerio.CheerioAPI} $
 * @param {{ animations?: boolean, play?: "steps" | "cycle", every?: number,
 *   leave?: { url: string, label?: string }, alive?: string, aliveEveryMs?: number }} [options]
 *   `animations` (on unless the deck or the run turns it off) is motion: off shows every slide
 *   finished, with no build, cycle or morph, and stills the deck's own CSS animation. `play` and `every` are the deck's motion.play and
 *   motion.every, for stepped slides that name no data-play. `leave` and `alive` are the app's only: the
 *   toolbar's way out, and the heartbeat URL that keeps the server up while the deck is shown
 */
export function decoratePresent(
  $,
  { animations = true, play = DEFAULT_PLAY, every = DEFAULT_PLAY_EVERY_MS, leave, alive, aliveEveryMs } = {},
) {
  $(".ls-add-slide, .ls-notes").remove();
  $("style")
    .filter((_, el) => /\.ls-(?:add-slide|notes)\b/.test($(el).text()))
    .remove();
  $('script[src^="/sdk.js"]').remove();
  $("script[data-ls-review-fit]").remove();

  const slides = topLevelSlides($);
  const notes = slides.filter((el) => {
    const next = $(el).next();
    return $(el).find(".speaker-notes").length > 0 || next.is(".speaker-notes");
  }).length;
  const skipped = slides.filter((el) => {
    const value = $(el).attr("data-skip");
    return value !== undefined && value !== "false";
  }).length;

  const title = $("title").first().text();
  // Without one a phone lays the page out 980px wide, which shrinks the counter and toolbar.
  if ($('meta[name="viewport"]').length === 0) {
    $("head").prepend('<meta name="viewport" content="width=device-width, initial-scale=1">');
  }
  $("html").attr("data-present-animations", animations ? "on" : "off");
  // The motion layer comes along even when theme.css has it, so a theme generated before motion
  // existed still keeps the finished slide whole.
  $("head").append(`<style data-deck-present>${PRESENT_CSS}${MOTION_CSS}</style>`);
  $("body").prepend(
    `<script data-deck-present-early>(${chartDefaults.toString()})(${JSON.stringify(animations)});</script>`,
  );
  const config = {
    title,
    motion: animations ? "on" : "off",
    play,
    every,
    ...(leave ? { leave } : {}),
    ...(alive ? { alive, aliveEveryMs } : {}),
  };
  const steps = `{ applyStep: ${applyStep.toString()}, stepTotal: ${stepTotal.toString()} }`;
  const runtime = `(${presentRuntime.toString()})(${JSON.stringify(config).replace(/</g, "\\u003c")}, ${steps});`;
  $("body").append(`<script data-deck-present>${rawText(runtime, "script")}</script>`);
  return { slides: slides.length, notes, skipped };
}

/**
 * Remote scripts and stylesheets are fetched now and inlined, so the room never waits on the
 * network. One that cannot be fetched is dropped rather than left to stall or fail at showtime.
 */
async function inlineRemoteLibraries($, fetchImpl, warnings) {
  const scripts = $("script[src]")
    .toArray()
    .filter((el) => REMOTE_REF.test($(el).attr("src") || ""));
  const sheets = $("link[href]")
    .toArray()
    .filter((el) => /\bstylesheet\b/i.test($(el).attr("rel") || "") && REMOTE_REF.test($(el).attr("href") || ""));
  for (const [el, attr, tag] of [
    ...scripts.map((el) => [el, "src", "script"]),
    ...sheets.map((el) => [el, "href", "style"]),
  ]) {
    const ref = $(el).attr(attr);
    try {
      const text = await fetchText(ref, fetchImpl);
      const type = tag === "script" && $(el).attr("type") ? ` type="${$(el).attr("type")}"` : "";
      $(el).replaceWith(`<${tag}${type}>${rawText(text, tag)}</${tag}>`);
    } catch (error) {
      $(el).remove();
      warnings.push({ kind: "remote-dropped", ref, reason: error instanceof Error ? error.message : String(error) });
    }
  }
}

function networkRefs(html) {
  const $ = cheerio.load(html);
  const refs = new Set();
  $("[src]").each((_, el) => {
    const src = $(el).attr("src") || "";
    if (REMOTE_REF.test(src)) refs.add(src);
  });
  $("link[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (REMOTE_REF.test(href)) refs.add(href);
  });
  const css = [
    ...$("style")
      .toArray()
      .map((el) => $(el).text()),
    ...$("[style]")
      .toArray()
      .map((el) => $(el).attr("style") || ""),
  ].join("\n");
  for (const match of css.matchAll(/url\(\s*(['"]?)((?:https?:)?\/\/[^'")\s]+)\1\s*\)/gi)) refs.add(match[2]);
  for (const match of css.matchAll(/@import\s+(['"])((?:https?:)?\/\/[^'"]+)\1/gi)) refs.add(match[2]);
  return [...refs];
}

/**
 * Build the presentation file from a deck's HTML: the deck's own slides, styles and scripts,
 * every local asset inlined, remote libraries fetched and inlined, review chrome removed, and the
 * presenter runtime added.
 * @param {string} html
 * @param {{ baseDir: string, fetch?: typeof globalThis.fetch, animations?: boolean, play?: "steps" | "cycle",
 *   every?: number }} options
 */
export async function buildPresentHtml(
  html,
  { baseDir, fetch: fetchImpl = globalThis.fetch, animations = true, play, every },
) {
  /** @type {Array<{ kind: string, ref: string, reason?: string }>} */
  const warnings = [];
  const $ = cheerio.load(html);

  // Remote libraries go first, while the only scripts with a `src` are the deck's own.
  await inlineRemoteLibraries($, fetchImpl, warnings);
  const { slides, notes, skipped } = decoratePresent($, { animations, play, every });

  const bundled = await buildSelfContainedHtml($.html(), { baseDir, confineDir: baseDir });
  for (const warning of bundled.warnings) warnings.push(warning);
  for (const ref of networkRefs(bundled.html)) warnings.push({ kind: "needs-network", ref });

  return { html: bundled.html, slides, notes, skipped, warnings };
}

export function presentPathFor(deckPath) {
  return join(dirname(deckPath), basename(deckPath).replace(/\.html$/i, "") + ".present.html");
}

function openCommand(file) {
  const quoted = /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, "'\\''")}'`;
  if (process.platform === "darwin") return `open ${quoted}`;
  if (process.platform === "win32") return `start "" ${quoted}`;
  return `xdg-open ${quoted}`;
}

/**
 * `deck present <deck> [--motion | --no-motion]`: write <deck>.present.html beside the deck.
 * Motion follows deck.json `motion.enabled` (on when absent); the flags override it for this file,
 * and `--animations` / `--no-animations`, their earlier names, still work. With motion off every
 * slide shows finished. Stepped slides play as deck.json `motion.play` says unless they name their
 * own data-play. The deck file is only read, and the output is replaced atomically, so re-running
 * it mid-talk is safe.
 * @param {string[]} args
 * @param {{ fetch?: typeof globalThis.fetch }} [deps]
 */
export async function runPresent(args, deps = {}) {
  const { positional, switches } = parseArgs(args, {
    booleans: ["motion", "no-motion", "animations", "no-animations"],
  });
  const usage = [`Run \`${DECK_COMMAND} present <deck-dir|deck.html> [--motion | --no-motion]\``];
  if (positional.length > 1) throw new AxiError("present takes one deck", "VALIDATION_ERROR", usage);
  const motionOn = Boolean(switches.motion || switches.animations);
  const motionOff = Boolean(switches["no-motion"] || switches["no-animations"]);
  if (motionOn && motionOff) {
    throw new AxiError("Pass --motion or --no-motion, not both", "VALIDATION_ERROR", usage);
  }
  const deckPath = deckHtmlFor(positional[0] ?? ".");
  if (GENERATED.test(deckPath)) {
    throw new AxiError(
      `${basename(deckPath)} is a generated file; present builds from the deck's deck.html`,
      "VALIDATION_ERROR",
      usage,
    );
  }
  // A split deck's deck.html is a build output, so it is built from the slide files first.
  if (basename(deckPath) === DECK_HTML && isSplitDeck(dirname(deckPath))) buildSplitDeck(dirname(deckPath));
  if (!existsSync(deckPath)) throw new AxiError(`No deck at ${deckPath}`, "VALIDATION_ERROR", usage);

  const baseDir = dirname(deckPath);
  const motion = readDeckConfig(baseDir).config.motion;
  const animations = motionOn ? true : motionOff ? false : motion.enabled;
  const built = await buildPresentHtml(readFileSync(deckPath, "utf8"), {
    baseDir,
    fetch: deps.fetch,
    animations,
    play: motion.play,
    every: motion.every,
  });
  if (built.slides === 0) {
    throw new AxiError(`${deckPath} has no slides (no <div class="slide">)`, "VALIDATION_ERROR", usage);
  }

  const present = presentPathFor(deckPath);
  const temporary = `${present}.${process.pid}.tmp`;
  writeFileSync(temporary, built.html, "utf8");
  renameSync(temporary, present);

  return {
    present,
    url: pathToFileURL(present).href,
    open: openCommand(present),
    slides: built.slides,
    speaker_notes: built.notes,
    ...(built.skipped > 0 ? { skipped_slides: built.skipped } : {}),
    motion: animations ? "on" : "off",
    ...(built.warnings.length > 0 ? { warnings: built.warnings } : {}),
    help: [
      "Open it in Chrome. F (or the first key or click) fullscreen, P presenter view, → / space / PageDown next step or slide, ← / PageUp back, number + Enter jumps, B blanks, C hides the counter, M turns motion off (every slide finished) or on, A switches a stepped slide between steps and a cycle; slides marked data-skip are stepped over",
      `Re-run \`${DECK_COMMAND} present ${positional[0] ?? "."}\` after editing deck.html to refresh it`,
    ],
  };
}
