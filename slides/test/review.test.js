import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import * as cheerio from "cheerio";
import { buildReviewHtml } from "../src/review.js";

const threeSlideHtml = `<html><head></head><body>
  <div class="slide" id="slide-1" data-slide-index="1"><h2>Slide One</h2></div>
  <div class="slide" id="slide-2" data-slide-index="2"><h2>Slide Two</h2></div>
  <div class="slide" id="slide-3" data-slide-index="3"><h2>Slide Three</h2></div>
</body></html>`;

test("buildReviewHtml inserts exactly one .ls-add-slide per slide", () => {
  const result = buildReviewHtml(threeSlideHtml);
  const $ = cheerio.load(result);
  assert.equal($(".ls-add-slide").length, 3);
});

test("buildReviewHtml preserves the original slide count", () => {
  const result = buildReviewHtml(threeSlideHtml);
  const $ = cheerio.load(result);
  assert.equal($(".slide").length, 3);
});

test("buildReviewHtml sets data-add-after to match each slide data-slide-index", () => {
  const result = buildReviewHtml(threeSlideHtml);
  const $ = cheerio.load(result);
  const addAfterValues = $(".ls-add-slide")
    .map((_, el) => Number($(el).attr("data-add-after")))
    .get();
  assert.deepEqual(
    addAfterValues.sort((a, b) => a - b),
    [1, 2, 3],
  );
});

test("buildReviewHtml places each slide's notes panel, then its add-zone, right after the slide", () => {
  const result = buildReviewHtml(threeSlideHtml);
  const $ = cheerio.load(result);
  $(".slide").each((_, slideElement) => {
    const slideEl = $(slideElement);
    const expectedIndex = Number(slideEl.attr("data-slide-index"));
    const notes = slideEl.next();
    assert.ok(notes.is("details.ls-notes"), `slide-${expectedIndex} should be followed by its notes panel`);
    assert.equal(Number(notes.attr("data-notes-for")), expectedIndex);
    const addZone = notes.next();
    assert.ok(addZone.is(".ls-add-slide"), `slide-${expectedIndex}'s notes should be followed by .ls-add-slide`);
    assert.equal(Number(addZone.attr("data-add-after")), expectedIndex);
  });
});

test("buildReviewHtml shows each slide's speaker notes collapsed under it, from inside the slide or right after it", () => {
  const result = buildReviewHtml(`<html><head></head><body>
  <div class="slide" id="slide-1" data-slide-index="1"><h2>One</h2><aside class="speaker-notes"><ul><li>Open with the <b>customer</b></li></ul></aside></div>
  <div class="slide" id="slide-2" data-slide-index="2"><h2>Two</h2></div>
  <aside class="speaker-notes"><p>Pause for questions</p></aside>
  <div class="slide" id="slide-3" data-slide-index="3"><h2>Three</h2></div>
</body></html>`);
  const $ = cheerio.load(result);
  const panels = $("details.ls-notes");
  assert.equal(panels.length, 3);
  panels.each((_, el) => assert.equal($(el).attr("open"), undefined, "collapsed by default"));
  assert.equal($("#notes-1 summary").text(), "Speaker notes");
  assert.equal($("#notes-1 .ls-notes-body li b").text(), "customer");
  assert.equal($("#notes-2 .ls-notes-body").text(), "Pause for questions");
  assert.ok($("#notes-2").prev().is(".speaker-notes"), "a sibling notes element keeps its place after the slide");
  assert.match($("#notes-3 .ls-notes-body").text(), /No speaker notes yet/);
  // The deck's own notes are untouched, so the slide still hashes and presents the same.
  assert.equal($("#slide-1 .speaker-notes").length, 1);
});

test("buildReviewHtml includes the print-hide style", () => {
  const result = buildReviewHtml(threeSlideHtml);
  assert.ok(result.includes("@media print"), "should include @media print rule");
  assert.ok(result.includes("display:none"), "print rule should hide add-zones");
});

test("buildReviewHtml falls back to document order when data-slide-index is absent", () => {
  const noIndexHtml = `<body>
    <div class="slide" id="slide-a"><h2>A</h2></div>
    <div class="slide" id="slide-b"><h2>B</h2></div>
  </body>`;
  const result = buildReviewHtml(noIndexHtml);
  const $ = cheerio.load(result);
  const addAfterValues = $(".ls-add-slide")
    .map((_, el) => Number($(el).attr("data-add-after")))
    .get();
  assert.deepEqual(addAfterValues, [1, 2]);
});

test("buildReviewHtml gives each add-zone an id so annotations anchor to it, not to its position", () => {
  const result = buildReviewHtml(threeSlideHtml);
  const $ = cheerio.load(result);
  assert.deepEqual(
    $(".ls-add-slide")
      .map((_, el) => $(el).attr("id"))
      .get(),
    ["add-after-1", "add-after-2", "add-after-3"],
  );
});

