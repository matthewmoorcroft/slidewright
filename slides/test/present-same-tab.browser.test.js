/* global document, location, window, Element */
// Present opens in the same tab, with "Present on another screen" on hover, in a real headless
// Chrome (puppeteer, its own browser and its own server on a free port). Opt-in, like the other
// browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/present-same-tab.browser.test.js
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { launchBrowser } from "../src/browser.js";
import { PRESENT_WINDOW_ENV } from "../src/identity.js";
import { addDeck } from "../src/library.js";
import { deckIdFor } from "../src/present-app.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

const DECK = `<!DOCTYPE html><html><head><title>Same tab deck</title><style>
.slide { width: 1280px; height: 720px; position: relative; overflow: hidden; background: #fff; }
.speaker-notes { display: none; }
</style></head><body>
<div class="slide" id="slide-1" data-slide-index="1"><h1>One</h1><aside class="speaker-notes"><p>Notes for one</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2"><h1>Two</h1><aside class="speaker-notes"><p>Notes for two</p></aside></div>
<div class="slide" id="slide-3" data-slide-index="3"><h1>Three</h1></div>
</body></html>`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await wait(50);
  }
  return await check();
}

/** A server with one library deck, a headless Chrome, and a page on the deck's History page. */
/** @param {any} t @param {{ screens?: "two" | "none" }} [options] */
async function withDeckPage(t, { screens } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "present-same-tab-"));
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir);
  const deckDir = path.join(dir, "deck");
  mkdirSync(deckDir);
  writeFileSync(path.join(deckDir, "deck.html"), DECK);
  addDeck(deckDir, stateDir);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
    idleTimeoutMs: null,
    env: { ...process.env, [PRESENT_WINDOW_ENV]: "" },
  });
  const browser = await launchBrowser();
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const id = deckIdFor(deckDir);
  const base = `http://127.0.0.1:${server.port}`;
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.evaluateOnNewDocument((fake) => {
    // Fullscreen needs a real display; the presentation is the same without it.
    Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined, configurable: true });
    // Record where the page asks the window it opens to go.
    const scope = /** @type {any} */ (window);
    scope.__moves = [];
    const open = window.open.bind(window);
    window.open = (...args) => {
      const child = open(...args);
      if (child) {
        for (const name of ["moveTo", "resizeTo"]) {
          const original = child[name].bind(child);
          child[name] = (...rest) => {
            scope.__moves.push([name, ...rest]);
            return original(...rest);
          };
        }
      }
      return child;
    };
    if (fake === "none") {
      // A browser without the Window Management API.
      Object.defineProperty(window.screen, "isExtended", { value: undefined, configurable: true });
      scope.getScreenDetails = undefined;
    }
    if (fake === "two") {
      const here = { left: 0, top: 0, availLeft: 0, availTop: 0, availWidth: 1440, availHeight: 900 };
      const other = { left: 1440, top: 0, availLeft: 1440, availTop: 25, availWidth: 1920, availHeight: 1055 };
      Object.defineProperty(window.screen, "isExtended", { value: true, configurable: true });
      scope.getScreenDetails = async () => ({ currentScreen: here, screens: [here, other] });
    }
  }, screens);
  await page.goto(`${base}/deck/${id}/history`);
  await page.waitForSelector('a[data-app-nav="present"]');
  return { browser, page, base, id };
}

const menuShown = (page) =>
  page.evaluate(() => {
    const menu = /** @type {HTMLElement | null} */ (document.querySelector("[data-present-menu]"));
    return Boolean(menu && !menu.hidden);
  });

test(
  "a plain click on Present presents in the same tab, and Esc comes back to the page it left",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { browser, page, base, id } = await withDeckPage(t);
    const origin = page.url();
    assert.equal(origin, `${base}/deck/${id}/history`);

    await page.click('a[data-app-nav="present"]');
    await page.waitForFunction(() => location.pathname.startsWith("/present/"), { timeout: 10_000 });
    assert.equal(new URL(page.url()).pathname, `/present/${id}/`, "the same tab is now the presentation");
    assert.equal((await browser.pages()).length, 2, "no extra window or tab opened (the blank first tab aside)");

    // Keyboard navigation works in this mode, and the presenter view still opens with P.
    await page.waitForSelector(".slide.dp-current");
    const current = () => page.evaluate(() => document.querySelector(".slide.dp-current")?.id);
    assert.equal(await current(), "slide-1");
    await page.keyboard.press("ArrowRight");
    assert.equal(await until(async () => ((await current()) === "slide-2" ? "slide-2" : "")), "slide-2");
    assert.ok(await page.$("#dp-bar"), "the toolbar is there, with a visible way out");
    const labels = await page.$$eval("#dp-bar .dp-button", (buttons) => buttons.map((b) => b.textContent));
    assert.ok(labels.includes("Exit"), `the toolbar's way out is Exit: ${labels}`);
    await page.keyboard.press("p");
    const presenter = await browser.waitForTarget((target) => /view=presenter/.test(target.url()), { timeout: 10_000 });
    const presenterPage = await presenter.page();
    await presenterPage.waitForSelector(".dp-notes");
    assert.match(await presenterPage.$eval(".dp-notes", (node) => node.textContent), /Notes for two/);
    await presenterPage.close();

    // Esc leaves, back to the page the click came from.
    await page.bringToFront();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => location.pathname.endsWith("/history"), { timeout: 10_000 });
    assert.equal(page.url(), origin);
  },
);

