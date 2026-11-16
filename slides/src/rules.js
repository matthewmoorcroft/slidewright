// Deck rules in four layers, each overriding the one before it:
//
//   1. app defaults           the generic slide rules in the prompts, and the structural checks
//                             every deck gets (stray markup, titles, pending versions, sections)
//   2. the design pack        the brand: colours and their meanings, type, components, product
//                             names (designs/<pack>/principles.json)
//   3. the author             how this person builds every deck: dashes, title length, footnotes,
//                             budgets, diagram style (<state dir>/preferences.json)
//   4. the deck               this talk's subject, audience and customer: names to keep out of
//                             examples, how promotional it may be (deck.json "rules")
//
// Layers 3 and 4 share one shape:
//
//   { "guidelines": ["…"],            short rules the agent applies by judgment
//     "profile": "workshop",          density budgets for the kind of deck (PROFILES)
//     "titles": { "style": "short", "maxWords": 10 },
//     "checks": { … } }               mechanical checks, in principles.json's checks shape
//
// Guidelines are the main tool: the agent reads them and applies them. A check is for an exact,
// measurable thing (a banned character, an old product name, a budget).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { stateDir } from "../../src/paths.js";
import { APP_NAME, DECK_COMMAND } from "./identity.js";
import {
  DEFAULT_TITLES,
  PRINCIPLES_FILE,
  TITLE_STYLES,
  describeChecks,
  loadPrinciples,
  normalizeChecks,
} from "./principles.js";

export const PREFERENCES_FILE = "preferences.json";
export const RULE_LAYERS = Object.freeze(["author", "deck"]);
// Budgets by the kind of deck. A profile replaces the pack's own budgets; a layer's
// checks.density still overrides any single budget.
export const PROFILES = Object.freeze({
  keynote: Object.freeze({
    wordsPerSlide: 40,
    wordsPerBlock: 25,
    bulletsPerList: 5,
    wordsPerBullet: 12,
    wordsPerCell: 10,
    clausesPerBlock: 2,
    stepsPerSlide: 4,
  }),
  workshop: Object.freeze({
    wordsPerSlide: 150,
    wordsPerBlock: 35,
    bulletsPerList: 6,
    wordsPerBullet: 20,
    wordsPerCell: 20,
    clausesPerBlock: 3,
    stepsPerSlide: 6,
  }),
});
const MAX_GUIDELINE_CHARS = 400;

function invalid(message, file) {
  return new AxiError(`${file}: ${message}`, "VALIDATION_ERROR", [
    `Fix ${path.basename(file)}, or change it with \`${DECK_COMMAND} rules add|remove\``,
  ]);
}

/**
 * Validate one rules layer (the author's preferences or deck.json's "rules").
 * @param {any} raw
 * @param {string} file
 */
export function normalizeRuleLayer(raw, file) {
  if (raw === undefined || raw === null) return emptyLayer();
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("rules must be an object", file);
  const guidelines = raw.guidelines ?? [];
  if (!Array.isArray(guidelines) || !guidelines.every((line) => typeof line === "string" && line.trim())) {
    throw invalid("guidelines must be a list of text", file);
  }
  for (const line of guidelines) {
    if (line.length > MAX_GUIDELINE_CHARS) throw invalid(`a guideline is over ${MAX_GUIDELINE_CHARS} characters`, file);
  }
  if (raw.profile !== undefined && raw.profile !== null && !Object.hasOwn(PROFILES, raw.profile)) {
    throw invalid(`profile must be one of ${Object.keys(PROFILES).join(", ")}`, file);
  }
  const titles = raw.titles ?? {};
  if (typeof titles !== "object" || Array.isArray(titles)) throw invalid("titles must be an object", file);
  if (titles.style !== undefined && !TITLE_STYLES.includes(titles.style)) {
    throw invalid(`titles.style must be one of ${TITLE_STYLES.join(", ")}`, file);
  }
  if (titles.maxWords !== undefined && (!Number.isInteger(titles.maxWords) || titles.maxWords < 1)) {
    throw invalid("titles.maxWords must be a whole number", file);
  }
  return {
    guidelines: guidelines.map((line) => line.trim()),
    profile: raw.profile ?? null,
    titles: {
      ...(titles.style !== undefined ? { style: titles.style } : {}),
      ...(titles.maxWords !== undefined ? { maxWords: titles.maxWords } : {}),
    },
    checks: normalizeChecks(raw.checks ?? {}, file, { partial: true }),
  };
}

