// The hosted review's core: who may see what, the published-deck store, the MCP door and the
// request handler, all called in process (no port is opened), and the publish command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { MCP_TOOLS } from "../src/hosted/mcp.js";
import { can, levelFor, mergeGrants, parseGrant, parseLevel } from "../src/hosted/permissions.js";
import { collectDeckFiles, hostedDeckId, runHosted, tokenFromCommand } from "../src/hosted/publish.js";
import { findPublishedSlide, readPublishedSlides } from "../src/hosted/published-deck.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const OWNER = { principal: "owner@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const EDITOR = { principal: "editor@example.com" };
const STRANGER = { principal: "stranger@example.com" };

const deckFiles = (html = SAMPLE) => [
  { path: "deck.html", bytes: Buffer.from(html) },
  { path: "theme/theme.css", bytes: Buffer.from("body.deck{}") },
];

async function publishedStore() {
  const files = memoryFiles();
  const store = createDeckStore(files, { now: () => new Date("2026-11-25T12:00:00Z") });
  await store.publish({
    caller: OWNER,
    id: "cleaner-air-1234abcd",
    files: deckFiles(),
    grants: [
      { principal: "Viewer@Example.com", level: "CAN_VIEW" },
      { principal: "editor@example.com", level: "CAN_EDIT" },
    ],
  });
  return { files, store };
}

function server(store) {
  return createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email", "x-forwarded-user"]),
    allowedOrigins: ["https://review.example.com"],
    serverInfo: { name: "test-review", version: "0" },
  });
}

