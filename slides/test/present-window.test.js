// Presenting in a window of its own: the setting, finding a Chromium browser, the server route that
// opens the app window, and the heartbeat that keeps the server up while a presentation is open.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { appBarStartHtml } from "../src/app-nav.js";
import { PRESENT_BROWSER_ENV, PRESENT_WINDOW_ENV } from "../src/identity.js";
import { addDeck } from "../src/library.js";
import { deckIdFor } from "../src/present-app.js";
import {
  appWindowArgs,
  findAppBrowser,
  openPresentWindow,
  PRESENT_PROFILE_DIR,
  presentWindowMode,
  runPresentWindow,
  savePresentWindowMode,
} from "../src/present-window.js";

const DECK = `<!DOCTYPE html><html><head><title>Window deck</title></head><body>
<div class="slide" id="slide-1" data-slide-index="1"><h1>One</h1></div>
<div class="slide" id="slide-2" data-slide-index="2" data-skip><h1>Two</h1></div>
<div class="slide" id="slide-3" data-slide-index="3"><h1>Three</h1></div>
</body></html>`;

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), "present-window-"));
}

// A stand-in browser: records the arguments it was started with, one line each. Windows starts
// only a real executable without a shell, so there the stand-in is Node itself, which starts and
// then refuses the browser's flags: the route still starts a process, but nothing is recorded.
function fakeBrowser(dir) {
  const record = path.join(dir, "browser-args.txt");
  if (process.platform === "win32") return { file: process.execPath, record, records: false };
  const file = path.join(dir, "fake-browser.sh");
  writeFileSync(file, `#!/bin/sh\nfor arg in "$@"; do echo "$arg"; done > '${record}'\n`);
  chmodSync(file, 0o755);
  return { file, record, records: true };
}

