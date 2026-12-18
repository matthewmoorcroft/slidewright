/* global document */
// The hosting app's annotation card and Conversation panel for addressing, in a real headless
// Chrome. Opt-in like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/hosted-addressing.browser.test.js
// Intent: the task's words ("the annotation card has a To field with @name suggestions from the
// deck's grants; Give to my agent hands a comment to your own agent; hand a comment off by @name").
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { launchBrowser } from "../src/browser.js";
import { materializeTheme } from "../src/deck-config.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { collectDeckFiles } from "../src/hosted/publish.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE = path.join(root, "examples/cleaner-air");
const DECK = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };
const SHOTS = process.env.ADDRESSING_SHOTS;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await wait(100);
  }
  return await check();
}

test(
  "a comment is addressed from the card's To field, shown on its thread, and handed to the editor's own agent",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const store = createDeckStore(memoryFiles(), {});
    const folder = mkdtempSync(path.join(os.tmpdir(), "hosted-addressing-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    cpSync(EXAMPLE, folder, { recursive: true });
    materializeTheme(folder);
    await store.publish({
      caller: OWNER,
      id: DECK,
      files: collectDeckFiles(folder).files,
      grants: [
        { principal: "editor@example.com", level: "CAN_EDIT" },
        { principal: "viewer@example.com", level: "CAN_VIEW" },
      ],
    });
    const port = 20_000 + ((process.pid + 7) % 20_000);
    const app = createHostedServer({
      store,
      identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
      allowedOrigins: [`http://127.0.0.1:${port}`],
      serverInfo: { name: "test-review", version: "0" },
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
    const shot = async (page, name) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, name) });
    };

    // The owner writes a comment for the editor, to read.
    const owner = await open(OWNER.principal);
    const frame = await until(() => owner.frames().find((candidate) => candidate.url().includes("/artifact/")));
    await frame.waitForSelector("h1");
    await frame.click("h1");
    await frame.waitForSelector("pierce/.lavish-annotation-card textarea");
    await frame.type("pierce/.lavish-annotation-card textarea", "Shorten the title");
    const suggestions = await frame.$$eval("pierce/#lavish-to-people option", (nodes) =>
      nodes.map((node) => /** @type {HTMLOptionElement} */ (node).value),
    );
    assert.deepEqual(suggestions, ["nobody", "@owner@example.com", "@editor@example.com", "@viewer@example.com"]);
    assert.equal(
      await frame.$eval("pierce/.lavish-to", (input) => input.placeholder),
      "your agent (default)",
      "an editor's blank To goes to their own agent",
    );
    assert.equal(await frame.$eval("pierce/.lavish-for", (select) => select.disabled), true, "no one named yet");
    await frame.click("pierce/.lavish-to");
    await owner.keyboard.type("@editor@example.com");
    assert.equal(await frame.$eval("pierce/.lavish-for", (select) => select.disabled), false);
    await frame.select("pierce/.lavish-for", "person");
    await shot(owner, "card-to-field.png");
    await frame.click("pierce/.lavish-send");

    const comment = await until(() => store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments[0]);
    assert.deepEqual(comment.to, { person: "editor@example.com", for: "person" });

    // The editor sees who it is for and takes it to their own agent.
    const editor = await open("editor@example.com");
    await until(() => editor.$("#chatLog .hosted-thread"));
    assert.match(
      await editor.$eval("#chatLog .hosted-to", (node) => node.textContent ?? ""),
      /for editor@example\.com/,
    );
    await shot(editor, "thread-for-me.png");
    await editor.evaluate(() => {
      for (const button of document.querySelectorAll("#chatLog .hosted-action")) {
        if (button.textContent === "Give to my agent") /** @type {HTMLElement} */ (button).click();
      }
    });
    await until(
      () => store.listComments({ principal: "editor@example.com" }, { deck: DECK }).comments[0]?.to?.for === "agent",
    );
    await until(async () => /agent/.test(await editor.$eval("#chatLog .hosted-to", (node) => node.textContent ?? "")));
    await shot(editor, "thread-given.png");

    // Handing it on from the thread's form sends it to the named person's agent.
    await editor.evaluate(() => {
      for (const button of document.querySelectorAll("#chatLog .hosted-action")) {
        if (button.textContent === "Hand on") /** @type {HTMLElement} */ (button).click();
      }
    });
    await editor.type("#chatLog .hosted-assign-form input", "@owner@example.com");
    await shot(editor, "thread-hand-on.png");
    await editor.click("#chatLog .hosted-assign-form button[type=submit]");
    await until(() => store.listComments(OWNER, { deck: DECK }).comments.length === 1);
    assert.deepEqual(store.listComments(OWNER, { deck: DECK }).comments[0].to, {
      person: "owner@example.com",
      for: "agent",
    });

    // A viewer cannot edit, so their blank To reaches the owner's agent, and the card says so.
    const viewer = await open("viewer@example.com");
    const viewerFrame = await until(() => viewer.frames().find((candidate) => candidate.url().includes("/artifact/")));
    await viewerFrame.waitForSelector("h1");
    await viewerFrame.click("h1");
    await viewerFrame.waitForSelector("pierce/.lavish-to");
    assert.equal(
      await viewerFrame.$eval("pierce/.lavish-to", (input) => input.placeholder),
      "the owner's agent (default)",
    );

    // A resolved comment shows the version its fix made.
    const [handed] = store.listComments(OWNER, { deck: DECK }).comments;
    await store.resolveComment({ caller: OWNER, deck: DECK, comment_id: handed.comment_id, version: 1 });
    const reloaded = await open(OWNER.principal);
    const note = await until(() => reloaded.$eval("#chatLog .hosted-note", (node) => node.textContent).catch(() => ""));
    assert.match(note, /Resolved by owner@example\.com .*, fixed in version 1/);
  },
);