const as = (caller, extra = {}) => ({ "x-forwarded-email": caller.principal, ...extra });
const body = (value) => Buffer.from(JSON.stringify(value));
const parse = (answer) => JSON.parse(answer.body.toString("utf8"));
const callTool = (name, args) =>
  body({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

test("levels: the owner manages, the highest grant wins, a stranger has none", () => {
  const meta = {
    owner: "Owner@example.com",
    grants: [
      { principal: "viewer@example.com", level: "CAN_VIEW" },
      { principal: "viewer@example.com", level: "CAN_EDIT" },
    ],
  };
  assert.equal(levelFor({ principal: "owner@EXAMPLE.com" }, meta), "CAN_MANAGE");
  assert.equal(levelFor(VIEWER, meta), "CAN_EDIT");
  assert.equal(levelFor(STRANGER, meta), null);
  assert.equal(levelFor(null, meta), null);
  assert.equal(can(VIEWER, meta, "read"), true);
  assert.equal(can(VIEWER, meta, "publish"), true);
  assert.equal(can(VIEWER, meta, "manage"), false);
  assert.equal(can(STRANGER, meta, "read"), false);
  assert.throws(() => can(VIEWER, meta, "delete-everything"), /Unknown hosted action/);
});

test("grants parse from the command line and merge without listing the owner", () => {
  assert.deepEqual(parseGrant("A.Person@Example.com=view"), { principal: "a.person@example.com", level: "CAN_VIEW" });
  assert.equal(parseLevel("CAN_manage"), "CAN_MANAGE");
  assert.throws(() => parseLevel("admin"), /Unknown access level/);
  assert.throws(() => parseGrant("nobody"), /A grant reads/);
  assert.throws(() => parseGrant("=view"), /A grant reads/);
  assert.deepEqual(
    mergeGrants(
      "owner@example.com",
      [{ principal: "a@example.com", level: "CAN_VIEW" }],
      [
        { principal: "A@example.com", level: "edit" },
        { principal: "owner@example.com", level: "view" },
      ],
    ),
    [{ principal: "a@example.com", level: "CAN_EDIT" }],
  );
});

test("published slides keep their ids, titles, text and notes, and match deck hash", async () => {
  const slides = readPublishedSlides(SAMPLE);
  assert.ok(slides.length >= 5);
  for (const slide of slides) {
    assert.ok(slide.slide_id, `slide ${slide.number} has an id`);
    assert.ok(slide.title.length > 0);
    assert.match(slide.hash, /^[0-9a-f]{16}$/);
    assert.ok(slide.html.startsWith("<div"));
  }
  const { deckSlideHashes } = await import("../src/slide-hash.js");
  assert.deepEqual(
    slides.map((slide) => slide.hash),
    deckSlideHashes(SAMPLE).map((slide) => slide.hash),
  );
  assert.equal(findPublishedSlide(slides, slides[2].slide_id), slides[2]);
  assert.equal(findPublishedSlide(slides, "3"), slides[2]);
  assert.equal(findPublishedSlide(slides, "nope"), undefined);

  const withNotes = readPublishedSlides(
    '<div class="slide" data-slide-id="a1"><h1>Hi</h1><p>Body</p><script>x()</script></div><div class="speaker-notes" data-slide-notes="a1"><p>Say hello</p></div>',
  );
  assert.equal(withNotes[0].title, "Hi");
  assert.equal(withNotes[0].text, "Hi Body");
  assert.equal(withNotes[0].notes, "Say hello");
});

test("the store: publish creates, versions, survives a reload, and hides decks from strangers", async () => {
  const { files, store } = await publishedStore();
  assert.deepEqual(
    store.visibleDecks(STRANGER).map((meta) => meta.id),
    [],
  );
  assert.deepEqual(
    store.visibleDecks(VIEWER).map((meta) => meta.id),
    ["cleaner-air-1234abcd"],
  );
  assert.throws(() => store.readable(STRANGER, "cleaner-air-1234abcd"), /No such deck/);
  assert.throws(() => store.readable(VIEWER, "missing"), /No such deck/);

  await assert.rejects(
    store.publish({ caller: STRANGER, id: "cleaner-air-1234abcd", files: deckFiles() }),
    /No such deck/,
  );
  await assert.rejects(
    store.publish({ caller: VIEWER, id: "cleaner-air-1234abcd", files: deckFiles() }),
    /source is the app/,
  );
  // Once the app holds the deck, a second whole-deck publish would overwrite other people's edits.
  await assert.rejects(
    store.publish({ caller: EDITOR, id: "cleaner-air-1234abcd", files: deckFiles() }),
    /source is the app/,
  );
  await store.change({
    caller: EDITOR,
    deck: "cleaner-air-1234abcd",
    action: "edit",
    note: "Edited",
    produce: ({ html }) => ({ html: `${html}\n<!-- v2 -->` }),
  });
  const second = store.readable(EDITOR, "cleaner-air-1234abcd");
  assert.equal(second.meta.owner, "owner@example.com");
  assert.equal(second.meta.versions[1].published_by, "editor@example.com");
  // The second version shares the unchanged theme file with the first: it holds one copy.
  assert.equal([...files.files.keys()].filter((key) => key.endsWith("/theme/theme.css")).length, 1);
  assert.equal((await store.readFile(VIEWER, "cleaner-air-1234abcd", "theme/theme.css")).toString(), "body.deck{}");

  const reloaded = createDeckStore(files);
  assert.equal(await reloaded.load(), 1);
  assert.equal(reloaded.readable(VIEWER, "cleaner-air-1234abcd").meta.versions.length, 2);
  assert.equal(reloaded.readable(VIEWER, "cleaner-air-1234abcd").slides.length, readPublishedSlides(SAMPLE).length);
});

test("the store refuses bad ids, paths, empty decks and oversize publishes", async () => {
  const store = createDeckStore(memoryFiles());
  const publish = (overrides) => store.publish({ caller: OWNER, id: "deck-1", files: deckFiles(), ...overrides });
  await assert.rejects(publish({ id: "../etc" }), /A deck id/);
  await assert.rejects(publish({ caller: null }), /signed-in caller/);
  for (const bad of ["../x", "/abs", "a/../b", ".hidden", "a\\b", "theme//x"]) {
    await assert.rejects(
      publish({ files: [...deckFiles(), { path: bad, bytes: Buffer.from("x") }] }),
      /Refused file path/,
    );
  }
  await assert.rejects(publish({ files: [{ path: "theme/a.css", bytes: Buffer.from("") }] }), /must include deck.html/);
  await assert.rejects(publish({ files: deckFiles("<p>no slides</p>") }), /no slides/);
  await assert.rejects(publish({ files: [...deckFiles(), ...deckFiles()] }), /Duplicate file/);
  const big = Buffer.alloc(25 * 1024 * 1024);
  await assert.rejects(publish({ files: [...deckFiles(), { path: "big.bin", bytes: big }] }), /at most/);
  assert.deepEqual(store.visibleDecks(OWNER), []);
});

test("a damaged deck record hides that deck only", async () => {
  const { files } = await publishedStore();
  await files.write("decks/broken-1/meta.json", Buffer.from("{not json"));
  await files.write("decks/BAD ID/meta.json", Buffer.from("{}"));
  const store = createDeckStore(files);
  assert.equal(await store.load(), 1);
});

test("MCP: initialize, list tools, and every tool answers only what the caller may see", async () => {
  const { store } = await publishedStore();
  const { handle } = server(store);
  const init = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: body({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    }),
  );
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  const odd = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: body({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
    }),
  );
  assert.equal(odd.result.protocolVersion, "2025-11-25");

  const notification = await handle({
    method: "POST",
    url: "/mcp",
    headers: as(VIEWER),
    body: body({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notification.status, 202);

  const tools = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: body({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
  );
  assert.deepEqual(
    tools.result.tools.map((tool) => tool.name),
    MCP_TOOLS.map((tool) => tool.name),
  );

  const listed = parse(
    await handle({ method: "POST", url: "/mcp", headers: as(VIEWER), body: callTool("list_decks", {}) }),
  );
  assert.equal(listed.result.structuredContent.decks[0].access, "CAN_VIEW");
  const strangers = parse(
    await handle({ method: "POST", url: "/mcp", headers: as(STRANGER), body: callTool("list_decks", {}) }),
  );
  assert.deepEqual(strangers.result.structuredContent.decks, []);

  const slides = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: callTool("list_slides", { deck: "cleaner-air-1234abcd" }),
    }),
  ).result.structuredContent.slides;
  assert.equal(slides.length, readPublishedSlides(SAMPLE).length);

  const read = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: callTool("read_slide", { deck: "cleaner-air-1234abcd", slide: slides[1].slide_id }),
    }),
  ).result;
  assert.equal(read.structuredContent.slide_id, slides[1].slide_id);
  assert.equal(read.structuredContent.html, undefined);
  const withHtml = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: callTool("read_slide", { deck: "cleaner-air-1234abcd", slide: "2", include_html: true }),
    }),
  ).result;
  assert.match(withHtml.structuredContent.html, /^<div/);

  for (const [name, args] of [
    ["list_slides", { deck: "cleaner-air-1234abcd" }],
    ["read_slide", { deck: "cleaner-air-1234abcd", slide: "1" }],
  ]) {
    const refused = parse(
      await handle({ method: "POST", url: "/mcp", headers: as(STRANGER), body: callTool(name, args) }),
    ).result;
    assert.equal(refused.isError, true, String(name));
    assert.match(refused.content[0].text, /No such deck/);
  }
  const missingSlide = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: callTool("read_slide", { deck: "cleaner-air-1234abcd", slide: "99" }),
    }),
  ).result;
  assert.equal(missingSlide.isError, true);

  const unknown = parse(
    await handle({ method: "POST", url: "/mcp", headers: as(VIEWER), body: callTool("toString", {}) }),
  );
  assert.equal(unknown.error.code, -32602);
  const method = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: body({ jsonrpc: "2.0", id: 3, method: "resources/list" }),
    }),
  );
  assert.equal(method.error.code, -32601);
  const batch = parse(
    await handle({
      method: "POST",
      url: "/mcp",
      headers: as(VIEWER),
      body: body([
        { jsonrpc: "2.0", id: 4, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ]),
    }),
  );
  assert.deepEqual(batch, [{ jsonrpc: "2.0", id: 4, result: {} }]);
});

