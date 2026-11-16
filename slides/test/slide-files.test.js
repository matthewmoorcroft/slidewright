// One file per slide: split, build and join, the per-slide write path (locks, --base, only the
// changed files), the direct-edit path, History, and the round plan for parallel sub-agents.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { runApplyOps } from "../src/apply-ops.js";
import { runApply } from "../src/apply.js";
import { CHART_JS_URL } from "../src/charts.js";
import { runPrompt } from "../src/generation-commands.js";
import { runPresent } from "../src/present.js";
import { runReview } from "../src/review.js";
import { checkRound, partitionSlides, planRound } from "../src/round-plan.js";
import {
  LOCKS_DIR,
  SLIDES_DIR,
  acquireLock,
  commitSplitDeck,
  assembleSplitDeck,
  fileHash,
  notesMarkdownToHtml,
  readSplitSource,
  slideFileFor,
  splitDeckHtml,
} from "../src/slide-files.js";
import { runBuild, runJoin, runSplit } from "../src/split-commands.js";
import { listSnapshots, restoreSnapshot, takeSnapshot } from "../src/snapshots.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "slides-state-"));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(ROOT, "bin", "slidewright.js");

// Shaped like the captain's hand-built decks: global styles in <head>, comments and per-slide
// <style> blocks before slides, a stray element between two slides, a chart script after its
// slide (and Chart.js in the head, which the build keeps in step with the slides), and shared
// style blocks after the last slide.
const DECK = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Streaming</title>
<style>
body { display: flex; flex-direction: column; gap: 32px; }
.slide { width: 1280px; height: 720px; }
.speaker-notes { display: none; }
</style>
<script src="${CHART_JS_URL}"></script>
</head>
<body class="deck">
<!-- ===== COVER ===== -->
<!-- title slide -->
<div class="slide slide-cover" id="slide-1" data-slide-index="1"><h1>Streaming in practice</h1></div>

