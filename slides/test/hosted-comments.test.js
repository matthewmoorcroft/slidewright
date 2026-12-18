// Hosted review comments: the rules (who may comment, reply, resolve and reopen), how a comment
// stays anchored across published versions, that storage only ever appends, and the MCP tools on
// top. Everything is called in process: no port is opened and nothing touches the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { COMMENT_LIMITS } from "../src/hosted/comments.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { MCP_TOOLS } from "../src/hosted/mcp.js";
import { can } from "../src/hosted/permissions.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";
import { readPublishedSlides } from "../src/hosted/published-deck.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const SLIDES = readPublishedSlides(SAMPLE);
const OWNER = { principal: "owner@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const EDITOR = { principal: "editor@example.com" };
const STRANGER = { principal: "stranger@example.com" };
const DECK = "cleaner-air-1234abcd";

const deckFiles = (html = SAMPLE) => [{ path: "deck.html", bytes: Buffer.from(html) }];

/** The sample deck with one slide removed and another one's text changed. */
function editedDeck({ drop, change }) {
  let html = SAMPLE;
  const dropped = SLIDES.find((slide) => slide.slide_id === drop);
  html = html.replace(dropped.html, "");
  const changed = SLIDES.find((slide) => slide.slide_id === change);
  html = html.replace(changed.html, changed.html.replace(/<\/div>\s*$/, "<p>One more line</p></div>"));
  return html;
}

/** A new version of the whole deck, made the way every change is made once the app holds it. */
const newVersion = (store, html) =>
  store.change({ caller: OWNER, deck: DECK, action: "edit", note: "Edited", produce: () => ({ html }) });

async function publishedStore() {
  const files = memoryFiles();
  let tick = 0;
  const store = createDeckStore(files, { now: () => new Date(Date.UTC(2026, 10, 26, 9, 0, tick++)) });
  await store.publish({
    caller: OWNER,
    id: DECK,
    files: deckFiles(),
    grants: [
      { principal: VIEWER.principal, level: "CAN_VIEW" },
      { principal: EDITOR.principal, level: "CAN_EDIT" },
    ],
  });
  return { files, store };
}

const slideA = SLIDES[1].slide_id;
const slideB = SLIDES[2].slide_id;
const slideC = SLIDES[3].slide_id;

async function rejects(promiseOrFn, pattern) {
  await assert.rejects(Promise.resolve().then(promiseOrFn), pattern);
}

test("permissions: viewing is enough to comment and reply, resolving needs CAN_EDIT", () => {
  const meta = { owner: OWNER.principal, grants: [{ principal: VIEWER.principal, level: "CAN_VIEW" }] };
  assert.equal(can(VIEWER, meta, "comment"), true);
  assert.equal(can(VIEWER, meta, "resolve"), false);
  assert.equal(can(OWNER, meta, "resolve"), true);
  assert.equal(can(STRANGER, meta, "comment"), false);
});

test("add_comment anchors to a slide id and the version read, and carries the author", async () => {
  const { store } = await publishedStore();
  const added = await store.addComment({
    caller: VIEWER,
    deck: DECK,
    slide: slideA,
    text: "  Say what the chart shows.  ",
  });
  assert.match(added.comment_id, /^c\d+$/);
  assert.equal(added.slide_id, slideA);
  assert.equal(added.version, 1);
  assert.equal(added.author, VIEWER.principal);
  assert.equal(added.text, "Say what the chart shows.");
  assert.equal(added.status, "open");
  assert.equal(added.slide_title, SLIDES[1].title);
  assert.deepEqual(added.anchor, { state: "current" });
  assert.equal(added.flagged, false);

  // A slide number works too, and a number names the same slide id.
  const byNumber = await store.addComment({ caller: EDITOR, deck: DECK, slide: "3", text: "Typo in the title" });
  assert.equal(byNumber.slide_id, slideB);
});

test("add_comment refuses bad slides, empty or oversize text, and impossible versions", async () => {
  const { store } = await publishedStore();
  const add = (extra) => store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "ok", ...extra });
  await rejects(() => add({ slide: "no-such-slide" }), /No slide "no-such-slide"/);
  await rejects(() => add({ slide: "999" }), /No slide "999"/);
  await rejects(() => add({ text: "   " }), /needs some text/);
  await rejects(() => add({ text: 42 }), /needs some text/);
  await rejects(() => add({ text: "x".repeat(COMMENT_LIMITS.maxTextChars + 1) }), /at most/);
  await rejects(() => add({ text: "bad\0byte" }), /control character/);
  await rejects(() => add({ version: 2 }), /No version 2/);
  await rejects(() => add({ version: 0 }), /No version 0/);
  await rejects(() => add({ version: "1.5" }), /No version 1.5/);
  // Nothing was stored by the refusals.
  assert.equal((await store.listComments(VIEWER, { deck: DECK, status: "all" })).comments.length, 0);
});

