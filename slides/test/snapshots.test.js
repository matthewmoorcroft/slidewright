import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { encode } from "@toon-format/toon";

import { runApply } from "../src/apply.js";
import { runDurablePoll } from "../src/poll.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import {
  INDEX_JSONL,
  INDEX_MD,
  backupTime,
  compareSnapshots,
  diffSlides,
  importBackups,
  listSnapshots,
  parseBackupsLog,
  readSnapshotIndex,
  resolveSnapshot,
  restoreSnapshot,
  summarizeRound,
  takeSnapshot,
} from "../src/snapshots.js";

const CLI = fileURLToPath(new URL("../../bin/slidewright.js", import.meta.url));

function slide(n, body) {
  return `<div class="slide slide-content" id="slide-${n}" data-slide-index="${n}"><h2>${body}</h2></div>`;
}

function deckHtml(bodies) {
  return `<!doctype html><html><head><link rel="stylesheet" href="theme/theme.css"></head><body class="deck">\n${bodies
    .map((body, i) => slide(i + 1, body))
    .join("\n")}\n</body></html>`;
}

/** A deck folder with slides, a theme, an asset, derived files and a hand-made backup. */
function deckFolder(bodies = ["One", "Two", "Three"]) {
  const dir = mkdtempSync(path.join(tmpdir(), "snapshots-"));
  writeFileSync(path.join(dir, "deck.html"), deckHtml(bodies));
  writeFileSync(path.join(dir, "deck.json"), `${JSON.stringify({ title: "Snap deck" })}\n`);
  mkdirSync(path.join(dir, "theme"));
  writeFileSync(path.join(dir, "theme", "theme.css"), ".slide{color:red}");
  writeFileSync(path.join(dir, "theme", "theme.json"), "{}");
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "assets", "logo.svg"), "<svg></svg>");
  writeFileSync(path.join(dir, "deck.review.html"), "derived");
  writeFileSync(path.join(dir, "deck.present.html"), "derived");
  mkdirSync(path.join(dir, ".rounds"));
  writeFileSync(path.join(dir, ".rounds", "0001.toon"), "raw");
  return dir;
}

function clock(start = new Date(2026, 8, 27, 13, 51, 2)) {
  let at = start.getTime();
  return () => {
    const now = new Date(at);
    at += 60_000;
    return now;
  };
}

test("a snapshot is a full copy of the deck folder, indexed in index.jsonl and INDEX.md", () => {
  const dir = deckFolder();
  const taken = takeSnapshot(dir, { trigger: "manual", summary: "First cut", label: "First cut", now: clock() });
  assert.equal(taken.id, "20260927-135102-manual");
  const folder = path.join(dir, "snapshots", taken.id);
  assert.deepEqual(readdirSync(folder).sort(), ["assets", "deck.html", "deck.json", "theme"]);
  assert.equal(readFileSync(path.join(folder, "deck.html"), "utf8"), readFileSync(path.join(dir, "deck.html"), "utf8"));
  assert.ok(existsSync(path.join(folder, "theme", "theme.css")));

  const { entries } = readSnapshotIndex(dir);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].summary, "First cut");
  assert.equal(entries[0].slide_count, 3);
  assert.equal(entries[0].since_previous, null);
  assert.deepEqual(
    entries[0].slides.map((entry) => entry.title),
    ["One", "Two", "Three"],
  );
  const index = readFileSync(path.join(dir, "snapshots", INDEX_MD), "utf8");
  assert.match(index, /\| 27 Sep 13:51 \| `20260927-135102-manual` \| First cut \| 3 \| First snapshot \|/);
});

test("unchanged files are hard-linked between snapshots, and the live deck is never linked", () => {
  const dir = deckFolder();
  const now = clock();
  const first = takeSnapshot(dir, { trigger: "manual", summary: "a", now });
  writeFileSync(path.join(dir, "deck.html"), deckHtml(["One", "Two changed", "Three", "Four"]));
  const second = takeSnapshot(dir, { trigger: "manual", summary: "b", now });
  const inode = (id, rel) => statSync(path.join(dir, "snapshots", id, rel)).ino;
  assert.equal(inode(first.id, "assets/logo.svg"), inode(second.id, "assets/logo.svg"));
  assert.equal(inode(first.id, "theme/theme.css"), inode(second.id, "theme/theme.css"));
  assert.notEqual(inode(first.id, "deck.html"), inode(second.id, "deck.html"));
  assert.equal(statSync(path.join(dir, "deck.html")).nlink, 1);
  assert.equal(statSync(path.join(dir, "assets", "logo.svg")).nlink, 1);
  assert.ok(second.linked >= 3);
  assert.deepEqual(second.entry.since_previous, { changed: [2], added: [4], removed: [], moved: [] });
});

