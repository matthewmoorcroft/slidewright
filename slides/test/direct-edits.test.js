// Direct edits: stable slide ids, the review build's slide toolbar and text-unit stamps, the
// deterministic `deck apply-ops`, and how `deck poll` hands direct edits to the agent.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { encode } from "@toon-format/toon";
import * as cheerio from "cheerio";

import { applyDirectEdits, runApplyOps, sanitizeInlineHtml } from "../src/apply-ops.js";
import { applyOperation } from "../src/apply.js";
import { ROUNDS_DIR, runDurablePoll } from "../src/poll.js";
import { buildReviewHtml, runReview } from "../src/review.js";
import { deckSlideHashes } from "../src/slide-hash.js";
import { stampSlideIds, textUnits, unitText } from "../src/slide-ids.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "slides-state-"));

const IDS = ["aaaa0001", "bbbb0002", "cccc0003", "dddd0004", "eeee0005", "ffff0006", "abcd0007", "abcd0008"];

/** A deterministic id source for tests. */
function ids(list = IDS) {
  let i = 0;
  return () => list[i++];
}

function deck(...bodies) {
  const slides = bodies
    .map((body, i) => `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}">${body}</div>`)
    .join("\n");
  return `<!DOCTYPE html><html><head><title>t</title></head><body class="deck">\n${slides}\n</body></html>`;
}

function stamped(...bodies) {
  return stampSlideIds(deck(...bodies), { random: ids() }).html;
}

function slides(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .map((el) => ({
      id: $(el).attr("data-slide-id"),
      dom: $(el).attr("id"),
      text: unitText(el),
      skip: $(el).is("[data-skip]"),
    }));
}

const item = (n, target) => ({ n, target });

// ----- identity -----

test("stamping gives every slide an 8-hex id, is idempotent and changes nothing visible", () => {
  const original = deck("<h2>One</h2>", "<h2>Two</h2>");
  const first = stampSlideIds(original, { random: ids() });
  assert.equal(first.stamped, 2);
  assert.deepEqual(
    slides(first.html).map((slide) => slide.id),
    ["aaaa0001", "bbbb0002"],
  );
  const again = stampSlideIds(first.html);
  assert.equal(again.stamped, 0);
  assert.equal(again.html, first.html, "a stamped deck is returned byte for byte");
  assert.deepEqual(
    deckSlideHashes(first.html).map((slide) => slide.hash),
    deckSlideHashes(original).map((slide) => slide.hash),
    "the stamp is not content",
  );
  const withoutStamps = first.html.replace(/ data-slide-id="[0-9a-f]{8}"/g, "");
  assert.equal(withoutStamps, cheerio.load(original).html(), "only the attribute was added");
});

test("a slide copied by hand with the same id gets a new one; the first keeps its id", () => {
  const html = deck("<h2>A</h2>", "<h2>B</h2>").replace(
    /data-slide-index="(\d)"/g,
    (whole) => `${whole} data-slide-id="aaaa0001"`,
  );
  const { html: out, stamped: count } = stampSlideIds(html, { random: ids(["aaaa0001", "cafe0001"]) });
  assert.equal(count, 1);
  assert.deepEqual(
    slides(out).map((slide) => slide.id),
    ["aaaa0001", "cafe0001"],
  );
});

test("an EDIT keeps the slide's id, ADD mints fresh ones, and a copied id never takes over a slide", () => {
  const html = stamped("<h2>A</h2>", "<h2>B</h2>");
  const edited = applyOperation(html, {
    op: "EDIT",
    slides: [2],
    fragment: '<div class="slide"><h2>B, rewritten</h2></div>',
  }).html;
  assert.deepEqual(
    slides(edited).map((slide) => slide.id),
    ["aaaa0001", "bbbb0002"],
  );
  const added = applyOperation(html, {
    op: "ADD",
    after: 0,
    fragment: '<div class="slide" data-slide-id="bbbb0002"><h2>New</h2></div>',
  }).html;
  const after = slides(added);
  assert.equal(after.length, 3);
  assert.equal(after[1].id, "aaaa0001");
  assert.equal(after[2].id, "bbbb0002", "the existing slide keeps its id");
  assert.match(after[0].id, /^[0-9a-f]{8}$/);
  assert.notEqual(after[0].id, "bbbb0002");
});

// ----- review build -----

