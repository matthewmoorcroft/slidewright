// The PowerPoint import: a generated .pptx (pptxgenjs, the library the export uses) becomes a deck
// on the chosen pack, with every slide mapped onto a template and every loss reported.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { readDeckConfig } from "../src/deck-config.js";
import { importPptx, IMPORT_REPORT, paragraphsHtml, readPptx, runImportPptx } from "../src/import-pptx.js";
import { listSnapshots } from "../src/snapshots.js";
import { createZip, readZip } from "../src/zip.js";
import { fixturePptx } from "./fixtures/pptx-fixture.js";

async function scratch(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-pptx-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, env: { ...process.env, SLIDEWRIGHT_STATE_DIR: path.join(dir, "state") } };
}

test("readPptx reads slide order, titles, bullets with levels, runs, pictures, tables, notes and hidden slides", async () => {
  const parsed = readPptx(await fixturePptx());
  assert.equal(parsed.slides.length, 8);
  assert.equal(parsed.title, "Platform roadmap");
  assert.deepEqual(
    parsed.slides.map((slide) => slide.title),
    [
      "Platform roadmap",
      "Why now",
      "Before and after",
      "Options",
      "Growth",
      "The new console",
      "Appendix",
      "How it flows",
    ],
  );
  const why = parsed.slides[1];
  assert.equal(why.bodies.length, 1);
  const [first, second, third] = why.bodies[0].paragraphs;
  assert.deepEqual([first.level, first.bullet], [0, true]);
  assert.equal(first.runs[0].text, "Costs doubled <fast>");
  assert.deepEqual([second.level, second.runs[0].bold], [1, true]);
  assert.equal(third.runs[0].href, "https://example.com/plan");
  assert.equal(why.notes, "Pause after the first point.");
  assert.deepEqual(
    why.lost.map((loss) => loss.kind),
    ["animation"],
  );
  assert.deepEqual(parsed.slides[3].tables, [
    [
      ["Option", "Cost"],
      ["Build", "High"],
    ],
  ]);
  assert.equal(parsed.slides[5].pictures.length, 1);
  assert.equal(parsed.slides[5].pictures[0].alt, "Console screenshot");
  assert.equal(parsed.slides[6].hidden, true);
  assert.equal(parsed.slides[0].hidden, false);
  const chartLoss = parsed.slides[4].lost.find((loss) => loss.kind === "chart");
  assert.ok(chartLoss, "a chart is reported, never dropped silently");
  assert.match(chartLoss.text, /Users/);
  assert.deepEqual(parsed.slides[7].lost.map((loss) => loss.kind).sort(), ["image", "shape", "shape"]);
  assert.ok(
    parsed.slides[7].lost.some((loss) => loss.text === "Ingest"),
    "a shape's words travel with its loss note",
  );
});

test("paragraphsHtml nests bullets by level and escapes every run", () => {
  const html = paragraphsHtml([
    { level: 0, bullet: true, numbered: false, runs: [{ text: "One <b>" }] },
    { level: 1, bullet: true, numbered: false, runs: [{ text: "Sub", italic: true }] },
    { level: 0, bullet: true, numbered: false, runs: [{ text: "Two", href: "https://example.com/?a=1&b=2" }] },
    { level: 0, bullet: false, numbered: false, runs: [{ text: "Plain" }] },
  ]);
  assert.equal(
    html,
    '<ul class="bullet-list"><li>One &lt;b&gt;<ul><li><em>Sub</em></li></ul></li><li><a href="https://example.com/?a=1&amp;b=2">Two</a></li></ul><p>Plain</p>',
  );
});

