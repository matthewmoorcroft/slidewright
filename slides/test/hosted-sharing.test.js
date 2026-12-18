// Hosted review sharing: the permission matrix with groups, share and unshare, the open-to-the-app
// setting, who has access, removing a deck, and that every revocation shows on the very next
// request. Everything is called in process (no port, no network), through the same request
// handler a hosting app serves.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { MCP_TOOLS } from "../src/hosted/mcp.js";
import {
  can,
  levelFor,
  mergeGrants,
  parseAccessChange,
  parseGrant,
  parseOpenLevel,
  withoutGrants,
} from "../src/hosted/permissions.js";
import { runHosted } from "../src/hosted/publish.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const DECK = "cleaner-air-1234abcd";
const who = (name) => ({ principal: `${name}@example.com` });

// Everyone the matrix tries, and the groups the platform says each belongs to.
const GROUPS_OF = {
  "both@example.com": ["Analysts", "leads"],
  "analyst@example.com": ["analysts"],
  "lead@example.com": ["leads"],
  "mixed@example.com": ["leads"],
  "outsider@example.com": ["other-group"],
  "bosses@example.com": ["analysts", "bosses"],
};

// The deck's record as stored: grants without a kind are people (the shape slice 1 wrote).
const META = {
  owner: "owner@example.com",
  grants: [
    { principal: "manager@example.com", level: "CAN_MANAGE" },
    { principal: "editor@example.com", level: "CAN_EDIT" },
    { principal: "viewer@example.com", level: "CAN_VIEW" },
    { principal: "mixed@example.com", level: "CAN_VIEW" },
    { principal: "analysts", kind: "group", level: "CAN_VIEW" },
    { principal: "leads", kind: "group", level: "CAN_EDIT" },
    { principal: "bosses", kind: "group", level: "CAN_MANAGE" },
  ],
};

// What each caller holds, worked out by hand from META and GROUPS_OF.
const EXPECTED_LEVEL = {
  owner: "CAN_MANAGE",
  manager: "CAN_MANAGE",
  editor: "CAN_EDIT",
  viewer: "CAN_VIEW",
  analyst: "CAN_VIEW", // through a group
  lead: "CAN_EDIT", // through a group
  both: "CAN_EDIT", // two groups: the higher wins, and "Analysts" matches "analysts"
  mixed: "CAN_EDIT", // CAN_VIEW directly and CAN_EDIT through a group
  bosses: "CAN_MANAGE", // CAN_VIEW and CAN_MANAGE through two groups
  outsider: null, // in a group that holds nothing
  analysts: null, // a person who is named like a group is not in the group
  stranger: null,
};

const callerOf = (name) => ({ principal: `${name}@example.com`, groups: GROUPS_OF[`${name}@example.com`] ?? [] });

test("matrix: the highest level wins, directly or through a group, and groups are not people", () => {
  for (const [name, level] of Object.entries(EXPECTED_LEVEL)) {
    assert.equal(levelFor(callerOf(name), META), level, name);
  }
  // A grant to a group never applies to a person of that name, and a grant to a person never to a group of it.
  assert.equal(levelFor({ principal: "analysts", groups: [] }, META), null);
  assert.equal(levelFor({ principal: "someone@example.com", groups: ["viewer@example.com"] }, META), null);
  assert.equal(levelFor({ principal: "someone@example.com" }, META), null);
});

test("matrix: each level allows exactly its actions", () => {
  const allowed = {
    CAN_VIEW: ["read", "comment"],
    CAN_EDIT: ["read", "comment", "resolve", "publish"],
    CAN_MANAGE: ["read", "comment", "resolve", "publish", "manage"],
  };
  for (const [name, level] of Object.entries(EXPECTED_LEVEL)) {
    for (const action of ["read", "comment", "resolve", "publish", "manage"]) {
      assert.equal(can(callerOf(name), META, action), (allowed[level] ?? []).includes(action), `${name} ${action}`);
    }
  }
});

