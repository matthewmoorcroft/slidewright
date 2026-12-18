/* global document */
// The hosting app's Edit page measuring a real deck in a real headless Chrome, and an agent reading
// what it found through check_deck. The app runs no browser of its own: the findings below come
// from the editor's page. Opt-in, like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/hosted-layout.browser.test.js
// Intent: the task's words ("the hosting app accepts the Edit page's layout reports, shows the
// same layout warnings as the local page, and check_deck returns the newest browser-measured
// findings beside its lint; the app runs no Chrome for this").
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { launchBrowser } from "../src/browser.js";
import { materializeTheme } from "../src/deck-config.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { lintHostedDeck, writeSlideProducer } from "../src/hosted/edits.js";
import { collectDeckFiles } from "../src/hosted/publish.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE = path.join(root, "examples/cleaner-air");
const DECK = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };
const EDITOR = { principal: "editor@example.com" };
const BROKEN_SLIDE = "5e7e909a";
// Pictures for the pull request: set to a folder to keep them.
const PICTURES = process.env.HOSTED_LAYOUT_PICTURES;

// The agenda slide with a note forced into a box too short for it, so its last line is cut off:
// the same kind of break the local audit's clipping fixture holds.
const CLIPPED_NOTE =
  '<p id="release-note" style="margin:0;width:260px;height:42px;overflow:hidden;line-height:24px">This important release note is deliberately forced into a box that is too short, so its final lines are invisible to the person reading the slide.</p>';
const withClippedNote = (html) => html.replace('<div class="agenda fill">', `${CLIPPED_NOTE}<div class="agenda fill">`);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await wait(150);
  }
  return await check();
}

test(
  "an editor's open Edit page measures a clipped slide, check_deck returns the finding, and the fix clears it",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const store = createDeckStore(memoryFiles(), {});
    const folder = mkdtempSync(path.join(os.tmpdir(), "hosted-layout-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    cpSync(EXAMPLE, folder, { recursive: true });
    materializeTheme(folder);
    writeFileSync(
      path.join(folder, "deck.html"),
      withClippedNote(readFileSync(path.join(EXAMPLE, "deck.html"), "utf8")),
    );
    await store.publish({
      caller: OWNER,
      id: DECK,
      files: collectDeckFiles(folder).files,
      adopt: true,
      grants: [
        { principal: "viewer@example.com", level: "CAN_VIEW" },
        { principal: "editor@example.com", level: "CAN_EDIT" },
      ],
    });

    const port = 20_000 + (process.pid % 20_000);
    const app = createHostedServer({
      store,
      identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
      allowedOrigins: [`http://127.0.0.1:${port}`],
      serverInfo: { name: "test-layout", version: "0" },
    });
    const server = await app.listen({ port });
    const browser = await launchBrowser();
    t.after(async () => {
      await browser.close();
      server.close();
    });
    const open = async (who) => {
      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      await page.setExtraHTTPHeaders({ "x-forwarded-email": who });
      await page.goto(`http://127.0.0.1:${port}/deck/${DECK}/edit`, { waitUntil: "networkidle2" });
      return page;
    };
    const badge = (page) =>
      page.evaluate(() => ({
        hidden: /** @type {HTMLElement} */ (document.getElementById("warningsWrap")).hidden,
        count: document.getElementById("warningsCount")?.textContent,
      }));
    const picture = async (page, name) => {
      if (!PICTURES) return;
      mkdirSync(PICTURES, { recursive: true });
      await page.screenshot({ path: path.join(PICTURES, name) });
    };
    const check = () => lintHostedDeck(store.workingCopy(EDITOR, DECK));

    // Nobody has opened the page: the agent is told so, not given a clean bill.
    const before = await check();
    assert.equal(before.layout_checked, false);
    assert.match(before.layout_note, /Edit page in a browser/);

    // A viewer's page shows nothing yet and reports nothing: the app keeps measurements only from editors.
    const viewer = await open("viewer@example.com");
    await wait(4000);
    assert.equal((await check()).layout_checked, false, "a viewer's page does not report");

    const editor = await open("editor@example.com");
    await until(async () => !(await badge(editor)).hidden);
    assert.deepEqual(await badge(editor), { hidden: false, count: "1" });
    await editor.click("#warningsButton");
    await editor.waitForSelector("#warningsList .warning-row");
    const rows = await editor.$$eval("#warningsList .warning-row", (nodes) => nodes.map((node) => node.textContent));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /Text cut off by its container/);
    assert.match(rows[0], /release-note/);
    await picture(editor, "editor-warning-drawer.png");

    const found = await check();
    assert.equal(found.layout_checked, true);
    assert.equal(found.layout.version, 1);
    assert.equal(found.layout.warnings.length, 1);
    assert.match(found.layout.warnings[0].selector, /release-note/);
    assert.equal(found.layout.warnings[0].rule, "clipped-text");

    // The viewer's page follows the app's stamp and shows the same warning, without the editor's controls.
    await viewer.bringToFront();
    await until(async () => !(await badge(viewer)).hidden, 12_000);
    assert.deepEqual(await badge(viewer), { hidden: false, count: "1" });
    await viewer.click("#warningsButton");
    await viewer.waitForSelector("#warningsList .warning-row");
    assert.equal(await viewer.$eval(".warnings-foot", (node) => /** @type {HTMLElement} */ (node).hidden), true);
    assert.equal(await viewer.$eval(".warnings-toolbar", (node) => /** @type {HTMLElement} */ (node).hidden), true);
    assert.equal(
      await viewer.$$eval("#warningsList .warning-action", (nodes) =>
        nodes.map((n) => n.textContent).includes("Dismiss"),
      ),
      false,
    );
    await picture(viewer, "viewer-warning-drawer.png");

    // Queueing asks the deck's agents for a fix: check_deck says so.
    await editor.bringToFront();
    await editor.click("#warningsSelectAll");
    await editor.click("#warningsQueueButton");
    const requested = await until(async () => (await check()).layout.warnings[0]?.repair_requested);
    assert.equal(requested, true);

    // An agent fixes the slide; the editor's open page measures the new version and clears the warning.
    const [, slide] = store.workingCopy(OWNER, DECK).slides;
    assert.equal(slide.slide_id, BROKEN_SLIDE);
    await store.change({
      caller: OWNER,
      deck: DECK,
      action: "write_slide",
      touches: [slide.slide_id],
      base: { [slide.slide_id]: slide.hash },
      note: "Give the release note room",
      produce: writeSlideProducer({ slide: slide.slide_id, html: slide.html.replace(CLIPPED_NOTE, "") }),
    });
    const cleared = await until(async () => {
      const report = await check();
      return report.layout_checked && report.layout.warnings.length === 0 ? report : null;
    }, 30_000);
    assert.ok(cleared, "the editor's page measured version 2 and found nothing");
    assert.equal(cleared.layout.version, 2);
    assert.equal(store.layoutWarnings(OWNER, DECK).warnings[0].status, "resolved");
    await until(async () => (await badge(editor)).hidden, 12_000);
    assert.equal((await badge(editor)).hidden, true);
    await picture(editor, "editor-after-fix.png");
  },
);