test("the review build puts a toolbar before each slide and stamps text units", () => {
  const html = stamped(
    "<h2>Title</h2><p>Lead <strong>bold</strong> tail</p><ul><li>One</li><li>Two</li></ul>",
    "<h2>Next</h2>",
  );
  const $ = cheerio.load(buildReviewHtml(html));
  const tools = $(".ls-slide-tools");
  assert.equal(tools.length, 2);
  tools.each((_, el) => {
    assert.ok($(el).is("[data-lavish-action]"), "clicks on the toolbar never annotate");
    assert.ok($(el).next().is(".slide"), "the toolbar sits right before its slide");
    assert.equal($(el).attr("data-for"), $(el).next().attr("data-slide-id"));
  });
  const labels = tools
    .first()
    .find("button")
    .map((_, el) => $(el).text())
    .get();
  for (const label of [
    "Edit text",
    "Move up",
    "Move down",
    "Move after…",
    "Duplicate",
    "Skip in presenting",
    "Delete",
  ]) {
    assert.ok(labels.includes(label), `toolbar has ${label}`);
  }
  // Move after… lists the places and moves at once when one is picked: no Move confirmation button.
  assert.equal(tools.first().find(".ls-tools-move-list").length, 1, "the picker is a list of places");
  assert.equal(tools.first().find('[data-ls-op="move-confirm"]').length, 0, "picking a place needs no confirmation");
  assert.ok(tools.first().find('[data-ls-op="move-up"]').is("[disabled]"), "the first slide cannot move up");
  assert.ok(tools.last().find('[data-ls-op="move-down"]').is("[disabled]"), "the last slide cannot move down");
  assert.equal(tools.first().attr("data-title"), "Title");
  assert.deepEqual(
    $(".slide")
      .first()
      .find("[data-node-id]")
      .map((_, el) => `${$(el).attr("data-node-id")}=${unitText(el)}`)
      .get(),
    ["n-aaaa0001-1=Title", "n-aaaa0001-2=Lead bold tail", "n-aaaa0001-3=One", "n-aaaa0001-4=Two"],
  );
  assert.equal($("script[data-ls-review-runtime]").length, 1);
  assert.doesNotMatch($(".ls-slide-tools, #ls-edit-banner").text(), /lavish/i);
});

test("node k in the review build is node k of deck.html", () => {
  const html = stamped(
    '<div class="grid"><div><h3>A</h3><p>alpha</p></div><div><h3>B</h3><p>beta <em>x</em></p></div></div><svg><text>no</text></svg>',
  );
  const review = cheerio.load(buildReviewHtml(html));
  const source = cheerio.load(html);
  const reviewUnits = textUnits(review, review(".slide")[0]).map(unitText);
  const sourceUnits = textUnits(source, source(".slide")[0]).map(unitText);
  assert.deepEqual(reviewUnits, sourceUnits);
  assert.deepEqual(sourceUnits, ["A", "alpha", "B", "beta x"], "svg text is not an editable unit");
});

test("runReview stamps deck.html once so later reviews keep the same ids", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stamp-"));
  writeFileSync(path.join(dir, "deck.html"), deck("<h2>A</h2>", "<h2>B</h2>"));
  const first = await runReview([dir]);
  assert.equal(first.slide_ids_stamped, 2);
  const stampedDeck = readFileSync(path.join(dir, "deck.html"), "utf8");
  const second = await runReview([dir]);
  assert.equal(second.slide_ids_stamped, undefined);
  assert.equal(readFileSync(path.join(dir, "deck.html"), "utf8"), stampedDeck);
  const reviewIds = slides(readFileSync(first.review, "utf8")).map((slide) => slide.id);
  assert.deepEqual(
    reviewIds,
    slides(stampedDeck).map((slide) => slide.id),
  );
});

// ----- apply-ops -----

