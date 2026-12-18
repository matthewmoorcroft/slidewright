// The slide toolbar on a hosted deck: a CAN_EDIT person's change goes to the app's own route with
// the hashes of the slides it touches and lands as a version for everyone at once, signed and
// named for what it did. Intent source: the task asking for the toolbar in the app, each change a
// version, stale slides refused, Undo as a new version, viewers view-only. The app runs in
// process on the real sample deck; requests are the ones the page makes, with its Origin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { createHostedServer } from "../src/hosted/server.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const ID = "cleaner-air-1234abcd";
const APP = "https://slides.example.com";
const OWNER = "owner@example.com";
const ANNA = "anna@example.com";
const BEN = "ben@example.com";
const VIEWER = "viewer@example.com";
const STRANGER = "stranger@example.com";

let clock = 0;

/** The app with the sample deck published into it, and a way to call it as a person the way the page does. */
async function app() {
  const store = createDeckStore(memoryFiles(), { now: () => new Date(Date.UTC(2026, 11, 14, 12, 0, clock++)) });
  await store.publish({
    caller: { principal: OWNER },
    id: ID,
    files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }],
    grants: [
      { principal: ANNA, level: "CAN_EDIT" },
      { principal: BEN, level: "CAN_EDIT" },
      { principal: VIEWER, level: "CAN_VIEW" },
    ],
  });
  const server = createHostedServer({
    store,
    identify: (headers) => (headers["x-user"] ? { principal: headers["x-user"] } : null),
    allowedOrigins: [APP],
    serverInfo: { name: "toolbar-test", version: "0" },
  });
  /** @param {string} who @param {string} method @param {string} route @param {unknown} [body] @param {Record<string, string>} [headers] */
  async function call(who, method, route, body, headers = { origin: APP, "sec-fetch-site": "same-origin" }) {
    const answer = await server.handle({
      method,
      url: `/api/decks/${ID}/toolbar${route}`,
      headers: { "x-user": who, ...headers },
      body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)),
    });
    return { status: answer.status, body: JSON.parse(answer.body.toString("utf8")) };
  }
  /** A page of the app as a person asks for it: the Edit page, or the deck's review document. */
  async function page(who, route) {
    const answer = await server.handle({
      method: "GET",
      url: `/deck/${ID}/${route}`,
      headers: { "x-user": who, accept: "text/html" },
    });
    return { status: answer.status, html: answer.body.toString("utf8") };
  }
  return { store, call, page };
}

const move = (slide_id, direction) => ({ type: "slide-op", op: "move", slide_id, direction });
const baseOf = (state, ...ids) =>
  Object.fromEntries(ids.map((id) => [id, state.slides.find((s) => s.slide_id === id).hash]));
const versionsOf = (store) => store.listVersions({ principal: OWNER }, ID, { limit: 50 }).versions;
const orderOf = (store) => store.workingCopy({ principal: OWNER }, ID).slides.map((s) => s.slide_id);

test("a toolbar change by an editor lands as a version signed with them and named for what it did, seen by everyone", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const [first, second] = state.slides;
  const done = await call(ANNA, "POST", "/edits", {
    items: [move(second.slide_id, "up")],
    base: baseOf(state, second.slide_id),
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.version, 2);
  assert.equal(done.body.summary, "slide 1: move up");
  assert.deepEqual(
    done.body.slides.slice(0, 2).map((s) => s.slide_id),
    [second.slide_id, first.slide_id],
  );
  assert.deepEqual(done.body.undo, { version: 2, summary: "slide 1: move up" });
  // Everyone reading the deck now sees the new order, and the version names its author and change.
  assert.deepEqual(orderOf(store).slice(0, 2), [second.slide_id, first.slide_id]);
  const [newest] = versionsOf(store);
  assert.deepEqual(
    [newest.version, newest.author, newest.action, newest.note, newest.slides_touched.includes(second.slide_id)],
    [2, ANNA, "toolbar", "slide 1: move up", true],
  );
});

