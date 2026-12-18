// The hosting app's History page: the versions of a deck it holds, one version's slides before and
// after, and a restore as a new version. Called in process on a real example deck, no port.
// Intent: the task's words (a History page in the hosting app lists a deck's versions with author,
// time, slides touched and note, shows a slide before and after, and restores a version as a new
// version, through list_versions and restore_version, same-origin guarded).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { writeSlideProducer } from "../src/hosted/edits.js";
import { bandVersions } from "../src/hosted/history-bands.js";
import { formatTime } from "../src/hosted/history-page.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const OWNER = { principal: "owner@example.com" };
const EDITOR = { principal: "editor@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const STRANGER = { principal: "stranger@example.com" };
const DECK = "cleaner-air-1234abcd";
const ORIGIN = "https://review.example.com";

// The moment the fixture's server counts a version's age from: the day the first two versions were saved.
const NOW = new Date(Date.UTC(2026, 11, 14, 12, 0, 0));

let clock = 0;
const tick = () => new Date(Date.UTC(2026, 11, 14, 9, 30, clock++));

/** An adopted deck at version 1, then the editor rewrites slide 1's first text as version 2. */
async function fixture() {
  clock = 0;
  const store = createDeckStore(memoryFiles(), { now: tick });
  await store.publish({
    caller: OWNER,
    id: DECK,
    files: [
      { path: "deck.html", bytes: Buffer.from(SAMPLE) },
      { path: "theme/theme.css", bytes: Buffer.from("body.deck{color:#123}") },
    ],
    grants: [
      { principal: EDITOR.principal, level: "CAN_EDIT" },
      { principal: VIEWER.principal, level: "CAN_VIEW" },
    ],
    adopt: true,
    note: "First version",
  });
  const first = store.workingCopy(OWNER, DECK).slides[0];
  const rewritten = first.html.replace(/>([^<>]*[A-Za-z][^<>]*)</, ">Rewritten by the editor<");
  await store.change({
    caller: EDITOR,
    deck: DECK,
    action: "write_slide",
    touches: [first.slide_id],
    base: { [first.slide_id]: first.hash },
    note: "Shorter opening",
    produce: writeSlideProducer({ slide: first.slide_id, html: rewritten }),
  });
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [ORIGIN],
    serverInfo: { name: "test-review", version: "0" },
    now: () => NOW,
  });
  return { store, handle, first };
}

const as = (caller, extra = {}) => ({ "x-forwarded-email": caller.principal, accept: "text/html", ...extra });
const text = (answer) => answer.body.toString("utf8");
const get = (handle, caller, url, extra) => handle({ method: "GET", url, headers: as(caller, extra) });
const restorePost = (handle, caller, form, extra = {}) =>
  handle({
    method: "POST",
    url: `/deck/${DECK}/history/restore`,
    headers: as(caller, { "content-type": "application/x-www-form-urlencoded", ...extra }),
    body: Buffer.from(new URLSearchParams(form).toString()),
  });

test("the list shows each version newest first with author, time, note and slides touched", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, EDITOR, `/deck/${DECK}/history`);
  assert.equal(answer.status, 200);
  const $ = cheerio.load(text(answer));
  const rows = $("tbody tr").toArray();
  assert.equal(rows.length, 2);
  const cells = rows.map((row) =>
    $(row)
      .find("td")
      .toArray()
      .map((cell) => $(cell).text().replace(/\s+/g, " ").trim()),
  );
  assert.match(cells[0][0], /^Version 2 Current$/);
  assert.equal(cells[0][1], "editor@example.com");
  assert.equal(cells[0][2], "14 Dec 2026, 09:30 UTC");
  assert.match(cells[0][3], /Shorter opening/);
  assert.match(cells[0][4], /^1\. /, "names the touched slide by number and title");
  assert.match(cells[1][0], /^Version 1$/);
  assert.equal(cells[1][1], "owner@example.com");
  assert.match(cells[1][3], /First version/);
});