async function waitFor(check, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

test("presentWindowMode: the variable, then the saved setting, then the same tab", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(presentWindowMode(dir, {}), { mode: "tab", source: "default" });
    savePresentWindowMode(dir, "app");
    assert.deepEqual(presentWindowMode(dir, {}), { mode: "app", source: "setting" });
    assert.deepEqual(presentWindowMode(dir, { [PRESENT_WINDOW_ENV]: "TAB" }), { mode: "tab", source: "env" });
    assert.deepEqual(presentWindowMode(dir, { [PRESENT_WINDOW_ENV]: "nonsense" }), { mode: "app", source: "setting" });
    // Saving keeps any other setting in the file.
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ other: 1, presentWindow: "tab" }));
    savePresentWindowMode(dir, "app");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")), {
      other: 1,
      presentWindow: "app",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runPresentWindow shows and saves the mode, and refuses an unknown one", async () => {
  const dir = await tempDir();
  try {
    const env = { [PRESENT_BROWSER_ENV]: "/no/such/browser" };
    const shown = runPresentWindow([], { stateDir: dir, env });
    assert.equal(shown.present_window, "tab", "Present opens in the same tab unless the user chose app");
    assert.equal(shown.source, "default");
    assert.match(shown.help.join("\n"), /same tab/);
    assert.match(shown.help.join("\n"), /Present on another screen/);
    const app = runPresentWindow(["app"], { stateDir: dir, env });
    assert.equal(app.present_window, "app");
    assert.equal(app.browser, "none");
    assert.match(app.help.join("\n"), /opens in the same tab/);
    assert.equal(runPresentWindow(["tab"], { stateDir: dir, env }).present_window, "tab");
    assert.equal(presentWindowMode(dir, {}).mode, "tab");
    assert.throws(() => runPresentWindow(["window"], { stateDir: dir, env }), /Unknown present-window mode/);
    const overridden = runPresentWindow(["app"], { stateDir: dir, env: { ...env, [PRESENT_WINDOW_ENV]: "tab" } });
    assert.equal(overridden.present_window, "tab");
    assert.match(overridden.help.join("\n"), /wins over the saved setting/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("findAppBrowser prefers the chosen binary, then an installed Chrome, and reports none", () => {
  const present = new Set(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium"]);
  const exists = (file) => present.has(file);
  assert.equal(
    findAppBrowser({ env: {}, platform: "darwin", exists }),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
  assert.equal(
    findAppBrowser({ env: { PATH: "/usr/local/bin:/usr/bin" }, platform: "linux", exists }),
    "/usr/bin/chromium",
  );
  assert.equal(
    findAppBrowser({ env: { [PRESENT_BROWSER_ENV]: "/usr/bin/chromium" }, platform: "darwin", exists }),
    "/usr/bin/chromium",
  );
  assert.equal(findAppBrowser({ env: { [PRESENT_BROWSER_ENV]: "/missing" }, platform: "darwin", exists }), null);
  assert.equal(findAppBrowser({ env: {}, platform: "linux", exists: () => false }), null);
});

test("openPresentWindow starts an app window in its own profile, or says to open a tab", async () => {
  const dir = await tempDir();
  try {
    const args = appWindowArgs("http://127.0.0.1:1/present/x/#3", path.join(dir, PRESENT_PROFILE_DIR));
    assert.equal(args[0], "--app=http://127.0.0.1:1/present/x/#3");
    assert.equal(args[1], `--user-data-dir=${path.join(dir, PRESENT_PROFILE_DIR)}`);

    // The same tab is the default: no browser is started unless the user chose an app window.
    const byDefault = await openPresentWindow({
      url: "http://x/",
      stateDir: dir,
      env: {},
      findBrowser: () => "/bin/sh",
    });
    assert.deepEqual(byDefault, { window: "tab", reason: "Present opens in the same tab" });
    savePresentWindowMode(dir, "app");
    const none = await openPresentWindow({ url: "http://x/", stateDir: dir, env: {}, findBrowser: () => null });
    assert.equal(none.window, "tab");
    const broken = await openPresentWindow({
      url: "http://x/",
      stateDir: dir,
      env: {},
      findBrowser: () => path.join(dir, "not-a-browser"),
    });
    assert.equal(broken.window, "tab");
    assert.match(broken.window === "tab" ? broken.reason : "", /could not start/);
    savePresentWindowMode(dir, "tab");
    const tab = await openPresentWindow({ url: "http://x/", stateDir: dir, env: {}, findBrowser: () => "/bin/sh" });
    assert.deepEqual(tab, { window: "tab", reason: "Present opens in the same tab" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function withServer(options, run) {
  const dir = await tempDir();
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir);
  const browser = fakeBrowser(dir);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
    env: { ...process.env, [PRESENT_BROWSER_ENV]: browser.file, [PRESENT_WINDOW_ENV]: "" },
    ...options,
  });
  const deckDir = path.join(dir, "deck");
  mkdirSync(deckDir);
  writeFileSync(path.join(deckDir, "deck.html"), DECK);
  addDeck(deckDir, stateDir);
  try {
    await run({ dir, stateDir, deckDir, browser, server, base: `http://127.0.0.1:${server.port}` });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("POST /api/present/<id>/window answers tab by default, and opens an app window at its start slide when chosen", async () => {
  await withServer({ idleTimeoutMs: null }, async ({ base, deckDir, stateDir, browser }) => {
    const id = deckIdFor(deckDir);
    const post = (headers, body = { slide: 3 }) =>
      fetch(`${base}/api/present/${id}/window`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    // The key alone opens nothing: a cross-site page and a header-less caller are both refused.
    assert.equal((await post({ origin: "https://example.com" })).status, 403);
    assert.equal((await post({})).status, 403);
    assert.equal(existsSync(browser.record), false);

    // By default Present stays in the tab: the server starts nothing and says so.
    const byDefault = await post({ origin: base });
    assert.equal(byDefault.status, 200);
    assert.equal((await byDefault.json()).window, "tab");
    assert.equal(existsSync(browser.record), false, "the same tab is the default, so no browser is started");

    // An app window is a choice the user made.
    savePresentWindowMode(stateDir, "app");
    const opened = await post({ origin: base });
    assert.equal(opened.status, 200);
    assert.deepEqual(await opened.json(), { window: "app", browser: browser.file });
    if (browser.records) {
      assert.ok(await waitFor(() => existsSync(browser.record)), "the browser was started");
      const args = readFileSync(browser.record, "utf8").trim().split("\n");
      assert.equal(args[0], `--app=${base}/present/${id}/#3`);
      assert.equal(args[1], `--user-data-dir=${path.join(stateDir, PRESENT_PROFILE_DIR)}`);
    }

    const unknown = await fetch(`${base}/api/present/${"0".repeat(16)}/window`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: "{}",
    });
    assert.equal(unknown.status, 404);

    savePresentWindowMode(stateDir, "tab");
    const tab = await post({ origin: base });
    assert.equal((await tab.json()).window, "tab");
  });
});

test("the Present page carries a heartbeat, and the heartbeat keeps an idle server up", async () => {
  await withServer({ idleTimeoutMs: 300 }, async ({ base, deckDir, server }) => {
    const id = deckIdFor(deckDir);
    const page = await fetch(`${base}/present/${id}/`).then((response) => response.text());
    assert.match(page, new RegExp(`"alive":"/api/present/${id}/alive"`), "the page carries its heartbeat URL");

    let done = false;
    server.done.then(() => {
      done = true;
    });
    for (let i = 0; i < 8; i++) {
      const beat = await fetch(`${base}/api/present/${id}/alive`);
      assert.equal(beat.status, 204);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(done, false, "an open presentation keeps the server up past the idle timeout");
    // The grace outlasts a throttled window's timers, so the server stays up a while after the last
    // beat; here the test only checks it is still serving right after.
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
});

test("every page with the shared bar carries the Present-window handler once", () => {
  const html = appBarStartHtml({ active: "library" });
  assert.equal(html.match(/<script data-present-window>/g)?.length, 1);
  assert.match(html, /\/api\/present\//);
});

test("the shared bar's Present handler presents in the same tab and offers another screen", () => {
  const html = appBarStartHtml({ active: "library" });
  // A plain click follows the link in this tab unless the server opened an app window.
  assert.match(html, /location\.assign\(url\.href\)/);
  // The second choice shows on hover and keyboard focus, and places a window on another display.
  assert.match(html, /Present on another screen/);
  assert.match(html, /"pointerover"/);
  assert.match(html, /"focusin"/);
  assert.match(html, /getScreenDetails/);
  assert.match(html, /window\.open\("about:blank"/);
  // It asks the server for nothing: the only request is the plain click's existing one.
  assert.equal(html.match(/window\s*\.fetch\(/g)?.length, 1);
});