test("a text edit and the motion switch are toolbar changes too, applied together or not at all", async () => {
  const { store, call } = await app();
  const state = (await call(OWNER, "GET", "")).body;
  const slide = store.workingCopy({ principal: OWNER }, ID).slides[1];
  const $ = cheerio.load(slide.html);
  const heading = $("h1, h2").first().text().replace(/\s+/g, " ").trim();
  const text = {
    type: "slide-text-edit",
    slide_id: slide.slide_id,
    node: `n-${slide.slide_id}-1`,
    before: heading,
    after: "Cleaner air, sooner",
  };
  const refused = await call(OWNER, "POST", "/edits", {
    items: [text, move("deadbeef", "up")],
    base: { ...baseOf(state, slide.slide_id), deadbeef: "0" },
  });
  assert.equal(refused.status, 409);
  assert.equal(versionsOf(store).length, 1);
  const done = await call(OWNER, "POST", "/edits", {
    items: [text, { type: "deck-op", op: "motion", enabled: false }],
    base: baseOf(state, slide.slide_id),
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.summary, "2 changes on slide 2 and the deck");
  assert.match(store.workingCopy({ principal: OWNER }, ID).slides[1].html, /Cleaner air, sooner/);
});

test("a change made on a slide that moved on since the page read it is refused, naming the slide, and changes nothing", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const [, b, c] = state.slides;
  // Ben changes slide b after both pages read the deck.
  assert.equal(
    (
      await call(BEN, "POST", "/edits", {
        items: [{ type: "slide-op", op: "skip", slide_id: b.slide_id, skip: true }],
        base: baseOf(state, b.slide_id),
      })
    ).status,
    200,
  );
  const stale = await call(ANNA, "POST", "/edits", {
    items: [{ type: "slide-op", op: "skip", slide_id: b.slide_id, skip: false }],
    base: baseOf(state, b.slide_id),
  });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, new RegExp(`slide ${b.slide_id} changed`));
  assert.equal(versionsOf(store).length, 2);
  // A change to a slide nobody else touched still lands from the same stale page.
  const other = await call(ANNA, "POST", "/edits", {
    items: [{ type: "slide-op", op: "skip", slide_id: c.slide_id, skip: true }],
    base: baseOf(state, c.slide_id),
  });
  assert.equal(other.status, 200);
  assert.equal(versionsOf(store).length, 3);
});

test("a change with no hash for a slide it touches is refused rather than guessed", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const refused = await call(ANNA, "POST", "/edits", { items: [move(state.slides[1].slide_id, "up")], base: {} });
  assert.equal(refused.status, 400);
  assert.equal(versionsOf(store).length, 1);
});

test("the toolbar does not carry changes that need judgement: those stay with the agent tools", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const id = state.slides[0].slide_id;
  for (const target of [
    { type: "slide-op", op: "variant", slide_id: id },
    { type: "something-else", slide_id: id },
  ]) {
    const refused = await call(ANNA, "POST", "/edits", { items: [target], base: baseOf(state, id) });
    assert.equal(refused.status, 400, JSON.stringify(target));
  }
  assert.equal(versionsOf(store).length, 1);
});

test("two editors changing different slides at the same moment both land", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const [, b, c] = state.slides;
  const skip = (id) => ({
    items: [{ type: "slide-op", op: "skip", slide_id: id, skip: true }],
    base: baseOf(state, id),
  });
  const [one, two] = await Promise.all([
    call(ANNA, "POST", "/edits", skip(b.slide_id)),
    call(BEN, "POST", "/edits", skip(c.slide_id)),
  ]);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.deepEqual(
    versionsOf(store)
      .slice(0, 2)
      .map((v) => v.author)
      .sort(),
    [ANNA, BEN],
  );
});

test("Undo restores the version before the change as a new version, and nothing is deleted", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const second = state.slides[1];
  const before = orderOf(store);
  const done = await call(ANNA, "POST", "/edits", {
    items: [move(second.slide_id, "up")],
    base: baseOf(state, second.slide_id),
  });
  const undone = await call(ANNA, "POST", "/undo", { version: done.body.version });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.version, 3);
  assert.equal(undone.body.restored_from, 1);
  assert.equal(undone.body.undo, null);
  assert.deepEqual(orderOf(store), before);
  assert.deepEqual(
    versionsOf(store).map((v) => [v.version, v.author, v.action, v.note]),
    [
      [3, ANNA, "restore", "Undid: slide 1: move up"],
      [2, ANNA, "toolbar", "slide 1: move up"],
      [1, OWNER, "publish", "Published from a local deck"],
    ],
  );
  // The undone change is still a version and can be restored by an agent's restore_version.
  assert.equal(store.listVersions({ principal: OWNER }, ID).total, 3);
});

