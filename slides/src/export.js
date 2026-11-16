// `deck export <deck> --pdf|--pptx|--gslides [--out file] [--images]`, and the same for the app's
// Export menu (export-routes.js). All render the deck's deck.html in headless Chrome
// (export-render.js):
//
//   PDF      one 1280x720 page per slide in order, skipped slides left out, text as text and the
//            deck's fonts and images embedded, shadows printed sharp.
//   PPTX     an editable widescreen PowerPoint file (pptx-extract.js reads each slide's layout,
//            pptx-build.js maps it): text boxes, bullets, shapes and pictures, speaker notes in the
//            notes pane, skipped slides kept as hidden slides, the deck's TrueType fonts embedded
//            (pptx-fonts.js). A slide too complex to map is one full-slide picture, and the result
//            lists which slides those are.
//   GSLIDES  the same slides as a .pptx tuned for Google Slides' import (line spacing, no embedded
//            fonts), uploaded to the user's own Drive as a new private Google Slides file
//            (google-slides.js). It is a derived copy: the HTML deck stays the source of truth.
//
// Every format shows each slide finished. `steps` lays each stepped slide (motion.js) out step by
// step instead: a page or slide per earlier step, then the finished slide, which alone keeps the
// speaker notes. A slide that plays on a cycle still exports finished. `animated` (PPTX and
// GSLIDES) makes each slide that moves one picture, its animated GIF (record.js), which PowerPoint
// and Google Slides play in a slide show; the slide is then not editable.
//
//   GIF      one slide's motion as a looping GIF that opens and ends on the finished slide.
//
// Every export writes a note into the deck's history (snapshots/index.jsonl), so History shows
// when the deck was last exported, and a Google Slides copy records its file and which version of
// the deck it came from. An export never takes a snapshot and never changes the deck, except that a
// split deck's deck.html is built first, as `deck present` and `deck check` do.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { parseArgs } from "./args.js";
import { launchBrowser } from "./browser.js";
import { DECK_HTML, EXPORTS_DIR, deckDirFor, readDeckConfig } from "./deck-config.js";
import { openDeck, photograph, renderPdf, showOnly, SLIDE_HEIGHT, SLIDE_WIDTH } from "./export-render.js";
import { copyLabels, googleCredentials, uploadAsGoogleSlides } from "./google-slides.js";
import { movingSlides, recordSlideGif, slideMotion } from "./record.js";
import { APP_NAME, DECK_COMMAND } from "./identity.js";
import { deckTitle } from "./library.js";
import { buildSplitDeck, isSplitDeck } from "./slide-files.js";
import { deckSource, recordNote } from "./snapshots.js";

const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const EXPORT_FORMATS = Object.freeze({
  pdf: { ext: ".pdf", label: "PDF", mime: "application/pdf", suffix: "" },
  pptx: { ext: ".pptx", label: "PowerPoint", mime: PPTX_MIME, suffix: "" },
  gslides: { ext: ".pptx", label: "Google Slides", mime: PPTX_MIME, suffix: " (Google Slides)" },
  gif: { ext: ".gif", label: "GIF", mime: "image/gif", suffix: "" },
});

export const GOOGLE_SLIDES_STEPS =
  "`--gslides` uploads the deck to your own Google Drive as a new, private Google Slides copy. By hand: upload the Google Slides .pptx to Google Drive, then open it with Google Slides";

export const DERIVED_COPY_NOTE =
  "A Google Slides copy is derived from the deck: the HTML deck is the source of truth, edits made in Google Slides do not flow back, and each export makes a new copy.";

/**
 * A file name from a deck title: letters, digits, spaces, dots, dashes and underscores only. A
 * GIF's name says which slide it shows.
 * @param {string} title
 * @param {string} format
 * @param {number} [slide]
 */
