// Native builds in the PowerPoint and Google Slides exports (pptx-animate.js), and which slides
// get them (motionPlan in export.js). The browser half, from a real deck, is in
// export.browser.test.js.
import assert from "node:assert/strict";
import test from "node:test";

import { motionPlan } from "../src/export.js";
import {
  addNativeAnimations,
  buildShapeIds,
  EFFECTS,
  planClicks,
  presetFor,
  timingXml,
  unsupportedEffects,
} from "../src/pptx-animate.js";
import { addNativeSlide, createPresentation, writePresentation } from "../src/pptx-build.js";
import { readZip } from "../src/zip.js";

const box = (build, extra = {}) => ({
  type: "shape",
  x: 80,
  y: 200,
  w: 300,
  h: 120,
  radius: 0,
  fill: { color: "E8EEF2", alpha: 1 },
  line: null,
  ...(build ? { build } : {}),
  ...extra,
});
const build = (at, effect = "", { out = null, outEffect = "", rank = 0 } = {}) => ({
  at,
  out,
  effect,
  outEffect,
  rank,
});

/**
 * Checks that markup nests: every tag opened is closed in order. The timing is written as text, so
 * a missing close would make PowerPoint offer to repair the file.
 */
function assertNested(xml) {
  const stack = [];
  for (const match of xml.matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
    const [, closing, name, selfClosing] = match;
    if (name.startsWith("?")) continue;
    if (selfClosing) continue;
    if (closing) assert.equal(stack.pop(), name, `</${name}> closes what it opened`);
    else stack.push(name);
  }
  assert.deepEqual(stack, [], "every element is closed");
}

