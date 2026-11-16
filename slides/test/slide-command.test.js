// `deck slide delete|move|duplicate|skip`: one slide operation from the command line, through the
// same guarded path as the review toolbar's direct edits (`commitDirectEdits`).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { runMotion, runSlide } from "../src/apply-ops.js";
import { runNew } from "../src/scaffold.js";
import { runReview } from "../src/review.js";
import { readSplitSource } from "../src/slide-files.js";
import { listSnapshots } from "../src/snapshots.js";
import { runSplit } from "../src/split-commands.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "slide-cmd-state-"));

const IDS = ["a1a1a1a1", "b2b2b2b2", "c3c3c3c3", "d4d4d4d4"];

/** A deck of four slides with known ids; the third has its own scoped <style> and a chart. */
function deck() {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "slide-cmd-")), "deck");
  runNew([dir, "--title", "Slides"]);
  const slides = IDS.map((id, i) => {
    const own = i === 2 ? `<style>\n#slide-3 .big { font-size: 64px; }\n</style>\n` : "";
    return `${own}<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}" data-slide-id="${id}"><h2>Slide ${i + 1}</h2><p class="big">Body ${i + 1}</p></div>`;
  }).join("\n");
  const file = path.join(dir, "deck.html");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(/<div class="slide[\s\S]*<\/div>\s*(?=<\/body>)/, `${slides}\n`),
  );
  return dir;
}

function order(dir) {
  const $ = cheerio.load(readFileSync(path.join(dir, "deck.html"), "utf8"));
  return $(".slide")
    .toArray()
    .map((element) => $(element).attr("data-slide-id"));
}

test("slide delete removes one slide by number or id, with the style block that is its own", () => {
  const dir = deck();
  const result = runSlide(["delete", dir, "3"]);
  assert.equal(result.op, "delete");
  assert.equal(result.slide_id, IDS[2]);
  assert.deepEqual(order(dir), [IDS[0], IDS[1], IDS[3]]);
  const html = readFileSync(path.join(dir, "deck.html"), "utf8");
  assert.doesNotMatch(html, /font-size: 64px/, "the deleted slide's own style went with it");
  assert.ok(result.snapshot, "a snapshot was taken first, so the delete can be undone");
  assert.equal(listSnapshots(dir).snapshots[0]?.trigger, "slide", "newest first");

  runSlide(["delete", dir, IDS[0]]);
  assert.deepEqual(order(dir), [IDS[1], IDS[3]]);
});

