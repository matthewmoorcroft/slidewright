// Native builds in the PowerPoint and Google Slides exports. A stepped slide's parts arrive
// (data-step) and leave (data-step-out) as PowerPoint click animations on its editable shapes,
// one click per step, so the slide still edits and its build plays in a slide show. pptxgenjs has
// no animation API, so this edits the finished package as pptx-fonts.js does: each slide's parts
// carry a "Build <n>" name (pptx-build.js), and the slide gets a <p:timing> tree, the click
// sequence PowerPoint itself writes (ECMA-376 Part 1, 19.5, CT_SlideTiming), after <p:clrMapOvr>.
//
// Each data-effect maps to the closest PowerPoint preset, played with the deck's own duration,
// stagger and distance (MOTION_CSS tokens). Google Slides imports fewer: `EFFECTS.google` lists
// only what its own animation set has, and a slide using anything else exports as its GIF
// (export.js decides per slide and says why).
import { readZip, createZip } from "./zip.js";

/** How a part arrives or leaves when it names no data-effect (motion.js's default). */
export const DEFAULT_EFFECT = "rise";

// The presets, as PowerPoint's animation pane names them, with their ECMA-376 preset ids.
// `move` is how the part travels: "y" up from below, "x" in from the right, "scale" from smaller,
// each by the deck's own distance rather than the preset's default.
const PRESETS = {
  appear: { name: "Appear", presetID: 1, subtype: 0 },
  fade: { name: "Fade", presetID: 10, subtype: 0, fade: true },
  float: { name: "Float In", exitName: "Float Out", presetID: 42, subtype: 0, fade: true, move: "y" },
  wipeLeft: { name: "Wipe from left", exitName: "Wipe to left", presetID: 22, subtype: 8, wipe: "right" },
  wipeTop: { name: "Wipe from top", exitName: "Wipe to top", presetID: 22, subtype: 1, wipe: "down" },
  zoom: { name: "Zoom", presetID: 53, subtype: 16, fade: true, move: "scale" },
  flyRight: { name: "Fly In from right", exitName: "Fly Out to right", presetID: 2, subtype: 2, move: "x" },
};

/**
 * Which preset plays each data-effect, per target. A missing entry means the target has no
 * faithful native form, so the slide exports as its GIF. Google Slides' own animations are
 * Appear, Fade, Fly in and out, Zoom and Spin. Read back from Google after an import (Drive's
 * .pptx export of the converted file, 19 Nov 2026), Fade, Zoom, Fly In and Fade out stay native
 * with the click groups, staggers and durations kept, though Zoom then grows from nothing and Fly
 * In starts off the slide; Float In and Float Out become Fade, and Wipe becomes Fade too, which
 * loses a drawn line's direction, so a draw exports as its GIF there.
 */
export const EFFECTS = Object.freeze({
  powerpoint: Object.freeze({
    rise: "float",
    fade: "fade",
    draw: "wipeLeft",
    "draw-down": "wipeTop",
    grow: "zoom",
    "slide-out": "flyRight",
  }),
  google: Object.freeze({
    rise: "fade",
    fade: "fade",
    grow: "zoom",
    "slide-out": "flyRight",
  }),
});

/**
 * The preset a data-effect plays as for a target, or null when the target has none.
 * @param {string} effect a data-effect value ("" is the default)
 * @param {"powerpoint" | "google"} target
 */
export function presetFor(effect, target) {
  const key = EFFECTS[target][effect || DEFAULT_EFFECT];
  return key ? { key, ...PRESETS[key] } : null;
}

/** The effects a slide's builds use that the target cannot play natively. */
export function unsupportedEffects(builds, target) {
  const missing = new Set();
  for (const build of builds) {
    if (build.at > 0 && !presetFor(build.effect, target)) missing.add(build.effect || DEFAULT_EFFECT);
    if (build.out !== null && build.out > 0 && !presetFor(build.outEffect, target)) {
      missing.add(build.outEffect || DEFAULT_EFFECT);
    }
  }
  return [...missing];
}

/**
 * One slide's builds as clicks: for each step that changes something, in step order, what
 * arrives (staggered by document order, as the presenter does) and what leaves (all at once).
 * @param {Array<{ id: number, at: number, out: number | null, effect: string, outEffect: string, rank: number }>} builds
 *   one per shape: `id` its shape id, `at` the step it arrives at (0: there from the start), `out`
 *   the step it leaves at (null: never), `rank` its step element's place on the slide
 * @returns {Array<{ step: number, effects: Array<{ id: number, exit: boolean, effect: string, order: number }> }>}
 */