test("delete removes the slide, its own style and its chart script, and keeps a shared style", () => {
  const html = stampSlideIds(
    `<html><body class="deck">
<style>#slide-1 h2, #slide-2 h2 { color: red; }</style>
<div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2></div>
<style>#slide-2 .x { gap: 4px; }</style>
<div class="slide" id="slide-2" data-slide-index="2"><h2>B</h2><canvas id="c2"></canvas></div>
<script data-slide-scripts>// Canvas: c2
new Chart(document.getElementById("c2"));</script>
<div class="slide" id="slide-3" data-slide-index="3"><h2>C</h2></div>
</body></html>`,
    { random: ids() },
  ).html;
  const { html: out, report } = applyDirectEdits(html, [
    item(1, { type: "slide-op", op: "delete", slide_id: "bbbb0002" }),
  ]);
  assert.deepEqual(
    slides(out).map((slide) => `${slide.dom}:${slide.text}`),
    ["slide-1:A", "slide-2:C"],
  );
  assert.doesNotMatch(out, /gap: 4px/);
  assert.doesNotMatch(out, /Canvas: c2/);
  assert.match(out, /#slide-1 h2, #slide-2 h2/, "the shared block stays (renumber remaps it)");
  assert.equal(report.unchanged_verified, 2);
  assert.deepEqual(
    report.applied.map((entry) => entry.n),
    [1],
  );
});

test("duplicate inserts a copy after its source with a fresh id, its style and renamed canvases", () => {
  const html = stampSlideIds(
    `<html><body class="deck">
<div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2></div>
<style>#slide-2 .flow { gap: 8px; }</style>
<div class="slide" id="slide-2" data-slide-index="2"><h2>Chart</h2><canvas id="rev"></canvas></div>
<script data-slide-scripts>// Canvas: rev
new Chart(document.getElementById("rev"), {});</script>
<div class="slide" id="slide-3" data-slide-index="3"><h2>C</h2></div>
</body></html>`,
    { random: ids() },
  ).html;
  const { html: out, report } = applyDirectEdits(
    html,
    [item(1, { type: "slide-op", op: "duplicate", slide_id: "bbbb0002" })],
    { random: ids(["feed0001"]) },
  );
  const after = slides(out);
  assert.deepEqual(
    after.map((slide) => slide.id),
    ["aaaa0001", "bbbb0002", "feed0001", "cccc0003"],
  );
  assert.equal(report.applied[0].new_slide_id, "feed0001");
  assert.match(out, /<style>#slide-3 \.flow \{ gap: 8px; \}<\/style>\s*<div class="slide" id="slide-3"/);
  assert.match(out, /<canvas id="rev-feed0001">/);
  assert.match(out, /getElementById\("rev-feed0001"\)/);
  assert.match(out, /getElementById\("rev"\)/, "the original script is untouched");
  const $ = cheerio.load(out);
  const copy = $('.slide[data-slide-id="feed0001"]')[0];
  const copyScript = $('script[data-slide-scripts]:contains("rev-feed0001")')[0];
  const order = $("*").toArray();
  assert.ok(order.indexOf(copyScript) > order.indexOf(copy), "the copy's script runs after its canvas parses");
  assert.deepEqual(report.changed, [3]);
});

test("moves apply in queue order: up, down, after a slide and to the start, with styles travelling", () => {
  const html = stampSlideIds(
    `<html><body class="deck">
<div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2></div>
<div class="slide" id="slide-2" data-slide-index="2"><h2>B</h2></div>
<style>#slide-3 h2 { color: blue; }</style>
<div class="slide" id="slide-3" data-slide-index="3"><h2>C</h2></div>
<div class="slide" id="slide-4" data-slide-index="4"><h2>D</h2></div>
</body></html>`,
    { random: ids() },
  ).html;
  const order = (edits) =>
    slides(applyDirectEdits(html, edits).html)
      .map((slide) => slide.text)
      .join("");
  assert.equal(order([item(1, { type: "slide-op", op: "move", slide_id: "cccc0003", direction: "up" })]), "ACBD");
  assert.equal(order([item(1, { type: "slide-op", op: "move", slide_id: "aaaa0001", direction: "down" })]), "BACD");
  assert.equal(order([item(1, { type: "slide-op", op: "move", slide_id: "aaaa0001", after: "dddd0004" })]), "BCDA");
  assert.equal(order([item(1, { type: "slide-op", op: "move", slide_id: "dddd0004", after: null })]), "DABC");
  assert.equal(
    order([
      item(1, { type: "slide-op", op: "move", slide_id: "dddd0004", direction: "up" }),
      item(2, { type: "slide-op", op: "move", slide_id: "dddd0004", direction: "up" }),
    ]),
    "ADBC",
  );
  const { html: moved } = applyDirectEdits(html, [
    item(1, { type: "slide-op", op: "move", slide_id: "cccc0003", after: null }),
  ]);
  assert.match(
    moved,
    /<style>#slide-1 h2 \{ color: blue; \}<\/style>\s*<div class="slide" id="slide-1"[^>]*><h2>C<\/h2>/,
  );
  const { report } = applyDirectEdits(html, [
    item(1, { type: "slide-op", op: "move", slide_id: "aaaa0001", direction: "up" }),
  ]);
  assert.equal(report.skipped[0].reason, "the slide is already first");
});

test("skip in presenting sets and clears data-skip", () => {
  const html = stamped("<h2>A</h2>", "<h2>B</h2>");
  const { html: skipped, report } = applyDirectEdits(html, [
    item(1, { type: "slide-op", op: "skip", slide_id: "bbbb0002", skip: true }),
  ]);
  assert.deepEqual(
    slides(skipped).map((slide) => slide.skip),
    [false, true],
  );
  assert.deepEqual(report.changed, [2]);
  const { html: shown } = applyDirectEdits(skipped, [
    item(1, { type: "slide-op", op: "skip", slide_id: "bbbb0002", skip: false }),
  ]);
  assert.deepEqual(
    slides(shown).map((slide) => slide.skip),
    [false, false],
  );
});

test("play sets how a slide moves: still keeps its build, so Steps or Cycle brings it back", () => {
  const html = stamped('<h2>A</h2><p data-step="1">x</p>', '<h2>B</h2><p data-step="1" data-effect="fade">y</p>');
  const withHold = html.replace(
    'data-slide-id="bbbb0002"',
    'data-slide-id="bbbb0002" data-play-every="900" data-hold1="2"',
  );
  const { html: still, report } = applyDirectEdits(withHold, [
    item(1, { type: "slide-op", op: "play", slide_id: "bbbb0002", play: "still" }),
  ]);
  const $ = cheerio.load(still);
  const slide = $('.slide[data-slide-id="bbbb0002"]');
  assert.equal(slide.attr("data-play"), "still");
  assert.equal(slide.attr("data-play-every"), "900", "the build's timing stays");
  assert.equal(slide.find('[data-step="1"][data-effect="fade"]').length, 1, "the build stays");
  assert.deepEqual(report.changed, [2]);
  assert.equal(report.applied[0].edit, "motion off (still)");
  const { html: cycling, report: again } = applyDirectEdits(still, [
    item(1, { type: "slide-op", op: "play", slide_id: "bbbb0002", play: "cycle" }),
    item(2, { type: "slide-op", op: "play", slide_id: "aaaa0001", play: "loop" }),
  ]);
  assert.equal(cheerio.load(cycling)('.slide[data-slide-id="bbbb0002"]').attr("data-play"), "cycle");
  assert.equal(again.applied[0].edit, "play as a cycle");
  assert.deepEqual(
    again.skipped.map((entry) => entry.reason),
    ["play must be still, steps or cycle"],
  );
});

test("a text edit writes the new text into its node; line breaks become <br>", () => {
  const html = stamped("<h2>\n  Old title\n</h2><p>Body</p>", "<h2>Other</h2>");
  const { html: out, report } = applyDirectEdits(html, [
    item(1, {
      type: "slide-text-edit",
      slide_id: "aaaa0001",
      node: "n-aaaa0001-1",
      before: "Old title",
      after: "Event <Sources>",
    }),
    item(2, {
      type: "slide-text-edit",
      slide_id: "aaaa0001",
      node: "n-aaaa0001-2",
      before: "Body",
      after: "Line one\nLine two",
    }),
  ]);
  assert.match(out, /<h2>Event &lt;Sources&gt;<\/h2>/);
  assert.match(out, /<p>Line one<br>Line two<\/p>/);
  assert.equal(report.applied.length, 2);
  assert.equal(report.unchanged_verified, 1);
});

test("a rich text edit keeps inline markup and drops handlers and scripts", () => {
  const html = stamped("<p>Lead <strong>bold</strong> tail</p>");
  const { html: out } = applyDirectEdits(html, [
    item(1, {
      type: "slide-text-edit",
      slide_id: "aaaa0001",
      node: "n-aaaa0001-1",
      before: "Lead bold tail",
      after: "New lead bold end",
      after_html: 'New lead <strong onclick="x()">bold</strong> end<script>bad()</script>',
    }),
  ]);
  assert.match(out, /<p>New lead <strong>bold<\/strong> end<\/p>/);
  assert.equal(sanitizeInlineHtml('<div>a</div><a href="javascript:x">b</a>'), "a<a>b</a>");
});

test("a text edit whose text changed since the review build is skipped, and a moved node is found by its text", () => {
  const html = stamped("<h2>Title</h2><p>Body</p>");
  const { report } = applyDirectEdits(html, [
    item(1, {
      type: "slide-text-edit",
      slide_id: "aaaa0001",
      node: "n-aaaa0001-1",
      before: "Something else",
      after: "X",
    }),
  ]);
  assert.equal(report.skipped[0].reason, "the text changed since the review build");
  const { html: out, report: found } = applyDirectEdits(html, [
    item(1, { type: "slide-text-edit", slide_id: "aaaa0001", node: "n-aaaa0001-1", before: "Body", after: "New body" }),
  ]);
  assert.match(out, /<p>New body<\/p>/);
  assert.match(found.applied[0].note, /found by its text/);
});

test("an item for a slide deleted earlier in the round is skipped, not guessed", () => {
  const html = stamped("<h2>A</h2>", "<h2>B</h2>", "<h2>C</h2>");
  const { html: out, report } = applyDirectEdits(html, [
    item(1, { type: "slide-op", op: "delete", slide_id: "bbbb0002" }),
    item(2, { type: "slide-op", op: "move", slide_id: "aaaa0001", after: "bbbb0002" }),
    item(3, { type: "slide-text-edit", slide_id: "bbbb0002", node: "n-bbbb0002-1", before: "B", after: "Z" }),
  ]);
  assert.equal(
    slides(out)
      .map((slide) => slide.text)
      .join(""),
    "AC",
  );
  assert.deepEqual(
    report.skipped.map((entry) => [entry.n, entry.reason]),
    [
      [2, "the slide to move after (bbbb0002) is not in the deck"],
      [3, "the slide was deleted earlier in this round"],
    ],
  );
});

function roundDeck(prompts) {
  const dir = mkdtempSync(path.join(tmpdir(), "apply-ops-"));
  const html = stamped("<h2>A</h2>", "<h2>B</h2>", "<h2>C</h2>");
  writeFileSync(path.join(dir, "deck.html"), html);
  writeFileSync(path.join(dir, "deck.review.html"), buildReviewHtml(html));
  mkdirSync(path.join(dir, ROUNDS_DIR));
  const file = path.join(dir, ROUNDS_DIR, "0003.json");
  writeFileSync(file, JSON.stringify({ round: "0003", state: "delivered", prompts }));
  return { dir, file };
}

test("apply-ops applies a saved round's direct edits, rebuilds review, and refuses to repeat them", () => {
  const { dir, file } = roundDeck([
    {
      prompt: "Delete slide 1",
      selector: "#slide-1",
      target: { type: "slide-op", op: "delete", slide_id: "aaaa0001" },
    },
    { prompt: "Make this punchier", selector: "#slide-3 h2", slide: { id: "slide-3", index: 3, slide_id: "cccc0003" } },
    {
      prompt: 'Change text on slide 2: "B" → "Bee"',
      selector: "#slide-2",
      target: { type: "slide-text-edit", slide_id: "bbbb0002", node: "n-bbbb0002-1", before: "B", after: "Bee" },
    },
  ]);
  const dry = runApplyOps([dir, "3", "--dry-run"]);
  assert.equal(dry.dry_run, true);
  assert.match(readFileSync(path.join(dir, "deck.html"), "utf8"), /<h2>A<\/h2>/, "a dry run writes nothing");

  const out = runApplyOps([dir, "3"]);
  assert.deepEqual(
    out.applied.map((entry) => entry.n),
    [1, 3],
  );
  assert.deepEqual(out.remaining, [{ n: 2, slide_id: "cccc0003", slide_now: 2 }]);
  assert.equal(out.review_rebuilt, true);
  assert.match(out.next_step, /slide_id/);
  const deckNow = readFileSync(path.join(dir, "deck.html"), "utf8");
  assert.deepEqual(
    slides(deckNow).map((slide) => `${slide.dom}:${slide.text}`),
    ["slide-1:Bee", "slide-2:C"],
  );
  assert.match(readFileSync(path.join(dir, "deck.review.html"), "utf8"), /<h2 data-node-id="n-bbbb0002-1">Bee<\/h2>/);
  const record = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(record.direct_edits_applied.applied, [1, 3]);
  assert.throws(() => runApplyOps([dir, "0003"]), /were applied at/);
});

// ----- poll -----

test("apply-ops turns the deck's motion off or on in deck.json, alongside the round's slide edits", () => {
  const { dir, file } = roundDeck([
    {
      prompt: "Turn motion off for the whole deck",
      selector: "#ls-deck-motion",
      target: { type: "deck-op", op: "motion", enabled: false },
    },
    {
      prompt: "Keep slide 2 still (motion off)",
      selector: "#slide-2",
      target: { type: "slide-op", op: "play", play: "still", slide_id: "bbbb0002" },
    },
    { prompt: "Rewrite this", selector: "#slide-3 h2", target: { type: "deck-op", op: "spin" } },
  ]);
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify({ title: "T", motion: { play: "cycle" } }));
  const out = runApplyOps([dir, "3"]);
  assert.deepEqual(
    out.applied.map((/** @type {any} */ entry) => [entry.n, entry.edit]),
    [
      [1, "motion off for the deck (every slide still)"],
      [2, "motion off (still)"],
    ],
  );
  assert.deepEqual(
    out.skipped.map((/** @type {any} */ entry) => [entry.n, entry.reason]),
    [[3, "unknown deck operation spin"]],
  );
  const config = JSON.parse(readFileSync(path.join(dir, "deck.json"), "utf8"));
  assert.deepEqual(config.motion, { play: "cycle", enabled: false }, "the rest of motion stays");
  assert.match(
    readFileSync(path.join(dir, "deck.review.html"), "utf8"),
    /<html[^>]*class="[^"]*ls-deck-still/,
    "the review shows it",
  );
  assert.equal(JSON.parse(readFileSync(file, "utf8")).direct_edits_applied.applied.join(","), "1,2");
});

