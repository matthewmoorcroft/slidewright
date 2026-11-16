// One file per slide. A split deck keeps each slide in its own file, so agents can edit different
// slides at the same time and each edit reads and writes a few kilobytes instead of the whole deck:
//
//   <deck>/deck.json           "slides": [{ "id": "3f9a1c07" }, …] is the slide order
//   <deck>/slides/_shell.html  the document around the slides (head, theme, global styles, the
//                              scripts after the last slide), with `<!-- deck:slides -->` where
//                              the slides go
//   <deck>/slides/<id>.html    one slide unit: the comments and <style> blocks just before the
//                              slide, the slide div, and the chart scripts for its canvases
//   <deck>/slides/<id>.css     optional slide-scoped CSS, emitted just before the slide
//   <deck>/slides/<id>.notes.md optional speaker notes, emitted as a .speaker-notes after the slide
//
// deck.html, deck.review.html and deck.present.html are build outputs. Splitting cuts deck.html
// at byte offsets, so building an unedited split deck reproduces deck.html byte for byte (plus a
// data-slide-id on any slide that had none). Positions are a build concern: a slide file may
// carry a stale `id="slide-N"` after a move, and the build numbers the slides in deck.json order,
// so a move or an insert never rewrites the other slides' files.
//
// Writes are per slide: an atomic rename under a per-slide lock, and only after the file still
// holds exactly what the command read (and, with `--base`, what the agent read). The order,
// deck.json and the shell change only under the short deck lock.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { DECK_FILE, DECK_HTML, readDeckConfig } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { buildReviewHtml, reviewPathFor } from "./review.js";
import { contentHash, normalizeHtml } from "./slide-hash.js";
import { SLIDE_ID_ATTR, SLIDE_ID_RE, mintSlideId } from "./slide-ids.js";

export const SLIDES_DIR = "slides";
export const SHELL_FILE = "_shell.html";
export const BUILD_RECORD = ".build.json";
export const LOCKS_DIR = ".locks";
export const SLIDES_MARKER = "<!-- deck:slides -->";
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 5 * 60_000;

function invalid(message, suggestions = []) {
  return new AxiError(message, "VALIDATION_ERROR", suggestions);
}

/** A write refused because someone else changed what this command read. */
function conflict(message, suggestions = [], { retryable = false } = {}) {
  const error = new AxiError(message, "CONFLICT", suggestions);
  Object.defineProperty(error, "retryable", { value: retryable });
  return error;
}

/** Whether a refused write may be re-run from a fresh read (only the order or shell moved). */
export function isRetryableConflict(error) {
  return Boolean(error && /** @type {any} */ (error).retryable);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** The hash an agent quotes as `--base`: the slide file's content hash (tellr's normalisation). */
export function fileHash(text) {
  return contentHash(text);
}

export function slidesDirFor(deckDir) {
  return path.join(deckDir, SLIDES_DIR);
}

export function slideFileFor(deckDir, id, ext = ".html") {
  return path.join(deckDir, SLIDES_DIR, `${id}${ext}`);
}