<!-- ===== SLIDE 2 ===== -->
<style>
#slide-2 .grid { display: grid; gap: 24px; }
</style>
<div class="slide slide-content" id="slide-2" data-slide-index="2"><h2>Data streaming is hard</h2><div class="grid"><p>Late data</p><p>State</p></div></div>
<div class="foot">stray footer between slides</div>
<style>#slide-3 h2 { color: var(--accent); }</style>
<div class="slide slide-content" id="slide-3" data-slide-index="3"><h2>Throughput — é</h2><canvas id="c-3-1"></canvas>
<div class="speaker-notes"><p>Say the number.</p></div></div>
<script data-slide-scripts>
// Canvas: c-3-1
(function () { var el = document.getElementById("c-3-1"); if (!el) return; })();
</script>
<div class="slide slide-section" id="slide-4" data-slide-index="4"><h2>Section: operations</h2></div>
<!-- trailing notes -->
<style>
#slide-2 .grid, #slide-4 h2 { letter-spacing: 0; }
</style>
</body></html>
`;

const IDS = ["aaaa0001", "bbbb0002", "cccc0003", "dddd0004", "eeee0005", "ffff0006", "abcd0007", "abcd0008"];

function ids(list = IDS) {
  let i = 0;
  return () => list[i++];
}

function deckDir(html = DECK) {
  const dir = mkdtempSync(path.join(tmpdir(), "slide-files-"));
  writeFileSync(path.join(dir, "deck.html"), html);
  return dir;
}

function splitDir(html = DECK) {
  const dir = deckDir(html);
  runSplit([dir]);
  return dir;
}

const read = (file) => readFileSync(file, "utf8");
const order = (dir) => JSON.parse(read(path.join(dir, "deck.json"))).slides.map((entry) => entry.id);
const unitFile = (dir, n) => slideFileFor(dir, order(dir)[n - 1]);

function titles(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .map((el) => `${$(el).attr("id")}:${$(el).find("h1,h2").first().text()}`);
}

function withoutIds(html) {
  return html.replace(/ data-slide-id="[0-9a-f]{8}"/g, "");
}

/** Each slide file's bytes, so a test can prove which files a command wrote. */
function snapshotFiles(dir) {
  return new Map(order(dir).map((id) => [id, read(slideFileFor(dir, id))]));
}

// ----- split, build, join -----

test("splitting cuts the deck at byte offsets and assembles back to the same bytes", () => {
  const split = splitDeckHtml(DECK, { random: ids() });
  assert.equal(split.stamped, 4);
  assert.equal(withoutIds(split.html), DECK, "only data-slide-id attributes were added");
  assert.deepEqual(
    split.units.map((unit) => unit.id),
    ["aaaa0001", "bbbb0002", "cccc0003", "dddd0004"],
  );
  const [cover, second, third, fourth] = split.units.map((unit) => unit.html);
  assert.match(cover, /^<!-- ===== COVER ===== -->/, "comments just before the first slide go with it");
  assert.match(second, /^<!-- ===== SLIDE 2 ===== -->\n<style>\n#slide-2/);
  assert.match(third, /^<div class="foot">/, "a stray element between slides goes with the next slide");
  assert.match(third, /<\/script>\n$/, "a slide's chart script stays with it");
  assert.match(fourth, /<\/div>$/);
  assert.match(split.shell, /<body class="deck">\n<!-- deck:slides -->\n<!-- trailing notes -->/);
});

test("deck split snapshots first, writes one file per slide, and builds deck.html back byte for byte", async () => {
  const dir = deckDir();
  const out = runSplit([dir]);
  assert.equal(out.slides, 4);
  assert.equal(out.round_trip, "exact");
  assert.equal(withoutIds(read(path.join(dir, "deck.html"))), DECK);
  const files = readdirSync(path.join(dir, SLIDES_DIR)).sort();
  assert.deepEqual(files.filter((name) => name.endsWith(".html")).length, 5, "four slides and the shell");
  assert.ok(files.includes("_shell.html"));
  const [snapshot] = listSnapshots(dir).snapshots;
  assert.equal(snapshot.trigger, "split");
  assert.equal(
    read(path.join(dir, "snapshots", snapshot.id, "deck.html")),
    DECK,
    "the snapshot holds the deck as it was",
  );

  const built = await runBuild([dir]);
  assert.equal(withoutIds(read(built.deck)), DECK, "an unedited split deck builds to its original bytes");
  assert.ok(existsSync(path.join(dir, "deck.review.html")));
  assert.equal(runSplit([dir]).changed, false, "splitting again changes nothing");
});

test("deck join goes back to one deck.html, and only split ever converts a deck", async () => {
  const single = deckDir();
  await runReview([single]);
  assert.equal(existsSync(path.join(single, SLIDES_DIR)), false, "review never splits a deck");
  assert.equal(existsSync(path.join(single, "deck.json")), false);

  const dir = splitDir();
  writeFileSync(slideFileFor(dir, order(dir)[0], ".notes.md"), "- Welcome the room");
  const before = assembleSplitDeck(readSplitSource(dir));
  const out = runJoin([dir]);
  assert.equal(out.split, false);
  assert.equal(existsSync(path.join(dir, SLIDES_DIR)), false);
  assert.equal(JSON.parse(read(path.join(dir, "deck.json"))).slides, undefined);
  assert.equal(read(path.join(dir, "deck.html")), before, "the joined deck is the build, notes included");
  assert.match(read(path.join(dir, "deck.html")), /data-slide-notes="aaaa0001"|<li>Welcome the room<\/li>/);
  assert.equal(listSnapshots(dir).snapshots[0].trigger, "join");
  // Split again: the ids come back from deck.html.
  runSplit([dir]);
  assert.equal(order(dir).length, 4);
});

test("the build numbers slides in deck.json order without rewriting the slide files", async () => {
  const dir = splitDir();
  const files = snapshotFiles(dir);
  const ids = order(dir);
  const config = JSON.parse(read(path.join(dir, "deck.json")));
  config.slides = [ids[0], ids[2], ids[1], ids[3]].map((id) => ({ id }));
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify(config));
  await runBuild([dir]);
  const html = read(path.join(dir, "deck.html"));
  assert.deepEqual(titles(html), [
    "slide-1:Streaming in practice",
    "slide-2:Throughput — é",
    "slide-3:Data streaming is hard",
    "slide-4:Section: operations",
  ]);
  assert.match(html, /#slide-3 \.grid \{ display: grid/, "a slide's own style follows its new number");
  assert.match(html, /<style>#slide-2 h2 \{ color/);
  assert.match(html, /#slide-3 \.grid, #slide-4 h2 \{ letter-spacing/, "a shared block after the slides is remapped");
  assert.deepEqual(snapshotFiles(dir), files, "no slide file was rewritten");
});

test("a slide's .css goes before it and its .notes.md after it, escaped, in every build", async () => {
  const dir = splitDir();
  const id = order(dir)[1];
  writeFileSync(slideFileFor(dir, id, ".css"), `[data-slide-id="${id}"] h2 { color: red; }`);
  writeFileSync(slideFileFor(dir, id, ".notes.md"), "- Late data is **normal**\n- <script>alert(1)</script>");
  await runBuild([dir]);
  const html = read(path.join(dir, "deck.html"));
  assert.match(html, new RegExp(`<style data-slide-css="${id}">\\n\\[data-slide-id="${id}"\\] h2`));
  assert.match(
    html,
    /<li>Late data is <strong>normal<\/strong><\/li><li>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/li>/,
  );
  const review = read(path.join(dir, "deck.review.html"));
  assert.match(
    review,
    /class="ls-notes"[^>]*><summary>Speaker notes<\/summary><div class="ls-notes-body"><ul><li>Late data/,
  );
  const present = await runPresent([dir], { fetch: async () => new Response("", { status: 404 }) });
  assert.equal(present.speaker_notes, 2, "Present reads the notes file and the inline notes");
});

test("notes Markdown renders lists, paragraphs and inline marks", () => {
  assert.equal(
    notesMarkdownToHtml("Open with the story.\n\n1. Ask who runs *Kafka*\n2. Show `readStream`"),
    "<p>Open with the story.</p>\n<ol><li>Ask who runs <em>Kafka</em></li><li>Show <code>readStream</code></li></ol>",
  );
});

test("build refuses to overwrite a deck.html edited by hand, and --force snapshots it first", async () => {
  const dir = splitDir();
  const deckPath = path.join(dir, "deck.html");
  writeFileSync(deckPath, read(deckPath).replace("Data streaming is hard", "Edited in deck.html"));
  await assert.rejects(() => runBuild([dir]), /edited directly since the last build/);
  const forced = await runBuild([dir, "--force"]);
  assert.ok(forced.snapshot);
  assert.match(read(path.join(dir, "snapshots", forced.snapshot, "deck.html")), /Edited in deck.html/);
  assert.doesNotMatch(read(deckPath), /Edited in deck.html/);

  // Or take the edit into the slide files with split.
  writeFileSync(deckPath, read(deckPath).replace("Data streaming is hard", "Taken in"));
  runSplit([dir]);
  assert.match(read(unitFile(dir, 2)), /Taken in/);
});

// ----- the per-slide write path -----

async function fragmentFile(dir, html) {
  const file = path.join(dir, `fragment-${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(file, html);
  return file;
}

