// Bound values: numbers a deck shows that come from somewhere else (a cost model, a test run, a
// script's output) and must stay in step with it. deck.json names a JSON file of values:
//
//   "values": "materials/values.json"      { "cost": { "month": "USD 1,250" }, "events": 1200000 }
//
// and a slide binds one with an element whose only content is its text:
//
//   <span data-value="cost.month">USD 1,250</span>
//
// The deck keeps the text, so it renders, exports and presents with no lookup and stays a plain
// tellr deck. `deck values refresh` rewrites each bound element whose text no longer matches its
// value, touching only those bytes, and `deck lint` reports a key the file does not have (an
// error) and a value the slide shows out of date (a warning).
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { readDeckConfig } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";

export const VALUE_ATTR = "data-value";
const KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

export function invalid(message, suggestions = []) {
  return new AxiError(message, "VALIDATION_ERROR", suggestions);
}

/** A value as a slide shows it: a string as written, a number in its plain form. */
function displayText(value) {
  return typeof value === "number" ? String(value) : value;
}

/** Flatten a values object to dotted keys; only strings and finite numbers are values. */
function flattenValues(raw, file) {
  const out = new Map();
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (!KEY_RE.test(name)) throw invalid(`${file}: "${name}" is not a value key (letters, digits, - and _, dotted)`);
      if (value && typeof value === "object" && !Array.isArray(value)) walk(value, name);
      else if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        out.set(name, displayText(value));
      } else throw invalid(`${file}: ${name} must be text, a number or an object of values`);
    }
  };
  walk(raw, "");
  return out;
}

/**
 * The deck's bound values: the file deck.json names and its values by dotted key. `file` is null
 * when deck.json names none.
 * @param {string} deckDir
 * @returns {{ file: string | null, values: Map<string, string> }}
 */
export function readDeckValues(deckDir) {
  const { config, file: deckFile } = readDeckConfig(deckDir);
  if (config.values === undefined || config.values === null) return { file: null, values: new Map() };
  if (typeof config.values !== "string" || !config.values.trim()) {
    throw invalid(`${deckFile}: values must name a JSON file, relative to the deck folder`);
  }
  // The values reach the agent's prompts, so the file must be the deck's own: a relative path
  // that stays in the folder, and whose real path (after any symlink) is in the folder too.
  const rel = config.values.trim();
  const outside = () =>
    invalid(`${deckFile}: values must name a file inside the deck folder, not ${rel}`, [
      `Copy the values file into the deck (materials/values.json) and point "values" at it`,
    ]);
  const lexical = path.resolve(deckDir, rel);
  const inside = (root, target) => target.startsWith(`${root}${path.sep}`);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || !inside(path.resolve(deckDir), lexical)) {
    throw outside();
  }
  if (!existsSync(lexical)) {
    throw invalid(`${lexical}, the values file deck.json names, does not exist`, [
      `Write it as a JSON object of values, or change "values" in ${deckFile}`,
    ]);
  }
  const file = realpathSync(lexical);
  if (!inside(realpathSync(deckDir), file) || !statSync(file).isFile()) throw outside();
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`${file} must be a JSON object of values`);
  return { file, values: flattenValues(raw, file) };
}

/** Text as `refresh` writes it and the lint reads it: whitespace collapsed. */
export function shownText(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

/**
 * Every bound element in the deck's top-level slides: its key, the text it shows, its slide
 * number and id, and whether it holds markup (a bound element holds text only).
 * @param {string} html
 */
export function boundValues(html) {
  const $ = cheerio.load(html);
  const slides = $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0);
  const out = [];
  slides.forEach((slide, i) => {
    $(slide)
      .find(`[${VALUE_ATTR}]`)
      .each((_, element) => {
        out.push({
          key: String($(element).attr(VALUE_ATTR) ?? "").trim(),
          text: shownText($(element).text()),
          markup: $(element).children().length > 0,
          slide: i + 1,
          slide_id: $(slide).attr("data-slide-id") || null,
        });
      });
  });
  return out;
}

/**
 * The lint findings for bound values: a key the values file lacks, a bound element with markup
 * in it, and no values file at all are errors; a value shown out of date is a warning.
 * @param {string} html
 * @param {{ file: string | null, values: Map<string, string> } | { error: string }} source
 */
export function valueFindings(html, source) {
  const bound = boundValues(html);
  if (bound.length === 0) return [];
  const finding = (entry, severity, message) => ({
    slide: entry.slide,
    slide_id: entry.slide_id,
    check: "value",
    severity,
    message,
    excerpt: entry.text,
  });
  if ("error" in source) return [finding(bound[0], "error", `the deck's values could not be read: ${source.error}`)];
  if (!source.file) {
    return [
      finding(bound[0], "error", `slides bind ${bound.length} value(s) but deck.json names no values file ("values")`),
    ];
  }
  const out = [];
  for (const entry of bound) {
    if (!source.values.has(entry.key)) {
      out.push(finding(entry, "error", `data-value="${entry.key}" names no value in ${path.basename(source.file)}`));
    } else if (entry.markup) {
      out.push(
        finding(entry, "error", `the element bound to ${entry.key} holds markup; bind a span inside it instead`),
      );
    } else if (entry.text !== shownText(source.values.get(entry.key))) {
      out.push(
        finding(
          entry,
          "warning",
          `"${entry.text}" is out of date for ${entry.key} (now "${source.values.get(entry.key)}"); run \`${DECK_COMMAND} values refresh\``,
        ),
      );
    }
  }
  return out;
}

// `deck values` and `deck values refresh` are in values-commands.js, so the lint and the prompts
// that read values here never load the snapshot and slide-file modules.