/** A deck is split when its deck.json lists the slide order. */
export function isSplitDeck(deckDir) {
  try {
    return Array.isArray(readDeckConfig(deckDir).config.slides);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Locks and atomic writes
// ---------------------------------------------------------------------------

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(file) {
  try {
    const { pid, at } = JSON.parse(readFileSync(file, "utf8"));
    if (Date.now() - Date.parse(at) > LOCK_STALE_MS) return true;
    try {
      process.kill(Number(pid), 0);
      return false;
    } catch (error) {
      return /** @type {any} */ (error)?.code === "ESRCH";
    }
  } catch {
    // A half-written lock file is fresh for a moment; treat an old unreadable one as stale.
    try {
      return Date.now() - statSync(file).mtimeMs > 2_000;
    } catch {
      return false;
    }
  }
}

/**
 * Take `<deck>/.locks/<name>.lock` (exclusive create), waiting while another edit holds it.
 * Returns the release function. A lock whose process is gone is taken over.
 * @param {string} deckDir
 * @param {string} name
 */
export function acquireLock(deckDir, name, { waitMs = LOCK_WAIT_MS } = {}) {
  const dir = path.join(deckDir, LOCKS_DIR);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.lock`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== "EEXIST") throw error;
    }
    if (lockIsStale(file)) {
      rmSync(file, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      let holder = "another edit";
      try {
        holder = `process ${JSON.parse(readFileSync(file, "utf8")).pid}`;
      } catch {
        // The holder is only for the message.
      }
      throw conflict(`${name === "deck" ? "The deck" : `Slide ${name}`} is locked by ${holder}`, [
        "Another agent is writing it right now; run the command again in a moment",
      ]);
    }
    sleepSync(20);
  }
}

/** Write through a temp file in `.locks/` and a rename, so a reader never sees half a file. */
export function writeFileAtomic(deckDir, file, content) {
  const dir = path.join(deckDir, LOCKS_DIR);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(dir, `tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  writeFileSync(temp, content);
  renameSync(temp, file);
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

// ---------------------------------------------------------------------------
// Splitting a deck document into slide units
// ---------------------------------------------------------------------------

/** Canvas ids a chart script initialises, from its `// Canvas: <id>` line or getElementById calls. */
export function scriptCanvasIds(scriptHtml) {
  const ids = new Set();
  for (const match of scriptHtml.matchAll(/\/\/\s*Canvas:\s*([\w-]+)/g)) ids.add(match[1]);
  for (const match of scriptHtml.matchAll(/getElementById\(\s*["'`]([\w-]+)["'`]\s*\)/g)) ids.add(match[1]);
  return ids;
}

function topLevelSlides($) {
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0);
}

const isBlankText = (node) => node.type === "text" && !node.data.trim();

/**
 * Give every top-level slide a valid, unique data-slide-id by editing only its start tag, so the
 * rest of the document keeps its bytes. Returns the stamped html and how many slides changed.
 * @param {string} html
 * @param {{ random?: () => string }} [options]
 */
export function stampIdsInPlace(html, { random } = {}) {
  const $ = cheerio.load(html, { sourceCodeLocationInfo: true });
  const slides = topLevelSlides($);
  const taken = new Set();
  const needs = [];
  for (const element of slides) {
    const id = $(element).attr(SLIDE_ID_ATTR) ?? "";
    if (SLIDE_ID_RE.test(id) && !taken.has(id)) taken.add(id);
    else needs.push(element);
  }
  const edits = needs.map((element) => {
    const id = mintSlideId(taken, random);
    const tag = element.sourceCodeLocation?.startTag;
    if (!tag) throw invalid("A slide has no source position (the HTML is malformed around it); fix it, then split");
    const existing = tag.attrs?.[SLIDE_ID_ATTR];
    if (existing) return { start: existing.startOffset, end: existing.endOffset, text: `${SLIDE_ID_ATTR}="${id}"` };
    const close = html.slice(tag.startOffset, tag.endOffset).endsWith("/>") ? tag.endOffset - 2 : tag.endOffset - 1;
    return { start: close, end: close, text: ` ${SLIDE_ID_ATTR}="${id}"` };
  });
  return { html: applyEdits(html, edits), stamped: edits.length, slides: slides.length };
}

function applyEdits(text, edits) {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

/**
 * Cut a deck document into its shell and one unit per slide, at byte offsets. Unit k runs from the
 * first comment or style just before slide k (for the first slide) or from the end of unit k-1,
 * through slide k and the chart scripts for its canvases right after it, and the whitespace after
 * those. `assembleDeck(shell, units)` returns `html` exactly.
 * @param {string} html a deck whose slides all carry a unique data-slide-id
 */
export function cutDeck(html) {
  if (html.includes(SLIDES_MARKER)) throw invalid(`The deck already contains ${SLIDES_MARKER}; it cannot be split`);
  const $ = cheerio.load(html, { sourceCodeLocationInfo: true });
  const slides = topLevelSlides($);
  if (slides.length === 0) throw invalid("The deck has no slides to split");
  const parent = slides[0].parent;
  if (slides.some((element) => element.parent !== parent)) {
    throw invalid("The deck's slides are not all siblings of one element, so it cannot be split into slide files", [
      'Put every <div class="slide"> directly inside the same parent (usually <body>)',
    ]);
  }
  const siblings = parent.children;
  const loc = (node) => {
    const at = node.sourceCodeLocation;
    if (!at) throw invalid("Part of the deck has no source position (the HTML is malformed); fix it, then split");
    return at;
  };
  const cores = slides.map((element) => {
    const canvases = new Set(
      $(element)
        .find("canvas[id]")
        .map((_, el) => $(el).attr("id"))
        .get(),
    );
    let end = loc(element).endOffset;
    for (let i = siblings.indexOf(element) + 1; i < siblings.length; i++) {
      const node = siblings[i];
      if (isBlankText(node)) continue;
      const owned =
        node.type === "script" &&
        $(node).is("[data-slide-scripts]") &&
        [...scriptCanvasIds($(node).html() || "")].some((id) => canvases.has(id));
      if (!owned) break;
      end = loc(node).endOffset;
    }
    return { element, start: loc(element).startOffset, end };
  });
  let first = cores[0].start;
  for (let i = siblings.indexOf(slides[0]) - 1; i >= 0; i--) {
    const node = siblings[i];
    if (isBlankText(node)) continue;
    if (node.type === "comment" || node.type === "style" || ("name" in node && node.name === "style")) {
      first = loc(node).startOffset;
    } else break;
  }
  const starts = cores.map((core, k) => {
    if (k === 0) return first;
    let at = cores[k - 1].end;
    while (at < core.start && /\s/.test(html[at])) at++;
    return at;
  });
  const units = cores.map((core, k) => ({
    id: String($(core.element).attr(SLIDE_ID_ATTR)),
    html: html.slice(starts[k], k + 1 < cores.length ? starts[k + 1] : core.end),
  }));
  const shell = `${html.slice(0, first)}${SLIDES_MARKER}${html.slice(cores.at(-1).end)}`;
  const seen = new Set();
  for (const unit of units) {
    if (!SLIDE_ID_RE.test(unit.id) || seen.has(unit.id)) {
      throw invalid(`Slide ids must be unique 8-hex data-slide-id values; ${unit.id} is not`);
    }
    seen.add(unit.id);
  }
  return { shell, units };
}

/** The document for a shell and its units, in order. */
export function assembleDeck(shell, units) {
  const at = shell.indexOf(SLIDES_MARKER);
  if (at === -1 || shell.indexOf(SLIDES_MARKER, at + 1) !== -1) {
    throw invalid(`${SLIDES_DIR}/${SHELL_FILE} must contain ${SLIDES_MARKER} exactly once`);
  }
  return shell.slice(0, at) + units.join("") + shell.slice(at + SLIDES_MARKER.length);
}

/**
 * Split a deck document: stamp missing ids in place, then cut it. Refuses unless assembling the
 * result gives back the stamped document byte for byte.
 * @param {string} html
 * @param {{ random?: () => string }} [options]
 */
export function splitDeckHtml(html, { random } = {}) {
  const stamped = stampIdsInPlace(html, { random });
  const { shell, units } = cutDeck(stamped.html);
  if (
    assembleDeck(
      shell,
      units.map((unit) => unit.html),
    ) !== stamped.html
  ) {
    throw new AxiError("Splitting would not reproduce deck.html exactly; nothing was written", "SERVER_ERROR");
  }
  return { html: stamped.html, stamped: stamped.stamped, shell, units };
}

// ---------------------------------------------------------------------------
// Reading a split deck and numbering its units
// ---------------------------------------------------------------------------

/**
 * Everything a split deck's build reads, as it is on disk now.
 * @param {string} deckDir
 */
export function readSplitSource(deckDir) {
  const { config, file } = readDeckConfig(deckDir);
  if (!Array.isArray(config.slides)) {
    throw invalid(`${deckDir} is not split into slide files`, [`Run \`${DECK_COMMAND} split ${deckDir}\``]);
  }
  const order = config.slides.map((entry) => entry.id);
  const shellFile = path.join(deckDir, SLIDES_DIR, SHELL_FILE);
  const shell = readIfExists(shellFile);
  if (shell === null) throw new AxiError(`${shellFile} is missing`, "NOT_FOUND", [`Restore it from a snapshot`]);
  /** @type {Map<string, string>} */
  const units = new Map();
  /** @type {Map<string, string>} */
  const css = new Map();
  /** @type {Map<string, string>} */
  const notes = new Map();
  for (const id of order) {
    const unit = readIfExists(slideFileFor(deckDir, id));
    if (unit === null) {
      throw new AxiError(`${file} lists slide ${id}, but ${SLIDES_DIR}/${id}.html is missing`, "NOT_FOUND", [
        `Restore it from a snapshot, or remove ${id} from "slides" in ${DECK_FILE}`,
      ]);
    }
    units.set(id, unit);
    const style = readIfExists(slideFileFor(deckDir, id, ".css"));
    if (style !== null) css.set(id, style);
    const note = readIfExists(slideFileFor(deckDir, id, ".notes.md"));
    if (note !== null) notes.set(id, note);
  }
  const listed = new Set(order);
  const orphans = readdirSync(slidesDirFor(deckDir))
    .filter((name) => /^[0-9a-f]{8}\.html$/.test(name) && !listed.has(name.slice(0, 8)))
    .map((name) => `${SLIDES_DIR}/${name}`);
  return { dir: deckDir, order, shell, units, css, notes, orphans };
}

/** Rewrite each `#slide-…` in a stylesheet: all of them to `own` when it names one, else by `map`. */
function remapCss(css, own, map) {
  const named = new Set(css.match(/#slide-[\w-]+/g) ?? []);
  if (named.size === 0) return css;
  if (named.size === 1 && own) return css.replace(/#slide-[\w-]+/g, `#${own}`);
  return css.replace(/#(slide-[\w-]+)/g, (whole, id) => (map.has(id) ? `#${map.get(id)}` : whole));
}

function remapStyles(html, own, map) {
  return html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (whole, open, css, close) => {
    const rewritten = remapCss(css, own, map);
    return rewritten === css ? whole : `${open}${rewritten}${close}`;
  });
}

/** The single top-level slide of a unit, with its source positions, or an error naming the file. */
function unitRoot(unitHtml, id) {
  const $ = cheerio.load(unitHtml, { sourceCodeLocationInfo: true }, false);
  const roots = $.root()
    .children()
    .toArray()
    .filter((node) => $(node).hasClass("slide"));
  const nested = $(".slide")
    .toArray()
    .filter((node) => $(node).parents(".slide").length === 0);
  if (roots.length !== 1 || nested.length !== 1) {
    throw invalid(`${SLIDES_DIR}/${id}.html must hold exactly one top-level <div class="slide">`, [
      "Keep one slide per file: the slide, the <style> blocks just before it and its chart scripts",
    ]);
  }
  return { $, root: roots[0] };
}

/**
 * Number a split deck's units in order, the way `deck renumber` numbers a single file: each root
 * gets `id="slide-N"` and `data-slide-index="N"` and the data-slide-id of its file, and each
 * unit's `#slide-…` style scopes follow. Only what is out of date is rewritten, so an unedited
 * split deck builds to its original bytes. `renamed` maps each old positional id to its new one.
 * @param {string[]} order
 * @param {Map<string, string>} sources
 */
export function numberUnits(order, sources) {
  const roots = order.map((id) => {
    const unit = /** @type {string} */ (sources.get(id));
    return { id, unit, ...unitRoot(unit, id) };
  });
  const previous = new Map();
  const ambiguous = new Set();
  roots.forEach(({ $, root }, i) => {
    const old = $(root).attr("id");
    if (!old) return;
    if (previous.has(old)) ambiguous.add(old);
    else previous.set(old, `slide-${i + 1}`);
  });
  for (const old of ambiguous) previous.delete(old);
  const units = roots.map(({ id, unit, $, root }, i) => {
    const n = i + 1;
    const tag = /** @type {any} */ (root.sourceCodeLocation)?.startTag;
    if (!tag) throw invalid(`${SLIDES_DIR}/${id}.html has a malformed slide start tag`);
    const attrs = tag.attrs ?? {};
    const want = { id: `slide-${n}`, "data-slide-index": String(n), [SLIDE_ID_ATTR]: id };
    const edits = [];
    const tagText = unit.slice(tag.startOffset, tag.endOffset);
    const insertAt = tagText.endsWith("/>") ? tag.endOffset - 2 : tag.endOffset - 1;
    for (const [name, value] of Object.entries(want)) {
      if ($(root).attr(name) === value) continue;
      const text = `${name}="${value}"`;
      if (attrs[name]) edits.push({ start: attrs[name].startOffset, end: attrs[name].endOffset, text });
      else edits.push({ start: insertAt, end: insertAt, text: ` ${text}` });
    }
    const numbered = applyEdits(unit, edits);
    return remapStyles(numbered, `slide-${n}`, previous);
  });
  return { units, renamed: previous };
}

/**
 * The shell with the shared style blocks after the slides remapped to the slides' new numbers,
 * as `deck renumber` remaps a block that names several slides. Nothing else in the shell changes.
 */
function numberShell(shell, renamed) {
  const at = shell.indexOf(SLIDES_MARKER);
  if (at === -1) return shell;
  const tail = shell.slice(at).replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (whole, open, css, close) => {
    if (new Set(css.match(/#slide-[\w-]+/g) ?? []).size < 2) return whole;
    const rewritten = remapCss(css, null, renamed);
    return rewritten === css ? whole : `${open}${rewritten}${close}`;
  });
  return shell.slice(0, at) + tail;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch);
}

function inlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\s][^_]*)_/g, "$1<em>$2</em>");
}

/**
 * Speaker notes Markdown as HTML: paragraphs, `-`/`*` and `1.` lists, bold, italic and code. The
 * text is escaped first, so notes can never inject markup into the deck.
 * @param {string} markdown
 */
export function notesMarkdownToHtml(markdown) {
  const blocks = [];
  /** @type {{ tag: string, items: string[] } | null} */
  let list = null;
  /** @type {string[]} */
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) blocks.push(`<p>${paragraph.map(inlineMarkdown).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list)
      blocks.push(
        `<${list.tag}>${list.items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</${list.tag}>`,
      );
    list = null;
  };
  for (const raw of String(markdown ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (!line) {
      flushParagraph();
      flushList();
    } else if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? "ul" : "ol";
      if (list?.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push((bullet ?? numbered)[1]);
    } else if (list && /^\s{2,}/.test(raw)) {
      list.items[list.items.length - 1] += ` ${line}`;
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return blocks.join("\n");
}

/** A unit with its optional .css before the slide and .notes.md after it. */
function decorateUnit(unit, id, css, notes) {
  if (css === undefined && notes === undefined) return unit;
  const { root } = unitRoot(unit, id);
  const at = /** @type {any} */ (root.sourceCodeLocation);
  const edits = [];
  if (css !== undefined) {
    edits.push({
      start: at.startOffset,
      end: at.startOffset,
      text: `<style data-slide-css="${id}">\n${css.replace(/<\/style/gi, "<\\/style").trim()}\n</style>\n`,
    });
  }
  if (notes !== undefined) {
    edits.push({
      start: at.endOffset,
      end: at.endOffset,
      text: `\n<div class="speaker-notes" data-slide-notes="${id}">\n${notesMarkdownToHtml(notes)}\n</div>`,
    });
  }
  return applyEdits(unit, edits);
}

/**
 * The deck document for a split source. `edit` form is what edit commands operate on (slide units
 * only, numbered); the default `build` form adds each slide's .css and .notes.md.
 * @param {ReturnType<typeof readSplitSource>} source
 * @param {{ form?: "edit" | "build" }} [options]
 */
export function assembleSplitDeck(source, { form = "build" } = {}) {
  const { units: numbered, renamed } = numberUnits(source.order, source.units);
  const units =
    form === "edit"
      ? numbered
      : numbered.map((unit, i) => {
          const id = source.order[i];
          return decorateUnit(unit, id, source.css.get(id), source.notes.get(id));
        });
  return assembleDeck(numberShell(source.shell, renamed), units);
}

/**
 * The deck as it is now: assembled from the slide files for a split deck, else deck.html.
 * @param {string} deckDir
 */
export function readDeckSource(deckDir) {
  if (isSplitDeck(deckDir)) return assembleSplitDeck(readSplitSource(deckDir));
  return readFileSync(path.join(deckDir, DECK_HTML), "utf8");
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

function readBuildRecord(deckDir) {
  try {
    return JSON.parse(readFileSync(path.join(deckDir, SLIDES_DIR, BUILD_RECORD), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Whether deck.html was edited since the last build, which a build would overwrite.
 * @param {string} deckDir
 */
export function deckHtmlEditedSinceBuild(deckDir) {
  const record = readBuildRecord(deckDir);
  const file = path.join(deckDir, DECK_HTML);
  if (!record?.deck_html || !existsSync(file)) return false;
  return sha256(readFileSync(file, "utf8")) !== record.deck_html;
}

/**
 * Write deck.html (and deck.review.html) from the slide files, under the build lock so the last
 * build always reads the latest files. Refuses to overwrite a deck.html someone edited by hand
 * since the last build unless `force`.
 * @param {string} deckDir
 * @param {{ force?: boolean, review?: "always" | "if-present" | "never" }} [options]
 */
export function buildSplitDeck(deckDir, { force = false, review = "if-present" } = {}) {
  const release = acquireLock(deckDir, "build");
  try {
    const source = readSplitSource(deckDir);
    const html = assembleSplitDeck(source);
    const deckPath = path.join(deckDir, DECK_HTML);
    const current = readIfExists(deckPath);
    if (!force && current !== null && current !== html && deckHtmlEditedSinceBuild(deckDir)) {
      throw conflict(`${deckPath} was edited directly since the last build; building would overwrite those edits`, [
        `This deck's source is ${path.join(deckDir, SLIDES_DIR)}/: edit the slide files instead of deck.html`,
        `Run \`${DECK_COMMAND} split ${deckDir}\` to take the deck.html edits into the slide files`,
        `Run \`${DECK_COMMAND} build ${deckDir} --force\` to discard them (a snapshot keeps them)`,
      ]);
    }
    if (current !== html) writeFileAtomic(deckDir, deckPath, html);
    recordBuild(deckDir, html, source.order.length);
    const reviewPath = reviewPathFor(deckPath);
    const writeReview = review === "always" || (review === "if-present" && existsSync(reviewPath));
    if (writeReview) writeFileAtomic(deckDir, reviewPath, buildReviewHtml(html, { deckDir }));
    return {
      deck: deckPath,
      slides: source.order.length,
      review: writeReview ? reviewPath : null,
      html,
      ...(source.orphans.length ? { orphans: source.orphans } : {}),
    };
  } finally {
    release();
  }
}

/** Record deck.html as built from the current slide files (after a split writes both). */
export function recordBuild(deckDir, html, slides) {
  writeFileAtomic(
    deckDir,
    path.join(deckDir, SLIDES_DIR, BUILD_RECORD),
    `${JSON.stringify({ deck_html: sha256(html), slides }, null, 2)}\n`,
  );
}

// ---------------------------------------------------------------------------
// Committing an edit back to the slide files
// ---------------------------------------------------------------------------

/**
 * A unit's form for "did this slide change": positional ids and `#slide-N` scopes are ignored
 * (the build owns them), and so are whitespace and serialisation differences.
 */
function canonicalUnit(unitHtml) {
  const $ = cheerio.load(unitHtml, null, false);
  $.root()
    .children(".slide")
    .each((_, element) => {
      $(element).removeAttr("id");
      $(element).removeAttr("data-slide-index");
    });
  $("style").each((_, element) => {
    const css = $(element).text();
    const scoped = css.replace(/#slide-[\w-]+/g, "#slide-N");
    if (scoped !== css) $(element).text(scoped);
  });
  return normalizeHtml($.html());
}

function canonicalShell(shell) {
  return normalizeHtml(cheerio.load(shell).html());
}

function readOrder(deckDir) {
  const { config } = readDeckConfig(deckDir);
  return Array.isArray(config.slides) ? config.slides.map((entry) => entry.id) : null;
}

/** Rewrite deck.json's slide order, keeping every other field and each slide entry's own fields. */
function writeOrder(deckDir, order) {
  const file = path.join(deckDir, DECK_FILE);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const known = new Map((Array.isArray(raw.slides) ? raw.slides : []).map((entry) => [entry?.id, entry]));
  raw.slides = order.map((id) => ({ ...(known.get(id) ?? {}), id }));
  writeFileAtomic(deckDir, file, `${JSON.stringify(raw, null, 2)}\n`);
}

function copyScopedCss(css, from, to) {
  return css.replace(new RegExp(`(\\[data-slide-id=["']?)${from}(["']?\\])`, "g"), `$1${to}$2`);
}

/** Refuse unless each slide still hashes to the base the agent read it at. */
export function checkBases(deckDir, bases) {
  for (const [id, expected] of bases) {
    const now = readIfExists(slideFileFor(deckDir, id));
    if (now === null || fileHash(now) !== expected) {
      throw conflict(
        `Slide ${id} changed since you read it (base ${expected}, now ${now === null ? "deleted" : fileHash(now)}); nothing was written`,
        [
          `Read ${SLIDES_DIR}/${id}.html again (or \`${DECK_COMMAND} prompt edit\`), redo the edit on what is there now, and apply with the new --base`,
        ],
      );
    }
  }
}

/**
 * Write an edit command's result back to a split deck, touching only the slide files that changed.
 * `base` is what the command read; `html` is the whole deck (edit form) after the command.
 *
 * Under the per-slide locks each changed or removed file must still hold exactly what `base`
 * read, and each `bases` entry (the hash the agent read, `--base`) must still match; otherwise
 * nothing is written and the refusal names the slide. A changed order or shell also takes the
 * deck lock and needs deck.json's order and the shell unchanged since the read; that refusal is
 * retryable, because re-running the command from a fresh read cannot overwrite anyone's slide.
 * @param {string} deckDir
 * @param {ReturnType<typeof readSplitSource>} base
 * @param {string} html
 * @param {{ bases?: Map<string, string>, copies?: Map<string, string> }} [options]
 *   `copies`: new slide id -> the slide it duplicates, whose .css and .notes.md it gets
 */
export function commitSplitDeck(deckDir, base, html, { bases = new Map(), copies = new Map() } = {}) {
  const { shell, units } = cutDeck(html);
  const order = units.map((unit) => unit.id);
  const byId = new Map(units.map((unit) => [unit.id, unit.html]));
  const changed = [];
  const created = [];
  for (const { id, html: unit } of units) {
    const before = base.units.get(id);
    if (before === undefined) created.push(id);
    else if (canonicalUnit(before) !== canonicalUnit(unit)) changed.push(id);
  }
  const removed = base.order.filter((id) => !byId.has(id));
  const orderChanged = order.length !== base.order.length || order.some((id, i) => id !== base.order[i]);
  const shellChanged = canonicalShell(shell) !== canonicalShell(base.shell);
  const result = { written: [...changed], created, removed, order_changed: orderChanged, shell_changed: shellChanged };
  // The agent's base is checked even when nothing would be written: an edit made on a stale read
  // is refused, whatever it happens to produce.
  checkBases(deckDir, bases);
  if (!changed.length && !created.length && !removed.length && !orderChanged && !shellChanged) return result;

  const releases = [];
  try {
    if (orderChanged || shellChanged) releases.push(acquireLock(deckDir, "deck"));
    for (const id of [...new Set([...changed, ...created, ...removed, ...bases.keys()])].sort()) {
      releases.push(acquireLock(deckDir, id));
    }
    checkBases(deckDir, bases);
    for (const id of [...changed, ...removed]) {
      const now = readIfExists(slideFileFor(deckDir, id));
      if (now !== base.units.get(id)) {
        throw conflict(`Slide ${id} changed while this command ran; nothing was written`, [
          "Another agent wrote the same slide; run the command again to apply on top of its change",
        ]);
      }
    }
    for (const id of created) {
      if (existsSync(slideFileFor(deckDir, id))) {
        throw conflict(`${SLIDES_DIR}/${id}.html already exists; nothing was written`, [], { retryable: true });
      }
    }
    if (orderChanged || shellChanged) {
      const nowOrder = readOrder(deckDir) ?? [];
      if (nowOrder.length !== base.order.length || nowOrder.some((id, i) => id !== base.order[i])) {
        throw conflict(
          "The slide order changed while this command ran (another agent added, removed or moved a slide); nothing was written",
          ["Run the command again; name slides by data-slide-id so a shifted number never picks the wrong one"],
          { retryable: true },
        );
      }
      if (shellChanged && readIfExists(path.join(deckDir, SLIDES_DIR, SHELL_FILE)) !== base.shell) {
        throw conflict(`${SLIDES_DIR}/${SHELL_FILE} changed while this command ran; nothing was written`, [], {
          retryable: true,
        });
      }
    }

    for (const id of [...created, ...changed]) writeFileAtomic(deckDir, slideFileFor(deckDir, id), byId.get(id));
    for (const [copy, source] of copies) {
      if (!created.includes(copy)) continue;
      const css = base.css.get(source);
      if (css !== undefined)
        writeFileAtomic(deckDir, slideFileFor(deckDir, copy, ".css"), copyScopedCss(css, source, copy));
      const notes = base.notes.get(source);
      if (notes !== undefined) writeFileAtomic(deckDir, slideFileFor(deckDir, copy, ".notes.md"), notes);
    }
    if (shellChanged) writeFileAtomic(deckDir, path.join(deckDir, SLIDES_DIR, SHELL_FILE), shell);
    if (orderChanged) writeOrder(deckDir, order);
    for (const id of removed) {
      for (const ext of [".html", ".css", ".notes.md"]) rmSync(slideFileFor(deckDir, id, ext), { force: true });
    }
    return result;
  } finally {
    for (const release of releases.reverse()) release();
  }
}

/**
 * Write a split deck from a deck document: the shell, one file per slide and the order in
 * deck.json. Files for slides no longer in the deck are removed. Used by `deck split`; the caller
 * snapshots first.
 * @param {string} deckDir
 * @param {{ shell: string, units: Array<{ id: string, html: string }> }} split
 */
export function writeSplitDeck(deckDir, split) {
  const release = acquireLock(deckDir, "deck");
  try {
    const dir = slidesDirFor(deckDir);
    mkdirSync(dir, { recursive: true });
    const keep = new Set(split.units.map((unit) => unit.id));
    for (const unit of split.units) {
      if (readIfExists(slideFileFor(deckDir, unit.id)) !== unit.html) {
        writeFileAtomic(deckDir, slideFileFor(deckDir, unit.id), unit.html);
      }
    }
    writeFileAtomic(deckDir, path.join(dir, SHELL_FILE), split.shell);
    writeOrder(
      deckDir,
      split.units.map((unit) => unit.id),
    );
    const removed = [];
    for (const name of readdirSync(dir)) {
      const match = /^([0-9a-f]{8})\.(?:html|css|notes\.md)$/.exec(name);
      if (match && !keep.has(match[1])) {
        rmSync(path.join(dir, name), { force: true });
        removed.push(name);
      }
    }
    return { removed };
  } finally {
    release();
  }
}

/**
 * Turn a split deck back into a single deck.html: drop "slides" from deck.json and remove the
 * slides/ folder. The caller builds and snapshots first, so deck.html holds every slide.
 * @param {string} deckDir
 */
export function unsplitDeck(deckDir) {
  const release = acquireLock(deckDir, "deck");
  try {
    const file = path.join(deckDir, DECK_FILE);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    delete raw.slides;
    writeFileAtomic(deckDir, file, `${JSON.stringify(raw, null, 2)}\n`);
    rmSync(slidesDirFor(deckDir), { recursive: true, force: true });
  } finally {
    release();
  }
}

/**
 * Rewrite stale positional ids in the slide files themselves, and the shared style blocks in the
 * shell that name them (`deck renumber` on a split deck, and `deck apply-ops` after it moves
 * slides). Builds number slides on their own, so this only brings the sources up to date.
 * @param {string} deckDir
 */
export function renumberSlideFiles(deckDir) {
  const release = acquireLock(deckDir, "deck");
  try {
    const source = readSplitSource(deckDir);
    const { units: numbered, renamed } = numberUnits(source.order, source.units);
    const shell = numberShell(source.shell, renamed);
    if (shell !== source.shell) writeFileAtomic(deckDir, path.join(deckDir, SLIDES_DIR, SHELL_FILE), shell);
    const rewritten = [];
    source.order.forEach((id, i) => {
      if (numbered[i] === source.units.get(id)) return;
      const releaseSlide = acquireLock(deckDir, id);
      try {
        if (readIfExists(slideFileFor(deckDir, id)) !== source.units.get(id)) {
          throw conflict(`Slide ${id} changed while renumbering; run \`${DECK_COMMAND} renumber\` again`);
        }
        writeFileAtomic(deckDir, slideFileFor(deckDir, id), numbered[i]);
        rewritten.push(id);
      } finally {
        releaseSlide();
      }
    });
    return { slides: source.order.length, files_rewritten: rewritten.length, shell_rewritten: shell !== source.shell };
  } finally {
    release();
  }
}

/**
 * Per-slide file facts for listings and prompt packs: id, number, file, base hash, title.
 * @param {string} deckDir
 */
export function slideFileTable(deckDir) {
  const source = readSplitSource(deckDir);
  return source.order.map((id, i) => {
    const unit = /** @type {string} */ (source.units.get(id));
    const $ = cheerio.load(unit, null, false);
    const title = $(".slide").first().find("h1, h2").first().text().replace(/\s+/g, " ").trim();
    return {
      n: i + 1,
      id,
      file: `${SLIDES_DIR}/${id}.html`,
      base: fileHash(unit),
      bytes: Buffer.byteLength(unit),
      ...(source.css.has(id) ? { css: `${SLIDES_DIR}/${id}.css` } : {}),
      ...(source.notes.has(id) ? { notes: `${SLIDES_DIR}/${id}.notes.md` } : {}),
      title: title || "(untitled)",
    };
  });
}
