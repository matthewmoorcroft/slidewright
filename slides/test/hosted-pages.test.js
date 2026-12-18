// The hosted app's browser pages: the library at `/`, each deck's Edit page (the local app's own
// review chrome, served read and comment only), the review document and annotation script behind
// it, the routes it calls, and the sandboxed frames and files. Called in process, no port.
// Intent: the task's words ("serve the same chrome and review build the local Edit page uses, in
// view, comment and present mode only; callers are named by the proxy headers on every request;
// annotating posts a shared comment signed and anchored; the page makes no edits of its own;
// anyone without access sees No such deck; comment text is always escaped; posts are same-origin
// guarded").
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
const postJson = (handle, caller, url, value, extra = {}) =>
  handle({
    method: "POST",
    url,
    headers: as(caller, { accept: "application/json", "content-type": "application/json", origin: ORIGIN, ...extra }),
    body: Buffer.from(JSON.stringify(value)),
  });
const json = (answer) => JSON.parse(text(answer));

/** The note the annotation card queues for one element, as the page sends it. */
const note = (overrides = {}) => ({
  uid: "n1",
  prompt: "Shorten the title",
  selector: "div#slide-1 > h1",
  tag: "h1",
  text: "Cleaner air, sooner",
  target: { slide_id: FIRST_SLIDE, slide_index: 1 },
  prompt_id: "11111111-2222-3333-4444-555555555555",
  ...overrides,
});
const send = (handle, caller, prompts, headers = {}) =>
  postJson(handle, caller, `/api/${DECK}/prompts`, { prompts, version: 1 }, headers);
const sessionOf = (html) => JSON.parse(cheerio.load(html)("#lavish-session").text());

