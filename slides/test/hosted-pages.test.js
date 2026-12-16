// The hosted review's browser pages (slice 3): what a person sees at `/` and `/deck/<id>`, the
// sandboxed frames and files behind them, and the two form posts. Called in process, no port.
// Intent: the task's words ("Comment text is always escaped; form posts are same-origin guarded;
// every page and asset goes through the deck store's readable/permission check, and a deck the
// caller cannot see answers No such deck").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { esc } from "../src/hosted/pages.js";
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
const FORM = "application/x-www-form-urlencoded";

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
const post = (handle, caller, url, fields, extra = {}) =>
  handle({
    method: "POST",
    url,
    headers: as(caller, { "content-type": FORM, origin: ORIGIN, ...extra }),
    body: Buffer.from(new URLSearchParams(fields).toString()),
  });
const comment = (handle, caller, body, slide = FIRST_SLIDE) =>
  post(handle, caller, `/deck/${DECK}/comments`, { slide, version: "1", text: body });

test("the list shows only the decks the caller can see, with their access and open comments", async () => {
  const { handle, store } = await fixture();
  await store.publish({ caller: STRANGER, id: "private-deck", files: deckFiles(), title: "Stranger's private deck" });
  await comment(handle, VIEWER, "One open comment");

  const asViewer = cheerio.load(text(await get(handle, VIEWER, "/")));
  const rows = asViewer("tbody tr");
  assert.equal(rows.length, 1);
  assert.equal(rows.find("a").attr("href"), `/deck/${DECK}`);
  assert.equal(rows.find("a").text(), "Cleaner air, sooner");
  assert.deepEqual(
    rows
      .find("td")
      .toArray()
      .map((td) => asViewer(td).text()),
    ["Cleaner air, sooner", "owner@example.com", "Can view", "v1, 2026-12-14 09:00 UTC", "1"],
  );
  assert.doesNotMatch(asViewer.html(), /Stranger's private deck/);

  const asStranger = cheerio.load(text(await get(handle, STRANGER, "/")));
  assert.equal(asStranger("tbody tr").length, 1);
  assert.match(asStranger("tbody").text(), /Stranger's private deck/);
  assert.doesNotMatch(asStranger.html(), /Cleaner air/);
});

test("the root keeps answering JSON to a client that does not ask for a page", async () => {
  const { handle } = await fixture();
  const answer = await handle({ method: "GET", url: "/", headers: { "x-forwarded-email": VIEWER.principal } });
  assert.equal(answer.status, 200);
  assert.match(answer.headers["content-type"], /application\/json/);
  assert.equal(JSON.parse(text(answer)).decks, 1);
});

test("a deck page shows every slide in a sandboxed frame with its comments, authors and times", async () => {
  const { handle } = await fixture();
  await comment(handle, VIEWER, "Make the title shorter");
  await post(handle, EDITOR, `/deck/${DECK}/comments/c1/replies`, { text: "Agreed" });

  const answer = await get(handle, VIEWER, `/deck/${DECK}`);
  assert.equal(answer.status, 200);
  const $ = cheerio.load(text(answer));
  const frames = $("iframe");
  assert.equal(frames.length, 17);
  assert.equal(frames.first().attr("src"), `/deck/${DECK}/slides/1`);
  assert.equal($("h1").text(), "Cleaner air, sooner");
  assert.match($(".bar").text(), /Version 1, published 2026-12-14 09:00 UTC/);
  assert.match($(".bar").text(), /Can view/);
  assert.equal($(".bar a").text(), "Present");
  assert.equal($(".bar a").attr("href"), `/deck/${DECK}/present/`);

  const thread = $("#c1");
  assert.equal(thread.find(".who").first().text(), "viewer@example.com");
  assert.equal(thread.find("time").first().attr("datetime"), "2026-12-14T09:00:00.000Z");
  assert.equal(thread.find(".text").first().text(), "Make the title shorter");
  assert.equal(thread.find(".reply .who").text(), "editor@example.com");
  assert.equal(thread.find(".reply .text").text(), "Agreed");
  assert.equal($("#slide-1 #c1").length, 1, "the comment sits under its slide");
  assert.equal($("#slide-2 .thread").length, 0);
  // One comment form per slide and one reply form per comment, each posting to this app.
  assert.equal($("form[action$='/comments'] textarea[name=text]").length, 17);
  assert.equal($("form[action$='/comments/c1/replies']").length, 1);
  assert.equal($("form[method=post]").length, 18);
});

test("a deck's frames are sandboxed without allow-same-origin and the page itself runs no script", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, OWNER, `/deck/${DECK}`);
  const $ = cheerio.load(text(answer));
  for (const frame of $("iframe").toArray()) assert.equal($(frame).attr("sandbox"), "allow-scripts");
  assert.equal($("script").length, 0);
  assert.equal($("[onclick], [onerror], [onload]").length, 0);
  const policy = answer.headers["content-security-policy"];
  assert.match(policy, /default-src 'none'/);
  assert.doesNotMatch(policy, /script-src/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /form-action 'self'/);
  assert.equal(answer.headers["cache-control"], "no-store");

  const frame = await get(handle, OWNER, `/deck/${DECK}/slides/2`);
  assert.equal(frame.headers["content-security-policy"], "sandbox allow-scripts; frame-ancestors 'self'");
  const file = await get(handle, OWNER, `/deck/${DECK}/files/theme/theme.css`);
  assert.equal(file.headers["content-security-policy"], "sandbox allow-scripts");
  const present = await get(handle, OWNER, `/deck/${DECK}/present/`);
  assert.equal(present.headers["content-security-policy"], "sandbox allow-scripts allow-popups");
});

