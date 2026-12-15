import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as cheerio from "cheerio";

import { buildPresentHtml, presentPathFor, runPresent } from "../src/present.js";
import { buildReviewHtml } from "../src/review.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const DECK_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Test deck</title>
<style>
@font-face { font-family: 'Brand'; src: url('fonts/brand.ttf') format('truetype'); }
body { display: flex; gap: 32px; }
.slide { width: 1280px; height: 720px; }
.speaker-notes { display: none; }
</style>
</head><body>
<style>#slide-1 h1 { color: red; }</style>
<div class="slide slide-cover" id="slide-1" data-slide-index="1"><h1>One</h1><img src="assets/logo.png">
  <aside class="speaker-notes"><p>Open with the <b>customer</b> story.</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2"><h2>Two</h2></div>
<div class="slide" id="slide-3" data-slide-index="3"><h2>Three</h2></div>
</body></html>`;

function makeDeck(html = DECK_HTML) {
  const dir = mkdtempSync(join(tmpdir(), "present-test-"));
  mkdirSync(join(dir, "assets"));
  mkdirSync(join(dir, "fonts"));
  writeFileSync(join(dir, "assets", "logo.png"), PNG_BYTES);
  writeFileSync(join(dir, "fonts", "brand.ttf"), Buffer.from("fake-font-bytes"));
  writeFileSync(join(dir, "deck.html"), html);
  return dir;
}

const noNetwork = async () => {
  throw new Error("network disabled in tests");
};

test("presentPathFor puts deck.present.html beside the deck", () => {
  assert.equal(presentPathFor(join("/decks", "talk", "deck.html")), join("/decks", "talk", "deck.present.html"));
});

test("buildPresentHtml keeps every slide and its speaker notes", async () => {
  const dir = makeDeck();
  const { html, slides, notes } = await buildPresentHtml(DECK_HTML, { baseDir: dir, fetch: noNetwork });
  const $ = cheerio.load(html);
  assert.equal($(".slide").length, 3);
  assert.equal(slides, 3);
  assert.equal(notes, 1);
  assert.match($("#slide-1 .speaker-notes").text(), /customer/);
  assert.equal($("style").filter((_, el) => $(el).text().includes("#slide-1 h1")).length, 1);
});

test("buildPresentHtml inlines the deck's local fonts and images so file:// needs nothing beside it", async () => {
  const dir = makeDeck();
  const { html } = await buildPresentHtml(DECK_HTML, { baseDir: dir, fetch: noNetwork });
  assert.doesNotMatch(html, /assets\/logo\.png/);
  assert.doesNotMatch(html, /fonts\/brand\.ttf/);
  assert.match(html, /<img src="data:image\/png;base64,/);
  assert.match(html, /url\(["']?data:font\/ttf;base64,/);
});

test("buildPresentHtml adds exactly one presenter runtime and one presenter stylesheet", async () => {
  const dir = makeDeck();
  const { html } = await buildPresentHtml(DECK_HTML, { baseDir: dir, fetch: noNetwork });
  const $ = cheerio.load(html);
  assert.equal($("script[data-deck-present]").length, 1);
  assert.equal($("style[data-deck-present]").length, 1);
  assert.equal($("html").attr("data-present-animations"), "on", "motion plays unless a deck or a run turns it off");
  assert.equal($('meta[name="viewport"]').length, 1, "a phone gets a device-width layout");
});

test("buildPresentHtml turns animations off when asked", async () => {
  const dir = makeDeck();
  const { html } = await buildPresentHtml(DECK_HTML, { baseDir: dir, fetch: noNetwork, animations: false });
  assert.equal(cheerio.load(html)("html").attr("data-present-animations"), "off");
});

test("buildPresentHtml strips review chrome and the Lavish SDK", async () => {
  const dir = makeDeck();
  const review = buildReviewHtml(DECK_HTML).replace("</body>", '<script src="/sdk.js?key=abc"></script></body>');
  const { html } = await buildPresentHtml(review, { baseDir: dir, fetch: noNetwork });
  const $ = cheerio.load(html);
  assert.equal($(".ls-add-slide").length, 0);
  assert.doesNotMatch(html, /ls-add-slide/);
  assert.equal($(".ls-notes").length, 0);
  assert.doesNotMatch(html, /ls-notes/);
  assert.equal($(".speaker-notes").length, 1, "the deck's own notes stay for the presenter view");
  assert.doesNotMatch(html, /sdk\.js/);
  assert.doesNotMatch(html, /ls-review-fit|--ls-fit/);
});

test("buildPresentHtml inlines a remote script fetched at build time", async () => {
  const dir = makeDeck();
  const withCdn = DECK_HTML.replace("</head>", '<script src="https://cdn.example.test/chart.js"></script></head>');
  const fetched = [];
  const fetch = async (url) => {
    fetched.push(url);
    return new Response("window.Chart = function(){}; // </script> inside", { status: 200 });
  };
  const { html, warnings } = await buildPresentHtml(withCdn, { baseDir: dir, fetch });
  assert.deepEqual(fetched, ["https://cdn.example.test/chart.js"]);
  assert.doesNotMatch(html, /cdn\.example\.test/);
  assert.match(html, /window\.Chart = function/);
  assert.match(html, /<\\\/script> inside/);
  assert.deepEqual(warnings, []);
});

test("buildPresentHtml drops a remote script it cannot fetch and says so, so the room never waits on it", async () => {
  const dir = makeDeck();
  const withCdn = DECK_HTML.replace("</head>", '<script src="https://cdn.example.test/chart.js"></script></head>');
  const { html, warnings } = await buildPresentHtml(withCdn, { baseDir: dir, fetch: noNetwork });
  assert.doesNotMatch(html, /cdn\.example\.test/);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, "remote-dropped");
  assert.equal(warnings[0].ref, "https://cdn.example.test/chart.js");
});

test("buildPresentHtml reports a remote image it leaves in place as an offline risk", async () => {
  const dir = makeDeck();
  const withRemoteImage = DECK_HTML.replace("<h2>Two</h2>", '<h2>Two</h2><img src="https://img.example.test/a.png">');
  const { warnings } = await buildPresentHtml(withRemoteImage, { baseDir: dir, fetch: noNetwork });
  assert.ok(warnings.some((w) => w.kind === "needs-network" && w.ref === "https://img.example.test/a.png"));
});

test("runPresent writes deck.present.html beside the deck and never touches deck.html", async () => {
  const dir = makeDeck();
  const deckPath = join(dir, "deck.html");
  const before = readFileSync(deckPath);
  const beforeMtime = statSync(deckPath).mtimeMs;

  const result = await runPresent([dir], { fetch: noNetwork });

  assert.equal(result.present, join(dir, "deck.present.html"));
  assert.equal(result.slides, 3);
  assert.ok(existsSync(result.present));
  assert.deepEqual(readFileSync(deckPath), before);
  assert.equal(statSync(deckPath).mtimeMs, beforeMtime);
  assert.equal(result.url, pathToFileURL(result.present).href);
  assert.ok(result.open.includes(result.present));
});

test("runPresent regenerates from the latest deck.html on every run", async () => {
  const dir = makeDeck();
  await runPresent([dir], { fetch: noNetwork });
  writeFileSync(join(dir, "deck.html"), DECK_HTML.replace("<h2>Three</h2>", "<h2>Three, revised tonight</h2>"));
  const result = await runPresent([join(dir, "deck.html")], { fetch: noNetwork });
  assert.match(readFileSync(result.present, "utf8"), /Three, revised tonight/);
});

test("runPresent refuses a deck with no slides", async () => {
  const dir = makeDeck("<html><body><p>nothing here</p></body></html>");
  await assert.rejects(runPresent([dir], { fetch: noNetwork }), /no slides/);
});

test("runPresent refuses to present a generated file", async () => {
  const dir = makeDeck();
  writeFileSync(join(dir, "deck.present.html"), DECK_HTML);
  await assert.rejects(runPresent([join(dir, "deck.present.html")], { fetch: noNetwork }), /deck\.html/);
});

test("runPresent counts slides marked data-skip, which the presentation steps over", async () => {
  const dir = makeDeck(
    DECK_HTML.replace('id="slide-2" data-slide-index="2"', 'id="slide-2" data-slide-index="2" data-skip'),
  );
  const result = await runPresent([dir], { fetch: noNetwork });
  assert.equal(result.slides, 3);
  assert.equal(result.skipped_slides, 1);
  const $ = cheerio.load(readFileSync(result.present, "utf8"));
  assert.equal($("#slide-2").attr("data-skip"), "", "the skipped slide stays in the file");
});

test("decoratePresent gives only the app's presentation a way back, and the offline file none", async () => {
  const { decoratePresent } = await import("../src/present.js");
  const offline = cheerio.load(DECK_HTML);
  decoratePresent(offline);
  assert.doesNotMatch(offline("script[data-deck-present]").text(), /"leave"/);
  const app = cheerio.load(DECK_HTML);
  decoratePresent(app, { leave: { url: "/session/abc</script>", label: "Back to review" } });
  const runtime = app("script[data-deck-present]").text();
  assert.match(runtime, /"leave":\{"url":"\/session\/abc\\u003c\/script>"/);
});