test("the library shows only the decks the caller can see, as the local library's cards, each opening its Edit page", async () => {
  const { handle, store } = await fixture();
  await store.publish({ caller: STRANGER, id: "private-deck", files: deckFiles(), title: "Stranger's private deck" });
  await send(handle, VIEWER, [note()]);

  const answer = await get(handle, VIEWER, "/");
  assert.equal(answer.status, 200);
  const $ = cheerio.load(text(answer));
  const cards = $(".deck-card");
  assert.equal(cards.length, 1);
  assert.equal(cards.find(".deck-title").text(), "Cleaner air, sooner");
  assert.equal(cards.find("a.button").attr("href"), `/deck/${DECK}/edit`);
  assert.equal(cards.find("a.deck-action").attr("href"), `/deck/${DECK}/present`);
  assert.match(cards.find(".deck-meta").text(), /17 slides/);
  assert.match(cards.find(".deck-meta").text(), /Can view/);
  assert.match(cards.find(".deck-path").text(), /owner@example\.com, 1 open comment$/);
  assert.equal(cards.find("iframe").attr("sandbox"), "allow-scripts", "a thumbnail never gets allow-same-origin");
  assert.equal(cards.find("iframe").attr("src"), `/deck/${DECK}/slides/1`);
  assert.doesNotMatch(text(answer), /Stranger's private deck/);
  assert.equal($("script:not([src])").length, 0, "no inline script runs on the library");
  assert.match(answer.headers["content-security-policy"], /script-src 'self';/);

  const asStranger = cheerio.load(text(await get(handle, STRANGER, "/")));
  assert.equal(asStranger(".deck-card").length, 1);
  assert.match(asStranger(".deck-title").text(), /Stranger's private deck/);
});

test("the root keeps answering JSON to a client that does not ask for a page", async () => {
  const { handle } = await fixture();
  const answer = await handle({ method: "GET", url: "/", headers: { "x-forwarded-email": VIEWER.principal } });
  assert.equal(answer.status, 200);
  assert.match(answer.headers["content-type"], /application\/json/);
  assert.equal(JSON.parse(text(answer)).decks, 1);
});

test("the page files the Edit page loads are the local app's own, served only to a named caller", async () => {
  const { handle } = await fixture();
  /** @type {[string, RegExp][]} */
  const served = [
    ["/chrome.css", /text\/css/],
    ["/chrome-client.js", /javascript/],
    ["/library.css", /text\/css/],
    ["/hosted-library.js", /javascript/],
  ];
  for (const [url, type] of served) {
    const answer = await get(handle, VIEWER, url);
    assert.equal(answer.status, 200, url);
    assert.match(answer.headers["content-type"], type);
  }
  assert.match(text(await get(handle, VIEWER, "/chrome-client.js")), /hostedThreadHtml/);
  assert.equal((await handle({ method: "GET", url: "/chrome.css", headers: {} })).status, 401);
  assert.equal((await get(handle, VIEWER, "/design/daisyui.css")).status, 404, "no local-only asset is served");
});

test("the Edit page is the local chrome, with the deck's comments drawn and no way to change the deck", async () => {
  const { handle } = await fixture();
  await send(handle, VIEWER, [note()]);

  const asEditor = await get(handle, EDITOR, `/deck/${DECK}/edit`);
  assert.equal(asEditor.status, 200);
  assert.equal(asEditor.headers["x-frame-options"], "DENY");
  assert.equal(asEditor.headers["content-security-policy"], "frame-ancestors 'none'");
  const $ = cheerio.load(text(asEditor));
  assert.ok($("body").hasClass("hosted"));
  assert.equal($("#artifact").attr("data-artifact-src"), `/deck/${DECK}/artifact/index.html`);
  assert.doesNotMatch($("#artifact").attr("sandbox") ?? "", /allow-same-origin/);
  assert.equal($("script[src='/chrome-client.js']").length, 1);
  assert.equal($("link[href='/chrome.css']").length, 1);
  assert.equal($("a[data-app-nav=present]").attr("href"), `/deck/${DECK}/present`);
  // The local controls that act on a file, a session or the deck's design are not on this page.
  for (const id of ["copyPath", "copySnapshot", "exportArtifact", "shareArtifact", "end", "sendAndEnd", "chatInput"]) {
    assert.ok($(`#${id}`).attr("hidden") !== undefined, `${id} is hidden`);
  }
  assert.equal($("[data-app-nav=designs]").attr("aria-disabled"), "true");

  const session = sessionOf(text(asEditor));
  assert.deepEqual(
    { ...session.hosted, you: undefined },
    {
      you: undefined,
      access: "CAN_EDIT",
      version: 1,
      canResolve: true,
      people: [OWNER.principal, EDITOR.principal, VIEWER.principal],
      canQueueFixes: false, // the fixture deck is a review copy, so nothing could read a fix request
      stateUrl: `/api/${DECK}/state`,
      // The app holds the deck and this person can edit it: their page sends toolbar changes here.
      toolbarUrl: `/api/decks/${DECK}/toolbar`,
    },
  );
  assert.equal(session.hosted.you, EDITOR.principal);
  assert.equal(session.initialChat.length, 1);
  assert.equal(session.initialChat[0].text, "Shorten the title");
  assert.equal(session.initialChat[0].hosted.author, VIEWER.principal);

  const asViewer = sessionOf(text(await get(handle, VIEWER, `/deck/${DECK}/edit`)));
  assert.equal(asViewer.hosted.canResolve, false, "resolving needs edit level");
});

test("the Edit page has no edit routes behind it: instant edits, deck edits and publishing from the page are not served", async () => {
  const { handle } = await fixture();
  for (const url of [
    `/api/deck-edit/${DECK}`,
    `/api/${DECK}/deck-edit`,
    `/api/${DECK}/edit`,
    `/api/${DECK}/deck-op`,
    `/api/${DECK}/share`,
    `/deck/${DECK}/edit/save`,
  ]) {
    const answer = await postJson(handle, OWNER, url, { op: "text", value: "changed" });
    assert.equal(answer.status, 404, url);
  }
  const page = text(await get(handle, VIEWER, `/deck/${DECK}/artifact/index.html`));
  const review = cheerio.load(page);
  for (const edit of ["[data-lavish-action]", ".ls-add-slide", "[contenteditable]", "[data-edit-text]"]) {
    assert.equal(review(edit).length, 0, `${edit} is not in the review build`);
  }
});

test("the review document is the review build without edit tools, with the annotation script for this load", async () => {
  const { handle } = await fixture();
  const url = `/deck/${DECK}/artifact/index.html?artifact_revision=1&artifact_load_token=h1-7`;
  const answer = await get(handle, VIEWER, url);
  assert.equal(answer.status, 200);
  assert.match(answer.headers["content-security-policy"], /^sandbox allow-scripts .*frame-ancestors 'self'$/);
  assert.doesNotMatch(answer.headers["content-security-policy"], /allow-same-origin/);
  const $ = cheerio.load(text(answer));
  assert.equal($(".slide").length, 17);
  assert.equal($(".ls-add-slide").length, 0, "no add-a-slide bars");
  assert.equal($(`script[src="/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-7"]`).length, 1);
  // A token that is not a plain token cannot reach the page's script address.
  const bad = cheerio.load(
    text(await get(handle, VIEWER, `/deck/${DECK}/artifact/index.html?artifact_load_token=%22%3E%3Cb%3E`)),
  );
  assert.equal(
    bad("script[src^='/sdk.js']").attr("src"),
    `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-0`,
  );

  const sdk = await get(handle, VIEWER, `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-7`);
  assert.equal(sdk.status, 200);
  assert.match(text(sdk), new RegExp(`const key=${JSON.stringify(DECK)}`));
  assert.equal(
    (await get(handle, STRANGER, `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-7`)).status,
    404,
  );
});

test("a note sent from an annotation card becomes one shared comment, signed by the caller and anchored to its slide and element", async () => {
  const { handle, store } = await fixture();
  const answer = await send(handle, VIEWER, [note()]);
  assert.equal(answer.status, 200);
  const body = json(answer);
  assert.deepEqual(body.ack_ids, ["11111111-2222-3333-4444-555555555555"]);

  const [stored] = store.listComments(OWNER, { deck: DECK, status: "all" }).comments;
  assert.equal(stored.author, "viewer@example.com", "the author is the proxy identity");
  assert.equal(stored.slide_id, FIRST_SLIDE);
  assert.equal(stored.text, "Shorten the title");
  assert.equal(stored.element.selector, "div#slide-1 > h1");
  assert.equal(stored.element.label, "<h1>");
  assert.equal(stored.element.excerpt, "Cleaner air, sooner");
  assert.equal(stored.version, 1);

  // The same page sees it in the Conversation panel's state, and so does everyone else.
  const seen = json(await get(handle, OWNER, `/api/${DECK}/state`, { accept: "application/json" }));
  assert.equal(seen.chat[0].hosted.author, "viewer@example.com");
  assert.equal(seen.chat[0].hosted.slide_number, 1);
  assert.equal(seen.chat[0].anchor.selector, "div#slide-1 > h1");
});

test("the caller is whoever the proxy headers name on this request, never anyone the body names", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [note({ author: "owner@example.com", principal: "owner@example.com" })]);
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).comments[0].author, VIEWER.principal);
  const unsigned = await handle({
    method: "POST",
    url: `/api/${DECK}/prompts`,
    headers: { accept: "application/json", "content-type": "application/json", origin: ORIGIN },
    body: Buffer.from(JSON.stringify({ prompts: [note()] })),
  });
  assert.equal(unsigned.status, 401);
});