export function planClicks(builds) {
  /** @type {Map<number, Array<{ id: number, exit: boolean, effect: string, rank: number }>>} */
  const bySteps = new Map();
  const add = (step, entry) => {
    if (!bySteps.has(step)) bySteps.set(step, []);
    bySteps.get(step)?.push(entry);
  };
  for (const build of builds) {
    if (build.at > 0) add(build.at, { id: build.id, exit: false, effect: build.effect, rank: build.rank });
    if (build.out !== null && build.out > build.at) {
      add(build.out, { id: build.id, exit: true, effect: build.outEffect, rank: build.rank });
    }
  }
  return [...bySteps.keys()]
    .sort((a, b) => a - b)
    .map((step) => {
      const entries = /** @type {any[]} */ (bySteps.get(step));
      // Parts of one step element arrive together; the next element starts one stagger later.
      const ranks = [...new Set(entries.filter((entry) => !entry.exit).map((entry) => entry.rank))].sort(
        (a, b) => a - b,
      );
      return {
        step,
        effects: entries
          .map((entry) => ({
            id: entry.id,
            exit: entry.exit,
            effect: entry.effect,
            order: entry.exit ? 0 : ranks.indexOf(entry.rank),
          }))
          .sort((a, b) => a.order - b.order || Number(a.exit) - Number(b.exit) || a.id - b.id),
      };
    });
}

const round = (n) => Math.round(n * 10000) / 10000;

/**
 * The <p:timing> for one slide's clicks.
 * @param {ReturnType<typeof planClicks>} clicks
 * @param {{ target: "powerpoint" | "google", duration?: number, stagger?: number, distance?: number,
 *   slideWidth?: number, slideHeight?: number, textIds?: Set<number> }} options `duration` and
 *   `stagger` in ms and `distance` in px are the deck's motion tokens; `textIds` are the shapes
 *   (p:sp) the build list names, as PowerPoint lists each animated shape in <p:bldLst>
 */
export function timingXml(
  clicks,
  { target, duration = 450, stagger = 90, distance = 12, slideWidth = 1280, slideHeight = 720, textIds = new Set() },
) {
  if (!clicks.length) return "";
  let next = 3;
  const id = () => next++;
  const dur = Math.max(1, Math.round(duration));
  const tgt = (spid) => `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>`;
  const set = (spid, visible, delay) =>
    `<p:set><p:cBhvr><p:cTn id="${id()}" dur="1" fill="hold"><p:stCondLst><p:cond delay="${delay}"/></p:stCondLst></p:cTn>${tgt(spid)}<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="${visible ? "visible" : "hidden"}"/></p:to></p:set>`;
  const anim = (spid, attr, from, to) =>
    `<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="base"><p:cTn id="${id()}" dur="${dur}" fill="hold"/>${tgt(spid)}<p:attrNameLst><p:attrName>${attr}</p:attrName></p:attrNameLst></p:cBhvr><p:tavLst><p:tav tm="0"><p:val><p:strVal val="${from}"/></p:val></p:tav><p:tav tm="100000"><p:val><p:strVal val="${to}"/></p:val></p:tav></p:tavLst></p:anim>`;
  const filter = (spid, exit, name) =>
    `<p:animEffect transition="${exit ? "out" : "in"}" filter="${name}"><p:cBhvr><p:cTn id="${id()}" dur="${dur}"/>${tgt(spid)}</p:cBhvr></p:animEffect>`;
  const dy = round(distance / slideHeight);
  const dx = round((distance * 4) / slideWidth);

  // The behaviours of one preset on one shape. An exit plays the arrival backwards, then hides.
  function behaviours(preset, spid, exit) {
    const parts = [];
    if (!exit) parts.push(set(spid, true, 0));
    if (preset.fade) parts.push(filter(spid, exit, "fade"));
    if (preset.wipe)
      parts.push(filter(spid, exit, `wipe(${exit ? { right: "left", down: "up" }[preset.wipe] : preset.wipe})`));
    const move = (attr, away, home) => parts.push(exit ? anim(spid, attr, home, away) : anim(spid, attr, away, home));
    if (preset.move === "y") {
      move("ppt_x", "#ppt_x", "#ppt_x");
      move("ppt_y", `#ppt_y+${dy}`, "#ppt_y");
    } else if (preset.move === "x") {
      move("ppt_x", `#ppt_x+${dx}`, "#ppt_x");
      move("ppt_y", "#ppt_y", "#ppt_y");
    } else if (preset.move === "scale") {
      move("ppt_w", "#ppt_w*0.92", "#ppt_w");
      move("ppt_h", "#ppt_h*0.92", "#ppt_h");
    }
    if (exit) parts.push(set(spid, false, Math.max(0, dur - 1)));
    return parts.join("");
  }

  const groups = new Map();
  const grpIdOf = (spid, exit) => {
    const key = `${spid}:${exit ? "out" : "in"}`;
    if (!groups.has(key)) groups.set(key, exit ? 1 : 0);
    return groups.get(key);
  };
  const clickPars = clicks.map((click) => {
    const outer = id();
    const inner = id();
    const effects = click.effects
      .map((effect, i) => {
        const preset = presetFor(effect.effect, target) ?? PRESETS.appear;
        const node = i === 0 ? "clickEffect" : "withEffect";
        const delay = Math.round(effect.order * stagger);
        const ctn = id();
        const grpId = grpIdOf(effect.id, effect.exit);
        return `<p:par><p:cTn id="${ctn}" presetID="${preset.presetID}" presetClass="${effect.exit ? "exit" : "entr"}" presetSubtype="${preset.subtype}" fill="hold" grpId="${grpId}" nodeType="${node}"><p:stCondLst><p:cond delay="${delay}"/></p:stCondLst><p:childTnLst>${behaviours(preset, effect.id, effect.exit)}</p:childTnLst></p:cTn></p:par>`;
      })
      .join("");
    return `<p:par><p:cTn id="${outer}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="${inner}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${effects}</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>`;
  });
  const builds = [...groups.keys()]
    .map((key) => key.split(":"))
    .filter(([spid]) => textIds.has(Number(spid)))
    .map(([spid, way]) => `<p:bldP spid="${spid}" grpId="${way === "out" ? 1 : 0}" animBg="1"/>`)
    .join("");
  return `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${clickPars.join("")}</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst>${builds ? `<p:bldLst>${builds}</p:bldLst>` : ""}</p:timing>`;
}

