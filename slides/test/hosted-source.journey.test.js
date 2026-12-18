// The hosted-source journey over real HTTP and the real command line: an owner publishes a deck, two
// agents change it through the app's MCP tools, the owner's folder pulls the newest version, and a
// comment is polled, claimed and resolved. The app runs on a loopback port with its files on a
// real folder; people are named by the bearer token (an email), the way a platform's proxy would
// name them with a header.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decode } from "@toon-format/toon";

import { createDeckStore } from "../src/hosted/deck-store.js";
import { folderFiles, memoryFiles } from "../src/hosted/files.js";
import { createHostedServer } from "../src/hosted/server.js";
import { loadAsReviewCopy } from "./hosted-review-copy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(root, "bin/slidewright.js");
const work = mkdtempSync(path.join(os.tmpdir(), "hosted-journey-"));
const stateDir = path.join(work, "state");
const OWNER = "owner@example.com";
const ANNA = "anna@example.com";
const BEN = "ben@example.com";
const VIEWER = "viewer@example.com";

let listener;
let url;

/** Serve a store over HTTP on a loopback port, naming people by their bearer token. */
async function serve(store) {
  const app = createHostedServer({
    store,
    identify: (headers) => {
      const token = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
      return token ? { principal: token } : null;
    },
    serverInfo: { name: "journey", version: "0" },
  });
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const answer = await app.handle({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      response.writeHead(answer.status, answer.headers);
      response.end(answer.body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  return { server, url: `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}` };
}

before(async () => {
  ({ server: listener, url } = await serve(createDeckStore(folderFiles(path.join(work, "app")))));
});

after(() => {
  listener?.close();
  rmSync(work, { recursive: true, force: true });
});

/** Run the real command line as `who`; resolves with the decoded output and the exit status. */
function cli(who, args, { cwd = work, app = url } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        SLIDEWRIGHT_STATE_DIR: stateDir,
        LAVISH_AXI_TELEMETRY: "0",
        SLIDEWRIGHT_HOSTED_URL: app,
        SLIDEWRIGHT_HOSTED_TOKEN_COMMAND: `echo ${who}`,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => {
      let value = null;
      try {
        value = decode(stdout);
      } catch {
        // Not TOON: the raw text is kept.
      }
      resolve({ status, stdout, stderr, value });
    });
  });
}

