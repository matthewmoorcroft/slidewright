// Layout findings on a hosted deck: an editor's browser reports a measurement of the Edit page, the
// app keeps the warnings, and check_deck returns them beside the lint. The app runs no browser, so
// these tests report passes the way the page does (the finding shapes are the ones the SDK's audit
// produces, see test/layout-warnings.test.js) and read what an agent would read. The page and a
// real Chrome are exercised in hosted-layout.browser.test.js.
//
// Intent: the task's words, "the hosting app accepts the Edit page's layout reports, shows the
// same layout warnings as the local page, and check_deck returns the newest browser-measured
// findings beside its lint; the app runs no Chrome for this."
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { applyOpsProducer, lintHostedDeck, touchedBy } from "../src/hosted/edits.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const ID = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };
const EDITOR = { principal: "anna@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const STRANGER = { principal: "nobody@example.com" };
const GRANTS = [
  { principal: "anna@example.com", level: "CAN_EDIT" },
  { principal: "viewer@example.com", level: "CAN_VIEW" },
];
const deckFiles = [
  { path: "deck.html", bytes: Buffer.from(SAMPLE) },
  { path: "theme/theme.css", bytes: Buffer.from("body.deck{color:#222}") },
  { path: "theme/theme.json", bytes: Buffer.from('{"name":"neutral"}') },
];

// Findings as the Edit page's audit sends them.
const CLIPPED = {
  selector: ".slide[data-slide-id='s2'] p.lead",
  kind: "clipped-text",
  axis: "vertical",
  overflowPx: 27,
  severity: "error",
};
const OVERFLOW = {
  selector: "html",
  kind: "page-horizontal-overflow",
  axis: "horizontal",
  overflowPx: 120,
  severity: "error",
};

let clock = 0;
const tick = () => new Date(Date.UTC(2026, 11, 14, 12, 0, clock++));

async function adopted(files = memoryFiles()) {
  clock = 0;
  const store = createDeckStore(files, { now: tick });
  await store.publish({ caller: OWNER, id: ID, files: deckFiles, grants: GRANTS, adopt: true, note: "First" });
  return { files, store };
}

/** A pass as the page posts it. */
const pass = (version, findings, { width = 1440, complete = true, targetPresenceComplete = true } = {}) => ({
  complete,
  target_presence_complete: targetPresenceComplete,
  artifact_revision: version,
  viewport_width: width,
  findings,
});

const check = (store, caller = EDITOR) => lintHostedDeck(store.workingCopy(caller, ID));

/** A new version of the deck: the first slide skipped. */
async function publishNewVersion(store, skip = true) {
  const [slide] = store.workingCopy(OWNER, ID).slides;
  const items = [{ n: 1, target: { type: "slide-op", op: "skip", slide_id: slide.slide_id, skip } }];
  return store.change({
    caller: OWNER,
    deck: ID,
    action: "apply_ops",
    touches: touchedBy(items),
    base: { [slide.slide_id]: slide.hash },
    produce: applyOpsProducer(items),
  });
}

test("check_deck says a deck nobody has opened has no browser measurement, and tells the agent what to do", async () => {
  const { store } = await adopted();
  const report = await check(store);
  assert.equal(report.layout_checked, false);
  assert.deepEqual(report.layout.warnings, []);
  assert.match(report.layout_note, /Edit page in a browser as an editor/);
});

test("an editor's pass is kept and check_deck returns its findings beside the lint", async () => {
  const { store } = await adopted();
  const result = await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED, OVERFLOW]) });
  assert.equal(result.status, "recorded");
  assert.equal(result.warnings.length, 2);

  const report = await check(store);
  assert.equal(report.layout_checked, true);
  assert.equal(report.layout_note, undefined);
  assert.equal(report.layout.version, 1);
  assert.equal(report.layout.active_count, 2);
  assert.deepEqual(
    report.layout.warnings.map((warning) => [warning.rule, warning.selector, warning.viewport, warning.status]),
    [
      ["clipped-text", CLIPPED.selector, "desktop", "open"],
      ["page-horizontal-overflow", "html", "desktop", "open"],
    ],
  );
  assert.match(report.layout.warnings[1].explanation, /120px wider than the 1440px viewport/);
  // The lint still comes with it.
  assert.equal(typeof report.errors, "number");
  assert.deepEqual(report.layout.measured, [
    { viewport_class: "desktop", viewport_width: 1440, version: 1, measured_at: "2026-12-14T12:00:01.000Z" },
  ]);
});