test("requests: identity is required, cross-site writes are refused, publish goes through the store", async () => {
  const { store } = await publishedStore();
  const { handle } = server(store);
  assert.equal((await handle({ method: "GET", url: "/health", headers: {} })).status, 200);
  assert.equal((await handle({ method: "GET", url: "/", headers: {} })).status, 401);
  assert.equal((await handle({ method: "POST", url: "/mcp", headers: {}, body: body({}) })).status, 401);
  assert.equal(
    parse(await handle({ method: "GET", url: "/", headers: { "x-forwarded-user": "123@456" } })).you,
    "123@456",
  );
  assert.equal(
    parse(
      await handle({ method: "GET", url: "/", headers: { "x-forwarded-email": "A@B.com", "x-forwarded-user": "1@2" } }),
    ).you,
    "a@b.com",
  );
  assert.equal((await handle({ method: "GET", url: "/mcp", headers: as(VIEWER) })).status, 405);
  assert.equal(
    (await handle({ method: "POST", url: "/mcp", headers: as(VIEWER), body: Buffer.from("{oops") })).status,
    400,
  );
  assert.equal(
    (
      await handle({
        method: "POST",
        url: "/mcp",
        headers: as(VIEWER, { origin: "https://elsewhere.example.com" }),
        body: callTool("list_decks", {}),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await handle({
        method: "POST",
        url: "/mcp",
        headers: as(VIEWER, { origin: "https://review.example.com/" }),
        body: callTool("list_decks", {}),
      })
    ).status,
    200,
  );
  assert.equal((await handle({ method: "GET", url: "/api/nothing", headers: as(VIEWER) })).status, 404);

  const decks = parse(await handle({ method: "GET", url: "/api/decks", headers: as(EDITOR) }));
  assert.equal(decks.decks[0].access, "CAN_EDIT");

  const files = deckFiles().map((file) => ({ path: file.path, base64: file.bytes.toString("base64") }));
  const publish = (caller, id, extra = {}) =>
    handle({
      method: "POST",
      url: `/api/decks/${id}/versions`,
      headers: as(caller),
      body: body({ files, adopt: true, ...extra }),
    });
  // An older slidewright publishes without `adopt` and would leave a folder that looks local while the app holds the deck.
  const older = await handle({
    method: "POST",
    url: "/api/decks/older-client/versions",
    headers: as(OWNER),
    body: body({ files }),
  });
  assert.equal(older.status, 400);
  assert.match(parse(older).error, /update slidewright/);
  const listed = parse(await handle({ method: "GET", url: "/api/decks", headers: as(OWNER) }));
  assert.ok(!listed.decks.some((deck) => deck.id === "older-client"), "a refused publish stores nothing");
  assert.equal((await publish(STRANGER, "cleaner-air-1234abcd")).status, 404);
  assert.equal(
    (await publish(VIEWER, "cleaner-air-1234abcd")).status,
    400,
    "the deck is in the app: nobody republishes it",
  );
  const again = await publish(EDITOR, "cleaner-air-1234abcd");
  assert.equal(again.status, 400, "a deck the app holds takes no whole-deck publish");
  assert.match(parse(again).error, /source is the app/);
  const created = await publish(STRANGER, "strangers-own-deck", {
    grants: [{ principal: "viewer@example.com", level: "view" }],
  });
  assert.equal(created.status, 201);
  assert.equal(parse(created).owner, "stranger@example.com");
  assert.equal((await publish(OWNER, "x", { grants: [{ principal: "a@b.c", level: "root" }] })).status, 400);
  assert.equal(
    (
      await handle({
        method: "POST",
        url: "/api/decks/y/versions",
        headers: as(OWNER),
        body: body({ adopt: true, files: [{ path: "../deck.html", base64: "" }] }),
      })
    ).status,
    400,
  );
});

test("an unexpected failure answers 500 without its details", async () => {
  const store = {
    visibleDecks: () => {
      throw new Error("secret internals");
    },
  };
  const { handle } = server(/** @type {any} */ (store));
  const answer = await handle({ method: "GET", url: "/", headers: as(OWNER) });
  assert.equal(answer.status, 500);
  assert.doesNotMatch(answer.body.toString(), /secret internals/);
});

test("publish collects the built deck and keeps history, review state, sources and materials local", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deck = path.join(dir, "My Deck!");
  for (const sub of ["theme", "assets", "snapshots/s1", ".rounds", "exports", "slides", "materials", ".locks"]) {
    mkdirSync(path.join(deck, sub), { recursive: true });
  }
  writeFileSync(path.join(deck, "deck.html"), SAMPLE);
  writeFileSync(path.join(deck, "deck.json"), "{}");
  writeFileSync(path.join(deck, "theme/theme.css"), "x");
  writeFileSync(path.join(deck, "assets/pic.png"), "png");
  writeFileSync(path.join(deck, "deck.review.html"), "r");
  writeFileSync(path.join(deck, "snapshots/s1/deck.html"), "old");
  writeFileSync(path.join(deck, "materials/notes.pdf"), "pdf");
  writeFileSync(path.join(deck, ".env"), "SECRET=1");
  writeFileSync(path.join(dir, "outside.txt"), "outside");
  symlinkSync(path.join(dir, "outside.txt"), path.join(deck, "assets/link.txt"));

  const { files, skipped } = collectDeckFiles(deck);
  assert.deepEqual(
    files.map((file) => file.path),
    ["assets/pic.png", "deck.html", "deck.json", "theme/theme.css"],
  );
  assert.deepEqual(skipped, ["materials"]);
  assert.match(hostedDeckId(deck), /^my-deck-[0-9a-f]{8}$/);
  assert.equal(hostedDeckId(deck), hostedDeckId(deck));
});

test("the token command's output is read as JSON or raw text, and failures say so", () => {
  const run =
    (stdout, status = 0, stderr = "") =>
    () => ({ status, stdout, stderr });
  assert.equal(tokenFromCommand("x", { run: /** @type {any} */ (run('{"access_token":"abc","expiry":"x"}')) }), "abc");
  assert.equal(tokenFromCommand("x", { run: /** @type {any} */ (run("raw-token\n")) }), "raw-token");
  assert.throws(
    () => tokenFromCommand("x", { run: /** @type {any} */ (run("", 1, "not signed in")) }),
    /token command failed/,
  );
  assert.throws(() => tokenFromCommand("x", { run: /** @type {any} */ (run("two words")) }), /printed no token/);
  assert.throws(() => tokenFromCommand("", {}), /No token command/);
});

test("the token command goes to the platform's shell whole, so a quoted Windows path survives", () => {
  /** @type {any[]} */
  const calls = [];
  const run = /** @type {any} */ (
    (/** @type {string} */ program, /** @type {string[]} */ args, /** @type {any} */ options) => {
      calls.push({ program, args, shell: options.shell });
      return { status: 0, stdout: "tok", stderr: "" };
    }
  );
  const command = '"C:\\Program Files\\tool\\tool.exe" auth token';
  tokenFromCommand(command, { run });
  assert.deepEqual(calls, [{ program: command, args: [], shell: true }]);
});

test("deck hosted publish posts the deck with the token, and decks lists", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "deck.html"), SAMPLE);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const answer = init.method === "POST" ? { deck: "d", version: 1 } : { decks: [] };
    return new Response(JSON.stringify(answer), { status: init.method === "POST" ? 201 : 200 });
  };
  const run = () => ({ status: 0, stdout: '{"access_token":"tok"}', stderr: "" });
  const result = await runHosted(
    [
      "publish",
      dir,
      "--url",
      "https://review.example.com/",
      "--grant",
      "a@example.com=view, b@example.com=edit",
      "--token-command",
      "t",
    ],
    { fetchImpl: /** @type {any} */ (fetchImpl), run: /** @type {any} */ (run) },
  );
  assert.equal(result.published.version, 1);
  assert.equal(result.mcp, "https://review.example.com/mcp");
  assert.match(
    calls[0].url,
    /^https:\/\/review\.example\.com\/api\/decks\/hosted-run-[a-z0-9]+-[0-9a-f]{8}\/versions$/,
  );
  assert.equal(calls[0].init.headers.authorization, "Bearer tok");
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent.grants, [
    { principal: "a@example.com", level: "CAN_VIEW" },
    { principal: "b@example.com", level: "CAN_EDIT" },
  ]);
  assert.equal(Buffer.from(sent.files[0].base64, "base64").toString(), SAMPLE);

  const listed = await runHosted(["decks", "--url", "https://review.example.com", "--token-command", "t"], {
    fetchImpl: /** @type {any} */ (fetchImpl),
    run: /** @type {any} */ (run),
  });
  assert.deepEqual(listed.decks, []);

  const insecure = mkdtempSync(path.join(os.tmpdir(), "hosted-run-"));
  t.after(() => rmSync(insecure, { recursive: true, force: true }));
  writeFileSync(path.join(insecure, "deck.html"), SAMPLE);
  await assert.rejects(
    runHosted(["publish", insecure, "--url", "http://review.example.com", "--token-command", "t"], {
      run: /** @type {any} */ (run),
    }),
    /must be https/,
  );
  await assert.rejects(runHosted(["nope", "--url", "https://r.example.com"]), /Unknown hosted action/);
  const redirect = async () => new Response("", { status: 302 });
  await assert.rejects(
    runHosted(["decks", "--url", "https://r.example.com", "--token-command", "t"], {
      fetchImpl: /** @type {any} */ (redirect),
      run: /** @type {any} */ (run),
    }),
    /answered 302/,
  );
});

