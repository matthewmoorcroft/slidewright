// Design principles: the principles.json format, its Markdown twin, the mechanical lint, and the
// principles reaching the authoring prompts, `deck lint`, `deck check` and `deck review`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { decode } from "@toon-format/toon";
import * as cheerio from "cheerio";

import { resolveDeckDesign } from "../src/deck-config.js";
import { builtInPacksDir, listPacks, packTokens, resolvePack } from "../src/design-packs.js";
import {
  lintDeck,
  loadPrinciples,
  normalizePrinciples,
  phrasePattern,
  PRINCIPLES_MD,
  renderPrinciplesMarkdown,
} from "../src/principles.js";
import { buildEditPrompt, buildGenerationPrompt } from "../src/prompt-modules.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import { listTemplates, templateSamples, templateSlideHtml } from "../src/templates.js";
import { housePack } from "./fixtures/fixture-pack.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "slides-state-"));

const CLI = fileURLToPath(new URL("../../bin/slidewright.js", import.meta.url));

const house = () => loadPrinciples(resolvePack(housePack()));

function slides(...bodies) {
  return `<!doctype html><html><head><title>t</title></head><body class="deck">${bodies
    .map((body, i) => `<div class="slide slide-content" id="slide-${i + 1}" data-slide-index="${i + 1}">${body}</div>`)
    .join("\n")}</body></html>`;
}

function newDeck(design = housePack()) {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "principles-")), "deck");
  runNew([dir, "--title", "Principles deck", "--design", design]);
  return dir;
}

test("every built-in pack has valid principles whose principles.md is generated from them", () => {
  for (const pack of listPacks()) {
    const principles = loadPrinciples(pack);
    assert.ok(principles, `${pack.name} has principles`);
    assert.ok(principles.sections.length >= 3);
    assert.equal(readFileSync(path.join(pack.dir, PRINCIPLES_MD), "utf8"), renderPrinciplesMarkdown(principles));
    const tokens = packTokens(pack);
    for (const entry of [...principles.colors, ...principles.type]) {
      assert.ok(tokens.has(entry.token), `${pack.name} principles name ${entry.token}, which it defines`);
    }
  }
});

test("a pack's principles carry layout, density and colour sections and a house-style check set", () => {
  const principles = house();
  const ids = principles.sections.map((section) => section.id);
  for (const id of ["layout", "density", "colour", "words"]) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes("status"), "status badges are the author's to define, not the brand's");
  assert.deepEqual(principles.checks.layout, { minContrast: 4.5, mixedMidTones: true });
  assert.ok(principles.checks.characters.some((entry) => entry.char === "\u2014"));
  assert.ok(principles.colors.length > 0);
  assert.doesNotMatch(
    JSON.stringify({ ...principles, checks: null }),
    /\u2014/,
    "the principles follow their own em dash rule",
  );
});

test("normalizePrinciples names the first problem in a malformed file", () => {
  const valid = JSON.parse(readFileSync(path.join(builtInPacksDir(), "neutral", "principles.json"), "utf8"));
  assert.throws(() => normalizePrinciples({ ...valid, version: 2 }), /version must be 1/);
  assert.throws(() => normalizePrinciples({ ...valid, sections: [] }), /sections must be a list/);
  assert.throws(
    () => normalizePrinciples({ ...valid, sections: [{ id: "Bad Id", title: "x", rules: ["y"] }] }),
    /lowercase slug/,
  );
  assert.throws(() => normalizePrinciples({ ...valid, checks: { density: { wordsPerSlide: 0 } } }), /whole number/);
  assert.throws(() => normalizePrinciples({ ...valid, checks: { density: { words: 3 } } }), /not a known budget/);
  assert.throws(
    () => normalizePrinciples({ ...valid, colors: [{ token: "accent", name: "A", meaning: "b" }] }),
    /--token/,
  );
});