test("apply EDIT writes only the edited slide's file and checks --base", async () => {
  const dir = splitDir();
  const files = snapshotFiles(dir);
  const target = order(dir)[1];
  const base = fileHash(read(slideFileFor(dir, target)));
  const from = await fragmentFile(
    dir,
    `<style>#slide-2 h2 { color: blue; }</style>\n<div class="slide slide-content"><h2>Streaming is hard, but solved</h2></div>`,
  );
  const out = await runApply([dir, "--op", "EDIT", "--slides", target, "--base", base, "--from", from]);
  assert.deepEqual(out.files.written, [target]);
  assert.equal(out.unchanged_verified, 3);
  for (const [id, bytes] of files) {
    if (id !== target) assert.equal(read(slideFileFor(dir, id)), bytes, `slide ${id} untouched`);
  }
  assert.match(read(slideFileFor(dir, target)), /data-slide-id="bbbb|Streaming is hard, but solved/);
  assert.match(read(path.join(dir, "deck.html")), /Streaming is hard, but solved/, "the build ran");

  // The same base again: the slide changed since it was read, so the edit is refused.
  const again = await fragmentFile(dir, `<div class="slide slide-content"><h2>Stale edit</h2></div>`);
  await assert.rejects(
    () => runApply([dir, "--op", "EDIT", "--slides", target, "--base", base, "--from", again]),
    (/** @type {any} */ error) => error.code === "CONFLICT" && /changed since you read it/.test(error.message),
  );
  assert.doesNotMatch(read(slideFileFor(dir, target)), /Stale edit/);
  // Even an edit that would change nothing is refused on a stale base.
  const same = await fragmentFile(dir, read(slideFileFor(dir, target)));
  await assert.rejects(
    () => runApply([dir, "--op", "EDIT", "--slides", target, "--base", base, "--from", same]),
    (/** @type {any} */ error) => error.code === "CONFLICT",
  );
});

test("apply ADD after a slide id creates one file and changes only the order", async () => {
  const dir = splitDir();
  const files = snapshotFiles(dir);
  const anchor = order(dir)[1];
  const from = await fragmentFile(dir, `<div class="slide slide-content"><h2>A new slide</h2></div>`);
  const out = await runApply([dir, "--op", "ADD", "--after", anchor, "--no-build", "--from", from]);
  assert.equal(out.files.created.length, 1);
  assert.deepEqual(out.files.written, []);
  assert.equal(out.built, false);
  const now = order(dir);
  assert.equal(now.length, 5);
  assert.equal(now[2], out.files.created[0]);
  assert.deepEqual(snapshotFiles(dir).size, 5);
  for (const [id, bytes] of files) assert.equal(read(slideFileFor(dir, id)), bytes);
  await runBuild([dir]);
  assert.deepEqual(
    titles(read(path.join(dir, "deck.html"))).map((t) => t.split(":")[0]),
    ["slide-1", "slide-2", "slide-3", "slide-4", "slide-5"],
  );
});

test("a commit refuses a slide changed after it was read, and retries only an order change", () => {
  const dir = splitDir();
  const [first, second, third] = order(dir);
  const base = readSplitSource(dir);
  const html = assembleSplitDeck(base, { form: "edit" }).replace("Data streaming is hard", "Mine");

  // Someone else writes the same slide first: refused, not overwritten.
  writeFileSync(slideFileFor(dir, second), read(slideFileFor(dir, second)).replace("Late data", "Theirs"));
  assert.throws(
    () => commitSplitDeck(dir, base, html),
    (/** @type {any} */ error) => error.code === "CONFLICT" && !error.retryable,
  );
  assert.match(read(slideFileFor(dir, second)), /Theirs/);

  // Someone else edits a different slide: both edits land.
  const base2 = readSplitSource(dir);
  const mine = assembleSplitDeck(base2, { form: "edit" }).replace("Streaming in practice", "Cover edit");
  writeFileSync(slideFileFor(dir, third), read(slideFileFor(dir, third)).replace("Throughput", "Their throughput"));
  const done = commitSplitDeck(dir, base2, mine);
  assert.deepEqual(done.written, [first]);
  assert.match(read(slideFileFor(dir, first)), /Cover edit/);
  assert.match(read(slideFileFor(dir, third)), /Their throughput/);

  // A structural change on a stale order is refused as retryable.
  const base3 = readSplitSource(dir);
  const dropped = cheerio.load(assembleSplitDeck(base3, { form: "edit" }));
  dropped(`.slide[data-slide-id="${third}"]`).remove();
  const config = JSON.parse(read(path.join(dir, "deck.json")));
  config.slides.reverse();
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify(config));
  assert.throws(
    () => commitSplitDeck(dir, base3, dropped.html()),
    (/** @type {any} */ error) => error.code === "CONFLICT" && error.retryable,
  );
});

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ code, out }));
  });
}