test("an opened version shows its slide before and after, each frame served as that version had it", async () => {
  const { handle, first } = await fixture();
  const answer = await get(handle, EDITOR, `/deck/${DECK}/history?version=2`);
  assert.equal(answer.status, 200);
  const $ = cheerio.load(text(answer));
  const frames = $("iframe")
    .toArray()
    .map((frame) => $(frame).attr("src"));
  assert.deepEqual(frames, [`/deck/${DECK}/history/v/1/slides/1`, `/deck/${DECK}/history/v/2/slides/1`]);
  assert.match($("h3").first().text(), /Changed/);
  for (const frame of $("iframe").toArray()) assert.equal($(frame).attr("sandbox"), "allow-scripts");

  const before = await get(handle, EDITOR, frames[0]);
  const after = await get(handle, EDITOR, frames[1]);
  assert.equal(before.status, 200);
  assert.doesNotMatch(text(before), /Rewritten by the editor/);
  assert.match(text(after), /Rewritten by the editor/);
  assert.match(text(after), new RegExp(`data-slide-id="${first.slide_id}"`));
  assert.equal(after.headers["content-security-policy"], "sandbox allow-scripts; frame-ancestors 'self'");
  assert.match(text(before), new RegExp(`<base href="/deck/${DECK}/history/v/1/files/">`));
});

test("a past version's files are served sandboxed from that version, and a path cannot leave it", async () => {
  const { handle } = await fixture();
  const theme = await get(handle, EDITOR, `/deck/${DECK}/history/v/1/files/theme/theme.css`);
  assert.equal(theme.status, 200);
  assert.equal(text(theme), "body.deck{color:#123}");
  assert.equal(theme.headers["content-security-policy"], "sandbox allow-scripts");
  const missing = await get(handle, EDITOR, `/deck/${DECK}/history/v/9/files/theme/theme.css`);
  assert.equal(missing.status, 404);
  const escape = await get(handle, EDITOR, `/deck/${DECK}/history/v/1/files/..%2F..%2Fmeta.json`);
  assert.equal(escape.status, 400);
});

test("restore makes the chosen version a new version signed by the person, and the list says so", async () => {
  const { handle, store } = await fixture();
  const answer = await restorePost(handle, EDITOR, { version: "1", base: "2" }, { origin: ORIGIN });
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.location, `/deck/${DECK}/history?restored=3`);
  const versions = store.listVersions(EDITOR, DECK).versions;
  assert.deepEqual(
    versions.map((v) => [v.version, v.author, v.action, v.restored_from]),
    [
      [3, "editor@example.com", "restore", 1],
      [2, "editor@example.com", "write_slide", undefined],
      [1, "owner@example.com", "publish", undefined],
    ],
  );
  assert.doesNotMatch(store.workingCopy(EDITOR, DECK).html, /Rewritten by the editor/);

  const list = await get(handle, EDITOR, answer.headers.location);
  assert.match(text(list), /Restored as version 3\./);
  assert.match(text(list), /Restored version 1/);
});

test("restore refuses a deck that moved on since the page was drawn, and changes nothing", async () => {
  const { handle, store } = await fixture();
  const answer = await restorePost(handle, EDITOR, { version: "1", base: "1" });
  assert.equal(answer.status, 409);
  assert.match(text(answer), /someone changed it since you looked/);
  assert.equal(store.listVersions(EDITOR, DECK).total, 2);
});

test("restoring the current version says nothing changed and adds no version", async () => {
  const { handle, store } = await fixture();
  const answer = await restorePost(handle, EDITOR, { version: "2", base: "2" });
  assert.equal(answer.headers.location, `/deck/${DECK}/history?restored=unchanged`);
  assert.equal(store.listVersions(EDITOR, DECK).total, 2);
});

test("a form post from another site is refused before anything is restored", async () => {
  const { handle, store } = await fixture();
  for (const extra of [
    { origin: "https://evil.example.com" },
    { "sec-fetch-site": "cross-site" },
    { referer: "https://evil.example.com/page" },
  ]) {
    const answer = await restorePost(handle, EDITOR, { version: "1", base: "2" }, extra);
    assert.equal(answer.status, 403, JSON.stringify(extra));
  }
  assert.equal(store.listVersions(EDITOR, DECK).total, 2);
});