test("the Edit page's warning list is the same warnings, with the strings the local page shows", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  const { warnings } = store.layoutWarnings(VIEWER, ID);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].title, "Text cut off by its container");
  assert.equal(warnings[0].status_label, "Open");
  assert.equal(warnings[0].viewport_label, "Desktop");
  assert.equal(warnings[0].active, true);
});

test("a pass for an older version is refused as stale and changes nothing", async () => {
  const { store } = await adopted();
  await publishNewVersion(store);
  const result = await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  assert.equal(result.status, "stale");
  assert.deepEqual(result.warnings, []);
  assert.equal((await check(store)).layout_checked, false);
});

test("a deck changed after its last pass is not reported as checked, and its old findings say so", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  await publishNewVersion(store);
  const report = await check(store);
  assert.equal(report.layout_checked, false);
  assert.match(report.layout_note, /newest measurement is of version 1, and the deck is at version 2/);
  assert.equal(report.layout.warnings[0].measured_before_this_version, true);
  assert.equal(report.layout.behind_count, 1);
});

test("a finding gone from a complete pass of a newer version is resolved and leaves check_deck", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  await publishNewVersion(store);
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(2, []) });
  const report = await check(store);
  assert.equal(report.layout_checked, true);
  assert.deepEqual(report.layout.warnings, []);
  assert.equal(store.layoutWarnings(EDITOR, ID).warnings[0].status, "resolved");
});

test("a pass that did not finish keeps the finding as unverified and does not count as a measurement", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  await publishNewVersion(store);
  await store.recordLayout({
    caller: EDITOR,
    id: ID,
    report: pass(2, [], { complete: false, targetPresenceComplete: false }),
  });
  const report = await check(store);
  assert.equal(report.layout_checked, false);
  assert.equal(report.layout.warnings[0].status, "unverified");
});

test("a pass at one width never clears a finding from another width", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED], { width: 390 }) });
  await publishNewVersion(store);
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(2, [], { width: 1440 }) });
  const report = await check(store);
  assert.deepEqual(
    report.layout.warnings.map((warning) => [warning.viewport, warning.status]),
    [["mobile", "open"]],
  );
  assert.deepEqual(
    report.layout.measured.map((entry) => [entry.viewport_class, entry.version]),
    [
      ["desktop", 2],
      ["mobile", 1],
    ],
  );
});

test("dismissing a warning takes it out of check_deck, and a later pass that finds it again brings it back", async () => {
  const { store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  const id = store.layoutWarnings(EDITOR, ID).warnings[0].id;
  const dismissed = await store.dismissLayoutWarning({ caller: EDITOR, id: ID, warning: id });
  assert.equal(dismissed.status, "dismissed");
  assert.deepEqual((await check(store)).layout.warnings, []);
  assert.equal((await store.dismissLayoutWarning({ caller: EDITOR, id: ID, warning: id })).status, "unchanged");
  await publishNewVersion(store);
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(2, [CLIPPED]) });
  assert.equal((await check(store)).layout.warnings.length, 1);
});

test("only an editor may report or dismiss, a viewer reads, and a stranger finds no such deck", async () => {
  const { store } = await adopted();
  await assert.rejects(store.recordLayout({ caller: VIEWER, id: ID, report: pass(1, []) }), /CAN_EDIT/);
  await assert.rejects(store.dismissLayoutWarning({ caller: VIEWER, id: ID, warning: "x" }), /CAN_EDIT/);
  assert.deepEqual(store.layoutWarnings(VIEWER, ID).warnings, []);
  await assert.rejects(store.recordLayout({ caller: STRANGER, id: ID, report: pass(1, []) }), /No such deck/i);
  assert.throws(() => store.layoutWarnings(STRANGER, ID), /No such deck/i);
});

test("the warnings survive the app restarting", async () => {
  const { files, store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  const again = createDeckStore(files, { now: tick });
  await again.load();
  const report = await check(again);
  assert.equal(report.layout_checked, true);
  assert.equal(report.layout.warnings.length, 1);
});

test("two editors reporting at once, from two running copies, both land", async () => {
  const { files, store } = await adopted();
  const other = createDeckStore(files, { now: tick });
  await other.load();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED], { width: 1440 }) });
  // `other` read the deck's layout before that write and is now behind it.
  await other.recordLayout({ caller: OWNER, id: ID, report: pass(1, [OVERFLOW], { width: 390 }) });
  const fresh = createDeckStore(files, { now: tick });
  await fresh.load();
  assert.deepEqual(
    fresh
      .layoutWarnings(OWNER, ID)
      .warnings.map((warning) => [warning.rule, warning.viewport_class])
      .sort(),
    [
      ["clipped-text", "desktop"],
      ["page-horizontal-overflow", "mobile"],
    ],
  );
});