test("four agents applying edits and inserts to different slides at once never clash", async () => {
  const bodies = Array.from(
    { length: 12 },
    (_, i) =>
      `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}"><h2>Slide ${i + 1}</h2></div>`,
  );
  const dir = splitDir(
    `<!DOCTYPE html><html><head><title>t</title></head><body class="deck">\n${bodies.join("\n")}\n</body></html>\n`,
  );
  const ids = order(dir);
  const jobs = [];
  for (let agent = 0; agent < 4; agent++) {
    const edit = ids[agent * 3];
    const base = fileHash(read(slideFileFor(dir, edit)));
    const editFrom = await fragmentFile(
      dir,
      `<div class="slide slide-content"><h2>Edited by agent ${agent}</h2></div>`,
    );
    const addFrom = await fragmentFile(dir, `<div class="slide slide-content"><h2>Added by agent ${agent}</h2></div>`);
    jobs.push(
      (async () => {
        const one = await runCli([
          "deck",
          "apply",
          dir,
          "--op",
          "EDIT",
          "--slides",
          edit,
          "--base",
          base,
          "--no-build",
          "--no-snapshot",
          "--from",
          editFrom,
        ]);
        const two = await runCli([
          "deck",
          "apply",
          dir,
          "--op",
          "ADD",
          "--after",
          ids[agent * 3 + 1],
          "--no-build",
          "--no-snapshot",
          "--from",
          addFrom,
        ]);
        return [one, two];
      })(),
    );
  }
  const results = (await Promise.all(jobs)).flat();
  for (const result of results) assert.equal(result.code, 0, result.out);
  await runBuild([dir]);
  const html = read(path.join(dir, "deck.html"));
  const got = titles(html);
  assert.equal(got.length, 16);
  for (let agent = 0; agent < 4; agent++) {
    assert.ok(got.includes(`slide-${agent * 4 + 1}:Edited by agent ${agent}`), got.join("\n"));
    assert.ok(got.includes(`slide-${agent * 4 + 3}:Added by agent ${agent}`), got.join("\n"));
  }
  assert.equal(readdirSync(path.join(dir, LOCKS_DIR)).filter((name) => name.endsWith(".lock")).length, 0);
});