test("skipIfUnchanged skips a snapshot of a deck identical to the latest one", () => {
  const dir = deckFolder();
  const now = clock();
  const first = takeSnapshot(dir, { trigger: "apply", summary: "a", now });
  const again = takeSnapshot(dir, { trigger: "apply", summary: "b", skipIfUnchanged: true, now });
  assert.deepEqual(again, { skipped: true, unchanged_since: first.id });
  assert.equal(readSnapshotIndex(dir).entries.length, 1);
});

test("diffSlides reports changed, added, removed and moved slides by content hash", () => {
  const records = (hashes) => hashes.map((hash) => ({ hash }));
  assert.deepEqual(diffSlides(records(["a", "b", "c", "d"]), records(["a", "B", "c", "d", "e"])), {
    changed: [{ a: 2, b: 2 }],
    added: [5],
    removed: [],
    moved: [],
    unchanged: 3,
  });
  assert.deepEqual(diffSlides(records(["a", "b", "c", "d"]), records(["a", "c", "d"])).removed, [2]);
  const moved = diffSlides(records(["a", "b", "c", "d"]), records(["b", "c", "d", "a"]));
  assert.deepEqual(moved.moved, [{ a: 1, b: 4 }]);
  assert.deepEqual([moved.changed, moved.added, moved.removed], [[], [], []]);
});

test("renumbering alone never reads as a change in a comparison", () => {
  const dir = deckFolder(["One", "Two"]);
  takeSnapshot(dir, { trigger: "manual", summary: "a", now: clock() });
  writeFileSync(
    path.join(dir, "deck.html"),
    readFileSync(path.join(dir, "deck.html"), "utf8").replaceAll("slide-1", "slide-9").replaceAll('"1"', '"9"'),
  );
  const diff = compareSnapshots(dir, "latest");
  assert.equal(diff.summary, "No slide changes");
  assert.equal(diff.unchanged, 2);
});

test("restore snapshots the current deck first, copies the snapshot back and keeps every snapshot", () => {
  const dir = deckFolder(["One", "Two"]);
  const now = clock();
  const original = takeSnapshot(dir, { trigger: "manual", summary: "original", now });
  writeFileSync(path.join(dir, "deck.html"), deckHtml(["One", "Two edited", "Three"]));
  writeFileSync(path.join(dir, "theme", "theme.css"), ".slide{color:blue}");
  writeFileSync(path.join(dir, "theme", "extra.css"), "stale");
  writeFileSync(path.join(dir, "notes.md"), "kept");
  writeFileSync(path.join(dir, "deck.review.html"), "old review");

  const restored = restoreSnapshot(dir, original.id, { now });
  assert.equal(restored.restored, original.id);
  assert.match(restored.before_restore, /-before-restore$/);
  assert.equal(restored.slides, 2);
  assert.equal(restored.review_rebuilt, true);
  assert.equal(readFileSync(path.join(dir, "deck.html"), "utf8"), deckHtml(["One", "Two"]));
  assert.equal(readFileSync(path.join(dir, "theme", "theme.css"), "utf8"), ".slide{color:red}");
  assert.ok(!existsSync(path.join(dir, "theme", "extra.css")), "theme/ is restored as a whole");
  assert.equal(readFileSync(path.join(dir, "notes.md"), "utf8"), "kept");
  assert.match(readFileSync(path.join(dir, "deck.review.html"), "utf8"), /ls-add-slide/);
  // A restored file is a copy, never a link into the history.
  assert.equal(statSync(path.join(dir, "deck.html")).nlink, 1);

  const before = path.join(dir, "snapshots", restored.before_restore, "deck.html");
  assert.equal(readFileSync(before, "utf8"), deckHtml(["One", "Two edited", "Three"]));
  assert.equal(listSnapshots(dir).snapshots.length, 2);

  // Restoring the before-restore snapshot undoes the restore.
  restoreSnapshot(dir, restored.before_restore, { now });
  assert.equal(readFileSync(path.join(dir, "deck.html"), "utf8"), deckHtml(["One", "Two edited", "Three"]));
  assert.equal(listSnapshots(dir).snapshots.length, 3);
  assert.ok(existsSync(path.join(dir, "snapshots", original.id, "deck.html")));
});

test("a snapshot is named by its full id, a unique prefix or latest", () => {
  const dir = deckFolder();
  const now = clock();
  const a = takeSnapshot(dir, { trigger: "manual", summary: "a", now });
  const b = takeSnapshot(dir, { trigger: "manual", summary: "b", now });
  assert.equal(resolveSnapshot(dir, a.id).id, a.id);
  assert.equal(resolveSnapshot(dir, "20260927-1352").id, b.id);
  assert.equal(resolveSnapshot(dir, "latest").id, b.id);
  assert.throws(() => resolveSnapshot(dir, "2026"), /matches 2 snapshots/);
  assert.throws(() => resolveSnapshot(dir, "nope"), /No snapshot matches/);
});

