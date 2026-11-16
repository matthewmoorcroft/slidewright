// Embedding the deck's fonts in a .pptx, so PowerPoint shows the deck's type on a computer that
// does not have it installed. PptxGenJS cannot embed fonts, so this edits the finished package:
// each TrueType file the deck's own @font-face rules load becomes an Embedded OpenType part
// (ppt/fonts/fontN.fntdata), and presentation.xml lists it in <p:embeddedFontLst> in one of the
// four slots PowerPoint has per typeface (regular, bold, italic, bold italic).
//
// Only TrueType outlines (a `glyf` table) are embedded, only fonts whose OS/2 fsType allows
// embedding, and only faces the slides use. Google Slides ignores embedded fonts and uses its own
// Google Fonts, so the Google Slides file carries none.
import { readZip, createZip } from "./zip.js";

/** PowerPoint's four faces per typeface, in the order <p:embeddedFont> lists them. */
export const FONT_SLOTS = Object.freeze(["regular", "bold", "italic", "boldItalic"]);
const MAX_FONT_BYTES = 20 * 1024 * 1024;
const FONT_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/font";

/** The slot a run's weight and style fall in. */
export function fontSlot(bold, italic) {
  return bold ? (italic ? "boldItalic" : "bold") : italic ? "italic" : "regular";
}

/**
 * What an embedded font needs from a TrueType file, or null when it is not one.
 * @param {Buffer} data
 */
export function readFontInfo(data) {
  if (!Buffer.isBuffer(data) || data.length < 12 || data.length > MAX_FONT_BYTES) return null;
  const sfnt = data.readUInt32BE(0);
  if (sfnt !== 0x00010000 && sfnt !== 0x74727565) return null; // TrueType, or Apple's 'true'
  const count = data.readUInt16BE(4);
  /** @type {Record<string, { offset: number, length: number }>} */
  const tables = {};
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    if (at + 16 > data.length) return null;
    const tag = data.toString("latin1", at, at + 4);
    const offset = data.readUInt32BE(at + 8);
    const length = data.readUInt32BE(at + 12);
    if (offset + length > data.length) return null;
    tables[tag] = { offset, length };
  }
  const os2 = tables["OS/2"];
  const head = tables.head;
  const name = tables.name;
  if (!tables.glyf || !os2 || os2.length < 78 || !head || head.length < 12 || !name) return null;
  const o = os2.offset;
  const version = data.readUInt16BE(o);
  const names = readNames(data, name.offset, name.length);
  return {
    family: names[1] ?? "",
    style: names[2] ?? "",
    fullName: names[4] ?? "",
    version: names[5] ?? "",
    weight: data.readUInt16BE(o + 4),
    fsType: data.readUInt16BE(o + 8),
    panose: data.subarray(o + 32, o + 42),
    unicodeRange: [0, 1, 2, 3].map((i) => data.readUInt32BE(o + 42 + i * 4)),
    italic: (data.readUInt16BE(o + 62) & 0x01) === 1,
    codePageRange: version >= 1 && os2.length >= 86 ? [data.readUInt32BE(o + 78), data.readUInt32BE(o + 82)] : [0, 0],
    checkSumAdjustment: data.readUInt32BE(head.offset + 8),
  };
}

// Windows English names (platform 3, encoding 1, language 0x409), else Mac Roman ones.
function readNames(data, offset, length) {
  /** @type {Record<number, string>} */
  const names = {};
  /** @type {Record<number, string>} */
  const mac = {};
  if (length < 6) return names;
  const count = data.readUInt16BE(offset + 2);
  const strings = offset + data.readUInt16BE(offset + 4);
  for (let i = 0; i < count; i++) {
    const at = offset + 6 + i * 12;
    if (at + 12 > offset + length) break;
    const platform = data.readUInt16BE(at);
    const encoding = data.readUInt16BE(at + 2);
    const language = data.readUInt16BE(at + 4);
    const id = data.readUInt16BE(at + 6);
    const size = data.readUInt16BE(at + 8);
    const start = strings + data.readUInt16BE(at + 10);
    if (start + size > data.length) continue;
    const bytes = data.subarray(start, start + size);
    if (platform === 3 && encoding === 1 && language === 0x409)
      names[id] = Buffer.from(bytes).swap16().toString("utf16le");
    else if (platform === 1 && encoding === 0 && language === 0) mac[id] = bytes.toString("latin1");
  }
  return { ...mac, ...names };
}

