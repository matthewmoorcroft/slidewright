// Real exports through headless Chrome. Opt-in, like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/export.browser.test.js
// With SOFFICE pointing at a LibreOffice `soffice` binary, the .pptx is also converted by
// LibreOffice, as a stand-in for Google Slides and PowerPoint opening it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

import { resolvePack } from "../src/design-packs.js";
import { exportDeck } from "../src/export.js";
import { decodeGif } from "../src/gif.js";
import { launchBrowser } from "../src/browser.js";
import { renumberDeck } from "../src/renumber.js";
import { deckShellHtml, runNew } from "../src/scaffold.js";
import { listSnapshots } from "../src/snapshots.js";
import { templateSlideHtml } from "../src/templates.js";
import { readZip } from "../src/zip.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

const LABELS = Array.from(
  { length: 14 },
  (_, i) => `<text x="${40 + (i % 7) * 130}" y="${60 + Math.floor(i / 7) * 180}">Stage ${i + 1}</text>`,
).join("");

function deckHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Export deck</title>
<link rel="stylesheet" href="theme/theme.css">
<style>
.slide h1 { font-family: var(--font-sans, sans-serif); font-size: 56px; margin: 0; padding: 80px 96px 24px; color: #1B3139; }
.slide ul { margin: 0 96px; font-size: 26px; }
.card { position: absolute; left: 96px; top: 420px; width: 400px; height: 160px; background: #fff; border-radius: 12px; border-left: 6px solid #E8590C; box-shadow: 0 2px 6px rgba(27,49,57,0.08), 0 8px 20px rgba(27,49,57,0.08); }
</style>
</head>
<body class="deck">
<div class="slide" id="slide-1" data-slide-index="1"><h1>Streaming at scale</h1><ul><li>Fresh data in seconds</li><li>One engine for batch and streaming</li></ul><div class="card"></div>
<aside class="speaker-notes"><p>Open with the latency story.</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2"><h1>Pipeline</h1><svg width="1000" height="440" viewBox="0 0 1000 440" style="position:absolute;left:140px;top:220px" font-size="22">${LABELS}</svg></div>
<div class="slide" id="slide-3" data-slide-index="3" data-skip><h1>Backup slide</h1></div>
<div class="slide" id="slide-4" data-slide-index="4"><h1>Next steps</h1><pre style="font-family: monospace; margin: 0 96px">spark.readStream</pre></div>
</body>
</html>
`;
}

function makeDeck(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "deck-export-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Export deck", "--design", "neutral"]);
  writeFileSync(path.join(deckDir, "deck.html"), deckHtml());
  return deckDir;
}

/** The text of every Flate-compressed PDF stream plus the uncompressed bytes, for simple checks. */
function pdfText(bytes) {
  const text = bytes.toString("latin1");
  const parts = [text];
  for (const match of text.matchAll(/stream\r?\n/g)) {
    const start = /** @type {number} */ (match.index) + match[0].length;
    const end = text.indexOf("endstream", start);
    try {
      parts.push(inflateSync(bytes.subarray(start, end)).toString("latin1"));
    } catch {
      // Not a Flate stream.
    }
  }
  return parts.join("\n");
}

test(
  "PDF: one 1280x720 page per slide shown, in order, skipped slides left out, the deck's fonts embedded",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = makeDeck(t);
    const result = await exportDeck(deckDir, { format: "pdf" });
    assert.equal(result.slides, 4);
    assert.equal(result.pages, 3);
    assert.deepEqual(result.skipped_slides_left_out, [3]);
    const bytes = readFileSync(result.file);
    assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
    const text = pdfText(bytes);
    assert.equal((text.match(/\/Type\s*\/Page\b/g) ?? []).length, 3);
    // 1280x720 CSS pixels is 960x540 points.
    for (const box of text.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)) {
      assert.equal(Math.round(Number(box[1])), 960);
      assert.equal(Math.round(Number(box[2])), 540);
    }
    assert.match(text, /\/FontName\s*\/[A-Z]{6}\+/, "the deck's text font is embedded as a subset");
    assert.match(text, /\/FontFile[23]?\b/);
    // Chrome prints a blurred box-shadow as a soft-masked bitmap, which Preview draws as a grey
    // box; the export prints every shadow sharp, so the card's shadow is vector and nothing is masked.
    assert.doesNotMatch(text, /\/SMask\b/, "no soft-masked shadow bitmaps");
    assert.doesNotMatch(text, /\/Subtype\s*\/Image\b/, "the deck has no pictures, so the PDF has none");
    const note = listSnapshots(deckDir).notes[0];
    assert.match(note.summary, /^Exported PDF: 3 slides to exports\/Export deck\.pdf; slide 3 skipped$/);
  },
);

test(
  "PPTX: editable text, a picture for the diagram slide, notes kept, the skipped slide hidden",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = makeDeck(t);
    const result = await exportDeck(deckDir, { format: "pptx" });
    assert.equal(result.slides, 4);
    assert.equal(result.editable_slides, 3);
    assert.deepEqual(
      result.picture_slides.map((entry) => entry.slide),
      [2],
    );
    assert.match(result.picture_slides[0].reason, /SVG graphic with text covers \d+% of the slide/);
    assert.deepEqual(result.skipped_slides_hidden, [3]);
    assert.equal(result.speaker_notes, 1);

    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data.toString("utf8")]));
    const slide1 = files.get("ppt/slides/slide1.xml") ?? "";
    assert.match(slide1, /<a:t>Streaming at scale<\/a:t>/);
    assert.match(slide1, /<a:t>Fresh data in seconds<\/a:t>/);
    assert.match(slide1, /<a:buChar/, "list items are real bullets");
    assert.match(slide1, /typeface="[^"]+"/, "text carries a font name");
    assert.match(slide1, /prst="roundRect"/, "the card is a rounded shape");
    assert.match(slide1, /srgbClr val="E8590C"/, "with its accent border as a bar");
    const slide2 = files.get("ppt/slides/slide2.xml") ?? "";
    assert.doesNotMatch(slide2, /<a:t>/, "the diagram slide is one picture");
    assert.match(slide2, /<p:pic>/);
    assert.match(files.get("ppt/slides/slide3.xml") ?? "", /show="0"/);
    const notes = [...files.entries()].filter(([name]) => name.startsWith("ppt/notesSlides/notesSlide"));
    assert.ok(notes.some(([, xml]) => xml.includes("Open with the latency story.")));
    // A generic CSS family becomes a font PowerPoint and Google Slides have.
    assert.match(files.get("ppt/slides/slide4.xml") ?? "", /typeface="Courier New"/);
    // The neutral pack ships no font files, so nothing is embedded; a pack with fonts is covered
    // by its layer's own export test.
    assert.deepEqual(result.fonts_embedded ?? [], []);

    const soffice = process.env.SOFFICE;
    if (soffice && existsSync(soffice)) {
      const out = path.join(path.dirname(result.file), "lo");
      const run = spawnSync(
        soffice,
        [
          `-env:UserInstallation=file://${out}/profile`,
          "--headless",
          "--convert-to",
          "pdf",
          "--outdir",
          out,
          result.file,
        ],
        { encoding: "utf8", timeout: 120_000 },
      );
      assert.equal(run.status, 0, run.stderr);
      const pdf = pdfText(readFileSync(path.join(out, "Export deck.pdf")));
      // LibreOffice leaves hidden slides out of its PDF.
      assert.equal((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length, 3);
    }
  },
);

