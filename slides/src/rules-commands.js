// `deck rules` and `deck structure`: read and change the author's and the deck's rules layers, and
// the deck's section structure. Agents use these instead of editing deck.json by hand.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { parseArgs } from "./args.js";
import { DECK_FILE, deckDirFor, resolveDeckDesign } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { describeChecks } from "./principles.js";
import { PROFILES, authorTarget, editRules, readAuthorRules, resolveRules } from "./rules.js";
import { normalizeStructure, placeSlides } from "./sections.js";
import { acquireLock, readDeckSource, writeFileAtomic } from "./slide-files.js";
import { SLIDE_ID_ATTR } from "./slide-ids.js";

const RULE_VALUES = [
  "guideline",
  "avoid",
  "use",
  "char",
  "name",
  "fix",
  "allow-label",
  "disallow-label",
  "profile",
  "titles",
  "max-words",
];

function usage() {
  return new AxiError("rules add|remove needs --author or --deck, and something to change", "VALIDATION_ERROR", [
    `Run \`${DECK_COMMAND} rules add [<deck>] --author|--deck --guideline "…"\``,
    `Run \`${DECK_COMMAND} --help\` for the other rule flags`,
  ]);
}

/** Read deck.json raw (every field kept), change it under the deck lock, and write it back. */
export function editDeckJson(deckDir, change) {
  const file = path.join(deckDir, DECK_FILE);
  const release = acquireLock(deckDir, "deck");
  try {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const result = change(raw);
    if (result.write) writeFileAtomic(deckDir, file, `${JSON.stringify(raw, null, 2)}\n`);
    return result;
  } finally {
    release();
  }
}

/** Apply the add or remove flags to a raw layer; returns what changed, in words. */
function applyRuleFlags(rules, action, flags) {
  const changed = [];
  const list = (key) => (rules[key] ??= []);
  const checks = () => (rules.checks ??= {});
  if (flags.guideline !== undefined) {
    const line = flags.guideline.trim();
    const guidelines = list("guidelines");
    const at = guidelines.indexOf(line);
    if (action === "add" && at === -1) {
      guidelines.push(line);
      changed.push(`guideline added: ${line}`);
    } else if (action === "remove" && at !== -1) {
      guidelines.splice(at, 1);
      changed.push(`guideline removed: ${line}`);
    }
  }
  if (flags.avoid !== undefined) {
    const terms = (checks().terms ??= []);
    const at = terms.findIndex((entry) => entry.avoid.toLowerCase() === flags.avoid.toLowerCase());
    if (action === "add") {
      if (!flags.use) throw new AxiError("--avoid needs --use with the word to say instead", "VALIDATION_ERROR");
      if (at === -1) terms.push({ avoid: flags.avoid, use: flags.use });
      else terms[at] = { avoid: flags.avoid, use: flags.use };
      changed.push(`say "${flags.use}", not "${flags.avoid}"`);
    } else if (at !== -1) {
      terms.splice(at, 1);
      changed.push(`term removed: ${flags.avoid}`);
    }
  }
  if (flags.char !== undefined) {
    const characters = (checks().characters ??= []);
    const at = characters.findIndex((entry) => entry.char === flags.char);
    if (action === "add") {
      const entry = {
        char: flags.char,
        name: flags.name ?? `"${flags.char}"`,
        ...(flags.fix ? { fix: flags.fix } : {}),
      };
      if (at === -1) characters.push(entry);
      else characters[at] = entry;
      changed.push(`no ${entry.name} in slide text`);
    } else if (at !== -1) {
      characters.splice(at, 1);
      changed.push(`character check removed: ${flags.char}`);
    }
  }
  for (const [flag, key] of [
    ["allow-label", "allowed"],
    ["disallow-label", "disallowed"],
  ]) {
    if (flags[flag] === undefined) continue;
    const status = (checks().statusLabels ??= { allowed: [], disallowed: [] });
    status.allowed ??= [];
    status.disallowed ??= [];
    const labels = status[key];
    const at = labels.indexOf(flags[flag]);
    if (action === "add") {
      // A label is either allowed or disallowed in one layer, never both.
      const opposite = key === "allowed" ? "disallowed" : "allowed";
      const wanted = flags[flag].toLowerCase();
      status[opposite] = status[opposite].filter((label) => label.toLowerCase() !== wanted);
      if (at === -1) labels.push(flags[flag]);
      changed.push(`status label ${key}: ${flags[flag]}`);
    } else if (action === "remove" && at !== -1) {
      labels.splice(at, 1);
      changed.push(`status label no longer ${key}: ${flags[flag]}`);
    }
  }
  if (flags.profile !== undefined) {
    if (action === "add") {
      if (!Object.hasOwn(PROFILES, flags.profile)) {
        throw new AxiError(`--profile must be one of ${Object.keys(PROFILES).join(", ")}`, "VALIDATION_ERROR");
      }
      rules.profile = flags.profile;
      changed.push(`profile: ${flags.profile}`);
    } else if (rules.profile !== undefined) {
      delete rules.profile;
      changed.push("profile removed");
    }
  }
  if (flags.titles !== undefined || flags["max-words"] !== undefined) {
    const titles = (rules.titles ??= {});
    if (action === "add") {
      if (flags.titles !== undefined) titles.style = flags.titles;
      if (flags["max-words"] !== undefined) titles.maxWords = Number(flags["max-words"]);
      changed.push(`titles: ${JSON.stringify(titles)}`);
    } else {
      delete rules.titles;
      changed.push("title settings removed");
    }
  }
  return changed;
}