test("a slide without an id cannot be commented on, and a publish of one is refused", async () => {
  const html =
    '<div class="slide"><h1>No id here</h1></div><div class="slide" data-slide-id="s2"><h1>Has one</h1></div>';
  await rejects(
    () => createDeckStore(memoryFiles()).publish({ caller: OWNER, id: "plain", files: deckFiles(html) }),
    /needs a data-slide-id/,
  );
  // Only a review copy stored by an earlier build can still hold such a slide.
  const files = memoryFiles();
  await createDeckStore(files).publish({ caller: OWNER, id: "plain", files: deckFiles() });
  const store = await loadAsReviewCopy(files, "plain", { html });
  await rejects(() => store.addComment({ caller: OWNER, deck: "plain", slide: "1", text: "hi" }), /has no slide id/);
  const ok = await store.addComment({ caller: OWNER, deck: "plain", slide: "s2", text: "hi" });
  assert.equal(ok.slide_id, "s2");
});

test("replies join the thread in order; anyone who can view may reply", async () => {
  const { store } = await publishedStore();
  const { comment_id } = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "First" });
  const reply = await store.reply({ caller: OWNER, deck: DECK, comment_id, text: "Done in the next version" });
  assert.match(reply.reply_id, /^r\d+$/);
  await store.reply({ caller: VIEWER, deck: DECK, comment_id, text: "Thanks" });
  const [thread] = (await store.listComments(VIEWER, { deck: DECK, all: true })).comments;
  assert.deepEqual(
    thread.replies.map((r) => [r.author, r.text]),
    [
      [OWNER.principal, "Done in the next version"],
      [VIEWER.principal, "Thanks"],
    ],
  );
  await rejects(() => store.reply({ caller: VIEWER, deck: DECK, comment_id: "c999", text: "x" }), /No such comment/);
  await rejects(() => store.reply({ caller: VIEWER, deck: DECK, comment_id: "r5", text: "x" }), /No such comment/);
  await rejects(() => store.reply({ caller: VIEWER, deck: DECK, comment_id, text: "" }), /needs some text/);
});

test("resolving needs CAN_EDIT; resolve and reopen change status and keep who and why", async () => {
  const { store } = await publishedStore();
  const { comment_id } = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "Fix this" });
  await rejects(
    () => store.resolveComment({ caller: VIEWER, deck: DECK, comment_id }),
    (error) => error.code === "FORBIDDEN" && /CAN_EDIT/.test(error.message),
  );

  const resolved = await store.resolveComment({ caller: EDITOR, deck: DECK, comment_id, note: "Fixed in v2" });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.resolution.by, EDITOR.principal);
  assert.equal(resolved.resolution.note, "Fixed in v2");
  await rejects(() => store.resolveComment({ caller: OWNER, deck: DECK, comment_id }), /already resolved/);

  assert.equal((await store.listComments(VIEWER, { deck: DECK, all: true })).comments.length, 0, "open is the default");
  const listed = await store.listComments(VIEWER, { deck: DECK, status: "resolved", all: true });
  assert.equal(listed.comments[0].comment_id, comment_id);

  const reopened = await store.reopenComment({ caller: OWNER, deck: DECK, comment_id, note: "Still wrong" });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.resolution, null);
  assert.equal(reopened.reopened.by, OWNER.principal);
  assert.equal(reopened.reopened.note, "Still wrong");
  await rejects(() => store.reopenComment({ caller: OWNER, deck: DECK, comment_id }), /is not resolved/);
});

test("a caller with no level is told there is no such deck, for every action", async () => {
  const { store } = await publishedStore();
  const { comment_id } = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "Hidden" });
  const gone = /No such deck/;
  await rejects(() => store.addComment({ caller: STRANGER, deck: DECK, slide: slideA, text: "x" }), gone);
  await rejects(() => store.reply({ caller: STRANGER, deck: DECK, comment_id, text: "x" }), gone);
  await rejects(() => store.listComments(STRANGER, { deck: DECK }), gone);
  await rejects(() => store.resolveComment({ caller: STRANGER, deck: DECK, comment_id }), gone);
  await rejects(() => store.reopenComment({ caller: STRANGER, deck: DECK, comment_id }), gone);
  await rejects(() => store.commentCounts(STRANGER, DECK), gone);
  await rejects(() => store.addComment({ caller: null, deck: DECK, slide: slideA, text: "x" }), gone);
  await rejects(() => store.addComment({ caller: VIEWER, deck: "no-such-deck", slide: slideA, text: "x" }), gone);
});