test(
  "PPTX: the architecture lanes and from-to templates stay editable, their text native and their connectors small",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "deck-export-lanes-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const deckDir = path.join(dir, "deck");
    runNew([deckDir, "--title", "Lanes", "--design", "neutral"]);
    const pack = resolvePack("neutral");
    const slides = ["architecture", "from-to"].map((slug) => templateSlideHtml(pack, slug)).join("\n");
    writeFileSync(path.join(deckDir, "deck.html"), renumberDeck(deckShellHtml({ title: "Lanes", slides })).html);
    const result = await exportDeck(deckDir, { format: "pptx" });
    assert.equal(result.slides, 2);
    assert.equal(result.editable_slides, 2, "neither slide becomes one full-slide picture");
    assert.deepEqual(result.picture_slides ?? [], []);
    assert.deepEqual(result.text_in_pictures ?? [], []);
    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data.toString("utf8")]));
    const lanes = files.get("ppt/slides/slide1.xml") ?? "";
    for (const text of [
      "Sources",
      "Event streams",
      "Stream reader",
      "Pipeline",
      "changes",
      "rows",
      "tables",
      "Dashboards",
    ]) {
      assert.match(lanes, new RegExp(`<a:t>${text}</a:t>`, "i"), `${text} stays text`);
    }
    const rows = files.get("ppt/slides/slide2.xml") ?? "";
    assert.match(rows, /<a:t>How it runs<\/a:t>/);
    assert.match(rows, /<a:t>After the change, in one short line<\/a:t>/);
  },
);

