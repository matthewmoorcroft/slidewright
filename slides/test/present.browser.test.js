import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runPresent } from "../src/present.js";

// Opt-in: drives a real Chrome through chrome-devtools-axi. Run with
// LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/present.browser.test.js
const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const DECK = `<!DOCTYPE html><html><head><title>Browser deck</title><style>
body { display: flex; flex-direction: column; gap: 32px; padding: 32px 0; }
.slide { width: 1280px; height: 720px; position: relative; overflow: hidden; background: #fff; }
.speaker-notes { display: none; }
</style></head><body>
<div class="slide" id="slide-1" data-slide-index="1"><h1>One</h1><img src="assets/dot.png" width="40" height="40">
  <aside class="speaker-notes"><p>Notes for one</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2"><h1>Two</h1></div>
<div class="slide" id="slide-3" data-slide-index="3"><h1>Three</h1></div>
<div class="slide" id="slide-4" data-slide-index="4"><h1>Four</h1></div>
</body></html>`;

test(
  "deck.present.html shows one fitted slide offline, follows the keyboard and keeps the presenter view in sync",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "deck-present-browser-"));
    const deckDir = path.join(temp, "deck");
    mkdirSync(path.join(deckDir, "assets"), { recursive: true });
    writeFileSync(path.join(deckDir, "assets", "dot.png"), PNG_BYTES);
    writeFileSync(path.join(deckDir, "deck.html"), DECK);
    const { present } = await runPresent([deckDir], {
      fetch: async () => {
        throw new Error("offline");
      },
    });
    // The built file alone, in a folder with nothing beside it, is what the room gets.
    const aloneDir = path.join(temp, "alone");
    mkdirSync(aloneDir);
    const file = path.join(aloneDir, "deck.present.html");
    copyFileSync(present, file);
    const url = pathToFileURL(file).href;

    const env = {
      ...process.env,
      CHROME_DEVTOOLS_AXI_SESSION: `deck-present-${process.pid}`,
      CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
    };
    const axi = (...args) => {
      const result = spawnSync("chrome-devtools-axi", args, { cwd: repoRoot, env, encoding: "utf8", timeout: 45_000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
      return result.stdout;
    };
    const evaluate = (expression) => {
      const output = axi("eval", expression);
      const raw = output.match(/^result: (.*)$/m)?.[1];
      assert.ok(raw, output);
      let value = JSON.parse(raw);
      while (typeof value === "string" && /^["{[]/.test(value)) value = JSON.parse(value);
      return value;
    };
    const pageId = (pattern) => {
      const line = axi("pages")
        .split("\n")
        .find((row) => pattern.test(row));
      assert.ok(line, `no page matching ${pattern}`);
      return line.trim().split(",")[0];
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    try {
      axi("start");
      axi("newpage", `${url}#1`);
      axi("selectpage", pageId(/deck\.present\.html#1/));
      axi("emulate", "--network", "Offline", "--viewport", "1920x1080x1");
      evaluate("() => { location.reload(); return 1 }");
      await wait(800);

      const first = evaluate(
        '() => JSON.stringify({ rect: document.querySelector(".slide.dp-current").getBoundingClientRect(), shown: [...document.querySelectorAll(".slide")].filter((s) => getComputedStyle(s).display !== "none").length, image: document.images[0].naturalWidth })',
      );
      assert.deepEqual(
        [first.rect.x, first.rect.y, first.rect.width, first.rect.height],
        [0, 0, 1920, 1080],
        "slide fills a 1080p screen",
      );
      assert.equal(first.shown, 1);
      assert.equal(first.image, 1, "the inlined image loads offline");

      const current = () => evaluate('() => location.hash + " " + document.querySelector(".slide.dp-current").id');
      axi("press", "ArrowRight");
      assert.equal(current(), "#2 slide-2");
      axi("press", "PageDown");
      assert.equal(current(), "#3 slide-3");
      axi("press", "PageUp");
      assert.equal(current(), "#2 slide-2");
      axi("press", "End");
      assert.equal(current(), "#4 slide-4");
      axi("press", "1");
      axi("press", "Enter");
      assert.equal(current(), "#1 slide-1");

      axi("press", "p");
      await wait(1500);
      const presenter = pageId(/view=presenter/);
      axi("selectpage", presenter);
      const presenterState = () =>
        evaluate(
          '() => document.querySelector(".dp-position").textContent + " | " + document.querySelector(".dp-notes").textContent.trim()',
        );
      assert.equal(presenterState(), "Slide 1 of 4 | Notes for one");
      axi("press", "ArrowRight");
      await wait(400);
      assert.equal(presenterState(), "Slide 2 of 4 | ");

      axi("selectpage", pageId(/deck\.present\.html#\d+,/));
      assert.equal(current(), "#2 slide-2", "the audience follows the presenter");
      axi("press", "ArrowRight");
      await wait(400);
      axi("selectpage", presenter);
      assert.equal(presenterState(), "Slide 3 of 4 | ", "the presenter follows the audience");
    } finally {
      spawnSync("chrome-devtools-axi", ["stop"], { env, encoding: "utf8", timeout: 30_000 });
      rmSync(temp, { recursive: true, force: true });
    }
  },
);
