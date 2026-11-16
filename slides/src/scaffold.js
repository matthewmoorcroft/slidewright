import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { DECK_FILE, DECK_HTML, materializeTheme, THEME_CSS, THEME_DIR, writeDeckGitignore } from "./deck-config.js";
import { defaultPackName, findTheme, packThemes, resolvePack } from "./design-packs.js";
import { DECK_COMMAND } from "./identity.js";
import { renumberDeck } from "./renumber.js";
import { listTemplates, templateSlideHtml } from "./templates.js";

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * A deck shell: the theme stylesheet and one stacked slide per starter template. Chart.js joins
 * the head when a slide gains a chart (charts.js).
 */
export function deckShellHtml({ title, slides }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${THEME_DIR}/${THEME_CSS}">
</head>
<body class="deck">
${slides}
</body>
</html>
`;
}

function starterSlides(pack, title) {
  const templates = listTemplates(pack);
  const wanted = Array.isArray(pack.manifest.deck?.starterTemplates) ? pack.manifest.deck.starterTemplates : [];
  const slugs = wanted.filter((slug) => templates.some((entry) => entry.slug === slug));
  if (slugs.length === 0 && templates.length > 0) slugs.push(templates[0].slug);
  const $ = cheerio.load(slugs.map((slug) => templateSlideHtml(pack, slug)).join("\n"), null, false);
  $(".slide-cover h1").first().text(title);
  return $.html();
}

export function runNew(args) {
  const positional = [];
  const flags = { title: "Untitled deck", design: null, theme: null };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].replace(/^--/, "");
    if (args[i].startsWith("--") && flag in flags) {
      if (i + 1 >= args.length) throw new AxiError(`--${flag} requires a value`, "VALIDATION_ERROR");
      flags[flag] = args[++i];
    } else positional.push(args[i]);
  }
  const dir = positional[0];
  if (!dir) {
    throw new AxiError("new needs a deck folder", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} new <dir> --title "…" [--design <pack>] [--theme <name>]\``,
    ]);
  }
  const out = resolve(dir);
  if (existsSync(join(out, DECK_HTML)) || existsSync(join(out, DECK_FILE))) {
    throw new AxiError(`${out} already has a deck`, "VALIDATION_ERROR", [
      "Pick a new folder; new never overwrites deck.html or deck.json",
      `To restyle an existing deck, edit its deck.json and run \`${DECK_COMMAND} theme ${dir}\``,
    ]);
  }

  const pack = resolvePack(flags.design || defaultPackName(), { baseDir: out });
  // A style's label or earlier name is accepted, and deck.json records the style's own name.
  const theme = flags.theme ? findTheme(pack, flags.theme) : null;
  if (flags.theme && !theme) {
    const themes = packThemes(pack).map((entry) => `${entry.name} (${entry.label})`);
    throw new AxiError(`Unknown theme "${flags.theme}" for the ${pack.name} pack`, "VALIDATION_ERROR", [
      themes.length ? `Themes in ${pack.name}: ${themes.join(", ")}` : `The ${pack.name} pack defines no themes`,
    ]);
  }
  const config = {
    title: flags.title,
    design: { pack: flags.design || defaultPackName(), ...(theme ? { theme: theme.name } : {}) },
    materials: [],
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, DECK_FILE), `${JSON.stringify(config, null, 2)}\n`);
  writeDeckGitignore(out);
  const shell = deckShellHtml({ title: flags.title, slides: starterSlides(pack, flags.title) });
  const deckPath = join(out, DECK_HTML);
  writeFileSync(deckPath, renumberDeck(shell).html);
  // After deck.html, so the theme copies the logo the starter slides use.
  const built = materializeTheme(out);
  return {
    deck: deckPath,
    config: join(out, DECK_FILE),
    design: { pack: built.pack, version: built.version, theme: theme?.name || "default" },
    next: [
      `Run \`${DECK_COMMAND} prompt generate ${dir}\` for the first-draft brief, then \`${DECK_COMMAND} apply ${dir} --op DRAFT --from <file>\``,
      `Run \`${DECK_COMMAND} review ${dir}\` to build the review file and open it`,
    ],
  };
}