test("importPptx maps each slide onto the pack's templates and reports what it lost", async (t) => {
  const { dir } = await scratch(t);
  const target = path.join(dir, "roadmap");
  const at = new Date("2026-10-08T10:00:00Z");
  const result = importPptx(await fixturePptx(), target, {
    design: "neutral",
    theme: "dark",
    sourceLabel: "roadmap.pptx",
    now: () => at,
  });
  assert.equal(result.slides, 8);
  assert.equal(result.title, "Platform roadmap");
  assert.deepEqual(result.hidden_slides, [7]);
  assert.equal(result.speaker_notes, 1);
  assert.equal(result.pictures, 1);
  assert.ok(
    result.lost.some((line) => /^Slide 5 had a chart/.test(line)),
    result.lost.join("\n"),
  );
  assert.ok(result.lost.some((line) => /^Slide 8 had .*drawn shape/.test(line)));

  const config = readDeckConfig(target).config;
  assert.deepEqual(config.design, { pack: "neutral", theme: "dark", tokens: {} });
  assert.equal(config.imported_from.tool, "pptx");
  assert.equal(config.imported_from.source, "roadmap.pptx");
  assert.match(readFileSync(path.join(target, ".gitignore"), "utf8"), /^\.rounds\/$/m, "rounds stay out of git");
  assert.ok(existsSync(path.join(target, "theme", "theme.css")));

  const $ = cheerio.load(readFileSync(path.join(target, "deck.html"), "utf8"));
  const slides = $(".slide").toArray();
  assert.equal(slides.length, 8);
  assert.deepEqual(
    slides.map((el) => $(el).attr("data-imported-as")),
    ["cover", "content", "two-column", "table", "content", "picture", "section", "content"],
  );
  assert.ok(
    slides.every((el) => /^[0-9a-f]{8}$/.test(String($(el).attr("data-slide-id")))),
    "every slide has an id",
  );
  const cover = $(slides[0]);
  assert.ok(cover.hasClass("slide-cover"));
  assert.equal(cover.find("h1").text(), "Platform roadmap");
  assert.equal(cover.find(".subtitle").text(), "Where we are going in 2027");
  const why = $(slides[1]);
  assert.equal(why.find("h2").text(), "Why now");
  assert.equal(why.find(".eyebrow, .lead, .card").length, 0, "template placeholders are gone");
  assert.equal(why.find("ul.bullet-list > li").length, 2);
  assert.equal(why.find("ul.bullet-list > li > ul > li strong").text(), "Mostly storage");
  assert.equal(why.find("a").attr("href"), "https://example.com/plan");
  assert.match(why.html(), /Costs doubled &lt;fast&gt;/, "text is escaped into HTML");
  assert.equal(why.find(".speaker-notes").text(), "Pause after the first point.");
  assert.equal($(slides[2]).find(".two-col > .col").length, 2);
  assert.equal($(slides[3]).find("table.decision th").first().text(), "Option");
  assert.equal($(slides[3]).find(".table-fill").length, 0, "a two-row table is not stretched to fill the slide");
  assert.equal($(slides[3]).find(".recommended").length, 0, "the template's sample rows are gone");
  const picture = $(slides[5]).find("img.imported-picture");
  assert.equal(picture.attr("alt"), "Console screenshot");
  assert.equal(picture.attr("src"), "assets/slide-6-1.png");
  assert.ok(existsSync(path.join(target, "assets", "slide-6-1.png")));
  assert.deepEqual(readdirSync(path.join(target, "assets")), ["slide-6-1.png"], "the GIF is not copied");
  assert.ok($(slides[6]).is("[data-skip]"), "a hidden slide is skipped when presenting");
  assert.ok($(slides[6]).hasClass("slide-section"));

  const report = readFileSync(path.join(target, IMPORT_REPORT), "utf8");
  assert.match(report, /\| 5 \| content \| a chart \|/);
  assert.match(report, /\| 7 \(hidden\) \| section \|/);
  assert.match(report, /Slide 8: .*"Ingest"/);
  assert.match(report, /content, not the look/);

  const {
    snapshots,
    notes: [note],
  } = listSnapshots(target);
  assert.deepEqual(snapshots, [], "an import is a note, never a snapshot");
  assert.equal(note.kind, "note");
  assert.equal(note.trigger, "import");
  assert.match(note.summary, /Imported 8 slides from roadmap\.pptx/);
});