function steppedDeck(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "deck-export-steps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Export deck", "--design", "neutral"]);
  writeFileSync(
    path.join(deckDir, "deck.html"),
    deckHtml().replace(
      /<body class="deck">[\s\S]*<\/body>/,
      `<body class="deck">
<div class="slide" id="slide-1"><h1>Build</h1><ul><li data-step="1">One</li><li data-step="2">Two</li></ul><p data-step="1" data-step-out="2" style="margin:0 96px">Leaves</p>
<canvas width="200" height="100" style="position:absolute;left:900px;top:500px"></canvas>
<script>{ const c = document.currentScript.previousElementSibling.getContext("2d"); c.fillStyle = "#E8590C"; c.fillRect(0, 0, 200, 100); }</script>
<aside class="speaker-notes"><p>Build notes.</p></aside></div>
<div class="slide" id="slide-2" data-play="cycle"><h1>Loop</h1><p data-step="1" style="margin:0 96px">Tick</p></div>
<div class="slide" id="slide-3"><h1>Plain</h1></div>
<div class="slide" id="slide-4" data-skip><h1>Backup build</h1><p data-step="1" style="margin:0 96px">Later</p></div>
</body>`,
    ),
  );
  return deckDir;
}

test(
  "PDF with steps: one page per step of each stepped slide, a cycle and skipped slides as they always are",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = steppedDeck(t);
    const result = await exportDeck(deckDir, { format: "pdf", steps: true });
    assert.equal(result.slides, 4);
    assert.equal(result.pages, 5, "three pages for slide 1, one each for slides 2 and 3, none for skipped slide 4");
    assert.deepEqual(result.stepped_slides, [1, 4]);
    assert.deepEqual(result.skipped_slides_left_out, [4]);
    const text = pdfText(readFileSync(result.file));
    assert.equal((text.match(/\/Type\s*\/Page\b/g) ?? []).length, 5);
    assert.match(listSnapshots(deckDir).notes[0].summary, /^Exported PDF: 5 pages to .*, one per step of slides 1, 4/);
  },
);

test(
  "PPTX with steps: a slide per step, ending on the finished slide, which alone keeps the notes",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = steppedDeck(t);
    const result = await exportDeck(deckDir, { format: "pptx", steps: true });
    assert.equal(result.slides, 4, "the deck's own slides");
    assert.equal(result.exported_slides, 7, "3 + 1 + 1 + 2 in the file");
    assert.deepEqual(result.stepped_slides, [1, 4]);
    assert.deepEqual(result.skipped_slides_hidden, [4]);
    assert.equal(result.speaker_notes, 1);
    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data.toString("utf8")]));
    const shown = (n) =>
      [...(files.get(`ppt/slides/slide${n}.xml`) ?? "").matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]);
    assert.deepEqual(shown(1), ["Build"]);
    assert.deepEqual(shown(2), ["Build", "One", "Leaves"]);
    assert.deepEqual(shown(3), ["Build", "One", "Two"]);
    assert.deepEqual(shown(4), ["Loop", "Tick"], "a cycle exports finished");
    assert.match(files.get("ppt/slides/slide6.xml") ?? "", /show="0"/, "a skipped slide's steps are hidden too");
    assert.match(files.get("ppt/slides/slide7.xml") ?? "", /show="0"/);
    const notes = [...files.entries()].filter(
      ([name, xml]) => name.startsWith("ppt/notesSlides/") && xml.includes("Build notes."),
    );
    assert.equal(notes.length, 1);
    const rels = files.get(`ppt/notesSlides/_rels/${notes[0][0].split("/").pop()}.rels`) ?? "";
    assert.match(rels, /slides\/slide3\.xml/, "the notes sit on the finished slide");
    // Each copy's canvas keeps the slide's drawing: the step 0 copy has the same picture.
    const pictures = (n) => (files.get(`ppt/slides/_rels/slide${n}.xml.rels`) ?? "").match(/media\/[^"]+/g) ?? [];
    assert.equal(pictures(1).length, pictures(3).length);
    assert.ok(pictures(1).length > 0, "the canvas is a picture on every step");
  },
);

