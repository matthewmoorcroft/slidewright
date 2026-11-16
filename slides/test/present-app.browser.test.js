import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { deckIdFor, presentUrlFor } from "../src/present-app.js";
import { runReview } from "../src/review.js";
import { withBrowser } from "./fixtures/browser-harness.js";

// Opt-in: drives a real Chrome through chrome-devtools-axi. Run with
// LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/present-app.browser.test.js
const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

const DECK = `<!DOCTYPE html><html><head><title>App browser deck</title><style>
body { display: flex; flex-direction: column; gap: 32px; padding: 32px 0; }
.slide { width: 1280px; height: 720px; position: relative; overflow: hidden; background: #fff; }
.speaker-notes { display: none; }
</style></head><body>
<div class="slide" id="slide-1" data-slide-index="1"><h1>One</h1><aside class="speaker-notes"><p>Notes for one</p></aside></div>
<div class="slide" id="slide-2" data-slide-index="2" data-skip><h1>Two (backup)</h1></div>
<div class="slide" id="slide-3" data-slide-index="3"><h1>Three</h1><aside class="speaker-notes"><p>Notes for three</p></aside></div>
<div class="slide" id="slide-4" data-slide-index="4"><h1>Four</h1></div>
</body></html>`;

test(
  "the app presents a deck from its review: start slide, skipped slides, presenter sync and Esc back",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async () => {
    await withBrowser("present-app", async ({ temp, base, axi, evaluate, pageId }) => {
      const deckDir = path.join(temp, "deck");
      mkdirSync(deckDir);
      writeFileSync(path.join(deckDir, "deck.html"), DECK);
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      const { review } = await runReview([deckDir]);
      const opened = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: review, noGate: true }),
      }).then((response) => response.json());

      await axi("start");
      await axi("open", `${base}/session/${opened.key}?no-gate=1`);
      await axi("emulate", "--viewport", "1440x900x1");
      await wait(1500);
      // Scroll the review to slide 3; the Present link follows the slide in view.
      await evaluate(
        '() => { document.getElementById("artifact").contentWindow.postMessage({ type: "lavish:restoreScroll", x: 0, y: 1700 }, "*"); return 1 }',
      );
      await wait(800);
      const href = await evaluate('() => document.querySelector(\'a[data-app-nav="present"]\').getAttribute("href")');
      assert.equal(href, `/deck/${deckIdFor(deckDir)}/present#3`);

      await axi("open", `${base}${href}`);
      await wait(1200);
      const current = async () =>
        await evaluate('() => location.hash + " " + document.querySelector(".slide.dp-current").id');
      assert.equal(await current(), "#3 slide-3", "starts at the review's slide");
      await axi("press", "ArrowLeft");
      assert.equal(await current(), "#1 slide-1", "steps over the skipped slide");
      await axi("press", "ArrowRight");
      assert.equal(await current(), "#3 slide-3");
      await axi("press", "2");
      await axi("press", "Enter");
      assert.equal(await current(), "#2 slide-2", "typing a skipped slide's number still shows it");
      await axi("press", "Home");

      // The page is sandboxed to an opaque origin, where storage and BroadcastChannel are gone,
      // and the presenter window still opens and keeps in step over postMessage.
      assert.equal(await evaluate("() => String(origin)"), "null");
      await axi("press", "p");
      await wait(1500);
      const presenter = await pageId(/view=presenter/);
      await axi("selectpage", presenter);
      const presenterState = async () =>
        await evaluate(
          '() => document.querySelector(".dp-position").textContent + " | " + document.querySelector(".dp-notes").textContent.trim()',
        );
      assert.equal(await presenterState(), "Slide 1 of 4 | Notes for one");
      await axi("press", "ArrowRight");
      await wait(500);
      assert.equal(await presenterState(), "Slide 3 of 4 | Notes for three");
      await axi("selectpage", await pageId(/\/present\/[0-9a-f]+\/#\d+,/));
      assert.equal(await current(), "#3 slide-3", "the audience follows the presenter");

      // Esc leaves: this tab was opened by the harness with history, so it navigates back.
      await axi("open", `${base}${presentUrlFor(deckDir)}`);
      await wait(800);
      await axi("press", "Escape");
      await wait(1500);
      assert.equal(await evaluate("() => location.pathname"), `/session/${opened.key}`);
    });
  },
);

// Skipped slides stay in the count: slide N of the deck is slide N of the presentation, however many
// slides before it are skipped.
const SKIPPING_DECK = `<!DOCTYPE html><html><head><title>Skipping deck</title><style>
.slide { width: 1280px; height: 720px; position: relative; overflow: hidden; background: #fff; }
</style></head><body>
<div class="slide" id="slide-1" data-slide-index="1" data-skip><h1>One (skipped)</h1></div>
<div class="slide" id="slide-2" data-slide-index="2"><h1>Two</h1></div>
<div class="slide" id="slide-3" data-slide-index="3" data-skip><h1>Three (skipped)</h1></div>
<div class="slide" id="slide-4" data-slide-index="4" data-skip><h1>Four (skipped)</h1></div>
<div class="slide" id="slide-5" data-slide-index="5"><h1>Five</h1></div>
<div class="slide" id="slide-6" data-slide-index="6" data-skip="false"><h1>Six</h1></div>
</body></html>`;

test(
  "opening a presentation at slide N shows slide N, counting skipped slides",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async () => {
    await withBrowser("present-start", async ({ temp, base, axi, evaluate }) => {
      const deckDir = path.join(temp, "deck");
      mkdirSync(deckDir);
      writeFileSync(path.join(deckDir, "deck.html"), SKIPPING_DECK);
      const { review } = await runReview([deckDir]);
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: review, noGate: true }),
      });

      await axi("start");
      await axi("open", `${base}/`);
      const current = async () =>
        await evaluate('() => location.hash + " " + document.querySelector(".slide.dp-current").id');
      const openAt = async (slide) => {
        // A fresh page each time: a hash change alone would navigate within the open presentation.
        await axi("open", "about:blank");
        await axi("open", `${base}${presentUrlFor(deckDir, { slide })}`);
        await new Promise((resolve) => setTimeout(resolve, 800));
        return current();
      };
      assert.equal(await openAt(2), "#2 slide-2");
      assert.equal(await openAt(5), "#5 slide-5");
      assert.equal(await openAt(6), "#6 slide-6", 'data-skip="false" is shown');
      assert.equal(await openAt(3), "#5 slide-5", "a skipped start slide opens on the next one shown");
      assert.equal(await openAt(1), "#2 slide-2");
      assert.equal(await openAt(undefined), "#2 slide-2", "no start slide opens on the first one shown");
      // The nav's Present page keeps the start slide through its redirect.
      await axi("open", "about:blank");
      await axi("open", `${base}/deck/${deckIdFor(deckDir)}/present#5`);
      await new Promise((resolve) => setTimeout(resolve, 800));
      assert.equal(await current(), "#5 slide-5");
      await axi("press", "ArrowLeft");
      assert.equal(await current(), "#2 slide-2", "steps back over both skipped slides");
      await axi("press", "End");
      assert.equal(await current(), "#6 slide-6");
    });
  },
);