// A client's headers helper fetches the bearer token afresh on every connection, so a token that expires mid-session is replaced and none is stored.
test("deck hosted token --header prints one Authorization JSON object and asks the token command every time", async () => {
  const tokens = ['{"access_token":"first"}', "second"];
  const asked = [];
  const run = (command) => {
    asked.push(command);
    return { status: 0, stdout: tokens[asked.length - 1], stderr: "" };
  };
  const options = { run: /** @type {any} */ (run) };
  assert.equal(
    await runHosted(["token", "--header", "--token-command", "get-token"], options),
    '{"Authorization":"Bearer first"}',
  );
  assert.equal(
    await runHosted(["token", "--header", "--token-command", "get-token"], options),
    '{"Authorization":"Bearer second"}',
  );
  assert.deepEqual(asked, ["get-token", "get-token"]);
});

test("deck hosted token refuses to print a bare token, and a failing token command prints nothing", async () => {
  const run = () => ({ status: 0, stdout: "secret-token", stderr: "" });
  await assert.rejects(
    runHosted(["token", "--token-command", "t"], { run: /** @type {any} */ (run) }),
    /only printed as an authorization header/,
  );
  const failing = () => ({ status: 1, stdout: "", stderr: "not signed in" });
  await assert.rejects(
    runHosted(["token", "--header", "--token-command", "t"], { run: /** @type {any} */ (failing) }),
    /token command failed/,
  );
});