test("a repeat of a pass that found the same thing writes nothing", async () => {
  const { files, store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  const before = files.files.get(`decks/${ID}/layout.json`);
  const repeat = await store.recordLayout({ caller: OWNER, id: ID, report: pass(1, [CLIPPED]) });
  assert.equal(repeat.changed, false);
  assert.equal(files.files.get(`decks/${ID}/layout.json`), before);
});

test("removing a deck takes its layout record with it", async () => {
  const { files, store } = await adopted();
  await store.recordLayout({ caller: EDITOR, id: ID, report: pass(1, [CLIPPED]) });
  await store.removeDeck({ caller: OWNER, deck: ID });
  assert.equal(files.files.get(`decks/${ID}/layout.json`), undefined);
});

// ---------------------------------------------------------------------------
// The routes the Edit page calls (in process, no port)
// ---------------------------------------------------------------------------
const ORIGIN = "https://review.example.com";

async function served() {
  const { store } = await adopted();
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [ORIGIN],
    serverInfo: { name: "test-review", version: "0" },
  });
  const as = (caller, extra = {}) => ({ "x-forwarded-email": caller.principal, ...extra });
  const post = (caller, route, value, extra = {}) =>
    handle({
      method: "POST",
      url: `/api/${ID}/${route}`,
      headers: as(caller, { "content-type": "application/json", origin: ORIGIN, ...extra }),
      body: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
    });
  const get = (caller, url, extra = {}) => handle({ method: "GET", url, headers: as(caller, extra) });
  const body = (answer) => JSON.parse(answer.body.toString("utf8"));
  return { store, post, get, body };
}

test("the page's measurement is accepted from an editor, refused for a viewer, and a stranger finds no such deck", async () => {
  const { post, body } = await served();
  const recorded = await post(EDITOR, "layout-diagnostics", pass(1, [CLIPPED]));
  assert.equal(recorded.status, 200);
  assert.deepEqual([body(recorded).status, body(recorded).active_count], ["recorded", 1]);
  assert.equal(body(recorded).warnings[0].title, "Text cut off by its container");

  assert.equal((await post(VIEWER, "layout-diagnostics", pass(1, []))).status, 403);
  const hidden = await post(STRANGER, "layout-diagnostics", pass(1, []));
  const missing = await post(EDITOR, "layout-diagnostics", pass(1, []), { "x-forwarded-email": "nobody@example.com" });
  assert.equal(hidden.status, 404);
  assert.deepEqual(body(hidden), body(missing), "a hidden deck answers as a missing one");
});

test("a measurement that names an older version is answered stale, and one from another site is refused", async () => {
  const { store, post, body } = await served();
  await publishNewVersion(store);
  assert.equal(body(await post(EDITOR, "layout-diagnostics", pass(1, [CLIPPED]))).status, "stale");
  const crossSite = await post(EDITOR, "layout-diagnostics", pass(2, [CLIPPED]), {
    origin: "https://evil.example.com",
  });
  assert.equal(crossSite.status, 403);
  assert.equal((await check(store)).layout_checked, false);
});

test("a body that is not a layout report, or is far larger than one, changes nothing", async () => {
  const { post, store } = await served();
  assert.equal((await post(EDITOR, "layout-diagnostics", "not json")).status, 400);
  const big = pass(
    1,
    Array.from({ length: 3000 }, (_, i) => ({ ...CLIPPED, selector: `p.${"x".repeat(60)}-${i}` })),
  );
  assert.equal((await post(EDITOR, "layout-diagnostics", big)).status, 413);
  assert.deepEqual(store.layoutWarnings(EDITOR, ID).warnings, []);
});

test("anyone who can see the deck reads its warnings; only an editor dismisses or queues them", async () => {
  const { post, get, body, store } = await served();
  await post(EDITOR, "layout-diagnostics", pass(1, [CLIPPED, OVERFLOW]));
  const listed = await get(VIEWER, `/api/${ID}/layout-warnings`);
  assert.equal(listed.status, 200);
  const [first, second] = body(listed).warnings;
  assert.equal((await get(STRANGER, `/api/${ID}/layout-warnings`)).status, 404);

  assert.equal((await post(VIEWER, "layout-warnings/dismiss", { id: first.id })).status, 403);
  assert.equal((await post(VIEWER, "layout-warnings/queue", { ids: [first.id] })).status, 403);

  assert.equal(body(await post(EDITOR, "layout-warnings/dismiss", { id: first.id })).status, "dismissed");
  const queued = body(await post(EDITOR, "layout-warnings/queue", { ids: [second.id] }));
  assert.equal(queued.status, "queued");
  const report = await check(store);
  assert.deepEqual(
    report.layout.warnings.map((warning) => [warning.id, warning.repair_requested]),
    [[second.id, true]],
    "the dismissed warning is gone and the queued one is a repair request for the agent",
  );
});

