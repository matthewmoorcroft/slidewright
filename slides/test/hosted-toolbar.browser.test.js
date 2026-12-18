/* global window, FocusEvent */
// The slide toolbar on the hosting app's Edit page, in a real headless Chrome against the real
// hosting server (callers named by the proxy header the browser is told to send). Opt-in:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/hosted-toolbar.browser.test.js
// Intent: the task's words: a person with CAN_EDIT gets the local toolbar on the hosted Edit page,
// each change is a version for everyone at once, a slide that changed since the page showed it is
// refused, Undo restores as a new version, and viewers stay view-only.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { launchBrowser } from "../src/browser.js";
import { materializeTheme } from "../src/deck-config.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { collectDeckFiles } from "../src/hosted/publish.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE = path.join(root, "examples/cleaner-air");
const MOTION_EXAMPLE = path.join(root, "examples/streaming-motion");
const DECK = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 40_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await wait(100);
  }
  return await check();
}

/**
 * The hosting server on a free port with `example` adopted, and a headless Chrome to open it as
 * a named person, as the page does.
 * @param {import("node:test").TestContext} t
 * @param {{ example: string, deck: string, offset: number }} deckRef
 */
async function start(t, { example, deck, offset }) {
  const store = createDeckStore(memoryFiles(), {});
  const folder = mkdtempSync(path.join(os.tmpdir(), "hosted-toolbar-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(example, folder, { recursive: true });
  materializeTheme(folder);
  writeFileSync(path.join(folder, "deck.html"), readFileSync(path.join(example, "deck.html"), "utf8"));
  await store.publish({
    caller: OWNER,
    id: deck,
    files: collectDeckFiles(folder).files,
    grants: [
      { principal: "anna@example.com", level: "CAN_EDIT" },
      { principal: "ben@example.com", level: "CAN_EDIT" },
      { principal: "viewer@example.com", level: "CAN_VIEW" },
    ],
    adopt: true,
  });
  const port = 21_000 + ((process.pid + offset) % 20_000);
  const app = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: [`http://127.0.0.1:${port}`],
    serverInfo: { name: "test-toolbar", version: "0" },
  });
  const server = await app.listen({ port });
  const browser = await launchBrowser();
  t.after(async () => {
    await browser.close();
    server.close();
  });
  // A page replaces its artifact frame when the deck changes, so a frame is looked up when used.
  const frameOf = (page) => page.frames().find((candidate) => candidate.url().includes("/artifact/"));
  const firstSlideOf = (page) =>
    frameOf(page)
      ?.$eval(".slide", (slide) => slide.getAttribute("data-slide-id"))
      .catch(() => null);
  // The page's own click handler needs a click, which a script's click inside the page evaluates as.
  const press = (page, selector) => frameOf(page).$eval(selector, (button) => button.click());
  const order = () => store.workingCopy(OWNER, deck).slides.map((slide) => slide.slide_id);
  const versions = () => store.listVersions(OWNER, deck).versions;
  const open = async (who, { holdPolling = false } = {}) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setExtraHTTPHeaders({ "x-forwarded-email": who });
    if (holdPolling) {
      // The page keeps showing the version it loaded, as a tab does between two polls.
      await page.setRequestInterception(true);
      page.on("request", (request) => (request.url().endsWith("/state") ? request.abort() : request.continue()));
    }
    await page.goto(`http://127.0.0.1:${port}/deck/${deck}/edit`, { waitUntil: "networkidle2" });
    const frame = await until(() => page.frames().find((candidate) => candidate.url().includes("/artifact/")));
    await frame.waitForSelector(".slide[data-slide-id]");
    return { page, frame };
  };
  return { store, open, frameOf, firstSlideOf, press, order, versions };
}

