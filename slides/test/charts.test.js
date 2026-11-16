// Chart.js is loaded only while a slide has a chart, from a pinned URL (charts.js).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runApply } from "../src/apply.js";
import { CHART_JS_URL, chartJsMissing, deckHasCharts, syncChartScript } from "../src/charts.js";
import { resolveDeckDesign } from "../src/deck-config.js";
import { lintReport } from "../src/lint.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";
import { readSplitSource, SHELL_FILE, SLIDES_DIR } from "../src/slide-files.js";
import { runSplit } from "../src/split-commands.js";

// The author's preferences layer lives in the state directory; tests never read the real one.
process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(path.join(tmpdir(), "charts-state-"));

const UNPINNED = "https://cdn.jsdelivr.net/npm/chart.js";
const CHART_SLIDE = `<div class="slide slide-content"><h2>Throughput</h2><div class="chart-container"><canvas id="c-1-1"></canvas></div></div>
<script data-slide-scripts>
// Canvas: c-1-1
(function () { const el = document.getElementById("c-1-1"); if (!el) return; new Chart(el, {}); })();
</script>`;
const PLAIN_SLIDE = `<div class="slide slide-content"><h2>No chart here</h2></div>`;

function doc(head, body) {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n${head}<link rel="stylesheet" href="theme/theme.css">\n</head>\n<body class="deck">\n${body}\n</body>\n</html>\n`;
}

function newDeck() {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "charts-")), "deck");
  runNew([dir, "--title", "Charts"]);
  return dir;
}

test("a new deck loads no Chart.js, since none of its slides has a chart", () => {
  const html = readFileSync(path.join(newDeck(), "deck.html"), "utf8");
  assert.doesNotMatch(html, /chart\.js|chart\.umd/i);
  assert.equal(deckHasCharts(html), false);
});

test("syncChartScript adds the pinned tag before the theme when a slide has a chart", () => {
  const { html, change } = syncChartScript(doc("", CHART_SLIDE));
  assert.equal(change, "added");
  assert.ok(html.includes(`<script src="${CHART_JS_URL}"></script>\n<link rel="stylesheet" href="theme/theme.css">`));
  assert.match(CHART_JS_URL, /chart\.js@\d+\.\d+\.\d+\/dist\/chart\.umd\.min\.js$/, "the version is pinned");
  assert.deepEqual(syncChartScript(html), { html, change: null }, "a deck in step is left byte for byte");
});

test("syncChartScript pins the unpinned tag older decks were made with, and drops it with no chart", () => {
  const legacy = `<script src="${UNPINNED}"></script>\n`;
  const pinned = syncChartScript(doc(legacy, CHART_SLIDE));
  assert.equal(pinned.change, "pinned");
  assert.equal(pinned.html, doc(`<script src="${CHART_JS_URL}"></script>\n`, CHART_SLIDE));

  const removed = syncChartScript(doc(legacy, PLAIN_SLIDE));
  assert.equal(removed.change, "removed");
  assert.equal(removed.html, doc("", PLAIN_SLIDE), "only the tag line goes; every other byte stays");
});

test("syncChartScript never touches a Chart.js the author loads another way", () => {
  const vendored = `<script src="vendor/chart.umd.js"></script>\n`;
  assert.deepEqual(syncChartScript(doc(vendored, CHART_SLIDE)).change, null, "nothing added beside it");
  assert.deepEqual(syncChartScript(doc(vendored, PLAIN_SLIDE)).change, null, "and it is not removed");
  const both = syncChartScript(doc(`${vendored}<script src="${UNPINNED}"></script>\n`, CHART_SLIDE));
  assert.equal(both.change, "removed", "the managed copy beside it goes");
  assert.equal(both.html, doc(vendored, CHART_SLIDE));
});

test("apply adds Chart.js with the first chart slide and drops it with the last", async () => {
  const dir = newDeck();
  const draft = path.join(dir, "..", "draft.html");
  writeFileSync(draft, CHART_SLIDE);
  const added = await runApply([dir, "--op", "DRAFT", "--from", draft]);
  assert.equal(added.chart_js, "added");
  assert.ok(readFileSync(path.join(dir, "deck.html"), "utf8").includes(CHART_JS_URL));

  writeFileSync(draft, PLAIN_SLIDE);
  const removed = await runApply([dir, "--op", "DRAFT", "--from", draft]);
  assert.equal(removed.chart_js, "removed");
  assert.doesNotMatch(readFileSync(path.join(dir, "deck.html"), "utf8"), /chart\.js/);
});

test("review keeps a hand-edited deck's Chart.js in step, and a split deck's shell too", async () => {
  const dir = newDeck();
  const deckPath = path.join(dir, "deck.html");
  writeFileSync(deckPath, readFileSync(deckPath, "utf8").replace("</body>", `${CHART_SLIDE}\n</body>`));
  const design = resolveDeckDesign(dir);
  const before = lintReport(design, readFileSync(deckPath, "utf8"));
  assert.ok(
    before.findings.some((finding) => finding.check === "charts" && finding.severity === "warning"),
    "lint says the chart has no Chart.js to draw it",
  );
  const reviewed = await runReview([dir]);
  assert.equal(reviewed.chart_js, "added");
  assert.equal(chartJsMissing(readFileSync(deckPath, "utf8")), false);

  runSplit([dir]);
  const shellFile = path.join(dir, SLIDES_DIR, SHELL_FILE);
  const source = readSplitSource(dir);
  const chartUnit = source.order.find((id) => /<canvas/.test(source.units.get(id) ?? ""));
  assert.ok(chartUnit);
  writeFileSync(
    path.join(dir, SLIDES_DIR, `${chartUnit}.html`),
    PLAIN_SLIDE.replace('class="slide', `data-slide-id="${chartUnit}" class="slide`),
  );
  const again = await runReview([dir]);
  assert.equal(again.chart_js, "removed");
  assert.doesNotMatch(readFileSync(shellFile, "utf8"), /chart\.js/, "the shell, the split deck's head, drops it");
});
