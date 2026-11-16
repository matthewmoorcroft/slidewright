// `deck snapshot`, `deck snapshots`, `deck restore` and `deck diff` (docs/versioning.md).
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "./args.js";
import { deckDirFor } from "./deck-config.js";
import { CLI_BIN, DECK_COMMAND } from "./identity.js";
import {
  INDEX_MD,
  compareSnapshots,
  describeSince,
  displayTime,
  importBackups,
  listSnapshots,
  restoreSnapshot,
  snapshotsDir,
  takeSnapshot,
} from "./snapshots.js";

function row(entry) {
  return {
    id: entry.id,
    when: displayTime(entry.created_at),
    trigger: entry.trigger,
    round: entry.round ?? "",
    slides: entry.slide_count ?? "",
    summary: entry.summary ?? "",
    since_previous: describeSince(entry.since_previous),
    ...(entry.exists === false ? { folder: "removed" } : {}),
  };
}

export async function runSnapshot(args) {
  const { positional, flags } = parseArgs(args, { values: ["label", "note"] });
  const deckDir = deckDirFor(positional[0]);
  const label = (flags.label ?? flags.note ?? "").trim();
  const taken = takeSnapshot(deckDir, { trigger: "manual", summary: label || "Manual snapshot", label });
  return {
    snapshot: taken.id,
    path: taken.path,
    slides: taken.entry?.slide_count,
    since_previous: describeSince(taken.entry?.since_previous),
    files_linked: taken.linked,
    files_copied: taken.copied,
    index: path.join(snapshotsDir(deckDir), INDEX_MD),
  };
}

export async function runSnapshots(args) {
  if (args[0] === "import") return runImport(args.slice(1));
  const { positional } = parseArgs(args);
  const deckDir = deckDirFor(positional[0]);
  const { snapshots, notes, unreadable } = listSnapshots(deckDir);
  return {
    deck: deckDir,
    count: snapshots.length,
    snapshots: snapshots.map(row),
    // Notes, such as exports, took no snapshot; they are here to show when they happened.
    ...(notes.length
      ? {
          notes: notes.map((note) => ({
            when: displayTime(note.created_at),
            what: note.trigger,
            summary: note.summary,
          })),
        }
      : {}),
    ...(unreadable ? { unreadable_index_lines: unreadable } : {}),
    index: path.join(snapshotsDir(deckDir), INDEX_MD),
    help: snapshots.length
      ? [
          `Restore one with \`${DECK_COMMAND} restore ${deckDir} <id>\` (the current deck is snapshotted first)`,
          `Compare one with the current deck with \`${DECK_COMMAND} diff ${deckDir} <id>\``,
        ]
      : [`Take one with \`${DECK_COMMAND} snapshot ${deckDir} --label "…"\``],
  };
}

async function runImport(args) {
  const { positional } = parseArgs(args);
  const deckDir = deckDirFor(positional[0]);
  const { imported, skipped, log } = importBackups(deckDir);
  return {
    deck: deckDir,
    imported: imported.map((entry) => ({
      id: entry.id,
      from: entry.source,
      when: displayTime(entry.created_at),
      time_from: entry.time_from === "name" ? "file name" : "modified time",
      slides: entry.slide_count,
      summary: entry.summary,
    })),
    already_imported: skipped.length,
    backups_log: log ?? "none",
    note: "The backup files were left where they are, unchanged.",
    index: path.join(snapshotsDir(deckDir), INDEX_MD),
  };
}

export async function runRestore(args) {
  const { positional } = parseArgs(args);
  if (positional.length < 2) {
    throw new AxiError("restore needs a deck and a snapshot", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} restore <deck> <snapshot>\`; \`${DECK_COMMAND} snapshots <deck>\` lists them`,
    ]);
  }
  const deckDir = deckDirFor(positional[0]);
  const result = restoreSnapshot(deckDir, positional[1]);
  return {
    ...result,
    next_step: `Undo this with \`${DECK_COMMAND} restore ${deckDir} ${result.before_restore}\`.${
      result.review_rebuilt ? ` An open ${CLI_BIN} review reloads by itself.` : ""
    }`,
  };
}

export async function runDiff(args) {
  const { positional } = parseArgs(args);
  if (positional.length < 2) {
    throw new AxiError("diff needs a deck and a snapshot", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} diff <deck> <a> [<b>]\`; <b> defaults to the current deck, and either may be \`current\``,
    ]);
  }
  const deckDir = deckDirFor(positional[0]);
  return compareSnapshots(deckDir, positional[1], positional[2] ?? "current");
}