test("Undo is refused once anyone has changed the deck since, or when the change was someone else's", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const [, b, c] = state.slides;
  const skip = (id) => ({
    items: [{ type: "slide-op", op: "skip", slide_id: id, skip: true }],
    base: baseOf(state, id),
  });
  const mine = await call(ANNA, "POST", "/edits", skip(b.slide_id));
  assert.equal((await call(BEN, "POST", "/undo", { version: mine.body.version })).status, 409);
  await call(BEN, "POST", "/edits", skip(c.slide_id));
  const late = await call(ANNA, "POST", "/undo", { version: mine.body.version });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /your own latest change/);
  assert.equal(versionsOf(store).length, 3);
  assert.equal((await call(ANNA, "GET", "")).body.undo, null);
});

test("a viewer is offered no toolbar and cannot change or undo; a stranger is told there is no such deck", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const id = state.slides[1].slide_id;
  const change = { items: [move(id, "up")], base: baseOf(state, id) };
  /** @type {[string, string, unknown?][]} */
  const requests = [
    ["", "GET"],
    ["/edits", "POST", change],
    ["/undo", "POST", { version: 1 }],
  ];
  for (const [route, method, body] of requests) {
    const viewer = await call(VIEWER, method, route, body);
    assert.equal(viewer.status, 403, `${method} ${route}`);
    assert.match(viewer.body.error, /CAN_EDIT/);
    const stranger = await call(STRANGER, method, route, body);
    assert.equal(stranger.status, 404, `${method} ${route}`);
  }
  assert.equal(versionsOf(store).length, 1);
});

test("only the app's own page can post a change: no origin, another site's origin and a cross-site fetch are refused", async () => {
  const { store, call } = await app();
  const state = (await call(ANNA, "GET", "")).body;
  const id = state.slides[1].slide_id;
  const change = { items: [move(id, "up")], base: baseOf(state, id) };
  for (const headers of [
    {},
    { origin: "https://evil.example.com" },
    { origin: APP, "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-origin" },
  ]) {
    const refused = await call(ANNA, "POST", "/edits", change, headers);
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.equal((await call(ANNA, "POST", "/undo", { version: 1 }, headers)).status, 403);
  }
  assert.equal(versionsOf(store).length, 1);
});

test("an editor's page is built with the toolbar and each slide's hash, a viewer's without, and a deck the app does not hold gets none", async () => {
  const { page } = await app();
  const sessionOf = (html) => JSON.parse(cheerio.load(html)("script[type='application/json']").first().text());

  const editorPage = await page(ANNA, "edit");
  assert.equal(sessionOf(editorPage.html).hosted.toolbarUrl, `/api/decks/${ID}/toolbar`);
  const editorDoc = cheerio.load((await page(ANNA, "artifact/index.html")).html);
  const slides = editorDoc(".slide[data-slide-id]");
  assert.ok(slides.length > 1);
  assert.equal(editorDoc(".ls-slide-tools").length, slides.length, "a toolbar over every slide");
  slides.each((_, slide) => assert.match(slide.attribs["data-ls-hash"], /^[0-9a-f]{8,}$/));

  assert.equal(sessionOf((await page(VIEWER, "edit")).html).hosted.toolbarUrl, "");
  const viewerDoc = cheerio.load((await page(VIEWER, "artifact/index.html")).html);
  assert.equal(viewerDoc(".ls-slide-tools, [data-ls-hash], .ls-add-slide").length, 0, "a viewer's build has no tools");
});

test("a review copy, whose source stays on its owner's computer, gets no toolbar, whoever opens it", async () => {
  const files = memoryFiles();
  await createDeckStore(files, {}).publish({
    caller: { principal: OWNER },
    id: ID,
    files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }],
    grants: [{ principal: ANNA, level: "CAN_EDIT" }],
  });
  const store = await loadAsReviewCopy(files, ID);
  const server = createHostedServer({
    store,
    identify: (headers) => ({ principal: headers["x-user"] }),
    allowedOrigins: [APP],
    serverInfo: { name: "toolbar-test", version: "0" },
  });
  const answer = await server.handle({
    method: "GET",
    url: `/deck/${ID}/artifact/index.html`,
    headers: { "x-user": ANNA, accept: "text/html" },
  });
  assert.equal(cheerio.load(answer.body.toString("utf8"))(".ls-slide-tools").length, 0);
});