test("a lock held by a live process makes a writer wait and then refuse; a dead one is taken over", () => {
  const dir = splitDir();
  const release = acquireLock(dir, "deck");
  assert.throws(
    () => acquireLock(dir, "deck", { waitMs: 50 }),
    (/** @type {any} */ error) => error.code === "CONFLICT",
  );
  release();
  writeFileSync(path.join(dir, LOCKS_DIR, "deck.lock"), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
  acquireLock(dir, "deck", { waitMs: 50 })();
});

// ----- direct edits from the Edit page -----

function writeRound(dir, prompts, extra = {}) {
  mkdirSync(path.join(dir, ".rounds"), { recursive: true });
  writeFileSync(
    path.join(dir, ".rounds", "0001.json"),
    JSON.stringify({ round: "0001", state: "delivered", prompts, ...extra }),
  );
}

test("apply-ops on a split deck writes text edits to the slide's file and moves through deck.json", async () => {
  const dir = splitDir();
  const [a, b, c, d] = order(dir);
  writeFileSync(slideFileFor(dir, c, ".css"), `[data-slide-id="${c}"] h2 { color: red; }`);
  await runReview([dir]);
  const review = read(path.join(dir, "deck.review.html"));
  assert.match(review, new RegExp(`data-node-id="n-${b}-1"`));
  const before = snapshotFiles(dir);
  writeRound(dir, [
    {
      target: {
        type: "slide-text-edit",
        slide_id: b,
        node: `n-${b}-1`,
        before: "Data streaming is hard",
        after: "Streaming is easy",
      },
    },
    { target: { type: "slide-op", op: "move", slide_id: d, after: a } },
    { target: { type: "slide-op", op: "duplicate", slide_id: c } },
    { target: { type: "slide-op", op: "delete", slide_id: a } },
  ]);
  const out = runApplyOps([dir, "1"]);
  assert.equal(out.skipped.length, 0, JSON.stringify(out.skipped));
  const copy = out.applied.find((entry) => entry.new_slide_id).new_slide_id;
  assert.deepEqual(order(dir), [d, b, c, copy]);
  assert.match(read(slideFileFor(dir, b)), /Streaming is easy/);
  assert.equal(existsSync(slideFileFor(dir, a)), false, "a deleted slide's file is removed (its snapshot keeps it)");
  assert.equal(
    read(slideFileFor(dir, copy, ".css")),
    `[data-slide-id="${copy}"] h2 { color: red; }`,
    "a copy gets its own CSS",
  );
  assert.deepEqual(out.files.created, [copy]);
  assert.ok(out.files.written.includes(b));
  assert.equal(read(slideFileFor(dir, c)).includes('id="slide-3"'), true, "renumbered after the move");
  assert.ok(before.size === 4);
  assert.deepEqual(titles(read(path.join(dir, "deck.html"))), [
    "slide-1:Section: operations",
    "slide-2:Streaming is easy",
    "slide-3:Throughput — é",
    "slide-4:Throughput — é",
  ]);
});

// ----- History -----

test("snapshots hold the slide files but never the locks, and restore brings slides/ back whole", () => {
  const dir = splitDir();
  const first = order(dir)[0];
  const taken = takeSnapshot(dir, { trigger: "manual", summary: "Split and clean" });
  assert.ok(taken.entry.files.some((file) => file.path === `slides/${first}.html`));
  assert.ok(!taken.entry.files.some((file) => file.path.startsWith(LOCKS_DIR)));
  writeFileSync(slideFileFor(dir, first), read(slideFileFor(dir, first)).replace("Streaming in practice", "Changed"));
  writeFileSync(slideFileFor(dir, "12345678"), '<div class="slide"></div>');
  restoreSnapshot(dir, taken.id);
  assert.match(read(slideFileFor(dir, first)), /Streaming in practice/);
  assert.equal(existsSync(slideFileFor(dir, "12345678")), false, "slides/ is restored as a whole");

  // Restoring the snapshot taken before the split makes the deck one deck.html again.
  const beforeSplit = listSnapshots(dir).snapshots.find((entry) => entry.trigger === "split");
  restoreSnapshot(dir, beforeSplit.id);
  assert.equal(existsSync(path.join(dir, SLIDES_DIR)), false);
  assert.equal(read(path.join(dir, "deck.html")), DECK);
});

// ----- the prompt pack and round planning -----

test("prompt edit on a split deck shows the slide file and the apply command with --base", async () => {
  const dir = splitDir();
  const id = order(dir)[2];
  const text = await runPrompt(["edit", dir, "--op", "EDIT", "--slides", "3", "--instruction", "Tighten"]);
  const base = fileHash(read(slideFileFor(dir, id)));
  assert.match(text, /SLIDE FILES \(this deck is split/);
  assert.match(text, new RegExp(`slides/${id}\\.html \\(base ${base}\\)`));
  assert.match(text, new RegExp(`--slides ${id} --base ${base}`));
  assert.match(
    text,
    /<slide-context>\n<div class="foot">[^]*<style>#slide-3 h2[^]*<\/script>\n<\/slide-context>/,
    "the context is the whole slide file",
  );
});

test("slides are partitioned into contiguous runs with balanced comment counts", () => {
  const slides = [3, 1, 1, 1, 2, 2, 1, 1].map((weight, i) => ({ id: `s${i}`, weight }));
  const runs = partitionSlides(slides, 4);
  assert.equal(runs.length, 4);
  assert.deepEqual(
    runs.flat().map((slide) => slide.id),
    slides.map((slide) => slide.id),
    "disjoint and in order",
  );
  const loads = runs.map((run) => run.reduce((sum, slide) => sum + slide.weight, 0));
  assert.ok(Math.max(...loads) <= 4, loads.join(","));
  assert.equal(partitionSlides(slides.slice(0, 2), 4).length, 2, "never more groups than slides");
});

test("round plan groups comments by slide into disjoint packs, and round check guards the scope", () => {
  const bodies = Array.from(
    { length: 10 },
    (_, i) =>
      `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}"><h2>Slide ${i + 1}</h2></div>`,
  );
  const dir = splitDir(
    `<!DOCTYPE html><html><head><title>t</title></head><body class="deck">\n${bodies.join("\n")}\n</body></html>\n`,
  );
  const ids = order(dir);
  const prompts = [
    ...[1, 1, 2, 4, 5, 7, 8, 8, 9, 10].map((n, i) => ({
      prompt: `Comment ${i + 1}`,
      selector: `#slide-${n} h2`,
      text: `Slide ${n}`,
      slide: { id: `slide-${n}`, index: n, slide_id: ids[n - 1] },
    })),
    { prompt: "Add a slide on cost", slide: { addAfter: 3 } },
    { prompt: "Use British spelling everywhere" },
    { prompt: "Direct edit", target: { type: "slide-op", op: "skip", slide_id: ids[5] } },
  ];
  writeRound(dir, prompts, { slide_ids: ids });
  assert.throws(() => planRound(dir, "1"), /direct edit\(s\) not applied yet/);
  runApplyOps([dir, "1"]);

  const { plan, groupList } = planRound(dir, "1", { groups: 4 });
  assert.equal(plan.groups.length, 4);
  const owned = plan.groups.flatMap((group) => group.slides.map((slide) => slide.id));
  assert.equal(new Set(owned).size, owned.length, "no slide is in two groups");
  assert.deepEqual(
    plan.groups.flatMap((group) => group.items).sort((x, y) => x - y),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.deepEqual(plan.lead, [{ n: 12 }], "a comment on no slide stays with the lead");
  const addGroup = plan.groups.find((group) => group.items.includes(11));
  assert.ok(
    addGroup.slides.some((slide) => slide.id === ids[2]),
    "an add bar goes to the group owning the slide before it",
  );
  const pack = read(groupList[0].pack);
  assert.match(pack, /TASK: round 0001, group 1 of 4/);
  assert.match(pack, new RegExp(`slides/${ids[0]}\\.html \\(base ${plan.groups[0].slides[0].base}\\)`));
  assert.match(pack, /DESIGN PACK PRECEDENCE/);
  assert.match(pack, /\[n=1\] slide 1/);
  assert.doesNotMatch(pack, /Comment 10/, "a pack holds only its group's comments");

  // A sub-agent edits its own slide: fine. Someone edits a slide no group owns: a violation.
  const mine = plan.groups[0].slides[0].id;
  writeFileSync(slideFileFor(dir, mine), read(slideFileFor(dir, mine)).replace("Slide 1", "Slide one"));
  assert.equal(checkRound(dir, "1").ok, true);
  assert.deepEqual(checkRound(dir, "1").groups[0].changed, [mine]);
  const unowned = ids[5];
  writeFileSync(slideFileFor(dir, unowned), read(slideFileFor(dir, unowned)).replace("Slide 6", "Oops"));
  const checked = checkRound(dir, "1");
  assert.equal(checked.ok, false);
  assert.equal(checked.violations[0].slide_id, unowned);
});

test("round plan refuses a single-file deck", () => {
  const dir = deckDir();
  writeRound(dir, [{ prompt: "x" }]);
  assert.throws(
    () => planRound(dir, "1"),
    (/** @type {any} */ error) => /one deck.html/.test(error.message) && /deck split/.test(error.suggestions[0]),
  );
});

// ----- the captain's deck (opt-in) -----

const REAL_DECK = process.env.SLIDEWRIGHT_ROUNDTRIP_DECK;
test(
  "the real deck splits and builds back byte for byte (SLIDEWRIGHT_ROUNDTRIP_DECK)",
  { skip: REAL_DECK ? false : "set SLIDEWRIGHT_ROUNDTRIP_DECK to a deck folder; it is copied first" },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "roundtrip-"));
    cpSync(path.join(/** @type {string} */ (REAL_DECK), "deck.html"), path.join(dir, "deck.html"));
    const original = read(path.join(dir, "deck.html"));
    const out = runSplit([dir]);
    assert.equal(out.round_trip, "exact");
    const html = read(path.join(dir, "deck.html"));
    assert.equal(withoutIds(html), original, "split then build is the original plus data-slide-id");
    const $a = cheerio.load(original);
    const $b = cheerio.load(withoutIds(assembleSplitDeck(readSplitSource(dir))));
    assert.equal($b.html(), $a.html(), "the parsed DOM is the same");
    await runBuild([dir]);
    assert.equal(read(path.join(dir, "deck.html")), html);
    assert.ok(statSync(path.join(dir, "deck.review.html")).size > 0);
    assert.equal(withoutIds(read(path.join(dir, "deck.html"))), original);
  },
);
