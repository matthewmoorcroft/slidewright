// Design packs: a folder in the Claude Design / tellr design-system bundle format.
//
//   _ds_manifest.json      name, version, tokens[], templates[], fonts[], brandFonts[], themes[]
//   colors_and_type.css    :root tokens (always a token source, even when undeclared)
//   <globalCssPaths>       further CSS (slide components); also token sources
//   README.md, SKILL.md    brand manual and authoring rules, read as model context
//   templates/<slug>/index.html   one slide layout per template
//   assets/**, fonts/**    the only folders tellr imports binary files from
//
//   principles.json        design principles and lint checks (principles.js); principles.md is
//                          generated from it
//
// A pack's themes[] are its colour styles. Each has a stable `name` (what deck.json records), and
// may add a `label` people see ("Light"), `default: true` (the style a deck that names none gets),
// and `aliases` (earlier names that still resolve, so a renamed or retired style never breaks a
// deck). The pickers render the pack's `deck.sampleTemplate` in every style.
//
// Built-in packs live in <repo>/designs/<name> and are read-only. A layer (a top-level folder with
// a layer.json, see packLayers) adds packs of its own in its `designs/` folder, and a gitignored
// <repo>/designs-local/ folder adds packs that stay on this machine; both load as built-ins when
// present and are simply absent otherwise. Your own packs live in the user
// packs folder (userPacksDir; pack-store.js duplicates, renames, imports and exports them) and
// resolve by folder name like a built-in. A deck may instead point at any folder in this shape by
// path, so a pack can be specific to one deck. A pack's folder name is its stable id; its display
// name is the manifest's `name`, so renaming a pack never breaks a deck that uses it.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AxiError } from "axi-sdk-js";

import { DECKS_DIR_ENV, DEFAULT_DECKS_DIR, DESIGNS_DIR_ENV, USER_PACKS_DIR } from "./identity.js";
import { ICON_ALIASES_FILE, loadIconAliases } from "./icons.js";
import { loadPrinciples, PRINCIPLES_FILE, PRINCIPLES_MD, renderPrinciplesMarkdown } from "./principles.js";

/** The pack a deck that names none gets, unless a layer declares another (see defaultPackName). */
export const DEFAULT_PACK = "neutral";
export const MANIFEST_FILE = "_ds_manifest.json";
export const TOKEN_CSS_FILE = "colors_and_type.css";

/** Semantic tokens every pack defines; slide components and templates use only these. */
export const REQUIRED_TOKENS = Object.freeze([
  "--deck-backdrop",
  "--slide-bg",
  "--slide-bg-inverse",
  "--surface",
  "--surface-muted",
  "--text",
  "--text-muted",
  "--text-subtle",
  "--text-inverse",
  "--text-inverse-muted",
  "--heading",
  "--accent",
  "--accent-strong",
  "--accent-contrast",
  "--line",
  "--positive",
  "--negative",
  "--code-bg",
  "--code-text",
  "--code-keyword",
  "--code-string",
  "--code-function",
  "--code-comment",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--font-sans",
  "--font-mono",
  "--fs-display",
  "--fs-title",
  "--fs-heading",
  "--fs-subheading",
  "--fs-body",
  "--fs-small",
  "--fs-label",
  "--fs-caption",
  "--slide-pad-x",
  "--slide-pad-y",
  "--radius",
  "--radius-sm",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
]);

/** Component classes every pack styles, so authoring rules and templates work with any pack. */
export const CORE_CLASSES = Object.freeze([
  "slide",
  "slide-cover",
  "slide-section",
  "slide-content",
  "dark",
  "eyebrow",
  "subtitle",
  "deck-logo",
  "bullet-list",
  "two-col",
  "col",
  "card",
  "tag",
  "code-block",
  "diagram-box",
  "chart-container",
  "slide-footer",
  "footer-num",
  "icon",
  "icon-accent",
]);

