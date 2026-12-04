// The Node half of the PowerPoint export: slide records from pptx-extract.js become PowerPoint
// objects through pptxgenjs. Text stays text (text boxes with the deck's fonts, sizes, colours and
// weights, and real bullets), boxes become shapes, and pictures are embedded; what cannot be mapped
// arrives as a photographed PNG in its place. A slide that is mostly unmappable (a large SVG diagram
// with text in it, say) is one full-slide picture instead, with its speaker notes kept.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import pptxgen from "pptxgenjs";

import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./export-render.js";

const PX_PER_INCH = 96;
const PT_PER_PX = 0.75;
// Share of the slide that photographed parts holding text may cover before the whole slide becomes
// one picture: past this, most of what the reader sees would not be editable anyway.
const DIAGRAM_SHARE = 0.35;
const MAX_PHOTOS = 24;
// Google Slides reads PowerPoint line spacing as a percentage of 1.2 times the font size (measured:
// 100% on 11.5pt text is a 13.8pt line pitch), and an exact point value as that same percentage of
// its own, so exact 16pt lines come out at 19.2pt. A file for Google therefore says each line height
// as a multiple of 1.2em, and the PowerPoint file keeps exact points, which PowerPoint honours.
const GOOGLE_SINGLE_LINE = 1.2;

const REASON_TEXT = {
  svg: "SVG graphic",
  chart: "chart",
  image: "picture",
  transform: "rotated or scaled element",
  filter: "filtered element",
  "clip-path": "clipped element",
  mask: "masked element",
  blend: "blended element",
  "gradient-text": "gradient text",
  "vertical-text": "vertical text",
  background: "background image or gradient",
  ornament: "decoration",
  border: "decorated border",
  iframe: "embedded page",
  video: "video",
};

/** "SVG diagram" for a raster reason code. */
export function describeReason(reason) {
  return REASON_TEXT[reason] ?? reason;
}

const inches = (px) => Math.round((px / PX_PER_INCH) * 10000) / 10000;
// PowerPoint takes hundredths of a point. A half point is too coarse for text: 15px is 11.25pt, and
// 11.5pt runs a line 2% wider than the browser set it, enough to wrap early or meet a neighbour.
const points = (px) => Math.round(px * PT_PER_PX * 100) / 100;
const transparency = (alpha) => Math.max(0, Math.min(100, Math.round((1 - alpha) * 100)));

/**
 * Whether a slide maps to native objects or becomes one picture, and why.
 * @param {Record<string, any> | null} record
 * @param {{ images?: boolean }} [options]
 * @returns {{ mode: "native" | "image", reason?: string, parts?: Record<string, number>, textInPictures?: string[] }}
 */
export function planSlide(record, { images = false } = {}) {
  if (images) return { mode: "image", reason: "every slide exported as a picture (--images)" };
  if (!record) return { mode: "image", reason: "the slide could not be read" };
  if (record.whole) return { mode: "image", reason: `the whole slide is a ${describeReason(record.whole)}` };
  const rasters = record.items.filter((item) => item.type === "raster" && item.mode === "whole" && item.text > 0);
  /** @type {Record<string, number>} */
  const parts = {};
  for (const item of record.items.filter((entry) => entry.type === "raster")) {
    const name = describeReason(item.reason);
    parts[name] = (parts[name] ?? 0) + 1;
  }
  const area = (record.width || SLIDE_WIDTH) * (record.height || SLIDE_HEIGHT);
  const share = (record.stats?.rasterArea ?? 0) / area;
  if (share >= DIAGRAM_SHARE && (record.stats?.rasterText ?? 0) > 20) {
    const kinds = [...new Set(rasters.map((item) => describeReason(item.reason)))].join(", ");
    return {
      mode: "image",
      reason: `${kinds || "complex content"} with text covers ${Math.round(share * 100)}% of the slide`,
      parts,
    };
  }
  const photos = record.items.filter((item) => item.type === "raster").length;
  if (photos > MAX_PHOTOS) return { mode: "image", reason: `${photos} parts that do not map to PowerPoint`, parts };
  // Parts photographed with text in them: the slide is editable, but that text is not.
  const textInPictures = [...new Set(rasters.map((item) => describeReason(item.reason)))];
  return { mode: "native", parts, textInPictures };
}

/** A new widescreen (13.33 x 7.5 in, 16:9) presentation. */
export function createPresentation({ title = "", author = "" } = {}) {
  // pptxgenjs's types declare the module, not the class its default export is.
  const PptxGen = /** @type {any} */ (pptxgen);
  const pptx = new PptxGen();
  pptx.layout = "LAYOUT_WIDE";
  if (title) pptx.title = title;
  if (author) pptx.author = author;
  return pptx;
}

function pngData(png) {
  return `image/png;base64,${Buffer.from(png).toString("base64")}`;
}

