// `deck import-tellr <export.html|folder> <new-deck>`: a tellr HTML export becomes a new
// slidewright deck with one file per slide.
//
// A tellr export is a stacked deck: the design system's CSS in <head>, then one 1280x720
// `<div class="slide">` per slide in <body>, with speaker notes either as a `.speaker-notes`
// element in the slide or in tellr's notes array, `<script id="speaker-notes"
// type="application/json">["notes for slide 1", …]</script>`. The import keeps the slides' bytes as
// they are (so data-src and every other attribute survive), moves the notes array into each slide
// as a `.speaker-notes` element (the form tellr's own HTML export uses), picks the design pack whose colours and fonts the export uses, and copies
// any local files the export references. It only ever creates a new deck folder, so there is
// nothing to snapshot.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { parseArgs } from "./args.js";
import { DECK_FILE, DECK_HTML, writeDeckGitignore } from "./deck-config.js";
import { defaultPackName, listAllPacks, packTokens, readPackCss, resolveTokenValue } from "./design-packs.js";
import { DECK_COMMAND } from "./identity.js";
import { buildSplitDeck, recordBuild, splitDeckHtml, writeSplitDeck } from "./slide-files.js";

const USAGE = [`Run \`${DECK_COMMAND} import-tellr <export.html|folder> <new-deck-folder>\``];
const NOTES_SCRIPT = 'script#speaker-notes[type="application/json"]';
// A pack is picked only on real evidence: its fonts and a few of its brand colours, not one shared
// shade of grey.
const MIN_COLOUR_MATCHES = 3;

/**
 * The HTML file of a tellr export: the file itself, or in a folder its index.html, deck.html or
 * only .html file.
 * @param {string} input
 */
export function findTellrExport(input) {
  const resolved = path.resolve(input);
  if (!existsSync(resolved)) throw new AxiError(`Nothing at ${resolved}`, "NOT_FOUND", USAGE);
  if (statSync(resolved).isFile()) {
    if (!/\.html?$/i.test(resolved)) throw new AxiError(`${resolved} is not an HTML file`, "VALIDATION_ERROR", USAGE);
    return resolved;
  }
  const html = readdirSync(resolved).filter(
    (name) => /\.html?$/i.test(name) && !/\.(review|present)\.html$/i.test(name),
  );
  const named = ["index.html", DECK_HTML].find((name) => html.includes(name));
  if (named) return path.join(resolved, named);
  if (html.length === 1) return path.join(resolved, html[0]);
  throw new AxiError(
    html.length ? `${resolved} holds ${html.length} HTML files; name the export` : `No HTML file in ${resolved}`,
    "VALIDATION_ERROR",
    USAGE,
  );
}

function topLevelSlides($) {
  return $(".slide")
    .toArray()
    .filter((el) => $(el).parents(".slide").length === 0);
}

/**
 * tellr's notes array, one string per slide, or null when the export has none.
 * @param {cheerio.CheerioAPI} $
 */
export function readNotesArray($) {
  const script = $(NOTES_SCRIPT).first();
  if (!script.length) return null;
  try {
    const value = JSON.parse(script.text());
    return Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? entry : "")) : null;
  } catch {
    return null;
  }
}

function hex(value) {
  const match = /#([0-9a-f]{3}|[0-9a-f]{6})\b/i.exec(String(value));
  if (!match) return null;
  const digits = match[1].length === 3 ? [...match[1]].map((ch) => ch + ch).join("") : match[1];
  return `#${digits.toLowerCase()}`;
}

