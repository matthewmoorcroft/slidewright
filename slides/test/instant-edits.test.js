// Instant edits from the Edit page: the toolbar's deterministic operations (move, delete,
// duplicate, skip, motion, text) apply when clicked, through the same guarded path as `deck
// apply-ops`, each one a version the reviewer can undo; only comments go to the agent.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { applyInstantEdits, lastInstantEdit, undoInstantEdit } from "../src/instant-edits.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import { listSnapshots } from "../src/snapshots.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "instant-state-"));

const IDS = ["a1a1a1a1", "b2b2b2b2", "c3c3c3c3"];

async function deck() {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "instant-")), "deck");
  runNew([dir, "--title", "Instant"]);
  const slides = IDS.map(
    (id, i) =>
      `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}" data-slide-id="${id}"><h2>Slide ${i + 1}</h2><p data-step="1">Body ${i + 1}</p></div>`,
  ).join("\n");
  const file = path.join(dir, "deck.html");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(/<div class="slide[\s\S]*<\/div>\s*(?=<\/body>)/, `${slides}\n`),
  );
  await runReview([dir]);
  return dir;
}

const order = (dir) =>
  cheerio
    .load(readFileSync(path.join(dir, "deck.html"), "utf8"))(".slide")
    .toArray()
    .map((element) => element.attribs["data-slide-id"]);

test("an instant edit applies at once, rebuilds the review, and is a version that Undo restores", async () => {
  const dir = await deck();
  const done = applyInstantEdits(dir, [{ type: "slide-op", op: "move", slide_id: IDS[1], direction: "up" }]);
  assert.equal(done.status, "applied");
  assert.deepEqual(order(dir), [IDS[1], IDS[0], IDS[2]]);
  assert.equal(done.summary, "slide 2: move up");
  assert.match(
    readFileSync(path.join(dir, "deck.review.html"), "utf8"),
    /data-for="b2b2b2b2"[\s\S]*data-for="a1a1a1a1"/,
  );
  const newest = listSnapshots(dir).snapshots[0];
  assert.equal(newest.trigger, "edit", "a snapshot of the deck as it was, before the edit");
  assert.equal(newest.id, done.snapshot);
  assert.deepEqual(lastInstantEdit(dir), {
    snapshot: done.snapshot,
    summary: "slide 2: move up",
    at: newest.created_at,
    undoable: true,
  });

  const undone = undoInstantEdit(dir, done.snapshot);
  assert.equal(undone.status, "undone");
  assert.deepEqual(order(dir), IDS);
  assert.equal(lastInstantEdit(dir), null, "an undone edit offers no second undo");
  assert.throws(() => undoInstantEdit(dir, done.snapshot), /only the latest change/);
});

test("every deterministic toolbar operation applies instantly, several at once as one version", async () => {
  const dir = await deck();
  const done = applyInstantEdits(dir, [
    { type: "slide-op", op: "play", play: "still", slide_id: IDS[0] },
    { type: "slide-op", op: "skip", skip: true, slide_id: IDS[1] },
    {
      type: "slide-text-edit",
      slide_id: IDS[2],
      node: `n-${IDS[2]}-1`,
      before: "Slide 3",
      after: "Third",
    },
    { type: "deck-op", op: "motion", enabled: false },
  ]);
  assert.equal(done.applied.length, 4);
  assert.equal(done.summary, "4 changes on slides 1, 2 and 3 and the deck");
  const $ = cheerio.load(readFileSync(path.join(dir, "deck.html"), "utf8"));
  assert.equal($(`[data-slide-id="${IDS[0]}"]`).attr("data-play"), "still");
  assert.ok($(`[data-slide-id="${IDS[1]}"]`).is("[data-skip]"));
  assert.equal($(`[data-slide-id="${IDS[2]}"] h2`).text(), "Third");
  assert.equal(JSON.parse(readFileSync(path.join(dir, "deck.json"), "utf8")).motion.enabled, false);
  assert.equal(listSnapshots(dir).snapshots.filter((entry) => entry.trigger === "edit").length, 1);

  applyInstantEdits(dir, [{ type: "slide-op", op: "delete", slide_id: IDS[0] }]);
  applyInstantEdits(dir, [{ type: "slide-op", op: "duplicate", slide_id: IDS[1] }]);
  assert.equal(order(dir).length, 3);
  assert.equal(order(dir)[0], IDS[1]);
});

test("an instant edit that cannot apply exactly changes nothing and takes no version", async () => {
  const dir = await deck();
  const before = listSnapshots(dir).snapshots.length;
  assert.throws(
    () =>
      applyInstantEdits(dir, [
        { type: "slide-text-edit", slide_id: IDS[0], node: `n-${IDS[0]}-1`, before: "Not this", after: "X" },
      ]),
    (error) => /** @type {any} */ (error).code === "VALIDATION_ERROR" && /text changed/.test(String(error)),
  );
  assert.throws(
    () => applyInstantEdits(dir, [{ type: "slide-op", op: "variant", slide_id: IDS[0] }]),
    /not an Edit-page change/,
  );
  assert.throws(() => applyInstantEdits(dir, []), /nothing to change/);
  assert.equal(listSnapshots(dir).snapshots.length, before);
  assert.deepEqual(order(dir), IDS);
});

test("while the agent applies a round, an instant edit is refused with a clear message and nothing is lost", async () => {
  const dir = await deck();
  mkdirSync(path.join(dir, ".rounds"));
  writeFileSync(path.join(dir, ".rounds", "0004.toon"), "session:\n  status: feedback\n");
  writeFileSync(
    path.join(dir, ".rounds", "0004.json"),
    JSON.stringify({ round: "0004", state: "delivered", prompts: [] }),
  );
  assert.throws(
    () => applyInstantEdits(dir, [{ type: "slide-op", op: "move", slide_id: IDS[1], direction: "up" }]),
    (error) =>
      /** @type {any} */ (error).code === "CONFLICT" &&
      /Your agent is working on round 4/.test(String(error)) &&
      /try again when it replies/.test(String(error)),
  );
  assert.deepEqual(order(dir), IDS);
  writeFileSync(
    path.join(dir, ".rounds", "0004.json"),
    JSON.stringify({ round: "0004", state: "replied", prompts: [] }),
  );
  assert.equal(
    applyInstantEdits(dir, [{ type: "slide-op", op: "move", slide_id: IDS[1], direction: "up" }]).status,
    "applied",
  );
  assert.ok(existsSync(path.join(dir, "deck.review.html")));
});
