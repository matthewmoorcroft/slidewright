import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { encode } from "@toon-format/toon";

import { declaredPromptCount, parsePollCapture, pendingRound, ROUNDS_DIR, runDurablePoll } from "../src/poll.js";
import { literal } from "./fixtures/literal.js";

const SLIDES = `<!doctype html><html><body class="deck">
<div class="slide slide-content" id="slide-1" data-slide-index="1"><h2>One</h2></div>
<div class="ls-add-slide" id="add-after-1" data-add-after="1">+ Add a slide here</div>
<div class="slide slide-content" id="slide-2" data-slide-index="2"><h2 id="t2">Two</h2><table><tr><td>x</td></tr></table></div>
</body></html>`;

function deckFolder() {
  const dir = mkdtempSync(path.join(tmpdir(), "poll-"));
  writeFileSync(path.join(dir, "deck.html"), SLIDES);
  writeFileSync(path.join(dir, "deck.review.html"), SLIDES);
  return dir;
}

function feedback(file, prompts) {
  return encode({
    session: { file, status: "feedback" },
    prompts,
    next_step: "Apply the requested changes.",
    dom_snapshot: "<body>…</body>",
  });
}

/** A fake `lavish-axi poll` child: each call writes the next scripted output to the capture fd. */
function scriptedPoll(outputs) {
  const calls = [];
  const spawnPoll = (args, fd) => {
    const step = outputs[calls.length] ?? { text: "", code: 1 };
    calls.push(args);
    if (step.text) writeSync(fd, step.text);
    return {
      pid: 424242,
      kill: () => {},
      done: Promise.resolve({ code: step.code ?? 0, signal: step.signal ?? null }),
    };
  };
  return { spawnPoll, calls };
}

const quiet = { sleep: async () => {}, isPollAlive: () => false, log: () => {} };

test("declaredPromptCount reads the header of both TOON forms", () => {
  assert.equal(declaredPromptCount("prompts[3]{uid,prompt}:\n  a,b"), 3);
  assert.equal(declaredPromptCount("session:\n  status: feedback\nprompts[12]:\n  - uid: a"), 12);
  assert.equal(declaredPromptCount("session:\n  status: ended"), 0);
});

