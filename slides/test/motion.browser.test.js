/* global document, getComputedStyle, requestAnimationFrame, window, Element */
// Step builds, morphs and play modes in a real headless Chrome. Opt-in, like the other browser
// suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/motion.browser.test.js
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { launchBrowser } from "../src/browser.js";
import { runPresent } from "../src/present.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";
const offline = async () => {
  throw new Error("offline");
};

const STYLE = `<style>
.slide { width: 1280px; height: 720px; position: relative; overflow: hidden; background: #fff; }
.speaker-notes { display: none; }
</style>`;
const BUILD = `<div class="slide" id="slide-1"><h2>Build</h2>
  <div class="a" data-step="1">One</div><div class="b" data-step="2" data-effect="fade">Two</div>
  <div class="gone" data-step="1" data-step-out="2">Leaves</div></div>`;
const PLAIN = `<div class="slide" id="slide-2"><h2>Plain</h2></div>`;

/**
 * @param {any} t
 * @param {string} slides
 * @param {{ motion?: Record<string, unknown>, flags?: string[] }} [options]
 */
async function presentDeck(t, slides, { motion, flags = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "motion-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "deck.json"),
    JSON.stringify({ title: "Motion", design: { pack: "neutral" }, ...(motion ? { motion } : {}) }),
  );
  writeFileSync(
    path.join(dir, "deck.html"),
    `<!DOCTYPE html><html><head><title>Motion</title>${STYLE}</head><body>${slides}</body></html>`,
  );
  const { present } = await runPresent([dir, ...flags], { fetch: offline });
  return pathToFileURL(present).href;
}

async function open(t, url, { reduced = false } = {}) {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  if (reduced) await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  // The first key asks for fullscreen; in headless Chrome that resizes the viewport, which skips a
  // view transition that is running. Presenting is the same either way, so the tests keep the size.
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined, configurable: true });
  });
  await page.goto(url, { waitUntil: "load" });
  return page;
}

const where = (page) =>
  page.evaluate(() => {
    const slide = document.querySelector(".slide.dp-current");
    const shown = (sel) => {
      const el = slide.querySelector(sel);
      return el ? getComputedStyle(el).visibility === "visible" : null;
    };
    return {
      slide: slide.id,
      step: slide.getAttribute("data-step-now"),
      complete: slide.hasAttribute("data-complete"),
      motion: document.documentElement.getAttribute("data-motion"),
      a: shown(".a"),
      b: shown(".b"),
      gone: shown(".gone"),
    };
  });

test(
  "next and back walk a slide's steps before leaving it, and back lands on the finished slide",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await open(t, await presentDeck(t, BUILD + PLAIN));
    assert.deepEqual(await where(page), {
      slide: "slide-1",
      step: "0",
      complete: false,
      motion: "full",
      a: false,
      b: false,
      gone: false,
    });
    await page.keyboard.press("ArrowRight");
    // Both arrive at step 1, the second one stagger later.
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".gone")).visibility === "visible");
    assert.equal((await where(page)).a, true);
    assert.equal((await where(page)).gone, true, "the leaving element is on the slide at step 1");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".gone")).visibility === "hidden");
    assert.equal((await where(page)).complete, true);
    await page.keyboard.press("ArrowRight");
    assert.equal((await where(page)).slide, "slide-2");
    await page.keyboard.press("ArrowLeft");
    const back = await where(page);
    assert.equal(back.slide, "slide-1");
    assert.equal(back.step, "2", "back lands on the finished slide");
    assert.equal(back.b, true);
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    assert.equal((await where(page)).step, "0", "a jump starts the slide's build");
  },
);

test(
  "M turns motion off and on live; motion off shows every slide finished, and next moves a slide at a time",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await open(t, await presentDeck(t, BUILD + PLAIN));
    assert.equal((await where(page)).step, "0", "with motion on, the build starts");
    await page.keyboard.press("m");
    const off = await where(page);
    assert.equal(off.motion, "off");
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-present-animations")), "off");
    // Duration 0: the finished slide is there on the next frame.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(
      { ...(await where(page)), motion: "off" },
      { slide: "slide-1", step: "2", complete: true, motion: "off", a: true, b: true, gone: false },
      "motion off: the slide is finished at once",
    );
    await page.keyboard.press("ArrowRight");
    assert.equal((await where(page)).slide, "slide-2", "next leaves the slide: there are no steps to walk");
    await page.keyboard.press("ArrowLeft");
    assert.equal((await where(page)).complete, true, "back lands on the finished slide");
    await page.keyboard.press("Home");
    assert.equal((await where(page)).step, "2", "a jump lands finished too");
    await page.keyboard.press("M");
    assert.equal((await where(page)).motion, "full");
    assert.equal((await where(page)).step, "2", "turning motion on leaves the slide finished");
    await page.keyboard.press("ArrowRight");
    assert.equal((await where(page)).slide, "slide-2");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Home");
    assert.equal((await where(page)).step, "0", "with motion on again, a jump starts the build");
  },
);