test(
  "hovering or focusing Present offers Present on another screen, and a plain click does not open it",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { page } = await withDeckPage(t);
    assert.equal(await menuShown(page), false, "nothing extra shows until the pointer or focus arrives");

    await page.hover('a[data-app-nav="present"]');
    assert.ok(await until(() => menuShown(page)), "hover shows the second choice");
    assert.equal(await page.$eval("[data-present-screen]", (node) => node.textContent), "Present on another screen");
    await page.mouse.move(700, 600);
    assert.equal(await until(async () => !(await menuShown(page))), true, "it goes away when the pointer leaves");

    // Keyboard: focusing the link shows it, Tab reaches it, Escape closes it.
    await page.focus('a[data-app-nav="present"]');
    assert.ok(await until(() => menuShown(page)), "focus shows the second choice");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-present-screen")), true);
    await page.keyboard.press("Escape");
    assert.equal(await menuShown(page), false);
  },
);

test(
  "Present on another screen opens a new window on the other display and leaves the review tab alone",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { browser, page, base, id } = await withDeckPage(t, { screens: "two" });
    const origin = page.url();
    await page.hover('a[data-app-nav="present"]');
    await until(() => menuShown(page));
    const popup = browser.waitForTarget((target) => target.url().includes(`/present/${id}/`), { timeout: 10_000 });
    await page.click("[data-present-screen]");
    const target = await popup;
    assert.equal(new URL(target.url()).pathname, `/present/${id}/`);
    assert.equal(page.url(), origin, "the review tab stays where it was");
    assert.deepEqual(
      await page.evaluate(() => /** @type {any} */ (window).__moves),
      [
        ["moveTo", 1440, 25],
        ["resizeTo", 1920, 1055],
      ],
      "the window is placed on the other screen's available area",
    );

    // The new window presents the deck, keyboard included, and Esc closes it.
    const shown = await target.page();
    assert.ok(shown);
    await shown.waitForSelector(".slide.dp-current");
    await shown.keyboard.press("ArrowRight");
    assert.equal(
      await until(() => shown.evaluate(() => document.querySelector(".slide.dp-current")?.id === "slide-2")),
      true,
    );
    // The window closes under the key press, which is the point.
    await shown.keyboard.press("Escape").catch(() => {});
    assert.equal(await until(() => shown.isClosed()), true, "Esc closes the window opened for the presentation");
    assert.equal(page.url(), origin);
    assert.ok(base);
  },
);

test(
  "without Window Management, Present on another screen still opens a window the user can drag",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { browser, page, id } = await withDeckPage(t, { screens: "none" });
    await page.hover('a[data-app-nav="present"]');
    await until(() => menuShown(page));
    const popup = browser.waitForTarget((target) => target.url().includes(`/present/${id}/`), { timeout: 10_000 });
    await page.click("[data-present-screen]");
    await popup;
    assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__moves), []);
    assert.match(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[role="status"]'), (node) => node.textContent).join(" "),
      ),
      /Drag it/,
    );
  },
);

test(
  "with one screen, Present on another screen says so and still opens a window",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    // Headless Chrome reports a single screen (screen.isExtended is false).
    const { browser, page, id } = await withDeckPage(t);
    await page.hover('a[data-app-nav="present"]');
    await until(() => menuShown(page));
    const popup = browser.waitForTarget((target) => target.url().includes(`/present/${id}/`), { timeout: 10_000 });
    await page.click("[data-present-screen]");
    await popup;
    assert.match(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[role="status"]'), (node) => node.textContent).join(" "),
      ),
      /Only one screen/,
    );
  },
);