test("importPptx never writes into a folder with a deck, and refuses what is not a .pptx", async (t) => {
  const { dir } = await scratch(t);
  const target = path.join(dir, "deck");
  importPptx(await fixturePptx(), target, { design: "neutral" });
  await assert.rejects(async () => importPptx(await fixturePptx(), target), /already has a deck/);
  assert.throws(() => importPptx(Buffer.from("%PDF-1.7 not a deck"), path.join(dir, "pdf")), /not a PowerPoint deck/);
  assert.throws(
    () => importPptx(createZip([{ name: "word/document.xml", data: Buffer.from("<w/>") }]), path.join(dir, "docx")),
    /no ppt\/presentation\.xml/,
  );
  assert.throws(
    () => importPptx(createZip([{ name: "../evil.xml", data: Buffer.from("x") }]), path.join(dir, "evil")),
    /path escape/,
  );
  assert.equal(existsSync(path.join(dir, "pdf")), false, "a refused import leaves nothing behind");
  await assert.rejects(
    async () => importPptx(await fixturePptx(), path.join(dir, "x"), { theme: "nope" }),
    /Unknown theme/,
  );
});

test("an XML entity declared in a slide is never expanded from outside the file", async (t) => {
  const { dir } = await scratch(t);
  const secret = path.join(dir, "secret.txt");
  writeFileSync(secret, "TOP SECRET");
  const files = readZip(await fixturePptx()).map((entry) => {
    if (entry.name !== "ppt/slides/slide2.xml") return entry;
    const xml = entry.data
      .toString("utf8")
      .replace("<p:sld ", `<!DOCTYPE p:sld [<!ENTITY x SYSTEM "file://${secret}">]><p:sld `)
      .replace("Why now", "&x;");
    return { name: entry.name, data: Buffer.from(xml) };
  });
  const target = path.join(dir, "deck");
  importPptx(createZip(files), target);
  assert.doesNotMatch(readFileSync(path.join(target, "deck.html"), "utf8"), /TOP SECRET/);
});

test("deck import-pptx reads a file, or a Google Slides link through a read-only Drive export", async (t) => {
  const { dir, env } = await scratch(t);
  const file = path.join(dir, "roadmap.pptx");
  writeFileSync(file, await fixturePptx());
  const fromFile = await runImportPptx([file, path.join(dir, "a"), "--design", "neutral"], { env });
  assert.equal(fromFile.slides, 8);
  assert.equal(fromFile.design.pack, "neutral");

  const calls = [];
  const bytes = await fixturePptx();
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(new Uint8Array(bytes), { status: 200 });
  };
  const fromLink = await runImportPptx(
    ["https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUv/edit#slide=id.p", path.join(dir, "b")],
    { env: { ...env, SLIDEWRIGHT_GOOGLE_ACCESS_TOKEN: "test-token" }, fetchImpl },
  );
  assert.equal(fromLink.slides, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "GET", "the only Drive call is a read");
  assert.match(
    calls[0].url,
    /\/drive\/v3\/files\/1AbCdEfGhIjKlMnOpQrStUv\/export\?mimeType=application%2Fvnd\.openxml/,
  );
  assert.equal(calls[0].init.headers.authorization, "Bearer test-token");
  assert.equal(
    readDeckConfig(path.join(dir, "b")).config.imported_from.source,
    "Google Slides 1AbCdEfGhIjKlMnOpQrStUv",
  );
});

test("an imported slide's page number, where its template has one, is its place in the deck", async (t) => {
  const { dir } = await scratch(t);
  const target = path.join(dir, "deck");
  importPptx(await fixturePptx(), target, { design: "neutral" });
  const $ = cheerio.load(readFileSync(path.join(target, "deck.html"), "utf8"));
  $(".slide").each((i, slide) => {
    const number = $(slide).find(".footer-num");
    if (number.length) assert.equal(number.text(), String(i + 1).padStart(2, "0"));
  });
});
