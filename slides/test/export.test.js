// Export without a browser: file names, the per-slide fallback decision, the PowerPoint file built
// from slide records (opened as a ZIP and read back), history notes, and the Export page's routes
// against a real server. export.browser.test.js renders real decks.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import express from "express";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { exportFileName, defaultExportPath, runExport } from "../src/export.js";
import { sharpShadow } from "../src/export-render.js";
import { exportMenuHtml, mountDeckExport } from "../src/export-routes.js";
import { addDeck, deckId } from "../src/library.js";
import { steppedSlides } from "../src/motion.js";
import {
  addNativeSlide,
  addPictureSlide,
  createPresentation,
  planSlide,
  writePresentation,
} from "../src/pptx-build.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import {
  INDEX_MD,
  listSnapshots,
  readSnapshotIndex,
  recordNote,
  resolveSnapshot,
  snapshotFileList,
  snapshotsDir,
  takeSnapshot,
} from "../src/snapshots.js";
import { readZip } from "../src/zip.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function tempDir(t, prefix = "deck-export-") {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("export file names come from the deck title and stay filesystem-safe", () => {
  assert.equal(exportFileName("Streaming at scale", "pdf"), "Streaming at scale.pdf");
  assert.equal(exportFileName("Q3: Café / review?", "pptx"), "Q3 Cafe review.pptx");
  assert.equal(exportFileName("  ../..  ", "pdf"), "deck.pdf");
  assert.equal(exportFileName("", "pptx"), "deck.pptx");
});

test("PDF shadows print sharp: every blur radius becomes 0, everything else is kept", () => {
  assert.equal(
    sharpShadow("rgba(27, 49, 57, 0.08) 0px 2px 6px 0px, rgba(27, 49, 57, 0.08) 0px 8px 20px 0px"),
    "rgba(27, 49, 57, 0.08) 0px 2px 0px 0px, rgba(27, 49, 57, 0.08) 0px 8px 0px 0px",
  );
  assert.equal(sharpShadow("rgb(0, 0, 0) -1.5px 1px 2.5px 3px inset"), "rgb(0, 0, 0) -1.5px 1px 0px 3px inset");
  assert.equal(sharpShadow("rgb(255, 0, 0) 1px 1px 4px"), "rgb(255, 0, 0) 1px 1px 0px", "a text-shadow");
  assert.equal(sharpShadow("rgb(0, 0, 0) 2px 2px"), "rgb(0, 0, 0) 2px 2px", "no blur to remove");
  assert.equal(sharpShadow("none"), "none");
});

test("a slide becomes one picture only when unmappable content dominates it", () => {
  const record = (items, stats = {}) => ({ width: 1280, height: 720, items, stats });
  assert.equal(planSlide(null).mode, "image");
  assert.match(planSlide({ ...record([]), whole: "svg" }).reason, /whole slide is a SVG graphic/);
  assert.equal(planSlide(record([]), { images: true }).mode, "image");
  // A logo and a chart canvas are pictures on an editable slide.
  const logo = { type: "raster", mode: "whole", reason: "image", text: 0, x: 0, y: 0, w: 100, h: 40 };
  const chart = { type: "raster", mode: "whole", reason: "chart", text: 0, x: 0, y: 0, w: 900, h: 500 };
  const small = planSlide(record([logo, chart], { rasterArea: 0, rasterText: 0 }));
  assert.equal(small.mode, "native");
  assert.deepEqual(small.parts, { picture: 1, chart: 1 });
  assert.deepEqual(small.textInPictures, []);
  // A big SVG diagram full of labels makes the whole slide a picture.
  const diagram = { type: "raster", mode: "whole", reason: "svg", text: 200, x: 0, y: 0, w: 1000, h: 400 };
  const big = planSlide(record([diagram], { rasterArea: 1000 * 400, rasterText: 200 }));
  assert.equal(big.mode, "image");
  assert.match(big.reason, /SVG graphic with text covers 43% of the slide/);
  // A small labelled icon stays a picture inside an editable slide, and is listed.
  const icon = { ...diagram, w: 200, h: 100 };
  const partial = planSlide(record([icon], { rasterArea: 200 * 100, rasterText: 200 }));
  assert.equal(partial.mode, "native");
  assert.deepEqual(partial.textInPictures, ["SVG graphic"]);
});

