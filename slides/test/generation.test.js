import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import { applyOperation, parseFragment, parseSlideList } from "../src/apply.js";
import { resolveDeckDesign } from "../src/deck-config.js";
import { defaultPackName, resolvePack } from "../src/design-packs.js";
import { buildEditPrompt, buildGenerationPrompt, EDIT_OPERATIONS } from "../src/prompt-modules.js";
import { contentHash, deckSlideHashes, normalizeHtml, slideContentHash } from "../src/slide-hash.js";
import { housePack } from "./fixtures/fixture-pack.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "slides-state-"));

const deck = (...slides) => `<!doctype html><html><head><title>t</title></head><body class="deck">
${slides
  .map(
    (body, i) =>
      `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}"><h2>${body}</h2></div>`,
  )
  .join("\n")}
</body></html>`;

function titles(html) {
  const $ = cheerio.load(html);
  return $(".slide h2")
    .map((_, el) => $(el).text())
    .get();
}

function deckFolder(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "gen-"));
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify(config));
  return dir;
}

test("content hashes follow tellr's normalisation: comments, whitespace and case do not count", () => {
  assert.equal(normalizeHtml("  <div>  Hello  </div>  "), "<div> hello </div>");
  assert.equal(normalizeHtml("<div><!-- note\n-->text</div>"), "<div>text</div>");
  assert.equal(contentHash("<DIV>Hello</DIV>"), contentHash("<div>hello</div>"));
  assert.equal(contentHash("<div>\n  hello\t</div>"), contentHash("<div> hello </div>"));
  assert.equal(contentHash("<div>Hello</div>"), "4745336f4a90d58d");
  assert.notEqual(contentHash("<div>A</div>"), contentHash("<div>B</div>"));
});

test("a slide's content hash ignores its position, so renumbering never looks like an edit", () => {
  const a = '<div class="slide" id="slide-1" data-slide-index="1"><h2>Same</h2></div>';
  const b = '<div class="slide" id="slide-7" data-slide-index="7"><h2>Same</h2></div>';
  assert.equal(slideContentHash(a), slideContentHash(b));
  assert.equal(deckSlideHashes(deck("A", "B")).length, 2);
});

test("slide lists accept single numbers, commas and ranges", () => {
  assert.deepEqual(parseSlideList("3"), [3]);
  assert.deepEqual(parseSlideList("2,4"), [2, 4]);
  assert.deepEqual(parseSlideList("2-4,6"), [2, 3, 4, 6]);
  assert.throws(() => parseSlideList("0"), /slide numbers start at 1/);
  assert.throws(() => parseSlideList("x"), /not a slide list/);
});

test("fragments are slide divs only; fences are tolerated and whole documents refused", () => {
  const fenced = parseFragment('```html\n<div class="slide"><h2>A</h2></div>\n```');
  assert.equal(fenced.slides.length, 1);
  assert.throws(() => parseFragment("<!DOCTYPE html><html><body></body></html>"), /whole HTML document/);
  assert.throws(() => parseFragment('<div class="slide"></div><p>stray</p>'), /only slide divs/);
  assert.throws(() => parseFragment("   "), /no slides/);
});

test("EDIT replaces exactly the targeted slides and proves the rest are untouched", () => {
  const before = deck("A", "B", "C", "D");
  const { html, report } = applyOperation(before, {
    op: "EDIT",
    slides: [2, 3],
    fragment: '<div class="slide slide-content"><h2>B2</h2></div><div class="slide slide-content"><h2>C2</h2></div>',
  });
  assert.deepEqual(titles(html), ["A", "B2", "C2", "D"]);
  assert.equal(report.unchanged_verified, 2);
  assert.deepEqual(report.changed, [2, 3]);
  assert.match(html, /id="slide-3" data-slide-index="3"/);
});

test("EDIT must return the same number of slides it was given", () => {
  assert.throws(
    () =>
      applyOperation(deck("A", "B"), { op: "EDIT", slides: [1, 2], fragment: '<div class="slide"><h2>X</h2></div>' }),
    /EDIT returns one slide per slide it was given: expected 2, got 1/,
  );
});

test("ADD inserts only the new slides after the given position and renumbers", () => {
  const { html, report } = applyOperation(deck("A", "B", "C"), {
    op: "ADD",
    after: 1,
    fragment: '<div class="slide slide-content"><h2>New</h2></div>',
  });
  assert.deepEqual(titles(html), ["A", "New", "B", "C"]);
  assert.deepEqual(report.changed, [2]);
  assert.equal(report.unchanged_verified, 3);
  const start = applyOperation(deck("A"), { op: "ADD", after: 0, fragment: '<div class="slide"><h2>First</h2></div>' });
  assert.deepEqual(titles(start.html), ["First", "A"]);
});

test("EXPAND replaces a contiguous run with at least as many slides", () => {
  const { html } = applyOperation(deck("A", "B", "C", "D"), {
    op: "EXPAND",
    slides: [2, 3],
    fragment: ["B1", "B2", "C1"].map((t) => `<div class="slide slide-content"><h2>${t}</h2></div>`).join(""),
  });
  assert.deepEqual(titles(html), ["A", "B1", "B2", "C1", "D"]);
  assert.throws(
    () => applyOperation(deck("A", "B", "C"), { op: "EXPAND", slides: [1, 3], fragment: "<div class='slide'></div>" }),
    /contiguous/,
  );
  assert.throws(
    () => applyOperation(deck("A", "B"), { op: "EXPAND", slides: [1, 2], fragment: "<div class='slide'></div>" }),
    /at least 2/,
  );
});

test("DRAFT replaces every slide, and the chart scripts of removed slides go with them", () => {
  const before = deck("Old").replace(
    "</h2></div>",
    '</h2><canvas id="c-old"></canvas></div>\n<script data-slide-scripts>// Canvas: c-old\n</script>',
  );
  const fragment =
    '<div class="slide"><h2>One</h2><canvas id="c-new"></canvas></div><div class="slide"><h2>Two</h2></div><script data-slide-scripts>// Canvas: c-new\nconst c = document.getElementById("c-new");</script>';
  const { html, report } = applyOperation(before, { op: "DRAFT", fragment });
  assert.deepEqual(titles(html), ["One", "Two"]);
  assert.doesNotMatch(html, /c-old/);
  assert.match(html, /c-new"><\/canvas><\/div>\s*<script data-slide-scripts(="")?>/);
  assert.deepEqual(report.warnings, []);
});

test("per-slide styles travel with their slide and are rescoped on renumber", () => {
  const fragment = '<style>#slide-x .flow { gap: 8px; }</style><div class="slide"><h2>Styled</h2></div>';
  const { html } = applyOperation(deck("A", "B"), { op: "ADD", after: 1, fragment });
  assert.match(html, /<style>#slide-2 \.flow \{ gap: 8px; \}<\/style>\s*<div class="slide" id="slide-2"/);
});

test("a canvas with no chart script is reported, not silently accepted", () => {
  const { report } = applyOperation(deck("A"), {
    op: "EDIT",
    slides: [1],
    fragment: '<div class="slide"><canvas id="lonely"></canvas></div>',
  });
  assert.deepEqual(report.warnings, ["canvas #lonely has no <script data-slide-scripts> that initialises it"]);
});

test("the generation prompt carries the pack, the frame contract and the deck's materials", () => {
  const dir = deckFolder({ title: "Streaming", design: { pack: housePack() }, materials: [{ path: "brief.md" }] });
  const prompt = buildGenerationPrompt(resolveDeckDesign(dir), { brief: "Explain streaming to data engineers" });
  assert.match(prompt, /# Fixture\n/);
  assert.match(prompt, /name: fixture-slides/);
  assert.match(prompt, /DESIGN PACK PRECEDENCE/);
  assert.match(prompt, /1280x720/);
  assert.match(prompt, /id="slide-N"/);
  assert.match(prompt, /data-slide-index/);
  assert.match(prompt, /one idea per slide/i);
  assert.match(prompt, /Titles name the slide's topic or capability in at most 10 words/);
  assert.match(prompt, /data-slide-scripts/);
  assert.match(prompt, /maintainAspectRatio: false/);
  assert.match(prompt, /never use emoji/i);
  assert.match(prompt, /This deck's budgets: about 150 words visible per slide/, "the pack's budgets, not a fixed 40");
  assert.match(prompt, /split/i);
  assert.match(prompt, /12 to 15 lines/);
  assert.match(prompt, /takeaways/i);
  assert.match(prompt, /Lead with the customer's goal/);
  assert.match(prompt, /follow a dense\s+slide .* with a lighter one/s);
  assert.match(prompt, /CHOOSING A LAYOUT:/);
  assert.match(prompt, /`hero-metric`/);
  assert.match(prompt, /deck icon/);
  assert.match(prompt, /embed-image/);
  assert.match(prompt, /brief\.md \(doc, missing\)/);
  assert.match(prompt, /Explain streaming to data engineers/);
  assert.match(prompt, /--op DRAFT/);
});

test("the generation prompt works with no design pack named, on the default pack", () => {
  const prompt = buildGenerationPrompt(resolveDeckDesign(deckFolder({})), {});
  const { manifest } = resolvePack(defaultPackName());
  assert.match(prompt, new RegExp(`uses the ${manifest.name} design pack in its "Light" colour style`));
});

test("the generation prompt works with the neutral pack", () => {
  const prompt = buildGenerationPrompt(resolveDeckDesign(deckFolder({ design: { pack: "neutral" } })), {});
  assert.match(prompt, /# Neutral\n/);
});

test("the prompts animate explainer slides by default, inside the guardrails, and ask for them by name", () => {
  const prompt = buildGenerationPrompt(resolveDeckDesign(deckFolder({ design: { pack: "neutral" } })), {});
  assert.match(prompt, /MOTION \(/);
  assert.match(prompt, /build step by step by default/);
  assert.match(prompt, /data-step="N"/);
  assert.match(prompt, /\[data-before~="N"\]/);
  assert.match(prompt, /data-play="cycle"/);
  assert.match(prompt, /data-transition="morph"/);
  assert.match(prompt, /Never animate a cover/);
  assert.match(prompt, /at most 6 steps/, "the pack's step budget");
  assert.match(prompt, /requestAnimationFrame/);
  assert.match(prompt, /Name the slides you animated in your reply/);
  assert.match(prompt, /data-play="still"/, "the reviewer's Off on the Edit page");
  assert.match(prompt, /Off on\s+the Edit page/);
  const edit = buildEditPrompt(resolveDeckDesign(deckFolder({})), { op: "EDIT", slides: [1], deckHtml: deck("A") });
  assert.match(edit, /Name the slides you animated in your reply/);
  const keynote = buildGenerationPrompt(resolveDeckDesign(deckFolder({ rules: { profile: "keynote" } })), {});
  assert.match(keynote, /at most 4 steps/, "a keynote's budget");
  const still = buildGenerationPrompt(resolveDeckDesign(deckFolder({ motion: { enabled: false } })), {});
  assert.match(still, /presents with motion off/);
  assert.doesNotMatch(still, /build step by step by default/);
});

test("the edit prompt sends only the targeted slides, the operation contract and the neighbours' titles", () => {
  const dir = deckFolder({ design: { pack: "neutral" } });
  const html = deck("Intro", "Target", "Outro");
  const prompt = buildEditPrompt(resolveDeckDesign(dir), {
    op: "EDIT",
    slides: [2],
    deckHtml: html,
    instruction: "Make it a comparison",
  });
  const context = prompt.slice(prompt.lastIndexOf("<slide-context>\n"), prompt.lastIndexOf("</slide-context>"));
  assert.match(context, /Target/);
  assert.doesNotMatch(context, /Intro|Outro/);
  assert.match(prompt, /Slide 1: Intro/);
  assert.match(prompt, /Slide 3: Outro/);
  assert.match(prompt, /EDIT: return a revised version of every slide/);
  assert.match(prompt, /"slide-step", slide_id, step: 2, steps: 5/, "a comment made at a step names the step");
  assert.match(prompt, /slide play <deck> <slide>\s+still\|steps\|cycle/);
  assert.match(prompt, /Make it a comparison/);
  assert.match(prompt, /--op EDIT --slides 2/);
  assert.deepEqual(EDIT_OPERATIONS, ["EDIT", "ADD", "EXPAND"]);
});

test("an ADD prompt needs no slide context, only where the new slides go", () => {
  const prompt = buildEditPrompt(resolveDeckDesign(deckFolder({})), {
    op: "ADD",
    after: 2,
    deckHtml: deck("A", "B", "C"),
  });
  assert.match(prompt, /after slide 2/);
  assert.doesNotMatch(prompt, /<slide-context>\n<div/);
  assert.match(prompt, /--op ADD --after 2/);
});

test("EDIT that keeps a chart's canvas id replaces the old chart script with the new one", () => {
  const before = deck("A", "Chart").replace(
    "Chart</h2></div>",
    'Chart</h2><canvas id="c-2"></canvas></div>\n<script data-slide-scripts>// Canvas: c-2\nold();</script>',
  );
  const { html } = applyOperation(before, {
    op: "EDIT",
    slides: [2],
    fragment:
      '<div class="slide"><h2>Chart v2</h2><canvas id="c-2"></canvas></div><script data-slide-scripts>// Canvas: c-2\nfresh();</script>',
  });
  assert.doesNotMatch(html, /old\(\)/);
  assert.match(html, /fresh\(\)/);
});
