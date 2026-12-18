/* global document, window */
// Exporting from the deck view: the Export menu on the Edit page and on a library card opens the
// export panel over the page, runs the export there and shows the result, and an old Export page
// link lands on the Edit page with the panel open and nothing started. Opt-in, like the other
// browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/export-panel.browser.test.js
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { launchBrowser } from "../src/browser.js";
import { addDeck } from "../src/library.js";
import { deckIdFor } from "../src/present-app.js";
import { runNew } from "../src/scaffold.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

const DECK = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Panel deck</title><link rel="stylesheet" href="theme/theme.css">
<style>.slide h1 { margin: 0; padding: 64px; font-size: 48px; } .slide p { margin: 0 64px; font-size: 28px; }</style>
</head>
<body class="deck">
<div class="slide" id="slide-1"><h1>Builds</h1><p data-step="1">First</p><p data-step="2" data-effect="fade">Second</p></div>
<div class="slide" id="slide-2"><h1>Still</h1></div>
</body>
</html>
`;

async function withServer(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "export-panel-"));
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Panel deck", "--design", "neutral"]);
  writeFileSync(path.join(deckDir, "deck.html"), DECK);
  addDeck(deckDir, stateDir);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
    idleTimeoutMs: null,
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: stateDir },
    detectTailscale: null,
  });
  const browser = await launchBrowser();
  // A finished export downloads its file. Without a download folder of the test's own, Chrome
  // saves it in the user's Downloads folder, and closing Chrome while that download is still
  // writing never returns, so the test hangs in teardown.
  const downloadDir = path.join(dir, "downloads");
  mkdirSync(downloadDir);
  const cdp = await browser.target().createCDPSession();
  /** @type {string[]} */
  const downloaded = [];
  /** @type {Array<() => void>} */
  const waiting = [];
  const names = new Map();
  cdp.on("Browser.downloadWillBegin", (event) => names.set(event.guid, event.suggestedFilename));
  cdp.on("Browser.downloadProgress", (event) => {
    if (event.state !== "completed") return;
    downloaded.push(names.get(event.guid));
    for (const wake of waiting.splice(0)) wake();
  });
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir, eventsEnabled: true });
  /** Resolves once `count` downloads have finished writing. */
  const downloads = async (count) => {
    while (downloaded.length < count) await new Promise((resolve) => waiting.push(() => resolve(undefined)));
    return downloaded.slice(0, count);
  };
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  return { page, base: `http://127.0.0.1:${server.port}`, id: deckIdFor(deckDir), downloads };
}

const panelState = (page) =>
  page.evaluate(() => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector("[data-export-panel]"));
    const result = /** @type {HTMLElement | null} */ (panel?.querySelector(".dx-result") ?? null);
    return {
      open: Boolean(panel && !panel.hidden),
      result: result && !result.hidden ? result.dataset.state : "",
      text: result?.textContent ?? "",
      modes: Array.from(panel?.querySelectorAll(".dx-options input") ?? []).map((input) => [
        /** @type {HTMLInputElement} */ (input).value,
        /** @type {HTMLInputElement} */ (input).checked,
      ]),
      focused: document.activeElement?.textContent ?? "",
    };
  });

test(
  "the Edit page exports in a panel over the deck, with native animations by default",
  { skip: !runBrowserE2e, timeout: 240_000 },
  async (t) => {
    const { page, base, id, downloads } = await withServer(t);
    // The session page keeps a live connection open, so wait for the panel's script, not for load.
    await page.goto(`${base}/deck/${id}/edit`, { waitUntil: "domcontentloaded" });
    // The Edit page's loading gate covers it until the deck has rendered.
    await page.waitForFunction(
      () => /** @type {any} */ (window).slidewrightExport && !document.body.classList.contains("layout-gate-active"),
    );
    const editUrl = page.url();
    await page.click("[data-export-menu] summary");
    await page.click('[data-export-menu] [data-export-format="pptx"]');
    await page.waitForFunction(
      () =>
        /done|error/.test(document.querySelector("[data-export-panel] .dx-result")?.getAttribute("data-state") ?? ""),
      { timeout: 180_000 },
    );
    const state = await panelState(page);
    assert.equal(state.result, "done", state.text);
    assert.equal(page.url(), editUrl, "the export ran without leaving the deck");
    assert.equal(state.open, true);
    assert.deepEqual(state.modes, [
      ["native", true],
      ["still", false],
      ["steps", false],
    ]);
    assert.match(state.text, /PowerPoint ready/);
    assert.match(
      state.text,
      /Native animations, still editable \(one click per step\):Slide 1: 2 clicks, Float In, Fade/,
    );
    assert.match(state.text, /Download again/);
    // Recent exports fill in from the deck's history, in the same panel.
    await page.waitForFunction(() =>
      /Exported PowerPoint/.test(document.querySelector(".dx-recent")?.textContent ?? ""),
    );

    // No animations is a choice; Escape closes the panel and the same panel opens again.
    await page.click('[data-export-panel] input[value="still"]');
    await page.click('[data-export-panel] [data-format="pptx"] button');
    await page.waitForFunction(
      () => /No animations: every slide is finished/.test(document.querySelector(".dx-result")?.textContent ?? ""),
      { timeout: 120_000 },
    );
    await page.keyboard.press("Escape");
    assert.equal((await panelState(page)).open, false);
    await page.click("[data-export-menu] summary");
    await page.click("[data-export-menu] [data-export-open]");
    const reopened = await panelState(page);
    assert.equal(reopened.open, true);
    assert.match(reopened.text, /No animations/, "the panel keeps its last result");
    assert.deepEqual(await downloads(2), ["Panel deck.pptx", "Panel deck.pptx"], "each export downloads its file");
  },
);

test(
  "an old Export page link opens the panel on the Edit page and starts nothing; a library card exports in place",
  { skip: !runBrowserE2e, timeout: 240_000 },
  async (t) => {
    const { page, base, id, downloads } = await withServer(t);
    await page.goto(`${base}/deck/${id}/export?format=gslides`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-export-panel]:not([hidden])");
    assert.match(page.url(), /\/session\/[0-9a-f]+$/, "the export parameter is gone from the address");
    const landed = await panelState(page);
    assert.equal(landed.open, true);
    assert.equal(landed.result, "", "a link never starts an export, least of all a Google upload");
    assert.equal(landed.focused, "Open in Google Slides", "the format the link named is ready to click");

    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => /** @type {any} */ (window).slidewrightExport);
    await page.waitForSelector(`[data-deck-id="${id}"] [data-export-menu] summary`);
    await page.click(`[data-deck-id="${id}"] [data-export-menu] summary`);
    await page.click(`[data-deck-id="${id}"] [data-export-menu] [data-export-format="pdf"]`);
    await page.waitForFunction(
      () => document.querySelector("[data-export-panel] .dx-result")?.getAttribute("data-state") === "done",
      { timeout: 120_000 },
    );
    assert.equal(new URL(page.url()).pathname, "/", "the library stays");
    assert.match((await panelState(page)).text, /PDF ready.*2 pages/s);
    assert.deepEqual(await downloads(1), ["Panel deck.pdf"], "the export downloads its file");
  },
);
