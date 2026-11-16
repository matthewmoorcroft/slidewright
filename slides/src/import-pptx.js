// `deck import-pptx <file.pptx|Google Slides link> <new-deck>` and the New deck dialog's "From an
// existing deck": a PowerPoint (or a Google Slides deck, exported by Drive as one) becomes a new
// deck on the chosen design pack. It imports the content, not the look.
//
// A .pptx is a ZIP of XML (PresentationML). readPptx opens it with the bounded ZIP reader, reads
// the slide order from ppt/presentation.xml and, per slide, the title and subtitle placeholders,
// body paragraphs (bullet levels, bold, italic, links), pictures, simple tables, speaker notes and
// whether the slide is hidden. Each slide is then mapped onto one of the pack's templates (cover,
// section, content, two-column) and filled with that content. Everything the mapping cannot carry
// (charts, SmartArt, grouped and free-form shapes, connectors, video and audio, animations,
// unsupported image formats) is recorded per slide with its text, in the result and in
// import-report.md, so nothing is dropped silently. The source deck's masters, theme, positions
// and fonts are never carried: the pack replaces them.
//
// The file is untrusted. The ZIP reader refuses unsafe names, symlinks and archives that unpack
// past the limits below; the XML parser resolves no external entities; every text run is escaped
// into HTML; and a picture is copied only when its magic bytes say PNG, JPEG or WebP.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { detectImageType } from "../../src/attachment-store.js";
import { parseArgs } from "./args.js";
import { DECK_FILE, DECK_HTML, materializeTheme, writeDeckGitignore } from "./deck-config.js";
import { defaultPackName, findTheme, packThemes, resolvePack } from "./design-packs.js";
import { DECK_COMMAND } from "./identity.js";
import { renumberDeck } from "./renumber.js";
import { deckShellHtml } from "./scaffold.js";
import { stampSlideIds } from "./slide-ids.js";
import { recordNote } from "./snapshots.js";
import { listTemplates, templateSlideHtml } from "./templates.js";
import { readZip } from "./zip.js";

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const IMPORT_REPORT = "import-report.md";
export const IMPORT_ASSETS_DIR = "assets";
// Bounds for an untrusted .pptx: the upload, each unpacked part, the whole unpacked archive, the
// number of parts and the number of slides.
export const PPTX_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxEntries: 5000,
  maxSlides: 500,
});
// A picture covering this share of the slide, with little text beside it, makes the slide a
// picture slide.
const PICTURE_DOMINANT_SHARE = 0.4;
const USAGE = [
  `Run \`${DECK_COMMAND} import-pptx <file.pptx|Google Slides link> <new-deck-folder> [--design <pack>] [--theme <name>] [--title "T"]\``,
];

const REL_SLIDE = /\/slide$/;
const REL_LAYOUT = /\/slideLayout$/;
const REL_NOTES = /\/notesSlide$/;
const REL_CHART = /\/chart$/;
const REL_DIAGRAM_DATA = /\/diagramData$/;
const URI_TABLE = "http://schemas.openxmlformats.org/drawingml/2006/table";
const URI_CHART = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const URI_DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram";
const URI_OLE = "http://schemas.openxmlformats.org/presentationml/2006/ole";
// Placeholders that carry slide furniture, not content.
const FURNITURE_PLACEHOLDERS = new Set(["dt", "ftr", "sldNum", "hdr", "sldImg"]);
const TITLE_PLACEHOLDERS = new Set(["title", "ctrTitle"]);
// The slide-level kinds of loss, in the words the report uses.
const LOSS_LABELS = {
  chart: "a chart",
  smartart: "a SmartArt graphic",
  group: "a group of shapes",
  shape: "a drawn shape",
  connector: "connectors or lines",
  object: "an embedded object",
  video: "a video",
  audio: "an audio clip",
  image: "an image in a format a deck cannot show",
  animation: "animations",
  transition: "a slide transition",
};

function invalid(message, help = USAGE) {
  return new AxiError(message, "VALIDATION_ERROR", help);
}

// ---- Reading the package ---------------------------------------------------------------------

/** Children of an XML element with the given qualified name. */
function kids(node, name) {
  return (node?.children ?? []).filter((child) => child.type === "tag" && child.name === name);
}

function kid(node, name) {
  return kids(node, name)[0] ?? null;
}

/** The first descendant with the given qualified name, depth first. */
function find(node, name) {
  for (const child of node?.children ?? []) {
    if (child.type !== "tag") continue;
    if (child.name === name) return child;
    const deeper = find(child, name);
    if (deeper) return deeper;
  }
  return null;
}

function findAll(node, name, out = []) {
  for (const child of node?.children ?? []) {
    if (child.type !== "tag") continue;
    if (child.name === name) out.push(child);
    findAll(child, name, out);
  }
  return out;
}

function attr(node, name) {
  return node?.attribs?.[name];
}

