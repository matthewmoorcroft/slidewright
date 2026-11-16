// Presenting inside the app: the review's Present button, the /present/<deck-id>/ route and its
// assets, against a real server.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { PRESENT_CONTENT_SECURITY_POLICY, decksFromSessions, deckIdFor, presentUrlFor } from "../src/present-app.js";
import { addDeck } from "../src/library.js";
import { runReview } from "../src/review.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const DECK = `<!DOCTYPE html><html><head><title>App deck</title><link rel="stylesheet" href="theme/theme.css"></head>
<body class="deck">
<div class="slide" id="slide-1" data-slide-index="1"><h1>One</h1><img src="assets/dot.png">
  <aside class="speaker-notes"><p>Say hello</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2" data-skip><h1>Two</h1></div>
<div class="slide" id="slide-3" data-slide-index="3"><h1>Three</h1></div>
</body></html>`;

async function withServer(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "present-app-"));
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
  });
  try {
    await run({ dir, stateDir, base: `http://127.0.0.1:${server.port}` });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function makeDeck(dir) {
  const deckDir = path.join(dir, "deck");
  mkdirSync(path.join(deckDir, "assets"), { recursive: true });
  mkdirSync(path.join(deckDir, "theme"));
  writeFileSync(path.join(deckDir, "deck.html"), DECK);
  writeFileSync(path.join(deckDir, "assets", "dot.png"), PNG);
  writeFileSync(path.join(deckDir, "theme", "theme.css"), ".slide { width: 1280px; height: 720px; }");
  return deckDir;
}

async function openSession(base, file) {
  const opened = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file, noGate: true }),
  }).then((response) => response.json());
  assert.ok(opened.key, JSON.stringify(opened));
  return opened.key;
}

