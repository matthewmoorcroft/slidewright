// A hosted deck whose source is the app: versions, the per-slide check, the conditional commit
// that refuses a second writer, shared files, and claimed comments. The store is exercised in
// process on memory and on a real folder; the HTTP and CLI journey is in
// hosted-source.journey.test.js.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { applyOpsProducer, parseItems, touchedBy, writeSlideProducer } from "../src/hosted/edits.js";
import { PreconditionFailed, folderFiles } from "../src/hosted/files.js";
import { readPublishedSlides } from "../src/hosted/published-deck.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const ID = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };
const ANNA = { principal: "anna@example.com" };
const BEN = { principal: "ben@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const GRANTS = [
  { principal: "anna@example.com", level: "CAN_EDIT" },
  { principal: "ben@example.com", level: "CAN_EDIT" },
  { principal: "viewer@example.com", level: "CAN_VIEW" },
];
const ASSETS = [
  { path: "theme/theme.css", bytes: Buffer.from("body.deck{color:#222}") },
  { path: "theme/theme.json", bytes: Buffer.from('{"name":"neutral"}') },
  { path: "assets/logo.svg", bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") },
];
const deckFiles = (html = SAMPLE) => [{ path: "deck.html", bytes: Buffer.from(html) }, ...ASSETS];

let clock = 0;
const tick = () => new Date(Date.UTC(2026, 11, 14, 12, 0, clock++));

/** @param {any} [files] */
async function adopted(files = memoryFiles()) {
  const store = createDeckStore(files, { now: tick });
  await store.publish({ caller: OWNER, id: ID, files: deckFiles(), grants: GRANTS, note: "First" });
  return { files, store };
}

/** A deck an earlier build published as a review copy: viewable, with no source of its own in the app. */
async function reviewCopy() {
  const files = memoryFiles();
  await createDeckStore(files, { now: tick }).publish({ caller: OWNER, id: ID, files: deckFiles(), grants: GRANTS });
  return { files, store: await loadAsReviewCopy(files, ID, { now: tick }) };
}

const slidesOf = (store, caller = OWNER) => store.workingCopy(caller, ID).slides;
const skipItem = (slide_id, skip = true) => ({ n: 1, target: { type: "slide-op", op: "skip", slide_id, skip } });

/**
 * Skip or unskip one slide as `caller`, having read the deck just now.
 * @param {any} store
 * @param {{ principal: string }} caller
 * @param {{ slide_id: string, hash: string }} slide
 * @param {{ base?: Record<string, string>, note?: string, value?: boolean }} [options]
 */
function skip(store, caller, slide, { base, note, value = true } = {}) {
  const items = [skipItem(slide.slide_id, value)];
  return store.change({
    caller,
    deck: ID,
    action: "apply_ops",
    touches: touchedBy(items),
    base: base ?? { [slide.slide_id]: slide.hash },
    note,
    produce: applyOpsProducer(items),
  });
}

test("publishing makes the app hold the deck, signed and noted, and refuses a whole-deck publish after", async () => {
  const { store } = await adopted();
  const [first] = store.listVersions(OWNER, ID).versions;
  assert.equal(first.version, 1);
  assert.equal(first.author, "owner@example.com");
  assert.equal(first.action, "publish");
  assert.equal(first.note, "First");
  assert.equal(store.manifest(OWNER, ID).source, "hosted");
  await assert.rejects(
    store.publish({ caller: ANNA, id: ID, files: deckFiles() }),
    /source is the app|changes only|hosted/i,
  );
  // A viewer cannot read the whole working copy or the versions.
  assert.throws(() => store.workingCopy(VIEWER, ID), /CAN_EDIT/);
  assert.throws(() => store.listVersions(VIEWER, ID), /CAN_EDIT/);
});

test("publish refuses a deck with a slide that has no id, and stores nothing", async () => {
  const files = memoryFiles();
  const store = createDeckStore(files, { now: tick });
  const unstamped = SAMPLE.replace(/ data-slide-id="[0-9a-f]+"/, "");
  await assert.rejects(store.publish({ caller: OWNER, id: ID, files: deckFiles(unstamped) }), /data-slide-id/);
  assert.equal([...files.files.keys()].length, 0);
});

test("two agents changing different slides both land, in the order they arrive", async () => {
  const { store } = await adopted();
  const original = slidesOf(store);
  const [a, b] = original;
  // Both read the deck at version 1; Ben's write arrives second and is still accepted.
  const one = skip(store, ANNA, a, { note: "Skip the cover" });
  const two = skip(store, BEN, b, { note: "Skip the next" });
  const [first, second] = await Promise.all([one, two]);
  assert.deepEqual([first.version, second.version], [2, 3]);
  const versions = store.listVersions(OWNER, ID).versions;
  assert.deepEqual(
    versions.map((v) => [v.version, v.author, v.slides_touched, v.note]),
    [
      [3, "ben@example.com", [b.slide_id], "Skip the next"],
      [2, "anna@example.com", [a.slide_id], "Skip the cover"],
      [1, "owner@example.com", original.map((slide) => slide.slide_id), "First"],
    ],
  );
  const now = slidesOf(store);
  assert.notEqual(now[0].hash, a.hash);
  assert.notEqual(now[1].hash, b.hash);
  assert.deepEqual(
    now.slice(2).map((slide) => slide.hash),
    original.slice(2).map((slide) => slide.hash),
    "slides nobody touched are unchanged",
  );
});

test("a change to a slide that changed since the agent read it is refused, naming the slide and its new hash", async () => {
  const { store } = await adopted();
  const [a] = slidesOf(store);
  await skip(store, ANNA, a);
  const now = slidesOf(store)[0];
  await assert.rejects(skip(store, BEN, a, { note: "Stale" }), (/** @type {any} */ error) => {
    assert.equal(error.code, "CONFLICT");
    assert.match(error.message, new RegExp(`slide ${a.slide_id} changed \\(now ${now.hash}\\)`));
    return true;
  });
  assert.equal(store.listVersions(OWNER, ID).total, 2, "the refused change left no version");
  // Reading again and repeating works.
  const again = await skip(store, BEN, now, { value: false });
  assert.equal(again.version, 3);
});

test("a change with no hash for a slide it touches is refused, and a deleted slide reads as gone", async () => {
  const { store } = await adopted();
  const [a, b] = slidesOf(store);
  await assert.rejects(skip(store, ANNA, a, { base: {} }), /needs the hash you read it at/);
  const del = [{ n: 1, target: { type: "slide-op", op: "delete", slide_id: b.slide_id } }];
  await store.change({
    caller: ANNA,
    deck: ID,
    action: "apply_ops",
    touches: touchedBy(del),
    base: { [b.slide_id]: b.hash },
    produce: applyOpsProducer(del),
  });
  await assert.rejects(skip(store, BEN, b), /deleted or never there/);
});

test("apply_ops is all or none: an item that cannot apply leaves the deck as it was", async () => {
  const { store } = await adopted();
  const [a] = slidesOf(store);
  const items = parseItems([
    skipItem(a.slide_id),
    { n: 2, target: { type: "slide-op", op: "move", slide_id: a.slide_id, after: "ffffffff" } },
  ]);
  await assert.rejects(
    store.change({
      caller: ANNA,
      deck: ID,
      action: "apply_ops",
      touches: touchedBy(items),
      base: { [a.slide_id]: a.hash },
      produce: applyOpsProducer(items),
    }),
    /Nothing was changed/,
  );
  assert.equal(store.listVersions(OWNER, ID).total, 1);
  assert.equal(slidesOf(store)[0].hash, a.hash);
});

test("write_slide replaces one slide keeping its id, and adds one with a new id", async () => {
  const { store } = await adopted();
  const [a] = slidesOf(store);
  const edited = a.html.replace(/>([^<>]*[A-Za-z][^<>]*)</, ">Rewritten by an agent<");
  const done = await store.change({
    caller: ANNA,
    deck: ID,
    action: "write_slide",
    touches: [a.slide_id],
    base: { [a.slide_id]: a.hash },
    produce: writeSlideProducer({ slide: a.slide_id, html: edited }),
  });
  assert.equal(done.version, 2);
  const now = slidesOf(store);
  assert.equal(now[0].slide_id, a.slide_id);
  assert.match(now[0].html, /Rewritten by an agent/);
  assert.equal(now.length, 17);

  const added = await store.change({
    caller: BEN,
    deck: ID,
    action: "write_slide",
    produce: writeSlideProducer({ html: a.html, after: a.slide_id }),
  });
  assert.equal(added.version, 3);
  assert.equal(slidesOf(store).length, 18);
  assert.equal(new Set(slidesOf(store).map((slide) => slide.slide_id)).size, 18, "every id stays unique");
});

test("restore goes back as a new version and deletes nothing; a stale base_version is refused", async () => {
  const { store } = await adopted();
  const original = slidesOf(store).map((slide) => slide.hash);
  await skip(store, ANNA, slidesOf(store)[0]);
  assert.notDeepEqual(
    slidesOf(store).map((slide) => slide.hash),
    original,
  );
  await assert.rejects(store.restoreVersion({ caller: BEN, deck: ID, version: 1, baseVersion: 1 }), /version 2, not 1/);
  const restored = await store.restoreVersion({ caller: BEN, deck: ID, version: 1, baseVersion: 2, note: "Undo" });
  assert.equal(restored.version, 3);
  assert.deepEqual(
    slidesOf(store).map((slide) => slide.hash),
    original,
  );
  const [newest, middle] = store.listVersions(OWNER, ID).versions;
  assert.deepEqual([newest.author, newest.action, newest.note], ["ben@example.com", "restore", "Undo"]);
  assert.equal(middle.version, 2, "the version that was undone is still listed");
  // Restoring again can undo the undo.
  await store.restoreVersion({ caller: OWNER, deck: ID, version: 2 });
  assert.notDeepEqual(
    slidesOf(store).map((slide) => slide.hash),
    original,
  );
  await assert.rejects(store.restoreVersion({ caller: OWNER, deck: ID, version: 99 }), /No version 99/);
});

test("a version stores only what changed: unchanged theme and assets are shared with earlier versions", async () => {
  const { files, store } = await adopted();
  await skip(store, ANNA, slidesOf(store)[0]);
  await skip(store, ANNA, slidesOf(store)[1]);
  const keys = [...files.files.keys()].filter((key) => key.startsWith(`decks/${ID}/v`));
  for (const asset of ASSETS) {
    assert.equal(keys.filter((key) => key.endsWith(`/${asset.path}`)).length, 1, `${asset.path} is stored once`);
  }
  assert.equal(keys.filter((key) => key.endsWith("/deck.html")).length, 3, "each version has its own deck.html");
  const manifest = store.manifest(VIEWER, ID);
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    ["assets/logo.svg", "deck.html", "theme/theme.css", "theme/theme.json"],
  );
  // Every version still reads whole after a reload from the files alone.
  const reloaded = createDeckStore(files, { now: tick });
  assert.equal(await reloaded.load(), 1);
  assert.equal((await reloaded.readFile(VIEWER, ID, "theme/theme.css")).toString(), "body.deck{color:#222}");
  assert.equal(reloaded.listVersions(OWNER, ID).total, 3);
});