test("a note sent twice lands once, and a whole batch is checked before any of it is posted", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [note()]);
  const again = await send(handle, VIEWER, [note()]);
  assert.equal(again.status, 200);
  assert.deepEqual(json(again).ack_ids, ["11111111-2222-3333-4444-555555555555"], "the resend is acknowledged");
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 1);

  const mixed = await send(handle, VIEWER, [
    note({ prompt_id: "aaaaaaaa-2222-3333-4444-555555555555", prompt: "Fine" }),
    note({ prompt_id: "bbbbbbbb-2222-3333-4444-555555555555", target: {} }),
  ]);
  assert.equal(mixed.status, 400);
  assert.equal(
    store.listComments(OWNER, { deck: DECK, status: "all" }).matching,
    1,
    "nothing of a refused batch lands",
  );

  // A note the page shape accepts but the deck cannot (the slide is not in the version) is found
  // only by the store, after the first note has passed every check the page makes.
  const unknown = await send(handle, VIEWER, [
    note({ prompt_id: "cccccccc-2222-3333-4444-555555555555", prompt: "Fine" }),
    note({ prompt_id: "dddddddd-2222-3333-4444-555555555555", target: { slide_id: "nope" } }),
  ]);
  assert.equal(unknown.status, 404);
  assert.equal(
    store.listComments(OWNER, { deck: DECK, status: "all" }).matching,
    1,
    "a note the deck refuses leaves the notes before it unposted",
  );
});