test(
  "a deck with motion off presents every slide finished, and a viewer's reduced motion keeps the steps",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const off = await open(t, await presentDeck(t, BUILD + PLAIN, { motion: { enabled: false } }));
    assert.deepEqual(await where(off), {
      slide: "slide-1",
      step: "2",
      complete: true,
      motion: "off",
      a: true,
      b: true,
      gone: false,
    });
    await off.keyboard.press("ArrowRight");
    assert.equal((await where(off)).slide, "slide-2");
    const reduced = await open(t, await presentDeck(t, BUILD), { reduced: true });
    assert.equal((await where(reduced)).motion, "reduced");
    await reduced.keyboard.press("ArrowRight");
    assert.equal((await where(reduced)).step, "1", "reduced motion still walks the steps, with fades");
    for (const flag of ["--no-motion", "--no-animations"]) {
      const flagged = await open(t, await presentDeck(t, BUILD, { flags: [flag] }));
      assert.equal((await where(flagged)).motion, "off", flag);
      assert.equal((await where(flagged)).complete, true, flag);
    }
    const presenter = await open(
      t,
      (await presentDeck(t, BUILD + PLAIN, { motion: { enabled: false } })) + "?view=presenter",
    );
    await presenter.waitForSelector("#dp-presenter .dp-position");
    const position = await presenter.evaluate(() => document.querySelector(".dp-position").textContent);
    assert.match(position, /Slide 1 of 2 · motion off/);
    assert.doesNotMatch(position, /step/);
  },
);

test(
  "the presenter view shows the step and previews what the next press does",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const url = await presentDeck(t, BUILD + PLAIN);
    const page = await open(t, url.replace(/$/, "?view=presenter"));
    await page.waitForSelector("#dp-presenter .dp-position");
    const state = () =>
      page.evaluate(() => ({
        position: document.querySelector(".dp-position").textContent,
        frames: [...document.querySelectorAll("#dp-presenter iframe")].map((/** @type {any} */ frame) => [
          frame.dataset.index,
          frame.dataset.step,
        ]),
      }));
    assert.match((await state()).position, /Slide 1 of 2 · step 0 of 2/);
    await page.keyboard.press("ArrowRight");
    const after = await state();
    assert.match(after.position, /step 1 of 2/);
    assert.deepEqual(after.frames, [
      ["0", "1"],
      ["0", "2"],
    ]);
    await page.keyboard.press("ArrowRight");
    assert.deepEqual((await state()).frames, [
      ["0", "2"],
      ["1", "0"],
    ]);
  },
);

const MORPH_A = `<div class="slide" id="slide-1"><h2 data-morph="title" data-morph-text>Micro-batch</h2>
  <div class="box" data-morph="task" style="position:absolute;left:100px;top:200px;width:80px;height:50px;background:#c4ccd6"></div></div>`;
const MORPH_B = `<div class="slide" id="slide-2" data-transition="morph"><h2 data-morph="title" data-morph-text>Real-Time Mode</h2>
  <div class="box" data-morph="task" style="position:absolute;left:100px;top:300px;width:440px;height:30px;background:#c4ccd6"></div></div>`;
const REFLOW = `<div class="slide" id="slide-3" data-step-transition="morph"><h2>State</h2>
  <div class="row r1" data-step="1" data-step-out="2" data-morph="r1">in state</div>
  <div class="row r2" data-step="1">stays</div>
  <div class="row r1s" data-step="2" data-morph="r1">in the sink</div></div>`;

// The view-transition groups running now, by name.
const groups = (page) =>
  page.evaluate(() =>
    document
      .getAnimations()
      .map((animation) => /** @type {any} */ (animation.effect)?.pseudoElement)
      .filter((name) => typeof name === "string" && name.startsWith("::view-transition-group"))
      .map((name) => name.slice("::view-transition-group(".length, -1)),
  );

test(
  "entering a data-transition=morph slide morphs the parts that share a data-morph name, then clears the names",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await open(t, await presentDeck(t, MORPH_A + MORPH_B));
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.getAnimations().length > 0);
    const running = await groups(page);
    assert.ok(running.includes("m-task") && running.includes("m-title"), running.join(", "));
    await page.waitForFunction(() => document.getAnimations().length === 0, { timeout: 10_000 });
    assert.equal(await page.evaluate(() => document.querySelector(".slide.dp-current").id), "slide-2");
    const left = await page.evaluate(() =>
      [...document.querySelectorAll("[data-morph]")]
        .map((el) => /** @type {HTMLElement} */ (el).style.viewTransitionName)
        .join(""),
    );
    assert.equal(left, "", "names live only for the length of the transition");
    // Going back out of the morph slide morphs too.
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(() => document.getAnimations().length > 0);
    assert.ok((await groups(page)).includes("m-task"));
  },
);

// After a press: the step has landed and no view transition is still running (right after the
// press there can be a moment before one starts, when nothing is animating yet).
async function settledAt(page, step) {
  await page.waitForFunction(
    (n) => document.querySelector(".slide.dp-current")?.getAttribute("data-step-now") === n,
    {},
    step,
  );
  await page.waitForFunction(
    () =>
      !(/** @type {any} */ (document).activeViewTransition) &&
      document.getAnimations().every((a) => !(/** @type {any} */ (a.effect)?.pseudoElement)),
    { timeout: 10_000 },
  );
}

test(
  "a reflowing scene's step runs as a view transition, and an element keeps its name across containers",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await open(t, await presentDeck(t, REFLOW));
    await page.keyboard.press("ArrowRight");
    await settledAt(page, "1");
    const display = (sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).display, sel);
    assert.equal(await display(".r1s"), "none", "not shown takes no space");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.getAnimations().length > 0);
    assert.ok((await groups(page)).includes("m-r1"), "the row travels from state to the sink");
    await settledAt(page, "2");
    assert.equal(await display(".r1"), "none");
    assert.notEqual(await display(".r1s"), "none");
  },
);