test("only people who may change the deck see its history; strangers read No such deck", async () => {
  const { handle, store } = await fixture();
  const urls = [
    `/deck/${DECK}/history`,
    `/deck/${DECK}/history?version=2`,
    `/deck/${DECK}/history/v/1/slides/1`,
    `/deck/${DECK}/history/v/1/files/theme/theme.css`,
  ];
  for (const url of urls) {
    const viewer = await get(handle, VIEWER, url);
    assert.equal(viewer.status, 403, url);
    assert.match(text(viewer), /needs? CAN_EDIT|need CAN_EDIT/);
    const stranger = await get(handle, STRANGER, url);
    assert.equal(stranger.status, 404, url);
    assert.match(text(stranger), /No such deck/);
  }
  for (const caller of [VIEWER, STRANGER]) {
    const answer = await restorePost(handle, caller, { version: "1", base: "2" });
    assert.ok([403, 404].includes(answer.status));
  }
  assert.equal(store.listVersions(OWNER, DECK).total, 2);
});

test("the page runs no script, frames only this app, and escapes what people wrote", async () => {
  const { handle, store } = await fixture();
  await store.restoreVersion({ caller: EDITOR, deck: DECK, version: 1, note: `<img src=x onerror="alert(1)">` });
  const answer = await get(handle, EDITOR, `/deck/${DECK}/history`);
  const policy = answer.headers["content-security-policy"];
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-src 'self'/);
  assert.doesNotMatch(policy, /script-src|unsafe-eval/);
  assert.doesNotMatch(text(answer), /<img src=x/);
  assert.match(text(answer), /&lt;img src=x/);
  assert.equal(cheerio.load(text(answer))("script").length, 0);
});

test("a version that does not exist or a slide past the end is not found", async () => {
  const { handle } = await fixture();
  for (const url of [
    `/deck/${DECK}/history?version=9`,
    `/deck/${DECK}/history?version=abc`,
    `/deck/${DECK}/history/v/9/slides/1`,
    `/deck/${DECK}/history/v/1/slides/999`,
    `/deck/${DECK}/history/restore`,
  ]) {
    assert.equal((await get(handle, EDITOR, url)).status, 404, url);
  }
});

test("a review copy, whose source is still the owner's folder, has no history in the app", async () => {
  const files = memoryFiles();
  await createDeckStore(files, { now: tick }).publish({
    caller: OWNER,
    id: DECK,
    files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }],
  });
  const store = await loadAsReviewCopy(files, DECK, { now: tick });
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    serverInfo: { name: "test-review", version: "0" },
  });
  const answer = await get(handle, OWNER, `/deck/${DECK}/history`);
  assert.equal(answer.status, 400);
  assert.match(text(answer), /review copy: its source is still its owner&#39;s folder/);
});

test("a time is written the same for every reader", () => {
  assert.equal(formatTime("2026-12-14T09:05:00.000Z"), "14 Dec 2026, 09:05 UTC");
  assert.equal(formatTime("not a time"), "not a time");
});

test("the Edit page's History item opens this page for people who can edit and is off for viewers", async () => {
  const { handle } = await fixture();
  const navItem = async (caller) => {
    const edit = await get(handle, caller, `/deck/${DECK}/edit`);
    assert.equal(edit.status, 200);
    return cheerio.load(text(edit))('[data-app-nav="history"]');
  };
  const editor = await navItem(EDITOR);
  assert.equal(editor.attr("href"), `/deck/${DECK}/history`);
  const viewer = await navItem(VIEWER);
  assert.equal(viewer.attr("href"), undefined);
  assert.equal(viewer.attr("aria-disabled"), "true");
  assert.equal(viewer.attr("title"), "History needs edit access to this deck");
});

test("the History page carries the app's top bar with History current", async () => {
  const { handle } = await fixture();
  const $ = cheerio.load(text(await get(handle, EDITOR, `/deck/${DECK}/history`)));
  assert.equal($('[data-app-nav="history"]').attr("aria-current"), "page");
  assert.equal($('[data-app-nav="edit"]').attr("href"), `/deck/${DECK}/edit`);
  assert.equal($("script").length, 0);
});

// Intent: the captain's ruling that the History list collapses with age (the working day whole,
// then less for the day before, the week, the month) while a fall-back version always remains.
/** An adopted deck whose versions were saved at the given times, oldest first. */
async function agedDeck(times) {
  let next = 0;
  const store = createDeckStore(memoryFiles(), { now: () => new Date(times[Math.min(next++, times.length - 1)]) });
  await store.publish({
    caller: OWNER,
    id: DECK,
    files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }],
    adopt: true,
    note: "Start",
  });
  for (let n = 1; n < times.length; n++) {
    const slide = store.workingCopy(OWNER, DECK).slides[0];
    await store.change({
      caller: OWNER,
      deck: DECK,
      action: "write_slide",
      touches: [slide.slide_id],
      base: { [slide.slide_id]: slide.hash },
      note: `Edit ${n}`,
      produce: writeSlideProducer({
        slide: slide.slide_id,
        html: slide.html.replace(/>([^<>]*[A-Za-z][^<>]*)</, `>Edit ${n}<`),
      }),
    });
  }
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [ORIGIN],
    serverInfo: { name: "test-review", version: "0" },
    now: () => NOW,
  });
  return { store, handle };
}

