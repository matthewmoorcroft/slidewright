// The review build's direct-manipulation layer (its changes apply at once, instant-edits.js): a
// toolbar above every slide (delete, duplicate,
// move, move after, skip in presenting, edit text, and on a slide that moves, how it moves and a
// preview of its build) and `data-node-id` stamps on each slide's text units. The toolbars are marked `data-lavish-action`, so clicking them never annotates, and they
// sit outside the slides, so a slide's own DOM changes only by those invisible stamps.
import { SLIDE_ID_ATTR, NODE_ID_ATTR, nodeIdFor, textUnits, unitText } from "./slide-ids.js";
import { APP_NAME } from "./identity.js";
import {
  DEFAULT_PLAY,
  DEFAULT_PLAY_EVERY_MS,
  applyStep,
  clearStep,
  parsedStepTotal,
  playOf,
  stepTotal,
} from "./motion.js";
import { reviewRuntime } from "./review-runtime.js";
import { toolbarFit } from "./toolbar-fit.js";

// Styled like the slidewright chrome (ink bar, brass accent), not like the deck, so the tools read
// as the app's and never as slide content.
const REVIEW_TOOLS_STYLE = `<style data-ls-review-tools>
.ls-slide-tools{--ls-ink:#171a21;--ls-ink-2:#1c212b;--ls-line:#303745;--ls-fg:#f7f3ea;--ls-dim:#b9c0cf;--ls-brass:#f4c95d;--ls-brass-ink:#17130a;--ls-rust:#f06464;box-sizing:border-box;width:1280px;max-width:100%;margin:0 auto 12px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:6px 8px 6px 12px;background:var(--ls-ink);color:var(--ls-fg);border:1px solid var(--ls-line);border-radius:10px;font:500 12px/1.3 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;position:relative;z-index:2}
.ls-slide-tools *{box-sizing:border-box}
body.deck>.ls-slide-tools{margin-bottom:-20px}
.ls-tools-num{font-weight:700;color:var(--ls-brass);font-variant-numeric:tabular-nums}
.ls-tools-title{flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ls-dim)}
.ls-slide-tools[data-for]{flex-wrap:nowrap;gap:10px}
.ls-slide-tools[data-for]>*{flex:none}
.ls-slide-tools[data-for]>.ls-tools-title{flex:1 1 0;min-width:var(--ls-title-min,200px)}
.ls-slide-tools[data-for].ls-tight{--ls-title-min:110px}
.ls-slide-tools[data-for].ls-tight>.ls-tools-tags{flex:0 1 auto}
.ls-tools-tags{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.ls-tools-tags:not(:has(>:not([hidden]))){display:none}
.ls-tag-short{display:none}
.ls-compact .ls-tag-full{display:none}
.ls-compact .ls-tag-short{display:inline}
.ls-compact .ls-tools-tags>*{max-width:12ch;overflow:hidden;text-overflow:ellipsis}
.ls-tools-more{display:flex}
.ls-slide-tools[data-for]:has([aria-expanded="true"][data-ls-more]),.ls-slide-tools[data-for]:has(.ls-tools-move:not([hidden])){z-index:4}
.ls-tools-menu,.ls-slide-tools .ls-tools-move{position:absolute;right:0;z-index:3;display:flex;flex-direction:column;align-items:stretch;gap:6px;max-width:100%;padding:8px;background:var(--ls-ink);border:1px solid var(--ls-line);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
.ls-tools-menu{top:calc(100% + 10px);min-width:min(300px,100%)}
.ls-tools-menu[hidden],.ls-slide-tools .ls-tools-move[hidden]{display:none}
.ls-tools-menu>button{text-align:left}
.ls-tools-menu .ls-motion-modes,.ls-tools-menu .ls-tools-preview{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
.ls-slide-tools .ls-tools-move{top:calc(100% + 6px);flex-direction:column;align-items:stretch;min-width:0}
.ls-slide-tools .ls-tools-move-list{display:flex;flex-direction:column;gap:4px;max-height:260px;overflow-y:auto;min-width:min(260px,100%)}
.ls-slide-tools .ls-tools-move-list>button{text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ls-tools-badge,.ls-tools-queued{border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;white-space:nowrap;flex:none}
.ls-tools-badge{background:#5d4d1b;color:var(--ls-brass)}
.ls-tools-queued{background:#315f3a;color:#8fe39e}
.ls-tools-actions,.ls-tools-motion{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.ls-slide-tools[data-for] .ls-tools-actions,.ls-slide-tools[data-for] .ls-tools-motion{flex-wrap:nowrap}
.ls-tools-preview{display:inline-flex;gap:4px;align-items:center}
.ls-tools-motion{position:relative;padding-right:10px;border-right:1px solid var(--ls-line)}
.ls-motion-modes{display:inline-flex}
.ls-slide-tools .ls-motion-modes button{border-radius:0;margin-left:-1px}
.ls-slide-tools .ls-motion-modes button:first-child{border-radius:6px 0 0 6px;margin-left:0}
.ls-slide-tools .ls-motion-modes button:last-child{border-radius:0 6px 6px 0}
body.deck>.ls-deck-motion{margin-bottom:16px}
.ls-tools-label{font-weight:700;letter-spacing:.06em;text-transform:uppercase;font-size:11px;color:var(--ls-brass)}
.ls-deck-moving{display:flex;flex-wrap:wrap;gap:4px;align-items:center;color:var(--ls-dim)}
.ls-slide-tools .ls-deck-moving button{padding:3px 8px;min-height:24px}
.ls-deck-off-note{display:none;position:absolute;left:0;top:-10px;padding:0 7px;border:1px solid var(--ls-line);border-radius:999px;background:var(--ls-ink);color:var(--ls-dim);font-size:10px;line-height:16px;white-space:nowrap;pointer-events:none}
html.ls-deck-still .ls-deck-off-note{display:inline}
html.ls-deck-still .ls-slide-tools[data-for] .ls-motion-modes{opacity:.5}
.ls-slide-tools [data-ls-op="step-play"]{width:78px}
.ls-step-now{width:118px;overflow:hidden;text-overflow:ellipsis;text-align:center;color:var(--ls-dim);font-variant-numeric:tabular-nums;white-space:nowrap}
.slide[data-ls-held] .ls-step-now,.ls-slide-tools[data-held] .ls-step-now{color:var(--ls-brass)}
.ls-slide-tools button,.ls-slide-tools select{font:inherit;color:var(--ls-fg);background:var(--ls-ink-2);border:1px solid var(--ls-line);border-radius:6px;padding:5px 9px;cursor:pointer;min-height:28px}
.ls-slide-tools button:hover:not(:disabled){border-color:var(--ls-brass);color:var(--ls-brass)}
.ls-slide-tools button:disabled{opacity:.45;cursor:not-allowed}
.ls-slide-tools button:focus-visible,.ls-slide-tools select:focus-visible{outline:2px solid var(--ls-brass);outline-offset:1px}
.ls-slide-tools button[aria-pressed="true"],.ls-slide-tools button.ls-primary{background:var(--ls-brass);color:var(--ls-brass-ink);border-color:var(--ls-brass)}
.ls-slide-tools button[aria-pressed="true"]:hover:not(:disabled),.ls-slide-tools button.ls-primary:hover:not(:disabled){color:var(--ls-brass-ink);background:#ffd877;border-color:#ffd877}
.ls-slide-tools button.ls-danger:hover:not(:disabled){border-color:var(--ls-rust);color:var(--ls-rust)}
.ls-slide-tools [hidden]{display:none!important}
.slide[data-skip]{opacity:.55}
.slide[data-ls-held]{outline:3px solid #f4c95d;outline-offset:3px}
html.ls-editing .slide [data-node-id]{cursor:text}
html.ls-editing .slide [data-node-id]:hover{outline:1px dashed #f4c95d;outline-offset:2px}
html.ls-editing .slide [data-node-id]:focus{outline:2px solid #f4c95d;outline-offset:2px}
.ls-review-float{position:fixed;left:50%;transform:translateX(-50%);z-index:2147483000;max-width:calc(100vw - 32px);box-sizing:border-box;background:#171a21;color:#f7f3ea;border:1px solid #303745;border-radius:10px;padding:8px 14px;font:500 13px/1.4 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)}
.ls-review-float[hidden]{display:none}
#ls-edit-banner{top:12px;border-color:#f4c95d}
#ls-edit-banner kbd{font:600 11px/1 "Geist Mono",ui-monospace,Menlo,monospace;border:1px solid #3c4557;border-radius:4px;padding:1px 5px}
#ls-review-status{bottom:16px}
#ls-last-edit{left:16px;bottom:16px;transform:none;display:flex;align-items:center;gap:10px}
#ls-last-edit[hidden]{display:none}
#ls-last-edit button{font:inherit;color:#17130a;background:#f4c95d;border:0;border-radius:6px;padding:4px 10px;cursor:pointer}
@media print{.ls-slide-tools,.ls-review-float{display:none!important}.slide[data-skip]{opacity:1}.slide[data-ls-held]{outline:none}}
</style>`;

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
}