/**
 * `deck rules [<deck>]`: the layers that apply and what they add up to.
 * `deck rules add|remove [<deck>] --author|--deck …`: change one layer.
 * @param {string[]} args
 */
export function runRules(args) {
  const action = ["add", "remove"].includes(args[0]) ? args[0] : "show";
  const { positional, flags, switches } = parseArgs(action === "show" ? args : args.slice(1), {
    values: RULE_VALUES,
    booleans: ["author", "deck"],
  });
  if (action === "show") {
    if (switches.author && !positional[0]) {
      const author = readAuthorRules();
      return { layer: "author", file: author.file, exists: author.exists, rules: author.raw };
    }
    const design = resolveDeckDesign(deckDirFor(positional[0]));
    const rules = resolveRules(design);
    return {
      deck: design.dir,
      layers: rules.layers,
      profile: rules.profile ?? "none",
      titles: rules.titles,
      guidelines: rules.guidelines,
      checks: describeChecks(rules.checks),
      ...(Object.keys(rules.checks.layout).length ? { layout: rules.checks.layout } : {}),
      help: [
        `Add a rule for every deck: \`${DECK_COMMAND} rules add --author --guideline "…"\``,
        `Add a rule for this deck: \`${DECK_COMMAND} rules add ${design.dir} --deck --guideline "…"\``,
      ],
    };
  }
  if (Boolean(switches.author) === Boolean(switches.deck)) throw usage();
  if (!RULE_VALUES.some((key) => flags[key] !== undefined)) throw usage();
  if (switches.author) {
    const target = authorTarget();
    const { changed } = editRules(target, (rules) => applyRuleFlags(rules, action, flags));
    return { layer: "author", file: target.file, changed: changed.length ? changed : ["nothing changed"] };
  }
  const deckDir = deckDirFor(positional[0]);
  const file = path.join(deckDir, DECK_FILE);
  // The whole read-change-write runs under the deck lock, so a concurrent edit is never lost.
  const { changed } = editDeckJson(deckDir, (current) => {
    const target = { raw: current.rules ?? {}, file, write: (rules) => (current.rules = rules) };
    const result = editRules(target, (rules) => applyRuleFlags(rules, action, flags));
    return { write: result.changed.length > 0, changed: result.changed };
  });
  return { layer: "deck", file, changed: changed.length ? changed : ["nothing changed"] };
}

function slideIds(deckDir) {
  const $ = cheerio.load(readDeckSource(deckDir));
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element) => String($(element).attr(SLIDE_ID_ATTR) ?? ""));
}

/**
 * `deck structure <deck>`: the deck's sections and subsections, slide by slide.
 * `deck structure <deck> --from <file|->`: record a new structure (the "structure" object).
 * @param {string[]} args
 * @param {{ stdin?: () => string }} [options]
 * @returns {Record<string, any>}
 */
export function runStructure(args, { stdin = () => readFileSync(0, "utf8") } = {}) {
  const { positional, flags } = parseArgs(args, { values: ["from"] });
  const deckDir = deckDirFor(positional[0]);
  const file = path.join(deckDir, DECK_FILE);
  const ids = slideIds(deckDir);
  if (flags.from !== undefined) {
    const text = flags.from === "-" ? stdin() : readFileSync(path.resolve(flags.from), "utf8");
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new AxiError(`--from is not valid JSON (${/** @type {Error} */ (error).message})`, "VALIDATION_ERROR");
    }
    const structure = normalizeStructure(raw?.structure ?? raw, file);
    editDeckJson(deckDir, (current) => {
      current.structure = structure;
      return { write: true };
    });
    const placed = placeSlides(structure, ids);
    return {
      deck: deckDir,
      written: file,
      outline: placed.outline,
      ...(placed.problems.length ? { problems: placed.problems } : {}),
    };
  }
  const structure = resolveDeckDesign(deckDir).config.structure ?? null;
  if (!structure) {
    return {
      deck: deckDir,
      structure: "none",
      help: [
        `Record the sections with \`${DECK_COMMAND} structure ${deckDir} --from <file>\`: { "sections": [{ "title": "…", "start": "<slide id>", "subsections": [{ "title": "…", "start": "<slide id>" }] }], "agenda": "sections", "dividers": true }`,
      ],
    };
  }
  const placed = placeSlides(structure, ids);
  return {
    deck: deckDir,
    agenda: structure.agenda,
    dividers: structure.dividers,
    outline: placed.outline,
    ...(placed.problems.length ? { problems: placed.problems } : {}),
  };
}