test("a new version keeps every comment and flags those on a slide that was deleted or changed", async () => {
  const { store } = await publishedStore();
  const onDeleted = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "Cut this?" });
  const onChanged = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "Reword" });
  const onSame = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideC, text: "Nice" });

  await newVersion(store, editedDeck({ drop: slideA, change: slideB }));

  const { comments, version } = await store.listComments(OWNER, { deck: DECK, status: "all" });
  assert.equal(version, 2);
  assert.equal(comments.length, 3, "no comment is dropped");
  const by = Object.fromEntries(comments.map((comment) => [comment.comment_id, comment]));
  assert.deepEqual(by[onDeleted.comment_id].anchor, { state: "deleted", since_version: 2 });
  assert.equal(by[onDeleted.comment_id].flagged, true);
  assert.equal(by[onDeleted.comment_id].version, 1, "still anchored to the version it was made on");
  assert.equal(by[onDeleted.comment_id].slide_number, null);
  assert.deepEqual(by[onChanged.comment_id].anchor, { state: "changed", since_version: 2 });
  assert.equal(by[onChanged.comment_id].slide_number, 2);
  assert.deepEqual(by[onSame.comment_id].anchor, { state: "current" });
  assert.equal(by[onSame.comment_id].flagged, false);

  // A comment made on the old version still anchors to the version it was made on.
  const late = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, version: 1, text: "Seen in v1" });
  assert.equal(late.version, 1);
  assert.equal(late.anchor.state, "deleted");
  const fresh = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "On v2" });
  assert.equal(fresh.version, 2);
  assert.deepEqual(fresh.anchor, { state: "current" });
  await rejects(() => store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "x" }), /No slide/);
});

test("a changed slide that is changed back is current again; a flag names where it began", async () => {
  const { store } = await publishedStore();
  const comment = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "Reword" });
  const edited = editedDeck({ drop: slideA, change: slideB });
  await newVersion(store, edited);
  await newVersion(store, edited);
  let [thread] = (await store.listComments(OWNER, { deck: DECK })).comments;
  assert.deepEqual(thread.anchor, { state: "changed", since_version: 2 });
  await newVersion(store, SAMPLE);
  [thread] = (await store.listComments(OWNER, { deck: DECK })).comments;
  assert.equal(thread.comment_id, comment.comment_id);
  assert.deepEqual(thread.anchor, { state: "current" });
});

test("storage only appends: one new file per change, never rewritten, and a new version leaves them alone", async () => {
  const { files, store } = await publishedStore();
  const writes = [];
  const writeIf = files.writeIf.bind(files);
  files.writeIf = async (file, bytes, expected) => {
    writes.push(file);
    return writeIf(file, bytes, expected);
  };
  const eventFiles = () => [...files.files.keys()].filter((key) => key.includes("/comments/")).sort();

  const first = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "One" });
  const before = new Map(eventFiles().map((key) => [key, files.files.get(key).toString()]));
  await store.reply({ caller: OWNER, deck: DECK, comment_id: first.comment_id, text: "Two" });
  await store.resolveComment({ caller: EDITOR, deck: DECK, comment_id: first.comment_id, note: "Three" });
  await store.reopenComment({ caller: EDITOR, deck: DECK, comment_id: first.comment_id });
  await newVersion(store, editedDeck({ drop: slideA, change: slideB }));

  assert.equal(eventFiles().length, 4, "comment, reply, resolve, reopen: four files");
  for (const [key, text] of before) assert.equal(files.files.get(key).toString(), text, `${key} was rewritten`);
  const commentWrites = writes.filter((file) => file.includes("/comments/"));
  assert.equal(new Set(commentWrites).size, commentWrites.length, "no comment file is written twice");
  assert.ok(commentWrites.every((file) => /\/comments\/e\d{6}\.json$/.test(file)));
});