let rpc = 0;
/** Call an MCP tool as `who`; resolves with the tool's structured answer, or { error }. */
async function tool(who, name, args, app = url) {
  const response = await fetch(`${app}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = await response.json();
  return result.isError ? { error: result.content[0].text } : result.structuredContent;
}

function freshDeck(name) {
  const dir = path.join(work, name);
  cpSync(path.join(root, "examples/cleaner-air"), dir, { recursive: true });
  return dir;
}

const ID = "journey-deck";
let ownerDir;

test("publish puts the deck in the app, writes hosted into deck.json, and the app holds the newest version", async () => {
  ownerDir = freshDeck("owner-deck");
  assert.equal((await cli(OWNER, ["deck", "theme", ownerDir])).status, 0);
  const adopt = await cli(OWNER, [
    "deck",
    "hosted",
    "publish",
    ownerDir,
    "--id",
    ID,
    "--grant",
    `${ANNA}=edit,${BEN}=edit,${VIEWER}=view`,
    "--note",
    "First version",
  ]);
  assert.equal(adopt.status, 0, adopt.stderr + adopt.stdout);
  assert.equal(adopt.value.published.source, "hosted");
  assert.deepEqual(JSON.parse(readFileSync(path.join(ownerDir, "deck.json"), "utf8")).hosted, { url, id: ID });
  const read = await tool(ANNA, "read_deck", { deck: ID });
  assert.equal(read.version, 1);
  assert.equal(read.slides.length, 17);
  assert.match(read.slides[0].hash, /^[0-9a-f]{8,}$/);
  // The app's copy is the deck the folder held, theme included.
  const manifest = await (
    await fetch(`${url}/api/decks/${ID}/manifest`, { headers: { authorization: `Bearer ${VIEWER}` } })
  ).json();
  assert.ok(manifest.files.some((file) => file.path === "theme/theme.css"));
  assert.equal(manifest.source, "hosted");
});

test("a second publish of a deck in the app is refused, and a viewer cannot read or change the source", async () => {
  const publish = await cli(OWNER, ["deck", "hosted", "publish", ownerDir]);
  assert.notEqual(publish.status, 0);
  assert.match(publish.stderr + publish.stdout, /source is the app/);
  const read = await tool(VIEWER, "read_deck", { deck: ID });
  assert.match(read.error, /CAN_EDIT/);
  const op = await tool(VIEWER, "apply_ops", { deck: ID, items: [], base: {} });
  assert.ok(op.error);
  const again = await cli(OWNER, ["deck", "hosted", "adopt", ownerDir]);
  assert.match(again.stderr + again.stdout, /already hosted/);
  for (const name of ["publish", "adopt"]) {
    const refused = await cli(OWNER, ["deck", "hosted", name, ownerDir]);
    assert.notEqual(refused.status, 0, name);
  }
});

test("two agents edit different slides and both land; a stale edit is refused naming the slide", async () => {
  const { slides } = await tool(ANNA, "read_deck", { deck: ID, include_html: false });
  const [a, b] = slides;
  const skipA = { type: "slide-op", op: "skip", slide_id: a.slide_id, skip: true };
  const skipB = { type: "slide-op", op: "skip", slide_id: b.slide_id, skip: true };
  const [first, second] = [
    await tool(ANNA, "apply_ops", { deck: ID, items: [skipA], base: { [a.slide_id]: a.hash }, note: "Skip the cover" }),
    await tool(BEN, "apply_ops", { deck: ID, items: [skipB], base: { [b.slide_id]: b.hash }, note: "Skip slide two" }),
  ];
  assert.deepEqual([first.version, second.version], [2, 3]);
  const stale = await tool(BEN, "apply_ops", {
    deck: ID,
    items: [{ type: "slide-op", op: "skip", slide_id: a.slide_id, skip: false }],
    base: { [a.slide_id]: a.hash },
  });
  assert.match(stale.error, new RegExp(`slide ${a.slide_id} changed \\(now ${second.slides[0].hash}\\)`));
  // Reading the hash again from the answer and repeating works.
  const repeated = await tool(BEN, "apply_ops", {
    deck: ID,
    items: [{ type: "slide-op", op: "skip", slide_id: a.slide_id, skip: false }],
    base: { [a.slide_id]: second.slides[0].hash },
    note: "Show the cover again",
  });
  assert.equal(repeated.version, 4);
  const versions = await tool(OWNER, "list_versions", { deck: ID });
  assert.deepEqual(
    versions.versions.map((v) => [v.version, v.author, v.note]),
    [
      [4, BEN, "Show the cover again"],
      [3, BEN, "Skip slide two"],
      [2, ANNA, "Skip the cover"],
      [1, OWNER, "First version"],
    ],
  );
});

test("write_slide, check_deck and restore_version work through the app", async () => {
  const { slides } = await tool(ANNA, "read_deck", { deck: ID });
  const c = slides[2];
  const rewritten = c.html.replace(/>([^<>]*[A-Za-z][^<>]*)</, ">Edited through the app<");
  const written = await tool(ANNA, "write_slide", {
    deck: ID,
    slide: c.slide_id,
    base: c.hash,
    html: rewritten,
    note: "Reword",
  });
  assert.equal(written.version, 5);
  assert.deepEqual(written.slides_touched, [c.slide_id]);
  const checked = await tool(ANNA, "check_deck", { deck: ID });
  assert.ok(checked && !checked.error, JSON.stringify(checked));
  const restored = await tool(ANNA, "restore_version", {
    deck: ID,
    version: 4,
    base_version: 5,
    note: "Undo the reword",
  });
  assert.equal(restored.version, 6);
  const now = await tool(ANNA, "read_deck", { deck: ID });
  assert.equal(now.slides[2].hash, c.hash);
  assert.equal((await tool(ANNA, "list_versions", { deck: ID, limit: 2 })).versions.length, 2);
});

test("pull brings the owner's folder to the newest version, snapshots first, and refuses to lose local work", async () => {
  const before = readFileSync(path.join(ownerDir, "deck.html"), "utf8");
  const pulled = await cli(OWNER, ["deck", "hosted", "pull", ownerDir]);
  assert.equal(pulled.status, 0, pulled.stderr + pulled.stdout);
  assert.equal(pulled.value.status, "pulled");
  assert.equal(pulled.value.version, 6);
  const after = readFileSync(path.join(ownerDir, "deck.html"), "utf8");
  assert.notEqual(after, before);
  assert.ok(readdirSync(path.join(ownerDir, "snapshots")).length > 0, "the old deck was snapshotted");
  assert.equal((await cli(OWNER, ["deck", "hosted", "pull", ownerDir])).value.status, "up to date");

  writeFileSync(path.join(ownerDir, "deck.html"), `${after}\n<!-- local work -->\n`);
  const refused = await cli(OWNER, ["deck", "hosted", "pull", ownerDir]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /changes the app does not have/);
  assert.match(refused.stderr + refused.stdout, /apply_ops or write_slide/, "a slide change can go to the app");
  assert.match(readFileSync(path.join(ownerDir, "deck.html"), "utf8"), /local work/);

  await tool(ANNA, "apply_ops", {
    deck: ID,
    items: [{ type: "deck-op", op: "motion", enabled: false }],
    base: {},
    note: "Motion off",
  });
  const forced = await cli(OWNER, ["deck", "hosted", "pull", ownerDir, "--force"]);
  assert.equal(forced.value.version, 7);
  assert.doesNotMatch(readFileSync(path.join(ownerDir, "deck.html"), "utf8"), /local work/);
  assert.equal(JSON.parse(readFileSync(path.join(ownerDir, "deck.json"), "utf8")).motion.enabled, false);
});

test("pull fills an empty folder for another person from the app alone", async () => {
  const fresh = path.join(work, "annas-copy");
  const pulled = await cli(ANNA, ["deck", "hosted", "pull", fresh, "--id", ID]);
  assert.equal(pulled.status, 0, pulled.stderr + pulled.stdout);
  assert.deepEqual(readFileSync(path.join(fresh, "deck.html")), readFileSync(path.join(ownerDir, "deck.html")));
  assert.deepEqual(JSON.parse(readFileSync(path.join(fresh, "deck.json"), "utf8")).hosted, { url, id: ID });
});

test("deck poll on a hosted deck wakes on a new comment, and not on a claimed one", async () => {
  const { slides } = await tool(ANNA, "read_deck", { deck: ID, include_html: false });
  const target = slides[3];
  const quiet = await cli(OWNER, ["deck", "poll", ownerDir, "--timeout-ms", "1200"]);
  assert.equal(quiet.value.status, "timeout");

  const polling = cli(OWNER, ["deck", "poll", ownerDir, "--timeout-ms", "20000"]);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const comment = await tool(VIEWER, "add_comment", { deck: ID, slide: target.slide_id, text: "Make this clearer" });
  const woken = await polling;
  assert.equal(woken.status, 0, woken.stderr);
  assert.equal(woken.value.status, "comments");
  assert.equal(woken.value.comments[0].comment_id, comment.comment_id);
  assert.equal(woken.value.comments[0].slide_id, target.slide_id);

  // The comment names no one, so it is for the owner's agent (the viewer cannot edit): only that agent takes it.
  assert.equal(comment.to.person, OWNER);
  const notHers = await tool(ANNA, "claim_comment", { deck: ID, comment_id: comment.comment_id });
  assert.match(notHers.error, new RegExp(`for ${OWNER}'s agent`));
  const claimed = await tool(OWNER, "claim_comment", {
    deck: ID,
    comment_id: comment.comment_id,
    agent: "Claude Code",
  });
  assert.equal(claimed.claim.signed, `${OWNER}'s agent (Claude Code)`);
  assert.equal((await cli(OWNER, ["deck", "poll", ownerDir, "--timeout-ms", "1200"])).value.status, "timeout");
  const refused = await tool(BEN, "claim_comment", { deck: ID, comment_id: comment.comment_id });
  assert.match(refused.error, new RegExp(OWNER));

  assert.ok(
    !(await tool(OWNER, "resolve_comment", { deck: ID, comment_id: comment.comment_id, note: "Reworded" })).error,
  );
  const resolved = await tool(OWNER, "list_comments", { deck: ID, status: "resolved", all: true });
  assert.equal(resolved.comments[0].status, "resolved");

  // A comment for a colleague's agent does not wake the owner's poll unless --all asks for it.
  const forAnna = await tool(OWNER, "add_comment", {
    deck: ID,
    slide: target.slide_id,
    text: "Anna, check the chart",
    to: `@${ANNA.split("@")[0]}`,
  });
  assert.equal(forAnna.to.person, ANNA);
  assert.equal((await cli(OWNER, ["deck", "poll", ownerDir, "--timeout-ms", "1200"])).value.status, "timeout");
  const everyone = await cli(OWNER, ["deck", "poll", ownerDir, "--all", "--timeout-ms", "5000"]);
  assert.equal(everyone.value.status, "comments");
  assert.equal(everyone.value.comments[0].comment_id, forAnna.comment_id);
  assert.equal(everyone.value.comments[0].to, `${ANNA}'s agent`);
});