test("a second instance holding an old copy is refused, never overwriting the newest version", async () => {
  const files = memoryFiles();
  const { store: first } = await adopted(files);
  const second = createDeckStore(files, { now: tick });
  await second.load();
  const [a, b] = slidesOf(first);

  await skip(first, ANNA, a);
  // The second instance still sees version 1; its write loses at the commit, whatever slide it touches.
  await assert.rejects(
    skip(second, BEN, b),
    (/** @type {any} */ error) => error.code === "CONFLICT" && /another|moved|changed/i.test(error.message),
  );
  const onDisk = JSON.parse(files.files.get(`decks/${ID}/meta.json`).toString());
  assert.deepEqual(
    onDisk.versions.map((v) => [v.version, v.published_by]),
    [
      [1, "owner@example.com"],
      [2, "anna@example.com"],
    ],
  );
  // The refusal reloaded the second instance, so its retry builds on the winner.
  assert.equal(second.listVersions(OWNER, ID).version, 2);
  const retried = await skip(
    second,
    BEN,
    slidesOf(second, BEN).find((s) => s.slide_id === b.slide_id),
  );
  assert.equal(retried.version, 3);
  assert.deepEqual(
    JSON.parse(files.files.get(`decks/${ID}/meta.json`).toString()).versions.map((v) => v.version),
    [1, 2, 3],
  );
});