test("a deck opened to the app gives that level to every caller, and never more", () => {
  const open = (level) => ({ ...META, open_to_app: level });
  assert.equal(levelFor(callerOf("stranger"), open("CAN_VIEW")), "CAN_VIEW");
  assert.equal(levelFor(callerOf("stranger"), open("CAN_EDIT")), "CAN_EDIT");
  assert.equal(levelFor(callerOf("viewer"), open("CAN_EDIT")), "CAN_EDIT");
  assert.equal(levelFor(callerOf("manager"), open("CAN_VIEW")), "CAN_MANAGE");
  assert.equal(levelFor(callerOf("stranger"), open("CAN_MANAGE")), null, "manage is never given to everyone");
  assert.equal(levelFor(callerOf("stranger"), open(null)), null);
  assert.equal(levelFor(null, open("CAN_VIEW")), null, "an unidentified caller is not 'anyone who can open the app'");
});

test("grants name people or groups, and an access change reads the same from the CLI and from JSON", () => {
  assert.deepEqual(parseGrant("Group:Reviewers=edit"), { principal: "reviewers", kind: "group", level: "CAN_EDIT" });
  assert.deepEqual(parseGrant("a@example.com=view"), { principal: "a@example.com", level: "CAN_VIEW" });
  assert.throws(() => parseGrant("group:=view"), /Name a person or group:/);
  assert.equal(parseOpenLevel("none"), null);
  assert.equal(parseOpenLevel("view"), "CAN_VIEW");
  assert.throws(() => parseOpenLevel("manage"), /never manage/);

  const change = parseAccessChange({
    grants: [
      { principal: "a@example.com", level: "edit" },
      { principal: "Team", kind: "group", level: "view" },
      { principal: "b@example.com", level: "none" },
    ],
    revoke: [{ principal: "group:old" }],
    open_to_app: "view",
  });
  assert.deepEqual(change.grants, [
    { principal: "a@example.com", level: "CAN_EDIT" },
    { principal: "team", kind: "group", level: "CAN_VIEW" },
  ]);
  assert.deepEqual(change.revoke, [{ principal: "old", kind: "group" }, { principal: "b@example.com" }]);
  assert.equal(change.open, "CAN_VIEW");
  assert.equal(parseAccessChange({}).open, undefined);
  assert.throws(
    () => parseAccessChange({ grants: [{ principal: "group:x", kind: "user", level: "view" }] }),
    /names a group/,
  );
  assert.throws(() => parseAccessChange({ grants: "x" }), /must be a list/);
  assert.throws(() => parseAccessChange({ grants: [{ principal: "a", kind: "team", level: "view" }] }), /kind is/);

  // A person and a group of the same name are two grants.
  const merged = mergeGrants(
    "owner@example.com",
    [{ principal: "team", level: "CAN_VIEW" }],
    [{ principal: "team", kind: "group", level: "CAN_EDIT" }],
  );
  assert.equal(merged.length, 2);
  const taken = withoutGrants(merged, [{ principal: "team", kind: "group" }, { principal: "ghost" }]);
  assert.deepEqual(taken.grants, [{ principal: "team", level: "CAN_VIEW" }]);
  assert.deepEqual(taken.removed, [{ principal: "team", kind: "group" }]);
  assert.deepEqual(taken.absent, [{ principal: "ghost" }]);
});

// ---- through the request handler ------------------------------------------------------------

const deckFiles = () => [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }];
const body = (value) => Buffer.from(JSON.stringify(value));
const parse = (answer) => JSON.parse(answer.body.toString("utf8"));

