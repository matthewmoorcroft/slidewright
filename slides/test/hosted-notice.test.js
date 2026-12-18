// The local Edit page of a deck folder whose source is the app (deck.json `hosted`): it links to
// the app's Edit page, and a note typed there stays with the person's own agent. Intent: SLID-47's
// approved piece 2D, "hosted-decks-in-app".
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { HOSTED_TOKEN_COMMAND_ENV, HOSTED_URL_ENV } from "../src/identity.js";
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
    for (const key of [HOSTED_URL_ENV, HOSTED_TOKEN_COMMAND_ENV, "SLIDEWRIGHT_STATE_DIR"]) {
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
    return { reviewFile, key, page: await (await fetch(`${base}/session/${key}`)).text() };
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

test("a note typed on the Edit page of a deck the app holds reaches the person's agent and never the app", async (t) => {
  const app = await startApp(t);
  const { base, deck } = await startLocal(t, app);
  const { key, reviewFile } = await deck("private-notes", { url: app.url, id: "private-notes" });
  const typed = "Make the title shorter";

  const queued = await fetch(`${base}/api/${key}/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ prompts: [{ prompt: typed, tag: "message" }] }),
  });
  assert.equal(queued.status, 200);
  const polled = await (await fetch(`${base}/api/poll?file=${encodeURIComponent(reviewFile)}&timeoutMs=0`)).json();
  assert.equal(polled.status, "feedback");
  assert.deepEqual(
    polled.prompts.map((prompt) => prompt.prompt),
    [typed],
  );
  assert.deepEqual(app.requests, [], "nothing the person typed locally was sent to the app");
});