test("slide records become an editable .pptx: text boxes, bullets, shapes, pictures, notes, hidden slides", async () => {
  const pptx = createPresentation({ title: "Records" });
  const record = {
    width: 1280,
    height: 720,
    background: { color: "F9F7F4", alpha: 1 },
    items: [
      {
        type: "shape",
        x: 80,
        y: 200,
        w: 400,
        h: 200,
        radius: 12,
        fill: { color: "FFFFFF", alpha: 1 },
        line: { color: "E4E2DD", alpha: 1, width: 1, dash: "solid" },
        shadow: { x: 0, y: 8, blur: 20, color: "1B3139", alpha: 0.1 },
      },
      { type: "shape", x: 80, y: 200, w: 4, h: 200, radius: 0, fill: { color: "E8590C", alpha: 1 }, line: null },
      { type: "shape", x: 900, y: 300, w: 120, h: 120, radius: 60, fill: { color: "1B3139", alpha: 1 }, line: null },
      {
        type: "text",
        x: 80,
        y: 60,
        w: 600,
        h: 60,
        align: "left",
        lineHeight: 60,
        bullet: null,
        runs: [
          {
            text: "Streaming ",
            font: "Fixture Sans",
            size: 48,
            color: "E8590C",
            alpha: 1,
            bold: true,
            italic: false,
            underline: false,
            strike: false,
            spacing: 0,
            link: "",
            highlight: "",
          },
          {
            text: "at scale",
            font: "Fixture Sans",
            size: 48,
            color: "1B3139",
            alpha: 1,
            bold: true,
            italic: false,
            underline: false,
            strike: false,
            spacing: 0,
            link: "",
            highlight: "",
          },
        ],
      },
      {
        type: "text",
        x: 120,
        y: 240,
        w: 300,
        h: 30,
        align: "left",
        lineHeight: 0,
        bullet: { type: "number", start: 2, indent: 20 },
        runs: [
          {
            text: "Second point",
            font: "Fixture Sans",
            size: 20,
            color: "3A3838",
            alpha: 1,
            bold: false,
            italic: true,
            underline: false,
            strike: false,
            spacing: 0,
            link: "https://example.com/",
            highlight: "",
          },
        ],
      },
      {
        type: "image",
        x: 1100,
        y: 40,
        w: 100,
        h: 40,
        src: `data:image/png;base64,${PNG.toString("base64")}`,
        alpha: 1,
      },
      { type: "raster", token: "s1-1", mode: "whole", reason: "svg", text: 0, x: 700, y: 200, w: 400, h: 300 },
    ],
    notes: "Say the first thing.\nThen the second.",
  };
  addNativeSlide(pptx, record, new Map([["s1-1", { png: PNG, rect: { x: 700, y: 200, w: 400, h: 300 } }]]));
  addPictureSlide(pptx, PNG, { hidden: true, notes: "Picture slide notes" });
  const bytes = await writePresentation(pptx);

  const zip = readZip(bytes);
  const files = new Map(zip.map((entry) => [entry.name, entry.data.toString("utf8")]));
  assert.ok(files.has("[Content_Types].xml"));
  const presentation = files.get("ppt/presentation.xml") ?? "";
  assert.match(presentation, /<p:sldSz cx="12192000" cy="6858000"/, "16:9 widescreen, 13.33 x 7.5 in");
  const slide1 = files.get("ppt/slides/slide1.xml") ?? "";
  assert.match(slide1, /<a:t>Streaming <\/a:t>/);
  assert.match(slide1, /<a:t>at scale<\/a:t>/);
  assert.match(slide1, /typeface="Fixture Sans"/);
  assert.match(slide1, /sz="3600"/, "48px is 36pt");
  assert.match(slide1, /<a:buAutoNum type="arabicPeriod" startAt="2"\/>/);
  assert.match(slide1, /prst="roundRect"/);
  assert.match(slide1, /prst="ellipse"/, "a square box rounded by half its side is a circle");
  assert.match(slide1, /<a:outerShdw/);
  assert.match(slide1, /<p:pic>/);
  assert.equal((slide1.match(/<p:pic>/g) ?? []).length, 2, "the embedded picture and the photographed SVG");
  assert.doesNotMatch(slide1, / show="0"/);
  const slide2 = files.get("ppt/slides/slide2.xml") ?? "";
  assert.match(slide2, /<p:sld [^>]*show="0"/, "a skipped slide is a hidden slide");
  const notes = [...files.entries()].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name));
  assert.equal(notes.length, 2);
  assert.ok(notes.some(([, xml]) => xml.includes("Say the first thing.")));
  assert.ok(notes.some(([, xml]) => xml.includes("Picture slide notes")));
  const rels = files.get("ppt/slides/_rels/slide1.xml.rels") ?? "";
  assert.match(rels, /hyperlink/);
  assert.match(rels, /https:\/\/example\.com\//);
});

