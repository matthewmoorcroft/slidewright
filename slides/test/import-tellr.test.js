// `deck import-tellr`: a tellr HTML export becomes a new split deck. The fixture in
// fixtures/tellr-export/ is built from tellr's documented export format (SlideDeck.to_html_document:
// the design CSS in <head>, stacked `<div class="slide">` frames, the aggregated chart script, and
// the `<script id="speaker-notes" type="application/json">` notes array), since the tests cannot
// rely on a real export being on disk.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { readDeckConfig } from "../src/deck-config.js";
import { defaultPackName, listAllPacks } from "../src/design-packs.js";
import { findTellrExport, importTellr, matchPack, readNotesArray } from "../src/import-tellr.js";
import { duplicatePack } from "../src/pack-store.js";
import { assembleSplitDeck, isSplitDeck, readSplitSource } from "../src/slide-files.js";

import { writeFixturePack } from "./fixtures/fixture-pack.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tellr-export");

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "import-tellr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function slidesOf(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((el) => $(el).parents(".slide").length === 0)
    .map((el) => $(el));
}

test("a tellr export folder becomes a split deck with its order, notes, data-src and pack", (t) => {
  const out = path.join(tempDir(t), "acme");
  const env = { ...process.env, SLIDEWRIGHT_DESIGNS_DIR: tempDir(t) };
  duplicatePack(writeFixturePack(tempDir(t)), { title: "Fixture Brand", env });
  const result = importTellr(FIXTURE, out, { env });

  assert.equal(result.slides, 4);
  assert.equal(result.title, "Streaming at Acme");
  assert.ok(isSplitDeck(out), "the new deck has one file per slide");
  const { config } = readDeckConfig(out);
  assert.equal(config.title, "Streaming at Acme");
  assert.equal(config.design.pack, "fixture-brand", "its font and brand colours pick an installed pack");
  assert.equal(config.imported_from.tool, "tellr");
  assert.equal(result.design.pack, "fixture-brand");
  assert.match(readFileSync(path.join(out, ".gitignore"), "utf8"), /^snapshots\/$/m, "history stays out of git");

  const html = readFileSync(path.join(out, "deck.html"), "utf8");
  const slides = slidesOf(html);
  assert.deepEqual(
    slides.map((slide) => slide.find("h1, h2").first().text()),
    ["Streaming at Acme", "Why now", "Throughput", "Next steps"],
  );
  // Every data-src survives byte for byte.
  const source = readFileSync(path.join(FIXTURE, "index.html"), "utf8");
  for (const value of ["genie:space-42", "images/dot.png", "sql:SELECT hour, events FROM stream_metrics"]) {
    assert.ok(source.includes(`data-src="${value}"`));
    assert.ok(html.includes(`data-src="${value}"`), value);
  }
  assert.equal(result.data_src_kept, 3);

  // Notes: slide 2 keeps its own .speaker-notes; the array fills slides 1, 3 and 4 (slide 2's
  // entry is empty) as .speaker-notes elements inside them, escaped, and the array itself is gone
  // so the notes live in one place.
  assert.equal(result.notes_from_tellr_array, 3);
  assert.equal(result.speaker_notes, 4);
  assert.doesNotMatch(html, /id="speaker-notes"/);
  assert.deepEqual(
    slides.map((slide) => slide.find(".speaker-notes").text()),
    [
      "Open with the Acme fraud story.",
      "Keep this one short.",
      "Point at the peak <at 9am> & pause.",
      "Ask for the pilot owner.",
    ],
  );
  assert.match(html, /Point at the peak &lt;at 9am&gt; &amp; pause\./, "notes text is escaped, never markup");
  // Nothing else in the slides changed: each slide file is the export's slide plus its notes.
  const split = readSplitSource(out);
  assert.equal(split.order.length, 4);
  assert.ok(
    readFileSync(path.join(out, "slides", `${split.order[3]}.html`), "utf8").includes(
      '<h2>Next steps</h2><ul><li>Pilot on <span class="accent">one</span> pipeline</li></ul><div class="speaker-notes">Ask for the pilot owner.</div></div>',
    ),
  );

  // The chart script stays in the shell, after the slides, so the chart still draws.
  assert.match(html, /getElementById\("chart-throughput"\)/);
  // The image the export references is copied beside the deck.
  assert.ok(existsSync(path.join(out, "images", "dot.png")));
  // A new deck needs no snapshot.
  assert.equal(existsSync(path.join(out, "snapshots")), false);
  // The built deck is the slide files assembled.
  assert.equal(assembleSplitDeck(readSplitSource(out)), html);
});