export function exportFileName(title, format, slide) {
  const base =
    String(title || "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^\w .-]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s.-]+|[\s.-]+$/g, "")
      .slice(0, 80)
      .trim() || "deck";
  const slidePart = format === "gif" ? ` slide ${slide}` : "";
  return `${base}${slidePart}${EXPORT_FORMATS[format].suffix}${EXPORT_FORMATS[format].ext}`;
}

/**
 * Where an export goes by default: `<deck>/exports/<title>.<ext>`, and a GIF's
 * `<title> slide <n>.gif`.
 * @param {string} deckDir
 * @param {string} format
 * @param {number} [slide] a GIF's slide
 */
export function defaultExportPath(deckDir, format, slide) {
  if (format === "gif" && !(Number.isInteger(slide) && /** @type {number} */ (slide) >= 1)) {
    throw new AxiError("A GIF export needs a slide number", "VALIDATION_ERROR");
  }
  return path.join(deckDir, EXPORTS_DIR, exportFileName(deckTitle(deckDir), format, slide));
}

function writeAtomic(file, bytes) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, bytes);
  renameSync(temp, file);
}

function numbersText(numbers) {
  return numbers.length === 1 ? `slide ${numbers[0]}` : `slides ${numbers.join(", ")}`;
}

const MAX_EMBED_FONT_BYTES = 20 * 1024 * 1024;