// The review frame is narrower than a 1280x720 slide at most window sizes. Run the fit script the
// review build carries against a stub window and read the scale it sets on the document.
function fitScaleFor(width, height) {
  const $ = cheerio.load(buildReviewHtml(threeSlideHtml));
  const script = $("head script[data-ls-review-fit]");
  assert.equal(script.length, 1, "the fit script lives in <head> so body child selectors stay stable");
  const properties = new Map();
  const documentElement = {
    clientWidth: width,
    clientHeight: height,
    style: { setProperty: (name, value) => properties.set(name, value) },
  };
  const context = {
    document: { documentElement },
    addEventListener: () => {},
    ResizeObserver: undefined,
  };
  runInNewContext(script.text(), context);
  return Number(properties.get("--ls-fit"));
}

test("buildReviewHtml scales each slide down to fit the review frame, never up", () => {
  // Desktop at 1440x900: the frame beside the conversation panel is about 1080x844.
  const desktop = fitScaleFor(1080, 844);
  assert.ok(desktop * 1280 <= 1080 - 32, `slide ${desktop * 1280}px wide must fit 1080px with gutters`);
  assert.ok(desktop * 720 <= 844, "slide must fit the frame height");
  // Phone portrait.
  const phone = fitScaleFor(390, 600);
  assert.ok(phone * 1280 <= 390 - 32, `slide ${phone * 1280}px wide must fit 390px with gutters`);
  assert.ok(phone > 0.2);
  assert.equal(fitScaleFor(3000, 2000), 1);
});

test("buildReviewHtml zooms slides and add bars by the fit scale without changing the deck's DOM", () => {
  const result = buildReviewHtml(threeSlideHtml);
  assert.match(result, /\.slide:not\(\.slide \.slide\)\{zoom:var\(--ls-fit,1\)\}/);
  assert.match(result, /\.ls-add-slide\{[^}]*width:calc\(1280px \* var\(--ls-fit,1\)\)/);
  assert.match(result, /\.ls-notes\{[^}]*width:calc\(1280px \* var\(--ls-fit,1\)\)/);
  const $ = cheerio.load(result);
  assert.deepEqual(
    $("body")
      .children()
      .map((_, el) => $(el).attr("class"))
      .get(),
    ["slide", "ls-notes", "ls-add-slide", "slide", "ls-notes", "ls-add-slide", "slide", "ls-notes", "ls-add-slide"],
  );
});

test("a filled toolbar button keeps its label readable under the pointer", async () => {
  const { addReviewTools } = await import("../src/review-tools.js");
  const $ = cheerio.load(
    '<html><head></head><body class="deck">' +
      '<div class="slide" data-slide-id="aaaa0001" data-variant="aaaa0001"><h2>One</h2></div>' +
      '<div class="slide" data-slide-id="aaaa0002" data-variant="aaaa0001"><h2>Two</h2></div>' +
      "</body></html>",
  );
  addReviewTools($);
  const css = $("style[data-ls-review-tools]").text();
  assert.ok(
    $('[data-ls-op="keep-variant"].ls-primary').length,
    "the versions carry the filled Keep this version button",
  );
  // Hover turns an outline button's text brass; on a brass-filled button that would hide the
  // label, so filled buttons keep their dark ink on hover.
  const filledHover = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
    ([, selector]) => /\.ls-primary:hover/.test(selector) && /aria-pressed="true"\]:hover/.test(selector),
  );
  assert.equal(filledHover.length, 1, "one hover rule covers filled and pressed buttons");
  assert.match(filledHover[0][2], /color:var\(--ls-brass-ink\)/);
  const outlineHover = css.indexOf(".ls-slide-tools button:hover:not(:disabled)");
  assert.ok(
    outlineHover >= 0 && css.indexOf(filledHover[0][1]) > outlineHover,
    "the filled rule comes after, so it wins",
  );
});

// The hosting app shows the review build without its edit tools. Intent: the task's words ("the
// page makes no edits of its own: no instant edits (text, move, skip, motion)").
test("buildReviewHtml with viewOnly keeps the slides and notes but adds no add bars, toolbars or edit stamps", () => {
  const slide = `<html><head></head><body>
  <div class="slide" id="slide-1" data-slide-index="1" data-slide-id="aaaa1111"><h2>One</h2><p>Body</p><div class="speaker-notes">Say hello</div></div>
</body></html>`;
  const edit = cheerio.load(buildReviewHtml(slide));
  const view = cheerio.load(buildReviewHtml(slide, { viewOnly: true }));

  assert.equal(view(".slide").length, 1);
  assert.equal(view(".ls-notes").text().includes("Say hello"), true, "notes are still shown");
  assert.equal(edit(".ls-add-slide").length, 1, "the editing build has its add bar");
  assert.equal(view(".ls-add-slide").length, 0);
  // Whatever the editing build adds beyond the add bar and the slide's own markup is an edit tool.
  assert.notEqual(edit("[data-lavish-action]").length, 0, "the editing build has controls to leave out");
  assert.equal(view("[data-lavish-action]").length, 0);
  assert.equal(view("[data-node-id]").length, 0);
});