test("a note is anchored to the version it was queued on, even when a newer one is shown when it is sent", async () => {
  const { handle, store } = await fixture();
  const changed = SAMPLE.replace(/(data-slide-id="30d1c167"[^>]*>)/, "$1<p>Edited since</p>");
  await store.change({ caller: OWNER, deck: DECK, action: "edit", note: "Edited", produce: () => ({ html: changed }) });
  const sentAt2 = (prompts) => postJson(handle, VIEWER, `/api/${DECK}/prompts`, { prompts, version: 2 });
  assert.equal(
    (await sentAt2([note({ hosted_version: 1, prompt_id: "eeeeeeee-2222-3333-4444-555555555555" })])).status,
    200,
  );
  assert.equal((await sentAt2([note({ prompt_id: "ffffffff-2222-3333-4444-555555555555" })])).status, 200);
  const state = json(await get(handle, VIEWER, `/api/${DECK}/state`, { accept: "application/json" }));
  const byClient = Object.fromEntries(state.chat.map((entry) => [entry.hosted.version, entry.hosted]));
  assert.equal(byClient[1].anchor_state, "changed", "the note made on version 1 shows its slide has changed");
  assert.equal(byClient[2].anchor_state === "changed", false, "a note with no stamp takes the version sent");
});

test("a note that is not about an element on a slide is refused with a reason, and so is an image", async () => {
  const { handle, store } = await fixture();
  /** @type {[string, any, RegExp][]} */
  const refused = [
    ["a freeform message", note({ tag: "message", target: undefined }), /about an element on a slide/],
    ["a whiteboard note", note({ tag: "whiteboard" }), /about an element on a slide/],
    ["an element outside any slide", note({ target: {} }), /not on a slide/],
    ["an image", note({ attachments: [{ id: "a".repeat(64) }] }), /text only/],
    ["an empty note", note({ prompt: "   " }), /needs some text/],
    ["an unknown slide", note({ target: { slide_id: "nope" } }), /slide/i],
  ];
  for (const [what, prompt, pattern] of refused) {
    const answer = await send(handle, VIEWER, [prompt]);
    assert.ok([400, 404].includes(answer.status), `${what} answered ${answer.status}`);
    assert.match(json(answer).error, pattern, what);
  }
  assert.equal((await send(handle, VIEWER, [])).status, 400);
  assert.equal(
    (
      await send(
        handle,
        VIEWER,
        Array.from({ length: 51 }, (_, i) => note({ prompt_id: `id-${i}` })),
      )
    ).status,
    400,
  );
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);
});