function textOf(node) {
  return findAll(node, "a:t")
    .map((t) => (t.children ?? []).map((child) => child.data ?? "").join(""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseXml(data) {
  const $ = cheerio.load(data.toString("utf8"), { xml: { xmlMode: true, decodeEntities: true } });
  return $.root()[0];
}

/** A part's relationships: rId -> { type, target (package path or external URL), external }. */
function readRels(files, part) {
  const relsPath = path.posix.join(path.posix.dirname(part), "_rels", `${path.posix.basename(part)}.rels`);
  const data = files.get(relsPath);
  const rels = new Map();
  if (!data) return rels;
  const root = parseXml(data);
  for (const rel of findAll(root, "Relationship")) {
    const id = attr(rel, "Id");
    const target = String(attr(rel, "Target") ?? "");
    if (!id) continue;
    const external = attr(rel, "TargetMode") === "External";
    const resolved = external
      ? target
      : target.startsWith("/")
        ? target.slice(1)
        : path.posix.normalize(path.posix.join(path.posix.dirname(part), target));
    rels.set(id, { type: String(attr(rel, "Type") ?? ""), target: resolved, external });
  }
  return rels;
}

function relOfType(rels, pattern) {
  return [...rels.values()].find((rel) => pattern.test(rel.type)) ?? null;
}

function geometry(node) {
  const xfrm = find(node, "a:xfrm") ?? find(node, "p:xfrm");
  const off = kid(xfrm, "a:off");
  const ext = kid(xfrm, "a:ext");
  return {
    x: Number(attr(off, "x") ?? 0) || 0,
    y: Number(attr(off, "y") ?? 0) || 0,
    w: Number(attr(ext, "cx") ?? 0) || 0,
    h: Number(attr(ext, "cy") ?? 0) || 0,
  };
}

/** A web link a deck may carry: http(s) or mailto only. */
function safeHref(rel) {
  if (!rel?.external) return "";
  return /^(?:https?:|mailto:)/i.test(rel.target) ? rel.target : "";
}

/**
 * The paragraphs of a text body: level, whether it is a bullet, and its runs.
 * @param {any} txBody
 * @param {Map<string, any>} rels
 * @param {boolean} bulletsByDefault body placeholders bullet unless told not to; text boxes do not
 */
function readParagraphs(txBody, rels, bulletsByDefault) {
  const paragraphs = [];
  for (const p of kids(txBody, "a:p")) {
    const pPr = kid(p, "a:pPr");
    const level = Math.min(Math.max(Number(attr(pPr, "lvl") ?? 0) || 0, 0), 4);
    let bullet = bulletsByDefault;
    if (kid(pPr, "a:buNone")) bullet = false;
    if (kid(pPr, "a:buChar") || kid(pPr, "a:buAutoNum") || kid(pPr, "a:buBlip")) bullet = true;
    const numbered = Boolean(kid(pPr, "a:buAutoNum"));
    const runs = [];
    for (const child of p.children ?? []) {
      if (child.type !== "tag") continue;
      if (child.name === "a:br") {
        runs.push({ text: "\n" });
        continue;
      }
      if (child.name !== "a:r" && child.name !== "a:fld") continue;
      // A slide-number field restates furniture the deck draws itself.
      if (child.name === "a:fld" && /slidenum/i.test(String(attr(child, "type") ?? ""))) continue;
      const rPr = kid(child, "a:rPr");
      const text = (kid(child, "a:t")?.children ?? []).map((node) => node.data ?? "").join("");
      if (!text) continue;
      const link = kid(rPr, "a:hlinkClick");
      runs.push({
        text,
        ...(attr(rPr, "b") === "1" || attr(rPr, "b") === "true" ? { bold: true } : {}),
        ...(attr(rPr, "i") === "1" || attr(rPr, "i") === "true" ? { italic: true } : {}),
        ...(link && safeHref(rels.get(attr(link, "r:id"))) ? { href: safeHref(rels.get(attr(link, "r:id"))) } : {}),
      });
    }
    const plain = runs
      .map((run) => run.text)
      .join("")
      .trim();
    if (!plain) continue;
    paragraphs.push({ level, bullet, numbered, runs });
  }
  return paragraphs;
}

function paragraphsText(paragraphs) {
  return paragraphs
    .map((paragraph) =>
      paragraph.runs
        .map((run) => run.text)
        .join("")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .join(" / ");
}

/** The words a chart or SmartArt part carries, for its loss note. */
function partText(files, part, max = 240) {
  const data = files.get(part);
  if (!data) return "";
  const root = parseXml(data);
  const words = [...findAll(root, "a:t"), ...findAll(root, "c:v")]
    .map((node) =>
      (node.children ?? [])
        .map((child) => child.data ?? "")
        .join("")
        .trim(),
    )
    .filter(Boolean);
  const unique = [...new Set(words)].join(", ");
  return unique.length > max ? `${unique.slice(0, max - 1)}…` : unique;
}

/**
 * One slide's content.
 * @param {Map<string, Buffer>} files
 * @param {string} part e.g. ppt/slides/slide1.xml
 * @param {Set<string>} fonts the custom fonts seen so far
 */
function readSlide(files, part, fonts) {
  const root = parseXml(files.get(part));
  const sld = kid(root, "p:sld");
  const rels = readRels(files, part);
  const slide = {
    hidden: attr(sld, "show") === "0" || attr(sld, "show") === "false",
    layout: { type: "", name: "" },
    title: "",
    ctrTitle: false,
    subtitle: "",
    /** @type {Array<{ placeholder: boolean, geometry: any, paragraphs: any[] }>} */
    bodies: [],
    /** @type {Array<{ data: Buffer, ext: string, alt: string, geometry: any }>} */
    pictures: [],
    /** @type {string[][][]} */
    tables: [],
    notes: "",
    /** @type {Array<{ kind: string, text: string }>} */
    lost: [],
  };
  const layoutRel = relOfType(rels, REL_LAYOUT);
  if (layoutRel && files.has(layoutRel.target)) {
    const layoutRoot = parseXml(files.get(layoutRel.target));
    const layout = kid(layoutRoot, "p:sldLayout");
    slide.layout = {
      type: String(attr(layout, "type") ?? ""),
      name: String(attr(kid(layout, "p:cSld"), "name") ?? ""),
    };
  }
  for (const latin of findAll(sld, "a:latin")) {
    const face = String(attr(latin, "typeface") ?? "");
    if (face && !face.startsWith("+")) fonts.add(face);
  }

  const lose = (kind, text = "") => slide.lost.push({ kind, text });
  const visit = (node) => {
    for (const child of node.children ?? []) {
      if (child.type !== "tag") continue;
      if (child.name === "mc:AlternateContent") {
        // The newer form PowerPoint offers, which readers that know it use.
        const choice = kid(child, "mc:Choice") ?? kid(child, "mc:Fallback");
        if (choice) visit(choice);
        continue;
      }
      if (child.name === "p:sp") readShape(child);
      else if (child.name === "p:pic") readPicture(child);
      else if (child.name === "p:graphicFrame") readFrame(child);
      else if (child.name === "p:grpSp") lose("group", textOf(child));
      else if (child.name === "p:cxnSp") lose("connector");
      else if (child.name === "p:contentPart") lose("shape");
    }
  };

  function readShape(sp) {
    const nvPr = find(kid(sp, "p:nvSpPr"), "p:nvPr");
    const ph = kid(nvPr, "p:ph");
    const type = ph ? String(attr(ph, "type") ?? "body") : "";
    if (FURNITURE_PLACEHOLDERS.has(type)) return;
    const txBody = kid(sp, "p:txBody");
    if (TITLE_PLACEHOLDERS.has(type)) {
      const text = paragraphsText(readParagraphs(txBody, rels, false));
      if (text && !slide.title) slide.title = text.replaceAll(" / ", " ");
      if (type === "ctrTitle") slide.ctrTitle = true;
      return;
    }
    if (type === "subTitle") {
      const text = paragraphsText(readParagraphs(txBody, rels, false));
      if (text) slide.subtitle = slide.subtitle ? `${slide.subtitle} ${text}` : text;
      return;
    }
    const isTextBox = attr(kid(kid(sp, "p:nvSpPr"), "p:cNvSpPr"), "txBox") === "1";
    const spPr = kid(sp, "p:spPr");
    const preset = attr(kid(spPr, "a:prstGeom"), "prst");
    const custom = Boolean(kid(spPr, "a:custGeom"));
    const paragraphs = readParagraphs(txBody, rels, Boolean(ph));
    // A drawn shape (an arrow, a rounded card, a free-form outline) is part of a diagram the
    // template cannot draw; its words go into the loss note so the agent can rebuild it.
    if (!ph && !isTextBox && (custom || (preset && preset !== "rect"))) {
      lose("shape", paragraphsText(paragraphs));
      return;
    }
    if (!paragraphs.length) return;
    slide.bodies.push({ placeholder: Boolean(ph), geometry: geometry(sp), paragraphs });
  }

  function readPicture(pic) {
    const nvPicPr = kid(pic, "p:nvPicPr");
    const nvPr = kid(nvPicPr, "p:nvPr");
    if (find(nvPr, "a:videoFile") || find(nvPr, "p14:media")) {
      lose(find(nvPr, "a:audioFile") ? "audio" : "video", String(attr(kid(nvPicPr, "p:cNvPr"), "descr") ?? ""));
      return;
    }
    if (find(nvPr, "a:audioFile")) {
      lose("audio");
      return;
    }
    const alt = String(attr(kid(nvPicPr, "p:cNvPr"), "descr") ?? "").trim();
    const blip = find(kid(pic, "p:blipFill"), "a:blip");
    const rel = rels.get(attr(blip, "r:embed"));
    const data = rel && !rel.external ? files.get(rel.target) : null;
    const type = data ? detectImageType(data) : null;
    if (!type) {
      lose("image", `${rel ? path.posix.basename(rel.target) : "a linked picture"}${alt ? ` (${alt})` : ""}`);
      return;
    }
    slide.pictures.push({ data, ext: type.ext, alt, geometry: geometry(pic) });
  }

  function readFrame(frame) {
    const data = find(frame, "a:graphicData");
    const uri = String(attr(data, "uri") ?? "");
    if (uri === URI_TABLE) {
      const rows = kids(find(data, "a:tbl"), "a:tr").map((tr) =>
        kids(tr, "a:tc")
          // A cell merged into its neighbour carries no text of its own.
          .filter((tc) => attr(tc, "hMerge") !== "1" && attr(tc, "vMerge") !== "1")
          .map((tc) => paragraphsText(readParagraphs(kid(tc, "a:txBody"), rels, false))),
      );
      if (rows.some((row) => row.some(Boolean))) slide.tables.push(rows);
      return;
    }
    if (uri === URI_CHART) {
      const chartRel = rels.get(attr(find(data, "c:chart"), "r:id")) ?? relOfType(rels, REL_CHART);
      lose("chart", chartRel ? partText(files, chartRel.target) : "");
      return;
    }
    if (uri === URI_DIAGRAM) {
      const dataRel = rels.get(attr(find(data, "dgm:relIds"), "r:dm")) ?? relOfType(rels, REL_DIAGRAM_DATA);
      lose("smartart", dataRel ? partText(files, dataRel.target) : "");
      return;
    }
    if (uri === URI_OLE) {
      lose("object", String(attr(find(frame, "p:cNvPr"), "name") ?? ""));
      return;
    }
    lose("object");
  }

  visit(find(kid(sld, "p:cSld"), "p:spTree") ?? { children: [] });
  if (find(sld, "p:timing")) lose("animation");
  if (kid(sld, "p:transition") || find(sld, "p:transition")) lose("transition");

  // No title placeholder: the topmost short single-line text box reads as the title.
  if (!slide.title) {
    const candidates = slide.bodies
      .filter((body) => body.paragraphs.length === 1 && paragraphsText(body.paragraphs).split(/\s+/).length <= 15)
      .sort((a, b) => a.geometry.y - b.geometry.y);
    if (candidates[0]) {
      slide.title = paragraphsText(candidates[0].paragraphs);
      slide.bodies.splice(slide.bodies.indexOf(candidates[0]), 1);
    }
  }
  slide.bodies.sort((a, b) => a.geometry.x - b.geometry.x || a.geometry.y - b.geometry.y);

  const notesRel = relOfType(rels, REL_NOTES);
  if (notesRel && files.has(notesRel.target)) {
    const notesRoot = parseXml(files.get(notesRel.target));
    const parts = [];
    for (const sp of findAll(notesRoot, "p:sp")) {
      const ph = find(kid(sp, "p:nvSpPr"), "p:ph");
      if (String(attr(ph, "type") ?? "") !== "body") continue;
      const text = readParagraphs(kid(sp, "p:txBody"), new Map(), false)
        .map((paragraph) =>
          paragraph.runs
            .map((run) => run.text)
            .join("")
            .trim(),
        )
        .join("\n");
      if (text.trim()) parts.push(text.trim());
    }
    slide.notes = parts.join("\n\n");
  }
  return slide;
}

/**
 * Read a .pptx into slides of content. Throws VALIDATION_ERROR when the file is not a usable
 * PowerPoint deck.
 * @param {Buffer} buffer
 */
export function readPptx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw invalid("That file is not a PowerPoint deck (.pptx)", [
      "Save or download it as PowerPoint (.pptx); .ppt, .key and PDF files are not supported",
    ]);
  }
  if (buffer.length > PPTX_LIMITS.maxFileBytes) {
    throw invalid(`The deck is larger than the ${PPTX_LIMITS.maxFileBytes / 1024 / 1024} MB import limit`);
  }
  const entries = readZip(buffer, {
    maxEntryBytes: PPTX_LIMITS.maxEntryBytes,
    maxTotalBytes: PPTX_LIMITS.maxTotalBytes,
    maxEntries: PPTX_LIMITS.maxEntries,
  });
  const files = new Map(entries.map((entry) => [entry.name, entry.data]));
  const presentationPart = "ppt/presentation.xml";
  if (!files.has(presentationPart)) {
    throw invalid("That file is not a PowerPoint deck: it has no ppt/presentation.xml", [
      "Save or download it as PowerPoint (.pptx)",
    ]);
  }
  const presentation = kid(parseXml(files.get(presentationPart)), "p:presentation");
  const sldSz = kid(presentation, "p:sldSz");
  const size = {
    cx: Number(attr(sldSz, "cx") ?? 12192000) || 12192000,
    cy: Number(attr(sldSz, "cy") ?? 6858000) || 6858000,
  };
  const rels = readRels(files, presentationPart);
  const order = kids(kid(presentation, "p:sldIdLst"), "p:sldId")
    .map((node) => rels.get(attr(node, "r:id")))
    .filter((rel) => rel && REL_SLIDE.test(rel.type) && files.has(rel.target))
    .map((rel) => rel.target);
  if (order.length === 0) throw invalid("That PowerPoint deck has no slides");
  if (order.length > PPTX_LIMITS.maxSlides) {
    throw invalid(`That deck has ${order.length} slides; the import takes at most ${PPTX_LIMITS.maxSlides}`);
  }
  const fonts = new Set();
  const slides = order.map((part) => readSlide(files, part, fonts));
  const coreTitle = files.has("docProps/core.xml") ? textOfTag(files.get("docProps/core.xml"), "dc:title") : "";
  return { size, slides, fonts: [...fonts].sort(), title: coreTitle };
}

function textOfTag(data, name) {
  const node = find(parseXml(data), name);
  return (node?.children ?? [])
    .map((child) => child.data ?? "")
    .join("")
    .trim();
}

// ---- Mapping onto the pack -------------------------------------------------------------------

/**
 * Which of the pack's templates a slide maps onto: cover, section, two-column, table, picture or
 * content.
 * @param {ReturnType<typeof readPptx>["slides"][number]} slide
 * @param {number} index
 * @param {{ cx: number, cy: number }} size
 */
export function slideKind(slide, index, size) {
  const textBodies = slide.bodies.filter((body) => body.paragraphs.length);
  const words = textBodies.reduce((sum, body) => sum + paragraphsText(body.paragraphs).split(/\s+/).length, 0);
  if (slide.ctrTitle || (index === 0 && slide.title && !slide.tables.length && words <= 30)) return "cover";
  // A slide whose only other content did not carry over still had content: it is no divider.
  const drawn = slide.lost.some((loss) => loss.kind !== "animation" && loss.kind !== "transition");
  const nothingElse = !textBodies.length && !slide.pictures.length && !slide.tables.length && !drawn;
  if (slide.title && (slide.layout.type === "secHead" || nothingElse)) return "section";
  if (slide.tables.length) return "table";
  const area = size.cx * size.cy;
  const biggest = Math.max(0, ...slide.pictures.map((picture) => picture.geometry.w * picture.geometry.h));
  if (slide.pictures.length && biggest / area >= PICTURE_DOMINANT_SHARE && words <= 40) return "picture";
  if (textBodies.length === 2 && slide.pictures.length === 0) return "two-column";
  return "content";
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch);
}

function runsHtml(runs) {
  return runs
    .map((run) => {
      let html = escapeHtml(run.text).replace(/\n/g, "<br>");
      if (run.bold) html = `<strong>${html}</strong>`;
      if (run.italic) html = `<em>${html}</em>`;
      if (run.href) html = `<a href="${escapeHtml(run.href)}">${html}</a>`;
      return html;
    })
    .join("")
    .trim();
}

/** Paragraphs as HTML: bullet runs become nested lists (by level), other lines paragraphs. */
export function paragraphsHtml(paragraphs) {
  let html = "";
  /** @type {Array<"ul" | "ol">} */
  const open = [];
  const closeTo = (depth) => {
    while (open.length > depth) html += `</li></${open.pop()}>`;
  };
  for (const paragraph of paragraphs) {
    const content = runsHtml(paragraph.runs);
    if (!paragraph.bullet) {
      closeTo(0);
      html += `<p>${content}</p>`;
      continue;
    }
    const depth = paragraph.level + 1;
    const tag = paragraph.numbered ? "ol" : "ul";
    if (open.length >= depth) {
      closeTo(depth);
      html += `</li><li>${content}`;
      continue;
    }
    while (open.length < depth) {
      const top = open.length === 0;
      open.push(tag);
      html += top ? `<${tag} class="bullet-list"><li>` : `<${tag}><li>`;
    }
    html += content;
  }
  closeTo(0);
  return html;
}

function tableHtml(rows, className = "") {
  const [head, ...body] = rows;
  const cells = (row, tag) => row.map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("");
  return `<table${className ? ` class="${className}"` : ""}><thead><tr>${cells(head, "th")}</tr></thead><tbody>${body.map((row) => `<tr>${cells(row, "td")}</tr>`).join("")}</tbody></table>`;
}

// The template a kind fills, then the fallbacks a pack without it gets.
const KIND_TEMPLATES = {
  cover: ["cover", "content"],
  section: ["section", "content"],
  "two-column": ["two-column", "content"],
  table: ["decision-table", "content"],
  picture: ["content"],
  content: ["content"],
};

/** Template children that are the pack's furniture (logos, accent bars, the page number). */
function isFurniture($, node) {
  const element = $(node);
  if (element.is(".accent-bar, .footer-num, [class*='logo']")) return true;
  return element.is("img") && /logo/i.test(String(element.attr("src") ?? ""));
}

/**
 * One imported slide as the pack's template filled with its content.
 * @param {any} pack
 * @param {ReturnType<typeof readPptx>["slides"][number]} slide
 * @param {string} kind
 * @param {string[]} pictureFiles the deck-relative files of this slide's pictures, in order
 * @param {number} [number] the slide's place in the deck, for the template's page number
 */
export function slideHtml(pack, slide, kind, pictureFiles, number) {
  const slugs = new Set(listTemplates(pack).map((entry) => entry.slug));
  const slug = KIND_TEMPLATES[kind].find((candidate) => slugs.has(candidate));
  const base = slug
    ? templateSlideHtml(pack, slug).replace(/<script data-slide-scripts[\s\S]*?<\/script>/g, "")
    : '<div class="slide slide-content"><h2></h2></div>';
  const $ = cheerio.load(base, null, false);
  const root = $(".slide").first();
  const title = slide.title || "";
  const pictures = slide.pictures.map(
    (picture, i) =>
      `<img class="imported-picture" src="${escapeHtml(pictureFiles[i])}" alt="${escapeHtml(picture.alt)}">`,
  );
  const bodiesHtml = slide.bodies.map((body) => paragraphsHtml(body.paragraphs));

  if (slug === "cover") {
    root.children().each((_, node) => {
      if (!isFurniture($, node) && !$(node).is("h1, .subtitle")) $(node).remove();
    });
    root.find("h1").first().text(title);
    const subtitle = slide.subtitle || paragraphsText(slide.bodies.flatMap((body) => body.paragraphs));
    if (subtitle) root.find(".subtitle").first().text(subtitle);
    else root.find(".subtitle").remove();
  } else if (slug === "section") {
    root.children().each((_, node) => {
      if (!isFurniture($, node) && !$(node).is("h1, h2")) $(node).remove();
    });
    root.find("h1, h2").first().text(title);
    if (slide.subtitle)
      root
        .find("h1, h2")
        .first()
        .after(`<div class="subtitle">${escapeHtml(slide.subtitle)}</div>`);
  } else {
    root.children().each((_, node) => {
      if (!isFurniture($, node) && !$(node).is("h2")) $(node).remove();
    });
    let heading = root.children("h2").first();
    if (!heading.length) {
      root.prepend("<h2></h2>");
      heading = root.children("h2").first();
    }
    if (title) heading.text(title);
    else heading.remove();
    let content;
    if (kind === "two-column") {
      content = `<div class="two-col">${bodiesHtml.map((html) => `<div class="col">${html}</div>`).join("")}</div>`;
    } else if (kind === "table") {
      // The pack's decision table; it stretches to the space under the title only with enough
      // rows to fill it, since stretched rows would leave a short table mostly empty.
      const tables =
        slug === "decision-table"
          ? slide.tables.map((rows) =>
              rows.length > 3
                ? `<div class="table-fill fill">${tableHtml(rows, "decision")}</div>`
                : tableHtml(rows, "decision"),
            )
          : slide.tables.map((rows) => tableHtml(rows));
      content = [...bodiesHtml, ...tables, ...pictures].join("");
    } else if (pictures.length && bodiesHtml.length) {
      content = `<div class="two-col"><div class="col">${bodiesHtml.join("")}</div><div class="col">${pictures.join("")}</div></div>`;
    } else {
      content = [...bodiesHtml, ...pictures].join("");
    }
    const footer = root.children(".footer-num").first();
    if (footer.length) footer.before(content);
    else root.append(content);
  }
  if (slide.subtitle && slug !== "cover" && slug !== "section") {
    root
      .children("h2")
      .first()
      .after(`<div class="lead">${escapeHtml(slide.subtitle)}</div>`);
  }
  if (number) root.find(".footer-num").text(String(number).padStart(2, "0"));
  if (slide.hidden) root.attr("data-skip", "");
  root.attr("data-imported-as", kind);
  if (slide.notes.trim()) {
    const notes = slide.notes
      .trim()
      .split(/\n{2,}/)
      .map((paragraph) => escapeHtml(paragraph.trim()).replace(/\n/g, "<br>"))
      .join("<br><br>");
    root.append(`<div class="speaker-notes">${notes}</div>`);
  }
  return $.html(root);
}

// Pictures sit inside the template's own boxes; this keeps them from overflowing the frame.
const IMPORT_STYLE = `<style data-import-style>
.slide .imported-picture { display: block; max-width: 100%; max-height: 420px; object-fit: contain; margin: 0 auto; }
.slide[data-imported-as="picture"] .imported-picture { width: 100%; height: 470px; max-height: none; }
</style>`;

/** The loss notes, per slide and for the whole deck, in words. */
function describeLosses(parsed) {
  const slides = [];
  parsed.slides.forEach((slide, i) => {
    if (!slide.lost.length) return;
    const counts = new Map();
    for (const loss of slide.lost) counts.set(loss.kind, (counts.get(loss.kind) ?? 0) + 1);
    slides.push({
      slide: i + 1,
      lost: [...counts.entries()].map(([kind, count]) =>
        count > 1 ? `${count} × ${LOSS_LABELS[kind]}` : LOSS_LABELS[kind],
      ),
      text: slide.lost.map((loss) => loss.text).filter(Boolean),
      kinds: [...counts.keys()],
    });
  });
  return slides;
}

function lossSummary(losses) {
  const byKind = new Map();
  for (const entry of losses) {
    for (const kind of entry.kinds) {
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(entry.slide);
    }
  }
  return [...byKind.entries()].map(([kind, slides]) => {
    const which = slides.length === 1 ? `Slide ${slides[0]}` : `Slides ${slides.join(", ")}`;
    const fix =
      kind === "chart"
        ? "rebuild it as a chart from its data, or replace it"
        : kind === "smartart" || kind === "group" || kind === "shape" || kind === "connector"
          ? "rebuild it as a .flow diagram from its text, or replace it"
          : kind === "animation" || kind === "transition"
            ? "decks step slide by slide; nothing to rebuild"
            : "replace it or leave it out";
    return `${which} had ${LOSS_LABELS[kind]}: ${fix}`;
  });
}

function reportMarkdown({ title, source, pack, theme, kinds, losses, fonts, hidden, at }) {
  const lines = [
    `# Import report: ${title}`,
    "",
    `Imported from ${source} on ${at.toISOString()} onto the ${pack}${theme ? ` (${theme})` : ""} design pack.`,
    "The import carries the content, not the look: the pack replaces the source deck's masters, theme colours, fonts and exact positions.",
    "",
    "## Slides",
    "",
    "| Slide | Imported as | Lost |",
    "| --- | --- | --- |",
  ];
  kinds.forEach((kind, i) => {
    const lost = losses.find((entry) => entry.slide === i + 1);
    lines.push(
      `| ${i + 1}${hidden.includes(i + 1) ? " (hidden)" : ""} | ${kind} | ${lost ? lost.lost.join("; ") : ""} |`,
    );
  });
  if (losses.length) {
    lines.push("", "## What did not carry over", "");
    for (const entry of losses) {
      lines.push(
        `- Slide ${entry.slide}: ${entry.lost.join("; ")}${entry.text.length ? `. Its text: ${entry.text.map((text) => `"${text.replace(/\|/g, "/")}"`).join(", ")}` : ""}`,
      );
    }
  }
  if (fonts.length) lines.push("", `Fonts in the source deck (replaced by the pack's): ${fonts.join(", ")}.`);
  lines.push(
    "",
    "## Next",
    "",
    `- \`${DECK_COMMAND} lint <deck>\` judges density; slides that were dense in the source will be dense here.`,
    "- Rebuild or replace what did not carry over, in the first review round.",
    "",
  );
  return lines.join("\n");
}

/**
 * Import a .pptx as a new deck folder on a design pack.
 * @param {Buffer} buffer the .pptx
 * @param {string} target the new deck folder; it must not hold a deck yet
 * @param {{ design?: string | null, theme?: string | null, title?: string, source?: string,
 *   sourceLabel?: string, now?: () => Date }} [options]
 */
export function importPptx(
  buffer,
  target,
  { design = null, theme = null, title = "", source = "", sourceLabel = "", now = () => new Date() } = {},
) {
  const out = path.resolve(target);
  if (existsSync(path.join(out, DECK_HTML)) || existsSync(path.join(out, DECK_FILE))) {
    throw invalid(`${out} already has a deck`, ["Pick a new folder; an import only ever creates a deck"]);
  }
  const parsed = readPptx(buffer);
  const pack = resolvePack(design || defaultPackName(), { baseDir: out });
  // A style's label or earlier name is accepted, and deck.json records the style's own name.
  const style = theme ? findTheme(pack, theme) : null;
  if (theme && !style) {
    const themes = packThemes(pack).map((entry) => `${entry.name} (${entry.label})`);
    throw invalid(`Unknown theme "${theme}" for the ${pack.name} pack`, [
      themes.length ? `Themes in ${pack.name}: ${themes.join(", ")}` : `The ${pack.name} pack defines no themes`,
    ]);
  }
  const themeName = style?.name ?? null;
  const at = now();
  const deckTitle =
    String(title || "").trim() ||
    parsed.title ||
    parsed.slides.find((slide) => slide.title)?.title ||
    path.basename(out);
  const kinds = parsed.slides.map((slide, i) => slideKind(slide, i, parsed.size));
  const losses = describeLosses(parsed);
  const hidden = parsed.slides.map((slide, i) => (slide.hidden ? i + 1 : 0)).filter(Boolean);
  // Animations and transitions need nothing rebuilt, so the first round does not raise them.
  const followup = lossSummary(
    losses
      .map((entry) => ({
        ...entry,
        kinds: entry.kinds.filter((kind) => kind !== "animation" && kind !== "transition"),
      }))
      .filter((entry) => entry.kinds.length),
  );

  mkdirSync(out, { recursive: true });
  const config = {
    title: deckTitle,
    design: { pack: design || defaultPackName(), ...(themeName ? { theme: themeName } : {}) },
    materials: [],
    imported_from: { tool: "pptx", source: sourceLabel || source || "a .pptx file", at: at.toISOString() },
    // The first review round carries these (new-deck.js takeImportFollowup).
    ...(followup.length ? { import_followup: { report: IMPORT_REPORT, lost: followup } } : {}),
  };
  writeFileSync(path.join(out, DECK_FILE), `${JSON.stringify(config, null, 2)}\n`);
  writeDeckGitignore(out);

  const assetsDir = path.join(out, IMPORT_ASSETS_DIR);
  let pictureCount = 0;
  const slidesHtml = parsed.slides.map((slide, i) => {
    const files = slide.pictures.map((picture, j) => {
      mkdirSync(assetsDir, { recursive: true });
      const name = `slide-${i + 1}-${j + 1}.${picture.ext}`;
      writeFileSync(path.join(assetsDir, name), picture.data);
      pictureCount += 1;
      return `${IMPORT_ASSETS_DIR}/${name}`;
    });
    return slideHtml(pack, slide, kinds[i], files, i + 1);
  });
  const shell = deckShellHtml({ title: deckTitle, slides: slidesHtml.join("\n") }).replace(
    "</head>",
    `${IMPORT_STYLE}\n</head>`,
  );
  const numbered = renumberDeck(shell).html;
  const { html } = stampSlideIds(numbered);
  writeFileSync(path.join(out, DECK_HTML), html);
  materializeTheme(out, { html });
  const sourceText = sourceLabel || source || "a .pptx file";
  writeFileSync(
    path.join(out, IMPORT_REPORT),
    reportMarkdown({
      title: deckTitle,
      source: sourceText,
      pack: pack.name,
      theme: themeName,
      kinds,
      losses,
      fonts: parsed.fonts,
      hidden,
      at,
    }),
  );
  const summary = lossSummary(losses);
  recordNote(out, {
    trigger: "import",
    summary: `Imported ${parsed.slides.length} slide${parsed.slides.length === 1 ? "" : "s"} from ${sourceText}${summary.length ? `; ${summary.length} kind${summary.length === 1 ? "" : "s"} of content did not carry over (see ${IMPORT_REPORT})` : ""}`,
    details: { import: { source: sourceText, lost: summary } },
    slideCount: parsed.slides.length,
    now: () => at,
  });
  const counts = {};
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return {
    deck: out,
    deck_html: path.join(out, DECK_HTML),
    title: deckTitle,
    slides: parsed.slides.length,
    imported_as: counts,
    ...(pictureCount ? { pictures: pictureCount } : {}),
    ...(hidden.length ? { hidden_slides: hidden } : {}),
    speaker_notes: parsed.slides.filter((slide) => slide.notes.trim()).length,
    lost: summary,
    lost_by_slide: losses.map(({ slide, lost, text }) => ({
      slide,
      lost: lost.join("; "),
      ...(text.length ? { text: text.join(" | ") } : {}),
    })),
    report: path.join(out, IMPORT_REPORT),
    design: { pack: pack.name, theme: themeName || "default" },
    next: [
      ...(summary.length
        ? [`Rebuild or replace what did not carry over (${IMPORT_REPORT}); the first review round is the place`]
        : []),
      `Run \`${DECK_COMMAND} lint ${target}\` to judge density, then \`${DECK_COMMAND} review ${target}\``,
    ],
  };
}

/**
 * `deck import-pptx <file.pptx|Google Slides link> <new-deck> [--design] [--theme] [--title]`.
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, mintToken?: () => Promise<string> }} [options]
 */
export async function runImportPptx(args, { env = process.env, fetchImpl = fetch, mintToken } = {}) {
  const { positional, flags } = parseArgs(args, { values: ["design", "theme", "title"] });
  if (positional.length !== 2)
    throw invalid("import-pptx takes a .pptx (or a Google Slides link) and a new deck folder");
  const [input, target] = positional;
  const { googleSlidesFileId } = await import("./google-slides.js");
  const fileId = googleSlidesFileId(input);
  let buffer;
  let sourceLabel;
  if (fileId) {
    const { exportGoogleSlidesAsPptx, googleCredentials } = await import("./google-slides.js");
    const credentials = await googleCredentials({ env, ...(mintToken ? { mintToken } : {}) });
    buffer = await exportGoogleSlidesAsPptx(fileId, { credentials, fetchImpl });
    sourceLabel = `Google Slides ${fileId}`;
  } else {
    const file = path.resolve(input);
    if (!existsSync(file)) throw new AxiError(`Nothing at ${file}`, "NOT_FOUND", USAGE);
    buffer = readFileSync(file);
    sourceLabel = path.basename(file);
  }
  return importPptx(buffer, target, {
    design: flags.design ?? null,
    theme: flags.theme ?? null,
    title: flags.title ?? "",
    sourceLabel,
  });
}
