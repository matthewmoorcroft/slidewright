import { test } from "node:test";
import assert from "node:assert/strict";
import { renumberDeck } from "../src/renumber.js";

// A deck where a slide was inserted (slide-2b) so numbering is non-contiguous, and each slide's
// bespoke <style> sits immediately before it, scoped by the slide's (pre-renumber) id.
const deck = `<!DOCTYPE html><html><body>
<style>#slide-1 .a{color:red}</style>
<div class="slide" id="slide-1" data-slide-index="1"><div class="a">one</div></div>
<style>#slide-2 .b{display:flex}</style>
<div class="slide" id="slide-2" data-slide-index="2"><div class="b">two</div></div>
<style>#slide-2b .c{gap:8px}</style>
<div class="slide" id="slide-2b" data-slide-index="2b"><div class="c">inserted</div></div>
<div class="slide" id="slide-9" data-slide-index="9">last</div>
</body></html>`;

test("renumber assigns contiguous ids in document order", () => {
  const { html, slideCount } = renumberDeck(deck);
  assert.equal(slideCount, 4);
  assert.match(html, /id="slide-1"[^>]*data-slide-index="1"/);
  assert.match(html, /id="slide-2"[^>]*data-slide-index="2"/);
  assert.match(html, /id="slide-3"[^>]*data-slide-index="3"/); // was slide-2b
  assert.match(html, /id="slide-4"[^>]*data-slide-index="4"/); // was slide-9
  assert.doesNotMatch(html, /id="slide-2b"|id="slide-9"/);
});

test("renumber re-syncs each per-slide <style> scope to its slide", () => {
  const { html, stylesResynced } = renumberDeck(deck);
  // the inserted slide became slide-3, so its style must now target #slide-3, not #slide-2b
  assert.match(html, /#slide-3 \.c\{gap:8px\}/);
  assert.doesNotMatch(html, /#slide-2b/);
  // slide-2's flex layout still targets slide-2 (unchanged) and slide-1 unchanged
  assert.match(html, /#slide-2 \.b\{display:flex\}/);
  assert.match(html, /#slide-1 \.a\{color:red\}/);
  assert.ok(stylesResynced >= 1);
});

test("a style block that names several slides is remapped by id, not pointed at the next slide", () => {
  const shared = `<!DOCTYPE html><html><body>
<style>#slide-2 .a{color:red} #slide-3 .b{color:blue}</style>
<div class="slide" id="slide-2" data-slide-index="2"><div class="a">two</div></div>
<div class="slide" id="slide-3" data-slide-index="3"><div class="b">three</div></div>
</body></html>`;
  const { html } = renumberDeck(shared);
  assert.match(html, /#slide-1 \.a\{color:red\} #slide-2 \.b\{color:blue\}/);
});

test("a one-slide block that sits after its slide keeps styling that slide, wherever the slides go", () => {
  // examples/streaming-motion had slide 2's scene CSS after the slide; pointing it at the next
  // slide on the first Edit-page change left slide 2 unstyled.
  const after = `<!DOCTYPE html><html><body>
<div class="slide" id="slide-1" data-slide-index="1">one</div>
<div class="slide" id="slide-2" data-slide-index="2"><div class="scene">two</div></div>
<style>#slide-2 .scene{display:grid}</style>
<div class="slide" id="slide-3" data-slide-index="3">three</div>
</body></html>`;
  assert.match(renumberDeck(after).html, /#slide-2 \.scene\{display:grid\}/, "renumbering in place");
  // The slides around it moved: slide 3 is now first, so the scene slide is slide 3.
  const moved = after.replace(
    /(<div class="slide" id="slide-1"[^]*?<\/div>\n)([^]*?)(<div class="slide" id="slide-3"[^]*?<\/div>\n)/,
    "$3$1$2",
  );
  const { html } = renumberDeck(moved);
  assert.match(html, /id="slide-3"[^>]*><div class="scene">two/);
  assert.match(html, /#slide-3 \.scene\{display:grid\}/);
});

test("a one-slide block before a new slide that reuses an existing id styles the new slide", () => {
  const added = `<!DOCTYPE html><html><body>
<div class="slide" id="slide-1" data-slide-index="1">one</div>
<div class="slide" id="slide-2" data-slide-index="2">two</div>
<style>#slide-2 .new{gap:4px}</style>
<div class="slide" id="slide-2" data-slide-index="2"><div class="new">added</div></div>
</body></html>`;
  assert.match(renumberDeck(added).html, /#slide-3 \.new\{gap:4px\}/);
});