/**
 * Whether the font's licence bits let a document carry it: fsType 0 is installable, 4 preview and
 * print, 8 editable; 2 forbids embedding and 0x200 allows bitmaps only.
 * @param {number} fsType
 */
export function embeddingAllowed(fsType) {
  if (fsType & 0x0200) return false;
  const usage = fsType & 0x000f;
  return usage !== 0x0002;
}

function utf16(value) {
  return Buffer.from(String(value), "utf16le");
}

/**
 * An uncompressed Embedded OpenType (version 0x00020001) wrapping a TrueType file, the form
 * PowerPoint stores embedded fonts in.
 * @param {Buffer} data
 * @param {NonNullable<ReturnType<typeof readFontInfo>>} info
 */
export function toEot(data, info) {
  const fixed = Buffer.alloc(82);
  fixed.writeUInt32LE(data.length, 4);
  fixed.writeUInt32LE(0x00020001, 8);
  fixed.writeUInt32LE(0, 12); // flags: no subsetting, compression or obfuscation
  info.panose.copy(fixed, 16, 0, 10);
  fixed.writeUInt8(1, 26); // DEFAULT_CHARSET
  fixed.writeUInt8(info.italic ? 1 : 0, 27);
  fixed.writeUInt32LE(info.weight, 28);
  fixed.writeUInt16LE(info.fsType, 32);
  fixed.writeUInt16LE(0x504c, 34);
  info.unicodeRange.forEach((value, i) => fixed.writeUInt32LE(value >>> 0, 36 + i * 4));
  info.codePageRange.forEach((value, i) => fixed.writeUInt32LE(value >>> 0, 52 + i * 4));
  fixed.writeUInt32LE(info.checkSumAdjustment >>> 0, 60);
  // 64-79: four reserved longs; 80: padding before the first name.
  const parts = [fixed];
  [info.family, info.style, info.version, info.fullName].forEach((value, i) => {
    const text = utf16(value);
    const size = Buffer.alloc(2);
    size.writeUInt16LE(text.length);
    if (i > 0) parts.push(Buffer.alloc(2));
    parts.push(size, text);
  });
  parts.push(Buffer.alloc(4)); // padding, then an empty root string
  const header = Buffer.concat(parts);
  const eot = Buffer.concat([header, data]);
  eot.writeUInt32LE(eot.length, 0);
  return eot;
}

/**
 * The faces to embed: for each typeface and slot the slides use, the @font-face whose weight and
 * style fit that slot best. A slot with no face of its own (no bold file, say) is left out, and
 * PowerPoint draws it from the faces it has.
 * @param {Map<string, Set<string>>} used typeface -> slots the slides use
 * @param {Array<{ family: string, weight: number, italic: boolean, url: string }>} faces the page's @font-face rules
 * @returns {Array<{ typeface: string, slot: string, url: string }>}
 */
export function pickFaces(used, faces) {
  const picks = [];
  for (const [typeface, slots] of used) {
    const own = faces.filter((face) => face.family.toLowerCase() === typeface.toLowerCase());
    for (const slot of FONT_SLOTS) {
      if (!slots.has(slot)) continue;
      const bold = slot === "bold" || slot === "boldItalic";
      const italic = slot === "italic" || slot === "boldItalic";
      const fits = own.filter((face) => face.italic === italic && (bold ? face.weight >= 600 : face.weight < 600));
      fits.sort((a, b) => Math.abs(a.weight - (bold ? 700 : 400)) - Math.abs(b.weight - (bold ? 700 : 400)));
      if (fits[0]) picks.push({ typeface, slot, url: fits[0].url });
    }
  }
  return picks;
}