test("export notes sit in History's index beside snapshots without ever acting as one", async (t) => {
  const dir = await tempDir(t);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Noted deck"]);
  const first = takeSnapshot(deckDir, { trigger: "manual", summary: "First cut" });
  const note = recordNote(deckDir, {
    trigger: "export",
    summary: "Exported PDF: 3 slides to exports/Noted deck.pdf",
    slideCount: 3,
    details: { export: { format: "pdf", file: "x" } },
    now: () => new Date(Date.now() + 1000),
  });
  assert.match(note.id, /-note-export$/);
  const index = readSnapshotIndex(deckDir);
  assert.deepEqual(
    index.entries.map((entry) => entry.id),
    [first.id],
  );
  assert.deepEqual(
    index.notes.map((entry) => entry.id),
    [note.id],
  );
  assert.deepEqual(
    listSnapshots(deckDir).notes.map((entry) => entry.summary),
    ["Exported PDF: 3 slides to exports/Noted deck.pdf"],
  );
  // `latest` is still the snapshot; a note id resolves to nothing.
  assert.equal(resolveSnapshot(deckDir, "latest").id, first.id);
  assert.throws(() => resolveSnapshot(deckDir, note.id), /No snapshot matches/);
  // An unchanged deck still skips its next automatic snapshot: the note is not "the previous one".
  assert.equal(takeSnapshot(deckDir, { trigger: "apply", summary: "x", skipIfUnchanged: true }).skipped, true);
  const markdown = readFileSync(path.join(snapshotsDir(deckDir), INDEX_MD), "utf8");
  assert.match(markdown, /\| Export \(no snapshot\) \| Exported PDF: 3 slides to exports\/Noted deck\.pdf \| 3 \| \|/);
  assert.throws(() => recordNote(deckDir, { trigger: "nope", summary: "x" }), /Unknown note trigger/);

  // Exports are rebuilt from the deck, so a snapshot never copies them; a folder of that name
  // deeper in the deck is the deck's own and is kept.
  mkdirSync(path.join(deckDir, "exports"));
  writeFileSync(path.join(deckDir, "exports", "Noted deck.pdf"), "%PDF");
  mkdirSync(path.join(deckDir, "materials", "exports"), { recursive: true });
  writeFileSync(path.join(deckDir, "materials", "exports", "keep.txt"), "kept");
  const listed = snapshotFileList(deckDir);
  assert.ok(!listed.some((file) => file.startsWith("exports/")));
  assert.ok(listed.includes("materials/exports/keep.txt"));
  assert.equal(defaultExportPath(deckDir, "pdf"), path.join(deckDir, "exports", "Noted deck.pdf"));
});

test("deck export checks its flags before starting a browser", async () => {
  await assert.rejects(runExport(["deck"]), /Pick one of --pdf, --pptx, --gslides or --gif/);
  await assert.rejects(runExport(["deck", "--pdf", "--pptx"]), /Pick one of --pdf, --pptx, --gslides or --gif/);
  await assert.rejects(runExport(["deck", "--pptx", "--gslides"]), /Pick one of --pdf, --pptx, --gslides or --gif/);
  await assert.rejects(runExport(["deck", "--pdf", "--images"]), /--images applies to --pptx and --gslides only/);
  await assert.rejects(runExport(["deck", "--pptx", "--no-upload"]), /--no-upload applies to --gslides only/);
  await assert.rejects(runExport(["deck", "--gslides", "--no-embed-fonts"]), /--no-embed-fonts applies to --pptx only/);
  await assert.rejects(runExport(["--pdf"]), /export takes one deck/);
  await assert.rejects(runExport(["a", "b", "--pdf"]), /export takes one deck/);
});