test("(b) a batch with an image attachment arrives in TOON's list form and every item is read", async () => {
  const dir = deckFolder();
  const review = path.join(dir, "deck.review.html");
  const image = path.join(dir, "pasted.png");
  writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const raw = feedback(review, [
    { uid: "a", prompt: "Tighten the title", selector: "#t2", tag: "h2", text: "Two" },
    {
      uid: "b",
      prompt: "Build this diagram",
      selector: "#add-after-1",
      tag: "div",
      text: "",
      attachments: [{ id: "i1", path: image, name: "image.png", mime: "image/png", width: 1, height: 1 }],
    },
  ]);
  assert.match(raw, /^prompts\[2\]:$/m, "the fixture must exercise the list form");
  const { spawnPoll } = scriptedPoll([{ text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });

  assert.equal(out.round, "0001");
  assert.equal(out.complete, true);
  assert.equal(out.declared, 2);
  assert.equal(out.received, 2);
  assert.equal(readFileSync(path.join(dir, ROUNDS_DIR, "0001.toon"), "utf8"), raw, "raw bytes are kept verbatim");
  const copied = path.join(dir, ROUNDS_DIR, "0001", "image.png");
  assert.ok(existsSync(copied), "attachments are copied out of Lavish's 7-day store");
  assert.deepEqual(out.prompts[1].attachments, [copied]);
  assert.deepEqual(out.prompts[0].slide, { id: "slide-2", index: 2 });
  assert.deepEqual(out.prompts[1].slide, { addAfter: 1 });
});

// The review as it is after the reviewer moved slide aaaa0001 below bbbb0002 on the Edit page.
const MOVED = `<!doctype html><html><body class="deck">
<div class="slide" id="slide-1" data-slide-index="1" data-slide-id="bbbb0002"><h2>Two</h2></div>
<details class="ls-notes" id="notes-1" data-notes-for="1" data-ls-slide="bbbb0002" data-ls-part="notes"><summary>Speaker notes</summary></details>
<div class="ls-add-slide" id="add-after-1" data-add-after="1" data-ls-slide="bbbb0002" data-ls-part="add-after">+ Add a slide here</div>
<div class="slide" id="slide-2" data-slide-index="2" data-slide-id="aaaa0001"><h2>One</h2></div>
<details class="ls-notes" id="notes-2" data-notes-for="2" data-ls-slide="aaaa0001" data-ls-part="notes"><summary>Speaker notes</summary></details>
<div class="ls-add-slide" id="add-after-2" data-add-after="2" data-ls-slide="aaaa0001" data-ls-part="add-after">+ Add a slide here</div>
</body></html>`;

function movedDeck() {
  const dir = mkdtempSync(path.join(tmpdir(), "poll-moved-"));
  writeFileSync(path.join(dir, "deck.html"), MOVED);
  writeFileSync(path.join(dir, "deck.review.html"), MOVED);
  return dir;
}

test("a comment made at a step reaches the agent with the slide and its step", async () => {
  const dir = movedDeck();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    {
      uid: "a",
      prompt: "At this step the title should already be here",
      selector: "div#slide-1 > h2",
      tag: "h2",
      text: "One",
      target: { type: "slide-step", slide_id: "aaaa0001", step: 2, steps: 5 },
    },
  ]);
  const { spawnPoll } = scriptedPoll([{ text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.deepEqual(out.prompts[0].target, { type: "slide-step", slide_id: "aaaa0001", step: 2, steps: 5 });
});

test("a comment stays with its slide when the slide moved on the Edit page before the round was sent", async () => {
  const dir = movedDeck();
  // Made while aaaa0001 was slide 1, so its selector, notes panel and add bar still say 1.
  const raw = feedback(path.join(dir, "deck.review.html"), [
    {
      uid: "a",
      prompt: "Punchier",
      selector: "div#slide-1 > h2",
      tag: "h2",
      text: "One",
      target: { type: "slide", slide_id: "aaaa0001" },
    },
    {
      uid: "b",
      prompt: "Add the timing here",
      selector: "details#notes-1",
      tag: "details",
      text: "Speaker notes",
      target: { type: "slide", slide_id: "aaaa0001", part: "notes" },
    },
    {
      uid: "c",
      prompt: "A slide on retries",
      selector: "div#add-after-1",
      tag: "div",
      text: "+ Add a slide here",
      target: { type: "slide", slide_id: "aaaa0001", part: "add-after" },
    },
  ]);
  const { spawnPoll } = scriptedPoll([{ text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.deepEqual(out.prompts[0].slide, { id: "slide-2", index: 2, slide_id: "aaaa0001" });
  assert.equal(out.prompts[0].selector, "div#slide-2 > h2", "the selector names the slide where it is now");
  assert.deepEqual(out.prompts[1].slide, { id: "slide-2", index: 2, slide_id: "aaaa0001", notes: true });
  assert.equal(out.prompts[1].selector, "details#notes-2");
  assert.deepEqual(out.prompts[2].slide, { addAfter: 2, after_slide_id: "aaaa0001" });
  assert.equal(out.prompts[2].selector, "div#add-after-2");
});

test("a comment on a slide deleted on the Edit page is flagged, never dropped", async () => {
  const dir = movedDeck();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    {
      uid: "a",
      prompt: "Fix this chart",
      selector: "div#slide-3 > h2",
      tag: "h2",
      text: "Gone",
      target: { type: "slide", slide_id: "dead0003" },
    },
    {
      uid: "b",
      prompt: "Fine",
      selector: "div#slide-1 > h2",
      tag: "h2",
      text: "Two",
      target: { type: "slide", slide_id: "bbbb0002" },
    },
  ]);
  const { spawnPoll } = scriptedPoll([{ text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.equal(out.prompts.length, 2);
  assert.deepEqual(out.prompts[0].slide, { slide_id: "dead0003", deleted: true });
  assert.match(out.next_step, /Comment 1 is on a slide that was deleted \(dead0003\)/);
  assert.match(out.next_step, /deck restore/);
  assert.match(out.next_step, /Apply the round to/, "the round's own instructions still follow");
});

test("(b) a table-cell target also forces the list form, and a tabular batch reads the same way", async () => {
  const dir = deckFolder();
  const review = path.join(dir, "deck.review.html");
  const cell = feedback(review, [
    {
      uid: "a",
      prompt: "Wrong number",
      selector: "#slide-2 td",
      tag: "td",
      text: "x",
      target: { type: "table-cell", rowLabel: "r", columnLabel: "c" },
    },
    { uid: "b", prompt: "Shorter", selector: "#slide-1 h2", tag: "h2", text: "One" },
  ]);
  const tabular = feedback(review, [
    { uid: "c", prompt: "Fine", selector: "#slide-1 h2", tag: "h2", text: "One" },
    { uid: "d", prompt: "Also fine", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  assert.match(cell, /^prompts\[2\]:$/m);
  assert.match(tabular, /^prompts\[2\]\{/m);
  const { spawnPoll } = scriptedPoll([{ text: cell }, { text: tabular }]);
  const first = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.equal(first.received, 2);
  assert.deepEqual(first.prompts[0].target, { type: "table-cell", rowLabel: "r", columnLabel: "c" });
  const second = await runDurablePoll({ deckDir: dir, spawnPoll, ack: true, ...quiet });
  assert.equal(second.round, "0002");
  assert.equal(second.received, 2);
});

test("(b) a capture whose items fall short of its header is kept and reported incomplete, never dropped", () => {
  const raw = "session:\n  file: /d/deck.review.html\n  status: feedback\nprompts[3]:\n  - uid: a\n    prompt: one\n";
  const parsed = parsePollCapture(raw);
  assert.equal(parsed.declared, 3);
  assert.equal(parsed.complete, false);
  assert.ok(parsed.parseError || parsed.prompts.length < 3);
});

test("(a) a response the poll child wrote before the wrapper died is recovered on the next run", async () => {
  const dir = deckFolder();
  const rounds = path.join(dir, ROUNDS_DIR);
  mkdirSync(rounds, { recursive: true });
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "Recovered", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  writeFileSync(path.join(rounds, ".capture-20260927T120000Z-1.toon"), raw);
  writeFileSync(
    path.join(rounds, ".capture-20260927T120000Z-1.json"),
    JSON.stringify({ wrapper_pid: 999991, child_pid: 999992, file: path.join(dir, "deck.review.html") }),
  );
  const { spawnPoll, calls } = scriptedPoll([]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.equal(calls.length, 0, "the recovered round is delivered without polling again");
  assert.equal(out.round, "0001");
  assert.equal(out.prompts[0].prompt, "Recovered");
  assert.deepEqual(
    readdirSync(rounds).filter((name) => name.startsWith(".capture-")),
    [],
  );
});

test("(a) a round saved but never delivered, or delivered but never acknowledged, is handed over again", async () => {
  const dir = deckFolder();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "Keep me", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  const first = await runDurablePoll({ deckDir: dir, ...scriptedPoll([{ text: raw }]), ...quiet });
  assert.equal(first.round, "0001");

  // The agent's session died after printing: the next plain run re-delivers the round, flagged.
  const { spawnPoll, calls } = scriptedPoll([]);
  const again = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
  assert.equal(calls.length, 0);
  assert.equal(again.round, "0001");
  assert.equal(again.redelivered, true);

  // A round persisted but never printed (the wrapper died in between) is delivered as new.
  const json = path.join(dir, ROUNDS_DIR, "0001.json");
  writeFileSync(json, JSON.stringify({ ...JSON.parse(readFileSync(json, "utf8")), state: "saved" }));
  const saved = await runDurablePoll({ deckDir: dir, ...scriptedPoll([]), ...quiet });
  assert.equal(saved.redelivered, false);

  // Replying acknowledges it, and the poll moves on to wait for the next round.
  const next = scriptedPoll([{ text: raw }]);
  const replied = await runDurablePoll({ deckDir: dir, spawnPoll: next.spawnPoll, agentReply: "Done", ...quiet });
  assert.equal(replied.round, "0002");
  assert.ok(next.calls[0].includes("--agent-reply"));
  assert.equal(JSON.parse(readFileSync(json, "utf8")).state, "replied");
});

test("a round the session ended with tells the agent to acknowledge it, so it never blocks Edit-page changes", async () => {
  // The reviewer ended the session as they sent their notes. The agent is told to stop polling, so
  // without an acknowledgement the round stayed "delivered" and refused every Edit-page change
  // after the deck was reopened.
  const dir = deckFolder();
  const raw = encode({
    session: { file: path.join(dir, "deck.review.html"), status: "feedback", session_ended: true, ended_by: "user" },
    prompts: [{ uid: "a", prompt: "Last note", selector: "#t2", tag: "h2", text: "Two" }],
    next_step: "This was the last feedback before the user ended the session.",
  });
  const out = await runDurablePoll({ deckDir: dir, ...scriptedPoll([{ text: raw }]), ...quiet });
  assert.match(out.next_step, new RegExp(`apply this round, then run \`[^\`]*deck poll ${literal(dir)} --ack\``));
  assert.equal(pendingRound(dir)?.round, "0001", "the agent may still be applying it");

  const ended = encode({ session: { file: path.join(dir, "deck.review.html"), status: "ended" } });
  const acked = await runDurablePoll({ deckDir: dir, ack: true, ...scriptedPoll([{ text: ended }]), ...quiet });
  assert.equal(acked.status, "ended", "--ack on an ended session returns at once");
  assert.equal(pendingRound(dir), null);
});

test("(a) an earlier wrapper's poll that is still listening is taken over, not duplicated", async () => {
  const dir = deckFolder();
  const rounds = path.join(dir, ROUNDS_DIR);
  mkdirSync(rounds, { recursive: true });
  writeFileSync(path.join(rounds, ".capture-20260927T120000Z-1.toon"), "");
  writeFileSync(
    path.join(rounds, ".capture-20260927T120000Z-1.json"),
    JSON.stringify({ wrapper_pid: 999991, child_pid: 999992, file: path.join(dir, "deck.review.html") }),
  );
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "p", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  const { spawnPoll, calls } = scriptedPoll([{ text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet, isPollAlive: (pid) => pid === 999992 });
  assert.ok(calls[0].includes("--takeover"), "our own orphaned listener is replaced through Lavish's takeover");
  assert.equal(out.round, "0001");
});

test("transient exits re-arm the poll until a response arrives", async () => {
  const dir = deckFolder();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "p", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  const sleeps = [];
  const { spawnPoll, calls } = scriptedPoll([
    { text: "", signal: "SIGKILL", code: null },
    { text: encode({ error: "fetch failed", code: "SERVER_ERROR" }), code: 1 },
    { text: raw },
  ]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet, sleep: async (ms) => void sleeps.push(ms) });
  assert.equal(calls.length, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(out.round, "0001");
  assert.deepEqual(
    readdirSync(path.join(dir, ROUNDS_DIR)).filter((name) => name.startsWith(".capture-")),
    [],
  );
});

test("a replaced listener, an ended session and a closed review window stop the poll without a round", async () => {
  const dir = deckFolder();
  const review = path.join(dir, "deck.review.html");
  for (const [text, status] of [
    [
      encode({ error: "Lavish Editor poll listener was replaced by a takeover", code: "LISTENER_REPLACED" }),
      "listener_replaced",
    ],
    [encode({ session: { file: review, status: "ended", ended_by: "user" }, next_step: "Stop polling." }), "ended"],
    [
      encode({ session: { file: review, status: "browser_disconnected" }, next_step: "Ask the user." }),
      "browser_disconnected",
    ],
  ]) {
    const { spawnPoll, calls } = scriptedPoll([{ text, code: status === "listener_replaced" ? 1 : 0 }]);
    const out = await runDurablePoll({ deckDir: dir, spawnPoll, ...quiet });
    assert.equal(calls.length, 1);
    assert.equal(out.status, status);
    assert.equal(out.round, undefined);
  }
  assert.deepEqual(
    readdirSync(path.join(dir, ROUNDS_DIR)).filter((name) => /^\d{4}\.toon$/.test(name)),
    [],
  );
});

test("round numbers only ever grow, so an existing round is never overwritten", async () => {
  const dir = deckFolder();
  mkdirSync(path.join(dir, ROUNDS_DIR));
  writeFileSync(path.join(dir, ROUNDS_DIR, "0007.toon"), "kept");
  writeFileSync(path.join(dir, ROUNDS_DIR, "0007.json"), JSON.stringify({ round: "0007", state: "replied" }));
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "p", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  const out = await runDurablePoll({ deckDir: dir, ...scriptedPoll([{ text: raw }]), ...quiet });
  assert.equal(out.round, "0008");
  assert.equal(readFileSync(path.join(dir, ROUNDS_DIR, "0007.toon"), "utf8"), "kept");
});

test("a reply sent on an attempt that then exited silently is reported unconfirmed, not posted twice", async () => {
  const dir = deckFolder();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "p", selector: "#t2", tag: "h2", text: "Two" },
  ]);
  const { spawnPoll, calls } = scriptedPoll([{ text: "", signal: "SIGKILL", code: null }, { text: raw }]);
  const out = await runDurablePoll({ deckDir: dir, spawnPoll, agentReply: "Done", ...quiet });
  assert.ok(calls[0].includes("--agent-reply"));
  assert.ok(!calls[1].includes("--agent-reply"));
  assert.equal(out.reply_posted, "unconfirmed");
});

test("deck poll listens as the agent itself, so the review shows it listening rather than an external listener at work", async () => {
  const dir = deckFolder();
  const raw = feedback(path.join(dir, "deck.review.html"), [
    { uid: "a", prompt: "Shorten the title", selector: "#t2" },
  ]);
  const own = scriptedPoll([{ text: raw }]);
  await runDurablePoll({ deckDir: dir, spawnPoll: own.spawnPoll, ...quiet });
  assert.ok(!own.calls[0].includes("--owner"), "an owner label makes the server report an external listener");

  const dir2 = deckFolder();
  const raw2 = feedback(path.join(dir2, "deck.review.html"), [
    { uid: "a", prompt: "Shorten the title", selector: "#t2" },
  ]);
  const supervised = scriptedPoll([{ text: raw2 }]);
  await runDurablePoll({ deckDir: dir2, spawnPoll: supervised.spawnPoll, owner: "supervisor", ...quiet });
  const at = supervised.calls[0].indexOf("--owner");
  assert.ok(at >= 0, "a supervisor that names itself is still passed through");
  assert.equal(supervised.calls[0][at + 1], "supervisor");
});

test("a dom_snapshot holding a speaker note that starts like an array header decodes with every prompt", () => {
  for (const note of ["[0:10] SAY: x", "[1] b: c"]) {
    const prompts = [
      { uid: "a", prompt: "Tighten", selector: "#slide-1 h2", tag: "h2", text: "One" },
      { uid: "b", prompt: "Retitle", selector: "#t2", tag: "h2", text: "Two" },
    ];
    const raw = encode({
      session: { file: "/d/deck.review.html", status: "feedback" },
      prompts,
      next_step: "Apply the requested changes.",
      dom_snapshot: note,
    });
    const parsed = parsePollCapture(raw);
    assert.equal(parsed.parseError, null, note);
    assert.equal(parsed.complete, true, note);
    assert.deepEqual(parsed.prompts, prompts, note);
    assert.equal(parsed.value.dom_snapshot, note, note);
  }
});
