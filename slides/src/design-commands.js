import { existsSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "./args.js";
import { DECK_FILE, DECK_HTML, deckDirFor, materializeTheme, resolveDeckDesign } from "./deck-config.js";
import { listAllPacks, packThemes, resolvePack, userPacksDir, validatePack } from "./design-packs.js";
import { iconSnippet, loadIconAliases, searchIcons } from "./icons.js";
import { DECK_COMMAND } from "./identity.js";
import { duplicatePack, exportPack, importPack, renamePack } from "./pack-store.js";
import { lintReport } from "./lint.js";
import { PRINCIPLES_MD } from "./principles.js";
import { isSplitDeck, readDeckSource } from "./slide-files.js";
import { listTemplates, templateSlideHtml } from "./templates.js";

export { lintReport };

/**
 * The pack a command works with: `--design <pack>` wins, then `--deck <dir>`, then a deck.json in
 * the current folder, then the default pack.
 */
export function packFromFlags(flags) {
  if (flags.design) return resolvePack(flags.design);
  if (flags.deck) return resolveDeckDesign(deckDirFor(flags.deck)).pack;
  if (existsSync(path.join(process.cwd(), DECK_FILE))) return resolveDeckDesign(process.cwd()).pack;
  return resolvePack(null);
}

// A colour style as people see it: its name, then its label when that differs, and the default.
function themeNames(pack) {
  return packThemes(pack).map((theme) => {
    const notes = [...(theme.label !== theme.name ? [theme.label] : []), ...(theme.default ? ["default"] : [])];
    return notes.length ? `${theme.name} (${notes.join(", ")})` : theme.name;
  });
}

export function runPacks(args) {
  parseArgs(args);
  return {
    packs: listAllPacks().map((pack) => ({
      name: pack.name,
      title: pack.title,
      source: pack.source,
      version: pack.version,
      themes: themeNames(pack).join(", "),
      templates: listTemplates(pack).length,
      description: pack.description,
    })),
    user_packs: userPacksDir(),
    help: [
      `Run \`${DECK_COMMAND} pack <name>\` for a pack's files, themes, principles and validation`,
      `Select a pack per deck with design.pack in ${DECK_FILE}; \`name\` is the id, \`title\` the display name`,
      `Run \`${DECK_COMMAND} design duplicate|rename|export|import\` to make and share your own packs`,
    ],
  };
}

export function runPack(args) {
  const { positional } = parseArgs(args);
  const pack = resolvePack(positional[0] ?? null);
  const { errors, warnings } = validatePack(pack.dir);
  return {
    pack: { name: pack.name, title: pack.title, version: pack.version, dir: pack.dir, built_in: pack.builtIn },
    source: pack.source,
    brand_manual: path.join(pack.dir, "README.md"),
    authoring_rules: path.join(pack.dir, "SKILL.md"),
    ...(existsSync(path.join(pack.dir, PRINCIPLES_MD)) ? { principles: path.join(pack.dir, PRINCIPLES_MD) } : {}),
    stylesheets: pack.cssPaths,
    themes: packThemes(pack).map(({ name, label, description, default: isDefault }) => ({
      name,
      label,
      description,
      ...(isDefault ? { default: true } : {}),
    })),
    templates: listTemplates(pack).map(({ slug, description }) => ({ slug, description })),
    valid: errors.length === 0,
    ...(errors.length ? { errors } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

export function runConfig(args) {
  const { positional } = parseArgs(args);
  const design = resolveDeckDesign(deckDirFor(positional[0]));
  return {
    deck: design.dir,
    config: existsSync(design.file) ? design.file : `${design.file} (absent: defaults apply)`,
    title: design.config.title,
    design: {
      pack: design.pack.name,
      version: design.pack.version,
      dir: design.pack.dir,
      theme: design.theme ? `${design.theme} (${design.themeLabel})` : "default",
    },
    overrides: design.overrides.map(([token, value]) => ({ token, value })),
    materials: design.materials.map(({ kind, location, exists, note }) => ({
      kind,
      location,
      exists: exists === null ? "remote" : exists,
      note,
    })),
    ...(design.warnings.length ? { warnings: design.warnings } : {}),
  };
}

export function runTheme(args) {
  const { positional } = parseArgs(args);
  const deckDir = deckDirFor(positional[0]);
  const html = existsSync(path.join(deckDir, DECK_HTML)) || isSplitDeck(deckDir) ? readDeckSource(deckDir) : "";
  const result = materializeTheme(deckDir, { html });
  return {
    theme: result.theme,
    pack: result.pack,
    version: result.version,
    copied: result.copied,
    files: result.files,
    ...(result.warnings.length ? { warnings: result.warnings } : {}),
  };
}

export function runTemplates(args) {
  const { flags } = parseArgs(args, { values: ["deck", "design"] });
  const pack = packFromFlags(flags);
  return {
    pack: pack.name,
    templates: listTemplates(pack).map(({ slug, name, description }) => ({ slug, name, description })),
    help: [`Run \`${DECK_COMMAND} template <slug>\` to print a template's slide markup`],
  };
}

export function runTemplate(args) {
  const { positional, flags } = parseArgs(args, { values: ["deck", "design"] });
  if (!positional[0]) {
    throw new AxiError("template needs a template name", "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} templates\``]);
  }
  return templateSlideHtml(packFromFlags(flags), positional[0]);
}

export function runIcons(args) {
  const { positional, flags } = parseArgs(args, { values: ["deck", "design", "limit"] });
  const pack = packFromFlags(flags);
  const matches = searchIcons(pack, positional.join(" "));
  const limit = flags.limit ? Math.max(1, Number.parseInt(flags.limit, 10) || 50) : 50;
  const notes = [...new Set(matches.map((icon) => icon.note).filter(Boolean))];
  // With nothing found, the product icons are the likeliest answer, by the product's name.
  const products = matches.length === 0 ? loadIconAliases(pack).products : [];
  return {
    pack: pack.name,
    matches: matches.length,
    icons: matches.slice(0, limit).map(({ name, set, alias }) => ({ name, set, ...(alias ? { alias } : {}) })),
    ...(notes.length ? { notes } : {}),
    ...(products.length ? { products } : {}),
    help: [
      products.length ? "No icon matched; these are the pack's product icons, by product" : "",
      matches.length > limit ? `Showing ${limit}; narrow the query or pass --limit` : "",
      `Run \`${DECK_COMMAND} icon <name>\` for the inline SVG; ui icons tint with CSS color, brand icons are full colour`,
    ].filter(Boolean),
  };
}

export function runIcon(args) {
  const { positional, flags } = parseArgs(args, { values: ["deck", "design"] });
  if (!positional[0]) {
    throw new AxiError("icon needs an icon name", "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} icons <words>\``]);
  }
  return iconSnippet(packFromFlags(flags), positional[0]);
}

/**
 * `deck lint <deck>`: check the deck's slides against every rules layer that applies (the pack's
 * principles, the author's preferences, the deck's own rules) and the structural checks every deck
 * gets. Errors (a banned character, status label, source tag or product name, an emoji, or text
 * outside any slide) set exit code 4; warnings (budgets, titles, sections, pending versions) do not.
 */
export function runLint(args) {
  const { positional } = parseArgs(args);
  const design = resolveDeckDesign(deckDirFor(positional[0]));
  return lintReport(design, readDeckSource(design.dir), { setExitCode: true });
}

/** `deck design <duplicate|rename|export|import> …`: make and share your own packs. */
export function runDesign(args) {
  const [action, ...rest] = args;
  if (action === "duplicate") {
    const { positional, flags } = parseArgs(rest, { values: ["name"] });
    if (!positional[0]) throw usage();
    return duplicatePack(positional[0], { title: flags.name });
  }
  if (action === "rename") {
    const { positional } = parseArgs(rest);
    if (!positional[0] || !positional[1]) throw usage();
    const renamed = renamePack(positional[0], positional.slice(1).join(" "));
    return {
      ...renamed,
      ...(renamed.duplicated
        ? { help: [`${positional[0]} is built in and read-only, so the new name went on your copy, ${renamed.id}`] }
        : {}),
    };
  }
  if (action === "export") {
    const { positional, flags } = parseArgs(rest, { values: ["out"] });
    if (!positional[0]) throw usage();
    return exportPack(positional[0], { out: flags.out });
  }
  if (action === "import") {
    const { positional, flags } = parseArgs(rest, { values: ["name"] });
    if (!positional[0]) throw usage();
    const { warnings, ...imported } = importPack(positional[0], { title: flags.name });
    return {
      ...imported,
      ...(warnings.length ? { warnings } : {}),
      help: [`Use it in a deck with "design": { "pack": "${imported.id}" } in ${DECK_FILE}, or pick it in New deck`],
    };
  }
  throw usage();
}

function usage() {
  return new AxiError("design needs duplicate, rename, export or import", "VALIDATION_ERROR", [
    `\`${DECK_COMMAND} design duplicate <pack> [--name "My brand"]\``,
    `\`${DECK_COMMAND} design rename <pack> "New name"\` (a built-in pack is duplicated first)`,
    `\`${DECK_COMMAND} design export <pack> [--out file.zip]\``,
    `\`${DECK_COMMAND} design import <file.zip|folder> [--name "Name"]\``,
  ]);
}
