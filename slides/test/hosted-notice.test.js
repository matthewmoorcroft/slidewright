// The local Edit page of a deck folder whose source is the app (deck.json `hosted`): it links to
// the app's Edit page, and a note typed there stays with the person's own agent. Intent: SLID-47's
// approved piece 2D, "hosted-decks-in-app".
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { decode } from "@toon-format/toon";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { HOSTED_TOKEN_COMMAND_ENV, HOSTED_URL_ENV, PORT_ENV } from "../src/identity.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";

/** A stand-in hosting app that records every request it is sent. */
async function startApp(t) {
  const requests = [];
  const app = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => app.close());
  return { requests, url: `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (app.address()).port}` };
}

async function startLocal(t, app) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "hosted-notice-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const saved = { ...process.env };
  process.env.SLIDEWRIGHT_STATE_DIR = stateDir;
  // The local server is configured for the app, so a note it sent there would be recorded.
  process.env[HOSTED_URL_ENV] = app.url;
  process.env[HOSTED_TOKEN_COMMAND_ENV] = "echo token";
  t.after(() => {
    for (const key of [HOSTED_URL_ENV, HOSTED_TOKEN_COMMAND_ENV, PORT_ENV, "SLIDEWRIGHT_STATE_DIR"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
    env: { ...process.env, SLIDEWRIGHT_DECKS_DIR: path.join(dir, "decks") },
    detectTailscale: null,
  });
  t.after(() => server.close());
  process.env[PORT_ENV] = String(server.port);
  const base = `http://127.0.0.1:${server.port}`;

  async function deck(name, hosted) {
    const deckDir = path.join(dir, name);
    runNew([deckDir, "--title", name]);
    if (hosted) {
      const file = path.join(deckDir, "deck.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), hosted }, null, 2));
    }
    await runReview([deckDir]);
    const reviewFile = path.join(deckDir, "deck.review.html");
    const { key } = await (
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: reviewFile }),
      })
    ).json();
    return { deckDir, reviewFile, key, page: await (await fetch(`${base}/session/${key}`)).text() };
  }
  return { base, deck };
}

test("the Edit page of a deck the app holds links to the app's Edit page", async (t) => {
  const app = await startApp(t);
  const { deck } = await startLocal(t, app);
  const { page } = await deck("in-app", { url: "https://slides.example.com", id: "in-app" });
  assert.match(page, /id="hostedNotice"/);
  assert.match(page, /href="https:\/\/slides\.example\.com\/deck\/in-app\/edit"/);
  assert.match(page, /go only to your own agent/);
});

test("the Edit page of a deck whose source is the folder shows no notice", async (t) => {
  const app = await startApp(t);
  const { deck } = await startLocal(t, app);
  const { page } = await deck("local-only");
  assert.doesNotMatch(page, /hostedNotice/);
});

/** `slidewright deck poll` as an agent runs it, against the test server on its port. */
function deckPoll(deckDir, ...flags) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.resolve("bin/slidewright.js"), "deck", "poll", deckDir, "--timeout-ms", "4000", ...flags],
      { env: process.env, cwd: path.resolve(".") },
      (error, stdout) => (stdout ? resolve(decode(stdout)) : reject(error)),
    );
  });
}

async function queueNote(base, key, text) {
  const queued = await fetch(`${base}/api/${key}/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ prompts: [{ prompt: text, tag: "message" }] }),
  });
  assert.equal(queued.status, 200);
}

test("`deck poll` on a deck the app holds returns a note typed on its Edit page and never sends it to the app", async (t) => {
  const app = await startApp(t);
  const { base, deck } = await startLocal(t, app);
  const { key, deckDir } = await deck("private-notes", { url: app.url, id: "private-notes" });
  const typed = "Make the title shorter";
  await queueNote(base, key, typed);

  const polled = await deckPoll(deckDir);
  assert.deepEqual(
    polled.local_notes.prompts.map((prompt) => prompt.prompt),
    [typed],
  );
  assert.ok(
    app.requests.every((request) => request.startsWith("GET /api/decks/private-notes/comments")),
    `the app was only asked for comments, got ${app.requests.join(", ")}`,
  );
  // The agent's one instruction is the outer one: the local round's own steps point at the local
  // folder and at a reply the hosted poll refuses.
  assert.equal(polled.local_notes.next_step, undefined);
  assert.doesNotMatch(polled.next_step, /agent-reply|deck review/);
  assert.match(polled.next_step, /--ack/);
});

test("`deck poll --ack` on a deck the app holds returns a note that arrived meanwhile instead of dropping it", async (t) => {
  const app = await startApp(t);
  const { base, deck } = await startLocal(t, app);
  const { key, deckDir } = await deck("ack-notes", { url: app.url, id: "ack-notes" });
  await queueNote(base, key, "First note");
  const first = await deckPoll(deckDir);
  assert.equal(first.local_notes.prompts[0].prompt, "First note");

  await queueNote(base, key, "Second note");
  const acknowledged = await deckPoll(deckDir, "--ack");
  assert.deepEqual(
    acknowledged.local_notes.prompts.map((prompt) => prompt.prompt),
    ["Second note"],
  );
  assert.equal(acknowledged.local_notes.redelivered, false);
});

test("`deck poll` on a deck the app holds starts no local server when none is running", async (t) => {
  const app = await startApp(t);
  const { deck } = await startLocal(t, app);
  const { deckDir } = await deck("no-server", { url: app.url, id: "no-server" });
  // A port nothing listens on: the poll must still return, and must not leave a server there.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(undefined)));
  const idle = /** @type {import("node:net").AddressInfo} */ (probe.address()).port;
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  process.env[PORT_ENV] = String(idle);

  const polled = await deckPoll(deckDir);
  assert.equal(polled.status, "timeout");
  await assert.rejects(fetch(`http://127.0.0.1:${idle}/health`), "no server was started on the idle port");
});

test("the local Edit page of a deck the app holds has no slide editing, and a slide edit sent to it is refused", async (t) => {
  const app = await startApp(t);
  const { base, deck } = await startLocal(t, app);
  const local = await deck("local-copy");
  const held = await deck("held-copy", { url: app.url, id: "held-copy" });

  const editable = readFileSync(local.reviewFile, "utf8");
  assert.match(editable, /class="ls-add-slide"/);
  assert.match(editable, /class="ls-slide-tools"/);
  const view = readFileSync(held.reviewFile, "utf8");
  assert.doesNotMatch(view, /class="ls-add-slide"/);
  assert.doesNotMatch(view, /ls-slide-tools"/);

  const deckFile = path.join(held.deckDir, "deck.html");
  const before = readFileSync(deckFile, "utf8");
  const slideId = /data-slide-id="([^"]+)"/.exec(before)?.[1];
  assert.ok(slideId, "the scaffold stamps slide ids");
  const refused = await fetch(`${base}/api/deck-edit/${held.key}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ items: [{ type: "slide-op", op: "delete", slide_id: slideId }] }),
  });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /held by the app/);
  assert.equal(readFileSync(deckFile, "utf8"), before, "the folder was not written");
  // The same edit on a deck whose source is the folder still applies.
  const applied = await fetch(`${base}/api/deck-edit/${local.key}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      items: [
        {
          type: "slide-op",
          op: "delete",
          slide_id: /data-slide-id="([^"]+)"/.exec(readFileSync(path.join(local.deckDir, "deck.html"), "utf8"))?.[1],
        },
      ],
    }),
  });
  assert.equal(applied.status, 200);
});
