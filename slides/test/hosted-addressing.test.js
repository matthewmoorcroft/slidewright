// Who a hosted comment is for, and which agent may take it. The rules come from the approved plan
// for shared comments: a comment names a person (for them, or for their agent) or nobody; with no
// @name it is for the writer's own agent (the owner's when the writer cannot edit); only the
// addressed person's agent may claim it, a stale claim included; polls and lists show the caller's
// own comments unless asked for all; and a resolved comment links the version its fix made.
// Called in process: no port is opened.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { applyOpsProducer, touchedBy } from "../src/hosted/edits.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { eventPath } from "../src/hosted/comments.js";
import { MCP_TOOLS } from "../src/hosted/mcp.js";
import { readPublishedSlides } from "../src/hosted/published-deck.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const SLIDES = readPublishedSlides(SAMPLE);
const OWNER = { principal: "owner@example.com" };
const ANA = { principal: "ana@example.com" };
const BEN = { principal: "ben@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const STRANGER = { principal: "stranger@example.com" };
const DECK = "cleaner-air-1234abcd";
const slideA = SLIDES[1].slide_id;

let seconds = 0;
const clock = { offset: 0 };
const now = () => new Date(Date.UTC(2026, 11, 14, 9, 0, seconds++) + clock.offset);

async function adoptedStore(grants = [], files = memoryFiles()) {
  const store = createDeckStore(files, { now });
  await store.publish({
    caller: OWNER,
    id: DECK,
    files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }],
    grants: [
      { principal: ANA.principal, level: "CAN_EDIT" },
      { principal: BEN.principal, level: "CAN_EDIT" },
      { principal: VIEWER.principal, level: "CAN_VIEW" },
      ...grants,
    ],
    adopt: true,
    note: "First",
  });
  return { files, store };
}

const comment = (store, caller, extra = {}) =>
  store.addComment({ caller, deck: DECK, slide: slideA, text: "Shorten the title", ...extra });

const fails = (promise, pattern) => assert.rejects(Promise.resolve(promise), pattern);

test("a comment with no @name is for the writer's own agent, or the owner's when the writer cannot edit", async () => {
  const { store } = await adoptedStore();
  const byEditor = await comment(store, ANA);
  assert.deepEqual(byEditor.to, { person: ANA.principal, for: "agent" });
  assert.equal(byEditor.to_label, "ana@example.com's agent");
  const byViewer = await comment(store, VIEWER);
  assert.deepEqual(byViewer.to, { person: OWNER.principal, for: "agent" });
});

test("@name reaches one person the deck names, for them or for their agent, or nobody", async () => {
  const { store } = await adoptedStore();
  const forAgent = await comment(store, OWNER, { to: "@ana" });
  assert.deepEqual(forAgent.to, { person: ANA.principal, for: "agent" });
  const forPerson = await comment(store, OWNER, { to: "@Ana", forWhom: "person" });
  assert.deepEqual(forPerson.to, { person: ANA.principal, for: "person" });
  const byAddress = await comment(store, OWNER, { to: "ben@example.com" });
  assert.equal(byAddress.to.person, BEN.principal);
  const nobody = await comment(store, OWNER, { to: "nobody" });
  assert.equal(nobody.to, null);
  assert.equal(nobody.to_label, "nobody");
});

test("an address must belong to someone with the access the choice needs", async () => {
  const { store } = await adoptedStore();
  await fails(comment(store, OWNER, { to: "@zed" }), /No one called @zed/);
  await fails(comment(store, OWNER, { to: "carol@example.com" }), /has no access/);
  await fails(comment(store, OWNER, { to: "@viewer" }), /can only view/);
  const forViewer = await comment(store, OWNER, { to: "@viewer", forWhom: "person" });
  assert.equal(forViewer.to.person, VIEWER.principal);
  await fails(comment(store, OWNER, { to: "@ana", forWhom: "robot" }), /person.*agent/);
});

test("two people sharing a first name must be told apart by address", async () => {
  const { store } = await adoptedStore([{ principal: "ana@other.org", level: "CAN_EDIT" }]);
  await fails(comment(store, OWNER, { to: "@ana" }), /could be .* or .*full address/);
  const exact = await comment(store, OWNER, { to: "@ana@other.org" });
  assert.equal(exact.to.person, "ana@other.org");
});