export const PACK_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const EXCLUDED_EXTENSIONS = new Set([".eps", ".zip", ".ai", ".ase", ".ico", ".psd", ".sketch", ".fig"]);
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
]);
const TEMPLATE_ENTRY_RE = /^templates\/[^/]+\/index\.html$/;
const TEMPLATE_PREVIEW_RE = /^templates\/[^/]+\/(?:\.?(?:thumbnail|preview)|preview[^/]*\.(?:png|jpe?g|gif|webp))$/i;
// tellr's per-entry and whole-bundle import limits.
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 500 * 1024 * 1024;

/**
 * The directory holding package.json and designs/. Walks up from this module so it resolves
 * both from source (slides/src) and from the bundled dist/cli.mjs.
 */
export function packageRoot(from = path.dirname(fileURLToPath(import.meta.url))) {
  for (let dir = from, depth = 0; depth < 5; dir = path.dirname(dir), depth++) {
    if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "designs"))) return dir;
  }
  throw new AxiError("Cannot find the designs/ folder next to this installation", "SERVER_ERROR");
}

/**
 * Put the built-in packs where a bundled server finds them. packageRoot looks for package.json
 * and designs/ beside the running file, and a bundle holds only code, so an app that lints decks
 * (the hosted check_deck) fails with "Cannot find the designs/ folder" until its output folder
 * has them. Copies designs/ and each layer's layer.json and packs; the bundler writes the
 * package.json.
 * @param {string} outDir
 * @param {string} [root]
 */
export function copyPackAssets(outDir, root = packageRoot()) {
  cpSync(path.join(root, "designs"), path.join(outDir, "designs"), { recursive: true });
  for (const layer of packLayers(root)) {
    const target = path.join(outDir, path.basename(layer.dir));
    mkdirSync(target, { recursive: true });
    cpSync(path.join(layer.dir, LAYER_FILE), path.join(target, LAYER_FILE));
    cpSync(layer.packsDir, path.join(target, path.relative(layer.dir, layer.packsDir)), { recursive: true });
  }
}

export function builtInPacksDir() {
  return path.join(packageRoot(), "designs");
}

export const LAYER_FILE = "layer.json";
/** A gitignored folder of packs that stay on this machine; loaded like a layer's packs. */
export const LOCAL_PACKS_DIR = "designs-local";
const NOT_LAYERS = new Set(["node_modules", "dist", "designs", LOCAL_PACKS_DIR]);

/**
 * The layers installed beside the core: top-level folders holding a layer.json
 * (`{ "name"?, "packs"?: "designs", "defaultPack"? }`). The core works without any.
 * @param {string} [root]
 * @returns {{ name: string, dir: string, packsDir: string, defaultPack: string }[]}
 */