test(
  "GIF: a slide's build as a looping GIF that opens and ends on the finished slide, which Chrome plays",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = steppedDeck(t);
    const result = await exportDeck(deckDir, { format: "gif", slide: 1 });
    assert.match(result.file, /Export deck slide 1\.gif$/);
    assert.equal(result.slide, 1);
    assert.equal(result.steps, 2);
    const bytes = readFileSync(result.file);
    assert.ok(bytes.length < 1_500_000, `${bytes.length} bytes`);
    const gif = decodeGif(bytes);
    assert.equal(gif.loop, 0);
    assert.equal(gif.width, 1280);
    assert.equal(gif.height, 720);
    assert.ok(gif.frames.length > 5, `${gif.frames.length} frames`);
    assert.ok(
      gif.composites[0].equals(gif.composites[gif.composites.length - 1]),
      "first frame is the finished slide, and so is the last",
    );
    assert.ok(!gif.composites[1].equals(gif.composites[0]), "then the build starts over");
    assert.equal(result.frames >= gif.frames.length, true);
    // Chrome decodes it to the same number of frames.
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage();
    // ImageDecoder needs a secure context, which a file:// page is.
    await page.goto(pathToFileURL(result.file).href);
    const frames = await page.evaluate(async (base64) => {
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const decoder = new /** @type {any} */ (globalThis).ImageDecoder({ data, type: "image/gif" });
      await decoder.tracks.ready;
      return decoder.tracks.selectedTrack.frameCount;
    }, bytes.toString("base64"));
    assert.equal(frames, gif.frames.length);
    assert.match(listSnapshots(deckDir).notes[0].summary, /^Exported GIF of slide 1: /);
    // A skipped slide records too: Present would step over it, the recording does not.
    const skipped = decodeGif(readFileSync((await exportDeck(deckDir, { format: "gif", slide: 4 })).file));
    assert.ok(skipped.frames.length > 2, `slide 4 builds: ${skipped.frames.length} frames`);
    assert.ok(!skipped.composites[1].equals(skipped.composites[0]));
    await assert.rejects(exportDeck(deckDir, { format: "gif", slide: 3 }), /Slide 3 does not move/);
    await assert.rejects(exportDeck(deckDir, { format: "gif", slide: 9 }), /no slide 9/);
  },
);

test(
  "PPTX, animated: each moving slide is its GIF, notes kept; still and skipped slides stay editable",
  { skip: !runBrowserE2e, timeout: 240_000 },
  async (t) => {
    const deckDir = steppedDeck(t);
    const result = await exportDeck(deckDir, { format: "pptx", animated: true });
    assert.deepEqual(result.animated_slides, [1, 2]);
    assert.equal(result.slides, 4);
    assert.equal(result.speaker_notes, 1);
    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data]));
    const text = (name) => files.get(name)?.toString("utf8") ?? "";
    const gifs = [...files.keys()].filter((name) => /^ppt\/media\/.*\.gif$/.test(name));
    assert.equal(gifs.length, 2);
    for (const name of gifs) assert.equal(files.get(name)?.subarray(0, 6).toString("latin1"), "GIF89a");
    assert.match(text("ppt/slides/_rels/slide1.xml.rels"), /\.gif"/);
    assert.match(text("ppt/slides/_rels/slide2.xml.rels"), /\.gif"/);
    assert.match(text("ppt/slides/slide3.xml"), /<a:t>Plain<\/a:t>/);
    assert.match(
      text("ppt/slides/slide4.xml"),
      /<a:t>Backup build<\/a:t>/,
      "a skipped slide stays an editable hidden slide",
    );
    assert.ok(
      [...files.entries()].some(
        ([name, data]) => name.startsWith("ppt/notesSlides/") && data.toString("utf8").includes("Build notes."),
      ),
    );
  },
);