test(
  "reduced motion crossfades a morph without moving anything, and motion off changes slide at once",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const url = await presentDeck(t, MORPH_A + MORPH_B);
    const reduced = await open(t, url, { reduced: true });
    await reduced.keyboard.press("ArrowRight");
    await reduced.waitForFunction(() => document.getAnimations().length > 0);
    assert.deepEqual(await groups(reduced), ["root"]);
    const off = await open(t, url);
    await off.keyboard.press("m");
    await off.keyboard.press("ArrowRight");
    assert.deepEqual(await groups(off), []);
    assert.equal(await off.evaluate(() => document.querySelector(".slide.dp-current").id), "slide-2");
  },
);

const CYCLE = `<div class="slide" id="slide-1" data-play="cycle" data-play-every="150"><h2>Cycle</h2>
  <div data-step="1">One</div><div data-step="2">Two</div></div>`;
const STEPS = `<div class="slide" id="slide-2"><h2>Steps</h2><div data-step="1">One</div><div data-step="2">Two</div></div>`;

// The steps the current slide passes through over `ms`, sampled every frame.
const watchSteps = (page, ms) =>
  page.evaluate(
    (wait) =>
      new Promise((resolve) => {
        const seen = [];
        const end = performance.now() + wait;
        const tick = () => {
          const now = document.querySelector(".slide.dp-current")?.getAttribute("data-step-now");
          if (seen[seen.length - 1] !== now) seen.push(now);
          if (performance.now() < end) requestAnimationFrame(tick);
          else resolve(seen);
        };
        tick();
      }),
    ms,
  );

test(
  "a cycling slide plays its steps by itself and starts again; A switches it to steps and back",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await open(t, await presentDeck(t, CYCLE + STEPS));
    const seen = await watchSteps(page, 1200);
    assert.ok(seen.join(",").includes("0,1,2,0"), `it cycles: ${seen.join(",")}`);
    await page.keyboard.press("a");
    const held = await page.evaluate(() => document.querySelector(".slide.dp-current").getAttribute("data-step-now"));
    assert.deepEqual(await watchSteps(page, 600), [held], "steps: it waits for the presenter");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await page.evaluate(() => document.querySelector(".slide.dp-current").id),
      "slide-1",
      "in steps, the arrows walk the slide",
    );
    await page.keyboard.press("a");
    assert.ok((await watchSteps(page, 800)).length > 1, "a cycle again");
    // On a cycling slide, next leaves for the next slide.
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.querySelector(".slide.dp-current").id), "slide-2");
  },
);

test(
  "a cycle never plays itself with motion off or reduced; the deck can make every stepped slide cycle",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const url = await presentDeck(t, CYCLE);
    const reduced = await open(t, url, { reduced: true });
    assert.equal((await watchSteps(reduced, 700)).length, 1, "reduced motion: no self-playing");
    const off = await open(t, url);
    await off.keyboard.press("m");
    const at = await off.evaluate(() => document.querySelector(".slide.dp-current").getAttribute("data-step-now"));
    assert.deepEqual(await watchSteps(off, 700), [at], "motion off: no self-playing");
    const deckCycle = await open(t, await presentDeck(t, STEPS, { motion: { play: "cycle", every: 200 } }));
    assert.ok((await watchSteps(deckCycle, 900)).length > 2, "the deck's play mode applies to a slide that names none");
    const pinned = await open(
      t,
      await presentDeck(t, STEPS.replace('id="slide-2"', 'id="slide-2" data-play="steps"'), {
        motion: { play: "cycle", every: 200 },
      }),
    );
    assert.equal((await watchSteps(pinned, 700)).length, 1, "a slide's own data-play wins over the deck's");
  },
);

test(
  "the presenter view follows the audience's cycle, keeps its notes where they were scrolled, and A there stops it",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const notes = `<aside class="speaker-notes">${"<p>A long note to scroll through.</p>".repeat(80)}</aside>`;
    const audience = await open(t, await presentDeck(t, CYCLE.replace("</div></div>", `</div>${notes}</div>`)));
    const opened = audience.browser().waitForTarget((target) => target.url().includes("view=presenter"));
    await audience.keyboard.press("p");
    const presenter = /** @type {any} */ (await (await opened).page());
    await presenter.waitForSelector("#dp-presenter .dp-notes p");
    await presenter.evaluate(() => {
      document.querySelector(".dp-notes").scrollTop = 200;
    });
    const position = () => presenter.evaluate(() => document.querySelector(".dp-position").textContent);
    const seen = new Set();
    for (let i = 0; i < 12; i++) {
      seen.add(await position());
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.ok(seen.size > 1, `the presenter follows the cycle: ${[...seen].join(" | ")}`);
    assert.ok([...seen].every((text) => text.includes("cycling")));
    assert.equal(await presenter.evaluate(() => document.querySelector(".dp-notes").scrollTop), 200);
    await presenter.keyboard.press("a");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const held = await audience.evaluate(() =>
      document.querySelector(".slide.dp-current").getAttribute("data-step-now"),
    );
    assert.deepEqual(await watchSteps(audience, 600), [held], "A in the presenter view stops the audience's cycle");
  },
);