test("steppedSlides names the slides a steps export expands: stepped, and not playing on a cycle", () => {
  const html = `<body class="deck">
<div class="slide"><h2>Build</h2><p data-step="1">a</p><p data-step="2">b</p></div>
<div class="slide" data-play="cycle"><h2>Loop</h2><p data-step="1">a</p></div>
<div class="slide"><h2>Plain</h2></div>
<div class="slide" data-steps="3"><h2>Scene</h2></div>
<div class="slide" data-play="steps"><h2>Pinned</h2><p data-step-out="1">gone</p></div></body>`;
  assert.deepEqual(steppedSlides(html), [
    { slide: 1, steps: 2 },
    { slide: 4, steps: 3 },
    { slide: 5, steps: 1 },
  ]);
  assert.deepEqual(
    steppedSlides(html, "cycle").map((entry) => entry.slide),
    [5],
    "a deck that cycles by default expands only the slides that ask for steps",
  );
});

test("deck export --steps is a switch for every format", async () => {
  await assert.rejects(runExport(["deck", "--steps"]), /Pick one of --pdf, --pptx, --gslides or --gif/);
  await assert.rejects(runExport(["--pdf", "--steps"]), /export takes one deck/);
});

test("deck export --gif takes a slide number, and --animated is PowerPoint and Google Slides only", async () => {
  await assert.rejects(runExport(["deck", "--gif", "two"]), /--gif takes a slide number/);
  await assert.rejects(runExport(["deck", "--gif", "0"]), /--gif takes a slide number/);
  await assert.rejects(runExport(["deck", "--gif", "2", "--pdf"]), /Pick one of --pdf, --pptx, --gslides or --gif/);
  await assert.rejects(runExport(["deck", "--gif", "2", "--steps"]), /--steps applies to --pdf, --pptx and --gslides/);
  await assert.rejects(runExport(["deck", "--pdf", "--animated"]), /--animated applies to --pptx and --gslides only/);
  await assert.rejects(
    runExport(["deck", "--pptx", "--animated", "--steps"]),
    /one of --steps, --animated or --no-animations/,
  );
  await assert.rejects(
    runExport(["deck", "--pdf", "--no-animations"]),
    /--no-animations applies to --pptx and --gslides only/,
  );
  await assert.rejects(
    runExport(["deck", "--pptx", "--no-animations", "--steps"]),
    /one of --steps, --animated or --no-animations/,
  );
});

test("a GIF's default file names its slide", async (t) => {
  const deckDir = path.join(await tempDir(t), "deck");
  runNew([deckDir, "--title", "Motion"]);
  assert.equal(path.basename(defaultExportPath(deckDir, "gif", 3)), "Motion slide 3.gif");
  assert.throws(() => defaultExportPath(deckDir, "gif"), /needs a slide number/);
});

test("the export route passes steps on, and refuses a steps value that is not true or false", async (t) => {
  const app = express();
  app.use(express.json());
  const calls = [];
  const deckDir = await tempDir(t);
  mountDeckExport(app, {
    resolveDeck: () => deckDir,
    isSameOrigin: () => true,
    exportImpl: async (dir, options) => {
      calls.push(options);
      return { format: options.format, file: path.join(dir, "x.pdf"), bytes: 1 };
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const post = (body) =>
    fetch(`${base}/api/deck-export/0123456789abcdef`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ format: "pdf", steps: true })).status, 200);
  assert.equal((await post({ format: "pptx" })).status, 200);
  assert.equal((await post({ format: "pdf", steps: "yes" })).status, 400);
  assert.equal((await post({ format: "gslides", animated: true })).status, 200);
  assert.equal((await post({ format: "gif", slide: 2 })).status, 200);
  assert.equal((await post({ format: "gif" })).status, 400, "a GIF needs its slide");
  assert.equal((await post({ format: "gif", slide: "2" })).status, 400);
  assert.equal((await post({ format: "pdf", animated: true })).status, 400, "a PDF cannot move");
  assert.equal((await post({ format: "pptx", animated: true, steps: true })).status, 400);
  assert.equal((await post({ format: "pptx", still: true })).status, 200, "no animations");
  assert.equal((await post({ format: "pdf", still: true })).status, 400, "a PDF never moves");
  assert.equal((await post({ format: "pptx", still: true, steps: true })).status, 400);
  assert.equal((await post({ format: "pptx", still: "no" })).status, 400);
  assert.deepEqual(calls, [
    { format: "pdf", steps: true, animated: false, still: false },
    { format: "pptx", steps: false, animated: false, still: false },
    { format: "gslides", steps: false, animated: true, still: false },
    { format: "gif", slide: 2 },
    { format: "pptx", steps: false, animated: false, still: true },
  ]);
});