test("phrase patterns match acronyms in capitals only, and whole words only", () => {
  assert.ok(phrasePattern("GA").test("now GA in jobs"));
  assert.equal(phrasePattern("GA").test("a GAP in the plan"), false);
  assert.equal(phrasePattern("GA").test("mega"), false);
  assert.ok(phrasePattern("Public Preview").test("in public  preview"));
  assert.ok(phrasePattern("(docs)").test("as low as 5 ms (docs);"));
});

test("the lint flags em dashes, disallowed labels, source tags, old names and emoji, per slide", () => {
  const html = slides(
    `<h2>Latency — as low as 5 ms</h2><p>Real-Time Mode is GA and in Public Preview for pipelines (docs)</p>`,
    `<h2>Pipeline Rewind <span class="status status-beta">Beta</span></h2><div class="cd">Docs: do not enable it</div>`,
    `<h2>Formerly Old Pipelines</h2><p>Ship it 🚀</p>`,
    `<h2>Event sources: Kafka and Kinesis</h2><p>A GAP analysis, in Private Preview</p><div class="speaker-notes">Source: the docs — keep</div>`,
  );
  // Status labels come from an author's layer (the pack sets none), merged over the pack's checks.
  const checks = {
    ...house().checks,
    statusLabels: { allowed: ["Private Preview", "Beta"], disallowed: ["Public Preview", "Generally Available", "GA"] },
  };
  const findings = lintDeck(html, house(), { checks });
  const on = (slide) => findings.filter((finding) => finding.slide === slide).map((finding) => finding.check);
  assert.deepEqual(on(1).sort(), ["character", "source-tag", "status-label", "status-label"]);
  assert.deepEqual(on(2), ["source-tag"]);
  assert.deepEqual(on(3).sort(), ["emoji", "term", "term"]);
  assert.deepEqual(on(4), [], "labels in prose, allowed labels and speaker notes are all fine");
  const dash = findings.find((finding) => finding.check === "character");
  assert.equal(dash.severity, "error");
  assert.match(dash.message, /em dash/);
  assert.match(dash.excerpt, /Latency — as low/);
});

test("the lint warns when a slide, a text block, a list or an item is over its budget", () => {
  const long = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  const html = slides(
    `<h2>Dense</h2><p>${long(40)}</p>`,
    `<h2>List</h2><ul>${Array.from({ length: 7 }, () => "<li>short item</li>").join("")}</ul>`,
    `<h2>Item</h2><ul><li>${long(25)}</li></ul>`,
    `<h2>Slide</h2>${Array.from({ length: 6 }, () => `<div class="track-card"><h3>Card</h3><ul><li>${long(15)}</li><li>${long(15)}</li></ul></div>`).join("")}`,
    `<h2>Code is not copy</h2><pre class="code-block">${long(200)}</pre><svg><text>${long(60)}</text></svg>`,
  );
  const findings = lintDeck(html, house());
  const on = (slide) => findings.filter((finding) => finding.slide === slide).map((finding) => finding.check);
  assert.deepEqual(on(1), ["density-block"]);
  assert.deepEqual(on(2), ["density-list"]);
  assert.deepEqual(on(3), ["density-item"]);
  assert.deepEqual(on(4), ["density-slide"]);
  assert.deepEqual(on(5), []);
  assert.ok(findings.every((finding) => finding.severity === "warning"));
});

test("a stepped slide's copy is counted at its busiest step, not summed over every step", () => {
  const long = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  // Narration that changes per step: one paragraph shows at a time.
  const narration = [0, 1, 2, 3]
    .map((k) => `<p${k ? ` data-step="${k}"` : ""} data-step-out="${k + 1}">${long(30)}</p>`)
    .join("");
  const html = slides(
    `<h2>Scene</h2>${narration}<p data-step="4">${long(30)}</p>`,
    `<h2>Build</h2><p data-step="1">${long(60)}</p><p data-step="2">${long(60)}</p><p data-step="3">${long(60)}</p>`,
  );
  const findings = lintDeck(html, house()).filter((finding) => finding.check === "density-slide");
  assert.deepEqual(
    findings.map((finding) => finding.slide),
    [2],
    "five steps of 30 words each are 30 words on the screen",
  );
  assert.match(findings[0].message, /^181 words of copy at step 3, over the budget of 150/);
});