// The deck's fonts, embedded so PowerPoint shows them without the fonts installed. Only the
// faces the slides use, from the deck's own local @font-face files; never fails the export.
async function embedDeckFonts(page, bytes, used) {
  const { embedFonts, pickFaces } = await import("./pptx-fonts.js");
  const { fontFaces } = await import("./pptx-extract.js");
  /** @type {Array<{ font: string, reason: string }>} */
  const notEmbedded = [];
  const faces = await page.evaluate(fontFaces).catch(() => []);
  const picks = pickFaces(used, faces);
  const fonts = [];
  for (const pick of picks) {
    try {
      const file = fileURLToPath(pick.url.replace(/[?#].*$/, ""));
      if (statSync(file).size > MAX_EMBED_FONT_BYTES) throw new Error("too large");
      fonts.push({ typeface: pick.typeface, slot: pick.slot, data: readFileSync(file) });
    } catch {
      notEmbedded.push({ font: `${pick.typeface} ${pick.slot}`, reason: "its file could not be read" });
    }
  }
  for (const typeface of used.keys()) {
    if (!picks.some((pick) => pick.typeface === typeface)) {
      notEmbedded.push({ font: typeface, reason: "the deck has no font file for it, so PowerPoint uses its own copy" });
    }
  }
  const result = embedFonts(bytes, fonts);
  for (const entry of result.skipped)
    notEmbedded.push({ font: `${entry.typeface} ${entry.slot}`, reason: entry.reason });
  /** @type {Map<string, string[]>} */
  const byFont = new Map();
  for (const entry of result.embedded) byFont.set(entry.typeface, [...(byFont.get(entry.typeface) ?? []), entry.slot]);
  return {
    bytes: result.bytes,
    embedded: [...byFont].map(([font, slots]) => `${font} (${slots.join(", ")})`),
    notEmbedded,
  };
}

async function exportPptx(page, slides, { title, images, target, embed, animations = new Map() }) {
  // Loaded on use, so the server and the CLI start without pptxgenjs.
  const { extractSlide } = await import("./pptx-extract.js");
  const { fontSlot } = await import("./pptx-fonts.js");
  const {
    addNativeSlide,
    addPictureSlide,
    countFonts,
    createPresentation,
    planSlide,
    setThemeFont,
    writePresentation,
  } = await import("./pptx-build.js");
  const pptx = createPresentation({ title, author: APP_NAME });
  const report = [];
  /** @type {Map<string, number>} */
  const usage = new Map();
  /** @type {Map<string, Set<string>>} */
  const used = new Map();
  for (const slide of slides) {
    await showOnly(page, slide.number);
    let record;
    try {
      record = await page.evaluate(extractSlide, slide.number);
    } catch {
      record = null;
    }
    // A step's copy reads the finished slide's notes after it (a .speaker-notes beside the slide).
    if (record && slide.step !== null) record.notes = "";
    const plan = planSlide(record, { images });
    const hidden = slide.skipped;
    const animation = slide.step === null ? animations.get(slide.slide) : undefined;
    if (animation) {
      addPictureSlide(pptx, animation, { hidden, notes: record?.notes ?? "", type: "gif" });
      report.push({
        number: slide.number,
        slide: slide.slide,
        step: null,
        skipped: hidden,
        notes: Boolean(record?.notes),
        mode: "animated",
      });
      continue;
    }
    if (plan.mode === "image") {
      const { png } = await photograph(page, { x: 0, y: 0, w: SLIDE_WIDTH, h: SLIDE_HEIGHT });
      addPictureSlide(pptx, png, { hidden, notes: record?.notes ?? "" });
    } else {
      countFonts(record, usage);
      for (const item of record.items) {
        if (item.type !== "text") continue;
        for (const run of item.runs) {
          if (!run.font || !run.text) continue;
          if (!used.has(run.font)) used.set(run.font, new Set());
          used.get(run.font)?.add(fontSlot(run.bold, run.italic));
        }
      }
      const photos = new Map();
      for (const item of record.items) {
        if (item.type !== "raster") continue;
        photos.set(item.token, await photograph(page, item, { token: item.token, mode: item.mode }));
      }
      let background = null;
      if (record.backgroundShot) {
        background = (
          await photograph(
            page,
            { x: 0, y: 0, w: SLIDE_WIDTH, h: SLIDE_HEIGHT },
            { token: record.backgroundShot, mode: "own" },
          )
        ).png;
      }
      addNativeSlide(pptx, record, photos, { hidden, background, target });
    }
    report.push({
      number: slide.number,
      slide: slide.slide,
      step: slide.step,
      skipped: slide.skipped,
      notes: Boolean(record?.notes),
      ...plan,
    });
  }
  const themeFont = setThemeFont(pptx, usage);
  let bytes = await writePresentation(pptx);
  let fonts = null;
  if (embed && used.size) {
    fonts = await embedDeckFonts(page, bytes, used);
    bytes = fonts.bytes;
  }
  return { bytes, report, themeFont, fonts };
}

/** The deck's motion.play; a deck.json that does not read plays as one without a setting. */
function deckPlayOf(deckDir) {
  try {
    return readDeckConfig(deckDir).config.motion.play;
  } catch {
    return undefined;
  }
}

/** The deck's motion.every, how long a step holds in a recording. */
function deckEveryOf(deckDir) {
  try {
    return readDeckConfig(deckDir).config.motion.every;
  } catch {
    return undefined;
  }
}

/** The deck's skipped slides, by number. */
function skippedSlideNumbers(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element, i) => ({ number: i + 1, skip: $(element).attr("data-skip") }))
    .filter(({ skip }) => skip !== undefined && skip !== "false")
    .map(({ number }) => number);
}

/** `deck export --gif <slide>`: one slide's motion as a looping GIF (record.js). */
async function exportGif(deckDir, { slide, out, browser, now = () => new Date() }) {
  if (!Number.isInteger(slide) || /** @type {number} */ (slide) < 1) {
    throw new AxiError("A GIF export needs a slide number", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} export <deck> --gif <slide>\``,
    ]);
  }
  const number = /** @type {number} */ (slide);
  const file = path.resolve(out ?? defaultExportPath(deckDir, "gif", number));
  if (path.extname(file).toLowerCase() !== ".gif") {
    throw new AxiError("A GIF export must end in .gif", "VALIDATION_ERROR", ["Pass --out <file>.gif"]);
  }
  const started = Date.now();
  const chrome = browser ?? (await launchBrowser());
  let recorded;
  try {
    recorded = await recordSlideGif(chrome, deckDir, number, { every: deckEveryOf(deckDir) });
  } finally {
    if (!browser) await chrome.close().catch(() => {});
  }
  writeAtomic(file, recorded.gif);
  const where = path.relative(deckDir, file).startsWith("..") ? file : path.relative(deckDir, file);
  const seconds = (recorded.duration_ms / 1000).toFixed(1);
  const note = recordNote(deckDir, {
    trigger: "export",
    summary: `Exported GIF of slide ${number}: ${seconds} s, ${Math.round(recorded.gif.length / 1024)} KB to ${where}`,
    slideCount: slideMotion(readFileSync(path.join(deckDir, DECK_HTML), "utf8"), number)?.slides ?? 0,
    details: { export: { format: "gif", file, bytes: recorded.gif.length, slide: number } },
    now,
  });
  return {
    format: "gif",
    file,
    bytes: recorded.gif.length,
    slide: number,
    steps: recorded.steps,
    ...(recorded.morph_in ? { morph_in: true } : {}),
    frames: recorded.frames,
    duration_ms: recorded.duration_ms,
    took_ms: Date.now() - started,
    history_note: note.id,
  };
}

function uploadFailureMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Export a deck folder.
 * @param {string} deckDir
 * @param {{ format: "pdf" | "pptx" | "gslides" | "gif", out?: string, images?: boolean, steps?: boolean,
 *   animated?: boolean, slide?: number, browser?: any, now?: () => Date, upload?: boolean, embedFonts?: boolean,
 *   google?: { credentials?: { token: string, quotaProject: string }, fetchImpl?: typeof fetch,
 *     env?: NodeJS.ProcessEnv } }} options
 *   `steps` lays stepped slides out step by step; `animated` makes each moving slide its GIF; a
 *   GIF export records `slide`. `browser` is a launched puppeteer Browser to
 *   reuse (not closed). `upload: false` writes the
 *   Google Slides .pptx without uploading it; `google` replaces the login and network, for tests.
 * @returns {Promise<Record<string, any>>}
 */
export async function exportDeck(
  deckDir,
  {
    format,
    out,
    images = false,
    steps = false,
    animated = false,
    slide,
    browser,
    now = () => new Date(),
    upload = true,
    embedFonts = true,
    google = {},
  },
) {
  const spec = EXPORT_FORMATS[format];
  if (!spec) throw new AxiError(`Unknown export format ${format}`, "VALIDATION_ERROR");
  if (steps && animated) throw new AxiError("Export --steps or --animated, not both", "VALIDATION_ERROR");
  if (animated && format !== "pptx" && format !== "gslides") {
    throw new AxiError("--animated applies to --pptx and --gslides only: a PDF cannot move", "VALIDATION_ERROR");
  }
  if (!existsSync(path.join(deckDir, DECK_HTML))) {
    throw new AxiError(`No ${DECK_HTML} in ${deckDir}`, "NOT_FOUND", [
      `Create a deck with \`${DECK_COMMAND} new <dir>\``,
    ]);
  }
  // The browser renders deck.html, which a split deck builds from its slide files first.
  if (isSplitDeck(deckDir)) buildSplitDeck(deckDir);
  if (format === "gif") return exportGif(deckDir, { slide, out, browser, now });
  const file = path.resolve(out ?? defaultExportPath(deckDir, format));
  if (path.extname(file).toLowerCase() !== spec.ext) {
    throw new AxiError(`A ${spec.label} export must end in ${spec.ext}`, "VALIDATION_ERROR", [
      `Pass --out <file>${spec.ext}`,
    ]);
  }
  const title = deckTitle(deckDir);
  const started = Date.now();
  const owned = !browser;
  const chrome = browser ?? (await launchBrowser());
  let slides;
  let bytes;
  let report = [];
  let fonts = null;
  /** @type {Map<number, Buffer>} */
  const animations = new Map();
  try {
    if (animated) {
      // Skipped slides stay editable hidden slides; every other slide that moves is its GIF.
      const html = readFileSync(path.join(deckDir, DECK_HTML), "utf8");
      const skippedNumbers = new Set(skippedSlideNumbers(html));
      for (const number of movingSlides(html)) {
        if (skippedNumbers.has(number)) continue;
        animations.set(number, (await recordSlideGif(chrome, deckDir, number, { every: deckEveryOf(deckDir) })).gif);
      }
    }
    const opened = await openDeck(chrome, deckDir, { steps, deckPlay: deckPlayOf(deckDir) });
    slides = opened.slides;
    if (slides.length === 0) {
      throw new AxiError(`${path.join(deckDir, DECK_HTML)} has no slides (no <div class="slide">)`, "VALIDATION_ERROR");
    }
    try {
      if (format === "pdf") bytes = await renderPdf(opened.page, slides);
      else {
        ({ bytes, report, fonts } = await exportPptx(opened.page, slides, {
          title,
          images,
          target: format === "gslides" ? "google" : "powerpoint",
          // Google Slides ignores embedded fonts and uses its own Google Fonts.
          embed: format === "pptx" && embedFonts && !images,
          animations,
        }));
      }
    } finally {
      await opened.page.close().catch(() => {});
    }
  } finally {
    if (owned) await chrome.close().catch(() => {});
  }
  writeAtomic(file, bytes);

  // A Google Slides copy: a new private file in the user's Drive, marked as derived from this
  // version of the deck. A failed upload still leaves the .pptx to upload by hand.
  let googleFile = null;
  let source = null;
  let uploadError = null;
  if (format === "gslides" && upload) {
    source = deckSource(deckDir);
    const labels = copyLabels({ title, deckName: path.basename(deckDir), source: source.label, at: now() });
    try {
      const credentials = google.credentials ?? (await googleCredentials({ env: google.env }));
      googleFile = await uploadAsGoogleSlides(bytes, { ...labels, credentials, fetchImpl: google.fetchImpl });
    } catch (error) {
      uploadError = error;
    }
  }

  // People and agents edit the deck by its own slide numbers, so every list names those.
  const deckSlides = slides.filter((slide) => slide.step === null);
  const skipped = deckSlides.filter((slide) => slide.skipped).map((slide) => slide.slide);
  const stepped = [...new Set(slides.filter((slide) => slide.step !== null).map((slide) => slide.slide))];
  const pictures = report.filter((entry) => entry.mode === "image");
  const withPictures = report.filter((entry) => entry.mode === "native" && Object.keys(entry.parts ?? {}).length > 0);
  const textInPictures = report.filter((entry) => entry.mode === "native" && entry.textInPictures?.length);
  const exported = format === "pdf" ? slides.filter((slide) => !slide.skipped).length : slides.length;
  const where = path.relative(deckDir, file).startsWith("..") ? file : path.relative(deckDir, file);
  const unit = steps && format === "pdf" ? "page" : "slide";
  const summaryParts = [`Exported ${spec.label}: ${exported} ${unit}${exported === 1 ? "" : "s"} to ${where}`];
  if (stepped.length) summaryParts[0] += `, one per step of ${numbersText(stepped)}`;
  if (animations.size) summaryParts.push(`${numbersText([...animations.keys()])} animated (GIF)`);
  if (googleFile) summaryParts.push(`a new Google Slides copy, made from ${source?.label}`);
  if (uploadError) summaryParts.push(`not uploaded to Google Slides (${uploadFailureMessage(uploadError)})`);
  if (format === "pdf" && skipped.length) summaryParts.push(`${numbersText(skipped)} skipped`);
  if (format !== "pdf" && pictures.length && !images) {
    summaryParts.push(`${numbersText([...new Set(pictures.map((entry) => entry.slide))])} as pictures`);
  }
  const note = recordNote(deckDir, {
    trigger: "export",
    summary: summaryParts.join("; "),
    slideCount: deckSlides.length,
    details: {
      export: {
        format,
        file,
        bytes: bytes.length,
        ...(steps ? { steps: true } : {}),
        ...(animated ? { animated: true } : {}),
        ...(googleFile ? { google_slides: googleFile } : {}),
        ...(source ? { source } : {}),
      },
    },
    now,
  });
  if (uploadError) {
    const suggestions = /** @type {any} */ (uploadError)?.suggestions ?? [];
    throw new AxiError(
      `${uploadFailureMessage(uploadError)}. The Google Slides .pptx is at ${file}`,
      /** @type {any} */ (uploadError)?.code ?? "SERVER_ERROR",
      suggestions,
    );
  }

  return {
    format,
    file,
    bytes: bytes.length,
    slides: deckSlides.length,
    ...(steps ? { stepped_slides: stepped } : {}),
    ...(animated ? { animated_slides: [...animations.keys()] } : {}),
    ...(format === "pdf"
      ? { pages: exported, ...(skipped.length ? { skipped_slides_left_out: skipped } : {}) }
      : {
          ...(googleFile
            ? {
                google_slides: { url: googleFile.url, name: googleFile.name, id: googleFile.id },
                source: source?.label,
                derived_copy: DERIVED_COPY_NOTE,
              }
            : {}),
          ...(steps ? { exported_slides: report.length } : {}),
          editable_slides: report.length - pictures.length - animations.size,
          ...(pictures.length
            ? {
                picture_slides: pictures.map((entry) => ({
                  slide: entry.slide,
                  ...(entry.step !== null ? { step: entry.step } : {}),
                  reason: entry.reason,
                })),
              }
            : {}),
          // Logos, icons and charts are pictures on most slides; only text inside a picture is
          // worth listing, because that text cannot be edited.
          slides_with_pictures: withPictures.length,
          ...(textInPictures.length
            ? {
                text_in_pictures: textInPictures.map((entry) => ({
                  slide: entry.slide,
                  ...(entry.step !== null ? { step: entry.step } : {}),
                  in: /** @type {string[]} */ (entry.textInPictures).join(", "),
                })),
              }
            : {}),
          ...(skipped.length ? { skipped_slides_hidden: skipped } : {}),
          speaker_notes: report.filter((entry) => entry.notes).length,
          ...(fonts?.embedded.length ? { fonts_embedded: fonts.embedded } : {}),
          ...(fonts?.notEmbedded.length ? { fonts_not_embedded: fonts.notEmbedded } : {}),
        }),
    took_ms: Date.now() - started,
    history_note: note.id,
  };
}