test("the export panel offers steps only for a deck with step builds", async (t) => {
  const { base, deckDir, id } = await startServer(t);
  assert.equal((await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json())).stepped_slides, 0);
  const html = readFileSync(path.join(deckDir, "deck.html"), "utf8");
  writeFileSync(
    path.join(deckDir, "deck.html"),
    html.replace("</body>", '<div class="slide"><h2>Build</h2><p data-step="1">a</p></div>\n</body>'),
  );
  assert.equal((await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json())).stepped_slides, 1);
  const script = await fetch(`${base}/deck-export.js`).then((r) => r.text());
  assert.match(script, /Steps as slides: one slide or page per step/);
  assert.match(script, /No animations: every slide finished and editable/);
  assert.match(script, /Record one slide as a GIF/);
  const state = await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json());
  assert.deepEqual(state.moving_slides, [state.slides]);
  // A GIF downloads by its slide, from the slide's own default path only.
  assert.equal((await fetch(`${base}/api/deck-export/${id}/download/gif`)).status, 404);
  assert.equal((await fetch(`${base}/api/deck-export/${id}/download/gif?slide=../x`)).status, 404);
  const gif = defaultExportPath(deckDir, "gif", 2);
  mkdirSync(path.dirname(gif), { recursive: true });
  writeFileSync(gif, "GIF89a test");
  const download = await fetch(`${base}/api/deck-export/${id}/download/gif?slide=2`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/gif");
  assert.equal(await download.text(), "GIF89a test");
});

test("the Export menu opens the export panel on the page, and names no Lavish", () => {
  const menu = exportMenuHtml({ id: "0123456789abcdef", title: "A <deck>" });
  for (const format of ["pdf", "pptx", "gslides"]) {
    assert.match(
      menu,
      new RegExp(`href="/deck/0123456789abcdef/edit\\?export=${format}" data-export-format="${format}"`),
    );
  }
  assert.match(menu, /data-deck-id="0123456789abcdef" data-deck-title="A &lt;deck&gt;"/);
  assert.match(menu, /href="\/deck\/0123456789abcdef\/edit\?export=all" data-export-open/);
  assert.match(menu, /<script src="\/deck-export\.js" defer><\/script>/);
  assert.doesNotMatch(menu, /target=|\/export\?format=/, "nothing opens another page");
  assert.match(menu, /Google Slides/);
  assert.doesNotMatch(menu, /Lavish/);
});

async function startServer(t) {
  const dir = await tempDir(t, "deck-export-routes-");
  const stateDir = path.join(dir, "state");
  const env = { ...process.env, SLIDEWRIGHT_DECKS_DIR: path.join(dir, "decks"), SLIDEWRIGHT_STATE_DIR: stateDir };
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
  runNew([deckDir, "--title", "Routes deck"]);
  await runReview([deckDir]);
  addDeck(deckDir, stateDir);
  return { deckDir, base: `http://127.0.0.1:${server.port}`, id: deckId(deckDir) };
}