function motionDeck(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "deck-export-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Motion deck", "--design", "neutral"]);
  const card = (left, top, text, attrs) =>
    `<div ${attrs} style="position:absolute;left:${left}px;top:${top}px;width:280px;height:110px;background:#E8EEF2;padding:12px;font-size:24px">${text}</div>`;
  writeFileSync(
    path.join(deckDir, "deck.html"),
    deckHtml().replace(
      /<body class="deck">[\s\S]*<\/body>/,
      `<body class="deck">
<div class="slide" id="slide-1"><h1>Build</h1>${card(96, 220, "Rises", 'data-step="1"')}${card(420, 220, "Fades", 'data-step="1" data-effect="fade"')}${card(744, 220, "Grows", 'data-step="2" data-effect="grow"')}${card(96, 420, "Slides", 'data-step="2" data-effect="slide-out"')}${card(420, 420, "Leaves", 'data-step-out="2" data-effect="fade"')}
<aside class="speaker-notes"><p>Build notes.</p></aside></div>
<div class="slide" id="slide-2"><h1>Draw</h1>${card(96, 300, "Drawn", 'data-step="1" data-effect="draw"')}</div>
<div class="slide" id="slide-3"><h1>Scene</h1>${card(96, 300, "Moves", 'class="moves"')}${card(96, 500, "Arrives", 'data-step="1"')}</div>
<style>#slide-3[data-before~="1"] .moves { left: 600px !important; }</style>
<div class="slide" id="slide-4" data-play="cycle"><h1>Loop</h1>${card(96, 300, "Tick", 'data-step="1"')}</div>
<div class="slide" id="slide-5" data-skip><h1>Backup</h1>${card(96, 300, "Later", 'data-step="1" data-effect="draw"')}</div>
</body>`,
    ),
  );
  return deckDir;
}

test(
  "PPTX animates by default: native click builds on editable shapes, a GIF only for motion with no native form",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async (t) => {
    const deckDir = motionDeck(t);
    const result = await exportDeck(deckDir, { format: "pptx" });
    assert.equal(result.animations, "native");
    assert.deepEqual(result.native_slides, [
      { slide: 1, clicks: 2, effects: ["Float In", "Fade", "Zoom", "Fade out", "Fly In from right"] },
      { slide: 2, clicks: 1, effects: ["Wipe from left"] },
      { slide: 5, clicks: 1, effects: ["Wipe from left"] },
    ]);
    assert.deepEqual(
      result.gif_slides.map((entry) => entry.slide),
      [3, 4],
    );
    assert.match(result.gif_slides[0].reason, /changes at step 1 beyond parts arriving and leaving/);
    assert.match(result.gif_slides[1].reason, /cycle/);
    assert.equal(result.editable_slides, 3);
    assert.equal(result.speaker_notes, 1);
    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data]));
    const text = (name) => files.get(name)?.toString("utf8") ?? "";
    const slide1 = text("ppt/slides/slide1.xml");
    assert.match(slide1, /<a:t>Rises<\/a:t>/, "the slide stays editable");
    assert.match(slide1, /<a:t>Leaves<\/a:t>/, "a part that leaves is on the slide until it does");
    assert.equal((slide1.match(/<p:cond delay="indefinite"\/>/g) ?? []).length, 2, "one click per step");
    assert.match(slide1, /presetID="42" presetClass="entr"/);
    assert.match(slide1, /presetID="10" presetClass="exit"/);
    const ids = new Set([...slide1.matchAll(/<p:cNvPr id="(\d+)"/g)].map((m) => m[1]));
    for (const [, spid] of slide1.matchAll(/spid="(\d+)"/g)) assert.ok(ids.has(spid));
    assert.match(text("ppt/slides/slide2.xml"), /filter="wipe\(right\)"/);
    for (const n of [3, 4]) {
      assert.match(text(`ppt/slides/_rels/slide${n}.xml.rels`), /\.gif"/, `slide ${n} is its GIF`);
      assert.doesNotMatch(text(`ppt/slides/slide${n}.xml`), /<p:timing/);
    }
    assert.match(listSnapshots(deckDir).notes[0].summary, /slides 1, 2, 5 with native builds; slides 3, 4 as GIFs/);

    // Google Slides has no Wipe: there a drawn part makes its slide a GIF, and a skipped slide
    // stays editable and finished instead.
    const google = await exportDeck(deckDir, { format: "gslides", upload: false });
    assert.deepEqual(google.native_slides, [
      { slide: 1, clicks: 2, effects: ["Fade", "Zoom", "Fade out", "Fly In from right"] },
    ]);
    assert.deepEqual(
      google.gif_slides.map((entry) => [entry.slide, entry.reason.startsWith("Google Slides has no native")]),
      [
        [2, true],
        [3, false],
        [4, false],
      ],
    );
    assert.deepEqual(
      google.finished_slides.map((entry) => entry.slide),
      [5],
    );
    assert.match(google.finished_slides[0].reason, /^skipped, so kept editable/);
    const googleSlide1 = readZip(readFileSync(google.file)).find((entry) => entry.name === "ppt/slides/slide1.xml");
    assert.doesNotMatch(String(googleSlide1?.data), /presetID="42"/, "Google turns Float into Fade, so it gets Fade");

    // No animations: every slide finished and editable, as before.
    const still = await exportDeck(deckDir, { format: "pptx", still: true });
    assert.equal(still.animations, "none");
    assert.equal(still.editable_slides, 5);
    assert.ok(![...readZip(readFileSync(still.file))].some((entry) => /<p:timing/.test(entry.data.toString("utf8"))));
  },
);