test("an export file imports on its own; an unmatched design falls back to the default pack", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "export.html");
  writeFileSync(
    file,
    `<!doctype html><html><head><title>Plain</title><style>.slide{width:1280px;height:720px;font-family:Georgia;color:#123456}</style></head><body>
<div class="slide"><h1>One</h1></div>
<div class="slide"><h1>Two</h1></div>
</body></html>`,
  );
  const out = path.join(dir, "plain");
  const result = importTellr(file, out);
  assert.equal(result.slides, 2);
  assert.equal(result.design.pack, defaultPackName());
  assert.match(result.design.matched_on, /no installed pack/);
  assert.equal(readDeckConfig(out).config.design.pack, defaultPackName());
  assert.equal(result.speaker_notes, 0);
});

test("import refuses an existing deck, a folder with no export, and HTML with no slides", (t) => {
  const dir = tempDir(t);
  const existing = path.join(dir, "existing");
  mkdirSync(existing);
  writeFileSync(path.join(existing, "deck.html"), "<div class='slide'></div>");
  assert.throws(() => importTellr(FIXTURE, existing), /already has a deck/);

  const empty = path.join(dir, "empty");
  mkdirSync(empty);
  assert.throws(() => findTellrExport(empty), /No HTML file/);

  const two = path.join(dir, "two");
  cpSync(FIXTURE, two, { recursive: true });
  cpSync(path.join(two, "index.html"), path.join(two, "copy.html"));
  assert.equal(findTellrExport(two), path.join(two, "index.html"), "index.html wins among several");

  const noSlides = path.join(dir, "page.html");
  writeFileSync(noSlides, "<!doctype html><title>x</title><p>Not a deck</p>");
  assert.throws(() => importTellr(noSlides, path.join(dir, "out")), /not a tellr export/);
  assert.equal(existsSync(path.join(dir, "out")), false, "nothing is written for a refused import");
});

test("the notes array and pack matching read tellr's conventions", () => {
  const $ = cheerio.load(`<script id="speaker-notes" type="application/json">["a", 3, "c"]</script>`);
  assert.deepEqual(readNotesArray($), ["a", "", "c"]);
  assert.equal(readNotesArray(cheerio.load(`<script id="speaker-notes" type="application/json">{oops</script>`)), null);
  assert.equal(readNotesArray(cheerio.load("<p>none</p>")), null);

  const env = { ...process.env, SLIDEWRIGHT_DESIGNS_DIR: mkdtempSync(path.join(tmpdir(), "match-")) };
  duplicatePack(writeFixturePack(mkdtempSync(path.join(tmpdir(), "match-src-"))), { title: "Fixture Brand", env });
  const packs = listAllPacks(env);
  // Fonts alone, or two colours, are not enough evidence.
  assert.equal(matchPack(".a{font-family:'Fixture Sans'}", packs), null);
  assert.equal(matchPack(".a{font-family:'Fixture Sans';color:#2563EB;background:#0F172A}", packs), null);
  const match = matchPack(
    ".a{font-family:'Fixture Sans';color:#2563EB;background:#0F172A;border-color:#16A34A}",
    packs,
  );
  assert.equal(match?.pack, "fixture-brand");
});
