// The hosted app's slide frames, files and presentation, and the cross-site refusal on its write
// routes. Called in process, no port.
// Intent: the task's words (remove the hosted list page, deck page and comment forms, keeping the
// sandboxed slide frames, Present, file serving and the tightened Origin and Referer guard on /mcp
// and publish; a deck the caller cannot see answers No such deck).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const OWNER = { principal: "owner@example.com" };
const EDITOR = { principal: "editor@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const STRANGER = { principal: "stranger@example.com" };
const ROLES = { owner: OWNER, editor: EDITOR, viewer: VIEWER, stranger: STRANGER };
const DECK = "cleaner-air-1234abcd";
const FIRST_SLIDE = "30d1c167";
const ORIGIN = "https://review.example.com";

const deckFiles = (html = SAMPLE) => [
  { path: "deck.html", bytes: Buffer.from(html) },
  { path: "theme/theme.css", bytes: Buffer.from("body.deck{color:#123}") },
  { path: "theme/font.woff2", bytes: Buffer.from("wOF2") },
];

/** @param {{ groupsFor?: (caller: any, headers: any) => string[] }} [options] */
async function fixture({ groupsFor } = {}) {
  const store = createDeckStore(memoryFiles(), { now: () => new Date("2026-12-14T09:00:00Z") });
  await store.publish({
    caller: OWNER,
    id: DECK,
    files: deckFiles(),
    grants: [
      { principal: EDITOR.principal, level: "CAN_EDIT" },
      { principal: VIEWER.principal, level: "CAN_VIEW" },
    ],
  });
  const { handle } = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    groupsFor,
    allowedOrigins: [ORIGIN],
    serverInfo: { name: "test-review", version: "0" },
  });
  return { store, handle };
}

const as = (caller, extra = {}) => ({ "x-forwarded-email": caller.principal, accept: "text/html", ...extra });
const text = (answer) => answer.body.toString("utf8");
const get = (handle, caller, url, extra) => handle({ method: "GET", url, headers: as(caller, extra) });
const postJson = (handle, caller, url, payload, extra = {}) =>
  handle({
    method: "POST",
    url,
    headers: as(caller, { "content-type": "application/json", ...extra }),
    body: Buffer.from(JSON.stringify(payload)),
  });
const mcpComment = (handle, caller, extra) =>
  postJson(
    handle,
    caller,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_comment", arguments: { deck: DECK, slide: FIRST_SLIDE, text: "Hello" } },
    },
    extra,
  );

test("a deck's frames, files and presentation answer a sandbox policy without allow-same-origin", async () => {
  const { handle } = await fixture();
  const frame = await get(handle, OWNER, `/deck/${DECK}/slides/2`);
  assert.equal(frame.headers["content-security-policy"], "sandbox allow-scripts; frame-ancestors 'self'");
  const file = await get(handle, OWNER, `/deck/${DECK}/files/theme/theme.css`);
  assert.equal(file.headers["content-security-policy"], "sandbox allow-scripts");
  const present = await get(handle, OWNER, `/deck/${DECK}/present/`);
  assert.equal(present.headers["content-security-policy"], "sandbox allow-scripts allow-popups");
  assert.equal(frame.headers["cache-control"], "no-store");
});

test("the list, deck page and comment forms are gone: those addresses answer as an unknown route", async () => {
  const { handle, store } = await fixture();
  assert.match(
    (await get(handle, VIEWER, "/")).headers["content-type"],
    /application\/json/,
    "/ is JSON even for a browser",
  );
  assert.equal((await get(handle, VIEWER, `/deck/${DECK}`)).status, 404);
  for (const route of [`/deck/${DECK}/comments`, `/deck/${DECK}/comments/c1/replies`]) {
    const answer = await handle({
      method: "POST",
      url: route,
      headers: as(VIEWER, { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }),
      body: Buffer.from("slide=30d1c167&text=hi"),
    });
    assert.equal(answer.status, 404, route);
  }
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);
});

test("a slide document holds only its slide, with the deck's files resolved against the deck's own route", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, VIEWER, `/deck/${DECK}/slides/3`);
  assert.equal(answer.status, 200);
  const $ = cheerio.load(text(answer));
  assert.equal($(".slide").length, 1);
  assert.equal($(".slide").attr("data-slide-id"), "8a42e40b");
  assert.equal($("base").attr("href"), `/deck/${DECK}/files/`);
  assert.equal($(".speaker-notes").length, 0);
  assert.equal($("link[rel=stylesheet]").attr("href"), "theme/theme.css");
  assert.equal((await get(handle, VIEWER, `/deck/${DECK}/slides/18`)).status, 404);
  assert.equal((await get(handle, VIEWER, `/deck/${DECK}/slides/0`)).status, 404);
});