test("anyone who can see the deck can reply, only edit level resolves, a comment's writer or an editor reopens, and the page's state shows it", async () => {
  const { handle } = await fixture();
  await send(handle, VIEWER, [note()]);
  const route = (action) => `/api/${DECK}/comments/c1/${action}`;

  const reply = await postJson(handle, VIEWER, route("replies"), { text: "Because it wraps" });
  assert.equal(reply.status, 200);
  assert.equal(json(reply).chat[0].hosted.replies[0].author, VIEWER.principal);

  const refused = await postJson(handle, VIEWER, route("resolve"), { note: "done" });
  assert.equal(refused.status, 403);
  assert.equal(
    json(await get(handle, VIEWER, `/api/${DECK}/state`, { accept: "application/json" })).chat[0].hosted.status,
    "open",
  );

  const resolved = await postJson(handle, EDITOR, route("resolve"), { note: "Shortened" });
  assert.equal(resolved.status, 200);
  const thread = json(resolved).chat[0].hosted;
  assert.equal(thread.status, "resolved");
  assert.equal(thread.resolution.by, EDITOR.principal);
  // A viewer cannot resolve, but the one who wrote the comment can take it back (the commenter can reopen).
  assert.equal(json(await postJson(handle, VIEWER, route("reopen"), {})).chat[0].hosted.status, "open");
  await postJson(handle, EDITOR, route("resolve"), { note: "Shortened again" });
  assert.equal(json(await postJson(handle, OWNER, route("reopen"), {})).chat[0].hosted.status, "open");

  assert.equal((await postJson(handle, STRANGER, route("replies"), { text: "hi" })).status, 404);
  assert.equal((await postJson(handle, VIEWER, `/api/${DECK}/comments/c99/replies`, { text: "hi" })).status, 404);
});

test("the page follows the deck: a new version moves the version and the revision, and a changed slide flags its comments", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [note()]);
  const before = json(await get(handle, VIEWER, `/api/${DECK}/state`, { accept: "application/json" }));
  assert.equal(before.version, 1);
  assert.equal(before.chat[0].hosted.flagged, false);

  const changed = SAMPLE.replace(/(data-slide-id="30d1c167"[^>]*>)/, "$1<p>Edited since</p>");
  assert.notEqual(changed, SAMPLE);
  await store.change({ caller: OWNER, deck: DECK, action: "edit", note: "Edited", produce: () => ({ html: changed }) });

  const after = json(await get(handle, VIEWER, `/api/${DECK}/state`, { accept: "application/json" }));
  assert.equal(after.version, 2);
  assert.ok(after.chat_revision > before.chat_revision, "the page redraws when only the version moved");
  assert.equal(after.chat[0].hosted.flagged, true);
  assert.equal(after.chat[0].hosted.anchor_state, "changed");

  const begin = json(await postJson(handle, VIEWER, `/api/${DECK}/artifact-loads/begin`, { request_sequence: 3 }));
  assert.equal(begin.artifact_revision, 2);
  assert.notEqual(begin.artifact_load_token, "h1-0");
  assert.match(text(await get(handle, VIEWER, `/deck/${DECK}/artifact/index.html`)), /Edited since/);
});

// Past the list cap the page must still show the comment just saved, so it keeps the newest.
test("past the thread cap the page shows the newest threads, the one just saved included", async () => {
  const { handle, store } = await fixture();
  for (let n = 1; n <= 201; n += 1) {
    await store.addComment({ caller: VIEWER, deck: DECK, slide: FIRST_SLIDE, text: `Comment ${n}` });
  }
  const state = json(await get(handle, VIEWER, `/api/${DECK}/state`, { accept: "application/json" }));
  assert.equal(state.chat.length, 200);
  assert.equal(state.chat[0].text, "Comment 2", "the oldest one is dropped");
  assert.equal(state.chat.at(-1).text, "Comment 201", "oldest first, ending with the newest");
});

test("comment text, authors and titles reach the Edit page only as data, never as markup", async () => {
  const { handle, store } = await fixture();
  const hostile = "</script><img src=x onerror=alert(1)>";
  await store.publish({
    caller: OWNER,
    id: "hostile-deck",
    files: deckFiles(),
    title: `<script>alert("t")</script>`,
    grants: [{ principal: VIEWER.principal, level: "CAN_VIEW" }],
  });
  await postJson(handle, VIEWER, `/api/hostile-deck/prompts`, {
    prompts: [note({ prompt: hostile, text: hostile })],
    version: 1,
  });
  const html = text(await get(handle, VIEWER, "/deck/hostile-deck/edit"));
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  const session = sessionOf(html);
  assert.equal(session.initialChat[0].text, hostile, "the comment survives, as text");
  const library = text(await get(handle, VIEWER, "/"));
  assert.doesNotMatch(library, /<script>alert/);
});

