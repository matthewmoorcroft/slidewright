// The History page and its routes against a real server: the page behind the shared bar, the
// listing, compare, same-origin restore and snapshot, and confined, sandboxed read-only views.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { appBarStartHtml } from "../src/app-nav.js";
import { singleSlideHtml } from "../src/history-routes.js";
import { addDeck, deckId } from "../src/library.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import { listSnapshots, takeSnapshot } from "../src/snapshots.js";

async function startServer(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-history-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const env = { ...process.env, SLIDEWRIGHT_DECKS_DIR: path.join(dir, "decks") };
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
    env,
    detectTailscale: null,
  });
  t.after(() => server.close());
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "History deck"]);
  await runReview([deckDir]);
  addDeck(deckDir, stateDir);
  return { dir, deckDir, base: `http://127.0.0.1:${server.port}`, id: deckId(deckDir) };
}

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("the History page sits behind the shared bar with History current", async (t) => {
  const { base, id } = await startServer(t);
  const response = await fetch(`${base}/deck/${id}/history`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const html = await response.text();
  assert.match(html, new RegExp(`data-app-nav="history" href="/deck/${id}/history" aria-current="page"`));
  assert.match(html, new RegExp(`data-app-nav="edit" href="/deck/${id}/edit"`));
  assert.match(html, /class="app-deck-title"[^>]*>History deck</);
  assert.match(html, /src="\/deck-history\.js"/);
  assert.doesNotMatch(html, /Lavish/);
  const script = await fetch(`${base}/deck-history.js`).then((r) => r.text());
  assert.match(script, /deckHistoryPage/);
  assert.doesNotMatch(script, /Lavish/);
  // Every other deck page links to History now that it has a route.
  assert.match(appBarStartHtml({ active: "edit", deck: { id, title: "x" } }), new RegExp(`href="/deck/${id}/history"`));
  // A deck not in the library goes back home.
  const missing = await fetch(`${base}/deck/0123456789abcdef/history`, { redirect: "manual" });
  assert.equal(missing.status, 303);
  assert.equal(missing.headers.get("location"), "/");
});

test("the listing, compare, restore and snapshot routes; writes need a same-origin request", async (t) => {
  const { base, deckDir, id } = await startServer(t);
  const original = readFileSync(path.join(deckDir, "deck.html"), "utf8");
  const first = takeSnapshot(deckDir, { trigger: "manual", summary: "First cut" });
  writeFileSync(path.join(deckDir, "deck.html"), original.replace("</h1>", " (edited)</h1>"));

  const listed = await fetch(`${base}/api/deck-history/${id}`).then((r) => r.json());
  assert.equal(listed.title, "History deck");
  assert.deepEqual(
    listed.snapshots.map((entry) => [entry.id, entry.summary, entry.since_previous]),
    [[first.id, "First cut", "First snapshot"]],
  );
  assert.equal(listed.snapshots[0].files, undefined, "the listing stays small");

  const diff = await fetch(`${base}/api/deck-history/${id}/compare?a=${first.id}&b=current`).then((r) => r.json());
  assert.equal(diff.summary, "1 slide changed");
  assert.equal(diff.changed[0].a, 1);
  assert.equal((await fetch(`${base}/api/deck-history/${id}/compare?a=nope`)).status, 404);

  // No Origin at all (a script elsewhere on the machine) and a foreign Origin are both refused.
  assert.equal((await post(`${base}/api/deck-history/${id}/restore`, { id: first.id })).status, 403);
  assert.equal(
    (await post(`${base}/api/deck-history/${id}/restore`, { id: first.id }, { origin: "https://evil.example" })).status,
    403,
  );
  assert.equal((await post(`${base}/api/deck-history/${id}/snapshot`, {})).status, 403);
  assert.equal(listSnapshots(deckDir).snapshots.length, 1);

  const prefix = await post(`${base}/api/deck-history/${id}/restore`, { id: first.id.slice(0, 10) }, { origin: base });
  assert.equal(prefix.status, 400, "the page restores only a full id");

  const restored = await post(`${base}/api/deck-history/${id}/restore`, { id: first.id }, { origin: base }).then((r) =>
    r.json(),
  );
  assert.equal(restored.status, "restored");
  assert.equal(restored.restored, first.id);
  assert.match(restored.before_restore, /-before-restore$/);
  assert.equal(restored.review_rebuilt, true);
  assert.equal(readFileSync(path.join(deckDir, "deck.html"), "utf8"), original);
  assert.equal(restored.snapshots[0].id, restored.before_restore);

  const saved = await post(
    `${base}/api/deck-history/${id}/snapshot`,
    { label: "  Sent  to the customer " },
    { origin: base },
  ).then((r) => r.json());
  assert.equal(saved.status, "taken");
  assert.equal(saved.snapshots[0].summary, "Sent to the customer");
  assert.equal(listSnapshots(deckDir).snapshots.length, 3);
  assert.equal((await fetch(`${base}/api/deck-history/0123456789abcdef`)).status, 404);
});

test("snapshot views are sandboxed, confined to the snapshot, and render one slide on request", async (t) => {
  const { base, deckDir, id, dir } = await startServer(t);
  const snap = takeSnapshot(deckDir, { trigger: "manual", summary: "a" });
  const view = `${base}/deck-history/${id}/view`;

  const whole = await fetch(`${view}/${snap.id}/deck.html`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("content-security-policy"), "sandbox allow-scripts");
  assert.equal(await whole.text(), readFileSync(path.join(deckDir, "snapshots", snap.id, "deck.html"), "utf8"));
  assert.equal((await fetch(`${view}/${snap.id}/theme/theme.css`)).status, 200);

  const one = await fetch(`${view}/current/deck.html?slide=1`).then((r) => r.text());
  assert.equal((one.match(/class="slide[\s"]/g) || []).length, 1);
  assert.match(one, /width:1280px!important/);
  assert.equal((await fetch(`${view}/current/deck.html?slide=99`)).status, 404);

  writeFileSync(path.join(dir, "secret.txt"), "outside");
  symlinkSync(path.join(dir, "secret.txt"), path.join(deckDir, "link.txt"));
  assert.equal((await fetch(`${view}/current/link.txt`)).status, 404, "a symlink out of the deck is not served");
  assert.equal((await fetch(`${view}/current/..%2Fsecret.txt`)).status, 404);
  assert.equal((await fetch(`${view}/${snap.id.slice(0, 8)}/deck.html`)).status, 404, "a view names a full id");
  assert.equal((await fetch(`${view}/nope/deck.html`)).status, 404);
});

test("singleSlideHtml keeps the chosen slide and its styles and drops the rest", () => {
  const html = `<html><head><style>.a{}</style></head><body><div class="slide" id="slide-1">One</div><div class="ls-add-slide"></div><div class="slide" id="slide-2">Two<div class="slide">nested</div></div></body></html>`;
  const two = String(singleSlideHtml(html, 2));
  assert.match(two, /Two/);
  assert.match(two, /nested/);
  assert.doesNotMatch(two, /One|ls-add-slide/);
  assert.match(two, /\.a\{\}/);
  assert.equal(singleSlideHtml(html, 3), null);
});
