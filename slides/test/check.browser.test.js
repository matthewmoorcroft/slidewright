// `deck check` measured in headless Chrome, on slides shaped like the FE Bar deck's. Opt-in, like
// the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/check.browser.test.js
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const STATE = mkdtempSync(path.join(tmpdir(), "check-state-"));
process.env.SLIDEWRIGHT_STATE_DIR = STATE;
test.after(() => rmSync(STATE, { recursive: true, force: true }));

const { runCheck } = await import("../src/check.js");
const { renumberDeck } = await import("../src/renumber.js");
const { deckShellHtml, runNew } = await import("../src/scaffold.js");

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

async function check(t, slides) {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "check-")), "deck");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  runNew([dir, "--design", "neutral"]);
  writeFileSync(path.join(dir, "deck.html"), renumberDeck(deckShellHtml({ title: "Check", slides })).html);
  const previous = process.exitCode;
  const result = await runCheck([dir]);
  const exitCode = process.exitCode;
  process.exitCode = previous;
  assert.equal(result.checked, true, result.reason);
  return { result, exitCode };
}

const node = (name) => `<div class="flow-node"><b>${name}</b>one line</div>`;

// FE Bar slide 4, "Six products, one connected flow": grouped nodes about 80px wide whose longer
// words ran across their borders while `deck check` passed.
const CROWDED_FLOW = `<div class="slide slide-content"><h2>Six products, one flow</h2>
<div class="lead">Events land, are scored and reach the people who act on them.</div>
<div class="flow fill">${node("Events")}<div class="flow-arrow">events</div>
<div class="flow-group"><span class="flow-group-label">Platform</span><div class="flow">
${["GenAI", "rationale", "Questions", "Approvals", "Dashboards", "Monitoring", "Lineage"].map(node).join("")}
</div></div><div class="flow-arrow">alerts</div>${node("Teams")}</div></div>`;

const ROOMY_FLOW = `<div class="slide slide-content"><h2>Three steps, one flow</h2>
<div class="lead">Events land, are scored and reach the people who act on them.</div>
<div class="flow fill">${node("Ingest")}<div class="flow-arrow">events</div>${node("Score")}<div class="flow-arrow">alerts</div>${node("Act")}</div></div>`;

test(
  "deck check fails text that spills out of a narrow flow node, and passes the same flow with room",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { result, exitCode } = await check(t, `${CROWDED_FLOW}\n${ROOMY_FLOW}`);
    const spills = result.layout.filter((finding) => finding.check === "spill");
    assert.ok(spills.length > 0, JSON.stringify(result.layout));
    assert.ok(
      spills.every((finding) => finding.slide === 1 && finding.severity === "error"),
      JSON.stringify(spills),
    );
    assert.ok(
      spills.some((finding) =>
        /spills \d+px out of its box: "(rationale|Questions|Dashboards|Monitoring)/.test(finding.message),
      ),
      spills.map((finding) => finding.message).join("\n"),
    );
    assert.equal(exitCode, 4, "a spill is a defect, like clipped text");
  },
);

// FE Bar slide 10, "What the journey costs to run": each value wrapped onto a second line.
const metric = (value, label) =>
  `<div class="metric track-1"><div class="metric-value">${value}</div><div class="metric-label">${label}</div></div>`;
const WRAPPING_METRICS = `<div class="slide slide-content"><h2>What a journey costs</h2>
<div class="lead">The run costs cents per journey and little per month.</div>
<div class="metric-strip fill">${metric("USD 0.65", "per journey")}${metric("USD 0.002", "per event")}${metric("USD 1,250", "per month")}${metric("USD 14,900", "per year")}</div></div>`;
const SHORT_METRICS = `<div class="slide slide-content"><h2>What a journey costs</h2>
<div class="lead">The run costs cents per journey and little per month.</div>
<div class="metric-strip fill">${metric("$0.65", "per journey")}${metric("$1.3K", "per month")}${metric("$15K", "per year")}</div></div>`;