test("a person reached only through a group can be addressed by typing their address", async () => {
  const { store } = await adoptedStore([{ principal: "reviewers", kind: "group", level: "CAN_EDIT" }]);
  const added = await comment(store, OWNER, { to: "dee@example.com" });
  assert.equal(added.to.person, "dee@example.com");
  assert.equal(store.people(OWNER, DECK).group_access, true);
});

test("only the addressed person's agent may claim, and a refusal names who it is for", async () => {
  const { store } = await adoptedStore();
  const forAna = await comment(store, OWNER, { to: "@ana" });
  await fails(
    store.claimComment({ caller: BEN, deck: DECK, comment_id: forAna.comment_id }),
    /for ana@example.com's agent, not for you/,
  );
  await fails(store.claimComment({ caller: OWNER, deck: DECK, comment_id: forAna.comment_id }), /not for you/);
  const claimed = await store.claimComment({ caller: ANA, deck: DECK, comment_id: forAna.comment_id, agent: "Claude" });
  assert.equal(claimed.status, "claimed");
  assert.match(claimed.claim.signed, /ana@example.com's agent \(Claude\)/);

  const forPerson = await comment(store, OWNER, { to: "@ana", forWhom: "person" });
  await fails(
    store.claimComment({ caller: ANA, deck: DECK, comment_id: forPerson.comment_id }),
    /for ana@example.com to read/,
  );
  const forNobody = await comment(store, OWNER, { to: "nobody" });
  await fails(store.claimComment({ caller: OWNER, deck: DECK, comment_id: forNobody.comment_id }), /for nobody/);
});

test("taking over a stale claim needs the same address: a colleague's agent still cannot", async () => {
  // A claim written before addressing existed: the comment has no `to`, so it is the owner's.
  const files = memoryFiles();
  const { store: first } = await adoptedStore([], files);
  const at = new Date(Date.UTC(2026, 11, 14, 9, 0, 0)).toISOString();
  const write = (seq, fields) =>
    files.writeIf(eventPath(DECK, seq), Buffer.from(JSON.stringify({ seq, at, ...fields })), null);
  const slideRecord = first.workingCopy(OWNER, DECK).slides.find((slide) => slide.slide_id === slideA);
  await write(1, {
    type: "comment",
    by: VIEWER.principal,
    slide_id: slideA,
    slide_hash: slideRecord.hash,
    version: 1,
    text: "From before addressing",
  });
  await write(2, { type: "claim", by: ANA.principal, comment_id: "c1" });
  const reloaded = createDeckStore(files, { now });
  await reloaded.load();

  clock.offset = 5 * 60 * 60 * 1000;
  try {
    await fails(reloaded.claimComment({ caller: BEN, deck: DECK, comment_id: "c1" }), /for owner@example.com's agent/);
    const taken = await reloaded.claimComment({ caller: OWNER, deck: DECK, comment_id: "c1" });
    assert.equal(taken.claim.by, OWNER.principal);
  } finally {
    clock.offset = 0;
  }
});

test("assign hands a comment on, starts it open again, and the thread keeps every past value", async () => {
  const { store } = await adoptedStore();
  const made = await comment(store, VIEWER, { to: "@ana" });
  await store.claimComment({ caller: ANA, deck: DECK, comment_id: made.comment_id });

  const handed = await store.assignComment({ caller: ANA, deck: DECK, comment_id: made.comment_id, to: "@ben" });
  assert.equal(handed.status, "open");
  assert.equal(handed.claim, null);
  assert.deepEqual(handed.to, { person: BEN.principal, for: "agent" });
  assert.deepEqual(
    handed.to_history.map((entry) => [entry.to?.person ?? null, entry.by]),
    [
      [ANA.principal, VIEWER.principal],
      [BEN.principal, ANA.principal],
    ],
  );
  await store.claimComment({ caller: BEN, deck: DECK, comment_id: made.comment_id });

  // The writer and a manager may hand it on; another editor who holds nothing may not.
  const back = await store.assignComment({ caller: VIEWER, deck: DECK, comment_id: made.comment_id, to: "@ana" });
  assert.equal(back.to.person, ANA.principal);
  await fails(
    store.assignComment({ caller: BEN, deck: DECK, comment_id: made.comment_id, to: "@ben" }),
    /is for ana@example.com's agent/,
  );
  await fails(
    store.assignComment({ caller: STRANGER, deck: DECK, comment_id: made.comment_id, to: "@ben" }),
    /No such deck/,
  );
});

test("assigning to the same addressee changes nothing, and a resolved comment must be reopened first", async () => {
  const { store } = await adoptedStore();
  const made = await comment(store, ANA);
  await store.claimComment({ caller: ANA, deck: DECK, comment_id: made.comment_id });
  const same = await store.assignComment({ caller: ANA, deck: DECK, comment_id: made.comment_id, to: "@ana" });
  assert.equal(same.status, "claimed", "the claim is kept");
  assert.equal(same.to_history.length, 1);
  await store.resolveComment({ caller: ANA, deck: DECK, comment_id: made.comment_id });
  await fails(
    store.assignComment({ caller: ANA, deck: DECK, comment_id: made.comment_id, to: "@ben" }),
    /reopen it before/,
  );
});

test("Give to my agent takes a comment meant for you, or for nobody, and refuses one meant for someone else", async () => {
  const { store } = await adoptedStore();
  const forPerson = await comment(store, OWNER, { to: "@ana", forWhom: "person" });
  const given = await store.giveToMyAgent({ caller: ANA, deck: DECK, comment_id: forPerson.comment_id });
  assert.deepEqual(given.to, { person: ANA.principal, for: "agent" });
  await store.claimComment({ caller: ANA, deck: DECK, comment_id: forPerson.comment_id });

  const nobody = await comment(store, OWNER, { to: "nobody" });
  const taken = await store.giveToMyAgent({ caller: BEN, deck: DECK, comment_id: nobody.comment_id });
  assert.deepEqual(taken.to, { person: BEN.principal, for: "agent" });

  const forBen = await comment(store, OWNER, { to: "@ben" });
  await fails(store.giveToMyAgent({ caller: ANA, deck: DECK, comment_id: forBen.comment_id }), /not for you/);
  const viewerPerson = await comment(store, OWNER, { to: "@viewer", forWhom: "person" });
  await fails(store.giveToMyAgent({ caller: VIEWER, deck: DECK, comment_id: viewerPerson.comment_id }), /CAN_EDIT/);
});

test("lists and polls show only the caller's comments unless all, and a poll wakes only for the caller's agent", async () => {
  const { store } = await adoptedStore();
  const forAna = await comment(store, OWNER, { to: "@ana" });
  const forBen = await comment(store, OWNER, { to: "@ben" });
  const readByAna = await comment(store, OWNER, { to: "@ana", forWhom: "person" });

  const mine = store.listComments(ANA, { deck: DECK });
  assert.deepEqual(mine.comments.map((c) => c.comment_id).sort(), [forAna.comment_id, readByAna.comment_id].sort());
  assert.equal(mine.scope, "yours");
  const everyone = store.listComments(ANA, { deck: DECK, all: true });
  assert.equal(everyone.comments.length, 3);

  const woken = await store.waitForOpenComments(ANA, { deck: DECK, timeoutMs: 0 });
  assert.deepEqual(
    woken.comments.map((c) => c.comment_id),
    [forAna.comment_id],
    "the comment for her to read does not wake her agent",
  );
  const all = await store.waitForOpenComments(ANA, { deck: DECK, timeoutMs: 0, all: true });
  assert.equal(all.comments.length, 3);
  const quiet = await store.waitForOpenComments(VIEWER, { deck: DECK, timeoutMs: 0 });
  assert.equal(quiet.comments.length, 0);
  assert.ok(forBen);
});

test("resolving links the version the resolver's fix made, and none when nothing changed", async () => {
  const { store } = await adoptedStore();
  const withFix = await comment(store, OWNER, { to: "@ana" });
  await store.claimComment({ caller: ANA, deck: DECK, comment_id: withFix.comment_id });
  const working = store.workingCopy(ANA, DECK);
  const slide = working.slides[1];
  const items = [{ n: 1, target: { type: "slide-op", op: "skip", slide_id: slide.slide_id, skip: true } }];
  const changed = await store.change({
    caller: ANA,
    deck: DECK,
    action: "apply_ops",
    touches: touchedBy(items),
    base: { [slide.slide_id]: slide.hash },
    produce: applyOpsProducer(items),
  });
  const resolved = await store.resolveComment({
    caller: ANA,
    deck: DECK,
    comment_id: withFix.comment_id,
    note: "Skipped",
  });
  assert.equal(resolved.resolution.version, changed.version);

  const noFix = await comment(store, OWNER, { to: "@ana" });
  await store.claimComment({ caller: ANA, deck: DECK, comment_id: noFix.comment_id });
  const none = await store.resolveComment({
    caller: ANA,
    deck: DECK,
    comment_id: noFix.comment_id,
    note: "Already fine",
  });
  assert.equal(none.resolution.version, undefined);

  const explicit = await comment(store, OWNER, { to: "@ana" });
  const named = await store.resolveComment({ caller: ANA, deck: DECK, comment_id: explicit.comment_id, version: 1 });
  assert.equal(named.resolution.version, 1);
  const another = await comment(store, OWNER, { to: "@ana" });
  await fails(
    store.resolveComment({ caller: ANA, deck: DECK, comment_id: another.comment_id, version: 99 }),
    /No version 99/,
  );
});

test("the writer can reopen a resolved comment without edit rights, and it goes back to the same agent", async () => {
  const { store } = await adoptedStore();
  const forAna = await comment(store, VIEWER, { to: "@ana" });
  await store.resolveComment({ caller: ANA, deck: DECK, comment_id: forAna.comment_id, note: "Done" });

  // The viewer wrote it: they may reopen it though they cannot edit; another viewer cannot.
  const reopened = await store.reopenComment({
    caller: VIEWER,
    deck: DECK,
    comment_id: forAna.comment_id,
    note: "Still too long",
  });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.reopened.note, "Still too long");
  assert.equal(reopened.to.person, ANA.principal, "it goes back to the same agent");
  await store.resolveComment({ caller: ANA, deck: DECK, comment_id: forAna.comment_id });
  const other = { principal: "other-viewer@example.com" };
  const { store: open } = await adoptedStore([{ principal: other.principal, level: "CAN_VIEW" }]);
  const made = await comment(open, VIEWER, { to: "@ana" });
  await open.resolveComment({ caller: ANA, deck: DECK, comment_id: made.comment_id });
  await fails(
    open.reopenComment({ caller: other, deck: DECK, comment_id: made.comment_id }),
    /or being the person who wrote it/,
  );
});

test("people lists the owner and direct grants for the To field, with who can act", async () => {
  const { store } = await adoptedStore();
  const listed = store.people(VIEWER, DECK);
  assert.deepEqual(
    listed.people.map((p) => [p.principal, p.can_edit]),
    [
      [OWNER.principal, true],
      [ANA.principal, true],
      [BEN.principal, true],
      [VIEWER.principal, false],
    ],
  );
  assert.equal(listed.people[0].owner, true);
  assert.equal(listed.group_access, false);
  assert.throws(() => store.people(STRANGER, DECK), /No such deck/);
});

test("a comment written before addressing is for the owner's agent and reads that way after a reload", async () => {
  const files = memoryFiles();
  await adoptedStore([], files);
  const at = new Date().toISOString();
  await files.writeIf(
    eventPath(DECK, 1),
    Buffer.from(
      JSON.stringify({
        seq: 1,
        type: "comment",
        at,
        by: VIEWER.principal,
        slide_id: slideA,
        slide_hash: "h",
        version: 1,
        text: "Old",
      }),
    ),
    null,
  );
  const store = createDeckStore(files, { now });
  await store.load();
  const listed = store.listComments(OWNER, { deck: DECK });
  assert.deepEqual(listed.comments[0].to, { person: OWNER.principal, for: "agent" });
  assert.equal(store.listComments(ANA, { deck: DECK }).comments.length, 0);
});

// The MCP tools and HTTP routes the Edit page's To field will call.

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

async function http(handle, caller, method, url, body) {
  const answer = await handle({
    method,
    url,
    headers: { "x-forwarded-email": caller.principal },
    body: body ? Buffer.from(JSON.stringify(body)) : undefined,
  });
  return { status: answer.status, json: JSON.parse(answer.body.toString("utf8")) };
}

test("MCP: to and for address a comment, claim refuses the wrong agent, assign and give_to_my_agent move it", async () => {
  const { store } = await adoptedStore();
  const { handle } = server(store);
  for (const name of ["assign_comment", "give_to_my_agent"]) {
    assert.ok(
      MCP_TOOLS.some((t) => t.name === name),
      name,
    );
  }
  const added = await tool(handle, OWNER, "add_comment", { deck: DECK, slide: slideA, text: "Tighten", to: "@ana" });
  const id = added.structuredContent.comment_id;
  assert.equal(added.structuredContent.to_label, "ana@example.com's agent");

  const refused = await tool(handle, BEN, "claim_comment", { deck: DECK, comment_id: id });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /for ana@example.com's agent/);
  const claimed = await tool(handle, ANA, "claim_comment", { deck: DECK, comment_id: id });
  assert.equal(claimed.structuredContent.status, "claimed");

  const handed = await tool(handle, ANA, "assign_comment", { deck: DECK, comment_id: id, to: "@ben", for: "person" });
  assert.deepEqual(handed.structuredContent.to, { person: BEN.principal, for: "person" });
  const given = await tool(handle, BEN, "give_to_my_agent", { deck: DECK, comment_id: id });
  assert.deepEqual(given.structuredContent.to, { person: BEN.principal, for: "agent" });

  const mineOnly = await tool(handle, ANA, "list_comments", { deck: DECK });
  assert.equal(mineOnly.structuredContent.comments.length, 0);
  const everything = await tool(handle, ANA, "list_comments", { deck: DECK, all: true });
  assert.equal(everything.structuredContent.comments.length, 1);
});

test("HTTP: comments post with a To, the poll filters by caller unless all=1, and people feeds suggestions", async () => {
  const { store } = await adoptedStore();
  const { handle } = server(store);
  const posted = await http(handle, OWNER, "POST", `/api/decks/${DECK}/comments`, {
    slide: slideA,
    text: "Check this",
    to: "@ben",
    for: "agent",
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.json.to.person, BEN.principal);

  const asAna = await http(handle, ANA, "GET", `/api/decks/${DECK}/comments?status=open`);
  assert.equal(asAna.json.comments.length, 0);
  const asAnaAll = await http(handle, ANA, "GET", `/api/decks/${DECK}/comments?status=open&all=1`);
  assert.equal(asAnaAll.json.comments.length, 1);
  const asBen = await http(handle, BEN, "GET", `/api/decks/${DECK}/comments?status=open`);
  assert.equal(asBen.json.comments.length, 1);

  const id = posted.json.comment_id;
  const handed = await http(handle, OWNER, "POST", `/api/decks/${DECK}/comments/${id}/assign`, { to: "@ana" });
  assert.equal(handed.json.to.person, ANA.principal);
  const person = await http(handle, OWNER, "POST", `/api/decks/${DECK}/comments/${id}/assign`, {
    to: "@ana",
    for: "person",
  });
  assert.equal(person.json.to.for, "person");
  const given = await http(handle, ANA, "POST", `/api/decks/${DECK}/comments/${id}/give-to-my-agent`);
  assert.equal(given.json.to.for, "agent");

  const people = await http(handle, VIEWER, "GET", `/api/decks/${DECK}/people`);
  assert.equal(people.json.people.length, 4);
  const stranger = await http(handle, STRANGER, "GET", `/api/decks/${DECK}/people`);
  assert.equal(stranger.status, 404);
  const crossSite = await handle({
    method: "POST",
    url: `/api/decks/${DECK}/comments/${id}/give-to-my-agent`,
    headers: { "x-forwarded-email": ANA.principal, origin: "https://evil.example" },
  });
  assert.equal(crossSite.status, 403);
});