test(
  "Google Slides: a Google-tuned .pptx uploaded as a new private copy, recorded with the deck version it came from",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const deckDir = makeDeck(t);
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method, body: init.body });
      if (init.method === "POST") {
        return new Response(null, { status: 200, headers: { location: "https://upload.example/session" } });
      }
      return Response.json({
        id: `copy${requests.length}`,
        name: "copy",
        webViewLink: `https://docs.google.com/presentation/d/copy${requests.length}/edit`,
        createdTime: "2026-10-06T12:00:00.000Z",
      });
    };
    const google = { credentials: { token: "t", quotaProject: "" }, fetchImpl: /** @type {any} */ (fetchImpl) };
    const result = await exportDeck(deckDir, { format: "gslides", google });
    assert.equal(path.basename(result.file), "Export deck (Google Slides).pptx");
    assert.equal(result.google_slides.url, "https://docs.google.com/presentation/d/copy2/edit");
    assert.match(result.source, /^deck [0-9a-f]{12}, no snapshot yet$/);
    assert.match(result.derived_copy, /the HTML deck is the source of truth/);
    const meta = JSON.parse(String(requests[0].body));
    assert.match(
      meta.name,
      /^Export deck \(slidewright copy, \d{4}-\d{2}-\d{2} \d{2}:\d{2}, deck [0-9a-f]{12}, no snapshot yet\)$/,
    );
    assert.match(meta.description, /edits made here in Google Slides do not flow back/);
    assert.deepEqual(Buffer.from(requests[1].body), readFileSync(result.file), "the file uploaded is the one written");
    const files = new Map(readZip(readFileSync(result.file)).map((entry) => [entry.name, entry.data.toString("utf8")]));
    assert.ok(![...files.keys()].some((name) => name.startsWith("ppt/fonts/")), "Google ignores embedded fonts");
    const note = listSnapshots(deckDir).notes[0];
    assert.equal(note.export.format, "gslides");
    assert.equal(note.export.google_slides.id, "copy2");
    assert.equal(note.export.source.label, result.source);
    assert.match(note.summary, /a new Google Slides copy, made from deck [0-9a-f]{12}, no snapshot yet/);
    assert.equal(note.export.google_slides.url, result.google_slides.url);

    // A second export is a second copy: a new file, never an update of the first.
    const again = await exportDeck(deckDir, { format: "gslides", google });
    assert.equal(again.google_slides.id, "copy4");
    assert.deepEqual(
      requests.map((request) => request.method),
      ["POST", "PUT", "POST", "PUT"],
    );

    // A refused upload keeps the .pptx, notes the export, and says where the file is.
    const refused = async () => Response.json({ error: { message: "Invalid Credentials" } }, { status: 401 });
    await assert.rejects(
      exportDeck(deckDir, { format: "gslides", google: { ...google, fetchImpl: /** @type {any} */ (refused) } }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, "AUTH_REQUIRED");
        assert.match(
          String(/** @type {Error} */ (error).message),
          /Invalid Credentials.*The Google Slides \.pptx is at .*\(Google Slides\)\.pptx/,
        );
        return true;
      },
    );
    assert.match(listSnapshots(deckDir).notes[0].summary, /not uploaded to Google Slides/);
    assert.ok(existsSync(result.file));
  },
);