test("a write never lands on a file that is already there", async () => {
  const { files, store } = await publishedStore();
  files.files.set(`decks/${DECK}/comments/e000001.json`, Buffer.from("not mine"));
  // The record on disk is not an event, so the store skips it when loading, but it must never
  // overwrite it either.
  await store.load();
  const added = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "x" });
  assert.ok(added.comment_id);
  assert.equal(files.files.get(`decks/${DECK}/comments/e000001.json`).toString(), "not mine");
});

test("comments survive a reload, ids are never reused, and a damaged record is skipped", async () => {
  const { files, store } = await publishedStore();
  const one = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "One" });
  const two = await store.addComment({ caller: EDITOR, deck: DECK, slide: slideB, text: "Two" });
  await store.reply({ caller: OWNER, deck: DECK, comment_id: one.comment_id, text: "Reply" });
  await store.resolveComment({ caller: OWNER, deck: DECK, comment_id: two.comment_id });
  files.files.set(`decks/${DECK}/comments/e000099.json`, Buffer.from("{ not json"));
  files.files.set(`decks/${DECK}/comments/e000098.json`, Buffer.from(JSON.stringify({ seq: 98, type: "bogus" })));
  files.files.set(`decks/${DECK}/comments/notes.txt`, Buffer.from("ignored"));

  const reloaded = createDeckStore(files);
  assert.equal(await reloaded.load(), 1);
  const all = (await reloaded.listComments(OWNER, { deck: DECK, status: "all", all: true })).comments;
  assert.deepEqual(
    all.map((c) => [c.comment_id, c.status, c.replies.length]),
    [
      [one.comment_id, "open", 1],
      [two.comment_id, "resolved", 0],
    ],
  );
  const next = await reloaded.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "After reload" });
  const numbers = [one, two, next].map((c) => Number(c.comment_id.slice(1)));
  assert.equal(new Set(numbers).size, 3);
  assert.ok(numbers[2] > Math.max(numbers[0], numbers[1]));
});

test("list_comments filters by status, slide (id or number) and author, and bounds its answer", async () => {
  const { store } = await publishedStore();
  const a1 = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "A1" });
  await store.addComment({ caller: EDITOR, deck: DECK, slide: slideA, text: "A2" });
  await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "B1" });
  await store.resolveComment({ caller: OWNER, deck: DECK, comment_id: a1.comment_id });

  const texts = async (filter) =>
    (await store.listComments(OWNER, { deck: DECK, all: true, ...filter })).comments.map((c) => c.text);
  assert.deepEqual(await texts({}), ["A2", "B1"]);
  assert.deepEqual(await texts({ status: "resolved" }), ["A1"]);
  assert.deepEqual(await texts({ status: "all" }), ["A1", "A2", "B1"]);
  assert.deepEqual(await texts({ status: "all", slide: slideA }), ["A1", "A2"]);
  assert.deepEqual(await texts({ status: "all", slide: "3" }), ["B1"]);
  assert.deepEqual(await texts({ status: "all", author: "VIEWER@example.com" }), ["A1", "B1"]);
  assert.deepEqual(await texts({ status: "all", author: EDITOR.principal, slide: slideA }), ["A2"]);
  await rejects(() => store.listComments(OWNER, { deck: DECK, status: "weird" }), /status must be/);
  await rejects(() => store.listComments(OWNER, { deck: DECK, slide: "no-such-slide" }), /No slide/);

  const limited = await store.listComments(OWNER, { deck: DECK, status: "all", limit: 2, all: true });
  assert.equal(limited.comments.length, 2);
  assert.equal(limited.matching, 3);
  assert.equal(limited.truncated, true);
});

test("comment counts name the open comments per slide", async () => {
  const { store } = await publishedStore();
  const one = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "A1" });
  await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "A2" });
  await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "B1" });
  await store.resolveComment({ caller: OWNER, deck: DECK, comment_id: one.comment_id });
  assert.deepEqual(await store.commentCounts(VIEWER, DECK), {
    open: 2,
    claimed: 0,
    flagged: 0,
    by_slide: { [slideA]: 1, [slideB]: 1 },
  });
  await newVersion(store, editedDeck({ drop: slideA, change: slideB }));
  assert.deepEqual(await store.commentCounts(VIEWER, DECK), {
    open: 2,
    claimed: 0,
    flagged: 2,
    by_slide: { [slideA]: 1, [slideB]: 1 },
  });
});