test("a review copy from an earlier version stays viewable, then its owner's publish makes the app hold it", async () => {
  const local = freshDeck("local-deck");
  assert.equal((await cli(OWNER, ["deck", "theme", local])).status, 0);
  // The app as an earlier version left it: the copy is there, with no source of its own.
  const files = memoryFiles();
  await createDeckStore(files).publish({
    caller: { principal: OWNER },
    id: "local-copy",
    files: [{ path: "deck.html", bytes: readFileSync(path.join(local, "deck.html")) }],
    grants: [{ principal: VIEWER, level: "CAN_VIEW" }],
  });
  const old = await serve(await loadAsReviewCopy(files, "local-copy"));
  try {
    const listed = await tool(VIEWER, "list_decks", {}, old.url);
    assert.equal(listed.decks[0].source, "review-copy");
    assert.match(listed.decks[0].notice, /review copy/);
    assert.match((await tool(OWNER, "read_deck", { deck: "local-copy" }, old.url)).error, /review copy/);
    const pull = await cli(OWNER, ["deck", "hosted", "pull", local, "--id", "local-copy"], { app: old.url });
    assert.notEqual(pull.status, 0);
    assert.match(pull.stderr + pull.stdout, /review copy/);
    assert.equal(JSON.parse(readFileSync(path.join(local, "deck.json"), "utf8")).hosted, undefined);

    const published = await cli(OWNER, ["deck", "hosted", "publish", local, "--id", "local-copy"], { app: old.url });
    assert.equal(published.status, 0, published.stderr + published.stdout);
    assert.deepEqual(JSON.parse(readFileSync(path.join(local, "deck.json"), "utf8")).hosted, {
      id: "local-copy",
      url: old.url,
    });
    const read = await tool(OWNER, "read_deck", { deck: "local-copy" }, old.url);
    assert.equal(read.version, 2);
    assert.equal((await tool(VIEWER, "list_decks", {}, old.url)).decks[0].notice, undefined);
  } finally {
    old.server.close();
  }
});