test("slide move goes after a slide, to the start, up or down, and keeps the slide's own style", () => {
  const dir = deck();
  const moved = runSlide(["move", dir, "3", "--after", "4"]);
  assert.deepEqual(order(dir), [IDS[0], IDS[1], IDS[3], IDS[2]]);
  assert.equal(moved.slide_now, 4);
  const html = readFileSync(path.join(dir, "deck.html"), "utf8");
  assert.match(html, /#slide-4 \.big \{ font-size: 64px; \}/, "its style moved with it and was renumbered");

  runSlide(["move", dir, IDS[2], "--to-start"]);
  assert.deepEqual(order(dir), [IDS[2], IDS[0], IDS[1], IDS[3]]);
  runSlide(["move", dir, IDS[2], "--down"]);
  assert.deepEqual(order(dir), [IDS[0], IDS[2], IDS[1], IDS[3]]);
  runSlide(["move", dir, IDS[2], "--up"]);
  assert.deepEqual(order(dir), [IDS[2], IDS[0], IDS[1], IDS[3]]);
  assert.throws(() => runSlide(["move", dir, IDS[2], "--up"]), /already first/);
  assert.throws(() => runSlide(["move", dir, IDS[2]]), /--after <slide>, --to-start, --up or --down/);
});

test("slide duplicate puts a copy right after the slide, and skip marks it for presenting", () => {
  const dir = deck();
  const copy = runSlide(["duplicate", dir, "2"]);
  assert.match(copy.new_slide_id, /^[0-9a-f]{8}$/);
  assert.deepEqual(order(dir), [IDS[0], IDS[1], copy.new_slide_id, IDS[2], IDS[3]]);

  runSlide(["skip", dir, "2"]);
  const skipped = () =>
    cheerio
      .load(readFileSync(path.join(dir, "deck.html"), "utf8"))(`.slide[data-slide-id="${IDS[1]}"]`)
      .is("[data-skip]");
  assert.equal(skipped(), true);
  runSlide(["skip", dir, IDS[1], "--off"]);
  assert.equal(skipped(), false);
});

test("slide play sets a slide still, back to steps, or on a cycle", () => {
  const dir = deck();
  const playOf = () =>
    cheerio
      .load(readFileSync(path.join(dir, "deck.html"), "utf8"))(`.slide[data-slide-id="${IDS[1]}"]`)
      .attr("data-play");
  const result = runSlide(["play", dir, "2", "still"]);
  assert.equal(result.op, "play");
  assert.equal(playOf(), "still");
  runSlide(["play", dir, IDS[1], "cycle"]);
  assert.equal(playOf(), "cycle");
  assert.throws(() => runSlide(["play", dir, "2"]), /still, steps or cycle/);
  assert.throws(() => runSlide(["play", dir, "2", "fast"]), /still, steps or cycle/);
  assert.equal(playOf(), "cycle", "a refused play writes nothing");
});

test("slide refuses an unknown action or slide, and writes nothing", () => {
  const dir = deck();
  const before = readFileSync(path.join(dir, "deck.html"), "utf8");
  assert.throws(() => runSlide(["rename", dir, "1"]), /delete, move, duplicate, skip or play/);
  assert.throws(() => runSlide(["delete", dir, "9"]), /No slide 9/);
  assert.throws(() => runSlide(["move", dir, "1", "--after", "ffffffff"]), /not in the deck/);
  assert.equal(readFileSync(path.join(dir, "deck.html"), "utf8"), before);
});

test("on a split deck, slide writes only the files and order it changes", () => {
  const dir = deck();
  runSplit([dir]);
  const unit = (id) => path.join(dir, "slides", `${id}.html`);
  const untouched = readFileSync(unit(IDS[0]), "utf8");
  const result = runSlide(["delete", dir, IDS[1]]);
  assert.deepEqual(result.files.removed, [IDS[1]]);
  assert.equal(existsSync(unit(IDS[1])), false);
  assert.deepEqual(readSplitSource(dir).order, [IDS[0], IDS[2], IDS[3]]);
  assert.equal(readFileSync(unit(IDS[0]), "utf8"), untouched, "another slide's file is never rewritten");
  assert.deepEqual(order(dir), [IDS[0], IDS[2], IDS[3]], "deck.html was rebuilt");
});

test("a refused slide command leaves a fresh deck byte for byte as it was, with no snapshot", () => {
  // A new deck has no data-slide-id yet; a failed command must not stamp them.
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "slide-cmd-fresh-")), "deck");
  runNew([dir, "--title", "Fresh"]);
  const file = path.join(dir, "deck.html");
  const before = readFileSync(file);
  assert.doesNotMatch(before.toString("utf8"), /data-slide-id/);
  const attempts = [
    ["delete", dir, "99"],
    ["move", dir, "1", "--after", "99"],
    ["move", dir, "1", "--after", "ffffffff"],
    ["move", dir, "1", "--up"],
    ["rename", dir, "1"],
  ];
  for (const args of attempts) {
    assert.throws(
      () => runSlide(args),
      /No slide 99|not in the deck|already first|delete, move, duplicate, skip or play/,
      args.join(" "),
    );
    assert.ok(readFileSync(file).equals(before), `${args.join(" ")} wrote nothing`);
  }
  assert.equal(existsSync(path.join(dir, "snapshots")), false, "and took no snapshot");

  const done = runSlide(["skip", dir, "2"]);
  assert.ok(done.snapshot, "a command that applies snapshots first");
  const html = readFileSync(file, "utf8");
  assert.equal((html.match(/data-slide-id=/g) ?? []).length, 2, "the ids land with the operation");
  assert.match(
    html,
    new RegExp(`data-slide-id="${done.slide_id}"[^>]*data-skip|data-skip[^>]*data-slide-id="${done.slide_id}"`),
  );
  const snapshot = readFileSync(path.join(dir, "snapshots", done.snapshot, "deck.html"));
  assert.ok(snapshot.equals(before), "the snapshot holds the deck as it was before the command");
});

test("deck motion turns the deck's motion off and on, snapshotting first", () => {
  const dir = deck();
  const motion = () => JSON.parse(readFileSync(path.join(dir, "deck.json"), "utf8")).motion;
  const off = runMotion([dir, "off"]);
  assert.equal(off.motion, "off");
  assert.equal(off.changed, true);
  assert.ok(off.snapshot, "a snapshot was taken first, so the change can be undone");
  assert.equal(listSnapshots(dir).snapshots[0]?.trigger, "motion");
  assert.equal(motion().enabled, false);
  assert.equal(runMotion([dir, "off"]).changed, false, "already off");
  runMotion([dir, "on"]);
  assert.equal(motion().enabled, true);
  assert.throws(() => runMotion([dir, "maybe"]), /on or off/);
});

test("on a split deck, deck motion rebuilds the review with the deck's switch", async () => {
  const dir = deck();
  runSplit([dir]);
  await runReview([dir]);
  runMotion([dir, "off"]);
  assert.match(readFileSync(path.join(dir, "deck.review.html"), "utf8"), /<html[^>]*class="[^"]*ls-deck-still/);
  runMotion([dir, "on"]);
  assert.doesNotMatch(readFileSync(path.join(dir, "deck.review.html"), "utf8"), /<html[^>]*class="[^"]*ls-deck-still/);
});