test(
  "the app's Present has no motion, cycle or export controls in either view, and its way out is Close",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    // Motion and how a slide plays are set on the Edit page, and exports are on the Export page.
    const { buildAppPresentHtml } = await import("../src/present-app.js");
    const dir = mkdtempSync(path.join(tmpdir(), "motion-app-bar-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "present.html");
    const html = `<!DOCTYPE html><html><head><title>Motion</title>${STYLE}</head><body>${BUILD}${PLAIN}</body></html>`;
    writeFileSync(file, buildAppPresentHtml(html, { leave: { url: "/", label: "Close" } }).html);
    const labels = (page, selector) =>
      page.evaluate((s) => [...document.querySelectorAll(s)].map((node) => node.textContent), selector);
    const audience = await open(t, pathToFileURL(file).href);
    assert.deepEqual(await labels(audience, "#dp-bar .dp-button"), ["‹", "›", "#", "⛶", "Presenter view", "Close"]);
    assert.equal(await audience.evaluate(() => document.querySelector("#dp-export")), null);
    const presenter = await open(t, `${pathToFileURL(file).href}?view=presenter`);
    const buttons = await labels(presenter, ".dp-button");
    for (const gone of ["Motion", "Steps", "Cycle", "Still", "Export"]) {
      assert.ok(!buttons.includes(gone), `no ${gone} in the presenter view: ${buttons.join(" ")}`);
    }
  },
);

test(
  "a still slide presents finished: no build, no cycle and no morph into it, and A says why",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const stillCycle = CYCLE.replace('data-play="cycle"', 'data-play="still"');
    const stillMorph = MORPH_B.replace('id="slide-2"', 'id="slide-2" data-play="still"');
    const page = await open(t, await presentDeck(t, stillCycle + stillMorph.replace('id="slide-2"', 'id="slide-3"')));
    assert.deepEqual(await watchSteps(page, 700), [null], "no step state, and nothing plays by itself");
    await page.keyboard.press("a");
    assert.match(await page.evaluate(() => document.querySelector("#dp-toast").textContent), /still/);
    await page.keyboard.press("ArrowRight");
    const morphed = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const end = performance.now() + 400;
          const tick = () => {
            if (/** @type {any} */ (document).activeViewTransition) return resolve(true);
            if (performance.now() < end) requestAnimationFrame(tick);
            else resolve(false);
          };
          tick();
        }),
    );
    assert.equal(morphed, false, "no morph into a still slide");
    assert.equal(await page.evaluate(() => document.querySelector(".slide.dp-current").id), "slide-3");
  },
);

// The Edit page's review build, opened as a file with a stand-in for the Lavish SDK: comments go
// to __queued, instant edits to __edits (answered as applied), and `last` is the latest change.
/**
 * @param {any} t
 * @param {string} slides
 * @param {{ motion?: Record<string, unknown>, last?: Record<string, unknown> | null }} [options]
 */
async function openReview(t, slides, { motion, last = null } = {}) {
  const { buildReviewHtml } = await import("../src/review.js");
  const dir = mkdtempSync(path.join(tmpdir(), "motion-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, "deck.json"),
    JSON.stringify({ title: "Motion", design: { pack: "neutral" }, ...(motion ? { motion } : {}) }),
  );
  const html = `<!DOCTYPE html><html><head><title>Motion</title>${STYLE}</head><body class="deck">${slides}</body></html>`;
  const file = path.join(dir, "deck.review.html");
  writeFileSync(file, buildReviewHtml(html, { deckDir: dir }));
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.evaluateOnNewDocument((latest) => {
    const queued = [];
    const edits = [];
    /** @type {any} */ (window).__queued = queued;
    /** @type {any} */ (window).__edits = edits;
    /** @type {any} */ (window).lavish = {
      queuePrompt: (prompt, options) => queued.push({ prompt, target: options.target, queueKey: options.queueKey }),
      deckEdit: async (request) => {
        if (request.op === "last") return { last: latest };
        edits.push(request);
        return { status: request.op === "undo" ? "undone" : "applied", summary: "the change" };
      },
    };
  }, last);
  await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
  return page;
}

const EDIT_BUILD = BUILD.replace('id="slide-1"', 'id="slide-1" data-slide-id="aaaa0001" data-play-every="150"');
const EDIT_PLAIN = PLAIN.replace('id="slide-2"', 'id="slide-2" data-slide-id="aaaa0002"');

const reviewState = (page) =>
  page.evaluate(() => {
    const slide = document.querySelector("#slide-1");
    const tools = document.querySelector('.ls-slide-tools[data-for="aaaa0001"]');
    return {
      step: slide.getAttribute("data-step-now"),
      held: slide.hasAttribute("data-ls-held"),
      label: tools.querySelector(".ls-step-now").textContent,
      a: getComputedStyle(slide.querySelector(".a")).visibility,
    };
  });

const press = (page, op, id = "aaaa0001") =>
  page.evaluate(
    (o, i) =>
      /** @type {HTMLElement} */ (
        document.querySelector(`.ls-slide-tools[data-for="${i}"] [data-ls-op="${o}"]`)
      ).click(),
    op,
    id,
  );

test(
  "the Edit page previews a slide's build in place, and the finished end leaves the slide as the deck has it",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t, EDIT_BUILD + EDIT_PLAIN);
    assert.deepEqual(await reviewState(page), { step: null, held: false, label: "Finished · 2 steps", a: "visible" });
    await press(page, "step-prev");
    assert.deepEqual(await reviewState(page), { step: "1", held: true, label: "Step 1 of 2", a: "visible" });
    await press(page, "step-prev");
    const start = await reviewState(page);
    assert.equal(start.label, "Step 0 of 2");
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#slide-1 .a")).visibility === "hidden");
    await press(page, "step-next");
    await press(page, "step-next");
    await page.waitForFunction(() => !document.querySelector("#slide-1").hasAttribute("data-step-now"));
    assert.equal((await reviewState(page)).label, "Finished · 2 steps", "past the last step it is finished");
    // Play runs the build once from the start and ends finished.
    const seen = page.evaluate(
      () =>
        new Promise((resolve) => {
          const steps = [];
          const tick = () => {
            const now = document.querySelector("#slide-1").getAttribute("data-step-now");
            if (steps[steps.length - 1] !== now) steps.push(now);
            if (steps.length > 1 && now === null) resolve(steps);
            else requestAnimationFrame(tick);
          };
          tick();
        }),
    );
    await press(page, "step-play");
    assert.deepEqual((await seen).slice(0, 3), [null, "0", "1"]);
    assert.equal(await page.evaluate(() => /** @type {any} */ (window).__queued.length), 0, "a preview queues nothing");
    assert.equal(await page.evaluate(() => /** @type {any} */ (window).__edits.length), 0, "and changes nothing");
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("ls-editing")), false);
  },
);