test("deck hosted mcp prints the endpoint, a headersHelper setup with no token, and the expiry warning", async () => {
  const text = await runHosted(["mcp", "--url", "https://review.example.com/"], {
    run: /** @type {any} */ (() => assert.fail("hosted mcp must not run the token command")),
  });
  assert.match(text, /^MCP endpoint: https:\/\/review\.example\.com\/mcp$/m);
  const server = {
    type: "http",
    url: "https://review.example.com/mcp",
    headersHelper: "slidewright deck hosted token --header",
  };
  const block = text.match(/^ {2}(\{\n {4}"mcpServers"[\s\S]*?\n {2}\})$/m);
  assert.deepEqual(JSON.parse(block[1].replace(/^ {2}/gm, "")), { mcpServers: { slidewright: server } });
  const addJson = text.match(/^ {2}claude mcp add-json --scope user slidewright '(.*)'$/m);
  assert.deepEqual(JSON.parse(addJson[1]), server);
  assert.match(
    text,
    /^ {2}claude mcp add --transport http slidewright https:\/\/review\.example\.com\/mcp --header 'Authorization: Bearer <token>'$/m,
  );
  assert.match(text, /fixed.*expires/);
});

// The printed setup is POSIX shell quoting, read back here by /bin/sh, which a Windows runner lacks.
const posixShellOnly = { skip: process.platform === "win32" ? "needs a POSIX shell" : false };
test(
  "deck hosted mcp puts a --token-command in the helper, quoted so the shell reads it whole",
  posixShellOnly,
  async () => {
    const command = "cloud-cli auth token -p dev | jq -r '.access_token'";
    const text = await runHosted([
      "mcp",
      "--url",
      "https://r.example.com",
      "--token-command",
      command,
      "--name",
      "deck-app",
    ]);
    const addJson = text.match(/^ {2}claude mcp add-json --scope user deck-app (.*)$/m);
    const server = JSON.parse(spawnSync("/bin/sh", ["-c", `printf %s ${addJson[1]}`], { encoding: "utf8" }).stdout);
    // The client runs headersHelper through a shell, which must hand the token command back unchanged.
    const helper = spawnSync(
      "/bin/sh",
      ["-c", `set -- ${server.headersHelper.replace(/^slidewright deck /, "")}; printf '%s\\n' "$@"`],
      {
        encoding: "utf8",
      },
    ).stdout.split("\n");
    assert.deepEqual(helper.slice(0, 5), ["hosted", "token", "--header", "--token-command", command]);
  },
);

test("deck hosted mcp needs the app URL", async () => {
  const saved = process.env.SLIDEWRIGHT_HOSTED_URL;
  delete process.env.SLIDEWRIGHT_HOSTED_URL;
  try {
    await assert.rejects(runHosted(["mcp"]), /No hosting app URL/);
  } finally {
    if (saved !== undefined) process.env.SLIDEWRIGHT_HOSTED_URL = saved;
  }
});