test(
  "an editor changes slides from the hosted toolbar as versions, a stale slide is refused, Undo restores, a viewer has no toolbar",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const { open, frameOf, firstSlideOf, press, order, versions } = await start(t, {
      example: EXAMPLE,
      deck: DECK,
      offset: 0,
    });
    const [first, second] = order();

    const viewer = await open("viewer@example.com");
    assert.equal(await viewer.frame.$(".ls-slide-tools"), null, "a viewer is offered no slide toolbar");

    const anna = await open("anna@example.com");
    const ben = await open("ben@example.com", { holdPolling: true });
    await anna.frame.waitForSelector(`.ls-slide-tools[data-for="${second}"]`);

    // Anna moves slide 2 up with the toolbar: one version, signed with her, live for the others.
    await press(anna.page, `.ls-slide-tools[data-for="${second}"] [data-ls-op="move-up"]`);
    await until(() => versions().length === 2);
    const [moved] = versions();
    assert.deepEqual([moved.author, moved.action, moved.note], ["anna@example.com", "toolbar", "slide 1: move up"]);
    assert.deepEqual(order().slice(0, 2), [second, first]);
    const viewerSeesIt = await until(async () => {
      const id = await firstSlideOf(viewer.page);
      return id === second ? id : null;
    }, 40_000); // a tab in the background polls a quarter as often: 16 seconds
    assert.equal(viewerSeesIt, second, "the viewer's page follows the change without a draft or a publish");

    // Anna's Undo is a restore: the version before her change comes back as a new version.
    const undoButton = "#ls-last-edit:not([hidden]) [data-ls-op='undo']";
    assert.ok(
      await until(() =>
        frameOf(anna.page)
          ?.$(undoButton)
          .catch(() => null),
      ),
      "Undo is offered for her latest change",
    );
    await press(anna.page, undoButton);
    await until(() => versions().length === 3);
    assert.deepEqual(order().slice(0, 2), [first, second]);
    assert.deepEqual(
      [versions()[0].action, versions()[0].author, versions()[0].restored_from],
      ["restore", "anna@example.com", 1],
    );

    // Ben's page still shows the deck as of version 1. His change to slide 2 is a different slide
    // from the one Anna moved and restored, whose content never changed, so it saves; a second
    // change to the same slide from the same stale page is refused, not applied over his own.
    const skipSecond = `.ls-slide-tools[data-for="${second}"] [data-ls-op="skip"]`;
    const statusOf = async (page, settled) =>
      until(async () => {
        const text = await frameOf(page)
          .$eval("#ls-review-status", (status) => (status.hidden ? "" : status.textContent))
          .catch(() => "");
        return text.startsWith(settled) ? text : "";
      });
    await press(ben.page, skipSecond);
    assert.match(await statusOf(ben.page, "Saved"), /^Saved: slide \d: skip when presenting/);
    assert.equal(versions().length, 4);
    assert.deepEqual([versions()[0].author, versions()[0].action], ["ben@example.com", "toolbar"]);
    await press(ben.page, skipSecond);
    assert.match(await statusOf(ben.page, "Not changed"), /^Not changed: /);
    assert.equal(versions().length, 4, "a slide changed since the page showed it is refused");
  },
);

test(
  "an editor's motion presses on a slide and on the deck are versions, and the reloaded page shows them pressed",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { store, open, frameOf, press, versions } = await start(t, {
      example: MOTION_EXAMPLE,
      deck: "streaming-motion-1234abcd",
      offset: 1,
    });
    const anna = await open("anna@example.com");
    const moving = await anna.frame.$eval(".slide[data-slide-id]", (first) => first.getAttribute("data-slide-id"));
    const withSteps = await anna.frame.$eval('.ls-slide-tools [data-ls-op="play"]:not([disabled])', (button) =>
      button.closest(".ls-slide-tools").getAttribute("data-for"),
    );
    assert.ok(moving && withSteps, "the deck has a slide with a build, so its motion buttons are live");

    // The page sets a pressed button itself as soon as its change is answered, so the reload is
    // told by a mark on the old document: a button read after the mark is gone is the new page's.
    const reloaded = async (action, selector) => {
      await frameOf(anna.page).evaluate(() => {
        /** @type {any} */ (window).oldDocument = true;
      });
      await action();
      return until(async () => {
        const frame = frameOf(anna.page);
        const old = await frame?.evaluate(() => /** @type {any} */ (window).oldDocument === true).catch(() => true);
        if (old !== false) return null;
        return frame.$eval(selector, (button) => button.getAttribute("aria-pressed")).catch(() => null);
      });
    };
    const caller = { principal: "anna@example.com" };
    const deckId = "streaming-motion-1234abcd";

    // A slide's Off is one version that sets the slide's own setting; the new page shows it pressed.
    const offButton = `.ls-slide-tools[data-for="${withSteps}"] [data-ls-op="play"][data-play="still"]`;
    assert.equal(await anna.frame.$eval(offButton, (button) => button.getAttribute("aria-pressed")), "false");
    const slidePressed = await reloaded(async () => {
      await press(anna.page, offButton);
      await until(() => versions().length === 2);
    }, offButton);
    assert.deepEqual([versions()[0].author, versions()[0].action], ["anna@example.com", "toolbar"]);
    const stored = cheerio.load(store.workingCopy(caller, deckId).html);
    assert.equal(stored(`.slide[data-slide-id="${withSteps}"]`).attr("data-play"), "still");
    assert.equal(slidePressed, "true", "the reloaded page shows the slide's Off pressed");

    // The deck's switch is deck.json's motion.enabled, written as one version.
    const deckOff = '#ls-deck-motion [data-ls-op="deck-motion"][data-enabled="false"]';
    assert.equal(await frameOf(anna.page).$eval(deckOff, (button) => button.getAttribute("aria-pressed")), "false");
    const deckPressed = await reloaded(async () => {
      await press(anna.page, deckOff);
      await until(() => versions().length === 3);
    }, deckOff);
    const config = JSON.parse((await store.readFile(caller, deckId, "deck.json")).toString("utf8"));
    assert.equal(config.motion.enabled, false);
    assert.equal(deckPressed, "true", "the reloaded page shows Deck motion Off pressed");
  },
);

