import { readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { resolveAfter, resolveSlideRefs } from "./apply.js";
import { parseArgs } from "./args.js";
import { DECK_HTML, deckDirFor, deckHtmlFor, resolveDeckDesign } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { buildEditPrompt, buildGenerationPrompt, EDIT_OPERATIONS } from "./prompt-modules.js";
import { isSplitDeck, readDeckSource, readSplitSource, slideFileTable } from "./slide-files.js";
import { deckSlideHashes } from "./slide-hash.js";

async function readTextSource(source) {
  if (source === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  return readFileSync(source, "utf8");
}

export async function runPrompt(args) {
  const [mode, ...rest] = args;
  if (mode === "generate") {
    const { positional, flags } = parseArgs(rest, { values: ["brief"] });
    const design = resolveDeckDesign(deckDirFor(positional[0]));
    return buildGenerationPrompt(design, { brief: flags.brief ? await readTextSource(flags.brief) : "" });
  }
  if (mode === "edit") {
    const { positional, flags } = parseArgs(rest, {
      values: ["op", "slides", "after", "instruction", "instruction-file"],
    });
    const op = String(flags.op || "").toUpperCase();
    if (!EDIT_OPERATIONS.includes(op)) {
      throw new AxiError(`prompt edit needs --op ${EDIT_OPERATIONS.join("|")}`, "VALIDATION_ERROR", [
        "Delete, reorder and duplicate are structural: edit deck.html directly, then run renumber",
      ]);
    }
    if (op !== "ADD" && !flags.slides) throw new AxiError(`${op} needs --slides`, "VALIDATION_ERROR");
    const deckDir = deckDirFor(positional[0]);
    const design = resolveDeckDesign(deckDir);
    const instruction = flags["instruction-file"]
      ? await readTextSource(flags["instruction-file"])
      : flags.instruction || "";
    const deckHtml = readDeckSource(deckDir);
    const ids = deckSlideHashes(deckHtml).map((slide) => slide.slide_id);
    return buildEditPrompt(design, {
      op,
      slides: flags.slides ? resolveSlideRefs(flags.slides, ids) : [],
      after: resolveAfter(flags.after, ids),
      deckHtml,
      instruction,
      ...(isSplitDeck(deckDir) ? { slideFiles: splitContext(deckDir) } : {}),
    });
  }
  throw new AxiError("prompt needs generate or edit", "VALIDATION_ERROR", [
    `Run \`${DECK_COMMAND} prompt generate <deck> [--brief <file>]\``,
    `Run \`${DECK_COMMAND} prompt edit <deck> --op EDIT|ADD|EXPAND [--slides 2-3] [--after N] [--instruction "…"]\``,
  ]);
}

/** What a split deck's edit prompt shows per slide: its files and the base hash to quote. */
function splitContext(deckDir) {
  const source = readSplitSource(deckDir);
  return new Map(
    slideFileTable(deckDir).map((row) => [
      row.id,
      { ...row, unit: source.units.get(row.id), css: source.css.get(row.id), notes: source.notes.get(row.id) },
    ]),
  );
}

export function runHash(args) {
  const { positional } = parseArgs(args);
  const deck = deckHtmlFor(positional[0]);
  const dir = path.dirname(deck);
  if (path.basename(deck) === DECK_HTML && isSplitDeck(dir)) {
    // `base` is the slide file's hash, the value `deck apply --base` checks before it writes.
    const files = new Map(slideFileTable(dir).map((row) => [row.id, row]));
    return {
      deck,
      split: true,
      slides: deckSlideHashes(readDeckSource(dir)).map((slide) => {
        const file = files.get(String(slide.slide_id));
        return { ...slide, file: file?.file ?? null, base: file?.base ?? null };
      }),
    };
  }
  return { deck, slides: deckSlideHashes(readFileSync(deck, "utf8")) };
}