test("a split working copy stays split after a pull, and its slide files hold the app's newest slides", async () => {
  const split = freshDeck("split-deck");
  assert.equal((await cli(OWNER, ["deck", "theme", split])).status, 0);
  assert.equal((await cli(OWNER, ["deck", "split", split])).status, 0);
  assert.ok(existsSync(path.join(split, "slides")));
  const adopt = await cli(OWNER, ["deck", "hosted", "publish", split, "--id", "split-journey"]);
  assert.equal(adopt.status, 0, adopt.stderr + adopt.stdout);
  const { slides } = await tool(OWNER, "read_deck", { deck: "split-journey", include_html: false });
  assert.equal(slides.length, 17);
  await tool(OWNER, "apply_ops", {
    deck: "split-journey",
    items: [{ type: "slide-op", op: "skip", slide_id: slides[0].slide_id, skip: true }],
    base: { [slides[0].slide_id]: slides[0].hash },
  });
  const pulled = await cli(OWNER, ["deck", "hosted", "pull", split]);
  assert.equal(pulled.status, 0, pulled.stderr + pulled.stdout);
  assert.ok(pulled.value.slides_rebuilt);
  const config = JSON.parse(readFileSync(path.join(split, "deck.json"), "utf8"));
  assert.equal(config.slides.length, 17, "deck.json lists the slide files again");
  assert.deepEqual(config.hosted, { url, id: "split-journey" });
  const files = new Set(readdirSync(path.join(split, "slides")));
  assert.ok(
    slides.every((slide) => files.has(`${slide.slide_id}.html`)),
    "every slide has its file again",
  );
  const first = readFileSync(path.join(split, "slides", `${slides[0].slide_id}.html`), "utf8");
  const app = await tool(OWNER, "read_deck", { deck: "split-journey", slides: [slides[0].slide_id] });
  assert.equal(first.includes("data-skip"), app.slides[0].html.includes("data-skip"));
  assert.ok(app.slides[0].html.includes("data-skip"), "the app's slide is skipped");
  assert.ok(readdirSync(path.join(split, "snapshots")).length > 0, "the folder was snapshotted before it was replaced");
  assert.equal((await cli(OWNER, ["deck", "hosted", "pull", split])).value.status, "up to date");
});