test("the lint warns about a build with more steps than the budget", () => {
  const steps = (n) =>
    Array.from({ length: n }, (_, i) => `<div class="flow-node" data-step="${i + 1}">Stage</div>`).join("");
  const findings = lintDeck(slides(`<h2>Long</h2>${steps(7)}`, `<h2>Short</h2>${steps(6)}`), house());
  const over = findings.filter((finding) => finding.check === "density-steps");
  assert.deepEqual(
    over.map(({ slide, severity, message }) => ({ slide, severity, message })),
    [
      {
        slide: 1,
        severity: "warning",
        message: "a build of 7 steps, over the budget of 6; merge steps or split the slide",
      },
    ],
  );
});

test("the lint warns about motion that motion off and export cannot freeze, on every deck", () => {
  const html = `<!doctype html><html><head><title>t</title><script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script></head><body class="deck">
<div class="slide slide-content" id="slide-1"><h2>SMIL</h2><svg><circle r="4"><animate attributeName="r" from="4" to="8" dur="1s" repeatCount="indefinite"/></circle></svg></div>
<div class="slide slide-content" id="slide-2"><h2>A frame loop</h2><canvas></canvas><script>function draw() { requestAnimationFrame(draw); } draw();</script></div>
<div class="slide slide-content" id="slide-3"><h2>CSS and steps</h2><style>@keyframes pulse { to { opacity: .5; } } #slide-3 .dot { animation: pulse 1s infinite; }</style><div class="dot" data-step="1">a</div></div>
</body></html>`;
  const motion = lintDeck(html, null).filter((finding) => finding.check === "motion");
  assert.deepEqual(
    motion.map(({ slide, severity }) => ({ slide, severity })),
    [
      { slide: null, severity: "warning" },
      { slide: 1, severity: "warning" },
      { slide: 2, severity: "warning" },
    ],
    JSON.stringify(motion),
  );
  assert.match(motion[0].message, /gsap/);
  assert.match(motion[1].message, /<animate>/);
  assert.match(motion[2].message, /requestAnimationFrame/);
  for (const finding of motion) assert.match(finding.message, /data-step/);
});

test("the architecture template builds lane by lane, within the step budget, in every built-in pack", () => {
  for (const { name } of listPacks()) {
    const pack = resolvePack(name);
    const $ = cheerio.load(templateSlideHtml(pack, "architecture"));
    const steps = $("[data-step]")
      .toArray()
      .map((element) => Number($(element).attr("data-step")));
    assert.ok(steps.length >= 4, `${name}: its lanes arrive in turn`);
    assert.ok(Math.max(...steps) <= loadPrinciples(pack).checks.density.stepsPerSlide, name);
    assert.equal(
      $("[data-step-out]").length,
      0,
      `${name}: nothing leaves, so a host without the motion layer shows it whole`,
    );
    assert.ok($(".lane-link[data-effect='draw']").length > 0, `${name}: links draw in`);
  }
});

test("every template of a house-style pack follows the pack's own principles", () => {
  const pack = resolvePack(housePack());
  const principles = loadPrinciples(pack);
  for (const template of listTemplates(pack)) {
    const findings = lintDeck(readFileSync(path.join(pack.dir, template.entryPath), "utf8"), principles);
    assert.deepEqual(
      findings.filter((finding) => finding.severity === "error"),
      [],
      `${template.slug} breaks a principle`,
    );
  }
});

test("a pack without principles lints nothing", () => {
  assert.deepEqual(lintDeck(slides("<h2>Anything — goes 🚀</h2>"), null), []);
});

