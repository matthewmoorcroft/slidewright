// Every built-in template, measured in headless Chrome. Opt-in, like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/templates.browser.test.js
// A template teaches the layout an agent copies, so each one must pass `deck lint` and
// `deck check` in every colour style its pack declares, with the default rules.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const STATE = mkdtempSync(path.join(tmpdir(), "templates-state-"));
process.env.SLIDEWRIGHT_STATE_DIR = STATE;
test.after(() => rmSync(STATE, { recursive: true, force: true }));

const { syncChartScript } = await import("../src/charts.js");
const { runCheck } = await import("../src/check.js");
const { listPacks, packThemes } = await import("../src/design-packs.js");
const { renumberDeck } = await import("../src/renumber.js");
const { deckShellHtml, runNew } = await import("../src/scaffold.js");
const { listTemplates, templateSlideHtml } = await import("../src/templates.js");

const { housePack } = await import("./fixtures/fixture-pack.js");

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

/** A deck of every template in the pack, in one colour style. */
function templateDeck(t, pack, theme) {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "templates-")), "deck");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  runNew([dir, "--design", pack.name, ...(theme ? ["--theme", theme] : [])]);
  const templates = listTemplates(pack);
  const slides = templates.map((template) => templateSlideHtml(pack, template.slug)).join("\n");
  // Through the same Chart.js sync as apply and review, so the chart template draws.
  const html = syncChartScript(renumberDeck(deckShellHtml({ title: "Templates", slides })).html).html;
  writeFileSync(path.join(dir, "deck.html"), html);
  return { dir, slugs: templates.map((template) => template.slug) };
}

for (const pack of listPacks()) {
  for (const theme of packThemes(pack)) {
    test(
      `every ${pack.name} template passes lint and check in the ${theme.label} style`,
      { skip: !runBrowserE2e, timeout: 120_000 },
      async (t) => {
        const { dir, slugs } = templateDeck(t, pack, theme.name);
        const previous = process.exitCode;
        const result = await runCheck([dir]);
        process.exitCode = previous;
        assert.equal(result.checked, true, result.reason);
        const named = (findings) => findings.map((finding) => `${slugs[finding.slide - 1]}: ${finding.message}`);
        assert.deepEqual(result.overflowing, []);
        assert.deepEqual(named(result.layout), []);
        // A template is its pack's sample text, so the check that keeps that text out of a
        // finished deck is the one finding a template is expected to have.
        const findings = result.principles.findings.filter((finding) => finding.check !== "template-text");
        assert.deepEqual(named(findings), []);
      },
    );
  }
}

test(
  "deck check flags low-contrast text and a mid-tone on a mid-tone of another hue",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    // The colour checks are a pack's choice, so this runs on the fixture house pack that turns them on.
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "colour-")), "deck");
    t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
    runNew([dir, "--design", housePack()]);
    const style = "position:absolute;left:96px;width:400px;padding:16px;font-size:16px";
    writeFileSync(
      path.join(dir, "deck.html"),
      renumberDeck(
        deckShellHtml({
          title: "Colour",
          slides: `<div class="slide slide-cover"><h1>Colour</h1>
<p style="${style};top:300px;background:#f9f7f4;color:#e8590c">Small orange text on oat</p>
<div style="${style};top:420px;background:#00a972"><span style="display:block;background:#98102a;color:#fff">Maroon box on green</span></div>
<p style="${style};top:560px;background:#f9f7f4;color:#1b3139">Navy text on oat passes</p></div>`,
        }),
      ).html,
    );
    const previous = process.exitCode;
    const result = await runCheck([dir]);
    process.exitCode = previous;
    const messages = result.layout.map((finding) => `${finding.check}: ${finding.message}`);
    assert.ok(
      messages.some((line) => /^contrast: text at 3\.\d:1 contrast, #e8590c on #f9f7f4/.test(line)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((line) => /^colour: a box in #98102a sits on #00a972/.test(line)),
      messages.join("\n"),
    );
    assert.ok(!messages.some((line) => /Navy text/.test(line)));
  },
);