function emptyLayer() {
  return { guidelines: [], profile: null, titles: {}, checks: {} };
}

/** Where the author's preferences live: one file for every deck this user builds. */
export function preferencesPath() {
  return path.join(stateDir(), PREFERENCES_FILE);
}

/** The author's preferences layer. A missing file is an empty layer. */
export function readAuthorRules(file = preferencesPath()) {
  if (!existsSync(file)) return { file, exists: false, rules: emptyLayer(), raw: {} };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid(`is not valid JSON (${/** @type {Error} */ (error).message})`, file);
  }
  return { file, exists: true, rules: normalizeRuleLayer(raw, file), raw };
}

const EMPTY_CHECKS = Object.freeze({
  characters: [],
  statusLabels: { allowed: [], disallowed: [] },
  sourceTags: [],
  terms: [],
  density: {},
  emoji: false,
  layout: {},
});

const lower = (value) => value.toLowerCase();
const union = (a, b, key = lower) => {
  const seen = new Set(a.map(key));
  return [...a, ...b.filter((item) => !seen.has(key(item)))];
};
const without = (list, drop) => {
  const gone = new Set(drop.map(lower));
  return list.filter((item) => !gone.has(lower(item)));
};

/**
 * Lay a partial checks object over a full one. Lists add up; an entry for the same character or
 * old term replaces the earlier one; a status label a layer allows comes off the disallowed list
 * and the other way round; budgets, thresholds and the emoji switch are overridden one by one.
 */
export function mergeChecks(base, layer) {
  const out = structuredClone(base);
  if (layer.characters) {
    const byChar = new Map(out.characters.map((entry) => [entry.char, entry]));
    for (const entry of layer.characters) byChar.set(entry.char, entry);
    out.characters = [...byChar.values()];
  }
  if (layer.statusLabels) {
    const { allowed, disallowed } = layer.statusLabels;
    out.statusLabels = {
      allowed: union(without(out.statusLabels.allowed, disallowed), allowed),
      disallowed: union(without(out.statusLabels.disallowed, allowed), disallowed),
    };
  }
  if (layer.sourceTags) out.sourceTags = union(out.sourceTags, layer.sourceTags);
  if (layer.terms) {
    const byTerm = new Map(out.terms.map((entry) => [lower(entry.avoid), entry]));
    for (const entry of layer.terms) byTerm.set(lower(entry.avoid), entry);
    out.terms = [...byTerm.values()];
  }
  if (layer.density) out.density = { ...out.density, ...layer.density };
  if (layer.emoji !== undefined) out.emoji = layer.emoji;
  if (layer.layout) out.layout = { ...out.layout, ...layer.layout };
  return out;
}

/**
 * Every layer that applies to a deck, merged. `design` is resolveDeckDesign() output.
 * @param {any} design
 * @param {{ author?: ReturnType<typeof readAuthorRules> }} [options]  tests pass the author layer
 */