test(
  "deck check warns when a big number wraps, and is quiet when it fits on one line",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { result } = await check(
      t,
      `${WRAPPING_METRICS}\n${SHORT_METRICS}\n<div class="slide slide-content"><h2>Hero</h2><div class="lead">One number.</div><div class="fill" style="width:220px"><div class="one-line" style="font-size:96px">USD 1,250,000</div></div></div>\n<div class="slide slide-content"><h2>Units</h2><div class="lead">A unit in a smaller size.</div><div class="metric-strip fill">${metric('0.65<span style="font-size:20px"> USD</span>', "per journey")}${metric('1.3<span style="font-size:20px">K</span>', "per month")}</div></div>`,
    );
    const wraps = result.layout.filter((finding) => finding.check === "one-line");
    assert.ok(
      wraps.some((finding) => finding.slide === 1 && /"USD [\d.,]+" wraps to 2 lines/.test(finding.message)),
      JSON.stringify(result.layout),
    );
    assert.ok(wraps.every((finding) => finding.severity === "warning"));
    assert.deepEqual(
      wraps.filter((finding) => finding.slide === 2),
      [],
      "short values on one line are fine",
    );
    assert.deepEqual(
      wraps.filter((finding) => finding.slide === 4),
      [],
      "a smaller unit beside the number sits on the same line",
    );
    assert.ok(
      wraps.some((finding) => finding.slide === 3 && /"USD 1,250,000" wraps/.test(finding.message)),
      "any element marked .one-line is held to one line too",
    );
  },
);

// A return arrow from a later node back to an earlier one (the FE Bar flow's approvals).
const loop = (from, to) => `<div class="slide slide-content"><h2>How the loop closes</h2>
<div class="lead">Corrections from review go back to the step that proposed them.</div>
<div class="flow-loop fill"><div class="flow">${node("Collect")}<div class="flow-arrow">requests</div>${node("Decide")}<div class="flow-arrow">proposals</div>${node("Review")}<div class="flow-arrow">approved</div>${node("Act")}</div>
<div class="flow-return" style="--from: ${from}; --to: ${to}">corrections feed back<span class="flow-return-head"></span></div></div></div>`;

test(
  "deck check warns when a return arrow's leg stands under no node, and names the node centres",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { result } = await check(t, `${loop("64%", "36%")}\n${loop("50%", "36%")}`);
    const loops = result.layout.filter((finding) => finding.check === "flow-return");
    assert.deepEqual(
      loops.map(({ slide, severity }) => ({ slide, severity })),
      [{ slide: 2, severity: "warning" }],
      JSON.stringify(result.layout),
    );
    assert.match(
      loops[0].message,
      /a leg at 50% under no node; set --from and --to to node centres \(9%, 36%, 64%, 91%\)/,
    );
    assert.deepEqual(
      result.layout.filter((finding) => finding.check === "spill"),
      [],
      "the arrow's label fits inside the U",
    );
  },
);

// A reflowing scene: at step 1 a tall block takes the space a short one takes once it has gone,
// so only step 1 runs off the frame. The finished slide fits.
const REFLOW_OVER = `<div class="slide slide-content" data-step-transition="morph"><h2>A scene</h2>
<div class="lead">Something tall leaves before the end.</div>
<div style="flex:none;height:900px" data-step="1" data-step-out="2">Tall at step 1</div><div style="flex:none;height:120px" data-step="2">Short</div></div>`;
// A fixed box in a reflowing scene whose text is longer at step 1 than at the end. (Without
// reflow, text that leaves keeps its space while hidden, so the finished box is clipped too.)
const CLIPPED_AT_STEP = `<div class="slide slide-content" data-step-transition="morph"><h2>A box</h2><div class="lead">Its text changes per step.</div>
<div style="height:48px;overflow:hidden;width:240px;font-size:18px;line-height:24px">
<span data-step="1" data-step-out="2">A first line, then a second line and a third line that the box cuts off</span>
<span data-step="2">One line</span></div></div>`;
// A build whose last part sits on the bottom edge: before it arrives it waits 12px lower, which
// must not read as running off the frame.
const BOTTOM_BUILD = `<div class="slide slide-content"><h2>A build</h2><div class="lead">Its last part sits at the bottom.</div>
<div class="fill">Body</div><div style="position:absolute;left:64px;right:64px;bottom:0;height:40px;background:#eee" data-step="1">Footer band</div></div>`;

test(
  "deck check measures each step of a stepped slide and names the step a defect is at",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const { result, exitCode } = await check(t, `${REFLOW_OVER}\n${CLIPPED_AT_STEP}\n${BOTTOM_BUILD}`);
    assert.deepEqual(
      result.overflowing.map(({ slide, steps }) => ({ slide, steps })),
      [{ slide: "slide-1", steps: [1] }],
      JSON.stringify(result.overflowing),
    );
    const clipped = result.layout.filter((finding) => finding.check === "clipped");
    assert.deepEqual(
      clipped.map(({ slide, severity }) => ({ slide, severity })),
      [{ slide: 2, severity: "error" }],
      JSON.stringify(result.layout),
    );
    assert.match(clipped[0].message, /^at step 1: text clipped by \d+px inside a box/);
    assert.equal(exitCode, 4, "a defect at a step is a defect");
    assert.deepEqual(
      result.layout.filter((finding) => finding.slide === 3 && finding.severity === "error"),
      [],
      "a part waiting to arrive is not off the frame",
    );
  },
);
