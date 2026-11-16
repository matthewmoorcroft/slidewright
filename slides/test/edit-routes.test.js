// The Edit page's instant-edit routes against a real server: same-origin only, only for a deck's
// review build, applied as a version that Undo restores, and refused while the agent is
// applying a round.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";

async function startServer(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-edit-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  process.env.SLIDEWRIGHT_STATE_DIR = stateDir;
  mkdirSync(stateDir, { recursive: true });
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
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Edit deck"]);
  await runReview([deckDir]);
  const open = async (file) =>
    (
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file }),
      })
    ).json();
  const { key } = await open(path.join(deckDir, "deck.review.html"));
  return { dir, deckDir, base, key, open };
}

const ids = (deckDir) =>
  cheerio
    .load(readFileSync(path.join(deckDir, "deck.html"), "utf8"))(".slide")
    .toArray()
    .map((element) => String(element.attribs["data-slide-id"]));

function call(base, key, route, body, origin = base) {
  return fetch(`${base}/api/deck-edit/${key}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("an Edit-page change applies at once from the chrome, and Undo brings the deck back", async (t) => {
  const { base, key, deckDir } = await startServer(t);
  const before = ids(deckDir);
  const items = [{ type: "slide-op", op: "move", slide_id: before[1], direction: "up" }];

  const applied = await call(base, key, "", { items });
  assert.equal(applied.status, 200);
  const result = await applied.json();
  assert.equal(result.status, "applied");
  assert.deepEqual(ids(deckDir), [before[1], before[0], ...before.slice(2)]);

  const last = await (await call(base, key, "/last")).json();
  assert.equal(last.last.snapshot, result.snapshot);
  assert.equal(last.last.summary, "slide 2: move up");

  const undone = await call(base, key, "/undo", { snapshot: result.snapshot });
  assert.equal(undone.status, 200);
  assert.deepEqual(ids(deckDir), before);
  assert.equal((await (await call(base, key, "/last")).json()).last, null);
});

test("the routes refuse other origins, other files and a round in progress, and change nothing", async (t) => {
  const { base, key, deckDir, dir, open } = await startServer(t);
  const before = ids(deckDir);
  const items = [{ type: "slide-op", op: "delete", slide_id: before[0] }];

  assert.equal((await call(base, key, "", { items }, "http://evil.example")).status, 403);
  assert.equal((await call(base, key, "", { items }, "")).status, 403, "the key alone is no authority");
  assert.equal((await call(base, "0123456789abcdef", "", { items })).status, 404);
  const loose = path.join(dir, "page.html");
  writeFileSync(loose, "<html><body><p>Not a deck</p></body></html>");
  const other = await open(loose);
  assert.equal((await call(base, other.key, "", { items })).status, 404, "only a deck's review build");
  assert.equal((await call(base, key, "", { items: [{ type: "slide-op", op: "variant" }] })).status, 400);

  mkdirSync(path.join(deckDir, ".rounds"), { recursive: true });
  writeFileSync(path.join(deckDir, ".rounds", "0002.toon"), "session:\n  status: feedback\n");
  writeFileSync(path.join(deckDir, ".rounds", "0002.json"), JSON.stringify({ round: "0002", state: "delivered" }));
  const busy = await call(base, key, "", { items });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /Your agent is working on round 2/);
  assert.deepEqual(ids(deckDir), before);
});