test(
  "PPTX: a flow's return arrow stays three line shapes with its label as text; only its head is a picture",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "deck-export-loop-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const deckDir = path.join(dir, "deck");
    runNew([deckDir, "--design", "neutral"]);
    const { resolvePack } = await import("../src/design-packs.js");
    const { templateSlideHtml } = await import("../src/templates.js");
    const slide = templateSlideHtml(resolvePack("neutral"), "flow-loop");
    const file = path.join(deckDir, "deck.html");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/<div class="slide[\s\S]*<\/div>\s*(?=<\/body>)/, `${slide}\n`),
    );
    const result = await exportDeck(deckDir, { format: "pptx" });
    assert.deepEqual(result.picture_slides ?? [], [], "the slide stays editable");
    const xml =
      readZip(readFileSync(result.file))
        .find((entry) => entry.name === "ppt/slides/slide1.xml")
        ?.data.toString("utf8") ?? "";
    assert.match(xml, /<a:t>corrections feed back<\/a:t>/);
    // The U's two 2px legs and its 2px base are thin rectangles, not part of a picture.
    const legs = xml.match(/<a:ext cx="190\d\d" cy="\d+"\/>/g) ?? [];
    const base = xml.match(/<a:ext cx="\d+" cy="190\d\d"\/>/g) ?? [];
    assert.ok(legs.length >= 2 && base.length >= 1, `legs ${legs.length}, base ${base.length}`);
  },
);