test("deck poll lists direct edits apart, grouped by slide, and points at apply-ops first", async () => {
  const { dir } = roundDeck([]);
  const review = path.join(dir, "deck.review.html");
  const raw = encode({
    session: { file: review, status: "feedback" },
    prompts: [
      {
        uid: "a",
        prompt: "Delete slide 2",
        selector: "#slide-2",
        tag: "div",
        text: "",
        target: { type: "slide-op", op: "delete", slide_id: "bbbb0002", slide_number: 2 },
      },
      { uid: "b", prompt: "Tighten this", selector: "#slide-1 h2", tag: "h2", text: "A" },
      {
        uid: "c",
        prompt: "Change text",
        selector: "#slide-2 h2",
        tag: "h2",
        text: "B",
        target: {
          type: "slide-text-edit",
          slide_id: "bbbb0002",
          slide_number: 2,
          node: "n-bbbb0002-1",
          before: "B",
          after: "Bee",
        },
      },
      {
        uid: "d",
        prompt: "Move up",
        selector: "#slide-3",
        tag: "div",
        text: "",
        target: { type: "slide-op", op: "move", slide_id: "cccc0003", slide_number: 3, direction: "up" },
      },
    ],
    next_step: "Apply the requested changes.",
  });
  const spawnPoll = (_args, fd) => {
    writeSync(fd, raw);
    return { pid: 1, kill: () => {}, done: Promise.resolve({ code: 0, signal: null }) };
  };
  const out = await runDurablePoll({
    deckDir: dir,
    spawnPoll,
    sleep: async () => {},
    isPollAlive: () => false,
    log: () => {},
  });
  assert.equal(out.received, 4);
  assert.equal(out.direct_edits.count, 3);
  assert.match(out.direct_edits.apply, /deck apply-ops .* 0001$/);
  assert.deepEqual(out.direct_edits.by_slide, [
    {
      slide_id: "bbbb0002",
      slide: 2,
      edits: [
        { n: 1, type: "slide-op", edit: "delete" },
        { n: 3, type: "slide-text-edit", edit: 'text "B" -> "Bee"' },
      ],
    },
    { slide_id: "cccc0003", slide: 3, edits: [{ n: 4, type: "slide-op", edit: "move up" }] },
  ]);
  assert.deepEqual(
    out.prompts.map((prompt) => prompt.n),
    [2],
    "only the prompts that need the model stay in prompts",
  );
  assert.match(out.next_step, /^Run `slidewright deck apply-ops .* 0001` first/);
  const keys = Object.keys(out);
  assert.ok(keys.indexOf("direct_edits") < keys.indexOf("prompts"));

  const applied = runApplyOps([dir, "1"]);
  assert.deepEqual(
    applied.applied.map((entry) => entry.n),
    [1, 4],
  );
  assert.deepEqual(
    applied.skipped.map((entry) => entry.n),
    [3],
  );
  assert.equal(
    slides(readFileSync(path.join(dir, "deck.html"), "utf8"))
      .map((slide) => slide.text)
      .join(""),
    "CA",
  );
});