test("comment text, authors, titles and slide titles reach the page only as text", async () => {
  const { handle, store } = await fixture();
  const attack = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
  await comment(handle, VIEWER, attack);
  await post(handle, VIEWER, `/deck/${DECK}/comments/c1/replies`, { text: attack });
  const hostile = { principal: `<b onmouseover=alert(3)>"x"@example.com` };
  await store.publish({
    caller: hostile,
    id: "hostile-deck",
    files: deckFiles(
      SAMPLE.replace("<h1>Cleaner air, <span>sooner</span></h1>", "<h1>&lt;i&gt;heading&lt;/i&gt;</h1>"),
    ),
    title: `<u>Title</u>`,
    grants: [{ principal: VIEWER.principal, level: "CAN_VIEW" }],
  });
  await post(handle, hostile, "/deck/hostile-deck/comments", { slide: FIRST_SLIDE, version: "1", text: attack });

  for (const url of ["/", `/deck/${DECK}`]) {
    const html = text(await get(handle, VIEWER, url));
    const $ = cheerio.load(html);
    assert.equal($("script, img, u, b").length, 0, `${url}: no element came from written text`);
    assert.equal($("[onerror], [onmouseover]").length, 0, `${url}: no handler came from written text`);
    assert.ok(html.includes(esc(attack)) || url === "/", `${url}: the text is there, escaped`);
  }
  const $ = cheerio.load(text(await get(handle, VIEWER, `/deck/${DECK}`)));
  assert.equal($("#c1 .text").first().text(), attack);
  assert.equal($("#c1 .reply .text").text(), attack);

  const hostilePage = cheerio.load(text(await get(handle, VIEWER, "/deck/hostile-deck")));
  assert.equal(hostilePage("h1").text(), "<u>Title</u>");
  assert.equal(hostilePage(".who").first().text(), hostile.principal.toLowerCase());
  assert.equal(hostilePage("b, u, i").length, 0);
  assert.match(hostilePage("#slide-1 h2").text(), /<i>heading<\/i>/);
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
  assert.ok(html.includes(`/deck/${DECK}`), "Exit leads back to the review page");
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

test("a comment form adds a signed comment the agents see too, and answers by going back to the page", async () => {
  const { handle } = await fixture();
  const sent = await comment(handle, VIEWER, "  Tighten this up  ");
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.location, `/deck/${DECK}#c1`);

  const listed = await handle({
    method: "POST",
    url: "/mcp",
    headers: { "x-forwarded-email": OWNER.principal },
    body: Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_comments", arguments: { deck: DECK } },
      }),
    ),
  });
  const result = JSON.parse(text(listed)).result;
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.comments[0].author, "viewer@example.com");
  assert.equal(payload.comments[0].text, "Tighten this up");
  assert.equal(payload.comments[0].slide_id, FIRST_SLIDE);

  const reply = await post(handle, VIEWER, `/deck/${DECK}/comments/c1/replies`, { text: "Because it wraps" });
  assert.equal(reply.status, 303);
  assert.equal(reply.headers.location, `/deck/${DECK}#c1`);
});