test(
  "pointing at a playing slide stops it at that step, and Edit text returns it to finished",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(
      t,
      EDIT_BUILD.replace('data-play-every="150"', 'data-play-every="5000"') + EDIT_PLAIN,
    );
    await press(page, "step-play");
    assert.equal((await reviewState(page)).step, "0");
    const box = await page.evaluate(() => {
      const rect = document.querySelector("#slide-1 h2").getBoundingClientRect();
      return { x: rect.left + 5, y: rect.top + 5 };
    });
    await page.mouse.click(box.x, box.y);
    assert.match(
      await page.evaluate(() => document.querySelector('[data-for="aaaa0001"] [data-ls-op="step-play"]').textContent),
      /Play/,
      "paused",
    );
    assert.equal((await reviewState(page)).step, "0");
    await press(page, "edit-text");
    assert.deepEqual(await reviewState(page), { step: null, held: false, label: "Finished · 2 steps", a: "visible" });
  },
);

test(
  "Off, Steps and Cycle apply at once as one change each, and send nothing to the agent",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t, EDIT_BUILD + EDIT_PLAIN);
    const clickMode = (play) =>
      page.evaluate(
        (p) =>
          /** @type {HTMLElement} */ (
            document.querySelector(`[data-for="aaaa0001"] [data-ls-op="play"][data-play="${p}"]`)
          ).click(),
        play,
      );
    const edits = () => page.evaluate(() => /** @type {any} */ (window).__edits);
    await clickMode("steps");
    assert.equal((await edits()).length, 0, "already steps");
    await clickMode("still");
    await clickMode("cycle");
    assert.deepEqual(
      (await edits()).map((/** @type {any} */ edit) => [
        edit.op,
        ...edit.items.map((item) => `${item.op}:${item.play}`),
      ]),
      [
        ["apply", "play:still"],
        ["apply", "play:cycle"],
      ],
    );
    assert.equal(
      await page.evaluate(() => /** @type {any} */ (window).__queued.length),
      0,
      "nothing goes to the agent",
    );
    assert.deepEqual(
      await page.evaluate(() =>
        [...document.querySelectorAll('[data-for="aaaa0001"] [data-ls-op="play"]')].map((b) =>
          b.getAttribute("aria-pressed"),
        ),
      ),
      ["false", "false", "true"],
    );
    assert.equal(await page.evaluate(() => document.querySelector("#slide-1").getAttribute("data-play")), null);
    assert.equal(
      await page.evaluate(
        () => document.querySelectorAll('[data-for="aaaa0002"] .ls-tools-motion button:not(:disabled)').length,
      ),
      0,
      "a slide with no motion has the group, greyed out",
    );
  },
);

test(
  "slide operations apply at once, a text-editing session saves as one change, and the last change can be undone",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t, EDIT_BUILD + EDIT_PLAIN, {
      last: { snapshot: "20261022-170000-edit", summary: "slide 2: move up", undoable: true },
    });
    const edits = () => page.evaluate(() => /** @type {any} */ (window).__edits);
    const button = (id, op) =>
      page.evaluate(
        (i, o) => /** @type {HTMLElement} */ (document.querySelector(`[data-for="${i}"] [data-ls-op="${o}"]`)).click(),
        id,
        op,
      );
    await button("aaaa0002", "move-up");
    await button("aaaa0001", "skip");
    await button("aaaa0002", "delete");
    assert.deepEqual(
      (await edits()).map((/** @type {any} */ edit) =>
        edit.items.map((item) => [item.op, item.slide_id, item.direction ?? item.skip ?? null]),
      ),
      [[["move", "aaaa0002", "up"]], [["skip", "aaaa0001", true]], [["delete", "aaaa0002", null]]],
    );

    // Two texts edited in one session go out together when it ends.
    await button("aaaa0001", "edit-text");
    for (const [selector, text] of [
      ["#slide-1 h2", "Built"],
      ["#slide-1 .a", "Uno"],
    ]) {
      await page.click(selector, { count: 3 });
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    }
    assert.equal((await edits()).length, 3, "nothing is saved while editing");
    await button("aaaa0001", "edit-text");
    const saved = (await edits()).at(-1);
    assert.deepEqual(
      saved.items.map((/** @type {any} */ item) => [item.type, item.before, item.after]),
      [
        ["slide-text-edit", "Build", "Built"],
        ["slide-text-edit", "One", "Uno"],
      ],
    );
    assert.equal(
      await page.evaluate(() => /** @type {any} */ (window).__queued.length),
      0,
      "nothing goes to the agent",
    );

    const note = await page.evaluate(() => ({
      hidden: /** @type {HTMLElement} */ (document.querySelector("#ls-last-edit")).hidden,
      text: document.querySelector("#ls-last-edit")?.textContent,
    }));
    assert.deepEqual(note, { hidden: false, text: "Last change: slide 2: move upUndo" });
    await page.evaluate(() =>
      /** @type {HTMLElement} */ (document.querySelector('#ls-last-edit [data-ls-op="undo"]')).click(),
    );
    assert.deepEqual((await edits()).at(-1), { op: "undo", snapshot: "20261022-170000-edit" });
  },
);