export function packLayers(root = packageRoot()) {
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_LAYERS.has(entry.name)) continue;
    const file = path.join(root, entry.name, LAYER_FILE);
    if (!existsSync(file)) continue;
    const manifest = readJson(file);
    const packs = typeof manifest.packs === "string" && manifest.packs.trim() ? manifest.packs.trim() : "designs";
    const packsDir = path.resolve(root, entry.name, packs);
    if (!packsDir.startsWith(path.join(root, entry.name) + path.sep)) continue;
    out.push({
      name: typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : entry.name,
      dir: path.join(root, entry.name),
      packsDir,
      defaultPack: typeof manifest.defaultPack === "string" ? manifest.defaultPack.trim() : "",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Every folder that holds built-in packs: designs/, then each layer's, then designs-local/. */
export function builtInPackRoots(root = packageRoot()) {
  return [
    path.join(root, "designs"),
    ...packLayers(root).map((layer) => layer.packsDir),
    path.join(root, LOCAL_PACKS_DIR),
  ].filter((dir, index) => index === 0 || existsSync(dir));
}

/** The folder of a built-in pack (core, layer or local) by id, or null when no such pack is installed. */
export function builtInPackDir(name, root = packageRoot()) {
  if (!PACK_NAME_RE.test(name)) return null;
  for (const dir of builtInPackRoots(root)) {
    const found = path.join(dir, name);
    if (existsSync(path.join(found, MANIFEST_FILE))) return found;
  }
  return null;
}

/** The pack a deck that names none gets: the first installed layer's choice, else the core default. */
export function defaultPackName(root = packageRoot()) {
  for (const layer of packLayers(root)) {
    if (layer.defaultPack && builtInPackDir(layer.defaultPack, root)) return layer.defaultPack;
  }
  return DEFAULT_PACK;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new AxiError(`${file} is not valid JSON: ${error.message}`, "VALIDATION_ERROR");
  }
}

/** Every built-in pack (core, layers, local), sorted by name; the core wins a name clash. */
export function listPacks() {
  const seen = new Set();
  const out = [];
  for (const root of builtInPackRoots()) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || seen.has(entry.name) || !existsSync(path.join(root, entry.name, MANIFEST_FILE)))
        continue;
      seen.add(entry.name);
      out.push(loadPackDir(path.join(root, entry.name), { builtIn: true }));
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The folder your own packs live in: $SLIDEWRIGHT_DESIGNS_DIR, else _designs in the deck library root. */
export function userPacksDir(env = process.env) {
  const configured = env[DESIGNS_DIR_ENV]?.trim();
  if (configured) return path.resolve(configured);
  const decks = env[DECKS_DIR_ENV]?.trim();
  return path.resolve(decks || path.join(os.homedir(), DEFAULT_DECKS_DIR), USER_PACKS_DIR);
}

/**
 * Your own packs, sorted by name. A folder whose name is not a pack id, or that a built-in pack
 * already owns, is not one of them; a pack whose manifest cannot be read is left out.
 */
export function listUserPacks(env = process.env) {
  const root = userPacksDir(env);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const builtIn = new Set(listPacks().map((pack) => pack.name));
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !PACK_NAME_RE.test(entry.name) || builtIn.has(entry.name)) continue;
    if (!existsSync(path.join(root, entry.name, MANIFEST_FILE))) continue;
    try {
      out.push(loadPackDir(path.join(root, entry.name), { builtIn: false, user: true }));
    } catch {
      // An unreadable manifest: `deck pack <path>` reports why.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Built-in packs, then your own. */
export function listAllPacks(env = process.env) {
  return [...listPacks(), ...listUserPacks(env)];
}

/**
 * A pack's colour styles (its manifest themes) in a fixed shape: name, label, description,
 * whether it is the default, its earlier names and its token overrides.
 * @param {any} pack
 */
export function packThemes(pack) {
  return (Array.isArray(pack.manifest.themes) ? pack.manifest.themes : [])
    .filter((theme) => typeof theme?.name === "string" && theme.name.trim())
    .map((theme) => ({
      name: theme.name,
      label: typeof theme.label === "string" && theme.label.trim() ? theme.label.trim() : theme.name,
      description: typeof theme.description === "string" ? theme.description : "",
      default: theme.default === true,
      aliases: Array.isArray(theme.aliases) ? theme.aliases.filter((alias) => typeof alias === "string") : [],
      tokens: theme.tokens && typeof theme.tokens === "object" ? theme.tokens : {},
    }));
}

/**
 * The colour style a deck names, by its name, an earlier name or its label (any case); null when
 * the pack has none by that name. With no name, the pack's default style (or null).
 * @param {any} pack
 * @param {string | null | undefined} name
 */
export function findTheme(pack, name) {
  const themes = packThemes(pack);
  if (!name) return themes.find((theme) => theme.default) ?? null;
  const wanted = name.trim().toLowerCase();
  return (
    themes.find((theme) => theme.name === name) ??
    themes.find((theme) => theme.aliases.some((alias) => alias.toLowerCase() === wanted)) ??
    themes.find((theme) => theme.name.toLowerCase() === wanted || theme.label.toLowerCase() === wanted) ??
    null
  );
}

/** The template every colour style is previewed with: the pack's choice, else its first starter. */
export function sampleTemplate(pack) {
  const slugs = (Array.isArray(pack.manifest.templates) ? pack.manifest.templates : [])
    .map((entry) =>
      typeof entry?.entryPath === "string" ? path.posix.basename(path.posix.dirname(entry.entryPath)) : "",
    )
    .filter(Boolean);
  const deck = pack.manifest.deck ?? {};
  const starters = Array.isArray(deck.starterTemplates) ? deck.starterTemplates : [];
  return [deck.sampleTemplate, ...starters.slice().reverse(), slugs[0]].find((slug) => slugs.includes(slug)) ?? null;
}

/**
 * Resolve a pack reference. No reference means the default pack (defaultPackName). A bare lowercase name is a
 * built-in pack, else one of your own packs; anything else (./x, ../x, /abs, ~/x, a/b) is a
 * folder path, relative to `baseDir` (the deck folder).
 * @param {string | null | undefined} ref
 * @param {{ baseDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function resolvePack(ref, { baseDir = process.cwd(), env = process.env } = {}) {
  const value = typeof ref === "string" ? ref.trim() : "";
  if (!value) return loadPackDir(builtInPackDir(defaultPackName()) ?? builtInPackDir(DEFAULT_PACK), { builtIn: true });
  if (PACK_NAME_RE.test(value)) {
    const dir = builtInPackDir(value);
    if (dir) return loadPackDir(dir, { builtIn: true });
    const own = path.join(userPacksDir(env), value);
    if (existsSync(path.join(own, MANIFEST_FILE))) return loadPackDir(own, { builtIn: false, user: true });
    throw new AxiError(`Unknown design pack: ${value}`, "VALIDATION_ERROR", [
      `Packs: ${listAllPacks(env)
        .map((pack) => pack.name)
        .join(", ")}`,
      "Or set design.pack to a folder path that contains a _ds_manifest.json",
    ]);
  }
  const expanded = value.startsWith("~/") ? path.join(process.env.HOME || "", value.slice(2)) : value;
  const dir = path.resolve(baseDir, expanded);
  if (!existsSync(path.join(dir, MANIFEST_FILE))) {
    throw new AxiError(`No design pack at ${dir}`, "VALIDATION_ERROR", [
      `A design pack folder needs a ${MANIFEST_FILE} at its root`,
    ]);
  }
  return loadPackDir(dir, { builtIn: false, user: path.dirname(dir) === userPacksDir(env) });
}

/**
 * @param {string} dir
 * @param {{ builtIn?: boolean, user?: boolean }} [options]
 */
export function loadPackDir(dir, { builtIn = false, user = false } = {}) {
  const manifest = readJson(path.join(dir, MANIFEST_FILE));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new AxiError(`${path.join(dir, MANIFEST_FILE)} must be a JSON object`, "VALIDATION_ERROR");
  }
  const name = path.basename(dir);
  return {
    name,
    title: typeof manifest.name === "string" && manifest.name.trim() ? manifest.name : readmeTitle(dir) || name,
    description: typeof manifest.description === "string" ? manifest.description : "",
    version: typeof manifest.version === "string" ? manifest.version : "",
    dir,
    builtIn,
    // Where the pack lives: built-in (read-only), your own packs folder, or any other folder.
    source: builtIn ? "built-in" : user ? "user" : "folder",
    manifest,
    cssPaths: declaredCssPaths(manifest),
  };
}

function readmeTitle(dir) {
  const file = path.join(dir, "README.md");
  if (!existsSync(file)) return "";
  const heading = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((line) => /^\s*#\s\S/.test(line));
  return heading ? heading.replace(/^\s*#\s/, "").trim() : "";
}

/** `colors_and_type.css` first, then the manifest's globalCssPaths, de-duplicated (tellr's order rule). */
export function declaredCssPaths(manifest) {
  const out = [TOKEN_CSS_FILE];
  for (const entry of Array.isArray(manifest?.globalCssPaths) ? manifest.globalCssPaths : []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const normalized = entry.trim().replace(/^\.\//, "");
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** `[name, value]` pairs from every `:root { … }` block, in source order. */
export function parseRootTokens(css) {
  const pairs = [];
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const block of withoutComments.matchAll(/:root\s*\{([^}]*)\}/gi)) {
    for (const match of block[1].matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;]+);/g)) {
      pairs.push([match[1], match[2].trim()]);
    }
  }
  return pairs;
}

/** The pack's CSS sources, in declared order, as `{ path, css }`. */
export function readPackCss(pack) {
  return pack.cssPaths
    .filter((rel) => existsSync(path.join(pack.dir, rel)))
    .map((rel) => ({ path: rel, css: readFileSync(path.join(pack.dir, rel), "utf8") }));
}

/** Resolved token map (later sources win), keyed by `--name`. */
export function packTokens(pack) {
  const tokens = new Map();
  for (const source of readPackCss(pack)) {
    for (const [name, value] of parseRootTokens(source.css)) tokens.set(name, value);
  }
  return tokens;
}

/** Follow `var(--x)` references to a literal value, or return the input when it cannot. */
export function resolveTokenValue(value, tokens, seen = new Set()) {
  const match = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]*))?\)$/.exec(value.trim());
  if (!match) return value;
  if (seen.has(match[1])) return value;
  seen.add(match[1]);
  const next = tokens.get(match[1]);
  if (next === undefined) return match[2] ? match[2].trim() : value;
  return resolveTokenValue(next, tokens, seen);
}