/** Font families named in CSS, lowercased: `font-family` values, `@font-face` names and font tokens. */
function fontFamilies(css) {
  const out = new Set();
  for (const match of css.matchAll(/(?:font-family|--[\w-]*font[\w-]*)\s*:\s*([^;}]+)/gi)) {
    for (const name of match[1].split(",")) {
      const clean = name.replace(/["']/g, "").trim().toLowerCase();
      if (clean && !/^(?:var\(|inherit|initial|sans-serif|serif|monospace|system-ui|-apple-system|ui-)/.test(clean))
        out.add(clean);
    }
  }
  return out;
}

/**
 * The installed pack whose design an export uses: its fonts, and at least three of its brand
 * colours (by value), in the export's CSS. Null when none matches.
 * @param {string} css every stylesheet of the export, joined
 * @param {Array<any>} packs from `listAllPacks`
 */
export function matchPack(css, packs) {
  const colours = new Set([...css.matchAll(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi)].map((match) => hex(match[0])));
  const fonts = fontFamilies(css);
  let best = null;
  for (const pack of packs) {
    let tokens;
    let packCss;
    try {
      tokens = packTokens(pack);
      packCss = readPackCss(pack)
        .map((source) => source.css)
        .join("\n");
    } catch {
      continue;
    }
    const packColours = new Set();
    for (const value of tokens.values()) {
      const colour = hex(resolveTokenValue(value, tokens));
      // Pure black, white and greys say nothing about a brand.
      if (colour && !/^#(?:([0-9a-f]{2})\1\1)$/.test(colour)) packColours.add(colour);
    }
    const colourHits = [...packColours].filter((colour) => colours.has(colour));
    const fontHits = [...fontFamilies(packCss)].filter((font) => fonts.has(font));
    if (colourHits.length < MIN_COLOUR_MATCHES || fontHits.length === 0) continue;
    const score = colourHits.length + 3 * fontHits.length;
    if (!best || score > best.score)
      best = { pack: pack.name, title: pack.title, score, colours: colourHits, fonts: fontHits };
  }
  return best;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch);
}

/**
 * Move tellr's notes array into the slides, by byte offsets so every other byte stays as it was:
 * the array script is removed, and each slide without notes of its own gets its entry as a
 * `.speaker-notes` element just before its closing tag. Returns the document and how many slides
 * got notes.
 * @param {string} html
 * @param {string[]} notes
 */
export function moveNotesIntoSlides(html, notes) {
  const $ = cheerio.load(html, { sourceCodeLocationInfo: true });
  /** @type {Array<{ at: number, end: number, text: string }>} */
  const edits = [];
  topLevelSlides($).forEach((el, i) => {
    const text = String(notes[i] ?? "").trim();
    const at = /** @type {any} */ (el).sourceCodeLocation?.endTag?.startOffset;
    if (!text || at === undefined) return;
    if ($(el).find(".speaker-notes").length || $(el).next().is(".speaker-notes")) return;
    const body = text
      .split(/\n{2,}/)
      .map((paragraph) => escapeHtml(paragraph.trim()).replace(/\n/g, "<br>"))
      .join("<br><br>");
    edits.push({ at, end: at, text: `<div class="speaker-notes">${body}</div>` });
  });
  const script = /** @type {any} */ ($(NOTES_SCRIPT).get(0))?.sourceCodeLocation;
  if (script) {
    let end = script.endOffset;
    while (end < html.length && (html[end] === " " || html[end] === "\t")) end++;
    if (html[end] === "\r") end++;
    if (html[end] === "\n") end++;
    edits.push({ at: script.startOffset, end, text: "" });
  }
  let out = html;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.end);
  return { html: out, added: edits.filter((edit) => edit.text).length };
}

/** Relative file references in the document: src, href, poster, srcset and CSS url(). */
function localReferences(html) {
  const $ = cheerio.load(html);
  const refs = new Set();
  const add = (value) => {
    const ref = String(value || "")
      .trim()
      .split(/[?#]/)[0];
    if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(ref)) return;
    try {
      refs.add(decodeURIComponent(ref));
    } catch {
      refs.add(ref);
    }
  };
  $("[src], [href], [poster], [data-src]").each((_, el) => {
    for (const attr of ["src", "href", "poster", "data-src"]) add($(el).attr(attr));
  });
  $("[srcset]").each((_, el) => {
    for (const part of String($(el).attr("srcset")).split(",")) add(part.trim().split(/\s+/)[0]);
  });
  const css = [
    ...$("style")
      .toArray()
      .map((el) => $(el).text()),
    ...$("[style]")
      .toArray()
      .map((el) => $(el).attr("style")),
  ];
  for (const text of css) for (const match of String(text).matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) add(match[2]);
  return [...refs];
}

/** Copy each reference that is a file inside `fromDir` (after realpath) to the same place in `toDir`. */
function copyReferences(refs, fromDir, toDir) {
  const root = realpathSync(fromDir);
  const copied = [];
  const missing = [];
  for (const ref of refs) {
    let source;
    try {
      source = realpathSync(path.resolve(root, ref));
    } catch {
      missing.push(ref);
      continue;
    }
    if (!source.startsWith(`${root}${path.sep}`) || !statSync(source).isFile()) {
      missing.push(ref);
      continue;
    }
    const rel = path.relative(root, source);
    const target = path.join(toDir, rel);
    if ([DECK_HTML, DECK_FILE].includes(rel)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
    copied.push(rel.split(path.sep).join("/"));
  }
  return { copied, missing };
}

/**
 * Import a tellr export as a new deck folder.
 * @param {string} input an export .html file or a folder holding one
 * @param {string} target the new deck folder; it must not hold a deck yet
 * @param {{ env?: NodeJS.ProcessEnv, now?: () => Date }} [options]
 */
export function importTellr(input, target, { env = process.env, now = () => new Date() } = {}) {
  const file = findTellrExport(input);
  const out = path.resolve(target);
  if (existsSync(path.join(out, DECK_HTML)) || existsSync(path.join(out, DECK_FILE))) {
    throw new AxiError(`${out} already has a deck`, "VALIDATION_ERROR", [
      "Pick a new folder; import-tellr only ever creates a deck, so it never needs a snapshot",
    ]);
  }
  const original = readFileSync(file, "utf8");
  const $ = cheerio.load(original);
  const slides = topLevelSlides($);
  if (slides.length === 0) {
    throw new AxiError(
      `${file} has no <div class="slide"> frames; it is not a tellr export`,
      "VALIDATION_ERROR",
      USAGE,
    );
  }
  const notesArray = readNotesArray($);
  const title = $("title").first().text().replace(/\s+/g, " ").trim() || path.basename(file).replace(/\.html?$/i, "");
  const css = $("style")
    .toArray()
    .map((el) => $(el).text())
    .join("\n");
  const match = matchPack(css, listAllPacks(env));
  const dataSrc = $("[data-src]").length;

  const moved = notesArray ? moveNotesIntoSlides(original, notesArray) : { html: original, added: 0 };
  const { html } = moved;
  const split = splitDeckHtml(html);

  mkdirSync(out, { recursive: true });
  const assets = copyReferences(localReferences(html), path.dirname(file), out);
  const config = {
    title,
    design: { pack: match?.pack ?? defaultPackName() },
    materials: [],
    imported_from: { tool: "tellr", file, at: now().toISOString() },
  };
  writeFileSync(path.join(out, DECK_FILE), `${JSON.stringify(config, null, 2)}\n`);
  writeDeckGitignore(out);
  writeSplitDeck(out, split);
  const notesFromArray = moved.added;
  writeFileSync(path.join(out, DECK_HTML), split.html);
  recordBuild(out, split.html, split.units.length);
  const built = buildSplitDeck(out, { review: "never" });
  const inSlideNotes = slides.filter(
    (el) => $(el).find(".speaker-notes").length || $(el).next().is(".speaker-notes"),
  ).length;

  return {
    deck: out,
    deck_html: path.join(out, DECK_HTML),
    from: file,
    title,
    slides: split.units.length,
    speaker_notes: inSlideNotes + notesFromArray,
    ...(notesFromArray ? { notes_from_tellr_array: notesFromArray } : {}),
    ...(dataSrc ? { data_src_kept: dataSrc } : {}),
    design: match
      ? {
          pack: match.pack,
          matched_on: `fonts ${match.fonts.join(", ")}; ${match.colours.length} of its colours (${match.colours.slice(0, 4).join(", ")}…)`,
        }
      : { pack: defaultPackName(), matched_on: "no installed pack uses this export's fonts and colours" },
    ...(assets.copied.length ? { files_copied: assets.copied.length } : {}),
    ...(assets.missing.length ? { missing_files: assets.missing } : {}),
    built: built.html === split.html ? "exact" : "rebuilt",
    next: [
      `Review it with \`${DECK_COMMAND} review ${target}\`, or open it from the library`,
      "The slides keep the export's own styles; the design pack drives the prompts, templates and lint",
    ],
  };
}

/** `deck import-tellr <export.html|folder> <new-deck>`. */
export function runImportTellr(args) {
  const { positional } = parseArgs(args);
  if (positional.length !== 2)
    throw new AxiError("import-tellr takes an export and a new deck folder", "VALIDATION_ERROR", USAGE);
  return importTellr(positional[0], positional[1]);
}