test(
  "the slide toolbar keeps its width through every motion click, so it never jumps to a second line",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(
      t,
      EDIT_BUILD.replace('data-play-every="150"', 'data-play-every="5000"') + EDIT_PLAIN,
    );
    // The toolbar's natural width: what it needs on one line, whatever the frame's width.
    const natural = () =>
      page.evaluate(() => {
        const tools = /** @type {HTMLElement} */ (document.querySelector('[data-for="aaaa0001"]'));
        const width = tools.style.width;
        tools.style.width = "max-content";
        const needed = tools.getBoundingClientRect().width;
        tools.style.width = width;
        return Math.round(needed);
      });
    const clickMode = (play) =>
      page.evaluate(
        (p) =>
          /** @type {HTMLElement} */ (
            document.querySelector(`[data-for="aaaa0001"] [data-ls-op="play"][data-play="${p}"]`)
          ).click(),
        play,
      );
    const start = await natural();
    const seen = {};
    await clickMode("still");
    seen.off = await natural();
    await clickMode("steps");
    seen.steps = await natural();
    await press(page, "step-prev");
    seen.held = await natural();
    await press(page, "step-play");
    seen.playing = await natural();
    await page.evaluate(() =>
      /** @type {HTMLElement} */ (
        document.querySelector('#ls-deck-motion [data-ls-op="deck-motion"][data-enabled="false"]')
      ).click(),
    );
    seen.deckOff = await natural();
    assert.deepEqual(seen, { off: start, steps: start, held: start, playing: start, deckOff: start });
  },
);

test(
  "a slide with no motion of its own shows the same motion group, at Off with the rest greyed out, and clicks change nothing",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const a = MORPH_A.replace('id="slide-1"', 'id="slide-2" data-slide-id="aaaa0008"');
    const b = MORPH_B.replace('id="slide-2"', 'id="slide-3" data-slide-id="aaaa0009"');
    const page = await openReview(t, EDIT_BUILD + a + b);
    const group = (id) =>
      page.evaluate((slideId) => {
        const tools = document.querySelector(`[data-for="${slideId}"] .ls-tools-motion`);
        if (!tools) return null;
        const box = tools.getBoundingClientRect();
        return {
          width: Math.round(box.width),
          height: Math.round(box.height),
          label: tools.querySelector(".ls-step-now")?.textContent,
          enabled: [...tools.querySelectorAll("button")].filter(
            (el) => !(/** @type {HTMLButtonElement} */ (el).disabled),
          ).length,
        };
      }, id);
    const built = await group("aaaa0001");
    assert.ok(built && built.enabled > 0, "a slide with a build can use its group");
    for (const id of ["aaaa0008", "aaaa0009"]) {
      const none = await group(id);
      assert.deepEqual(
        none,
        { ...built, label: "No motion", enabled: 0 },
        `slide ${id} shows the same group, greyed out`,
      );
    }
    await page.evaluate(() =>
      /** @type {HTMLButtonElement} */ (
        document.querySelector('[data-for="aaaa0009"] [data-ls-op="step-play"]')
      ).click(),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await page.evaluate(() => ({
      edits: /** @type {any} */ (window).__edits.length,
      copies: document.querySelectorAll("[data-ls-morph-copy]").length,
      animations: document.getAnimations().length,
    }));
    assert.deepEqual(after, { edits: 0, copies: 0, animations: 0 });
  },
);

test(
  "the deck switch applies at once, marks every slide's motion off for the deck, and lists what moves",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t, EDIT_BUILD + EDIT_PLAIN);
    const deckSwitch = (label) =>
      page.evaluate(
        (l) =>
          /** @type {HTMLElement} */ (
            [...document.querySelectorAll('#ls-deck-motion [data-ls-op="deck-motion"]')].find(
              (b) => b.textContent === l,
            )
          ).click(),
        label,
      );
    const note = () =>
      page.evaluate(() => getComputedStyle(document.querySelector('[data-for="aaaa0001"] .ls-deck-off-note')).display);
    assert.equal(await note(), "none");
    await deckSwitch("Off");
    await deckSwitch("On");
    const edits = await page.evaluate(() => /** @type {any} */ (window).__edits);
    assert.deepEqual(
      edits.map((/** @type {any} */ edit) => edit.items.map((item) => [item.type, item.op, item.enabled])),
      [[["deck-op", "motion", false]], [["deck-op", "motion", true]]],
    );
    await deckSwitch("Off");
    assert.notEqual(await note(), "none", "each moving slide says its motion is off for this deck");
    assert.deepEqual(
      await page.evaluate(() =>
        [...document.querySelectorAll('#ls-deck-motion [data-ls-op="jump"]')].map((b) => b.textContent),
      ),
      ["1"],
    );
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.evaluate(() => /** @type {HTMLElement} */ (document.querySelector('[data-ls-op="jump"]')).click());
    await page.waitForFunction(() => document.querySelector('[data-for="aaaa0001"]').getBoundingClientRect().top < 120);
  },
);