test("the generation and edit prompts carry the pack's principles, colour meanings and checks", () => {
  const design = resolveDeckDesign(newDeck());
  const generate = buildGenerationPrompt(design, { brief: "Streaming" });
  assert.match(generate, /DESIGN PRINCIPLES \(brand\/principles\.json/);
  assert.match(generate, /LAYOUT AND USE OF SPACE:/);
  assert.match(generate, /var\(--heading\) #[0-9a-f]{6}, Heading: Titles and emphasis/);
  assert.match(generate, /Text keeps at least 4\.5:1 contrast/);
  assert.doesNotMatch(generate, /Status labels:/);
  assert.match(generate, /deck lint <deck>/);
  assert.ok(
    generate.indexOf("DESIGN PRINCIPLES") > generate.indexOf("SLIDE RULES:"),
    "principles follow the generic rules, which they override",
  );
  const edit = buildEditPrompt(design, {
    op: "EDIT",
    slides: [1],
    deckHtml: readFileSync(path.join(design.dir, "deck.html"), "utf8"),
  });
  assert.match(edit, /DESIGN PRINCIPLES/);
  assert.match(edit, /No em dash/);
});

test("deck lint reports findings and exits 4 on errors; check and review carry the same result", async () => {
  const dir = newDeck();
  const deckFile = path.join(dir, "deck.html");
  const run = (...args) => spawnSync(process.execPath, [CLI, "deck", ...args], { encoding: "utf8" });
  const starters = run("lint", dir);
  assert.equal(starters.status, 4, "a new deck's starter slides are still the templates' sample text");
  assert.deepEqual(
    [...new Set(/** @type {any} */ (decode(starters.stdout)).findings.map((finding) => finding.check))],
    ["template-text"],
  );

  const own = `<div class="slide slide-content" id="slide-1" data-slide-index="1"><h2>Streaming costs</h2><p>Spend follows the event rate.</p></div>`;
  writeFileSync(
    deckFile,
    readFileSync(deckFile, "utf8").replace(/<div class="slide[\s\S]*<\/div>\s*(?=<\/body>)/, `${own}\n`),
  );
  const clean = run("lint", dir);
  assert.equal(clean.status, 0, clean.stdout);
  assert.equal(/** @type {any} */ (decode(clean.stdout)).errors, 0, "a deck in its own words passes");

  writeFileSync(deckFile, readFileSync(deckFile, "utf8").replace("</h2>", " — now GA (docs)</h2>"));
  const dirty = run("lint", dir);
  assert.equal(dirty.status, 4);
  const report = /** @type {any} */ (decode(dirty.stdout));
  assert.equal(report.errors, 2);
  assert.deepEqual(report.findings.map((finding) => finding.check).sort(), ["character", "source-tag"]);

  const check = run("check", deckFile);
  assert.equal(check.status, 4);
  assert.equal(/** @type {any} */ (decode(check.stdout)).principles.errors, 2);

  const review = await runReview([dir]);
  assert.match(review.principles, /2 errors against the Fixture design principles; run `slidewright deck lint /);
});

test("the lint flags unfilled placeholders on every deck: {{fields}}, TBD, TODO and XX", () => {
  const html = slides(
    "<h2>Events</h2><p>{{EVENTS}} events a day, {{QUARANTINED}} quarantined</p>",
    "<h2>Cost</h2><p>About USD XX a month, owner TBD</p>",
    "<h2>Fine</h2><p>The todo list, XXL sizes, 5XX errors and a template {{ in code }}</p><pre><code>{{ jinja }} # TODO</code></pre>",
  );
  const findings = lintDeck(html, null).filter((finding) => finding.check === "placeholder");
  assert.deepEqual(
    findings.map(({ slide, severity }) => ({ slide, severity })),
    [
      { slide: 1, severity: "error" },
      { slide: 2, severity: "error" },
      { slide: 3, severity: "error" },
    ],
  );
  assert.match(findings[0].message, /2 unfilled placeholders: \{\{EVENTS\}\}, \{\{QUARANTINED\}\}/);
  assert.match(findings[1].message, /XX, TBD/);
  assert.match(
    findings[2].message,
    /1 unfilled placeholder: \{\{ in code \}\}/,
    "code blocks and words like todo are not",
  );
});

test("deck lint flags text left from the pack's templates: a sample number, eyebrow or line", () => {
  // The FE Bar deck's draft: script fields never filled and the metric-strip template's samples.
  const dir = newDeck();
  const deckFile = path.join(dir, "deck.html");
  writeFileSync(
    deckFile,
    slides(
      `<div class="eyebrow">Section · Subsection</div><h2>Results in numbers</h2><div class="lead">Fewer incidents</div>
       <div class="metric-strip"><div class="metric"><div class="metric-value">{{EVENTS}}</div><div class="metric-label">Events a day</div></div>
       <div class="metric"><div class="metric-value">0.0x</div><div class="metric-label">What the second number counts</div></div></div>`,
      `<div class="eyebrow">Platform · Cost</div><h2>What the run costs</h2><p>USD 0.65 a journey</p>`,
    ),
  );
  const run = spawnSync(process.execPath, [CLI, "deck", "lint", dir], { encoding: "utf8" });
  assert.equal(run.status, 4, "placeholders are errors");
  const report = /** @type {any} */ (decode(run.stdout));
  const bySlide = (n) => report.findings.filter((finding) => finding.slide === n);
  assert.deepEqual(bySlide(2), [], "a slide in its own words passes");
  const first = bySlide(1);
  assert.ok(first.some((finding) => finding.check === "placeholder" && /\{\{EVENTS\}\}/.test(finding.message)));
  const sample = first.find((finding) => finding.check === "template-text" && finding.severity === "error");
  assert.ok(sample, JSON.stringify(first));
  for (const text of ["Section · Subsection", "0.0x", "What the second number counts"]) {
    assert.ok(sample.message.includes(`"${text}"`), `${text} is named: ${sample.message}`);
  }
  assert.ok(sample.message.includes('"Results in numbers"'), "the sample title is named in the same error");
});

test("a data table still showing the template's sample figures fails the lint", () => {
  const dir = newDeck();
  const pack = resolvePack(housePack());
  const table = templateSlideHtml(pack, "data-table")
    .replace("How the numbers scale", "How cost scales with the network")
    .replace(
      "What the figures show from the smallest row to the largest, in one line.",
      "Cost grows slower than traffic.",
    )
    .replace("Section · Subsection", "Platform · Cost");
  writeFileSync(path.join(dir, "deck.html"), slides(table.replace(/^<div class="slide[^>]*>|<\/div>$/g, "")));
  const run = spawnSync(process.execPath, [CLI, "deck", "lint", dir], { encoding: "utf8" });
  const report = /** @type {any} */ (decode(run.stdout));
  const sample = report.findings.find((finding) => finding.check === "template-text");
  assert.equal(run.status, 4);
  assert.match(sample?.message ?? "", /"0\.0M"/, "the sample figures are named");
});

test("every exact match of template sample text is an error, title to title and text to text", () => {
  const samples = templateSamples(resolvePack(housePack()));
  const html = slides(
    // The finished FE Bar deck titled a card "What it costs", which a template uses as a row label.
    "<h2>Run cost</h2><div class='card'><h3>What it costs</h3><p>Cents a journey.</p></div>",
    "<h2>Setup</h2><div class='card'><div class='cap-name'>What it costs</div><p>One short line</p></div>",
    "<h2>Results in numbers</h2><p>Fewer incidents each week.</p>",
  );
  const findings = lintDeck(html, null, { samples }).filter((finding) => finding.check === "template-text");
  assert.deepEqual(
    findings.map(({ slide, severity }) => ({ slide, severity })),
    [
      { slide: 2, severity: "error" },
      { slide: 3, severity: "error" },
    ],
    "a deck's own card title is not a template's row label",
  );
  assert.match(findings[0].message, /"What it costs", "One short line"/);
  assert.match(findings[1].message, /"Results in numbers"/, "a sample title left on the slide fails too");
});