test(
  "an editor's typed text is kept when someone else saves a version: the page waits for Done editing, then catches up",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const { store, open, frameOf, press, order, versions } = await start(t, {
      example: EXAMPLE,
      deck: DECK,
      offset: 2,
    });
    const [first, second] = order();
    const anna = await open("anna@example.com");
    const ben = await open("ben@example.com");
    const note = () => anna.page.$eval("#hostedNote", (element) => element.textContent);
    const markOldDocument = () =>
      frameOf(anna.page).evaluate(() => {
        /** @type {any} */ (window).oldDocument = true;
      });
    const isOld = () => frameOf(anna.page)?.evaluate(() => /** @type {any} */ (window).oldDocument === true);
    const editText = `.ls-slide-tools[data-for="${first}"] [data-ls-op="edit-text"]`;
    // Types into the first text of a slide: change it, then enter and leave it.
    const type = (words) =>
      frameOf(anna.page).$eval(
        `.slide[data-slide-id="${first}"] [data-node-id]:not(:has(*))`,
        (node, text) => {
          const element = /** @type {HTMLElement} */ (node);
          element.textContent = text;
          // A headless page may not hold focus, so the focus events the page listens for are sent.
          element.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        },
        words,
      );

    // Anna is typing when Ben moves another slide: her page says so and keeps her words.
    await press(anna.page, editText);
    await type("Typed by Anna");
    await markOldDocument();
    await press(ben.page, `.ls-slide-tools[data-for="${second}"] [data-ls-op="move-up"]`);
    await until(() => versions().length === 2);
    assert.match(
      await until(async () => ((await note()).includes("Done editing") ? await note() : "")),
      /Someone changed/,
    );
    assert.equal(await isOld(), true, "her page did not reload under her");
    assert.equal(
      await frameOf(anna.page).$eval(
        `.slide[data-slide-id="${first}"] [data-node-id]:not(:has(*))`,
        (node) => node.textContent,
      ),
      "Typed by Anna",
    );

    // Done editing saves her text (her slide did not change) and the page catches up with Ben's move.
    await press(anna.page, editText);
    await until(() => versions().length === 3);
    assert.deepEqual([versions()[0].author, versions()[0].action], ["anna@example.com", "toolbar"]);
    assert.match(store.workingCopy({ principal: "anna@example.com" }, DECK).html, /Typed by Anna/);
    const caughtUp = await until(async () => {
      const id = await frameOf(anna.page)
        ?.$eval(".slide", (slide) => slide.getAttribute("data-slide-id"))
        .catch(() => null);
      return id === second ? id : null;
    });
    assert.equal(caughtUp, second, "the page shows Ben's move once her text is saved");

    // When the slide she typed in changed too, her save is refused: the page keeps her words
    // in view until she chooses to refresh.
    const hashOf = (page) =>
      frameOf(page)
        ?.$eval(`.slide[data-slide-id="${first}"]`, (slide) => slide.getAttribute("data-ls-hash"))
        .catch(() => null);
    const annaHash = await until(() => hashOf(anna.page));
    await until(async () => (await hashOf(ben.page)) === annaHash, 40_000);
    await press(anna.page, editText);
    await type("Second try");
    await markOldDocument();
    await press(ben.page, `.ls-slide-tools[data-for="${first}"] [data-ls-op="skip"]`);
    await until(() => versions().length === 4);
    // Her page has seen Ben's version, so its note can say the deck changed.
    await until(async () => ((await note()).includes("Done editing") ? "seen" : ""));
    await press(anna.page, editText);
    assert.match(
      await until(async () => ((await note()).includes("not saved") ? await note() : "")),
      /The deck changed, and your text edit was not saved/,
    );
    assert.equal(await isOld(), true, "the page still shows her refused words");
    assert.equal(versions().length, 4, "a refused text edit saves nothing");
    await anna.page.$eval("#hostedNote button", (button) => button.click());
    assert.equal(
      await until(async () => ((await isOld()) === false ? "reloaded" : "")),
      "reloaded",
      "Refresh brings the current deck",
    );
  },
);