test("racing writers on one version number never write into each other's folder", async () => {
  const files = memoryFiles();
  const { store: first } = await adopted(files);
  const second = createDeckStore(files, { now: tick });
  await second.load();
  const [a, b] = slidesOf(first);
  const results = await Promise.allSettled([skip(first, ANNA, a), skip(second, BEN, b)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one commit wins");
  const dirs = [
    ...new Set([...files.files.keys()].map((key) => key.split("/")[2]).filter((name) => /^v\d/.test(name))),
  ];
  assert.equal(dirs.filter((name) => name.startsWith("v2-")).length, 2, "each racer used its own v2 folder");
  const winner = JSON.parse(files.files.get(`decks/${ID}/meta.json`).toString()).versions[1];
  const loaded = createDeckStore(files, { now: tick });
  await loaded.load();
  assert.equal(slidesOf(loaded).length, 17);
  assert.equal(loaded.listVersions(OWNER, ID).versions[0].author, winner.published_by);
});

test("the file stores' conditional write refuses a stale tag and a create over an existing file", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-files-"));
  try {
    for (const store of [memoryFiles(), folderFiles(dir)]) {
      const first = await store.writeIf("a/meta.json", Buffer.from("1"), null);
      await assert.rejects(store.writeIf("a/meta.json", Buffer.from("x"), null), PreconditionFailed);
      const second = await store.writeIf("a/meta.json", Buffer.from("2"), first);
      assert.notEqual(second, first);
      await assert.rejects(store.writeIf("a/meta.json", Buffer.from("3"), first), PreconditionFailed);
      assert.equal((await store.read("a/meta.json")).toString(), "2");
      const racers = await Promise.allSettled(
        ["x", "y", "z"].map((v) => store.writeIf("a/meta.json", Buffer.from(v), second)),
      );
      assert.equal(
        racers.filter((r) => r.status === "fulfilled").length,
        1,
        "one of three writers holding the same tag wins",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a deck on a real folder survives a restart, with its versions and shared files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-folder-"));
  try {
    const { store } = await adopted(folderFiles(dir));
    await skip(store, ANNA, slidesOf(store)[0], { note: "On disk" });
    const reloaded = createDeckStore(folderFiles(dir), { now: tick });
    assert.equal(await reloaded.load(), 1);
    assert.equal(reloaded.listVersions(OWNER, ID).versions[0].note, "On disk");
    assert.equal(slidesOf(reloaded)[0].hash, slidesOf(store)[0].hash);
    assert.equal(readdirSync(path.join(dir, "decks", ID)).filter((name) => /^v\d/.test(name)).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a comment can be claimed by an agent, shows whose agent has it, and resolving clears the claim", async () => {
  const { store } = await adopted();
  const [a] = slidesOf(store);
  const comment = await store.addComment({
    caller: VIEWER,
    deck: ID,
    slide: a.slide_id,
    text: "Tighten this",
    to: "@anna",
  });
  const claimed = await store.claimComment({
    caller: ANNA,
    deck: ID,
    comment_id: comment.comment_id,
    agent: "Claude Code",
  });
  assert.equal(claimed.claim.signed, "anna@example.com's agent (Claude Code)");
  const [listed] = store.listComments(VIEWER, { deck: ID, status: "claimed", all: true }).comments;
  assert.equal(listed.status, "claimed");
  assert.equal(listed.claim.by, "anna@example.com");
  assert.equal(
    store.listComments(VIEWER, { deck: ID, status: "open", all: true }).comments.length,
    0,
    "a claimed comment is not open for another agent",
  );
  assert.deepEqual((({ open, claimed }) => ({ open, claimed }))(store.commentCounts(VIEWER, ID)), {
    open: 1,
    claimed: 1,
  });
  // Another person's agent cannot take it, nor release it; a manager can release it.
  await assert.rejects(
    store.claimComment({ caller: BEN, deck: ID, comment_id: comment.comment_id }),
    /anna@example.com/,
  );
  await assert.rejects(
    store.releaseComment({ caller: BEN, deck: ID, comment_id: comment.comment_id }),
    /anna@example.com/,
  );
  // A viewer cannot claim at all.
  await assert.rejects(store.claimComment({ caller: VIEWER, deck: ID, comment_id: comment.comment_id }), /CAN_EDIT/);
  await store.resolveComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id, note: "Done" });
  const [done] = store.listComments(VIEWER, { deck: ID, status: "resolved", all: true }).comments;
  assert.equal(done.claim ?? null, null);
});

test("a released claim opens the comment again, and a stale claim does not open it to another agent", async () => {
  let at = Date.UTC(2026, 11, 14, 12, 0, 0);
  const files = memoryFiles();
  const store = createDeckStore(files, { now: () => new Date(at) });
  await store.publish({ caller: OWNER, id: ID, files: deckFiles(), grants: GRANTS });
  const [a] = slidesOf(store);
  const comment = await store.addComment({ caller: VIEWER, deck: ID, slide: a.slide_id, text: "Fix", to: "@anna" });
  await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  await store.releaseComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  assert.equal(store.listComments(VIEWER, { deck: ID, status: "open", all: true }).comments.length, 1);
  await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  await assert.rejects(
    store.claimComment({ caller: BEN, deck: ID, comment_id: comment.comment_id }),
    /anna@example.com/,
  );
  at += 3 * 60 * 60 * 1000;
  // A stale claim is no way past the address: the comment is still for Anna's agent, not Ben's.
  await assert.rejects(
    store.claimComment({ caller: BEN, deck: ID, comment_id: comment.comment_id }),
    /for anna@example.com's agent, not for you/,
  );
  const retaken = await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  assert.equal(retaken.claim.at, new Date(at).toISOString());
  // A reload from the files finds the same claim.
  const reloaded = createDeckStore(files, { now: () => new Date(at) });
  await reloaded.load();
  assert.equal(
    reloaded.listComments(VIEWER, { deck: ID, status: "claimed", all: true }).comments[0].claim.by,
    "anna@example.com",
  );
});

test("a claimed comment does not wake a waiting poll, and a new open one does", async () => {
  const { store } = await adopted();
  const [a] = slidesOf(store);
  const first = await store.addComment({ caller: VIEWER, deck: ID, slide: a.slide_id, text: "One", to: "@anna" });
  await store.claimComment({ caller: ANNA, deck: ID, comment_id: first.comment_id });
  const none = await store.waitForOpenComments(ANNA, { deck: ID, timeoutMs: 120, tickMs: 20 });
  assert.deepEqual(none.comments, []);
  const waiting = store.waitForOpenComments(ANNA, { deck: ID, timeoutMs: 3000, tickMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  await store.addComment({ caller: VIEWER, deck: ID, slide: a.slide_id, text: "Two", to: "@anna" });
  const woken = await waiting;
  assert.deepEqual(
    woken.comments.map((c) => c.text),
    ["Two"],
  );
});

// A poll syncs comment records while a reply's file has landed but its writer has not yet recorded
// it; the reply must still be held once.
test("a reply written while a poll syncs comment records is held once", async () => {
  const files = memoryFiles();
  const { store } = await adopted(files);
  const [a] = slidesOf(store);
  const comment = await store.addComment({ caller: VIEWER, deck: ID, slide: a.slide_id, text: "Fix", to: "@anna" });
  await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  // Hold the reply's writer just after its record file lands, as a slow storage call would.
  /** @type {(value?: unknown) => void} */
  let release = () => {};
  const landed = new Promise((resolve) => {
    const writeIf = files.writeIf.bind(files);
    files.writeIf = async (file, bytes, expected) => {
      const tag = await writeIf(file, bytes, expected);
      if (file.includes("/comments/")) {
        resolve(undefined);
        await new Promise((go) => (release = go));
      }
      return tag;
    };
  });
  const replying = store.reply({ caller: ANNA, deck: ID, comment_id: comment.comment_id, text: "On it" });
  await landed;
  const polling = store.waitForOpenComments(ANNA, { deck: ID, timeoutMs: 150, tickMs: 5, syncMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await replying;
  await polling;
  const [thread] = store.listComments(VIEWER, { deck: ID, status: "claimed", all: true }).comments;
  assert.deepEqual(
    thread.replies.map((r) => r.text),
    ["On it"],
  );
});

test("comments stay anchored to slide ids and are flagged when their slide changed or went", async () => {
  const { store } = await adopted();
  const [a, b] = slidesOf(store);
  const onA = await store.addComment({ caller: VIEWER, deck: ID, slide: a.slide_id, text: "On A" });
  const onB = await store.addComment({ caller: VIEWER, deck: ID, slide: b.slide_id, text: "On B" });
  await skip(store, ANNA, a);
  const del = [{ n: 1, target: { type: "slide-op", op: "delete", slide_id: b.slide_id } }];
  await store.change({
    caller: ANNA,
    deck: ID,
    action: "apply_ops",
    touches: touchedBy(del),
    base: { [b.slide_id]: b.hash },
    produce: applyOpsProducer(del),
  });
  const byId = Object.fromEntries(
    store.listComments(VIEWER, { deck: ID, status: "all", all: true }).comments.map((c) => [c.comment_id, c]),
  );
  assert.equal(byId[onA.comment_id].flagged, true);
  assert.equal(byId[onA.comment_id].anchor.state, "changed");
  assert.equal(byId[onB.comment_id].anchor.state, "deleted");
});

test("changes on a review copy from an earlier build are refused, and say how it becomes app-held", async () => {
  const { store } = await reviewCopy();
  const [a] = readPublishedSlides(SAMPLE);
  await assert.rejects(skip(store, ANNA, a), /review copy.*deck hosted publish/s);
  await assert.rejects(store.restoreVersion({ caller: ANNA, deck: ID, version: 1 }), /review copy/);
});

/** Rewrite a published deck as an earlier build stored it: `v<n>/` holding every file, no files.json, no dir in the record. */
async function toOldLayout(files) {
  const base = `decks/${ID}`;
  const walk = async (folder) => {
    const found = [];
    for (const name of await files.list(folder)) {
      const bytes = await files.read(`${folder}/${name}`);
      if (bytes) found.push([`${folder}/${name}`, bytes]);
      else found.push(...(await walk(`${folder}/${name}`)));
    }
    return found;
  };
  const meta = JSON.parse((await files.read(`${base}/meta.json`)).toString());
  for (const record of meta.versions) {
    for (const [file, bytes] of await walk(`${base}/${record.dir}`)) {
      const relative = file.slice(`${base}/${record.dir}/`.length);
      if (relative !== "files.json") await files.write(`${base}/v${record.version}/${relative}`, bytes);
    }
    await files.remove(`${base}/${record.dir}`);
    delete record.dir;
  }
  await files.write(`${base}/meta.json`, Buffer.from(JSON.stringify(meta)));
}

test("a deck stored by an earlier build, one folder per version with no file list, still loads and takes new changes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-old-"));
  try {
    for (const files of [memoryFiles(), folderFiles(dir)]) {
      const store = createDeckStore(files, { now: tick });
      await store.publish({ caller: OWNER, id: ID, files: deckFiles(), grants: GRANTS });
      await toOldLayout(files);

      const reloaded = createDeckStore(files, { now: tick });
      assert.equal(await reloaded.load(), 1);
      assert.equal((await reloaded.readFile(VIEWER, ID, "theme/theme.css")).toString(), "body.deck{color:#222}");
      assert.equal(slidesOf(reloaded).length, 17);
      const done = await skip(reloaded, ANNA, slidesOf(reloaded)[0]);
      assert.equal(done.version, 2);
      assert.equal((await reloaded.readFile(VIEWER, ID, "assets/logo.svg")).toString().includes("<svg"), true);
      await files.remove(`decks/${ID}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a review copy stays viewable with a notice, and only its owner's publish makes the app hold it", async () => {
  const { store } = await reviewCopy();
  const manifest = store.manifest(VIEWER, ID);
  assert.equal(manifest.source, "review-copy");
  assert.match(manifest.notice, /review copy.*deck hosted publish/s);
  assert.equal(store.visibleDecks(VIEWER).length, 1);
  const slide = readPublishedSlides(SAMPLE)[1].slide_id;
  const comment = await store.addComment({ caller: VIEWER, deck: ID, slide, text: "Hi" });

  await assert.rejects(store.publish({ caller: ANNA, id: ID, files: deckFiles() }), /needs CAN_MANAGE/);
  await assert.rejects(store.publish({ caller: VIEWER, id: ID, files: deckFiles() }), /needs CAN_MANAGE/);
  assert.equal(store.manifest(OWNER, ID).source, "review-copy", "a refused publish changed nothing");

  const done = await store.publish({ caller: OWNER, id: ID, files: deckFiles() });
  assert.equal(done.version, 2);
  assert.equal(store.manifest(OWNER, ID).source, "hosted");
  assert.equal(store.manifest(OWNER, ID).notice, undefined, "the notice goes with the review copy");
  assert.equal(
    store.listComments(VIEWER, { deck: ID, status: "all", all: true }).comments[0].comment_id,
    comment.comment_id,
  );
  const [first] = slidesOf(store, ANNA);
  assert.equal((await skip(store, ANNA, first)).version, 3, "editors can now change it");
});

test("the agent that holds a claim renews it by claiming again, so work past two hours is not taken over", async () => {
  let at = Date.UTC(2026, 11, 14, 12, 0, 0);
  const store = createDeckStore(memoryFiles(), { now: () => new Date(at) });
  await store.publish({ caller: OWNER, id: ID, files: deckFiles(), grants: GRANTS });
  const comment = await store.addComment({
    caller: VIEWER,
    deck: ID,
    slide: slidesOf(store)[0].slide_id,
    text: "Fix",
    to: "@anna",
  });
  await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id, agent: "Claude Code" });
  at += 90 * 60 * 1000;
  const renewed = await store.claimComment({ caller: ANNA, deck: ID, comment_id: comment.comment_id });
  assert.equal(renewed.claim.signed, "anna@example.com's agent (Claude Code)", "the agent's name is kept");
  at += 90 * 60 * 1000;
  await assert.rejects(
    store.claimComment({ caller: BEN, deck: ID, comment_id: comment.comment_id }),
    /anna@example.com/,
    "three hours after the first claim, but 90 minutes after the renewal",
  );
});

test("motion in apply_ops changes deck.json's switch the way the local command does, and a repeat changes nothing", async () => {
  const { store } = await adopted();
  const motion = (enabled) => [{ n: 1, target: { type: "deck-op", op: "motion", enabled } }];
  const run = (enabled) =>
    store.change({
      caller: ANNA,
      deck: ID,
      action: "apply_ops",
      note: "Motion",
      produce: applyOpsProducer(motion(enabled)),
    });
  assert.equal((await run(false)).version, 2);
  const config = JSON.parse((await store.workingCopy(ANNA, ID).readFile("deck.json"))?.toString() ?? "{}");
  assert.equal(config.motion?.enabled, false);
  assert.equal((await run(false)).unchanged, true);
  await assert.rejects(
    store.change({
      caller: ANNA,
      deck: ID,
      action: "apply_ops",
      produce: applyOpsProducer([{ n: 1, target: { type: "deck-op", op: "motion", enabled: "yes" } }]),
    }),
    /motion needs enabled true or false/,
  );
});