test("a deck's own base tag cannot redirect where its files load from", async () => {
  const { handle, store } = await fixture();
  await store.publish({
    caller: OWNER,
    id: "base-deck",
    files: deckFiles(SAMPLE.replace("<head>", '<head><base href="https://elsewhere.example/">')),
  });
  const frame = cheerio.load(text(await get(handle, OWNER, "/deck/base-deck/slides/1")));
  assert.deepEqual(
    frame("base")
      .toArray()
      .map((b) => frame(b).attr("href")),
    ["/deck/base-deck/files/"],
  );
  const present = cheerio.load(text(await get(handle, OWNER, "/deck/base-deck/present/")));
  assert.equal(present("base").length, 0, "the presentation resolves files beside its own address");
});

test("the presentation serves the deck through the shared Present layer", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, VIEWER, `/deck/${DECK}/present/`);
  assert.equal(answer.status, 200);
  const html = text(answer);
  assert.equal(cheerio.load(html)(".slide").length, 17);
  assert.match(html, /data-deck-present/);
  assert.doesNotMatch(html, /"leave":/, "there is no page to leave to");
  assert.equal((await get(handle, VIEWER, `/deck/${DECK}/present`)).status, 200);
  // Its relative files, such as the theme, are served from beside it.
  const css = await get(handle, VIEWER, `/deck/${DECK}/present/theme/theme.css`);
  assert.equal(css.status, 200);
  assert.equal(text(css), "body.deck{color:#123}");
  assert.equal((await get(handle, STRANGER, `/deck/${DECK}/present/theme/theme.css`)).status, 404);
});

test("files come from the current version, with a type, and only inside the deck", async () => {
  const { handle } = await fixture();
  const css = await get(handle, VIEWER, `/deck/${DECK}/files/theme/theme.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers["content-type"], "text/css; charset=utf-8");
  assert.equal(text(css), "body.deck{color:#123}");
  assert.equal(css.headers["x-content-type-options"], "nosniff");
  assert.equal(css.headers["access-control-allow-origin"], undefined);

  const font = await get(handle, VIEWER, `/deck/${DECK}/files/theme/font.woff2`, {
    origin: "null",
    "sec-fetch-dest": "font",
  });
  assert.equal(font.headers["access-control-allow-origin"], "null");
  const otherOrigin = await get(handle, VIEWER, `/deck/${DECK}/files/theme/font.woff2`, {
    origin: "https://elsewhere.example",
    "sec-fetch-dest": "font",
  });
  assert.equal(otherOrigin.headers["access-control-allow-origin"], undefined);

  assert.equal((await get(handle, VIEWER, `/deck/${DECK}/files/theme/missing.css`)).status, 404);
  for (const tricky of [
    "../meta.json",
    "..%2Fmeta.json",
    "%2e%2e/meta.json",
    "theme/../../meta.json",
    "theme/%2e%2e%2f%2e%2e%2fmeta.json",
    ".hidden",
    "theme//theme.css",
    "theme%5C..%5Cdeck.html",
    "%00",
  ]) {
    const answer = await get(handle, VIEWER, `/deck/${DECK}/files/${tricky}`);
    assert.ok([400, 404].includes(answer.status), `${tricky} answered ${answer.status}`);
    assert.doesNotMatch(text(answer), /"owner"|"grants"|"versions"/, `${tricky} leaked the deck record`);
  }
});

test("every route answers each role as the deck's permissions say, and a stranger always reads No such deck", async () => {
  const { handle } = await fixture();
  const routes = {
    deckPage: { method: "GET", url: `/deck/${DECK}` },
    frame: { method: "GET", url: `/deck/${DECK}/slides/1` },
    present: { method: "GET", url: `/deck/${DECK}/present/` },
    presentNoSlash: { method: "GET", url: `/deck/${DECK}/present` },
    asset: { method: "GET", url: `/deck/${DECK}/files/theme/theme.css` },
    unknownSubpath: { method: "GET", url: `/deck/${DECK}/nothing` },
    badMethod: { method: "POST", url: `/deck/${DECK}/slides/1`, fields: {} },
  };
  // Expected status per role: the same for owner, editor and viewer, since every route here
  // needs only CAN_VIEW; a stranger gets 404 from each. The bare deck address serves nothing.
  const expected = {
    deckPage: [404, 404, 404, 404],
    frame: [200, 200, 200, 404],
    present: [200, 200, 200, 404],
    presentNoSlash: [200, 200, 200, 404],
    asset: [200, 200, 200, 404],
    unknownSubpath: [404, 404, 404, 404],
    badMethod: [404, 404, 404, 404],
  };
  const missing = {};
  for (const [name, route] of Object.entries(routes)) {
    const seen = [];
    for (const [role, caller] of Object.entries(ROLES)) {
      const answer =
        route.method === "GET"
          ? await get(handle, caller, route.url)
          : await postJson(handle, caller, route.url, route.fields);
      seen.push(answer.status);
      if (role === "stranger") missing[name] = text(answer);
    }
    assert.deepEqual(seen, expected[name], name);
  }
  // The stranger's answer is the one for a deck that does not exist, byte for byte, so a deck
  // name cannot be told from a made-up one.
  for (const [name, route] of Object.entries(routes)) {
    const none = route.url.replace(DECK, "no-such-deck");
    const answer =
      route.method === "GET" ? await get(handle, STRANGER, none) : await postJson(handle, STRANGER, none, route.fields);
    assert.equal(text(answer), missing[name], `${name}: unknown and hidden decks read alike`);
    assert.match(missing[name], /No such deck/, name);
  }
});

test("a caller with no identity is refused every deck route before anything is read", async () => {
  const { handle } = await fixture();
  for (const [method, url] of [
    ["GET", "/"],
    ["GET", `/deck/${DECK}`],
    ["GET", `/deck/${DECK}/slides/1`],
    ["GET", `/deck/${DECK}/files/theme/theme.css`],
    ["GET", `/deck/${DECK}/present/`],
    ["POST", "/mcp"],
  ]) {
    const answer = await handle({
      method,
      url,
      headers: { accept: "text/html", origin: ORIGIN, "content-type": "application/json" },
    });
    assert.equal(answer.status, 401, `${method} ${url}`);
    assert.doesNotMatch(text(answer), /Cleaner air/);
  }
});

test("an unexpected failure on a page shows no details", async () => {
  const broken = createHostedServer({
    store: /** @type {any} */ ({
      readable() {
        throw new Error("secret internals");
      },
    }),
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    serverInfo: { name: "test-review", version: "0" },
  });
  const answer = await get(broken.handle, VIEWER, `/deck/${DECK}/slides/1`);
  assert.equal(answer.status, 500);
  assert.doesNotMatch(text(answer), /secret internals/);
  assert.match(answer.headers["content-type"], /text\/html/);
});

test("an address that does not decode is no such deck, not an error", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, VIEWER, "/deck/%E0%A4%A");
  assert.equal(answer.status, 404);
  assert.match(text(answer), /No such deck/);
  assert.equal((await get(handle, VIEWER, "/deck/%E0%A4%A/slides/1")).status, 404);
});

test("access that comes from a group or from opening the deck to the app reaches the frames, and ends when it is taken away", async () => {
  const members = new Set(["viewer@example.com"]);
  const { handle, store } = await fixture({
    groupsFor: (caller) => (members.has(caller.principal) ? ["reviewers"] : []),
  });
  const GROUP_DECK = "group-deck";
  await store.publish({
    caller: OWNER,
    id: GROUP_DECK,
    files: deckFiles(),
    grants: /** @type {any} */ ([{ principal: "reviewers", kind: "group", level: "CAN_VIEW" }]),
  });
  assert.equal((await get(handle, VIEWER, `/deck/${GROUP_DECK}/slides/1`)).status, 200);
  assert.equal((await mcpComment(handle, VIEWER)).status, 200, "a group member reaches the MCP door too");
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/slides/1`)).status, 404);

  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: "CAN_VIEW" });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/slides/1`)).status, 200);
  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: null });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/slides/1`)).status, 404);

  members.delete("viewer@example.com");
  assert.equal(
    (await get(handle, VIEWER, `/deck/${GROUP_DECK}/slides/1`)).status,
    404,
    "leaving the group ends access on the next request",
  );
  assert.equal((await get(handle, VIEWER, `/deck/${GROUP_DECK}/files/theme/theme.css`)).status, 404);
});