test("posts from another site are refused, whichever header says so, and store nothing", async () => {
  const { handle, store } = await fixture();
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
    const answer = await send(handle, VIEWER, [note()], extra);
    assert.equal(answer.status, 403, JSON.stringify(extra));
    assert.match(text(answer), /Cross-site request refused/);
  }
  const reply = await postJson(
    handle,
    VIEWER,
    `/api/${DECK}/comments/c1/replies`,
    { text: "forged" },
    { origin: "https://evil.example" },
  );
  assert.equal(reply.status, 403);
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all" }).matching, 0);
  for (const extra of [
    { origin: ORIGIN },
    { origin: undefined },
    { origin: ORIGIN, "sec-fetch-site": "same-origin" },
    { origin: undefined, referer: `${ORIGIN}/deck/${DECK}/edit` },
  ]) {
    assert.equal(
      (await send(handle, VIEWER, [note({ prompt_id: undefined })], extra)).status,
      200,
      JSON.stringify(extra),
    );
  }
});

test("every route answers each role as the deck's permissions say, and a stranger always reads No such deck", async () => {
  const { handle, store } = await fixture();
  await send(handle, OWNER, [note({ prompt_id: undefined })]);
  const routes = {
    deckAddress: { method: "GET", url: `/deck/${DECK}` },
    editPage: { method: "GET", url: `/deck/${DECK}/edit` },
    review: { method: "GET", url: `/deck/${DECK}/artifact/index.html` },
    reviewFile: { method: "GET", url: `/deck/${DECK}/artifact/theme/theme.css` },
    frame: { method: "GET", url: `/deck/${DECK}/slides/1` },
    present: { method: "GET", url: `/deck/${DECK}/present/` },
    presentNoSlash: { method: "GET", url: `/deck/${DECK}/present` },
    asset: { method: "GET", url: `/deck/${DECK}/files/theme/theme.css` },
    state: { method: "GET", url: `/api/${DECK}/state` },
    sdk: { method: "GET", url: `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-0` },
    begin: { method: "POST", url: `/api/${DECK}/artifact-loads/begin`, value: {} },
    chromeBegin: { method: "POST", url: `/api/${DECK}/chrome-loads/begin`, value: {} },
    prompts: { method: "POST", url: `/api/${DECK}/prompts`, value: { prompts: [note({ prompt_id: undefined })] } },
    reply: { method: "POST", url: `/api/${DECK}/comments/c1/replies`, value: { text: "Hi" } },
    resolve: { method: "POST", url: `/api/${DECK}/comments/c1/resolve`, value: {} },
    unknownSubpath: { method: "GET", url: `/deck/${DECK}/nothing` },
    badMethod: { method: "POST", url: `/deck/${DECK}/slides/1`, value: {} },
  };
  // Expected status per role (owner, editor, viewer, stranger). Commenting and replying need only
  // view; resolving needs edit; a stranger gets 404 from every one.
  const open = [200, 200, 200, 404];
  const expected = {
    deckAddress: [303, 303, 303, 404],
    editPage: open,
    review: open,
    reviewFile: open,
    frame: open,
    present: open,
    presentNoSlash: open,
    asset: open,
    state: open,
    sdk: open,
    begin: open,
    chromeBegin: open,
    prompts: open,
    reply: open,
    resolve: [200, 200, 403, 404],
    unknownSubpath: [404, 404, 404, 404],
    badMethod: [404, 404, 404, 404],
  };
  const missing = {};
  for (const [name, route] of Object.entries(routes)) {
    const seen = [];
    for (const [role, caller] of Object.entries(ROLES)) {
      const before = JSON.stringify(store.listComments(OWNER, { deck: DECK, status: "all" }));
      const answer =
        route.method === "GET"
          ? await get(handle, caller, route.url)
          : await postJson(handle, caller, route.url, route.value);
      seen.push(answer.status);
      if (role === "stranger") {
        missing[name] = text(answer);
        assert.equal(
          JSON.stringify(store.listComments(OWNER, { deck: DECK, status: "all" })),
          before,
          `${name}: stranger wrote`,
        );
      }
      if (name === "resolve" && role === "owner") await postJson(handle, OWNER, `/api/${DECK}/comments/c1/reopen`, {});
    }
    assert.deepEqual(seen, expected[name], name);
  }
  // The stranger's answer is the one for a deck that does not exist, byte for byte, so a deck
  // name cannot be told from a made-up one.
  for (const [name, route] of Object.entries(routes)) {
    const none = route.url.replace(DECK, "no-such-deck").replace(`key=${DECK}`, "key=no-such-deck");
    const answer =
      route.method === "GET" ? await get(handle, STRANGER, none) : await postJson(handle, STRANGER, none, route.value);
    assert.equal(text(answer), missing[name], `${name}: unknown and hidden decks read alike`);
    assert.match(missing[name], /No such deck/, name);
  }
});