test("a deck holds a bounded number of comment records", async () => {
  const { store } = await publishedStore();
  const small = createDeckStore(memoryFiles(), { maxEvents: 3 });
  await small.publish({ caller: OWNER, id: DECK, files: deckFiles() });
  const c = await small.addComment({ caller: OWNER, deck: DECK, slide: slideA, text: "1" });
  await small.reply({ caller: OWNER, deck: DECK, comment_id: c.comment_id, text: "2" });
  await small.reply({ caller: OWNER, deck: DECK, comment_id: c.comment_id, text: "3" });
  await rejects(() => small.reply({ caller: OWNER, deck: DECK, comment_id: c.comment_id, text: "4" }), /at most 3/);
  assert.ok(store, "the default store is unaffected");
});

// The MCP tools on top of the store.

function server(store) {
  return createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [],
    serverInfo: { name: "test-review", version: "0" },
  });
}

async function tool(handle, caller, name, args) {
  const answer = await handle({
    method: "POST",
    url: "/mcp",
    headers: { "x-forwarded-email": caller.principal },
    body: Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    ),
  });
  return JSON.parse(answer.body.toString("utf8")).result;
}

test("MCP: the five comment tools exist, with the right annotations, and say how the loop runs", async () => {
  const { store } = await publishedStore();
  const { handle } = server(store);
  const names = MCP_TOOLS.map((t) => t.name);
  for (const name of ["add_comment", "reply", "list_comments", "resolve_comment", "reopen_comment"]) {
    assert.ok(names.includes(name), name);
  }
  assert.equal(MCP_TOOLS.find((t) => t.name === "list_comments").annotations.readOnlyHint, true);
  assert.notEqual(MCP_TOOLS.find((t) => t.name === "add_comment").annotations?.readOnlyHint, true);
  const init = await handle({
    method: "POST",
    url: "/mcp",
    headers: { "x-forwarded-email": OWNER.principal },
    body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })),
  });
  const { instructions } = JSON.parse(init.body.toString("utf8")).result;
  for (const word of ["add_comment", "list_comments", "resolve_comment", "claim_comment", "apply_ops", "flagged"]) {
    assert.ok(instructions.includes(word), `the instructions mention ${word}`);
  }
});

test("MCP: a comment's author is the caller, whatever the arguments say, and permissions hold per tool", async () => {
  const { store } = await publishedStore();
  const { handle } = server(store);

  const made = await tool(handle, VIEWER, "add_comment", {
    deck: DECK,
    slide: slideA,
    text: "From the viewer",
    author: "someone.else@example.com",
  });
  assert.equal(made.isError, undefined);
  assert.equal(made.structuredContent.author, VIEWER.principal);
  const id = made.structuredContent.comment_id;

  const replied = await tool(handle, VIEWER, "reply", { deck: DECK, comment_id: id, text: "More" });
  assert.equal(replied.isError, undefined);

  const denied = await tool(handle, VIEWER, "resolve_comment", { deck: DECK, comment_id: id });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /CAN_EDIT/);
  const deniedReopen = await tool(handle, VIEWER, "reopen_comment", { deck: DECK, comment_id: id });
  assert.equal(deniedReopen.isError, true);

  const hidden = await tool(handle, STRANGER, "list_comments", { deck: DECK });
  assert.equal(hidden.isError, true);
  assert.match(hidden.content[0].text, /No such deck/);
  assert.doesNotMatch(JSON.stringify(hidden), /From the viewer/);

  const resolved = await tool(handle, OWNER, "resolve_comment", { deck: DECK, comment_id: id, note: "Fixed" });
  assert.equal(resolved.structuredContent.status, "resolved");
  const listed = await tool(handle, EDITOR, "list_comments", { deck: DECK, status: "all", all: true });
  assert.equal(listed.structuredContent.comments[0].replies[0].text, "More");
  assert.equal(listed.structuredContent.comments[0].resolution.by, OWNER.principal);
});

test("MCP: decks, slides and slide reads carry open-comment counts", async () => {
  const { store } = await publishedStore();
  const { handle } = server(store);
  await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "One" });
  await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "Two" });

  const decks = await tool(handle, VIEWER, "list_decks", {});
  assert.equal(decks.structuredContent.decks[0].open_comments, 2);
  const slides = await tool(handle, VIEWER, "list_slides", { deck: DECK });
  const bySlide = Object.fromEntries(slides.structuredContent.slides.map((s) => [s.slide_id, s.open_comments]));
  assert.equal(bySlide[slideA], 2);
  assert.equal(bySlide[slideB], 0);
  const read = await tool(handle, VIEWER, "read_slide", { deck: DECK, slide: slideA });
  assert.equal(read.structuredContent.open_comments, 2);
});