test("an old Export page link lands on the deck view, the export route's guards and the download", async (t) => {
  const { base, deckDir, id } = await startServer(t);
  // The Export page is gone: its links land on the Edit page with the panel open, starting nothing.
  const old = await fetch(`${base}/deck/${id}/export?format=gslides`, { redirect: "manual" });
  assert.equal(old.status, 303);
  assert.equal(old.headers.get("location"), `/deck/${id}/edit?export=gslides`);
  const plain = await fetch(`${base}/deck/${id}/export?format=<x>`, { redirect: "manual" });
  assert.equal(plain.headers.get("location"), `/deck/${id}/edit?export=all`);
  const script = await fetch(`${base}/deck-export.js`).then((r) => r.text());
  assert.match(script, /deckExportClient/);
  assert.match(script, /the HTML deck is the source of truth/);
  assert.doesNotMatch(script, /Lavish/);
  assert.equal((await fetch(`${base}/deck/0123456789abcdef/export`, { redirect: "manual" })).status, 303);

  // The key is not a secret: an export needs a same-origin request.
  const post = (body, headers = {}) =>
    fetch(`${base}/api/deck-export/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ format: "pdf" })).status, 403);
  assert.equal((await post({ format: "pdf" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ format: "docx" }, { origin: base })).status, 400);

  const state = await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json());
  assert.deepEqual(state.files, {});
  assert.deepEqual(state.recent, []);
  assert.equal(state.google, null);

  // The last Google copy and its link come from the history; only a Google https link is linked.
  recordNote(deckDir, {
    trigger: "export",
    summary: "Exported Google Slides: 1 slide",
    details: { export: { format: "gslides", google_slides: { url: "javascript:alert(1)" } } },
  });
  recordNote(deckDir, {
    trigger: "export",
    summary: "Exported Google Slides: 1 slide; new Google Slides copy",
    details: {
      export: {
        format: "gslides",
        google_slides: { id: "f1", url: "https://docs.google.com/presentation/d/f1/edit" },
        source: { label: "deck 0123456789ab, no snapshot yet" },
      },
    },
    now: () => new Date(Date.now() + 1000),
  });
  const copies = await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json());
  assert.equal(copies.google.url, "https://docs.google.com/presentation/d/f1/edit");
  assert.equal(copies.google.source, "deck 0123456789ab, no snapshot yet");
  assert.equal(copies.recent[0].google, "https://docs.google.com/presentation/d/f1/edit");
  assert.equal(copies.recent[1].google, undefined, "a non-Google link is never linked");

  // Downloads serve only the deck's own default export, and refuse another site.
  assert.equal((await fetch(`${base}/api/deck-export/${id}/download/pdf`)).status, 404);
  assert.equal((await fetch(`${base}/api/deck-export/${id}/download/html`)).status, 404);
  const file = defaultExportPath(deckDir, "pdf");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "%PDF-1.7 test");
  const download = await fetch(`${base}/api/deck-export/${id}/download/pdf`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/pdf");
  assert.match(String(download.headers.get("content-disposition")), /attachment; filename="Routes deck\.pdf"/);
  assert.equal(await download.text(), "%PDF-1.7 test");
  const crossSite = await fetch(`${base}/api/deck-export/${id}/download/pdf`, {
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSite.status, 403);
  const after = await fetch(`${base}/api/deck-export/${id}`).then((r) => r.json());
  assert.equal(after.files.pdf.name, "Routes deck.pdf");
  assert.equal(after.files.pdf.download, `/api/deck-export/${id}/download/pdf`);
  assert.ok(existsSync(file));
});

test("the Edit page's top bar carries the deck's Export menu", async (t) => {
  const { base, id } = await startServer(t);
  const edit = await fetch(`${base}/deck/${id}/edit`, { redirect: "manual" });
  assert.equal(edit.status, 303);
  const html = await fetch(`${base}${edit.headers.get("location")}`).then((r) => r.text());
  assert.match(
    html,
    new RegExp(`<details class="export-menu" data-export-menu data-deck-id="${id}" data-deck-title="Routes deck">`),
  );
  assert.match(html, new RegExp(`href="/deck/${id}/edit\\?export=pptx" data-export-format="pptx"`));
  assert.match(html, /<script src="\/deck-export\.js" defer><\/script>/);
  // An export link opens the panel on the Edit page it lands on.
  const withPanel = await fetch(`${base}/deck/${id}/edit?export=pptx`, { redirect: "manual" });
  assert.match(String(withPanel.headers.get("location")), /^\/session\/[0-9a-f]+\?(?:.*&)?export=pptx$/);
});