// One slide holding each case a one-slide export got wrong, read back from the slide XML.
function fidelityDeck(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "deck-export-fidelity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Fidelity", "--design", "neutral"]);
  writeFileSync(
    path.join(deckDir, "deck.html"),
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fidelity</title>
<link rel="stylesheet" href="theme/theme.css">
<style>
.slide { font-family: sans-serif; color: #1B3139; }
.mix { position: absolute; left: 40px; top: 40px; width: 300px; height: 100px; border-left: 10px solid #1E49E2; background: color-mix(in srgb, #1E49E2 7%, white); }
.srgb { position: absolute; left: 400px; top: 40px; width: 100px; height: 100px; background: color(srgb 1 0 0); }
.badge { position: absolute; left: 40px; top: 200px; padding: 4px 12px; background: #0C233C; color: #fff; font-size: 15px; }
.badge span { margin-left: 6px; }
.tile { position: absolute; right: 0; top: 0; width: 240px; height: 140px; text-align: center; }
.tile .n { margin-top: 18px; font-size: 76px; line-height: 1; }
.wrap { position: absolute; left: 40px; top: 300px; width: 400px; font-size: 20px; line-height: 25px; }
.cls { position: absolute; left: 900px; top: 660px; padding: 4px 10px 6px 8px; border-right: 1.5px solid #00338D; font-size: 11px; }
</style>
</head>
<body class="deck">
<div class="slide" id="slide-1" data-slide-index="1">
<div class="mix"></div>
<div class="srgb"></div>
<div class="badge">Live demo<span>60x</span></div>
<div class="tile"><div class="n">03</div></div>
<div class="wrap">Text the browser wraps keeps its wrap width in PowerPoint, so its lines break where they did</div>
<div class="cls">Document Classification: Confidential</div>
</div>
</body>
</html>
`,
  );
  return deckDir;
}

const EMU_PER_PX = 9525;

/** Every shape in a slide's XML: its text, box in CSS pixels, insets, line spacing and fill. */
function slideShapes(xml) {
  return [...xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)].map(([sp]) => {
    const box = /<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"/.exec(sp) ?? [];
    const [x, y, w, h] = box.slice(1).map((emu) => Number(emu) / EMU_PER_PX);
    const body = /<a:bodyPr[^>]*>/.exec(sp)?.[0] ?? "";
    const inset = (name) => Number(new RegExp(`${name}="(\\d+)"`).exec(body)?.[1] ?? NaN) / EMU_PER_PX;
    const spPr = /<p:spPr>[\s\S]*?<\/p:spPr>/.exec(sp)?.[0] ?? "";
    return {
      text: [...sp.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(""),
      x,
      y,
      w,
      h,
      inset: { l: inset("lIns"), t: inset("tIns"), r: inset("rIns"), b: inset("bIns") },
      lineSpacing: /<a:lnSpc><a:spcPts val="(\d+)"/.exec(sp)?.[1] ?? "",
      sizes: [...sp.matchAll(/ sz="(\d+)"/g)].map((m) => m[1]),
      fill: /<a:solidFill><a:srgbClr val="(\w+)"/.exec(spPr)?.[1] ?? "",
    };
  });
}

/** @type {Promise<ReturnType<typeof slideShapes>> | null} */
let fidelityRun = null;
function fidelityShapes(t) {
  // The checks share one export; the deck folder goes when the first test that asked ends.
  fidelityRun ??= exportDeck(fidelityDeck(t), { format: "pptx" }).then((result) =>
    slideShapes(
      readZip(readFileSync(result.file))
        .find((entry) => entry.name === "ppt/slides/slide1.xml")
        ?.data.toString("utf8") ?? "",
    ),
  );
  return fidelityRun;
}

const near = (actual, expected, message) =>
  assert.ok(Math.abs(actual - expected) < 0.6, `${message}: ${actual}, expected ${expected}`);

test(
  "PPTX: a color-mix() or color(srgb ...) background is a solid fill, beside its border bar",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const shapes = await fidelityShapes(t);
    const box = shapes.find((shape) => shape.fill === "EFF2FD");
    assert.ok(box, `the 7% cobalt mix fills the box: ${JSON.stringify(shapes.map((shape) => shape.fill))}`);
    near(box.x, 40, "box x");
    assert.ok(
      shapes.some((shape) => shape.fill === "1E49E2" && Math.round(shape.w) === 10),
      "the left border bar",
    );
    assert.ok(
      shapes.some((shape) => shape.fill === "FF0000"),
      "color(srgb 1 0 0) is red",
    );
  },
);

test(
  "PPTX: an inline element's horizontal margin keeps a space between its runs",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const shapes = await fidelityShapes(t);
    assert.ok(
      shapes.some((shape) => shape.text === "Live demo 60x"),
      JSON.stringify(shapes.map((shape) => shape.text)),
    );
  },
);

test(
  "PPTX: a text box sits at its element's border box, with line spacing from line-height",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const shapes = await fidelityShapes(t);
    const n = shapes.find((shape) => shape.text === "03");
    assert.ok(n);
    // Not the glyphs' box, which is taller than a line-height: 1 line and starts above it.
    near(n.y, 18, "the 03's top is its margin-top");
    near(n.h, 76, "one 76px line");
    assert.equal(n.lineSpacing, "5700", "76px line-height is exactly 57pt");
    // Wrapped text keeps the width the browser wrapped it at, give or take 1% of its widest line.
    const wrap = shapes.find((shape) => shape.text.startsWith("Text the browser wraps"));
    assert.ok(wrap);
    near(wrap.x, 40, "wrapped text's box x");
    assert.ok(wrap.w >= 400 && wrap.w <= 404, `wrapped text's box width: ${wrap.w}`);
    // Its growth room is trimmed evenly at the slide's edge, so centred text stays centred.
    near(n.x + n.w / 2, 1160, "the centre of a tile at the slide's right edge");
  },
);

test(
  "PPTX: an element's padding and border are the text box's insets, and font sizes are not rounded up",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const shapes = await fidelityShapes(t);
    const cls = shapes.find((shape) => shape.text === "Document Classification: Confidential");
    assert.ok(cls);
    near(cls.x, 900, "box x is the border box");
    near(cls.y, 660, "box y is the border box");
    near(cls.inset.l, 8, "lIns");
    near(cls.inset.t, 4, "tIns");
    near(cls.inset.r, 11.5, "rIns is the padding and the border");
    near(cls.inset.b, 6, "bIns");
    assert.deepEqual([...new Set(cls.sizes)], ["825"], "11px is 8.25pt, not 8.5");
  },
);
