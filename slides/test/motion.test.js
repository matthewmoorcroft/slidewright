import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cheerio from "cheerio";

import { buildThemeCss, normalizeDeckConfig, resolveDeckDesign } from "../src/deck-config.js";
import { MOTION_CSS, applyStep, clearStep, normalizeMotion, playOf, stepTotal, steppedSlides } from "../src/motion.js";
import { movingSlides, slideMotion } from "../src/record.js";
import { buildPresentHtml, decoratePresent, runPresent } from "../src/present.js";
import { buildAppPresentHtml } from "../src/present-app.js";

// Just enough of the DOM for the serialized step functions: attributes, a style that takes custom
// properties, and querySelectorAll over the marked descendants.
class FakeElement {
  constructor(attrs = {}, children = []) {
    this.attrs = new Map(Object.entries(attrs));
    this.children = children;
    this.props = new Map();
    this.style = {
      setProperty: (name, value) => this.props.set(name, value),
      removeProperty: (name) => this.props.delete(name),
    };
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  hasAttribute(name) {
    return this.attrs.has(name);
  }
  toggleAttribute(name, force) {
    if (force) this.attrs.set(name, "");
    else this.attrs.delete(name);
    return Boolean(force);
  }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  querySelectorAll(selector) {
    assert.equal(selector, "[data-step], [data-step-out]");
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (child.hasAttribute("data-step") || child.hasAttribute("data-step-out")) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function sampleSlide() {
  const title = new FakeElement({ class: "title" });
  const first = new FakeElement({ "data-step": "1" });
  const firstToo = new FakeElement({ "data-step": "1" });
  const second = new FakeElement({ "data-step": "2" });
  const leaving = new FakeElement({ "data-step": "1", "data-step-out": "3" });
  // Typed as any: the step functions take an Element, and this is only the part they use.
  const slide = /** @type {any} */ (new FakeElement({ class: "slide" }, [title, first, firstToo, second, leaving]));
  return { slide, first, firstToo, second, leaving };
}

test("stepTotal is the highest step any element arrives or leaves at, or the slide's data-steps", () => {
  const { slide } = sampleSlide();
  assert.equal(stepTotal(slide), 3);
  slide.setAttribute("data-steps", "5");
  assert.equal(stepTotal(slide), 5);
  assert.equal(stepTotal(/** @type {any} */ (new FakeElement({ class: "slide" }))), 0);
});

test("applyStep shows what has arrived and has not left, and names the steps still to come", () => {
  const { slide, first, second, leaving } = sampleSlide();
  assert.deepEqual(applyStep(slide, 1), { step: 1, total: 3 });
  assert.equal(slide.getAttribute("data-step-now"), "1");
  assert.equal(slide.getAttribute("data-before"), "2 3");
  assert.equal(slide.hasAttribute("data-complete"), false);
  assert.equal(first.hasAttribute("data-shown"), true);
  assert.equal(first.hasAttribute("data-current"), true);
  assert.equal(second.hasAttribute("data-shown"), false);
  assert.equal(leaving.hasAttribute("data-shown"), true);

  applyStep(slide, 3);
  assert.equal(slide.getAttribute("data-before"), "");
  assert.equal(slide.hasAttribute("data-complete"), true);
  assert.equal(first.hasAttribute("data-current"), false, "only what arrived at this step is current");
  assert.equal(second.hasAttribute("data-shown"), true);
  assert.equal(leaving.hasAttribute("data-shown"), false, "it left at step 3");
});

test("applyStep clamps the step to the slide's range", () => {
  const { slide } = sampleSlide();
  assert.equal(applyStep(slide, 9).step, 3);
  assert.equal(applyStep(slide, -2).step, 0);
  assert.equal(slide.getAttribute("data-before"), "1 2 3");
});

test("applyStep staggers only elements arriving together, and only going forward", () => {
  const { slide, first, firstToo, leaving } = sampleSlide();
  applyStep(slide, 1, true);
  assert.deepEqual([first.props.get("--i"), firstToo.props.get("--i"), leaving.props.get("--i")], ["0", "1", "2"]);
  applyStep(slide, 0, false);
  applyStep(slide, 1, false);
  assert.equal(firstToo.props.get("--i"), "0", "going back or jumping does not stagger");
});

test("clearStep takes a slide's step state away, so it is the finished slide the deck file has", () => {
  const { slide, first, second } = sampleSlide();
  applyStep(slide, 1, true);
  clearStep(slide);
  for (const name of ["data-step-now", "data-before", "data-complete"]) assert.equal(slide.hasAttribute(name), false);
  for (const el of [first, second]) {
    assert.equal(el.hasAttribute("data-shown"), false);
    assert.equal(el.hasAttribute("data-current"), false);
    assert.equal(el.props.has("--i"), false);
  }
});

test("a slide plays as still, steps or a cycle; still is the finished slide and exports finished", () => {
  assert.equal(playOf("still", "cycle"), "still", "a slide's own still wins over the deck's play");
  assert.equal(playOf("cycle"), "cycle");
  assert.equal(playOf(undefined, "cycle"), "cycle");
  assert.equal(playOf("bogus"), "steps");
  const html = `<body>
<div class="slide"><p data-step="1">a</p></div>
<div class="slide" data-play="still"><p data-step="1">b</p></div>
<div class="slide" data-play="cycle"><p data-step="1">c</p></div></body>`;
  assert.deepEqual(steppedSlides(html), [{ slide: 1, steps: 1 }], "neither a still slide nor a cycle steps in export");
});

test("a still slide does not move: a recording refuses it and the animated export leaves it a picture", () => {
  const html = `<body>
<div class="slide"><p data-step="1">a</p></div>
<div class="slide" data-play="still"><p data-step="1">b</p></div>
<div class="slide" data-transition="morph" data-play="still"><p data-morph="x">c</p></div>
<div class="slide" data-transition="morph"><p data-morph="x">d</p></div></body>`;
  assert.deepEqual(movingSlides(html), [1, 4]);
  assert.equal(slideMotion(html, 2)?.still, true);
  assert.equal(slideMotion(html, 1)?.still, false);
});

test("normalizeMotion: motion is on unless the deck turns it off", () => {
  assert.deepEqual(normalizeMotion(undefined, "deck.json"), { enabled: true, play: "steps", every: 1500 });
  assert.deepEqual(normalizeMotion({ enabled: false }, "deck.json"), { enabled: false, play: "steps", every: 1500 });
  assert.throws(() => normalizeMotion("off", "deck.json"), /motion must be an object/);
  assert.throws(() => normalizeMotion({ enabled: "no" }, "deck.json"), /motion\.enabled must be true or false/);
  assert.equal(normalizeDeckConfig({ motion: { enabled: false } }, "deck.json").motion.enabled, false);
  assert.equal(normalizeDeckConfig({}, "deck.json").motion.enabled, true);
});

test("normalizeMotion: a deck's stepped slides play as steps or on a cycle, every so many milliseconds", () => {
  assert.deepEqual(normalizeMotion({ play: "cycle", every: 2000 }, "deck.json"), {
    enabled: true,
    play: "cycle",
    every: 2000,
  });
  assert.throws(() => normalizeMotion({ play: "loop" }, "deck.json"), /motion\.play must be "steps" or "cycle"/);
  assert.throws(() => normalizeMotion({ every: 50 }, "deck.json"), /motion\.every must be a number of milliseconds/);
  assert.throws(() => normalizeMotion({ every: "2s" }, "deck.json"), /motion\.every must be a number of milliseconds/);
});

test("the motion layer keeps the deck file the final frame: only a slide with step state hides anything", () => {
  assert.match(MOTION_CSS, /\.slide:not\(\[data-step-now\]\) \[data-step-out\] \{ visibility: hidden; \}/);
  assert.match(MOTION_CSS, /\.slide\[data-step-now\] :is\(\[data-step\], \[data-step-out\]\):not\(\[data-shown\]\)/);
  assert.doesNotMatch(MOTION_CSS, /animation:\s*none/, "animations off means duration 0, never animation: none");
  // Only the presenter animates: every transition rule is scoped to it.
  for (const rule of MOTION_CSS.split("}")) {
    if (/transition\s*:/.test(rule)) assert.match(rule, /html\.dp-on/, rule);
  }
});

function makeDeck(motion) {
  const dir = mkdtempSync(join(tmpdir(), "motion-test-"));
  mkdirSync(dir, { recursive: true });
  const config = { title: "Motion", design: { pack: "neutral" }, ...(motion ? { motion } : {}) };
  writeFileSync(join(dir, "deck.json"), JSON.stringify(config));
  writeFileSync(
    join(dir, "deck.html"),
    `<!DOCTYPE html><html><head><title>Motion</title></head><body class="deck">
<div class="slide" id="slide-1"><h2>Build</h2><div data-step="1">One</div><div data-step="2">Two</div></div>
</body></html>`,
  );
  return dir;
}

test("every generated theme carries the motion layer, after the pack and before deck overrides", () => {
  const dir = makeDeck();
  const css = buildThemeCss(resolveDeckDesign(dir));
  assert.ok(css.includes(MOTION_CSS.trim()), "the motion layer is in theme.css");
  assert.ok(css.indexOf("slides.css") < css.indexOf("data-step-now"), "after the pack's own CSS");
});

test("presenting plays motion by default, and the presenter stylesheet carries the motion layer", () => {
  const $ = cheerio.load(
    `<html><head><title>T</title></head><body><div class="slide"><p data-step="1">x</p></div></body></html>`,
  );
  decoratePresent($);
  assert.equal($("html").attr("data-present-animations"), "on");
  assert.equal($("style[data-deck-present]").length, 1);
  assert.ok($("style[data-deck-present]").text().includes(MOTION_CSS.trim()));
  const runtime = $("script[data-deck-present]").text();
  assert.match(runtime, /data-step-now/, "the runtime gets the step functions");
  const off = cheerio.load(`<html><head><title>T</title></head><body><div class="slide"></div></body></html>`);
  decoratePresent(off, { animations: false });
  assert.equal(off("html").attr("data-present-animations"), "off");
});

test("the presenter hears the deck's play mode", () => {
  const $ = cheerio.load(`<html><head><title>T</title></head><body><div class="slide"></div></body></html>`);
  decoratePresent($, { play: "cycle", every: 900 });
  const runtime = $("script[data-deck-present]").text();
  assert.match(runtime, /"play":"cycle"/);
  assert.match(runtime, /"every":900/);
});

test("deck present follows the deck's motion setting, and --no-motion turns it off for one run", async () => {
  const offline = async () => {
    throw new Error("offline");
  };
  const on = await runPresent([makeDeck()], { fetch: offline });
  assert.equal(on.motion, "on");
  const deckOff = await runPresent([makeDeck({ enabled: false })], { fetch: offline });
  assert.equal(deckOff.motion, "off");
  const flagOff = await runPresent([makeDeck(), "--no-motion"], { fetch: offline });
  assert.equal(flagOff.motion, "off");
  const forced = await runPresent([makeDeck({ enabled: false }), "--motion"], { fetch: offline });
  assert.equal(forced.motion, "on");
  // The earlier names still work.
  assert.equal((await runPresent([makeDeck(), "--no-animations"], { fetch: offline })).motion, "off");
  assert.equal((await runPresent([makeDeck({ enabled: false }), "--animations"], { fetch: offline })).motion, "on");
  await assert.rejects(runPresent([makeDeck(), "--motion", "--no-motion"], { fetch: offline }), /not both/);
  await assert.rejects(runPresent([makeDeck(), "--animations", "--no-motion"], { fetch: offline }), /not both/);
});

test("buildPresentHtml plays motion unless told not to", async () => {
  const dir = makeDeck();
  const html = `<html><head><title>T</title></head><body><div class="slide"></div></body></html>`;
  const offline = async () => {
    throw new Error("offline");
  };
  const on = await buildPresentHtml(html, { baseDir: dir, fetch: offline });
  assert.equal(cheerio.load(on.html)("html").attr("data-present-animations"), "on");
  const off = await buildPresentHtml(html, { baseDir: dir, fetch: offline, animations: false });
  assert.equal(cheerio.load(off.html)("html").attr("data-present-animations"), "off");
});

test("the app's Present page follows the deck's motion setting", () => {
  const html = `<html><head><title>T</title></head><body><div class="slide"></div></body></html>`;
  const leave = { url: "/" };
  assert.equal(cheerio.load(buildAppPresentHtml(html, { leave }).html)("html").attr("data-present-animations"), "on");
  const off = buildAppPresentHtml(html, { leave, animations: false }).html;
  assert.equal(cheerio.load(off)("html").attr("data-present-animations"), "off");
});

test("the Edit page's review build shows the finished slide even when the theme predates motion", async () => {
  const { buildReviewHtml } = await import("../src/review.js");
  const review = buildReviewHtml(
    `<html><head><title>T</title></head><body><div class="slide" id="slide-1"><p data-step="1" data-step-out="2">x</p></div></body></html>`,
  );
  assert.ok(review.includes(MOTION_CSS.trim()), "the review build carries the motion layer");
  const present = cheerio.load(review);
  decoratePresent(present);
  assert.equal(
    present("style")
      .toArray()
      .filter((el) => present(el).text().includes(".ls-add-slide")).length,
    0,
    "presenting drops the review chrome, motion layer included, and adds its own",
  );
});

test("a reflowing scene drops what is not shown from the layout, in the finished slide and per step", () => {
  assert.match(
    MOTION_CSS,
    /\.slide\[data-step-transition="morph"\]:not\(\[data-step-now\]\) \[data-step-out\] \{ display: none !important; \}/,
  );
  assert.match(
    MOTION_CSS,
    /\.slide\[data-step-now\]\[data-step-transition="morph"\] :is\(\[data-step\], \[data-step-out\]\):not\(\[data-shown\]\) \{ display: none !important; \}/,
  );
});

test("a morph stretches shapes to their new box and keeps marked text at its own size", () => {
  assert.match(MOTION_CSS, /::view-transition-group\(\*\) \{ animation-duration: var\(--morph-duration\)/);
  assert.match(
    MOTION_CSS,
    /::view-transition-old\(\*\.sw-text\), ::view-transition-new\(\*\.sw-text\) \{ inline-size: auto; block-size: auto;/,
  );
  assert.match(MOTION_CSS, /--morph-duration: 750ms/, "a default for packs that set none");
});

test("the presenter runs slide changes into a morph slide through the View Transitions API", () => {
  const $ = cheerio.load(`<html><head><title>T</title></head><body><div class="slide"></div></body></html>`);
  decoratePresent($);
  const runtime = $("script[data-deck-present]").text();
  assert.match(runtime, /startViewTransition/);
  assert.match(runtime, /data-transition/);
  assert.match(runtime, /data-step-transition/);
});

// ----- The Edit page: motion in the slide toolbar -----

const EDIT_DECK = `<html><head><title>T</title></head><body class="deck">
<div class="slide" data-slide-id="aaaa0001"><h2>Build</h2><p data-step="1">One</p><p data-step="2">Two</p></div>
<div class="slide" data-slide-id="aaaa0002" data-play="still"><h2>Kept still</h2><p data-step="1">One</p></div>
<div class="slide" data-slide-id="aaaa0003" data-play="cycle" data-play-every="900"><h2>Loop</h2><p data-step="1">One</p></div>
<div class="slide" data-slide-id="aaaa0004"><h2>Plain</h2></div>
<div class="slide" data-slide-id="aaaa0005" data-transition="morph"><h2 data-morph="t">Morph</h2></div>
</body></html>`;

test("the Edit page puts the same motion group in every slide's toolbar, about the motion within that slide", async () => {
  const { buildReviewHtml } = await import("../src/review.js");
  const $ = cheerio.load(buildReviewHtml(EDIT_DECK));
  const tools = $(".ls-slide-tools[data-for]").toArray();
  assert.equal($(".ls-slide-tools .ls-tools-motion").length, 5, "every slide, the same group on each");
  assert.equal($(".ls-slide-tools[data-for]").length, 5, "one toolbar per slide: motion adds no second bar");
  // One bar: the motion group sits inside the same toolbar as Edit text and Move down.
  const first = $(tools[0]);
  assert.equal(first.find(".ls-tools-motion").closest(".ls-slide-tools")[0], tools[0]);
  assert.equal(first.find('[data-ls-op="edit-text"]').length, 1);
  const pressed = (tool) =>
    $(tool)
      .find('[data-ls-op="play"][aria-pressed="true"]')
      .map((_, el) => $(el).attr("data-play"))
      .get();
  assert.deepEqual(
    $(tools[0])
      .find('[data-ls-op="play"]')
      .map((_, el) => $(el).text())
      .get(),
    ["Off", "Steps", "Cycle"],
  );
  assert.deepEqual(pressed(tools[0]), ["steps"], "no data-play plays as the deck's motion.play");
  assert.deepEqual(pressed(tools[1]), ["still"]);
  assert.deepEqual(pressed(tools[2]), ["cycle"]);
  for (const op of ["step-prev", "step-next", "step-play"]) {
    assert.equal($(tools[0]).find(`[data-ls-op="${op}"]`).length, 1, `a build has ${op}`);
  }
  assert.match($(tools[0]).find(".ls-step-now").text(), /Finished · 2 steps/);
  // A slide with no motion of its own (a morph into it is not its own) shows Off, the rest greyed
  // out, and says so; there is no Off · On and no "Morphs from" in the slide toolbar.
  for (const tool of [tools[3], tools[4]]) {
    const label = (el) => `${$(el).text()}=${$(el).attr("data-play")}${$(el).is("[disabled]") ? " disabled" : ""}`;
    assert.deepEqual(
      $(tool)
        .find('[data-ls-op="play"]')
        .map((_, el) => label(el))
        .get(),
      ["Off=still disabled", "Steps=steps disabled", "Cycle=cycle disabled"],
    );
    assert.deepEqual(pressed(tool), ["still"], "no motion in the slide reads as Off");
    for (const op of ["step-prev", "step-next", "step-play"]) {
      assert.ok($(tool).find(`[data-ls-op="${op}"]`).is("[disabled]"), `${op} is greyed out`);
    }
    assert.equal($(tool).find(".ls-step-now").text(), "No motion");
    assert.match($(tool).find(".ls-tools-motion").attr("title") ?? "", /No motion in this slide/);
  }
  for (const tool of tools) assert.doesNotMatch($.html(tool), /Morphs from|>On</, "no morph control on a slide");
  // Nothing in the toolbar adjusts how a slide moves: no timing, effect or order controls.
  assert.equal($(".ls-tools-motion input, .ls-tools-motion select").length, 0);
});

test("the Edit page reads the deck's play mode and cycle timing, and its runtime gets the step functions", async () => {
  const { buildReviewHtml } = await import("../src/review.js");
  const dir = makeDeck({ play: "cycle", every: 700 });
  const $ = cheerio.load(buildReviewHtml(EDIT_DECK, { deckDir: dir }));
  const pressed = $(".ls-slide-tools[data-for]")
    .first()
    .find('[data-ls-op="play"][aria-pressed="true"]')
    .attr("data-play");
  assert.equal(pressed, "cycle", "a slide that names no data-play plays as the deck's motion.play");
  const runtime = $("script[data-ls-review-runtime]").text();
  // The app injects its SDK at the first </body>, and a </script> would end the tag early.
  assert.doesNotMatch(runtime, /<\/(?:body|script)/i, "the runtime can never end its own script");
  assert.match(runtime, /"every":700/);
  assert.match(runtime, /data-step-now/, "applyStep reaches the runtime");
  assert.match(runtime, /removeAttribute/, "clearStep reaches the runtime");
});

test("above slide 1, one deck switch turns motion off for every slide, and lists the slides that move", async () => {
  const { buildReviewHtml } = await import("../src/review.js");
  const $ = cheerio.load(buildReviewHtml(EDIT_DECK));
  const strip = $("#ls-deck-motion");
  assert.equal(strip.length, 1);
  assert.ok(strip.is("[data-lavish-action]"), "clicks on it never annotate");
  assert.equal(strip.next().attr("data-for"), "aaaa0001", "it sits above slide 1's toolbar");
  assert.deepEqual(
    strip
      .find('[data-ls-op="deck-motion"]')
      .map((_, el) => `${$(el).text()}=${$(el).attr("aria-pressed")}`)
      .get(),
    ["On=true", "Off=false"],
  );
  assert.deepEqual(
    strip
      .find('[data-ls-op="jump"]')
      .map((_, el) => $(el).text())
      .get(),
    ["1", "3"],
    "the slides with a build of their own, a still one left out",
  );
  assert.equal($("html").hasClass("ls-deck-still"), false);
  const off = cheerio.load(buildReviewHtml(EDIT_DECK, { deckDir: makeDeck({ enabled: false }) }));
  assert.equal(off("html").hasClass("ls-deck-still"), true, "the slides' own motion shows as off for this deck");
  assert.equal(off('#ls-deck-motion [data-ls-op="deck-motion"][aria-pressed="true"]').text(), "Off");
  const plain = cheerio.load(
    buildReviewHtml(`<html><body><div class="slide" data-slide-id="aaaa0001"><h2>Plain</h2></div></body></html>`),
  );
  assert.equal(plain("#ls-deck-motion").length, 0, "a deck where nothing moves has no switch");
});

test("motion off means still: the prompt, the presenter and its help say so", () => {
  const $ = cheerio.load(`<html><head><title>T</title></head><body><div class="slide"></div></body></html>`);
  decoratePresent($);
  const runtime = $("script[data-deck-present]").text();
  assert.doesNotMatch(runtime, /steps still step/);
  assert.match(runtime, /every slide shows finished/);
});
