/* global document, window */
// The hosting app's Edit page in a real headless Chrome (puppeteer, its own hosting server on a
// free port, callers named by the proxy header the browser is told to send). Opt-in, like the other
// browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/hosted-edit.browser.test.js
// Intent: the task's words ("annotating any element posts a shared comment, signed and anchored to
// slide and element; the Conversation panel shows everyone's comments with author, time, replies
// and resolve (resolve needs edit level); the page follows each new deck version; the page makes
// no edits of its own").
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const SAMPLE = readFileSync(path.join(EXAMPLE, "deck.html"), "utf8");
const DECK = "cleaner-air-1234abcd";
const OWNER = { principal: "owner@example.com" };

const threads = (page) => page.$$eval("#chatLog .hosted-thread", (nodes) => nodes.length);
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
  "a viewer annotates an element, an editor sees the comment and resolves it, and the page follows a new version",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const store = createDeckStore(memoryFiles(), {});
    // The deck as `deck publish` sends it, theme folder included, so the page is styled as it is locally.
    const folder = mkdtempSync(path.join(os.tmpdir(), "hosted-edit-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    cpSync(EXAMPLE, folder, { recursive: true });
    materializeTheme(folder);
    const files = (html) => {
      writeFileSync(path.join(folder, "deck.html"), html);
      return collectDeckFiles(folder).files;
    };
    await store.publish({
      caller: OWNER,
      id: DECK,
      files: files(SAMPLE),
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

    const viewer = await open("viewer@example.com");
    const frame = await until(() => viewer.frames().find((candidate) => candidate.url().includes("/artifact/")));
    await frame.waitForSelector("h1");
    // A script in the deck posts what the card posts, with no click of the person's behind it.
    // Puppeteer runs `evaluate` as a user gesture, which opens the few seconds in which a script could
    // ride it, so the script waits those out first.
    await frame.evaluate(() => {
      setTimeout(() => {
        const lavish = /** @type {any} */ (window).lavish;
        lavish.queuePrompt("Posted by the deck itself", { selector: "div#slide-1 > h1", tag: "h1", text: "Title" });
        lavish.sendQueuedPrompts();
      }, 6500);
    });
    await wait(8000);
    assert.equal(
      store.listComments(OWNER, { deck: DECK, status: "all", all: true }).matching,
      0,
      "a deck script cannot post a comment as the viewer",
    );
    assert.equal(await viewer.$eval("#queuedLog", (log) => log.children.length), 0, "nor leave a note queued");

    await frame.click("h1");
    await frame.waitForSelector("pierce/.lavish-annotation-card textarea");
    await frame.type("pierce/.lavish-annotation-card textarea", "Shorten the title");
    // Hosted comments are text only: the card offers no image control, so none can be refused later.
    const attachRowHidden = await frame.$eval("pierce/.lavish-attach-row", (row) => row.hidden);
    assert.equal(attachRowHidden, true, "the annotation card offers no Attach image");
    // The card's own button is the whole act: it says so, and there is no Send step after it.
    assert.equal(await frame.$eval("pierce/.lavish-send", (button) => button.textContent), "Comment");
    assert.equal(await viewer.$eval("#sendActions", (actions) => actions.hidden), true, "nothing waits to be sent");

    await frame.click("pierce/.lavish-send");

    const comment = await until(() => store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments[0]);
    assert.equal(comment.author, "viewer@example.com");
    assert.equal(comment.element.selector, "div#slide-1 > h1");

    const editor = await open("editor@example.com");
    const thread = await until(() => editor.$("#chatLog .hosted-thread"));
    assert.ok(thread, "the editor sees the viewer's comment");
    const texts = await editor.$$eval("#chatLog .hosted-thread", (nodes) => nodes.map((node) => node.textContent));
    assert.match(texts[0], /viewer@example\.com/);
    assert.match(texts[0], /Shorten the title/);
    const viewerActions = await viewer.$$eval("#chatLog .hosted-action", (nodes) =>
      nodes.map((node) => node.textContent),
    );
    assert.ok(!viewerActions.includes("Resolve"), "a viewer is not offered Resolve");
    assert.ok(
      (await editor.$$eval("#chatLog .hosted-action", (nodes) => nodes.map((n) => n.textContent))).includes("Resolve"),
    );

    // A reply is saved and its form closes and empties, so the sent words do not come back as a draft.
    await viewer.bringToFront();
    await viewer.evaluate(() => {
      for (const button of document.querySelectorAll("#chatLog .hosted-action")) {
        if (button.textContent === "Reply") /** @type {HTMLElement} */ (button).click();
      }
    });
    await viewer.type("#chatLog .hosted-reply-form:not([hidden]) textarea", "It wraps");
    // A comment arriving while a reply is typed redraws the panel; the reply box must keep its
    // focus and caret, so the person types on.
    await store.addComment({
      caller: { principal: "editor@example.com" },
      deck: DECK,
      slide: "30d1c167",
      text: "Also check the date",
    });
    assert.ok(await until(async () => (await threads(viewer)) === 2, 15_000), "the new comment reaches the open page");
    assert.equal(
      await viewer.evaluate(() => document.activeElement?.closest(".hosted-reply-form") !== null),
      true,
      "the reply box keeps the focus",
    );
    await viewer.keyboard.type(" on two lines");
    await viewer.click("#chatLog .hosted-reply-form:not([hidden]) button[type=submit]");
    await until(
      () => store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments[0].replies.length === 1,
    );
    assert.equal(
      store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments[0].replies[0].text,
      "It wraps on two lines",
    );
    await wait(1000);
    assert.equal(
      await viewer.$$eval("#chatLog .hosted-reply-form:not([hidden])", (forms) => forms.length),
      0,
      "the reply form closes once the reply is saved",
    );
    assert.equal(await viewer.$eval("#chatLog .hosted-reply-form textarea", (area) => area.value), "");

    // An agent takes the comment up over MCP: the page names whose agent has it, and the comment is
    // still unresolved, so the editor is offered Resolve, not Reopen. The editor's page sat in a
    // background tab, whose slower poll may already be scheduled, hence the longer wait.
    // The comment is for the owner's agent, so the editor's agent takes it only once the owner hands it on.
    await store.assignComment({
      caller: OWNER,
      deck: DECK,
      comment_id: comment.comment_id,
      to: "@editor@example.com",
      forWhom: "agent",
    });
    await store.claimComment({
      caller: { principal: "editor@example.com" },
      deck: DECK,
      comment_id: comment.comment_id,
      agent: "Claude Code",
    });
    await editor.bringToFront();
    const claimedText = await until(
      () =>
        editor
          .$eval("#chatLog .hosted-thread", (node) =>
            node.textContent.includes("Taken up by") ? node.textContent : "",
          )
          .catch(() => ""),
      30_000,
    );
    assert.match(claimedText, /Taken up by editor@example\.com's agent \(Claude Code\)/);
    assert.equal(await editor.$eval("#chatLog .hosted-status", (node) => node.textContent), "claimed");
    const claimedActions = await editor.$$eval("#chatLog .hosted-action", (nodes) => nodes.map((n) => n.textContent));
    assert.ok(claimedActions.includes("Resolve") && !claimedActions.includes("Reopen"), claimedActions.join(", "));
    // The viewer sees the claim too. Its page sat in a background tab, which polls a quarter as
    // often, so it comes to the front and is given that longer wait once.
    await viewer.bringToFront();
    assert.ok(
      await until(
        () =>
          viewer
            .$eval("#chatLog .hosted-thread", (node) => node.textContent.includes("Taken up by"))
            .catch(() => false),
        30_000,
      ),
      "the viewer's page shows whose agent took the comment up",
    );

    await editor.evaluate(() => {
      for (const button of document.querySelectorAll("#chatLog .hosted-action")) {
        if (button.textContent === "Resolve") /** @type {HTMLElement} */ (button).click();
      }
    });
    await until(
      () => store.listComments(OWNER, { deck: DECK, status: "all", all: true }).comments[0].status === "resolved",
    );
    // The viewer's open page picks the resolution up without a reload. A page in a background tab
    // polls a quarter as often, and a poll it scheduled there still runs late, so the viewer comes
    // to the front first and gets that longer wait.
    await viewer.bringToFront();
    assert.ok(
      await until(
        () => viewer.$eval("#chatLog .hosted-status", (node) => node.textContent === "resolved").catch(() => false),
        30_000,
      ),
    );

    // A new version: the page reloads its frame on its own.
    const before = await viewer.$eval("#artifact", (node) => node.getAttribute("src"));
    await store.change({
      caller: OWNER,
      deck: DECK,
      action: "edit",
      note: "Faster title",
      produce: () => ({ html: SAMPLE.replace("Cleaner air, <span>sooner</span>", "Cleaner air, faster") }),
    });
    assert.ok(
      await until(async () => {
        const inner = viewer.frames().find((candidate) => candidate.url().includes("/artifact/"));
        return inner
          ? // The frame reloads while this polls, and an evaluate that lands mid-navigation throws.
            (await inner.evaluate(() => document.querySelector("h1")?.textContent ?? "").catch(() => "")) ===
              "Cleaner air, faster"
          : false;
      }, 15_000),
      `the frame moved off ${before} to version 2`,
    );

    // The page offers no edit: no instant-edit script was wired into the review document.
    const offered = await viewer
      .frames()
      .find((candidate) => candidate.url().includes("/artifact/"))
      .evaluate(() => document.querySelectorAll("[data-lavish-action], [contenteditable]").length);
    assert.equal(offered, 0);
  },
);
