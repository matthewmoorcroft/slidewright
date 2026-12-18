// Per-deck configuration. A deck folder holds its source and its settings together:
//
//   <deck>/deck.json    title, design { pack, theme, tokens }, materials[], rules (this deck's
//                       layer of the deck rules, rules.js), structure (sections and subsections,
//                       sections.js), motion (how the deck presents its steps, motion.js), and
//                       slides[] (the order) once the deck is split into one file per slide
//   <deck>/references.json   where each slide's claims come from (references.js)
//   <deck>/deck.html    the stacked slides (the source of truth, or the build output of a split
//                       deck's slides/ folder; slide-files.js)
//   <deck>/theme/       generated from the design pack; never edited by hand
//   <deck>/materials/   linked inputs (optional; any relative path works)
//   <deck>/.rounds/     review rounds captured by `deck poll` (append-only)
//   <deck>/snapshots/   append-only snapshots and their index (docs/versioning.md, snapshots.js)
//
// Nothing outside the deck folder is needed to render the deck, so the folder can be copied or
// snapshotted as one unit.
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { findTheme, packThemes, packTokens, readPackCss, resolvePack } from "./design-packs.js";
import { APP_NAME, DECK_COMMAND } from "./identity.js";
import { MOTION_CSS, normalizeMotion } from "./motion.js";
import { normalizeRuleLayer } from "./rules.js";
import { normalizeStructure } from "./sections.js";

export const DECK_FILE = "deck.json";
export const DECK_HTML = "deck.html";
export const THEME_DIR = "theme";
export const SNAPSHOTS_DIR = "snapshots";
export const ROUNDS_DIR = ".rounds";
// `deck export` writes here by default; exports are rebuilt from the deck, so snapshots skip them.
export const EXPORTS_DIR = "exports";
export const THEME_CSS = "theme.css";
export const THEME_RECORD = "theme.json";
export const MATERIAL_KINDS = Object.freeze(["doc", "image", "deck", "data", "link"]);
export const GITIGNORE_FILE = ".gitignore";
// What a new deck folder keeps out of git: its history, review rounds, edit locks, builds and
// exports stay on this computer, so a deck in a repository commits only its source (deck.json,
// deck.html or slides/, theme/, materials/, references.json). Written once, when the deck is made.
const DECK_GITIGNORE = `# Written by ${APP_NAME} when it made this deck. History, review rounds, locks, builds and
# exports stay on this computer; delete a line to commit that too.
${SNAPSHOTS_DIR}/
${ROUNDS_DIR}/
.locks/
deck.review.html
deck.present.html
${EXPORTS_DIR}/
`;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif"]);
const DECK_EXTENSIONS = new Set([".pptx", ".ppt", ".key", ".odp"]);
const DATA_EXTENSIONS = new Set([".csv", ".tsv", ".json", ".parquet", ".xlsx", ".sql"]);
// A token value lands inside a generated stylesheet, so it may not close the declaration, the
// rule, or the document around it.
const UNSAFE_TOKEN_VALUE = /[;{}]|<\/|\/\*/;

function invalid(message, file) {
  return new AxiError(`${file}: ${message}`, "VALIDATION_ERROR", [
    `Fix ${path.basename(file)}; the README's deck configuration section describes each field`,
  ]);
}

function inferKind(location, isUrl) {
  if (isUrl) return "link";
  const ext = path.extname(location).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (DECK_EXTENSIONS.has(ext)) return "deck";
  if (DATA_EXTENSIONS.has(ext)) return "data";
  return "doc";
}

/** deck.json's `hosted`: `{ url, id }` of the hosting app and the deck there, or undefined. */
function normalizeHosted(value, file) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("hosted must be { url, id }", file);
  let url;
  try {
    url = new URL(String(value.url));
  } catch {
    throw invalid("hosted.url must be the hosting app's address", file);
  }
  if (!["https:", "http:"].includes(url.protocol)) throw invalid("hosted.url must be an http(s) address", file);
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id)) {
    throw invalid("hosted.id is 1 to 64 lowercase letters, digits and dashes", file);
  }
  return { url: url.origin, id: value.id };
}