function isColorValue(value) {
  return /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|color-mix\(|oklch\(|transparent$)/i.test(value.trim());
}

/** Claude Design token kind for a token name and its resolved value. */
export function tokenKind(name, resolved) {
  const bare = name.replace(/^--/, "");
  if (bare.startsWith("font-") || bare.startsWith("fs-")) return "font";
  if (bare.startsWith("shadow")) return "shadow";
  if (isColorValue(resolved)) return "color";
  return "spacing";
}

/** Manifest `tokens[]` derived from the pack's CSS, mirroring each value exactly as authored. */
export function manifestTokensFromCss(sources) {
  const all = new Map();
  for (const source of sources) for (const [name, value] of parseRootTokens(source.css)) all.set(name, value);
  const out = [];
  const seen = new Set();
  for (const source of sources) {
    for (const [name, value] of parseRootTokens(source.css)) {
      const key = `${name}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, value, kind: tokenKind(name, resolveTokenValue(value, all)), definedIn: source.path });
    }
  }
  return out;
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (entry.isSymbolicLink() || lstatSync(full).isSymbolicLink()) out.push({ rel, symlink: true, size: 0 });
    else if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push({ rel, symlink: false, size: lstatSync(full).size });
  }
  return out;
}

function unsafePathReason(rel) {
  if (rel.includes("\\")) return "backslash separator";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f‪-‮⁦-⁩]/.test(rel)) return "control or bidirectional character";
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return "absolute path";
  if (rel.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return "path escape";
  return null;
}

/**
 * Check a pack against tellr's bundle importer rules and this app's pack contract. Errors make
 * the pack unusable or silently lossy on import; warnings are worth fixing.
 * @param {string} dir
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validatePack(dir) {
  const errors = [];
  const warnings = [];
  if (!existsSync(path.join(dir, MANIFEST_FILE))) {
    return { errors: [`missing ${MANIFEST_FILE} at the pack root`], warnings };
  }
  let pack;
  try {
    pack = loadPackDir(dir);
  } catch (error) {
    return { errors: [error.message], warnings };
  }
  const { manifest } = pack;

  if (!existsSync(path.join(dir, TOKEN_CSS_FILE))) errors.push(`missing ${TOKEN_CSS_FILE} at the pack root`);
  for (const rel of pack.cssPaths) {
    const reason = unsafePathReason(rel);
    if (reason) errors.push(`globalCssPaths entry ${rel}: ${reason}`);
    else if (!existsSync(path.join(dir, rel))) errors.push(`globalCssPaths entry ${rel} does not exist`);
  }
  for (const doc of ["README.md", "SKILL.md"]) {
    if (!existsSync(path.join(dir, doc))) errors.push(`missing ${doc}`);
  }
  if (existsSync(path.join(dir, "README.md")) && !readmeTitle(dir)) errors.push("README.md has no first # heading");

  const sources = readPackCss(pack);
  for (const source of sources) {
    if (/^\s*@import\b/m.test(source.css))
      warnings.push(`${source.path} uses @import, which is lost once CSS is combined`);
  }
  const derived = manifestTokensFromCss(sources);
  const declared = Array.isArray(manifest.tokens) ? manifest.tokens : [];
  const key = (token) => `${token.name}\u0000${token.value}\u0000${token.kind}`;
  const derivedKeys = new Set(derived.map(key));
  const declaredKeys = new Set(declared.map(key));
  const stale = derived.filter((token) => !declaredKeys.has(key(token))).length;
  const extra = declared.filter((token) => !derivedKeys.has(key(token))).length;
  if (stale || extra) {
    errors.push(
      `manifest tokens are out of sync with the CSS (${stale} missing, ${extra} extra); run pnpm run build:designs`,
    );
  }

  const tokens = packTokens(pack);
  for (const name of REQUIRED_TOKENS) if (!tokens.has(name)) errors.push(`required token ${name} is not defined`);
  const sizes = [...tokens.keys()].filter(
    (name) => /^--fs-/.test(name) && /^\d+(\.\d+)?px$/.test(resolveTokenValue(tokens.get(name), tokens)),
  );
  if (sizes.length < 4) errors.push("the type scale needs at least four --fs-* tokens with px values");

  const allCss = sources.map((source) => source.css.replace(/\/\*[\s\S]*?\*\//g, "")).join("\n");
  for (const cls of CORE_CLASSES) {
    if (!new RegExp(`\\.${cls}(?![\\w-])`).test(allCss)) errors.push(`core class .${cls} is not styled`);
  }

  const templates = Array.isArray(manifest.templates) ? manifest.templates : [];
  if (templates.length === 0) errors.push("manifest declares no templates");
  const entryPaths = new Set();
  for (const template of templates) {
    const label = template?.name || JSON.stringify(template);
    if (typeof template?.name !== "string" || !template.name.trim()) errors.push(`template ${label} has no name`);
    const entry = template?.entryPath;
    if (typeof entry !== "string" || !TEMPLATE_ENTRY_RE.test(entry)) {
      errors.push(`template ${label} entryPath must be templates/<slug>/index.html`);
      continue;
    }
    if (entryPaths.has(entry)) errors.push(`template ${label} duplicates entryPath ${entry}`);
    entryPaths.add(entry);
    if (!existsSync(path.join(dir, entry))) errors.push(`template ${label} entry ${entry} does not exist`);
  }

  for (const font of Array.isArray(manifest.fonts) ? manifest.fonts : []) {
    for (const file of [...(Array.isArray(font?.files) ? font.files : []), ...(font?.path ? [font.path] : [])]) {
      if (!String(file).startsWith("fonts/")) errors.push(`font file ${file} is outside fonts/`);
      else if (!existsSync(path.join(dir, file))) errors.push(`font file ${file} does not exist`);
    }
  }

  if (existsSync(path.join(dir, PRINCIPLES_FILE))) {
    try {
      const principles = loadPrinciples(pack);
      const markdown = existsSync(path.join(dir, PRINCIPLES_MD))
        ? readFileSync(path.join(dir, PRINCIPLES_MD), "utf8")
        : null;
      if (markdown === null) warnings.push(`${PRINCIPLES_MD} is missing; run pnpm run build:designs`);
      else if (markdown !== renderPrinciplesMarkdown(principles)) {
        warnings.push(`${PRINCIPLES_MD} is out of date with ${PRINCIPLES_FILE}; run pnpm run build:designs`);
      }
      for (const entry of [...principles.colors, ...principles.type]) {
        if (!tokens.has(entry.token))
          errors.push(`${PRINCIPLES_FILE} names ${entry.token}, which the pack does not define`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (existsSync(path.join(dir, ICON_ALIASES_FILE))) {
    try {
      loadIconAliases(pack);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const tokenNames = new Set(tokens.keys());
  const themeNames = new Map();
  let defaults = 0;
  for (const theme of Array.isArray(manifest.themes) ? manifest.themes : []) {
    if (typeof theme?.name !== "string" || !theme.name.trim()) errors.push("a theme has no name");
    for (const name of Object.keys(theme?.tokens || {})) {
      if (!tokenNames.has(name)) warnings.push(`theme ${theme?.name} overrides unknown token ${name}`);
    }
    if (theme?.label !== undefined && (typeof theme.label !== "string" || !theme.label.trim())) {
      errors.push(`theme ${theme?.name} has an empty label`);
    }
    if (theme?.default !== undefined && typeof theme.default !== "boolean") {
      errors.push(`theme ${theme?.name}: default must be true or false`);
    }
    if (theme?.default === true) defaults += 1;
    const aliases = theme?.aliases ?? [];
    if (!Array.isArray(aliases) || !aliases.every((alias) => typeof alias === "string" && alias.trim())) {
      errors.push(`theme ${theme?.name}: aliases must be a list of names`);
    }
    // A name, label or earlier name may lead to one style only.
    for (const key of new Set(
      [theme?.name, theme?.label, ...(Array.isArray(aliases) ? aliases : [])]
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => value.trim().toLowerCase()),
    )) {
      if (themeNames.has(key)) errors.push(`themes ${themeNames.get(key)} and ${theme?.name} both answer to "${key}"`);
      else themeNames.set(key, theme?.name);
    }
  }
  if (defaults > 1) errors.push("more than one theme is marked default");
  const sample = manifest.deck?.sampleTemplate;
  if (sample !== undefined && !templates.some((entry) => entry?.entryPath === `templates/${sample}/index.html`)) {
    errors.push(`deck.sampleTemplate ${sample} is not one of the pack's templates`);
  }

  const files = walkFiles(dir);
  const canonical = new Map();
  let total = 0;
  for (const file of files) {
    const reason = unsafePathReason(file.rel);
    if (file.symlink) errors.push(`${file.rel} is a symlink`);
    if (reason) errors.push(`${file.rel}: ${reason}`);
    const lower = file.rel.toLowerCase();
    if (canonical.has(lower)) errors.push(`${file.rel} and ${canonical.get(lower)} differ only in case`);
    canonical.set(lower, file.rel);
    total += file.size;
    if (file.size > MAX_ENTRY_BYTES) errors.push(`${file.rel} is larger than tellr's 100 MB entry limit`);
    const ext = path.extname(file.rel).toLowerCase();
    const base = path.basename(file.rel);
    if (EXCLUDED_EXTENSIONS.has(ext)) errors.push(`${file.rel}: ${ext} files do not belong in a pack`);
    if (base.startsWith(".") && !TEMPLATE_PREVIEW_RE.test(file.rel)) {
      warnings.push(`${file.rel} is a dotfile; tellr skips it`);
      continue;
    }
    const inAssetFolder = file.rel.startsWith("assets/") || file.rel.startsWith("fonts/");
    if (BINARY_EXTENSIONS.has(ext) && !inAssetFolder && !TEMPLATE_PREVIEW_RE.test(file.rel)) {
      errors.push(`${file.rel} is outside assets/ and fonts/, so tellr would not import it`);
    }
  }
  if (total > MAX_BUNDLE_BYTES) errors.push("the pack is larger than tellr's 500 MB bundle limit");

  return { errors, warnings };
}