/** The behaviours of the effect on one shape: its preset, node type, delay and what it animates. */
function effectOn(timing, spid) {
  const pars = [
    ...timing.matchAll(/<p:par><p:cTn id="\d+" (presetID="[^>]*)>([\s\S]*?)<\/p:childTnLst><\/p:cTn><\/p:par>/g),
  ];
  const hit = pars.find(([, , body]) => body.includes(`spid="${spid}"`));
  assert.ok(hit, `an effect on shape ${spid}`);
  const attrs = Object.fromEntries([...hit[1].matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
  return {
    ...attrs,
    delay: /<p:cond delay="(\d+)"\/>/.exec(hit[2])?.[1],
    filters: [...hit[2].matchAll(/filter="([^"]+)"/g)].map((m) => m[1]),
    attrs: [...hit[2].matchAll(/<p:attrName>([^<]+)<\/p:attrName>/g)].map((m) => m[1]),
    values: [...hit[2].matchAll(/<p:strVal val="([^"]+)"\/>/g)].map((m) => m[1]),
  };
}

test("each data-effect has a PowerPoint preset; Google Slides keeps only those it has", () => {
  assert.deepEqual(Object.keys(EFFECTS.powerpoint).sort(), ["draw", "draw-down", "fade", "grow", "rise", "slide-out"]);
  assert.equal(presetFor("", "powerpoint")?.name, "Float In", "rise is the default");
  assert.equal(presetFor("draw", "powerpoint")?.name, "Wipe from left");
  assert.equal(presetFor("draw-down", "powerpoint")?.name, "Wipe from top");
  assert.equal(presetFor("grow", "powerpoint")?.name, "Zoom");
  assert.equal(presetFor("slide-out", "powerpoint")?.name, "Fly In from right");
  // Google turns Float into Fade, so rise asks for Fade there; it has no Wipe at all.
  assert.equal(presetFor("rise", "google")?.name, "Fade");
  assert.equal(presetFor("draw", "google"), null);
  assert.equal(presetFor("draw-down", "google"), null);
  assert.equal(presetFor("sparkle", "powerpoint"), null, "an unknown effect has no native form");
  const builds = [build(1), build(2, "draw"), build(0, "", { out: 2, outEffect: "draw-down" })];
  assert.deepEqual(unsupportedEffects(builds, "powerpoint"), []);
  assert.deepEqual(unsupportedEffects(builds, "google"), ["draw", "draw-down"]);
});

test("builds become one click per step: arrivals staggered in slide order, exits at once", () => {
  const clicks = planClicks([
    { id: 5, ...build(2, "fade", { rank: 3 }) },
    { id: 3, ...build(1, "", { rank: 1 }) },
    { id: 4, ...build(1, "", { rank: 1 }) },
    { id: 6, ...build(1, "grow", { rank: 2 }) },
    { id: 7, ...build(0, "", { out: 2, outEffect: "fade", rank: 0 }) },
    { id: 8, ...build(1, "", { out: 3, rank: 4 }) },
    { id: 9, ...build(0) },
  ]);
  assert.deepEqual(
    clicks.map((click) => click.step),
    [1, 2, 3],
    "step 0 parts are there from the start",
  );
  assert.deepEqual(clicks[0].effects, [
    { id: 3, exit: false, effect: "", order: 0 },
    { id: 4, exit: false, effect: "", order: 0 },
    { id: 6, exit: false, effect: "grow", order: 1 },
    { id: 8, exit: false, effect: "", order: 2 },
  ]);
  assert.deepEqual(clicks[1].effects, [
    { id: 5, exit: false, effect: "fade", order: 0 },
    { id: 7, exit: true, effect: "fade", order: 0 },
  ]);
  assert.deepEqual(clicks[2].effects, [{ id: 8, exit: true, effect: "", order: 0 }]);
});

test("the timing plays each effect as its PowerPoint preset, with the deck's duration, stagger and distance", () => {
  const clicks = planClicks([
    { id: 3, ...build(1, "", { rank: 0 }) },
    { id: 4, ...build(1, "fade", { rank: 1 }) },
    { id: 5, ...build(2, "draw", { rank: 2 }) },
    { id: 6, ...build(2, "draw-down", { rank: 3 }) },
    { id: 7, ...build(3, "grow", { rank: 4 }) },
    { id: 8, ...build(3, "slide-out", { rank: 5 }) },
    { id: 9, ...build(0, "", { out: 3, outEffect: "fade", rank: 6 }) },
    { id: 10, ...build(1, "draw", { out: 3, outEffect: "draw", rank: 7 }) },
  ]);
  const xml = timingXml(clicks, {
    target: "powerpoint",
    duration: 600,
    stagger: 100,
    distance: 24,
    textIds: new Set([3, 4]),
  });
  assertNested(xml);
  assert.match(xml, /^<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">/);
  assert.match(xml, /<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq">/);
  assert.match(
    xml,
    /<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt\/><\/p:tgtEl><\/p:cond><\/p:prevCondLst>/,
  );
  assert.match(xml, /<p:nextCondLst><p:cond evt="onNext" delay="0">/);
  assert.equal((xml.match(/<p:cond delay="indefinite"\/>/g) ?? []).length, 3, "three clicks");
  assert.equal((xml.match(/nodeType="clickEffect"/g) ?? []).length, 3, "each click starts with one click effect");
  const ids = [...xml.matchAll(/<p:cTn id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(new Set(ids).size, ids.length, "every time node id is unique");

  const rise = effectOn(xml, 3);
  assert.equal(rise.presetID, "42");
  assert.equal(rise.presetClass, "entr");
  assert.equal(rise.nodeType, "clickEffect");
  assert.deepEqual(rise.filters, ["fade"]);
  assert.deepEqual(rise.attrs, ["style.visibility", "ppt_x", "ppt_y"]);
  assert.deepEqual(rise.values, ["visible", "#ppt_x", "#ppt_x", "#ppt_y+0.0333", "#ppt_y"], "24px of 720 below");
  assert.match(xml, /<p:cTn id="\d+" dur="600"\/>/, "the deck's duration");

  const fade = effectOn(xml, 4);
  assert.equal(fade.presetID, "10");
  assert.equal(fade.nodeType, "withEffect");
  assert.equal(fade.delay, "100", "the next element starts one stagger later");
  assert.deepEqual(fade.attrs, ["style.visibility"]);

  const draw = effectOn(xml, 5);
  assert.equal(draw.presetID, "22");
  assert.equal(draw.presetSubtype, "8");
  assert.deepEqual(draw.filters, ["wipe(right)"], "drawn from the left");
  const drawDown = effectOn(xml, 6);
  assert.equal(drawDown.presetSubtype, "1");
  assert.deepEqual(drawDown.filters, ["wipe(down)"], "drawn from the top");

  const grow = effectOn(xml, 7);
  assert.equal(grow.presetID, "53");
  assert.deepEqual(grow.attrs, ["style.visibility", "ppt_w", "ppt_h"]);
  assert.deepEqual(grow.values, ["visible", "#ppt_w*0.92", "#ppt_w", "#ppt_h*0.92", "#ppt_h"]);

  const slideOut = effectOn(xml, 8);
  assert.equal(slideOut.presetID, "2");
  assert.equal(slideOut.presetSubtype, "2");
  assert.deepEqual(
    slideOut.values,
    ["visible", "#ppt_x+0.075", "#ppt_x", "#ppt_y", "#ppt_y"],
    "four times the distance",
  );

  // An exit plays the arrival backwards and then hides the part, as PowerPoint's exits do.
  const leaves = effectOn(xml, 9);
  assert.equal(leaves.presetClass, "exit");
  assert.equal(leaves.presetID, "10");
  assert.equal(leaves.grpId, "1");
  assert.match(xml, /<p:animEffect transition="out" filter="fade">/);
  assert.match(
    xml,
    /<p:cond delay="599"\/><\/p:stCondLst><\/p:cTn><p:tgtEl><p:spTgt spid="9"\/><\/p:tgtEl><p:attrNameLst><p:attrName>style\.visibility<\/p:attrName><\/p:attrNameLst><\/p:cBhvr><p:to><p:strVal val="hidden"\/>/,
  );
  assert.match(xml, /filter="wipe\(left\)"/, "a drawn part leaves the way it came");

  // Only shapes are listed as builds, once per way in or out.
  assert.match(
    xml,
    /<p:bldLst><p:bldP spid="3" grpId="0" animBg="1"\/><p:bldP spid="4" grpId="0" animBg="1"\/><\/p:bldLst><\/p:timing>$/,
  );
  assert.equal(timingXml([], { target: "powerpoint" }), "", "no clicks, no timing");
});

test("built parts are named, and the timing lands in each slide after clrMapOvr, aimed at their ids", async () => {
  const pptx = createPresentation({ title: "Builds" });
  const builds = [];
  const record = {
    width: 1280,
    height: 720,
    items: [
      box(null),
      box(build(1)),
      {
        type: "text",
        x: 80,
        y: 200,
        w: 300,
        h: 40,
        align: "left",
        lineHeight: 0,
        bullet: null,
        runs: [{ text: "Arrives", font: "Arial", size: 24, color: "1B3139", alpha: 1 }],
        build: build(1),
      },
      box(build(2, "fade", { rank: 1 })),
      box(build(0, "", { out: 2, rank: 2 })),
    ],
  };
  addNativeSlide(pptx, record, new Map(), { builds });
  addNativeSlide(pptx, { width: 1280, height: 720, items: [box(null)] }, new Map());
  assert.deepEqual(
    builds.map((entry) => [entry.n, entry.at, entry.out]),
    [
      [1, 1, null],
      [2, 1, null],
      [3, 2, null],
      [4, 0, 2],
    ],
  );
  const bytes = await writePresentation(pptx);
  const { bytes: animated, slides } = addNativeAnimations(bytes, [{ index: 1, builds, motion: { duration: 450 } }], {
    target: "powerpoint",
  });
  assert.deepEqual(slides, [{ index: 1, clicks: 2, effects: ["Float In", "Fade", "Float Out"] }]);
  const files = new Map(readZip(animated).map((entry) => [entry.name, entry.data.toString("utf8")]));
  const slide1 = files.get("ppt/slides/slide1.xml") ?? "";
  assertNested(slide1);
  const { ids } = buildShapeIds(slide1);
  assert.equal(ids.size, 4);
  const shapeIds = new Set([...slide1.matchAll(/<p:cNvPr id="(\d+)"/g)].map((m) => m[1]));
  for (const [, spid] of slide1.matchAll(/<p:spTgt spid="(\d+)"\/>/g)) assert.ok(shapeIds.has(spid), `shape ${spid}`);
  // CT_Slide's order: cSld, clrMapOvr, transition, timing, extLst.
  const order = [...slide1.matchAll(/<p:(cSld|clrMapOvr|transition|timing|extLst)\b/g)].map((m) => m[1]);
  assert.deepEqual(order, ["cSld", "clrMapOvr", "timing"]);
  assert.match(slide1, /<\/p:timing><\/p:sld>$/);
  assert.doesNotMatch(files.get("ppt/slides/slide2.xml") ?? "", /<p:timing/, "a still slide has none");
  // Writing twice never doubles a slide's timing.
  const again = addNativeAnimations(animated, [{ index: 1, builds }], { target: "powerpoint" });
  assert.deepEqual(again.slides, []);
});

test("which moving slides can be native: a cycle, a morph, a reflowing scene and a spotlight are GIFs", () => {
  const html = `<body>
<div class="slide"><p data-step="1">a</p></div>
<div class="slide" data-play="cycle"><p data-step="1">b</p></div>
<div class="slide" data-transition="morph"><p>c</p></div>
<div class="slide" data-step-transition="morph"><p data-step="1">d</p></div>
<div class="slide" data-spotlight><p data-step="1">e</p></div>
<div class="slide" data-play="still"><p data-step="1">f</p></div>
<div class="slide"><p>g</p></div>
<div class="slide" data-steps="3"><p>h</p></div>
</body>`;
  const plans = motionPlan(html);
  assert.deepEqual([...plans.keys()], [1, 2, 3, 4, 5, 8], "a still slide and a slide with no motion are not listed");
  assert.deepEqual(plans.get(1), { plan: "native" });
  assert.equal(plans.get(2)?.plan, "gif");
  assert.match(String(plans.get(2)?.reason), /cycle/);
  assert.match(String(plans.get(3)?.reason), /entered by a morph/);
  assert.match(String(plans.get(4)?.reason), /morph scene/);
  assert.match(String(plans.get(5)?.reason), /spotlight/);
  assert.deepEqual(plans.get(8), { plan: "native" }, "a scene is found in the browser, by measuring its steps");
  assert.equal(motionPlan(html, { play: "cycle" }).get(1)?.plan, "gif", "the deck's own play mode counts");
  const off = motionPlan(html, { enabled: false });
  assert.deepEqual(off.get(1), { plan: "finished", reason: "the deck's motion is off" });
});