/** Validate and normalise a parsed deck.json. */
export function normalizeDeckConfig(raw, file) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("must be a JSON object", file);
  const design = raw.design ?? {};
  if (typeof design !== "object" || Array.isArray(design)) throw invalid("design must be an object", file);
  for (const key of ["pack", "theme"]) {
    if (design[key] !== undefined && design[key] !== null && typeof design[key] !== "string") {
      throw invalid(`design.${key} must be a string`, file);
    }
  }
  const tokens = design.tokens ?? {};
  if (typeof tokens !== "object" || Array.isArray(tokens)) throw invalid("design.tokens must be an object", file);
  for (const [name, value] of Object.entries(tokens)) {
    if (!/^--[A-Za-z0-9_-]+$/.test(name)) throw invalid(`design.tokens key "${name}" must start with --`, file);
    if (typeof value !== "string" || !value.trim()) throw invalid(`design.tokens["${name}"] must be a string`, file);
    if (UNSAFE_TOKEN_VALUE.test(value)) {
      throw invalid(`design.tokens["${name}"] may not contain ;, {, }, </ or /*`, file);
    }
  }
  const materials = raw.materials ?? [];
  if (!Array.isArray(materials)) throw invalid("materials must be an array", file);
  const normalizedMaterials = materials.map((entry, index) => {
    const at = `materials[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid(`${at} must be an object`, file);
    const hasPath = typeof entry.path === "string" && entry.path.trim() !== "";
    const hasUrl = typeof entry.url === "string" && entry.url.trim() !== "";
    if (hasPath === hasUrl) throw invalid(`${at} needs exactly one of path or url`, file);
    if (entry.kind !== undefined && !MATERIAL_KINDS.includes(entry.kind)) {
      throw invalid(`${at}.kind must be one of ${MATERIAL_KINDS.join(", ")}`, file);
    }
    if (entry.note !== undefined && typeof entry.note !== "string") throw invalid(`${at}.note must be a string`, file);
    const location = hasPath ? entry.path.trim() : entry.url.trim();
    return {
      ...(hasPath ? { path: location } : { url: location }),
      kind: entry.kind ?? inferKind(location, hasUrl),
      note: entry.note ?? "",
    };
  });
  // `slides` is the slide order of a deck split into one file per slide (slide-files.js).
  let slides;
  if (raw.slides !== undefined) {
    if (!Array.isArray(raw.slides)) throw invalid("slides must be an array of { id } entries", file);
    const seen = new Set();
    slides = raw.slides.map((entry, index) => {
      const id = entry && typeof entry === "object" && !Array.isArray(entry) ? entry.id : undefined;
      if (typeof id !== "string" || !/^[0-9a-f]{8}$/.test(id)) {
        throw invalid(`slides[${index}].id must be an 8-hex slide id`, file);
      }
      if (seen.has(id)) throw invalid(`slides lists ${id} twice`, file);
      seen.add(id);
      return { ...entry, id };
    });
  }
  // `values` names the deck's bound-values file (values.js), read only when it is needed.
  if (raw.values !== undefined && raw.values !== null && (typeof raw.values !== "string" || !raw.values.trim())) {
    throw invalid("values must name a JSON file, relative to the deck folder", file);
  }
  // `hosted` names the hosting app that holds the deck's source (hosted/publish.js): present only
  // after `deck hosted publish`, and absent for a local deck, whose source is this folder.
  const hosted = normalizeHosted(raw.hosted, file);
  // Validated here so a broken rule or structure is reported once, when the deck is read; the
  // rules stay as written (rules.js merges them with the other layers).
  if (raw.rules !== undefined) normalizeRuleLayer(raw.rules, file);
  const structure = normalizeStructure(raw.structure, file);
  const motion = normalizeMotion(raw.motion, file);
  return {
    ...raw,
    ...(slides ? { slides } : {}),
    ...(structure ? { structure } : {}),
    ...(hosted ? { hosted } : {}),
    motion,
    title: typeof raw.title === "string" ? raw.title : "",
    design: {
      pack: typeof design.pack === "string" && design.pack.trim() ? design.pack.trim() : null,
      theme: typeof design.theme === "string" && design.theme.trim() ? design.theme.trim() : null,
      tokens: { ...tokens },
    },
    materials: normalizedMaterials,
  };
}

/**
 * Whether the hosting app holds this folder's deck (deck.json has `hosted`), so the folder is a
 * copy of it and not the source. A deck.json that does not read is not hosted.
 * @param {string} deckDir
 */
export function isHostedDeck(deckDir) {
  try {
    return Boolean(readDeckConfig(deckDir).config.hosted);
  } catch {
    return false;
  }
}

/**
 * Read `<deckDir>/deck.json`. A missing file is a valid deck with every default.
 * @param {string} deckDir
 */
export function readDeckConfig(deckDir) {
  const file = path.join(deckDir, DECK_FILE);
  if (!existsSync(file)) return { file, exists: false, config: normalizeDeckConfig({}, file) };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid(`deck.json is not valid JSON (${error.message})`, file);
  }
  return { file, exists: true, config: normalizeDeckConfig(raw, file) };
}

/**
 * Everything that decides how a deck looks: its pack, theme, token overrides (theme first, then
 * deck.json, one entry per token) and linked materials resolved against the deck folder.
 * @param {string} deckDir
 */
export function resolveDeckDesign(deckDir) {
  const dir = path.resolve(deckDir);
  const { config, file } = readDeckConfig(dir);
  const pack = resolvePack(config.design.pack, { baseDir: dir });
  const packTokenMap = packTokens(pack);
  const warnings = [];

  // No theme means the pack's default colour style; an earlier name of a style still resolves.
  const theme = findTheme(pack, config.design.theme);
  if (config.design.theme && !theme) {
    const themes = packThemes(pack);
    throw new AxiError(`Unknown theme "${config.design.theme}" for the ${pack.name} pack`, "VALIDATION_ERROR", [
      themes.length
        ? `Themes in ${pack.name}: ${themes.map((entry) => entry.name).join(", ")}`
        : `The ${pack.name} pack defines no themes`,
      `Change design.theme in ${file}`,
    ]);
  }
  const themeTokens = theme?.tokens ?? {};

  const merged = new Map(Object.entries(themeTokens));
  for (const [name, value] of Object.entries(config.design.tokens)) {
    merged.delete(name);
    merged.set(name, value);
    if (!packTokenMap.has(name)) warnings.push(`${name} is not a token of the ${pack.name} pack`);
  }
  const overrides = [...merged.entries()];
  const tokens = new Map(packTokenMap);
  for (const [name, value] of overrides) tokens.set(name, value);

  const materials = config.materials.map((material) => ({
    ...material,
    location: material.path ? path.resolve(dir, material.path) : material.url,
    exists: material.path ? existsSync(path.resolve(dir, material.path)) : null,
  }));

  return {
    dir,
    file,
    config,
    pack,
    theme: theme?.name ?? null,
    themeLabel: theme?.label ?? null,
    overrides,
    tokens,
    materials,
    warnings,
  };
}

/** Rewrite relative `url(…)` references in a CSS file that sits below the pack root. */
function rebaseCssUrls(css, relDir) {
  if (!relDir || relDir === ".") return css;
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote, ref) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(ref)) return whole;
    return `url("${path.posix.normalize(path.posix.join(relDir, ref))}")`;
  });
}

/**
 * The deck's single stylesheet: every pack CSS source in declared order, the motion layer (which
 * keeps the file the finished slide; motion.js), then the theme and deck overrides. `@import`
 * rules are hoisted so they stay valid.
 */
export function buildThemeCss(design) {
  const { pack } = design;
  const imports = [];
  const parts = [];
  for (const source of readPackCss(pack)) {
    let css = rebaseCssUrls(source.css, path.posix.dirname(source.path));
    css = css.replace(/^\s*@import\b[^;]*;\s*$/gm, (rule) => {
      imports.push(rule.trim());
      return "";
    });
    parts.push(`/* ${source.path} */\n${css.trim()}\n`);
  }
  const label = [
    `the ${pack.title} design pack (${pack.name}${pack.version ? ` ${pack.version}` : ""})`,
    design.theme ? `, theme "${design.theme}"` : "",
  ].join("");
  const header = `/* Generated by ${APP_NAME} from ${label}. Do not edit: change deck.json, then run \`${DECK_COMMAND} theme <deck>\`. */\n`;
  const overrides = design.overrides.length
    ? `/* Theme and deck.json overrides */\n:root {\n${design.overrides.map(([name, value]) => `  ${name}: ${value};`).join("\n")}\n}\n`
    : "";
  const motion = `/* Motion: step builds (${APP_NAME}) */\n${MOTION_CSS.trim()}\n`;
  return [header, ...imports.map((rule) => `${rule}\n`), ...parts, motion, overrides].join("\n");
}

// The pack folders a deck's theme may copy from. Icons live in assets/ too, but are pasted
// inline, so one is copied only when a slide links to its file.
const THEME_SOURCE_DIRS = ["fonts", "assets"];
// A licence beside a copied font or picture travels with it (a font's OFL.txt).
const LICENCE_FILE = /^(?:ofl|licen[cs]e|notice|copying)\b/i;
// `theme/<fonts|assets>/…` in deck markup or inline CSS: what the slides use from the theme.
const THEME_REFERENCE = new RegExp(
  `(?<![\\w./-])${THEME_DIR}/((?:${THEME_SOURCE_DIRS.join("|")})/[^"'()\\s?#<>]+)`,
  "g",
);

/** A pack-relative path a theme may copy ("fonts/x.ttf", "assets/logos/y.svg"), or null. */
function themeSourcePath(ref) {
  let rel;
  try {
    rel = decodeURIComponent(ref);
  } catch {
    return null;
  }
  rel = path.posix.normalize(rel.replaceAll("\\", "/"));
  if (rel.startsWith("/") || rel.split("/").includes("..")) return null;
  return THEME_SOURCE_DIRS.includes(rel.split("/")[0]) && rel.includes("/") ? rel : null;
}

/** The pack files a stylesheet's relative `url(…)`s name. */
function cssFileReferences(css) {
  const out = new Set();
  for (const match of css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)) {
    const rel = themeSourcePath(match[2].split(/[?#]/)[0]);
    if (rel) out.add(rel);
  }
  return out;
}

/** The theme files a deck's slides link to (`theme/assets/logos/…`), as pack-relative paths. */
export function themeReferences(html) {
  const out = new Set();
  for (const match of String(html ?? "").matchAll(THEME_REFERENCE)) {
    const rel = themeSourcePath(match[1]);
    if (rel) out.add(rel);
  }
  return out;
}

/**
 * Copy pack files into the theme folder, each only when it is a regular file inside the pack
 * (never a symlink), plus the licence files beside it. Returns what it copied and what the pack
 * does not have.
 * @param {any} pack
 * @param {string} themeDir
 * @param {Iterable<string>} rels  pack-relative paths
 */
function copyPackFiles(pack, themeDir, rels) {
  const root = realpathSync(pack.dir);
  const copied = [];
  const missing = [];
  const wanted = new Set(rels);
  for (const rel of [...wanted]) {
    const folder = path.posix.dirname(rel);
    const dir = path.join(pack.dir, folder);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) if (LICENCE_FILE.test(name)) wanted.add(`${folder}/${name}`);
  }
  for (const rel of [...wanted].sort()) {
    const source = path.join(pack.dir, rel);
    const target = path.join(themeDir, rel);
    if (existsSync(target)) continue;
    let stat;
    try {
      stat = lstatSync(source);
    } catch {
      missing.push(rel);
      continue;
    }
    const real = stat.isFile() ? realpathSync(source) : "";
    if (!stat.isFile() || !real.startsWith(`${root}${path.sep}`)) {
      missing.push(rel);
      continue;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(real, target);
    copied.push(rel);
  }
  return { copied, missing };
}

/**
 * Regenerate `<deck>/theme/` from the deck's design: theme.css, theme.json recording the source,
 * and only the pack files the deck uses: the fonts and pictures theme.css names, and the ones the
 * slides link to (`html`, deck.html when not given), with their licences. A slide that later links
 * to another pack file gets it from `topUpTheme`.
 * @param {string} deckDir
 * @param {{ html?: string }} [options]
 */
export function materializeTheme(deckDir, { html } = {}) {
  const design = resolveDeckDesign(deckDir);
  const themeDir = path.join(design.dir, THEME_DIR);
  if (existsSync(themeDir)) {
    if (!existsSync(path.join(themeDir, THEME_RECORD))) {
      throw new AxiError(`${themeDir} exists but was not generated from a design pack`, "VALIDATION_ERROR", [
        "Move your files out of theme/, which this command owns, then run it again",
      ]);
    }
    rmSync(themeDir, { recursive: true, force: true });
  }
  mkdirSync(themeDir, { recursive: true });

  const { pack } = design;
  const css = buildThemeCss(design);
  const deckFile = path.join(design.dir, DECK_HTML);
  const slides = html ?? (existsSync(deckFile) ? readFileSync(deckFile, "utf8") : "");
  const { copied: files, missing } = copyPackFiles(pack, themeDir, [
    ...cssFileReferences(css),
    ...themeReferences(slides),
  ]);
  writeFileSync(path.join(themeDir, THEME_CSS), css);
  const record = {
    generated_by: APP_NAME,
    pack: pack.name,
    title: pack.title,
    version: pack.version,
    source: pack.builtIn ? `designs/${pack.name}` : path.relative(design.dir, pack.dir) || ".",
    theme: design.theme,
    overrides: Object.fromEntries(design.overrides),
  };
  writeFileSync(path.join(themeDir, THEME_RECORD), `${JSON.stringify(record, null, 2)}\n`);
  const copied = THEME_SOURCE_DIRS.filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  const warnings = [
    ...design.warnings,
    ...missing.map((rel) => `the slides link to ${THEME_DIR}/${rel}, which the ${pack.name} pack does not have`),
  ];
  return { theme: themeDir, pack: pack.name, version: pack.version, copied, files: files.length, warnings };
}

/**
 * Copy into theme/ any pack file the slides now link to that it lacks, such as a logo from a
 * template pasted in since `deck theme` ran. Run after apply, build and review. Best effort: a
 * deck with no generated theme, or whose design does not resolve, is left alone (lint and
 * `deck config` report a broken design).
 * @param {string} deckDir
 * @param {string} html  the deck's slides
 * @returns {{ added: string[], missing: string[] }}
 */
export function topUpTheme(deckDir, html) {
  const none = { added: [], missing: [] };
  const themeDir = path.join(deckDir, THEME_DIR);
  if (!existsSync(path.join(themeDir, THEME_RECORD))) return none;
  const wanted = [...themeReferences(html)].filter((rel) => !existsSync(path.join(themeDir, rel)));
  if (wanted.length === 0) return none;
  let pack;
  try {
    pack = resolveDeckDesign(deckDir).pack;
  } catch {
    return none;
  }
  const { copied, missing } = copyPackFiles(pack, themeDir, wanted);
  return { added: copied, missing: missing.filter((rel) => wanted.includes(rel)) };
}

/** `topUpTheme`'s result as CLI output fields: present only when something was added or is missing. */
export function themeTopUpFields({ added, missing }) {
  return {
    ...(added.length ? { theme_added: added.map((rel) => `${THEME_DIR}/${rel}`) } : {}),
    ...(missing.length ? { theme_missing: missing.map((rel) => `${THEME_DIR}/${rel}`) } : {}),
  };
}

/**
 * Write the deck's .gitignore (DECK_GITIGNORE) when the folder has none; an existing one is the
 * author's and is never changed. Returns whether it wrote one.
 * @param {string} deckDir
 */
export function writeDeckGitignore(deckDir) {
  const file = path.join(deckDir, GITIGNORE_FILE);
  if (existsSync(file)) return false;
  writeFileSync(file, DECK_GITIGNORE);
  return true;
}

/**
 * The deck folder for a command argument that names a folder or an HTML file inside it. A folder
 * that does not exist is an error, so a typo never acts on the parent folder instead.
 */
export function deckDirFor(target = ".") {
  const resolved = path.resolve(target);
  if (resolved.endsWith(".html")) return path.dirname(resolved);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new AxiError(`No deck folder at ${resolved}`, "NOT_FOUND", [
      `Create one with \`${DECK_COMMAND} new ${target}\``,
    ]);
  }
  return resolved;
}

/** The deck HTML for a command argument that names either the deck folder or an HTML file. */
export function deckHtmlFor(target = ".") {
  const resolved = path.resolve(target);
  return resolved.endsWith(".html") ? resolved : path.join(resolved, DECK_HTML);
}
