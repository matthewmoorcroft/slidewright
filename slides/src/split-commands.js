// `deck split`, `deck join` and `deck build`: moving a deck between one deck.html and one file per
// slide (slide-files.js), and building a split deck's outputs. Nothing converts a deck unless the
// user runs split, and split and join each snapshot the deck first.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "./args.js";
import { syncSplitDeckCharts } from "./charts.js";
import { DECK_HTML, deckDirFor, themeTopUpFields, topUpTheme } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { runPresent } from "./present.js";
import { reviewPathFor } from "./review.js";
import {
  SLIDES_DIR,
  buildSplitDeck,
  deckHtmlEditedSinceBuild,
  isSplitDeck,
  recordBuild,
  splitDeckHtml,
  unsplitDeck,
  writeFileAtomic,
  writeSplitDeck,
} from "./slide-files.js";
import { takeSnapshot } from "./snapshots.js";

function snapshotId(taken) {
  return taken.skipped ? taken.unchanged_since : taken.id;
}

/**
 * `deck split <deck>`: one file per slide, cut from deck.html at byte offsets.
 * @returns {Record<string, any>}
 */
export function runSplit(args) {
  const { positional, switches } = parseArgs(args, { booleans: ["force"] });
  if (!positional[0]) {
    throw new AxiError("split needs a deck", "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} split <deck>\``]);
  }
  const deckDir = deckDirFor(positional[0]);
  const deckPath = path.join(deckDir, DECK_HTML);
  if (!existsSync(deckPath)) throw new AxiError(`No ${DECK_HTML} in ${deckDir}`, "NOT_FOUND");
  const already = isSplitDeck(deckDir);
  if (already && !deckHtmlEditedSinceBuild(deckDir)) {
    return {
      deck: deckDir,
      split: true,
      changed: false,
      help: [`${deckDir} is already split; edit ${SLIDES_DIR}/<id>.html and run \`${DECK_COMMAND} build ${deckDir}\``],
    };
  }
  const slidesDir = path.join(deckDir, SLIDES_DIR);
  if (!already && existsSync(slidesDir) && readdirSync(slidesDir).length > 0 && !switches.force) {
    throw new AxiError(`${slidesDir} already exists and this deck is not split`, "VALIDATION_ERROR", [
      "Move that folder aside, or pass --force to replace the slide files in it",
    ]);
  }
  const html = readFileSync(deckPath, "utf8");
  const split = splitDeckHtml(html);
  const taken = takeSnapshot(deckDir, {
    trigger: "split",
    summary: already
      ? "Before taking direct deck.html edits into the slide files"
      : `Before splitting into one file per slide (${split.units.length} slides)`,
    skipIfUnchanged: true,
  });
  const { removed } = writeSplitDeck(deckDir, split);
  if (split.html !== html) writeFileAtomic(deckDir, deckPath, split.html);
  recordBuild(deckDir, split.html, split.units.length);
  const built = buildSplitDeck(deckDir);
  return {
    deck: deckDir,
    split: true,
    slides: split.units.length,
    files: slidesDir,
    ...(split.stamped ? { slide_ids_stamped: split.stamped } : {}),
    ...(removed.length ? { files_removed: removed } : {}),
    round_trip: built.html === split.html ? "exact" : "changed",
    review_rebuilt: Boolean(built.review),
    snapshot: snapshotId(taken),
    help: [
      `Each slide is now ${SLIDES_DIR}/<id>.html (order in deck.json); deck.html, deck.review.html and deck.present.html are built from them`,
      `Run \`${DECK_COMMAND} build ${deckDir}\` after editing slide files; \`${DECK_COMMAND} join ${deckDir}\` goes back to one deck.html`,
    ],
  };
}

/** `deck join <deck>`: back to a single deck.html, with each slide's .css and notes inlined. */
export function runJoin(args) {
  const { positional } = parseArgs(args);
  if (!positional[0]) {
    throw new AxiError("join needs a deck", "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} join <deck>\``]);
  }
  const deckDir = deckDirFor(positional[0]);
  if (!isSplitDeck(deckDir)) {
    return { deck: deckDir, split: false, changed: false, help: [`${deckDir} is already one deck.html`] };
  }
  const built = buildSplitDeck(deckDir);
  const taken = takeSnapshot(deckDir, {
    trigger: "join",
    summary: `Before joining ${built.slides} slide files back into one deck.html`,
    skipIfUnchanged: true,
  });
  unsplitDeck(deckDir);
  return {
    deck: deckDir,
    split: false,
    slides: built.slides,
    deck_html: built.deck,
    snapshot: snapshotId(taken),
    help: [`deck.html is the source again; \`${DECK_COMMAND} split ${deckDir}\` splits it again`],
  };
}

/** `deck build <deck> [--present] [--force]`: deck.html and deck.review.html from the slide files. */
export async function runBuild(args) {
  const { positional, switches } = parseArgs(args, {
    booleans: ["present", "force", "motion", "no-motion", "animations", "no-animations"],
  });
  if (!positional[0]) {
    throw new AxiError("build needs a deck", "VALIDATION_ERROR", [`Run \`${DECK_COMMAND} build <deck>\``]);
  }
  const deckDir = deckDirFor(positional[0]);
  if (!isSplitDeck(deckDir)) {
    throw new AxiError(`${deckDir} is one deck.html, so there is nothing to build`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} review ${deckDir}\` for the review file, or \`${DECK_COMMAND} split ${deckDir}\` first`,
    ]);
  }
  let snapshot = null;
  if (switches.force && deckHtmlEditedSinceBuild(deckDir)) {
    snapshot = snapshotId(
      takeSnapshot(deckDir, { trigger: "build", summary: "Before a forced build replaced direct deck.html edits" }),
    );
  }
  // Chart.js follows the slide files, which are the source.
  const chartJs = syncSplitDeckCharts(deckDir);
  const built = buildSplitDeck(deckDir, { force: Boolean(switches.force), review: "always" });
  // Before present, which inlines the theme's files.
  const theme = topUpTheme(deckDir, built.html);
  const present = switches.present
    ? await runPresent([
        deckDir,
        ...(switches.motion || switches.animations ? ["--motion"] : []),
        ...(switches["no-motion"] || switches["no-animations"] ? ["--no-motion"] : []),
      ])
    : null;
  return {
    deck: built.deck,
    slides: built.slides,
    review: built.review ?? reviewPathFor(built.deck),
    ...(present
      ? { present: present.present, ...(present.warnings?.length ? { warnings: present.warnings } : {}) }
      : {}),
    ...(built.orphans ? { orphans: built.orphans } : {}),
    ...(chartJs ? { chart_js: chartJs } : {}),
    ...themeTopUpFields(theme),
    ...(snapshot ? { snapshot } : {}),
  };
}
