// `deck values` and `deck values refresh` (values.js describes bound values).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parse } from "parse5";

import { parseArgs } from "./args.js";
import { DECK_HTML, deckDirFor } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { buildReviewHtml, reviewPathFor } from "./review.js";
import {
  assembleSplitDeck,
  buildSplitDeck,
  commitSplitDeck,
  isRetryableConflict,
  isSplitDeck,
  readSplitSource,
} from "./slide-files.js";
import { takeSnapshot } from "./snapshots.js";
import { boundValues, invalid, readDeckValues, shownText, VALUE_ATTR, valueFindings } from "./values.js";

function escapeText(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The deck with each bound element's text set to its value, editing only the bytes between each
 * stale element's tags (parse5 source offsets), so every other byte stays as it was.
 * @param {string} html
 * @param {Map<string, string>} values
 * @returns {{ html: string, changed: Array<{ key: string, from: string, to: string }> }}
 */
export function refreshValues(html, values) {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const edits = [];
  const changed = [];
  const text = (node) =>
    (node.childNodes ?? []).map((child) => (child.nodeName === "#text" ? child.value : text(child))).join("");
  const visit = (node, inSlide) => {
    const classes = (node.attrs ?? []).find((attr) => attr.name === "class")?.value.split(/\s+/) ?? [];
    const slide = inSlide || classes.includes("slide");
    const key = (node.attrs ?? []).find((attr) => attr.name === VALUE_ATTR)?.value.trim();
    const location = node.sourceCodeLocation;
    if (slide && key !== undefined && values.has(key) && location?.startTag && location.endTag) {
      const elementChildren = (node.childNodes ?? []).some((child) => child.tagName);
      const want = values.get(key) ?? "";
      const shown = shownText(text(node));
      if (!elementChildren && shown !== shownText(want)) {
        edits.push({ start: location.startTag.endOffset, end: location.endTag.startOffset, text: escapeText(want) });
        changed.push({ key, from: shown, to: want });
      }
      return;
    }
    for (const child of node.childNodes ?? []) visit(child, slide);
    if (node.content) visit(node.content, slide);
  };
  visit(document, false);
  let out = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return { html: out, changed };
}

/**
 * `deck values <deck>` lists the values file, each key's value and where the slides use it, and
 * what is missing, out of date or unused. `deck values refresh <deck> [--dry-run]` rewrites the
 * bound elements that are out of date, after a snapshot: on a split deck only the slide files
 * that change (commitSplitDeck), else deck.html, and the review build when it exists.
 * @param {string[]} args
 * @returns {Record<string, any>}
 */
export function runValues(args) {
  const action = args[0] === "refresh" ? "refresh" : "list";
  const { positional, switches } = parseArgs(action === "refresh" ? args.slice(1) : args, {
    booleans: ["dry-run"],
  });
  const deckDir = deckDirFor(positional[0]);
  const { file, values } = readDeckValues(deckDir);
  if (!file) {
    throw invalid(`${deckDir} names no values file`, [
      `Add "values": "materials/values.json" to ${path.join(deckDir, "deck.json")}, a JSON object of values`,
      `Then bind a number on a slide as <span ${VALUE_ATTR}="cost.month">USD 1,250</span>`,
    ]);
  }
  const split = isSplitDeck(deckDir);
  const deckPath = path.join(deckDir, DECK_HTML);
  if (action === "list") {
    const html = split ? assembleSplitDeck(readSplitSource(deckDir)) : readFileSync(deckPath, "utf8");
    const bound = boundValues(html);
    const used = new Set(bound.map((entry) => entry.key));
    const problems = valueFindings(html, { file, values });
    return {
      deck: deckDir,
      file,
      values: [...values].map(([key, value]) => ({
        key,
        value,
        slides: [...new Set(bound.filter((entry) => entry.key === key).map((entry) => entry.slide))].join(" ") || "",
      })),
      bound: bound.length,
      ...(problems.length
        ? {
            problems: problems.map(({ slide, severity, message }) => ({ slide, severity, message })),
          }
        : {}),
      ...([...values.keys()].some((key) => !used.has(key))
        ? { unused: [...values.keys()].filter((key) => !used.has(key)) }
        : {}),
      help: [
        `Bind a value on a slide as <span ${VALUE_ATTR}="<key>">…</span>; \`${DECK_COMMAND} values refresh ${deckDir}\` brings every bound value up to date`,
      ],
    };
  }

  for (let attempt = 1; ; attempt++) {
    const source = split ? readSplitSource(deckDir) : null;
    const html = source ? assembleSplitDeck(source, { form: "edit" }) : readFileSync(deckPath, "utf8");
    const refreshed = refreshValues(html, values);
    const result = {
      deck: deckDir,
      file,
      refreshed: refreshed.changed.length,
      ...(refreshed.changed.length ? { changes: refreshed.changed } : {}),
      dry_run: Boolean(switches["dry-run"]),
    };
    if (switches["dry-run"] || refreshed.changed.length === 0) return result;
    const taken = takeSnapshot(deckDir, {
      trigger: "values",
      summary: `Before values refresh: ${refreshed.changed.length} value(s) from ${path.basename(file)}`,
      skipIfUnchanged: true,
    });
    const snapshot = taken.skipped ? taken.unchanged_since : taken.id;
    if (source) {
      try {
        const files = commitSplitDeck(deckDir, source, refreshed.html);
        buildSplitDeck(deckDir);
        return { ...result, snapshot, files: { written: files.written } };
      } catch (error) {
        if (isRetryableConflict(error) && attempt < 5) continue;
        throw error;
      }
    }
    writeFileSync(deckPath, refreshed.html);
    const reviewPath = reviewPathFor(deckPath);
    if (existsSync(reviewPath))
      writeFileSync(reviewPath, buildReviewHtml(refreshed.html, { deckDir: path.dirname(deckPath) }));
    return { ...result, snapshot };
  }
}
