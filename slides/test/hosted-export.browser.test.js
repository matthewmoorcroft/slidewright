// The hosting app's export with a real headless Chrome (SLID-47, piece 8): a deck published into
// the app's store comes back as a PDF, a PowerPoint and a GIF through the request handler, as the
// Export menu asks for them. Opt-in, like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/hosted-export.browser.test.js
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateSync } from "node:zlib";

import { decodeGif } from "../src/gif.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { createHostedExporter } from "../src/hosted/export.js";
import { collectDeckFiles } from "../src/hosted/publish.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";
import { runNew } from "../src/scaffold.js";
import { readZip } from "../src/zip.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const VIEWER = { principal: "viewer@example.com" };

const SLIDES = `<div class="slide" id="slide-1"><h1>Build</h1><ul><li data-step="1">One</li><li data-step="2">Two</li></ul></div>
<div class="slide" id="slide-2"><h1>Plain</h1><p style="margin:0 96px">Second slide</p></div>
<div class="slide" id="slide-3" data-skip><h1>Backup</h1></div>`;

async function publishedServer(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "hosted-export-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Hosted export deck", "--design", "neutral"]);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hosted export deck</title>
<link rel="stylesheet" href="theme/theme.css">
<style>.slide h1 { font-size: 56px; margin: 0; padding: 80px 96px 24px; }</style></head>
<body class="deck">${SLIDES}</body></html>`;
  writeFileSync(path.join(deckDir, "deck.html"), html);
  const store = createDeckStore(memoryFiles());
  await store.publish({ caller: VIEWER, id: "hosted-export-deck", files: collectDeckFiles(deckDir).files });
  const exporter = createHostedExporter({ store });
  t.after(() => exporter.dispose());
  const server = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    serverInfo: { name: "test", version: "0" },
    exporter,
  });
  const call = (method, url, payload) =>
    server.handle({
      method,
      url,
      headers: { "x-forwarded-email": VIEWER.principal },
      body: payload ? Buffer.from(JSON.stringify(payload)) : undefined,
    });
  async function exportFile(payload) {
    const started = await call("POST", "/api/deck-export/hosted-export-deck", payload);
    assert.equal(started.status, 202, started.body.toString());
    const { job } = JSON.parse(started.body.toString());
    for (let i = 0; i < 600; i += 1) {
      const polled = JSON.parse((await call("GET", `/api/deck-export/hosted-export-deck/jobs/${job}`)).body.toString());
      if (polled.state === "failed") assert.fail(polled.error);
      if (polled.state === "done") {
        const file = await call("GET", polled.download);
        assert.equal(file.status, 200);
        return { result: polled, bytes: file.body };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the export never finished");
  }
  return { exportFile, call };
}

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
  "hosted PDF: one page per slide shown, the skipped slide left out",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const { exportFile } = await publishedServer(t);
    const { result, bytes } = await exportFile({ format: "pdf" });
    assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
    assert.equal(result.pages, 2);
    assert.equal((pdfText(bytes).match(/\/Type\s*\/Page\b/g) ?? []).length, 2);
  },
);

test(
  "hosted PowerPoint: editable text from the deck's current files",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const { exportFile } = await publishedServer(t);
    const { bytes } = await exportFile({ format: "pptx", still: true });
    const files = new Map(readZip(bytes).map((entry) => [entry.name, entry.data.toString("utf8")]));
    assert.match(files.get("ppt/slides/slide1.xml") ?? "", /<a:t>One<\/a:t>/);
    assert.match(files.get("ppt/slides/slide2.xml") ?? "", /<a:t>Second slide<\/a:t>/);
  },
);

test(
  "hosted GIF: a build slide records as a looping GIF at 1280 by 720",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const { exportFile, call } = await publishedServer(t);
    const state = JSON.parse((await call("GET", "/api/deck-export/hosted-export-deck")).body.toString());
    assert.deepEqual(state.moving_slides, [1]);
    const { bytes } = await exportFile({ format: "gif", slide: 1 });
    const gif = decodeGif(bytes);
    assert.equal(gif.width, 1280);
    assert.equal(gif.height, 720);
    assert.equal(gif.loop, 0);
    assert.ok(gif.frames.length > 3, `${gif.frames.length} frames`);
  },
);