function escapeXml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

/**
 * The .pptx with these fonts embedded. A font that is not TrueType, or does not allow embedding,
 * is skipped and reported.
 * @param {Buffer} pptx
 * @param {Array<{ typeface: string, slot: string, data: Buffer }>} fonts
 * @returns {{ bytes: Buffer, embedded: Array<{ typeface: string, slot: string }>, skipped: Array<{ typeface: string, slot: string, reason: string }> }}
 */
export function embedFonts(pptx, fonts) {
  const embedded = [];
  const skipped = [];
  /** @type {Map<string, Map<string, Buffer>>} */
  const byTypeface = new Map();
  for (const font of fonts) {
    const info = readFontInfo(font.data);
    if (!info) {
      skipped.push({ typeface: font.typeface, slot: font.slot, reason: "not a TrueType font" });
      continue;
    }
    if (!embeddingAllowed(info.fsType)) {
      skipped.push({ typeface: font.typeface, slot: font.slot, reason: "its licence does not allow embedding" });
      continue;
    }
    if (!byTypeface.has(font.typeface)) byTypeface.set(font.typeface, new Map());
    byTypeface.get(font.typeface)?.set(font.slot, toEot(font.data, info));
  }
  if (!byTypeface.size) return { bytes: pptx, embedded, skipped };

  const entries = readZip(pptx);
  const find = (name) => entries.find((entry) => entry.name === name);
  const presentation = find("ppt/presentation.xml");
  const rels = find("ppt/_rels/presentation.xml.rels");
  const types = find("[Content_Types].xml");
  if (!presentation || !rels || !types) return { bytes: pptx, embedded, skipped };
  let presentationXml = presentation.data.toString("utf8");
  let relsXml = rels.data.toString("utf8");
  let typesXml = types.data.toString("utf8");
  if (presentationXml.includes("<p:embeddedFontLst")) return { bytes: pptx, embedded, skipped };

  let n = 0;
  const list = [];
  const added = [];
  for (const [typeface, slots] of byTypeface) {
    const refs = [];
    for (const slot of FONT_SLOTS) {
      const eot = slots.get(slot);
      if (!eot) continue;
      n++;
      const id = `rIdSwFont${n}`;
      added.push({ name: `ppt/fonts/font${n}.fntdata`, data: eot });
      relsXml = relsXml.replace(
        "</Relationships>",
        `<Relationship Id="${id}" Type="${FONT_REL}" Target="fonts/font${n}.fntdata"/></Relationships>`,
      );
      refs.push(`<p:${slot} r:id="${id}"/>`);
      embedded.push({ typeface, slot });
    }
    list.push(`<p:embeddedFont><p:font typeface="${escapeXml(typeface)}"/>${refs.join("")}</p:embeddedFont>`);
  }
  // CT_Presentation puts embeddedFontLst right after notesSz.
  const notesSz = /<p:notesSz\b[^>]*\/>/.exec(presentationXml);
  if (!notesSz) return { bytes: pptx, embedded: [], skipped };
  const at = notesSz.index + notesSz[0].length;
  presentationXml = `${presentationXml.slice(0, at)}<p:embeddedFontLst>${list.join("")}</p:embeddedFontLst>${presentationXml.slice(at)}`;
  presentationXml = presentationXml.replace(/<p:presentation\b([^>]*)>/, (tag, attrs) =>
    attrs.includes("embedTrueTypeFonts") ? tag : `<p:presentation${attrs} embedTrueTypeFonts="1">`,
  );
  if (!/Extension="fntdata"/i.test(typesXml)) {
    typesXml = typesXml.replace(
      /<Types\b[^>]*>/,
      (tag) => `${tag}<Default Extension="fntdata" ContentType="application/x-fontdata"/>`,
    );
  }
  presentation.data = Buffer.from(presentationXml, "utf8");
  rels.data = Buffer.from(relsXml, "utf8");
  types.data = Buffer.from(typesXml, "utf8");
  return { bytes: createZip([...entries, ...added]), embedded, skipped };
}