/**
 * The shape ids a slide's XML gives its "Build <n>" parts, and which of them are shapes (p:sp)
 * rather than pictures.
 * @param {string} xml
 */
export function buildShapeIds(xml) {
  /** @type {Map<number, number>} */
  const ids = new Map();
  const shapes = new Set();
  const re = /<p:(sp|pic)>\s*<p:nv(?:Sp|Pic)Pr>\s*<p:cNvPr id="(\d+)" name="Build (\d+)"/g;
  for (const match of xml.matchAll(re)) {
    ids.set(Number(match[3]), Number(match[2]));
    if (match[1] === "sp") shapes.add(Number(match[2]));
  }
  return { ids, shapes };
}

/**
 * Write each slide's builds into a finished .pptx.
 * @param {Buffer} pptx
 * @param {Array<{ index: number, builds: Array<{ n: number, at: number, out: number | null, effect: string,
 *   outEffect: string, rank: number }>, motion?: { duration?: number, stagger?: number, distance?: number } }>} slides
 *   `index` is the slide's place in the file, from 1; each build names its part by `n` ("Build <n>")
 * @param {{ target: "powerpoint" | "google" }} options
 * @returns {{ bytes: Buffer, slides: Array<{ index: number, clicks: number, effects: string[] }> }}
 */
export function addNativeAnimations(pptx, slides, { target }) {
  const wanted = slides.filter((slide) => slide.builds.length);
  if (!wanted.length) return { bytes: pptx, slides: [] };
  const entries = readZip(pptx);
  const written = [];
  for (const slide of wanted) {
    const entry = entries.find((file) => file.name === `ppt/slides/slide${slide.index}.xml`);
    if (!entry) continue;
    let xml = entry.data.toString("utf8");
    if (xml.includes("<p:timing")) continue;
    const { ids, shapes } = buildShapeIds(xml);
    const builds = slide.builds
      .filter((build) => ids.has(build.n))
      .map((build) => ({ ...build, id: /** @type {number} */ (ids.get(build.n)) }));
    const clicks = planClicks(builds);
    const timing = timingXml(clicks, { target, ...(slide.motion ?? {}), textIds: shapes });
    if (!timing) continue;
    // CT_Slide: cSld, clrMapOvr, transition, timing, extLst.
    const anchor = /<p:transition\b[\s\S]*?(?:<\/p:transition>|\/>)|<\/p:clrMapOvr>/g;
    let at = -1;
    for (const match of xml.matchAll(anchor)) at = match.index + match[0].length;
    if (at < 0) continue;
    xml = `${xml.slice(0, at)}${timing}${xml.slice(at)}`;
    entry.data = Buffer.from(xml, "utf8");
    const effects = new Set();
    for (const click of clicks) {
      for (const effect of click.effects) {
        const preset = presetFor(effect.effect, target);
        if (preset) effects.add(effect.exit ? (preset.exitName ?? `${preset.name} out`) : preset.name);
      }
    }
    written.push({ index: slide.index, clicks: clicks.length, effects: [...effects] });
  }
  return { bytes: createZip(entries), slides: written };
}