test("a form that cannot be taken says so on a page and stores nothing", async () => {
  const { handle, store } = await fixture();
  const empty = await comment(handle, VIEWER, "   ");
  assert.equal(empty.status, 400);
  assert.match(text(empty), /A comment needs some text/);
  const noSlide = await comment(handle, VIEWER, "hello", "nope");
  assert.equal(noSlide.status, 404);
  const noComment = await post(handle, VIEWER, `/deck/${DECK}/comments/c99/replies`, { text: "hi" });
  assert.equal(noComment.status, 404);
  const wrongType = await handle({
    method: "POST",
    url: `/deck/${DECK}/comments`,
    headers: as(VIEWER, { "content-type": "application/json", origin: ORIGIN }),
    body: Buffer.from("{}"),
  });
  assert.equal(wrongType.status, 400);
  const huge = await post(handle, VIEWER, `/deck/${DECK}/comments`, { slide: FIRST_SLIDE, text: "x".repeat(40_000) });
  assert.equal(huge.status, 413);
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);
});

test("form posts from another site are refused, whichever header says so, and store nothing", async () => {
  const { handle, store } = await fixture();
  const fields = { slide: FIRST_SLIDE, version: "1", text: "forged" };
  const url = `/deck/${DECK}/comments`;
  const refused = [
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: undefined, "sec-fetch-site": "cross-site" },
    { origin: undefined, "sec-fetch-site": "same-site" },
    { origin: ORIGIN, "sec-fetch-site": "cross-site" },
    { origin: undefined, referer: "https://evil.example/page" },
    { origin: undefined, referer: "not a url" },
  ];
  for (const extra of refused) {
    const answer = await post(handle, VIEWER, url, fields, extra);
    assert.equal(answer.status, 403, JSON.stringify(extra));
    assert.match(text(answer), /Cross-site request refused/);
  }
  const reply = await post(handle, VIEWER, `${url}/c1/replies`, { text: "forged" }, { origin: "https://evil.example" });
  assert.equal(reply.status, 403);
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);

  const allowed = [
    { origin: ORIGIN },
    { origin: undefined },
    { origin: ORIGIN, "sec-fetch-site": "same-origin" },
    { origin: undefined, referer: `${ORIGIN}/deck/${DECK}` },
  ];
  for (const extra of allowed) {
    assert.equal((await post(handle, VIEWER, url, fields, extra)).status, 303, JSON.stringify(extra));
  }
});

test("a comment on a slide that was removed or changed is shown flagged, never dropped", async () => {
  const { handle, store } = await fixture();
  await comment(handle, VIEWER, "About slide one");
  await comment(handle, VIEWER, "About slide two", "5e7e909a");
  const changed = SAMPLE.replace(/(data-slide-id="5e7e909a"[^>]*>)/, "$1<p>Edited since</p>");
  const removed = changed.replace(
    /<div class="slide slide-cover"[^>]*data-slide-id="30d1c167"[\s\S]*?(?=<div class="slide slide-content" id="slide-2")/,
    "",
  );
  assert.notEqual(removed, changed);
  await store.publish({ caller: OWNER, id: DECK, files: deckFiles(removed) });

  const $ = cheerio.load(text(await get(handle, VIEWER, `/deck/${DECK}`)));
  assert.match($("#removed-slides #c1").text(), /About slide one/);
  assert.match($("#removed-slides #c1 .flag").text(), /removed from the deck \(since version 2\)/);
  assert.match($("#c2 .flag").text(), /changed since the comment was made \(since version 2\)/);
  assert.equal($("#slide-1 #c2").length, 1, "a changed slide keeps its comment under it");
});