/** A hosting app whose platform says who is in which group, and can be told that changed. */
/** @param {{ groupsFor?: (caller: any, headers: any) => any, failWrites?: (path: string, kind?: string) => boolean }} [options] */
async function app({ groupsFor, failWrites } = {}) {
  const memory = memoryFiles();
  const files = {
    read: (p) => memory.read(p),
    list: (p) => memory.list(p),
    write: async (p, bytes) => {
      if (failWrites?.(p)) throw new Error("disk full");
      return memory.write(p, bytes);
    },
    readTagged: (p) => memory.readTagged(p),
    writeIf: async (p, bytes, expected) => {
      if (failWrites?.(p)) throw new Error("disk full");
      return memory.writeIf(p, bytes, expected);
    },
    remove: async (p) => {
      if (failWrites?.(p, "remove")) throw new Error("disk full");
      return memory.remove(p);
    },
  };
  const store = createDeckStore(files, { now: () => new Date("2026-12-14T12:00:00Z") });
  const directory = { ...GROUPS_OF };
  let lookups = 0;
  const server = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    groupsFor:
      groupsFor ??
      ((caller) => {
        lookups += 1;
        return directory[caller.principal] ?? [];
      }),
    allowedOrigins: ["https://review.example.com"],
    serverInfo: { name: "test-review", version: "0" },
  });
  await store.publish({
    caller: who("owner"),
    id: DECK,
    files: deckFiles(),
    grants: META.grants.filter((grant) => grant.kind !== "group"),
  });
  // The groups' grants go in the way a manager would put them there.
  await store.changeAccess({
    caller: who("owner"),
    deck: DECK,
    grants: META.grants.filter((grant) => grant.kind === "group"),
  });
  await store.addComment({ caller: who("owner"), deck: DECK, slide: "1", text: "Check the title" });
  const request = (name, init) => server.handle({ headers: { "x-forwarded-email": `${name}@example.com` }, ...init });
  const tool = async (name, toolName, args) => {
    const answer = await request(name, {
      method: "POST",
      url: "/mcp",
      body: body({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
    });
    assert.equal(answer.status, 200);
    return parse(answer).result;
  };
  return { files: memory, store, server, directory, request, tool, lookups: () => lookups };
}

/** What a tool call came to: its value, or the kind of refusal. */
function outcome(result) {
  if (!result.isError) return "ok";
  const text = result.content[0].text;
  if (/No such deck/.test(text)) return "no such deck";
  if (/needs CAN_/.test(text)) return "forbidden";
  return `error: ${text}`;
}

test("every tool answers each caller by their level: ok, forbidden, or no such deck", async () => {
  const { tool } = await app();
  // read: list_slides; resolve: resolve_comment (undone straight after); manage: who_has_access.
  const expected = {
    owner: ["ok", "ok", "ok"],
    manager: ["ok", "ok", "ok"],
    bosses: ["ok", "ok", "ok"],
    editor: ["ok", "ok", "forbidden"],
    lead: ["ok", "ok", "forbidden"],
    both: ["ok", "ok", "forbidden"],
    mixed: ["ok", "ok", "forbidden"],
    viewer: ["ok", "forbidden", "forbidden"],
    analyst: ["ok", "forbidden", "forbidden"],
    outsider: ["no such deck", "no such deck", "no such deck"],
    analysts: ["no such deck", "no such deck", "no such deck"],
    stranger: ["no such deck", "no such deck", "no such deck"],
  };
  for (const [name, [read, resolve, manage]] of Object.entries(expected)) {
    assert.equal(outcome(await tool(name, "list_slides", { deck: DECK })), read, `${name} reads`);
    const resolved = await tool(name, "resolve_comment", { deck: DECK, comment_id: "c1" });
    assert.equal(outcome(resolved), resolve, `${name} resolves`);
    if (!resolved.isError) await tool(name, "reopen_comment", { deck: DECK, comment_id: "c1" });
    assert.equal(outcome(await tool(name, "who_has_access", { deck: DECK })), manage, `${name} sees who has access`);
    const shared = await tool(name, "share_deck", { deck: DECK, open_to_app: "none" });
    assert.equal(outcome(shared), manage, `${name} shares`);
  }
});

test("a manager shares with a person and a group, and the answer lists who now has access", async () => {
  const { tool } = await app();
  const result = await tool("manager", "share_deck", {
    deck: DECK,
    grants: [
      { principal: "New.Person@Example.com", level: "edit" },
      { principal: "design", kind: "group", level: "view" },
    ],
  });
  assert.equal(result.isError, undefined);
  const access = result.structuredContent.access;
  assert.deepEqual(access[0], { principal: "owner@example.com", kind: "user", level: "CAN_MANAGE", owner: true });
  assert.ok(access.some((entry) => entry.principal === "new.person@example.com" && entry.level === "CAN_EDIT"));
  assert.ok(
    access.some((entry) => entry.principal === "design" && entry.kind === "group" && entry.level === "CAN_VIEW"),
  );
  assert.equal(result.structuredContent.open_to_app, null);
  const listed = (await tool("manager", "who_has_access", { deck: DECK })).structuredContent;
  assert.deepEqual(listed.access, access);
});

test("revoking shows on the next request: a person, a group grant, a group's member and the open setting", async () => {
  const { tool, directory, request } = await app();
  const reads = async (name) => outcome(await tool(name, "list_slides", { deck: DECK }));

  // A person.
  assert.equal(await reads("viewer"), "ok");
  await tool("owner", "share_deck", { deck: DECK, grants: [{ principal: "viewer@example.com", level: "none" }] });
  assert.equal(await reads("viewer"), "no such deck");

  // A group grant: everyone in the group loses it at once.
  assert.equal(await reads("analyst"), "ok");
  assert.equal(await reads("both"), "ok");
  const removed = await tool("owner", "share_deck", {
    deck: DECK,
    grants: [{ principal: "analysts", kind: "group", level: "none" }],
  });
  assert.deepEqual(removed.structuredContent.revoked, [{ principal: "analysts", kind: "group" }]);
  assert.equal(await reads("analyst"), "no such deck");
  assert.equal(await reads("both"), "ok", "still in leads");

  // A member leaving the group on the platform's side.
  directory["both@example.com"] = ["Analysts"];
  assert.equal(await reads("both"), "no such deck");
  directory["both@example.com"] = ["leads"];
  assert.equal(await reads("both"), "ok");
  directory["both@example.com"] = [];
  assert.equal(await reads("both"), "no such deck");

  // The open setting: on, then off.
  assert.equal(await reads("stranger"), "no such deck");
  await tool("owner", "share_deck", { deck: DECK, open_to_app: "view" });
  assert.equal(await reads("stranger"), "ok");
  assert.equal(outcome(await tool("stranger", "resolve_comment", { deck: DECK, comment_id: "c1" })), "forbidden");
  await tool("owner", "share_deck", { deck: DECK, open_to_app: "none" });
  assert.equal(await reads("stranger"), "no such deck");

  // The plain request surface agrees.
  assert.equal(parse(await request("stranger", { method: "GET", url: "/api/decks" })).decks.length, 0);
});

test("a demoted manager loses manage on their next request", async () => {
  const { tool } = await app();
  await tool("owner", "share_deck", { deck: DECK, grants: [{ principal: "manager@example.com", level: "view" }] });
  assert.equal(outcome(await tool("manager", "who_has_access", { deck: DECK })), "forbidden");
  assert.equal(outcome(await tool("manager", "list_slides", { deck: DECK })), "ok");
});

/** A new version of the deck, made as every change is once the app holds it. */
const newVersion = (store, name) =>
  store.change({
    caller: who(name),
    deck: DECK,
    action: "edit",
    note: "Edited",
    produce: ({ html }) => ({ html: `${html}\n<!-- edited by ${name} -->` }),
  });

test("opening a deck to the app: private by default, view or edit, never manage, kept across a publish and a reload", async () => {
  const { tool, store, files } = await app();
  assert.equal((await tool("owner", "who_has_access", { deck: DECK })).structuredContent.open_to_app, null);
  assert.equal(outcome(await tool("stranger", "list_slides", { deck: DECK })), "no such deck");

  const refused = await tool("owner", "share_deck", { deck: DECK, open_to_app: "manage" });
  assert.match(refused.content[0].text, /never manage/);

  await tool("owner", "share_deck", { deck: DECK, open_to_app: "edit" });
  assert.equal(outcome(await tool("stranger", "resolve_comment", { deck: DECK, comment_id: "c1" })), "ok");
  assert.equal(outcome(await tool("stranger", "who_has_access", { deck: DECK })), "forbidden");
  await newVersion(store, "stranger");
  assert.equal(store.readable(who("stranger"), DECK).meta.open_to_app, "CAN_EDIT", "a new version keeps the setting");

  const reloaded = createDeckStore(files);
  await reloaded.load();
  assert.equal(reloaded.readable(who("stranger"), DECK).meta.open_to_app, "CAN_EDIT");
  assert.deepEqual(reloaded.visibleDecks({ principal: "nobody@example.com" }).length, 1);
});

test("the owner's access cannot be changed, and a change must name something", async () => {
  const { tool } = await app();
  for (const grants of [
    [{ principal: "owner@example.com", level: "view" }],
    [{ principal: "Owner@Example.com", level: "none" }],
  ]) {
    const refused = await tool("manager", "share_deck", { deck: DECK, grants });
    assert.match(refused.content[0].text, /owner always has CAN_MANAGE/);
  }
  // A group that happens to share the owner's name is only a group.
  const group = await tool("manager", "share_deck", {
    deck: DECK,
    grants: [{ principal: "owner@example.com", kind: "group", level: "view" }],
  });
  assert.equal(group.isError, undefined);
  assert.match((await tool("manager", "share_deck", { deck: DECK })).content[0].text, /Name a person or group/);
  assert.match(
    (await tool("manager", "share_deck", { deck: DECK, grants: [{ principal: "x", level: "root" }] })).content[0].text,
    /Unknown access level/,
  );
});

test("a deck holds a bounded number of grants, however they arrive", async () => {
  const { store, files } = await app();
  const many = Array.from({ length: 200 }, (_, i) => ({ principal: `p${i}@example.com`, level: "CAN_VIEW" }));
  await assert.rejects(store.changeAccess({ caller: who("owner"), deck: DECK, grants: many }), /at most 200 grants/);
  const fewer = many.slice(0, 190);
  await store.changeAccess({ caller: who("owner"), deck: DECK, grants: fewer });

  // A publish carries grants too, for a new deck, and obeys the same limit.
  const versionsBefore = store.access(who("owner"), DECK).access.length;
  await assert.rejects(
    store.publish({
      caller: who("stranger"),
      id: "crowded",
      files: deckFiles(),
      grants: [...many, ...many.map((g) => ({ ...g, kind: "group" }))],
    }),
    /at most 200 grants/,
  );
  assert.equal(store.access(who("owner"), DECK).access.length, versionsBefore, "a refused publish changed nothing");
  assert.equal(store.visibleDecks(who("stranger")).length, 0, "and created nothing");
  assert.equal(
    [...files.files.keys()].some((key) => key.startsWith("decks/crowded/") || key.startsWith(`decks/${DECK}/v2`)),
    false,
    "and left no version behind",
  );
});

test("a failed write leaves the old access in force, in memory and in storage", async () => {
  let fail = false;
  const { tool, store, files } = await app({ failWrites: (p) => fail && p.endsWith("meta.json") });
  fail = true;
  await assert.rejects(
    store.changeAccess({
      caller: who("owner"),
      deck: DECK,
      grants: [{ principal: "late@example.com", level: "CAN_VIEW" }],
    }),
    /disk full/,
  );
  assert.equal(outcome(await tool("late", "list_slides", { deck: DECK })), "no such deck");
  fail = false;
  const reloaded = createDeckStore(files);
  await reloaded.load();
  assert.equal(
    reloaded.access(who("owner"), DECK).access.some((entry) => entry.principal === "late@example.com"),
    false,
  );
});

test("the groups hook is asked on every request, fails closed, and is the only source of groups", async () => {
  /** @type {any} */
  let answer = ["analysts"];
  const calls = [];
  const { tool, request } = await app({
    groupsFor: (caller, headers) => {
      calls.push([caller.principal, headers["x-forwarded-email"]]);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const reads = async (name, extra = {}) => {
    const answerBody = await request(name, {
      method: "POST",
      url: "/mcp",
      headers: { "x-forwarded-email": `${name}@example.com`, ...extra },
      body: body({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_slides", arguments: { deck: DECK } },
      }),
    });
    return outcome(parse(answerBody).result);
  };
  assert.equal(await reads("stranger"), "ok");
  assert.equal(await reads("stranger"), "ok");
  assert.equal(calls.length, 2, "asked once per request, never remembered");
  assert.deepEqual(calls[0], ["stranger@example.com", "stranger@example.com"]);

  answer = new Error("directory unreachable");
  const logged = [];
  const original = console.error;
  console.error = (line) => logged.push(line);
  try {
    assert.equal(await reads("stranger"), "no such deck", "no group grant applies when the lookup fails");
    assert.equal(await reads("viewer"), "ok", "a direct grant still applies");
    assert.equal(await reads("owner"), "ok", "the owner is never locked out by it");
  } finally {
    console.error = original;
  }
  assert.match(logged[0], /group lookup failed: directory unreachable/);

  for (const junk of [null, "analysts", [42, null, { name: "analysts" }], [""]]) {
    answer = junk;
    assert.equal(await reads("stranger"), "no such deck", JSON.stringify(junk));
  }

  // A header that merely claims groups is not a source of them.
  answer = [];
  assert.equal(await reads("stranger", { "x-forwarded-groups": "analysts", "x-groups": "analysts" }), "no such deck");
  assert.equal(outcome(await tool("stranger", "list_slides", { deck: DECK })), "no such deck");
});

test("removing a deck needs CAN_MANAGE, hides it at once and deletes everything it held", async () => {
  const { request, store, files, tool } = await app();
  await newVersion(store, "owner");
  const remove = (name, id = DECK) => request(name, { method: "DELETE", url: `/api/decks/${id}` });
  const before = [...files.files.keys()].filter((key) => key.startsWith(`decks/${DECK}/`));
  assert.ok(before.some((key) => key.includes("/comments/")) && before.some((key) => key.includes("/v2-")));

  assert.equal((await remove("stranger")).status, 404);
  assert.equal((await remove("editor")).status, 403);
  assert.equal((await remove("viewer")).status, 403);
  assert.equal((await remove("owner", "not-a-deck")).status, 404);
  assert.equal(outcome(await tool("viewer", "list_slides", { deck: DECK })), "ok", "refusals removed nothing");

  const answer = await remove("bosses"); // CAN_MANAGE through a group
  assert.equal(answer.status, 200);
  assert.deepEqual(parse(answer), { deck: DECK, removed: true, cleanup: "done" });
  for (const name of ["owner", "viewer", "analyst", "bosses"]) {
    assert.equal(outcome(await tool(name, "list_slides", { deck: DECK })), "no such deck", name);
  }
  assert.equal(parse(await request("owner", { method: "GET", url: "/api/decks" })).decks.length, 0);
  assert.deepEqual(
    [...files.files.keys()].filter((key) => key.startsWith("decks/")),
    [],
    "versions, comments and the record are gone",
  );
  assert.equal((await remove("owner")).status, 404, "removing twice is no such deck");

  // The id is free again and starts clean: no old comments, no old grants.
  const again = await store.publish({ caller: who("stranger"), id: DECK, files: deckFiles() });
  assert.equal(again.version, 1);
  assert.equal(again.meta.owner, "stranger@example.com");
  assert.deepEqual(again.meta.grants, []);
  assert.equal(store.listComments(who("stranger"), { deck: DECK, status: "all" }).matching, 0);
  assert.equal(outcome(await tool("viewer", "list_slides", { deck: DECK })), "no such deck");
});

test("a removal that fails part way still hides the deck, and finishes on the next load or publish", async () => {
  let failing = true;
  const { files, request } = await app({ failWrites: (p, kind) => failing && kind === "remove" });
  const answer = await request("owner", { method: "DELETE", url: `/api/decks/${DECK}` });
  assert.equal(answer.status, 200);
  assert.equal(parse(answer).cleanup, "pending");
  assert.equal(parse(await request("owner", { method: "GET", url: "/api/decks" })).decks.length, 0);
  assert.ok(files.files.has(`decks/${DECK}/meta.json`), "the record is still there, marked removed");
  assert.match(files.files.get(`decks/${DECK}/meta.json`).toString(), /removed_at/);

  // Restarting while storage still fails: hidden, not fatal.
  const stuck = createDeckStore({
    ...files,
    remove: async () => Promise.reject(new Error("still down")),
    read: (p) => files.read(p),
    list: (p) => files.list(p),
    write: (p, b) => files.write(p, b),
    readTagged: (p) => files.readTagged(p),
    writeIf: (p, b, e) => files.writeIf(p, b, e),
  });
  assert.equal(await stuck.load(), 0);
  assert.ok(files.files.has(`decks/${DECK}/meta.json`), "a failed cleanup leaves the marked record to try again");

  // Storage back: the next load deletes it.
  failing = false;
  const healthy = createDeckStore(files);
  assert.equal(await healthy.load(), 0);
  assert.deepEqual(
    [...files.files.keys()].filter((key) => key.startsWith("decks/")),
    [],
  );

  // Or a publish of the same id finishes it first, so old comments never come back.
  const second = await app({ failWrites: (p, kind) => kind === "remove" && failing });
  failing = true;
  await second.request("owner", { method: "DELETE", url: `/api/decks/${DECK}` });
  failing = false;
  const fresh = await second.store.publish({ caller: who("stranger"), id: DECK, files: deckFiles() });
  assert.equal(fresh.meta.owner, "stranger@example.com");
  assert.equal(second.store.listComments(who("stranger"), { deck: DECK, status: "all" }).matching, 0);
  assert.equal(
    [...second.files.files.keys()].some((key) => key.includes("/comments/")),
    false,
  );
});

test("a removal deletes the record last, so a failure part way is always found again", async () => {
  const removed = [];
  const { request } = await app({
    failWrites: (p, kind) => {
      if (kind === "remove") removed.push(p);
      return false;
    },
  });
  assert.equal((await request("owner", { method: "DELETE", url: `/api/decks/${DECK}` })).status, 200);
  const deckPaths = removed.filter((p) => p.startsWith(`decks/${DECK}/`));
  assert.deepEqual(deckPaths.slice(-1), [`decks/${DECK}/meta.json`]);
  assert.ok(deckPaths.includes(`decks/${DECK}/comments`) && deckPaths.some((p) => p.startsWith(`decks/${DECK}/v1-`)));
});

test("the access routes: who, share, and revoke over HTTP, with the same checks", async () => {
  const { request } = await app();
  const access = (name, init = {}) => request(name, { url: `/api/decks/${DECK}/access`, method: "GET", ...init });
  assert.equal((await access("stranger")).status, 404);
  assert.equal((await access("editor")).status, 403);
  const listed = parse(await access("manager"));
  assert.equal(listed.owner, "owner@example.com");
  assert.equal(listed.access.length, 1 + META.grants.length);

  const post = (name, value, headers = {}) =>
    access(name, {
      method: "POST",
      body: body(value),
      headers: { "x-forwarded-email": `${name}@example.com`, ...headers },
    });
  assert.equal((await post("editor", { open_to_app: "view" })).status, 403);
  assert.equal((await post("stranger", { open_to_app: "view" })).status, 404);
  assert.equal((await post("manager", {})).status, 400);
  assert.equal((await post("manager", { grants: [{ principal: "a", level: "root" }] })).status, 400);
  assert.equal(
    (await post("manager", { open_to_app: "view" }, { origin: "https://elsewhere.example.com" })).status,
    403,
    "a page on another site cannot drive it",
  );
  const done = await post("manager", {
    grants: [{ principal: "group:new-team", level: "edit" }],
    revoke: [{ principal: "viewer@example.com" }],
  });
  assert.equal(done.status, 200);
  assert.deepEqual(parse(done).revoked, [{ principal: "viewer@example.com" }]);
  assert.ok(parse(done).access.some((entry) => entry.principal === "new-team" && entry.kind === "group"));
  assert.equal((await request("viewer", { method: "GET", url: "/api/decks" })).status, 200);
  assert.equal(parse(await request("viewer", { method: "GET", url: "/api/decks" })).decks.length, 0);
  assert.equal((await request("owner", { method: "GET", url: "/" })).status, 200);
  assert.equal(
    (
      await request("owner", {
        method: "DELETE",
        url: `/api/decks/${DECK}`,
        headers: { "x-forwarded-email": "owner@example.com", origin: "https://elsewhere.example.com" },
      })
    ).status,
    403,
  );
});

test("a publish carries group grants but can only add, and needs CAN_MANAGE to change them", async () => {
  const { request, store } = await app();
  const files = deckFiles().map((file) => ({ path: file.path, base64: file.bytes.toString("base64") }));
  const publish = (name, extra) =>
    request(name, {
      method: "POST",
      url: "/api/decks/new-deck/versions",
      body: body({ files, adopt: true, ...extra }),
    });
  const created = await publish("owner", { grants: [{ principal: "group:reviewers", level: "view" }] });
  assert.equal(created.status, 201);
  assert.deepEqual(parse(created).grants, [{ principal: "reviewers", kind: "group", level: "CAN_VIEW" }]);
  assert.equal((await publish("owner", { grants: [{ principal: "a@example.com", level: "none" }] })).status, 400);
  assert.equal(store.visibleDecks({ principal: "x@example.com", groups: ["reviewers"] }).length, 1);
});

test("MCP: share_deck and who_has_access are listed, and share_deck says it changes access", () => {
  const names = MCP_TOOLS.map((tool) => tool.name);
  assert.ok(names.includes("share_deck") && names.includes("who_has_access"));
  const share = MCP_TOOLS.find((tool) => tool.name === "share_deck");
  assert.equal(share.annotations.readOnlyHint, false);
  assert.match(share.description, /needs CAN_MANAGE/);
  assert.equal(MCP_TOOLS.find((tool) => tool.name === "who_has_access").annotations.readOnlyHint, true);
});

// ---- the command line -----------------------------------------------------------------------

test("deck hosted who, share, unshare and remove send the right calls", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-share-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "deck.html"), SAMPLE);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ access: [] }), { status: 200 });
  };
  const run = () => ({ status: 0, stdout: "tok", stderr: "" });
  const cli = (args) =>
    runHosted([...args, "--url", "https://review.example.com", "--token-command", "t"], {
      fetchImpl: /** @type {any} */ (fetchImpl),
      run: /** @type {any} */ (run),
    });
  const id = /\/api\/decks\/([^/]+)\//;

  await cli(["who", dir]);
  assert.equal(calls[0].method, "GET");
  assert.match(calls[0].url, /\/api\/decks\/hosted-share-[a-z0-9]+-[0-9a-f]{8}\/access$/);
  const folderId = id.exec(calls[0].url)[1];

  await cli(["share", dir, "--grant", "A@example.com=edit, group:Reviewers=view", "--open-to-app", "View"]);
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(calls[1].body, {
    grants: [
      { principal: "a@example.com", level: "CAN_EDIT" },
      { principal: "reviewers", kind: "group", level: "CAN_VIEW" },
    ],
    open_to_app: "view",
  });
  await cli(["share", dir, "--open-to-app", "none"]);
  assert.deepEqual(calls[2].body, { grants: [], open_to_app: "none" });

  await cli(["unshare", dir, "a@example.com", "group:Reviewers,b@example.com"]);
  assert.deepEqual(calls[3].body, {
    revoke: [{ principal: "a@example.com" }, { principal: "reviewers", kind: "group" }, { principal: "b@example.com" }],
  });

  // With --id the deck is named by it, so every positional is someone to take away.
  await cli(["unshare", "--id", "chosen", "a@example.com", "group:Reviewers"]);
  assert.match(calls.at(-1).url, /\/api\/decks\/chosen\/access$/);
  assert.deepEqual(calls.at(-1).body, {
    revoke: [{ principal: "a@example.com" }, { principal: "reviewers", kind: "group" }],
  });
  // A deck that is no longer on this computer is named by its hosted id.
  await cli(["who", "old-deck-12345678"]);
  assert.match(calls[5].url, /\/api\/decks\/old-deck-12345678\/access$/);
  await cli(["who", dir, "--id", "chosen"]);
  assert.match(calls[6].url, /\/api\/decks\/chosen\/access$/);

  const before = calls.length;
  await assert.rejects(cli(["remove", dir]), /deletes every version and every comment/);
  await assert.rejects(cli(["share", dir]), /Name who to share with/);
  await assert.rejects(cli(["unshare", dir]), /Name who to take away/);
  await assert.rejects(cli(["share", dir, "--grant", "nobody"]), /A grant reads/);
  await assert.rejects(cli(["share", dir, "--open-to-app", "manage"]), /never manage/);
  await assert.rejects(cli(["who", path.join(dir, "missing deck")]), /No deck folder or hosted deck id/);
  assert.equal(calls.length, before, "nothing was sent for a command that was refused first");

  await cli(["remove", dir, "--yes"]);
  assert.equal(calls.at(-1).method, "DELETE");
  assert.equal(calls.at(-1).url, `https://review.example.com/api/decks/${folderId}`);
});