// The Edit page's annotation names an element and a note identity; the store keeps both with the
// comment. Intent: the task's words ("a shared comment, signed and anchored to slide and element").
test("a comment keeps the element it was made on, bounded, and a resent note lands once per author", async () => {
  const { store } = await publishedStore();
  const element = {
    kind: "element",
    label: "<h1>",
    excerpt: `  ${"word ".repeat(80)}`,
    selector: "div#slide-2 > h1",
    onclick: "alert(1)",
  };
  const first = await store.addComment({
    caller: VIEWER,
    deck: DECK,
    slide: slideA,
    text: "Shorter",
    element,
    client_id: "note-1",
  });
  assert.equal(first.element.label, "<h1>");
  assert.equal(first.element.selector, "div#slide-2 > h1");
  assert.ok(first.element.excerpt.length <= 120, "the excerpt is bounded");
  assert.deepEqual(Object.keys(first.element).sort(), ["excerpt", "kind", "label", "selector"], "nothing else is kept");

  const again = await store.addComment({
    caller: VIEWER,
    deck: DECK,
    slide: slideA,
    text: "Shorter",
    element,
    client_id: "note-1",
  });
  assert.equal(again.comment_id, first.comment_id, "the resend is the same comment");
  // Someone else's note with the same identity is their own comment, never the first person's.
  const other = await store.addComment({
    caller: EDITOR,
    deck: DECK,
    slide: slideA,
    text: "Mine",
    client_id: "note-1",
  });
  assert.notEqual(other.comment_id, first.comment_id);
  assert.equal(store.listComments(OWNER, { deck: DECK, status: "all", all: true }).matching, 2);

  // A comment with no element or identity (an agent's, through MCP) has neither.
  const plain = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideB, text: "Plain" });
  assert.equal(plain.element ?? null, null);
  await rejects(
    () => store.addComment({ caller: STRANGER, deck: DECK, slide: slideA, text: "x", client_id: "note-1" }),
    /No such deck/,
  );
});

test("a batch of comments is checked whole before the first is written, and a note sent twice in it lands once", async () => {
  const { store } = await publishedStore();
  const count = () => store.listComments(OWNER, { deck: DECK, status: "all", all: true }).matching;
  await rejects(
    () =>
      store.addComments({
        caller: VIEWER,
        deck: DECK,
        notes: [
          { slide: slideA, text: "Fine", client_id: "b-1" },
          { slide: "no-such-slide", text: "Cannot land", client_id: "b-2" },
        ],
      }),
    /No slide/,
  );
  await rejects(
    () =>
      store.addComments({
        caller: VIEWER,
        deck: DECK,
        notes: [
          { slide: slideA, text: "Fine", client_id: "b-1" },
          { slide: slideB, text: "   ", client_id: "b-3" },
        ],
      }),
    /text/i,
  );
  assert.equal(count(), 0, "a refused batch leaves nothing behind");

  const made = await store.addComments({
    caller: VIEWER,
    deck: DECK,
    notes: [
      { slide: slideA, text: "One", client_id: "b-1" },
      { slide: slideB, text: "Two", client_id: "b-2" },
      { slide: slideA, text: "One", client_id: "b-1" },
    ],
  });
  assert.equal(made.length, 3);
  assert.equal(made[2].comment_id, made[0].comment_id, "the same note twice in a batch is one comment");
  assert.equal(count(), 2);
  await rejects(
    () => store.addComments({ caller: STRANGER, deck: DECK, notes: [{ slide: slideA, text: "x" }] }),
    /No such deck/,
  );
});

test("the comment revision rises with every record and needs read access", async () => {
  const { store } = await publishedStore();
  const start = store.commentRevision(VIEWER, DECK);
  const made = await store.addComment({ caller: VIEWER, deck: DECK, slide: slideA, text: "One" });
  const afterComment = store.commentRevision(VIEWER, DECK);
  await store.reply({ caller: EDITOR, deck: DECK, comment_id: made.comment_id, text: "Two" });
  const afterReply = store.commentRevision(VIEWER, DECK);
  await store.resolveComment({ caller: EDITOR, deck: DECK, comment_id: made.comment_id });
  const afterResolve = store.commentRevision(VIEWER, DECK);
  assert.ok(start < afterComment && afterComment < afterReply && afterReply < afterResolve);
  assert.throws(() => store.commentRevision(STRANGER, DECK), /No such deck/);
});