test("presentUrlFor names a deck folder by its real path, however it is spelled", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "present-id-"));
  try {
    const deckDir = makeDeck(dir);
    symlinkSync(deckDir, path.join(dir, "alias"));
    assert.match(deckIdFor(deckDir), /^[0-9a-f]{16}$/);
    assert.equal(deckIdFor(path.join(dir, "alias")), deckIdFor(deckDir));
    assert.equal(presentUrlFor(deckDir), `/present/${deckIdFor(deckDir)}/`);
    assert.equal(presentUrlFor(deckDir, { slide: 4 }), `/present/${deckIdFor(deckDir)}/#4`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decksFromSessions keeps deck folders only, preferring the review build as the way back", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "present-decks-"));
  try {
    const deckDir = makeDeck(dir);
    writeFileSync(path.join(dir, "loose.html"), "<p>not a deck</p>");
    const decks = decksFromSessions(
      [
        { key: "a", file: path.join(deckDir, "deck.html") },
        { key: "b", file: path.join(deckDir, "deck.review.html") },
        { key: "c", file: path.join(dir, "loose.html") },
      ],
      (key) => `/session/${key}`,
    );
    assert.deepEqual(decks, [{ dir: deckDir, reviewUrl: "/session/b" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a deck's review lights up the shared nav's Present item, and a plain artifact has no deck nav", async () => {
  await withServer(async ({ dir, base }) => {
    const deckDir = makeDeck(dir);
    const { review } = await runReview([deckDir]);
    const key = await openSession(base, review);
    const chrome = cheerio.load(await fetch(`${base}/session/${key}`).then((r) => r.text()));
    const link = chrome('.bar a[data-app-nav="present"]');
    assert.equal(link.length, 1);
    assert.equal(link.attr("href"), `/deck/${deckIdFor(deckDir)}/present`);
    assert.equal(link.text().trim(), "Present");
    assert.equal(chrome('[data-app-nav="present"][aria-disabled]').length, 0);
    assert.equal(JSON.parse(chrome("#lavish-session").text()).presentUrl, `/deck/${deckIdFor(deckDir)}/present`);

    writeFileSync(path.join(dir, "plain.html"), "<!doctype html><title>Plain</title><p>hi</p>");
    const plainKey = await openSession(base, path.join(dir, "plain.html"));
    const plain = cheerio.load(await fetch(`${base}/session/${plainKey}`).then((r) => r.text()));
    assert.equal(plain('a[data-app-nav="present"]').length, 0);
    assert.equal(JSON.parse(plain("#lavish-session").text()).presentUrl, "");
  });
});

test("the nav's /deck/<id>/present redirects to the presentation, and a library deck goes back to Edit", async () => {
  await withServer(async ({ dir, stateDir, base }) => {
    const deckDir = makeDeck(dir);
    const id = deckIdFor(deckDir);
    const redirect = await fetch(`${base}/deck/${id}/present?x=1`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), `/present/${id}/?x=1`);

    // No session is open, but the deck is in the library, so it presents, and Close (or Esc) goes to Edit.
    addDeck(deckDir, stateDir);
    const response = await fetch(`${base}/present/${id}/`);
    assert.equal(response.status, 200);
    const runtime = cheerio
      .load(await response.text())("script[data-deck-present]")
      .text();
    assert.ok(runtime.includes(`"leave":{"url":"/deck/${id}/edit","label":"Close"}`), runtime.slice(-300));
  });
});

test("/present/<deck-id>/ serves deck.html through the presentation layer, sandboxed, with its assets", async () => {
  await withServer(async ({ dir, base }) => {
    const deckDir = makeDeck(dir);
    const { review } = await runReview([deckDir]);
    const key = await openSession(base, review);
    const url = `${base}${presentUrlFor(deckDir)}`;

    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-security-policy"), PRESENT_CONTENT_SECURITY_POLICY);
    assert.doesNotMatch(PRESENT_CONTENT_SECURITY_POLICY, /allow-same-origin/);
    const $ = cheerio.load(await response.text());
    assert.equal($(".slide").length, 3, "every slide, including the skipped one");
    assert.equal($("#slide-2").attr("data-skip"), "");
    assert.equal($(".ls-add-slide, .ls-notes").length, 0, "the source, not the review build");
    assert.equal($('script[src^="/sdk.js"]').length, 0);
    assert.equal($("script[data-deck-present]").length, 1);
    const runtime = $("script[data-deck-present]").text();
    assert.ok(runtime.includes(`"leave":{"url":"/session/${key}","label":"Close"}`), runtime.slice(-300));
    assert.equal($("img").attr("src"), "assets/dot.png", "local assets are served, not inlined");

    const image = await fetch(`${base}${presentUrlFor(deckDir)}assets/dot.png`);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
    assert.equal(image.headers.get("content-security-policy"), PRESENT_CONTENT_SECURITY_POLICY);
    const theme = await fetch(`${base}${presentUrlFor(deckDir)}theme/theme.css`);
    assert.equal(theme.status, 200);

    const escape = await fetch(`${base}${presentUrlFor(deckDir)}..%2F..%2Fstate%2Fstate.json`);
    assert.notEqual(escape.status, 200, "an asset path cannot leave the deck folder");

    const bare = await fetch(`${base}/present/${deckIdFor(deckDir)}?x=1`, { redirect: "manual" });
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.get("location"), `/present/${deckIdFor(deckDir)}/?x=1`);
  });
});

// The page's sandbox gives it `Origin: null`, and @font-face loads are CORS-mode, so without an
// allow header every deck and pack font falls back. Only font loads from an opaque origin get one.
test("/present/<deck-id>/ lets the sandboxed page load the deck's own fonts, and grants no other CORS", async () => {
  await withServer(async ({ dir, base }) => {
    const deckDir = makeDeck(dir);
    mkdirSync(path.join(deckDir, "fonts"));
    mkdirSync(path.join(deckDir, "theme", "fonts"));
    for (const font of ["fonts/pack-sans-bold.ttf", "fonts/pack-mono.woff2", "theme/fonts/pack.otf"]) {
      writeFileSync(path.join(deckDir, font), "not really a font");
    }
    const { review } = await runReview([deckDir]);
    await openSession(base, review);
    const at = (rel) => `${base}${presentUrlFor(deckDir)}${rel}`;
    const fontLoad = { origin: "null", "sec-fetch-dest": "font", "sec-fetch-mode": "cors" };

    for (const font of ["fonts/pack-sans-bold.ttf", "fonts/pack-mono.woff2", "theme/fonts/pack.otf"]) {
      const response = await fetch(at(font), { headers: fontLoad });
      assert.equal(response.status, 200, font);
      assert.equal(response.headers.get("access-control-allow-origin"), "null", font);
      assert.match(String(response.headers.get("vary")), /origin/i, font);
    }
    /** @type {Array<[string, Record<string, string>]>} */
    const cases = [
      ["fonts/pack-sans-bold.ttf", { ...fontLoad, origin: "https://evil.example" }],
      ["fonts/pack-sans-bold.ttf", { ...fontLoad, "sec-fetch-dest": "empty" }],
      ["fonts/pack-sans-bold.ttf", { origin: "null" }],
      ["theme/theme.css", fontLoad],
    ];
    for (const [rel, headers] of cases) {
      const response = await fetch(at(rel), { headers });
      assert.equal(response.headers.get("access-control-allow-origin"), null, `${rel} ${JSON.stringify(headers)}`);
    }
  });
});

test("/present/<deck-id>/ refuses a deck that is neither in the library nor open for review", async () => {
  await withServer(async ({ dir, base }) => {
    const deckDir = makeDeck(dir);
    const response = await fetch(`${base}${presentUrlFor(deckDir)}`, { headers: { accept: "text/html" } });
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.match(text, /Deck not found/);
    assert.doesNotMatch(text, /Lavish/);
    const asset = await fetch(`${base}${presentUrlFor(deckDir)}assets/dot.png`);
    assert.equal(asset.status, 404);
  });
});

test("/present/<deck-id>/ follows edits to deck.html without a rebuild", async () => {
  await withServer(async ({ dir, base }) => {
    const deckDir = makeDeck(dir);
    const { review } = await runReview([deckDir]);
    await openSession(base, review);
    writeFileSync(path.join(deckDir, "deck.html"), DECK.replace("<h1>Three</h1>", "<h1>Three, revised</h1>"));
    const html = await fetch(`${base}${presentUrlFor(deckDir)}`).then((r) => r.text());
    assert.match(html, /Three, revised/);
  });
});