test("every route answers each role as the deck's permissions say, and a stranger always reads No such deck", async () => {
  const { handle, store } = await fixture();
  await comment(handle, OWNER, "A thread to reply to");
  const routes = {
    deckPage: { method: "GET", url: `/deck/${DECK}` },
    frame: { method: "GET", url: `/deck/${DECK}/slides/1` },
    present: { method: "GET", url: `/deck/${DECK}/present/` },
    presentNoSlash: { method: "GET", url: `/deck/${DECK}/present` },
    asset: { method: "GET", url: `/deck/${DECK}/files/theme/theme.css` },
    comment: { method: "POST", url: `/deck/${DECK}/comments`, fields: { slide: FIRST_SLIDE, text: "Hi" } },
    reply: { method: "POST", url: `/deck/${DECK}/comments/c1/replies`, fields: { text: "Hi" } },
    unknownSubpath: { method: "GET", url: `/deck/${DECK}/nothing` },
    badMethod: { method: "POST", url: `/deck/${DECK}/slides/1`, fields: {} },
  };
  // Expected status per role: the same for owner, editor and viewer, since every page action here
  // needs only CAN_VIEW; a stranger gets 404 from each.
  const expected = {
    deckPage: [200, 200, 200, 404],
    frame: [200, 200, 200, 404],
    present: [200, 200, 200, 404],
    presentNoSlash: [200, 200, 200, 404],
    asset: [200, 200, 200, 404],
    comment: [303, 303, 303, 404],
    reply: [303, 303, 303, 404],
    unknownSubpath: [404, 404, 404, 404],
    badMethod: [404, 404, 404, 404],
  };
  const missing = {};
  for (const [name, route] of Object.entries(routes)) {
    const seen = [];
    for (const [role, caller] of Object.entries(ROLES)) {
      const before = store.listComments(OWNER, { deck: DECK, status: "all" }).matching;
      const answer =
        route.method === "GET"
          ? await get(handle, caller, route.url)
          : await post(handle, caller, route.url, route.fields);
      seen.push(answer.status);
      if (role === "stranger") {
        missing[name] = text(answer);
        assert.equal(
          store.listComments(OWNER, { deck: DECK, status: "all" }).matching,
          before,
          `${name}: stranger wrote`,
        );
      }
    }
    assert.deepEqual(seen, expected[name], name);
  }
  // The stranger's answer is the one for a deck that does not exist, byte for byte, so a deck
  // name cannot be told from a made-up one.
  for (const [name, route] of Object.entries(routes)) {
    const none = route.url.replace(DECK, "no-such-deck");
    const answer =
      route.method === "GET" ? await get(handle, STRANGER, none) : await post(handle, STRANGER, none, route.fields);
    assert.equal(text(answer), missing[name], `${name}: unknown and hidden decks read alike`);
    assert.match(missing[name], /No such deck/, name);
  }
});

test("a caller with no identity is refused every page and form before anything is read", async () => {
  const { handle } = await fixture();
  for (const [method, url] of [
    ["GET", "/"],
    ["GET", `/deck/${DECK}`],
    ["GET", `/deck/${DECK}/slides/1`],
    ["GET", `/deck/${DECK}/files/theme/theme.css`],
    ["GET", `/deck/${DECK}/present/`],
    ["POST", `/deck/${DECK}/comments`],
    ["POST", `/deck/${DECK}/comments/c1/replies`],
  ]) {
    const answer = await handle({
      method,
      url,
      headers: { accept: "text/html", origin: ORIGIN, "content-type": FORM },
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
  const answer = await get(broken.handle, VIEWER, `/deck/${DECK}`);
  assert.equal(answer.status, 500);
  assert.doesNotMatch(text(answer), /secret internals/);
  assert.match(answer.headers["content-type"], /text\/html/);
});

test("an address that does not decode is no such deck, not an error", async () => {
  const { handle } = await fixture();
  const answer = await get(handle, VIEWER, "/deck/%E0%A4%A");
  assert.equal(answer.status, 404);
  assert.match(text(answer), /No such deck/);
  assert.equal((await post(handle, VIEWER, `/deck/${DECK}/comments/%E0%A4%A/replies`, { text: "x" })).status, 404);
});

test("access that comes from a group or from opening the deck to the app reaches the pages, and ends when it is taken away", async () => {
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
  const asGroupMember = await get(handle, VIEWER, `/deck/${GROUP_DECK}`);
  assert.equal(asGroupMember.status, 200);
  const sent = await post(handle, VIEWER, `/deck/${GROUP_DECK}/comments`, {
    slide: FIRST_SLIDE,
    version: "1",
    text: "From the group",
  });
  assert.equal(sent.status, 303);
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}`)).status, 404);

  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: "CAN_VIEW" });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}`)).status, 200);
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/slides/1`)).status, 200);
  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: null });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}`)).status, 404);

  members.delete("viewer@example.com");
  assert.equal(
    (await get(handle, VIEWER, `/deck/${GROUP_DECK}`)).status,
    404,
    "leaving the group ends access on the next request",
  );
  assert.equal((await get(handle, VIEWER, `/deck/${GROUP_DECK}/files/theme/theme.css`)).status, 404);
});