/** A slide's name for the toolbar and queued items: its first heading, else its first text. */
export function slideTitle($, slide) {
  const heading = $(slide).find("h1,h2,h3,.title,[class*='title']").first();
  const text = heading.length ? unitText(heading[0]) : unitText(textUnits($, slide)[0] ?? { children: [] });
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

// Where each control gives way when the bar is too narrow (toolbar-fit.js): lowest first, into
// the More menu. Edit text and the primary "Keep this version" go last.
const RANK = {
  moveUp: 10,
  moveDown: 11,
  moveAfter: 20,
  duplicate: 30,
  preview: 40,
  delete: 50,
  skip: 60,
  modes: 70,
  edit: 80,
  keep: 90,
};

// How a slide moves, in the words Present and the README use: Off (still), Steps or Cycle, and a
// preview of its build in place. Every slide shows the same group, about the motion within that
// slide only: one with no build of its own shows Off, the rest greyed out (a morph into a slide is
// not shown here). Nothing here adjusts timing, effects or order; those change through a comment
// to the agent. Nothing in the group changes its width as it is used (fixed label and Play
// widths, an overlaid deck note), so the bar never rewraps.
function motionHtml({ steps, play }) {
  const off = steps ? "" : " disabled";
  const mode = (value, label, title) =>
    `<button type="button" data-ls-op="play" data-play="${value}" aria-pressed="${play === value}" title="${title}"${off}>${label}</button>`;
  const modes =
    mode("still", "Off", "Motion off: the slide shows finished; its build is kept") +
    mode("steps", "Steps", "The presenter walks the build step by step") +
    mode("cycle", "Cycle", "The slide plays its build by itself and starts again");
  const now = steps ? `Finished · ${steps} step${steps === 1 ? "" : "s"}` : "No motion";
  const preview = `<span class="ls-tools-preview" role="group" aria-label="Preview the build" data-ls-rank="${RANK.preview}"><button type="button" data-ls-op="step-prev" aria-label="Step back" title="Step back"${off}>‹</button><span class="ls-step-now" data-steps="${steps}">${now}</span><button type="button" data-ls-op="step-next" aria-label="Step forward" title="Step forward" disabled>›</button><button type="button" data-ls-op="step-play" title="Play the build here, once"${off}>▶ Play</button></span>`;
  const title = steps ? "" : ' title="No motion in this slide. To add a build, ask for one in a comment."';
  return `<span class="ls-tools-motion" role="group" aria-label="Motion"${title}><span class="ls-motion-modes" role="group" aria-label="How this slide moves" data-ls-rank="${RANK.modes}">${modes}</span><span class="ls-deck-off-note" title="The deck's motion is off: every slide shows finished in Present">Off for this deck</span>${preview}</span>`;
}

// The deck's one motion switch (deck.json motion.enabled, Present's M), above slide 1, with the
// slides that move as links, so a reviewer finds what the agent animated. Off shows every slide
// finished in Present and keeps each slide's own setting.
function deckMotionHtml({ enabled, moving }) {
  const mode = (on, label) =>
    `<button type="button" data-ls-op="deck-motion" data-enabled="${on}" aria-pressed="${enabled === on}">${label}</button>`;
  const count = `${moving.length} slide${moving.length === 1 ? " moves" : "s move"}`;
  const links = moving
    .map(
      ({ id, number }) =>
        `<button type="button" data-ls-op="jump" data-to="${id}" title="Go to slide ${number}">${number}</button>`,
    )
    .join("");
  return `<div class="ls-slide-tools ls-deck-motion" id="ls-deck-motion" data-lavish-action="deck-motion" role="toolbar" aria-label="Deck motion">
<span class="ls-tools-label">Deck motion</span><span class="ls-motion-modes" role="group" aria-label="Motion for the whole deck" title="Off shows every slide finished in Present; each slide keeps its own setting">${mode(true, "On")}${mode(false, "Off")}</span><span class="ls-deck-moving">${moving.length ? `${count}:${links}` : "No slide moves yet"}</span><span class="ls-tools-queued" hidden></span>
</div>`;
}

// A tag has a long form and a short one: the bar shows the short one when room runs out, and the
// full text is always its tooltip. Add a new tag here, never as a bare element in the bar.
const tag = (full, short, extra = "", attrs = "") =>
  `<span class="ls-tools-badge${extra}" title="${escapeHtml(full)}"${attrs}><span class="ls-tag-full">${escapeHtml(full)}</span><span class="ls-tag-short">${escapeHtml(short)}</span></span>`;

function toolbarHtml({ id, number, title, first, last, skipped, version, motion }) {
  const button = (op, label, rank, extra = "") =>
    `<button type="button" data-ls-op="${op}"${rank ? ` data-ls-rank="${rank}"` : ""}${extra}>${label}</button>`;
  const tags =
    tag("Skipped in presenting", "Skipped", "", skipped ? "" : " hidden") +
    '<span class="ls-tools-queued" hidden></span>' +
    (version ? tag(`Version ${version.n} of ${version.of}`, `${version.n}/${version.of}`, " ls-tools-version") : "");
  return `<div class="ls-slide-tools" data-lavish-action="slide-tools" data-for="${id}" data-title="${escapeHtml(title)}" role="toolbar" aria-label="Slide ${number} tools">
<span class="ls-tools-num">${number}</span><span class="ls-tools-title" title="${escapeHtml(title)}">${escapeHtml(title) || "&nbsp;"}</span><span class="ls-tools-tags">${tags}</span>
${motionHtml(motion)}<span class="ls-tools-actions">${version ? button("keep-variant", "Keep this version", RANK.keep, ' class="ls-primary"') : ""}${button("edit-text", "Edit text", RANK.edit, ' aria-pressed="false" title="Edit slide text in place (E)"')}${button("move-up", "Move up", RANK.moveUp, first ? " disabled" : "")}${button("move-down", "Move down", RANK.moveDown, last ? " disabled" : "")}${button("move-after", "Move after…", RANK.moveAfter)}${button("duplicate", "Duplicate", RANK.duplicate)}${button("skip", skipped ? "Show in presenting" : "Skip in presenting", RANK.skip, ` aria-pressed="${skipped}"`)}${button("delete", "Delete", RANK.delete, ' class="ls-danger"')}</span>
<span class="ls-tools-more" hidden><button type="button" data-ls-more aria-haspopup="true" aria-expanded="false" aria-label="More slide tools" title="More slide tools">More ▾</button><span class="ls-tools-menu" role="group" aria-label="More slide tools" hidden></span></span>
<span class="ls-tools-move" hidden><span class="ls-tools-move-list" role="group" aria-label="Move this slide after"></span>${button("move-cancel", "Cancel", 0)}</span>
</div>`;
}

/** What the toolbar's motion group needs: the slide's steps and how it plays now (Off without any). */
function slideMotionInfo($, slide, deckPlay) {
  const steps = parsedStepTotal($, slide);
  return { steps, play: steps ? playOf($(slide).attr("data-play"), deckPlay) : "still" };
}

/**
 * Add the toolbars, text-unit stamps, styles and runtime to a loaded review document. Slides
 * without a `data-slide-id` get neither a toolbar nor stamps, since nothing could address them.
 * @param {import("cheerio").CheerioAPI} $
 * @param {{ motion?: { enabled?: boolean, play?: "steps" | "cycle", every?: number } }} [options]
 *   deck.json motion: the deck switch, how a slide that names no data-play plays, and how long the
 *   preview holds a step
 */
export function addReviewTools($, { motion = {} } = {}) {
  const deckPlay = motion.play ?? DEFAULT_PLAY;
  const slides = $(".slide")
    .toArray()
    .filter((element) => $(element).attr(SLIDE_ID_ATTR));
  if (slides.length === 0) return;
  // Versions of one slide (`deck variant`) share data-variant until the reviewer keeps one.
  const versions = new Map();
  for (const slide of slides) {
    const group = $(slide).attr("data-variant");
    if (group) versions.set(group, [...(versions.get(group) ?? []), slide]);
  }
  /** @type {Array<{ id: string, number: number }>} */
  const moving = [];
  slides.forEach((slide, i) => {
    const id = $(slide).attr(SLIDE_ID_ATTR);
    const group = $(slide).attr("data-variant");
    const siblings = group ? (versions.get(group) ?? []) : [];
    textUnits($, slide).forEach((unit, k) => $(unit).attr(NODE_ID_ATTR, nodeIdFor(id, k + 1)));
    const info = {
      id,
      number: i + 1,
      title: slideTitle($, slide),
      first: i === 0,
      last: i === slides.length - 1,
      skipped: $(slide).is("[data-skip]"),
      version: siblings.length > 1 ? { n: siblings.indexOf(slide) + 1, of: siblings.length } : null,
      motion: slideMotionInfo($, slide, deckPlay),
    };
    $(slide).before(toolbarHtml(info));
    if (info.motion.play !== "still") moving.push(info);
  });
  const enabled = motion.enabled !== false;
  if (moving.length || !enabled) $(".ls-slide-tools").first().before(deckMotionHtml({ enabled, moving }));
  if (!enabled) $("html").addClass("ls-deck-still");
  if ($("head").length > 0) $("head").append(REVIEW_TOOLS_STYLE);
  else $("body").prepend(REVIEW_TOOLS_STYLE);
  $("body").append(`
<div class="ls-review-float" id="ls-edit-banner" data-lavish-action="edit-banner" role="status" hidden>Editing text: click any text on a slide to change it. Your changes save when you press Done editing (or <kbd>E</kbd>), as one version you can undo.</div>
<div class="ls-review-float" id="ls-last-edit" data-lavish-action="last-edit" role="status" hidden><span class="ls-last-edit-text"></span><button type="button" data-ls-op="undo">Undo</button></div>
<div class="ls-review-float" id="ls-review-status" data-lavish-action="review-status" role="status" aria-live="polite" hidden></div>
<script data-ls-toolbar-fit>(${toolbarFit.toString()})();</script>
<script data-ls-review-runtime>(${reviewRuntime.toString()})(${JSON.stringify({ appName: APP_NAME, every: motion.every ?? DEFAULT_PLAY_EVERY_MS }).replace(/</g, "\\u003c")}, { applyStep: ${applyStep.toString()}, stepTotal: ${stepTotal.toString()}, clearStep: ${clearStep.toString()} });</script>
`);
}