test("summarizeRound names the round, its comment count and the slides it touches", () => {
  const prompts = [
    { slide: { index: 2 } },
    { slide: { index: 3 } },
    { slide: { index: 41 } },
    { slide: { addAfter: 4 } },
  ];
  assert.equal(summarizeRound({ round: "0007", prompts }), "Before round 7: 4 comments on slides 2-3, 41");
  assert.equal(summarizeRound({ round: "0001", prompts: [{}] }), "Before round 1: 1 comment");
});

test("BACKUPS.md table rows and plain lines give each backup its summary", () => {
  const log = parseBackupsLog(`| Backup file | Taken | Round it preceded | What that round changed |
|---|---|---|---|
| \`deck.pre-live-edit-backup-20260925-1517.html\` | 25 Sep 15:17 | Round 1 | Restructured the section |
- deck.prefix-backup.html: Deck prefix change
`);
  assert.equal(log.get("deck.pre-live-edit-backup-20260925-1517.html"), "Round 1: Restructured the section");
  assert.equal(log.get("deck.prefix-backup.html"), "Deck prefix change");
  const stamped = backupTime("deck.pre-obsmap-backup-20260923-161109.html", new Date(0));
  assert.equal(stamped.from, "name");
  assert.equal(stamped.date.getTime(), new Date(2026, 8, 23, 16, 11, 9).getTime());
  assert.equal(backupTime("deck.prefix-backup.html", new Date(5)).from, "mtime");
});

test("import adopts hand-made backups without touching them, and running it again adds nothing", () => {
  const dir = deckFolder(["Now"]);
  const files = {
    "deck.pre-live-edit-backup-20260925-1517.html": deckHtml(["Old", "Older"]),
    "deck.pre-punchlist-backup-20260923-112940.html": deckHtml(["Oldest"]),
    "deck.prefix-backup.html": deckHtml(["Prefix"]),
  };
  for (const [name, html] of Object.entries(files)) writeFileSync(path.join(dir, name), html);
  const mtime = new Date(2026, 8, 21, 11, 17, 0);
  utimesSync(path.join(dir, "deck.prefix-backup.html"), mtime, mtime);
  writeFileSync(
    path.join(dir, "BACKUPS.md"),
    "| `deck.pre-live-edit-backup-20260925-1517.html` | 25 Sep 15:17 | Round 1 | Restructured the section |\n",
  );

  const result = importBackups(dir, { now: clock(new Date(2026, 8, 28, 9, 0, 0)) });
  assert.deepEqual(
    result.imported.map((entry) => [entry.id, entry.source, entry.summary]),
    [
      ["20260921-111700-imported", "deck.prefix-backup.html", "Hand-made backup (prefix)"],
      [
        "20260923-112940-imported",
        "deck.pre-punchlist-backup-20260923-112940.html",
        "Hand-made backup (pre-punchlist)",
      ],
      ["20260925-151700-imported", "deck.pre-live-edit-backup-20260925-1517.html", "Round 1: Restructured the section"],
    ],
  );
  for (const [name, html] of Object.entries(files)) {
    assert.equal(readFileSync(path.join(dir, name), "utf8"), html, `${name} is left as it was`);
  }
  assert.equal(
    readFileSync(path.join(dir, "snapshots", "20260925-151700-imported", "deck.html"), "utf8"),
    files["deck.pre-live-edit-backup-20260925-1517.html"],
  );
  assert.deepEqual(result.imported[2].since_previous, { changed: [1], added: [2], removed: [], moved: [] });

  const again = importBackups(dir);
  assert.equal(again.imported.length, 0);
  assert.equal(again.skipped.length, 3);
  assert.equal(readSnapshotIndex(dir).entries.length, 3);
  // A later snapshot of the deck itself leaves hand-made backups out; they are imported instead.
  const taken = takeSnapshot(dir, { trigger: "manual", summary: "now" });
  assert.ok(!taken.entry.files.some((file) => file.path.includes("backup")));
  assert.ok(!taken.entry.files.some((file) => file.path.startsWith(".rounds") || file.path.endsWith(".review.html")));
  assert.match(readFileSync(path.join(dir, "snapshots", INDEX_MD), "utf8"), /Round 1: Restructured the section/);
});