// 14 Dec 2026 is a Monday, so 7 Dec starts the week before it. Counted from noon on the 14th:
// the 14th is today, the 13th yesterday, the 12th to 7th the past week, the 6th to 14 Nov the
// past month, anything before that older.
const AGED = [
  "2026-09-15T09:00:00Z", // 1  older, September
  "2026-10-03T09:00:00Z", // 2  older, October
  "2026-10-28T09:00:00Z", // 3  older, October
  "2026-11-20T09:00:00Z", // 4  past month, week of 16 Nov
  "2026-12-01T10:00:00Z", // 5  past month, week of 30 Nov
  "2026-12-02T10:00:00Z", // 6  past month, week of 30 Nov
  "2026-12-09T09:00:00Z", // 7  past week, 9 Dec
  "2026-12-12T10:00:00Z", // 8  past week, 12 Dec
  "2026-12-12T20:00:00Z", // 9  past week, 12 Dec
  "2026-12-13T08:10:00Z", // 10 yesterday, hour 08
  "2026-12-13T08:50:00Z", // 11 yesterday, hour 08
  "2026-12-13T15:00:00Z", // 12 yesterday, hour 15
  "2026-12-14T09:00:00Z", // 13 today
  "2026-12-14T10:00:00Z", // 14 today
  "2026-12-14T11:00:00Z", // 15 today
];

test("older versions collapse by age: all of today, then the newest of each hour, day, week and month", async () => {
  const { store } = await agedDeck(AGED);
  const versions = store.listVersions(OWNER, DECK, { all: true }).versions;
  assert.equal(versions.length, 15);
  const bands = bandVersions(versions, NOW).map((band) => [
    band.id,
    band.shown.map((v) => v.version),
    band.folded.map((v) => v.version),
  ]);
  assert.deepEqual(bands, [
    ["today", [15, 14, 13], []],
    ["yesterday", [12, 11], [10]],
    ["week", [9, 7], [8]],
    ["month", [6, 4], [5]],
    ["older", [3, 1], [2]],
  ]);
});

test("the list page shows the thinned versions, folds the rest open, and keeps the current one", async () => {
  const { handle } = await agedDeck(AGED);
  const $ = cheerio.load(text(await get(handle, OWNER, `/deck/${DECK}/history`)));
  const shown = (band) =>
    $(`section[data-band="${band}"] > table a`)
      .toArray()
      .map((a) => $(a).text());
  assert.deepEqual(shown("today"), ["Version 15", "Version 14", "Version 13"]);
  assert.deepEqual(shown("yesterday"), ["Version 12", "Version 11"]);
  assert.equal($('section[data-band="today"] details').length, 0);
  const folded = $('section[data-band="week"] details');
  assert.match(folded.find("summary").text(), /Show the 1 other version in this period/);
  assert.deepEqual(
    folded
      .find("table a")
      .toArray()
      .map((a) => $(a).text()),
    ["Version 8"],
  );
  assert.equal($("tr.current").length, 1);
  assert.match($("tr.current").text(), /Version 15/);
  assert.equal($("script").length, 0);
});

test("a version the list folds away can still be opened and restored", async () => {
  const { handle, store } = await agedDeck(AGED);
  const opened = await get(handle, OWNER, `/deck/${DECK}/history?version=2`);
  assert.equal(opened.status, 200);
  assert.match(text(opened), /Version 2/);
  const restored = await restorePost(handle, OWNER, { version: "2", base: "15" }, { origin: ORIGIN });
  assert.equal(restored.status, 303);
  assert.equal(restored.headers.location, `/deck/${DECK}/history?restored=16`);
  const newest = store.listVersions(OWNER, DECK, { limit: 1 }).versions[0];
  assert.deepEqual([newest.version, newest.action, newest.restored_from], [16, "restore", 2]);
});