test("a caller with no identity is refused every page, script and post before anything is read", async () => {
  const { handle } = await fixture();
  for (const [method, url] of [
    ["GET", "/"],
    ["GET", `/deck/${DECK}`],
    ["GET", `/deck/${DECK}/edit`],
    ["GET", `/deck/${DECK}/artifact/index.html`],
    ["GET", `/deck/${DECK}/slides/1`],
    ["GET", `/deck/${DECK}/files/theme/theme.css`],
    ["GET", `/deck/${DECK}/present/`],
    ["POST", "/mcp"],
    ["GET", `/api/${DECK}/state`],
    ["GET", `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-0`],
    ["POST", `/api/${DECK}/prompts`],
    ["POST", `/api/${DECK}/comments/c1/replies`],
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
  assert.equal((await postJson(handle, VIEWER, `/api/%E0%A4%A/state`, {})).status, 404);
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
  const asGroupMember = await get(handle, VIEWER, `/deck/${GROUP_DECK}/edit`);
  assert.equal(asGroupMember.status, 200);
  const sent = await postJson(handle, VIEWER, `/api/${GROUP_DECK}/prompts`, {
    prompts: [note({ prompt: "From the group" })],
    version: 1,
  });
  assert.equal(sent.status, 200);
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/edit`)).status, 404);

  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: "CAN_VIEW" });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/edit`)).status, 200);
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/slides/1`)).status, 200);
  await store.changeAccess({ caller: OWNER, deck: GROUP_DECK, open: null });
  assert.equal((await get(handle, STRANGER, `/deck/${GROUP_DECK}/edit`)).status, 404);

  members.delete("viewer@example.com");
  assert.equal(
    (await get(handle, VIEWER, `/deck/${GROUP_DECK}/edit`)).status,
    404,
    "leaving the group ends access on the next request",
  );
  assert.equal((await get(handle, VIEWER, `/deck/${GROUP_DECK}/files/theme/theme.css`)).status, 404);
});

// Intent: the task's words ("the annotation card on the Edit page has a To field with @name
// suggestions from the deck's grants; Give to my agent hands a comment to your own agent; an
// assign event hands a comment off by @name").
const threadsAs = async (handle, caller) =>
  json(await get(handle, caller, `/api/${DECK}/state`, { accept: "application/json" })).chat;

test("a note's To field addresses the comment; with none it goes to the owner's agent, and the page says so", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [
    note({ hosted_to: "@editor@example.com", hosted_for: "person" }),
    note({ prompt_id: "aaaaaaaa-2222-3333-4444-555555555555", prompt: "No address given" }),
  ]);
  const [toEditor, unaddressed] = store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments;
  assert.deepEqual(toEditor.to, { person: "editor@example.com", for: "person" });
  assert.deepEqual(unaddressed.to, { person: "owner@example.com", for: "agent" });

  const shown = await threadsAs(handle, OWNER);
  assert.equal(shown[0].hosted.to_label, "editor@example.com");
  assert.equal(shown[1].hosted.to_label, "owner@example.com's agent");

  const refused = await send(handle, VIEWER, [
    note({ prompt_id: "bbbbbbbb-2222-3333-4444-555555555555", hosted_to: "@nobody-here@example.com" }),
  ]);
  assert.equal(refused.status, 400, "a person with no access to the deck cannot be addressed");
});

test("Give to my agent shows only where the store would accept it, and takes a comment for nobody or for you to read", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [
    note({ hosted_to: "nobody" }),
    note({
      prompt_id: "aaaaaaaa-2222-3333-4444-555555555555",
      prompt: "For the owner",
      hosted_to: "@owner@example.com",
      hosted_for: "person",
    }),
    note({ prompt_id: "bbbbbbbb-2222-3333-4444-555555555555", prompt: "For the owner's agent" }),
  ]);
  const offered = async (caller) => (await threadsAs(handle, caller)).map((entry) => entry.hosted.can_give);
  assert.deepEqual(await offered(EDITOR), [true, false, false], "an editor may take a comment for nobody");
  assert.deepEqual(await offered(OWNER), [true, true, false], "the owner may also take one addressed to them to read");
  assert.deepEqual(await offered(VIEWER), [false, false, false], "a viewer has no agent that edits");

  const given = await postJson(handle, EDITOR, `/api/${DECK}/comments/c1/give-to-my-agent`, {});
  assert.equal(given.status, 200);
  assert.equal(json(given).chat[0].hosted.to_label, "editor@example.com's agent");
  assert.deepEqual(
    store.listComments(EDITOR, { deck: DECK }).comments.map((thread) => thread.comment_id),
    ["c1"],
  );
  const refused = await postJson(handle, EDITOR, `/api/${DECK}/comments/c2/give-to-my-agent`, {});
  assert.equal(refused.status, 403, "someone else's comment is not taken");
});

test("Hand on is offered to a comment's writer, addressee and managers, and sends it to the named person's agent", async () => {
  const { handle, store } = await fixture();
  await send(handle, VIEWER, [note()]);
  const handOn = async (caller) => (await threadsAs(handle, caller))[0].hosted.can_hand_on;
  assert.equal(await handOn(VIEWER), true, "its writer");
  assert.equal(await handOn(OWNER), true, "its addressee, who is also the manager");
  assert.equal(await handOn(EDITOR), false, "an editor it is not for");

  const refused = await postJson(handle, EDITOR, `/api/${DECK}/comments/c1/assign`, { to: "@editor@example.com" });
  assert.equal(refused.status, 403);
  const handed = await postJson(handle, VIEWER, `/api/${DECK}/comments/c1/assign`, {
    to: "@editor@example.com",
    for: "agent",
  });
  assert.equal(handed.status, 200);
  assert.equal(json(handed).chat[0].hosted.to_label, "editor@example.com's agent");
  assert.equal(store.listComments(OWNER, { deck: DECK }).comments.length, 0, "it left the owner's list");
  assert.equal(store.listComments(EDITOR, { deck: DECK }).comments.length, 1);
});

test("the Edit page and its annotation script carry the people the deck names, for the To field's suggestions", async () => {
  const { handle } = await fixture();
  const session = sessionOf(text(await get(handle, VIEWER, `/deck/${DECK}/edit`)));
  assert.deepEqual([...session.hosted.people].sort(), [
    "editor@example.com",
    "owner@example.com",
    "viewer@example.com",
  ]);
  const sdk = text(await get(handle, VIEWER, `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-7`));
  assert.match(sdk, /"people":\["owner@example\.com","editor@example\.com","viewer@example\.com"\]/);
  // The card's placeholder says whose agent a blank To reaches, which depends on the caller's edit level.
  assert.match(sdk, /"canEdit":false/);
  const asEditor = text(await get(handle, EDITOR, `/sdk.js?key=${DECK}&artifact_revision=1&artifact_load_token=h1-7`));
  assert.match(asEditor, /"canEdit":true/);
  assert.match(text(await get(handle, VIEWER, "/chrome-client.js")), /give-to-my-agent/);
});