test("an unreadable index line is skipped, never fatal", () => {
  const dir = deckFolder();
  takeSnapshot(dir, { trigger: "manual", summary: "a", now: clock() });
  writeFileSync(
    path.join(dir, "snapshots", INDEX_JSONL),
    `${readFileSync(path.join(dir, "snapshots", INDEX_JSONL), "utf8")}{not json\n`,
  );
  const { snapshots, unreadable } = listSnapshots(dir);
  assert.equal(snapshots.length, 1);
  assert.equal(unreadable, 1);
});

test("apply snapshots the deck before rewriting deck.html, and only when it changed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "snapshots-apply-"));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Apply"]);
  await runReview([deckDir]);
  const before = readFileSync(path.join(deckDir, "deck.html"), "utf8");
  const fragment = path.join(dir, "edit.html");
  writeFileSync(fragment, '<div class="slide slide-content"><h2>Edited</h2></div>');
  const first = await runApply([deckDir, "--op", "EDIT", "--slides", "1", "--from", fragment]);
  assert.match(first.snapshot, /-apply$/);
  assert.equal(readFileSync(path.join(deckDir, "snapshots", first.snapshot, "deck.html"), "utf8"), before);
  assert.equal(readSnapshotIndex(deckDir).entries[0].summary, "Before apply EDIT of slide 1");

  const second = await runApply([deckDir, "--op", "EDIT", "--slides", "1", "--from", fragment]);
  assert.notEqual(second.snapshot, first.snapshot);
  await assert.rejects(runApply([deckDir, "--op", "EDIT", "--slides", "9", "--from", fragment]), /no slide 9/);
  assert.equal(readSnapshotIndex(deckDir).entries.length, 2, "a refused apply takes no snapshot");
});

const quiet = { sleep: async () => {}, isPollAlive: () => false, log: () => {} };

test("poll snapshots the deck before handing a round to the agent", async () => {
  const dir = deckFolder(["One", "Two"]);
  rmSync(path.join(dir, ".rounds"), { recursive: true });
  writeFileSync(path.join(dir, "deck.review.html"), deckHtml(["One", "Two"]));
  const text = encode({
    session: { file: path.join(dir, "deck.review.html"), status: "feedback" },
    prompts: [
      { prompt: "Shorter", selector: "#slide-1 h2", tag: "h2", text: "One" },
      { prompt: "Bigger", selector: "#slide-2 h2", tag: "h2", text: "Two" },
    ],
    next_step: "Apply.",
  });
  const spawnPoll = (_args, fd) => {
    writeSync(fd, text);
    return { pid: 1, kill: () => {}, done: Promise.resolve({ code: 0, signal: null }) };
  };
  const round = await runDurablePoll({ deckDir: dir, spawnPoll, now: clock(), ...quiet });
  assert.equal(round.round, "0001");
  assert.match(round.snapshot, /-round-0001$/);
  const [entry] = readSnapshotIndex(dir).entries;
  assert.equal(entry.trigger, "round");
  assert.equal(entry.round, "0001");
  assert.equal(entry.summary, "Before round 1: 2 comments on slides 1-2");
  assert.equal(JSON.parse(readFileSync(path.join(dir, ".rounds", "0001.json"), "utf8")).snapshot, entry.id);
});

function runCli(args) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "deck-cli-"));
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: stateDir, LAVISH_AXI_TELEMETRY: "0" },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test("deck snapshot, snapshots, diff, restore and snapshots import work from the CLI", () => {
  const dir = deckFolder(["One", "Two"]);
  writeFileSync(path.join(dir, "deck.pre-live-edit-backup-20260925-1517.html"), deckHtml(["Old"]));
  assert.match(runCli(["deck", "snapshot", dir, "--label", "Sent to the customer"]), /snapshot: \d{8}-\d{6}-manual/);
  writeFileSync(path.join(dir, "deck.html"), deckHtml(["One", "Two, edited"]));
  const diff = runCli(["deck", "diff", dir, "latest"]);
  assert.match(diff, /summary: 1 slide changed/);
  assert.match(diff, /changed\[1\]\{a,b,title\}:\n\s+2,2,"Two, edited"/);
  assert.match(runCli(["deck", "snapshots", "import", dir]), /imported\[1\]/);
  const listed = runCli(["deck", "snapshots", dir]);
  assert.match(listed, /count: 2/);
  assert.match(listed, /Sent to the customer/);
  const id = /(\d{8}-\d{6}-manual)/.exec(listed)?.[1];
  assert.match(runCli(["deck", "restore", dir, String(id)]), /before_restore: \d{8}-\d{6}-before-restore/);
  assert.equal(readFileSync(path.join(dir, "deck.html"), "utf8"), deckHtml(["One", "Two"]));
  assert.match(runCli(["deck", "--help"]), /snapshots import <deck>/);
});