// Intent: a hosted deck has no prompt to an agent, so the repair_requested flag is the only record
// that an editor asked for a fix; it must outlast another editor's unrelated edit and re-measure.
test("an editor's fix request stays on check_deck after an unrelated new version is measured with the finding still there", async () => {
  const { post, body, store } = await served();
  await post(EDITOR, "layout-diagnostics", pass(1, [CLIPPED]));
  const [warning] = body(await post(EDITOR, "layout-warnings/queue", { ids: [] })).warnings;
  await post(EDITOR, "layout-warnings/queue", { ids: [warning.id] });
  await publishNewVersion(store);
  await post(EDITOR, "layout-diagnostics", pass(2, [CLIPPED]));
  const report = await check(store);
  assert.deepEqual(
    report.layout.warnings.map((entry) => [entry.id, entry.status, entry.repair_requested]),
    [[warning.id, "recurring", true]],
  );
  await publishNewVersion(store, false);
  await post(EDITOR, "layout-diagnostics", pass(3, []));
  assert.deepEqual((await check(store)).layout.warnings, [], "a request ends when the warning is gone");
});

// Intent: the page must not offer a fix request that nothing reads; check_deck refuses a deck whose
// source is its owner's local folder (a review copy).
test("a review copy refuses fix requests and its page offers none, while measuring and dismissing still work", async () => {
  const files = memoryFiles();
  clock = 0;
  const published = createDeckStore(files, { now: tick });
  await published.publish({ caller: OWNER, id: ID, files: deckFiles, grants: GRANTS, note: "First" });
  const store = await loadAsReviewCopy(files, ID, { now: tick });
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [ORIGIN],
    serverInfo: { name: "test-review", version: "0" },
  });
  const send = (caller, route, value) =>
    handle({
      method: "POST",
      url: `/api/${ID}/${route}`,
      headers: { "x-forwarded-email": caller.principal, "content-type": "application/json", origin: ORIGIN },
      body: Buffer.from(JSON.stringify(value)),
    });
  const answer = (res) => JSON.parse(res.body.toString("utf8"));
  assert.equal(answer(await send(EDITOR, "layout-diagnostics", pass(1, [CLIPPED, OVERFLOW]))).status, "recorded");
  const [first, second] = answer(
    await handle({
      method: "GET",
      url: `/api/${ID}/layout-warnings`,
      headers: { "x-forwarded-email": EDITOR.principal },
    }),
  ).warnings;
  assert.equal((await send(EDITOR, "layout-warnings/queue", { ids: [first.id] })).status, 400);
  assert.equal(answer(await send(EDITOR, "layout-warnings/dismiss", { id: second.id })).status, "dismissed");
  const flag = async (caller) => {
    const page = await handle({
      method: "GET",
      url: `/deck/${ID}/edit`,
      headers: { "x-forwarded-email": caller.principal, accept: "text/html" },
    });
    return JSON.parse(cheerio.load(page.body.toString("utf8"))("#lavish-session").text()).hosted.canQueueFixes;
  };
  assert.equal(await flag(EDITOR), false);
  assert.equal(await flag(OWNER), false);

  const adoptedDeck = await served();
  const adoptedFlag = async (caller) => {
    const page = await adoptedDeck.get(caller, `/deck/${ID}/edit`, { accept: "text/html" });
    return JSON.parse(cheerio.load(page.body.toString("utf8"))("#lavish-session").text()).hosted.canQueueFixes;
  };
  assert.equal(await adoptedFlag(EDITOR), true);
  assert.equal(await adoptedFlag(VIEWER), false);
});

test("the state the page polls carries a stamp that moves when a measurement lands, and the page's first paint has the warnings", async () => {
  const { post, get, body } = await served();
  const before = body(await get(VIEWER, `/api/${ID}/state`)).layout_stamp;
  await post(EDITOR, "layout-diagnostics", pass(1, [CLIPPED]));
  const after = body(await get(VIEWER, `/api/${ID}/state`)).layout_stamp;
  assert.notEqual(before, after);
  assert.equal(body(await get(VIEWER, `/api/${ID}/state`)).layout_stamp, after, "a read changes nothing");

  const page = await get(VIEWER, `/deck/${ID}/edit`, { accept: "text/html" });
  const session = JSON.parse(cheerio.load(page.body.toString("utf8"))("#lavish-session").text());
  assert.deepEqual(
    session.initialLayoutWarnings.map((warning) => [warning.rule, warning.status]),
    [["clipped-text", "open"]],
  );
});