test("a pull keeps files added here, and refuses to replace a changed deck.json or asset without --force", async () => {
  const dir = freshDeck("keeper-deck");
  assert.equal((await cli(OWNER, ["deck", "theme", dir])).status, 0);
  writeFileSync(path.join(dir, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  assert.equal((await cli(OWNER, ["deck", "hosted", "publish", dir, "--id", "keeper"])).status, 0);
  const { slides } = await tool(OWNER, "read_deck", { deck: "keeper", include_html: false });
  const first = await tool(OWNER, "apply_ops", {
    deck: "keeper",
    items: [{ type: "slide-op", op: "skip", slide_id: slides[1].slide_id, skip: true }],
    base: { [slides[1].slide_id]: slides[1].hash },
  });
  assert.ok(!first.error);

  // A file added here after publishing is the author's own and is still there after a pull.
  writeFileSync(path.join(dir, "notes-to-self.md"), "remember the demo");
  const pulled = await cli(OWNER, ["deck", "hosted", "pull", dir]);
  assert.equal(pulled.status, 0, pulled.stderr + pulled.stdout);
  assert.equal(readFileSync(path.join(dir, "notes-to-self.md"), "utf8"), "remember the demo");
  assert.ok(existsSync(path.join(dir, "logo.svg")), "a file the app still holds is kept");

  // A change to an asset alone, with the deck untouched, is refused and kept.
  const next = await tool(OWNER, "apply_ops", {
    deck: "keeper",
    items: [{ type: "slide-op", op: "skip", slide_id: slides[2].slide_id, skip: true }],
    base: { [slides[2].slide_id]: slides[2].hash },
  });
  assert.ok(!next.error);
  writeFileSync(path.join(dir, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg' id='mine'/>");
  const refusedAsset = await cli(OWNER, ["deck", "hosted", "pull", dir]);
  assert.notEqual(refusedAsset.status, 0);
  assert.match(refusedAsset.stderr + refusedAsset.stdout, /logo\.svg/);
  assert.doesNotMatch(refusedAsset.stderr + refusedAsset.stdout, /apply_ops/);
  assert.match(refusedAsset.stderr + refusedAsset.stdout, /cannot take deck\.json, theme or asset changes/);
  assert.match(readFileSync(path.join(dir, "logo.svg"), "utf8"), /mine/);

  // So is a change to deck.json alone.
  assert.equal((await cli(OWNER, ["deck", "hosted", "pull", dir, "--force"])).status, 0);
  const config = JSON.parse(readFileSync(path.join(dir, "deck.json"), "utf8"));
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify({ ...config, title: "Renamed here" }, null, 2));
  await tool(OWNER, "apply_ops", {
    deck: "keeper",
    items: [{ type: "slide-op", op: "skip", slide_id: slides[3].slide_id, skip: true }],
    base: { [slides[3].slide_id]: slides[3].hash },
  });
  const refusedConfig = await cli(OWNER, ["deck", "hosted", "pull", dir]);
  assert.notEqual(refusedConfig.status, 0);
  assert.match(refusedConfig.stderr + refusedConfig.stdout, /deck\.json/);
  assert.match(refusedConfig.stderr + refusedConfig.stdout, /--force/);
  assert.doesNotMatch(refusedConfig.stderr + refusedConfig.stdout, /apply_ops/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "deck.json"), "utf8")).title, "Renamed here");

  // --force replaces them, and still leaves the author's own file.
  assert.equal((await cli(OWNER, ["deck", "hosted", "pull", dir, "--force"])).status, 0);
  assert.ok(existsSync(path.join(dir, "notes-to-self.md")));
});

test("a pull that changes only deck.json leaves a split working copy split", async () => {
  const split = freshDeck("split-motion");
  assert.equal((await cli(OWNER, ["deck", "theme", split])).status, 0);
  assert.equal((await cli(OWNER, ["deck", "split", split])).status, 0);
  assert.equal((await cli(OWNER, ["deck", "hosted", "publish", split, "--id", "split-motion"])).status, 0);
  const before = JSON.parse(readFileSync(path.join(split, "deck.json"), "utf8")).slides;
  const done = await tool(OWNER, "apply_ops", {
    deck: "split-motion",
    items: [{ type: "deck-op", op: "motion", enabled: false }],
    base: {},
    note: "Motion off",
  });
  assert.equal(done.version, 2);
  const pulled = await cli(OWNER, ["deck", "hosted", "pull", split]);
  assert.equal(pulled.status, 0, pulled.stderr + pulled.stdout);
  assert.equal(pulled.value.slides_rebuilt, undefined, "deck.html did not change, so the slide files are untouched");
  const config = JSON.parse(readFileSync(path.join(split, "deck.json"), "utf8"));
  assert.equal(config.motion.enabled, false);
  assert.deepEqual(config.slides, before, "the folder's own slide order is kept");
  assert.ok(existsSync(path.join(split, "slides")));
  assert.equal((await cli(OWNER, ["deck", "hosted", "pull", split])).value.status, "up to date");
});