test("a write from another site is refused on /mcp and publish, whichever header says so, and stores nothing", async () => {
  const { handle, store } = await fixture();
  const publish = (extra) =>
    postJson(
      handle,
      EDITOR,
      `/api/decks/${DECK}/versions`,
      { files: deckFiles().map((file) => ({ path: file.path, base64: file.bytes.toString("base64") })) },
      extra,
    );
  const refused = [
    { origin: "https://evil.example" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: ORIGIN, "sec-fetch-site": "cross-site" },
    { referer: "https://evil.example/page" },
    { referer: "not a url" },
  ];
  for (const extra of refused) {
    const answers = { mcp: await mcpComment(handle, VIEWER, extra), publish: await publish(extra) };
    for (const [name, answer] of Object.entries(answers)) {
      assert.equal(answer.status, 403, `${name} ${JSON.stringify(extra)}`);
      assert.match(text(answer), /Cross-site request refused/);
    }
  }
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);
  assert.equal(store.readable(OWNER, DECK).meta.versions.length, 1);

  const allowed = [
    {},
    { origin: ORIGIN },
    { origin: ORIGIN, "sec-fetch-site": "same-origin" },
    { referer: `${ORIGIN}/somewhere` },
  ];
  for (const extra of allowed) {
    assert.equal((await mcpComment(handle, VIEWER, extra)).status, 200, JSON.stringify(extra));
  }
  assert.equal((await publish({ origin: ORIGIN })).status, 200);
});
