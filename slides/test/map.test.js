import { test } from "node:test";
import assert from "node:assert/strict";
import { mapAnnotation } from "../src/map-annotation.js";
const html = `<body>
  <div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2></div>
  <div class="slide" id="slide-2" data-slide-index="2"><div class="metric-card" id="m">x</div></div>
</body>`;
test("locator inside slide-2 maps to it", () => {
  assert.deepEqual(mapAnnotation(html, "#m"), { id: "slide-2", index: 2 });
});
test("locator on chrome is unmapped", () => {
  assert.deepEqual(mapAnnotation(html, "body"), { unmapped: true });
});
test("invalid CSS selector returns unmapped", () => {
  assert.deepEqual(mapAnnotation(html, "::::"), { unmapped: true });
});
test("slide without data-slide-index maps index to null", () => {
  const noIndexHtml = '<body><div class="slide" id="slide-1"><span id="x">y</span></div></body>';
  assert.deepEqual(mapAnnotation(noIndexHtml, "#x"), { id: "slide-1", index: null });
});

// Add-zone annotation cases
const reviewHtml = `<body>
  <div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2></div>
  <div class="ls-add-slide" data-add-after="1">+ Add a slide here</div>
  <div class="slide" id="slide-2" data-slide-index="2"><h2>B</h2></div>
  <div class="ls-add-slide" data-add-after="2" id="add-zone-2">+ Add a slide here</div>
</body>`;

test("locator on .ls-add-slide returns addAfter", () => {
  assert.deepEqual(mapAnnotation(reviewHtml, '.ls-add-slide[data-add-after="2"]'), { addAfter: 2 });
});

test("locator by id on .ls-add-slide returns addAfter", () => {
  assert.deepEqual(mapAnnotation(reviewHtml, "#add-zone-2"), { addAfter: 2 });
});

test("first .ls-add-slide returns addAfter 1", () => {
  assert.deepEqual(mapAnnotation(reviewHtml, '.ls-add-slide[data-add-after="1"]'), { addAfter: 1 });
});

test("a comment on a slide's speaker-notes panel maps to that slide and says it was the notes", async () => {
  const { buildReviewHtml } = await import("../src/review.js");
  const built = buildReviewHtml(`<body>
  <div class="slide" id="slide-1" data-slide-index="1"><h2>A</h2><aside class="speaker-notes"><p>Open warm</p></aside></div>
  <div class="slide" id="slide-2" data-slide-index="2"><h2>B</h2></div>
</body>`);
  assert.deepEqual(mapAnnotation(built, "#notes-1 p"), { id: "slide-1", index: 1, notes: true });
  assert.deepEqual(mapAnnotation(built, "#notes-2"), { id: "slide-2", index: 2, notes: true });
  assert.deepEqual(mapAnnotation(built, "#slide-1 h2"), { id: "slide-1", index: 1 });
});