function imageData(src) {
  const data = /^data:(image\/(?:png|jpe?g|gif));base64,(.+)$/i.exec(src);
  if (data) return `${data[1].toLowerCase()};base64,${data[2]}`;
  if (src.startsWith("file:")) {
    const file = fileURLToPath(src.replace(/[?#].*$/, ""));
    const ext = file.toLowerCase().match(/\.(png|jpe?g|gif)$/)?.[1] ?? "png";
    const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
    return `${mime};base64,${readFileSync(file).toString("base64")}`;
  }
  return null;
}

function position(rect) {
  return { x: inches(rect.x), y: inches(rect.y), w: inches(Math.max(1, rect.w)), h: inches(Math.max(1, rect.h)) };
}

/**
 * @param {Record<string, any>} item a text record
 * @param {"powerpoint" | "google"} target
 */
function textRuns(item, target) {
  const runs = [];
  const firstSize = item.runs.find((run) => !run.br)?.size || 16;
  let paragraph = 0;
  for (const run of item.runs) {
    if (run.br) {
      if (runs.length) runs[runs.length - 1].options.breakLine = true;
      paragraph++;
      continue;
    }
    /** @type {Record<string, any>} */
    const options = {
      fontFace: run.font || undefined,
      fontSize: Math.max(1, points(run.size)),
      color: run.color,
      bold: run.bold,
      italic: run.italic,
      align: item.align,
    };
    if (run.alpha < 0.99) options.transparency = transparency(run.alpha);
    if (run.underline) options.underline = { style: "sng" };
    if (run.strike) options.strike = "sngStrike";
    if (run.spacing) options.charSpacing = Math.round(run.spacing * PT_PER_PX * 100) / 100;
    if (run.highlight) options.highlight = run.highlight;
    if (run.link) options.hyperlink = { url: run.link };
    if (item.lineHeight > 0) {
      if (target === "google") {
        options.lineSpacingMultiple = Math.round((item.lineHeight / (firstSize * GOOGLE_SINGLE_LINE)) * 100) / 100;
      } else options.lineSpacing = points(item.lineHeight);
    }
    if (item.bullet && paragraph === 0) {
      options.bullet =
        item.bullet.type === "number"
          ? { type: "number", numberStartAt: item.bullet.start, indent: points(item.bullet.indent) }
          : { indent: points(item.bullet.indent) };
    }
    runs.push({ text: run.text, options });
  }
  return runs;
}

const NO_INSET = { l: 0, t: 0, r: 0, b: 0 };

// Text measured in the browser can wrap a little earlier in PowerPoint, whose font metrics differ,
// so each box gets some room on the side its text grows towards. A box that is the element the
// browser wrapped the text in (`wraps`) only makes room for its widest line to grow 1%: any more
// and a short word could come back up from the next line.
function textBox(item, width) {
  const indent = item.bullet ? item.bullet.indent : 0;
  const inset = item.inset ?? NO_INSET;
  const text = item.w - inset.l - inset.r;
  const extra = item.wraps ? Math.max(0, item.widest * 1.01 - text) : Math.min(40, text * 0.06 + 6);
  let x = item.x - indent;
  let w = item.w + indent + extra;
  if (item.align === "center") {
    x -= extra / 2;
    // Trimmed evenly at the slide's edges, or the text's centre moves.
    const over = Math.max(0, -x, x + w - width);
    x += over;
    w -= 2 * over;
  } else if (item.align === "right") x -= extra;
  x = Math.max(0, x);
  w = Math.min(w, width - x);
  return position({ x, y: item.y, w, h: item.h });
}

/** Whether a record item arrives or leaves with a step (pptx-extract.js's `build`). */
function isBuilt(item) {
  return Boolean(item.build && (item.build.at > 0 || item.build.out !== null));
}

/**
 * Add one slide of native objects.
 * @param {any} pptx
 * @param {Record<string, any>} record from `extractSlide`
 * @param {Map<string, { png: Buffer, rect: { x: number, y: number, w: number, h: number } }>} photos by token
 * @param {{ hidden?: boolean, background?: Buffer | null, target?: "powerpoint" | "google",
 *   builds?: Array<Record<string, any>> | null }} [options]
 *   `target` is the app the file is for: line spacing differs (`GOOGLE_SINGLE_LINE`). With
 *   `builds`, each part that arrives or leaves with a step is named "Build <n>" and listed there
 *   with its step, for pptx-animate.js to animate
 */
export function addNativeSlide(
  pptx,
  record,
  photos,
  { hidden = false, background = null, target = "powerpoint", builds = null } = {},
) {
  const slide = pptx.addSlide();
  if (hidden) slide.hidden = true;
  if (background) slide.background = { data: pngData(background) };
  else if (record.background) {
    slide.background = {
      color: record.background.color,
      ...(record.background.alpha < 0.99 ? { transparency: transparency(record.background.alpha) } : {}),
    };
  } else slide.background = { color: "FFFFFF" };
  const width = record.width || SLIDE_WIDTH;
  // The name a built part carries, so its shape id can be found in the written slide.
  const nameOf = (item) => {
    if (!builds || !isBuilt(item)) return {};
    const n = builds.length + 1;
    builds.push({ n, ...item.build });
    return { objectName: `Build ${n}` };
  };
  for (const item of record.items) {
    if (item.type === "shape") {
      /** @type {Record<string, any>} */
      const options = {
        ...position(item),
        fill: item.fill ? { color: item.fill.color, transparency: transparency(item.fill.alpha) } : { type: "none" },
        line: item.line
          ? {
              color: item.line.color,
              width: Math.max(0.25, points(item.line.width)),
              transparency: transparency(item.line.alpha),
              dashType: item.line.dash === "dashed" ? "dash" : item.line.dash === "dotted" ? "sysDot" : "solid",
            }
          : { type: "none" },
      };
      // A square box rounded to half its side is a circle.
      const circle = item.radius >= Math.min(item.w, item.h) / 2 - 0.5 && Math.abs(item.w - item.h) < 1;
      if (item.radius > 0.5 && !circle) options.rectRadius = inches(item.radius);
      if (item.shadow) {
        const { x, y, blur, color, alpha } = item.shadow;
        options.shadow = {
          type: "outer",
          color,
          opacity: Math.round(Math.min(1, alpha * 1.5) * 100) / 100,
          blur: points(blur),
          offset: points(Math.hypot(x, y)),
          angle: Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360),
        };
      }
      slide.addShape(
        circle ? pptx.ShapeType.ellipse : item.radius > 0.5 ? pptx.ShapeType.roundRect : pptx.ShapeType.rect,
        { ...options, ...nameOf(item) },
      );
    } else if (item.type === "text") {
      const inset = item.inset ?? NO_INSET;
      slide.addText(textRuns(item, target), {
        ...textBox(item, width),
        // The element's padding and border, in pptxgenjs's order: left, right, bottom, top.
        margin: [inset.l, inset.r, inset.b, inset.t].map(points),
        valign: "top",
        fit: "none",
        wrap: true,
        isTextBox: true,
        paraSpaceBefore: 0,
        paraSpaceAfter: 0,
        ...nameOf(item),
      });
    } else if (item.type === "image") {
      const data = imageData(item.src);
      if (data) {
        slide.addImage({
          data,
          ...position(item),
          ...(item.alpha < 0.99 ? { transparency: transparency(item.alpha) } : {}),
          ...nameOf(item),
        });
      }
    } else if (item.type === "raster") {
      const photo = photos.get(item.token);
      if (photo) slide.addImage({ data: pngData(photo.png), ...position(photo.rect), ...nameOf(item) });
    }
  }
  if (record.notes) slide.addNotes(record.notes);
  return slide;
}

/**
 * Add one slide that is a single full-slide picture: a PNG, or an animated GIF (`type: "gif"`),
 * which PowerPoint and Google Slides play in a slide show.
 * @param {any} pptx
 * @param {Buffer} png
 * @param {{ hidden?: boolean, notes?: string, type?: "png" | "gif" }} [options]
 */
export function addPictureSlide(pptx, png, { hidden = false, notes = "", type = "png" } = {}) {
  const slide = pptx.addSlide();
  if (hidden) slide.hidden = true;
  const data = type === "gif" ? `image/gif;base64,${Buffer.from(png).toString("base64")}` : pngData(png);
  slide.addImage({ data, x: 0, y: 0, w: inches(SLIDE_WIDTH), h: inches(SLIDE_HEIGHT) });
  if (notes) slide.addNotes(notes);
  return slide;
}

/**
 * Make the font with the most text the presentation's theme font, so what PowerPoint and Google
 * Slides fall back to (an empty paragraph, new text typed at the end of a line, a new text box) is
 * the deck's font rather than Calibri.
 * @param {any} pptx
 * @param {Map<string, number>} usage characters of text per font
 */
export function setThemeFont(pptx, usage) {
  let best = "";
  let most = 0;
  for (const [font, chars] of usage) {
    if (font && chars > most) {
      best = font;
      most = chars;
    }
  }
  if (best) pptx.theme = { headFontFace: best, bodyFontFace: best };
  return best;
}

/** Add a slide record's text to `usage`, characters per font, for `setThemeFont`. */
export function countFonts(record, usage) {
  for (const item of record?.items ?? []) {
    if (item.type !== "text") continue;
    for (const run of item.runs)
      if (run.text && run.font) usage.set(run.font, (usage.get(run.font) ?? 0) + run.text.length);
  }
  return usage;
}

/** The finished .pptx file. */
export async function writePresentation(pptx) {
  return /** @type {Buffer} */ (await pptx.write({ outputType: "nodebuffer", compression: true }));
}