// The real Edit page: a deck of `slides` reviewed in the app, on its own port and state folder.
async function openApp(t, slides) {
  const { spawnSync } = await import("node:child_process");
  const net = await import("node:net");
  const { runReview } = await import("../src/review.js");
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const temp = mkdtempSync(path.join(tmpdir(), "motion-edit-app-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
  const env = {
    ...process.env,
    SLIDEWRIGHT_PORT: String(port),
    SLIDEWRIGHT_STATE_DIR: path.join(temp, "state"),
    LAVISH_AXI_NO_OPEN: "1",
    LAVISH_AXI_TELEMETRY: "0",
    LAVISH_AXI_HOST: "127.0.0.1",
    LAVISH_AXI_LINK_HOST: "127.0.0.1",
  };
  const cli = (args) => {
    const result = spawnSync(process.execPath, ["bin/slidewright.js", ...args], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 45_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const dir = path.join(temp, "deck");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify({ title: "Motion", design: { pack: "neutral" } }));
  writeFileSync(
    path.join(dir, "deck.html"),
    `<!DOCTYPE html><html><head><title>Motion</title>${STYLE}</head><body class="deck">${slides}</body></html>`,
  );
  const { review } = await runReview([dir]);
  const url = cli([review, "--no-open"]).match(/url:\s*"([^"]+)"/)?.[1];
  assert.ok(url);
  t.after(() => cli(["stop", "--port", String(port)]));

  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  await page.goto(url, { waitUntil: "load" });
  // The frame showing the review now: a reload can load it into a new frame, so always the one
  // the #artifact element holds.
  const frameWith = async () => {
    for (let i = 0; i < 100; i++) {
      const frame = await (await page.$("#artifact"))?.contentFrame();
      if (frame && (await frame.$(".ls-slide-tools").catch(() => null))) return frame;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the review build never loaded");
  };
  return { cli, dir, page, frameWith };
}

// A real click on a slide toolbar control: when the frame is too narrow for the bar to show it, it
// sits in the bar's More menu, so open that first (the bar never wraps, toolbar-fit.js).
async function clickTool(frame, id, op) {
  const selector = `[data-for="${id}"] [data-ls-op="${op}"]`;
  if (await frame.evaluate((sel) => !!document.querySelector(sel)?.closest(".ls-tools-menu"), selector)) {
    await frame.click(`[data-for="${id}"] [data-ls-more]`);
  }
  await frame.click(selector);
}

test(
  "in the real Edit page, a comment made at a step carries it, and the preview raises no layout warning",
  { skip: !runBrowserE2e, timeout: 240_000 },
  async (t) => {
    const reflow = REFLOW.replace('id="slide-3"', 'id="slide-2" data-slide-id="aaaa0002"');
    const { page, frameWith } = await openApp(t, EDIT_BUILD + reflow);
    const frame = await frameWith();
    const click = (id, op) =>
      frame.evaluate(
        (i, o) => /** @type {HTMLElement} */ (document.querySelector(`[data-for="${i}"] [data-ls-op="${o}"]`)).click(),
        id,
        op,
      );
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await click("aaaa0001", "step-prev");
    // A comment made while the slide is held at step 1 carries the step (the SDK's slideStepOf).
    await frame.click("#slide-1 .a");
    await frame.waitForFunction(() =>
      document.querySelector(".lavish-annotation-root")?.shadowRoot?.querySelector(".lavish-annotation-card textarea"),
    );
    await frame.evaluate(() => {
      const root = /** @type {ShadowRoot} */ (document.querySelector(".lavish-annotation-root")?.shadowRoot);
      const card = /** @type {Element} */ (root.querySelector(".lavish-annotation-card"));
      /** @type {HTMLTextAreaElement} */ (card.querySelector("textarea")).value = "A comment made at step 1";
      /** @type {HTMLElement} */ (card.querySelector(".lavish-send")).click();
    });
    const queued = await page.waitForFunction(() => {
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = String(sessionStorage.key(i));
        if (!key.startsWith("lavish-axi:queued:")) continue;
        const raw = sessionStorage.getItem(key) || "";
        if (raw.includes("A comment made at step 1")) return raw;
      }
      return null;
    });
    const item = JSON.parse(String(await queued.jsonValue()))
      .flat(4)
      .find((/** @type {any} */ entry) => entry && entry.prompt === "A comment made at step 1");
    assert.deepEqual(
      item?.target,
      { type: "slide-step", slide_id: "aaaa0001", step: 1, steps: 2 },
      JSON.stringify(item),
    );
    await click("aaaa0001", "step-prev");
    await click("aaaa0002", "step-play");
    await frame.waitForFunction(() => document.querySelector("#slide-2").getAttribute("data-step-now") === "2", {
      timeout: 20_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const inbox = await page.evaluate(() => ({
      hidden: /** @type {HTMLElement} */ (document.getElementById("warningsWrap")).hidden,
      count: document.getElementById("warningsCount")?.textContent,
    }));
    assert.deepEqual(inbox, { hidden: true, count: "0" });
  },
);

test(
  "in the real Edit page, a toolbar change applies at once as a version, Undo brings it back, and a comment stays with its slide",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async (t) => {
    const { cli, dir, page, frameWith } = await openApp(t, EDIT_BUILD + EDIT_PLAIN);
    const order = () =>
      [...readFileSync(path.join(dir, "deck.html"), "utf8").matchAll(/data-slide-id="([0-9a-f]{8})"/g)].map(
        (m) => m[1],
      );
    const waitFor = async (check, what) => {
      for (let i = 0; i < 150; i++) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    // The page reloads after each change; this finds the frame showing `first` on top.
    const frameShowing = async (first) => {
      let found = null;
      await waitFor(async () => {
        const frame = await frameWith();
        const top = await frame
          .evaluate(() => document.querySelector(".ls-slide-tools[data-for]")?.getAttribute("data-for"))
          .catch(() => null);
        if (top !== first) return false;
        // Settled: the same document a second later (a change can reload the page twice).
        const born = await frame.evaluate(() => performance.timeOrigin).catch(() => 0);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const still = await frameWith();
        found =
          still === frame && (await frame.evaluate(() => performance.timeOrigin).catch(() => -1)) === born
            ? frame
            : null;
        return Boolean(found);
      }, `the page to show ${first} first`);
      return /** @type {any} */ (found);
    };
    let frame = await frameWith();
    await new Promise((resolve) => setTimeout(resolve, 2500));

    // A comment on slide 2, queued and not sent yet.
    await frame.click("#slide-2 h2");
    await frame.waitForFunction(() =>
      document.querySelector(".lavish-annotation-root")?.shadowRoot?.querySelector(".lavish-annotation-card textarea"),
    );
    await frame.evaluate(() => {
      const root = /** @type {ShadowRoot} */ (document.querySelector(".lavish-annotation-root")?.shadowRoot);
      const card = /** @type {Element} */ (root.querySelector(".lavish-annotation-card"));
      /** @type {HTMLTextAreaElement} */ (card.querySelector("textarea")).value = "Make this title punchier";
      /** @type {HTMLElement} */ (card.querySelector(".lavish-send")).click();
    });

    // Move it up: applied at once, as a version, and the page shows it with no "Checking layout"
    // card on the way (the chrome's layout gate stays down for the page's own change).
    await page.evaluate(() => {
      const overlay = /** @type {HTMLElement} */ (document.getElementById("layoutGateOverlay"));
      const seen = /** @type {any} */ (window);
      seen.__gateShown = 0;
      new window.MutationObserver(() => {
        if (!overlay.hidden) seen.__gateShown += 1;
      }).observe(overlay, { attributes: true });
    });
    await clickTool(frame, "aaaa0002", "move-up");
    await waitFor(() => order()[0] === "aaaa0002", "the move to reach deck.html");
    frame = await frameShowing("aaaa0002");
    assert.equal(await page.evaluate(() => /** @type {any} */ (window).__gateShown), 0, "no loading card");
    await frame.waitForFunction(() => !(/** @type {HTMLElement} */ (document.querySelector("#ls-last-edit")).hidden));
    assert.match(await frame.evaluate(() => document.querySelector("#ls-last-edit")?.textContent), /slide 2: move up/);
    assert.match(cli(["deck", "snapshots", dir]), /edit/, "the change is a version in History");

    // Undo puts it back; moving it again leaves it moved.
    await frame.click('#ls-last-edit [data-ls-op="undo"]');
    await waitFor(() => order()[0] === "aaaa0001", "Undo to reach deck.html").catch(async (error) => {
      const said = await frame.evaluate(() => document.querySelector("#ls-review-status")?.textContent).catch(() => "");
      throw new Error(`${error.message}; the page said: ${said}`);
    });
    frame = await frameShowing("aaaa0001");
    await clickTool(frame, "aaaa0002", "move-up");
    await waitFor(() => order()[0] === "aaaa0002", "the second move");
    frame = await frameShowing("aaaa0002");

    // Send the round: only the comment goes, and it names the slide where it is now.
    await page.click("#send");
    const polled = cli(["deck", "poll", dir, "--timeout-ms", "60000"]);
    assert.match(polled, /round: "0001"/, polled);
    const round = JSON.parse(readFileSync(path.join(dir, ".rounds", "0001.json"), "utf8"));
    assert.equal(round.prompts.length, 1, "toolbar changes are not in the round");
    assert.equal(round.prompts[0].prompt, "Make this title punchier");
    assert.deepEqual(round.prompts[0].slide, { id: "slide-1", index: 1, slide_id: "aaaa0002" });
    assert.equal(round.prompts[0].selector, "div#slide-1 > h2");

    // While the agent works on that round, a toolbar change is refused and says why.
    await clickTool(frame, "aaaa0002", "move-down");
    await frame.waitForFunction(() =>
      /working on round 1/.test(document.querySelector("#ls-review-status")?.textContent || ""),
    );
    assert.equal(order()[0], "aaaa0002", "nothing changed");
  },
);