export function resolveRules(design, { author = readAuthorRules() } = {}) {
  const principles = loadPrinciples(design.pack);
  const deckFile = path.join(design.dir, "deck.json");
  const deck = normalizeRuleLayer(design.config.rules, deckFile);
  const profile = deck.profile ?? author.rules.profile ?? null;
  // Each layer applies its profile, then its own checks, in layer order: a deck's profile replaces
  // budgets the author set, and the deck's own budgets override its profile.
  /** @type {any} */
  let checks = structuredClone(principles?.checks ?? EMPTY_CHECKS);
  for (const layer of [author.rules, deck]) {
    if (layer.profile) checks.density = { ...PROFILES[layer.profile] };
    checks = mergeChecks(checks, layer.checks);
  }
  const titles = { ...DEFAULT_TITLES, ...author.rules.titles, ...deck.titles };
  return {
    principles,
    profile,
    titles,
    checks,
    guidelines: { author: author.rules.guidelines, deck: deck.guidelines },
    layers: [
      { layer: APP_NAME, source: "built-in slide rules and structural checks" },
      {
        layer: "pack",
        source: principles ? path.join(design.pack.dir, PRINCIPLES_FILE) : `${design.pack.name} (no principles.json)`,
      },
      { layer: "author", source: author.file, exists: author.exists },
      { layer: "deck", source: `${deckFile} "rules"`, exists: design.config.rules !== undefined },
    ],
  };
}

function titleRule(titles) {
  return titles.style === "claim"
    ? "Titles state the slide's one claim as a full sentence, on one line, in sentence case with no closing full stop."
    : `Titles name the slide's topic or capability in at most ${titles.maxWords} words, on one line, in sentence case with no closing full stop; the point the slide makes goes in the lead line under the title.`;
}

/**
 * The title rule in words, for the generic slide rules.
 * @param {{ style?: string, maxWords?: number }} [titles]
 */
export function describeTitles(titles = DEFAULT_TITLES) {
  return titleRule({ ...DEFAULT_TITLES, ...titles });
}

/**
 * The merged rules as a prompt block: which layers apply, the profile and title style, each
 * layer's guidelines, and the mechanical checks after merging.
 * @param {ReturnType<typeof resolveRules>} rules
 */
export function renderRulesPrompt(rules) {
  const lines = [
    "RULE LAYERS (a later layer wins over an earlier one, and over the numbers in the pack's prose):",
    ...rules.layers.map(
      (layer, i) => `${i + 1}. ${layer.layer}: ${layer.source}${layer.exists === false ? " (none yet)" : ""}`,
    ),
    "",
    rules.profile
      ? `PROFILE: ${rules.profile} (its density budgets replace the pack's).`
      : "PROFILE: none set; the pack's density budgets apply.",
    `TITLES: ${titleRule(rules.titles)}`,
  ];
  if (rules.guidelines.author.length) {
    lines.push(
      "",
      "THE AUTHOR'S GUIDELINES (for every deck they build):",
      ...rules.guidelines.author.map((line) => `- ${line}`),
    );
  }
  if (rules.guidelines.deck.length) {
    lines.push("", "THIS DECK'S GUIDELINES:", ...rules.guidelines.deck.map((line) => `- ${line}`));
  }
  const checks = describeChecks(rules.checks);
  if (checks.length) {
    lines.push(
      "",
      `CHECKED MECHANICALLY after merging the layers (\`${DECK_COMMAND} lint <deck>\`):`,
      ...checks.map((line) => `- ${line}`),
    );
  }
  return lines.join("\n");
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

/**
 * Change one layer's raw rules object in place. `edit` receives a mutable copy of the layer and
 * returns what changed, for the report; the result is validated before it is written.
 * @param {{ raw: any, file: string, write: (rules: any) => void }} target
 * @param {(rules: any) => string[]} edit
 */
export function editRules(target, edit) {
  const rules = structuredClone(target.raw ?? {});
  const changed = edit(rules);
  prune(rules);
  normalizeRuleLayer(rules, target.file);
  if (changed.length) target.write(rules);
  return { rules, changed };
}

/** Drop empty lists and objects a removal left behind, so the file only says what is set. */
function prune(value) {
  for (const [key, child] of Object.entries(value)) {
    if (child && typeof child === "object") {
      if (!Array.isArray(child)) prune(child);
      if (Object.keys(child).length === 0) delete value[key];
    }
  }
}

/** The author layer as an edit target. */
export function authorTarget(file = preferencesPath()) {
  const { raw } = readAuthorRules(file);
  return { raw, file, write: (rules) => writeJson(file, rules) };
}