/**
 * `deck export <deck> --pdf|--pptx|--gslides|--gif <slide> [--out file] [--steps | --animated] [--images]
 * [--no-upload] [--no-embed-fonts]`.
 * @param {string[]} args
 */
export async function runExport(args) {
  const { positional, flags, switches } = parseArgs(args, {
    values: ["out", "gif"],
    booleans: ["pdf", "pptx", "gslides", "steps", "animated", "images", "no-upload", "no-embed-fonts"],
  });
  const usage = [
    `Run \`${DECK_COMMAND} export <deck> --pdf|--pptx|--gslides|--gif <slide> [--out file] [--steps | --animated] [--images] [--no-upload] [--no-embed-fonts]\``,
  ];
  const formats = [...["pdf", "pptx", "gslides"].filter((name) => switches[name]), ...(flags.gif ? ["gif"] : [])];
  if (positional.length !== 1) throw new AxiError("export takes one deck", "VALIDATION_ERROR", usage);
  if (formats.length !== 1) {
    throw new AxiError("Pick one of --pdf, --pptx, --gslides or --gif <slide>", "VALIDATION_ERROR", usage);
  }
  const [format] = formats;
  const slide = Number(flags.gif);
  if (format === "gif" && !(/^\d+$/.test(flags.gif) && slide >= 1)) {
    throw new AxiError("--gif takes a slide number, such as --gif 3", "VALIDATION_ERROR", usage);
  }
  if (switches.steps && format === "gif") {
    throw new AxiError(
      "--steps applies to --pdf, --pptx and --gslides; a GIF plays the steps",
      "VALIDATION_ERROR",
      usage,
    );
  }
  if (switches.animated && format !== "pptx" && format !== "gslides") {
    throw new AxiError("--animated applies to --pptx and --gslides only", "VALIDATION_ERROR", usage);
  }
  if (switches.animated && switches.steps) {
    throw new AxiError("Export --steps or --animated, not both", "VALIDATION_ERROR", usage);
  }
  if (switches.images && (format === "pdf" || format === "gif")) {
    throw new AxiError("--images applies to --pptx and --gslides only", "VALIDATION_ERROR", usage);
  }
  if (switches["no-upload"] && format !== "gslides") {
    throw new AxiError("--no-upload applies to --gslides only", "VALIDATION_ERROR", usage);
  }
  if (switches["no-embed-fonts"] && format !== "pptx") {
    throw new AxiError("--no-embed-fonts applies to --pptx only", "VALIDATION_ERROR", usage);
  }
  const deckDir = deckDirFor(positional[0]);
  const result = await exportDeck(deckDir, {
    format: /** @type {"pdf" | "pptx" | "gslides" | "gif"} */ (format),
    out: flags.out,
    images: Boolean(switches.images),
    steps: Boolean(switches.steps),
    animated: Boolean(switches.animated),
    ...(format === "gif" ? { slide } : {}),
    upload: !switches["no-upload"],
    embedFonts: !switches["no-embed-fonts"],
  });
  const help = [];
  if (format === "gslides") help.push(result.google_slides ? DERIVED_COPY_NOTE : GOOGLE_SLIDES_STEPS);
  if (format !== "pdf" && "picture_slides" in result) {
    help.push("Picture slides look exactly like the deck but their text is not editable; the notes are kept");
  }
  help.push(`History records the export: \`${DECK_COMMAND} snapshots ${positional[0]}\``);
  return { deck: deckDir, ...result, help };
}
