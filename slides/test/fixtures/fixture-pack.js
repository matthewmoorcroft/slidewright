// A pack for tests that need what the neutral pack does not carry: webfonts with a licence file, logos, a
// motif and icons, earlier names for its colour styles. Built from a copy of neutral inside a folder
// the test owns, so tests of the pack machinery name no brand.
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { builtInPackDir, resolvePack } from "../../src/design-packs.js";
import { loadPrinciples, PRINCIPLES_FILE, PRINCIPLES_MD, renderPrinciplesMarkdown } from "../../src/principles.js";

const SVG = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`;

/**
 * Copy neutral to `<dir>/brand` and give it a font, logos, a motif and renamed styles.
 * The pack's manifest name is "Fixture", its version "2026.1.1".
 * With `checks`, those lint checks are merged over neutral's in principles.json.
 * @param {string} dir
 * @param {{ checks?: Record<string, unknown> }} [options]
 * @returns {string} the pack folder (`<dir>/brand`; a deck in `dir` names it `./brand`)
 */
export function writeFixturePack(dir, { checks } = {}) {
  const brand = path.join(dir, "brand");
  cpSync(builtInPackDir("neutral"), brand, { recursive: true });
  mkdirSync(path.join(brand, "fonts"), { recursive: true });
  writeFileSync(path.join(brand, "fonts", "fixture-sans-regular.ttf"), "not really a font");
  writeFileSync(path.join(brand, "fonts", "OFL.txt"), "SIL Open Font License, Version 1.1");
  mkdirSync(path.join(brand, "assets", "logos"), { recursive: true });
  mkdirSync(path.join(brand, "assets", "motifs"), { recursive: true });
  for (const name of ["primary-lockup.svg", "primary-lockup-white.svg", "stacked-lockup.svg", "symbol.svg"]) {
    writeFileSync(path.join(brand, "assets", "logos", name), SVG('<path fill="#123456" d="M0 0h32v32z"/>'));
  }
  for (let i = 1; i <= 12; i++) {
    writeFileSync(path.join(brand, "assets", "logos", `extra-lockup-${i}.svg`), SVG('<path d="M0 0h8v8z"/>'));
  }
  writeFileSync(path.join(brand, "assets", "motifs", "nodal.svg"), SVG('<circle cx="16" cy="16" r="8"/>'));
  appendFileSync(
    path.join(brand, "slides.css"),
    '\n@font-face { font-family: "Fixture Sans"; src: url("fonts/fixture-sans-regular.ttf"); }\n' +
      '.slide-cover { background-image: url("assets/motifs/nodal.svg"); }\n',
  );
  for (const file of ["SKILL.md", "README.md"]) {
    const target = path.join(brand, file);
    writeFileSync(
      target,
      readFileSync(target, "utf8")
        .replace("neutral-slides", "fixture-slides")
        .replace(/^# Neutral/m, "# Fixture"),
    );
  }
  const cover = path.join(brand, "templates", "cover", "index.html");
  writeFileSync(
    cover,
    readFileSync(cover, "utf8").replace(
      '<div class="slide slide-cover">',
      '<div class="slide slide-cover">\n      <img class="logo" src="../../assets/logos/primary-lockup.svg" alt="Fixture" />',
    ),
  );
  const manifestFile = path.join(brand, "_ds_manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.name = "Fixture";
  manifest.version = "2026.1.1";
  manifest.fonts = [{ family: "Fixture Sans", files: ["fonts/fixture-sans-regular.ttf"] }];
  manifest.brandFonts = [{ family: "Fixture Sans" }];
  for (const theme of manifest.themes) {
    theme.aliases = theme.name === "dark" ? ["navy"] : ["oat", "mono"];
  }
  writeFileSync(manifestFile, JSON.stringify(manifest));
  if (checks) {
    const file = path.join(brand, PRINCIPLES_FILE);
    const principles = JSON.parse(readFileSync(file, "utf8"));
    principles.checks = { ...principles.checks, ...checks };
    writeFileSync(file, JSON.stringify(principles, null, 2));
    writeFileSync(path.join(brand, PRINCIPLES_MD), renderPrinciplesMarkdown(loadPrinciples(resolvePack(brand))));
  }
  return brand;
}

/** The lint checks of a house style: an em-dash rule, source tags, retired product names, a looser budget. */
export const HOUSE_CHECKS = {
  characters: [{ char: "\u2014", name: "em dash", fix: "use a comma, a colon or a new sentence" }],
  sourceTags: ["Docs:", "(docs)", "(docs side)", "Source:", "Sources:"],
  terms: [
    { avoid: "Old Pipelines", use: "Pipelines" },
    { avoid: "OLDP", use: "Pipelines" },
    { avoid: "Formerly", use: "the current product name alone" },
    { avoid: "Legacy Jobs", use: "Jobs" },
  ],
  density: {
    wordsPerSlide: 150,
    wordsPerBlock: 35,
    bulletsPerList: 6,
    wordsPerBullet: 20,
    wordsPerCell: 20,
    clausesPerBlock: 3,
    stepsPerSlide: 6,
  },
  layout: { minContrast: 4.5, mixedMidTones: true },
};

let house = null;
/** One shared fixture pack with HOUSE_CHECKS, built on first use. */
export function housePack() {
  house ??= writeFixturePack(mkdtempSync(path.join(tmpdir(), "house-pack-")), { checks: HOUSE_CHECKS });
  return house;
}

/**
 * A small, valid-enough TrueType file for the font-embedding code: a table directory with glyf,
 * head, OS/2 (version 0, 78 bytes) and name (Windows English family, style, full name, version).
 * No glyph draws anything; nothing here is a real typeface.
 * @param {{ family?: string, style?: string, weight?: number, italic?: boolean, fsType?: number }} [options]
 * @returns {Buffer}
 */
export function syntheticTtf({
  family = "Fixture Sans",
  style = "Regular",
  weight = 400,
  italic = false,
  fsType = 0,
} = {}) {
  const glyf = Buffer.alloc(16);
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0xb1b0afba, 8); // checkSumAdjustment
  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(weight, 4);
  os2.writeUInt16BE(fsType, 8);
  os2.writeUInt16BE(italic ? 1 : 0, 62);
  /** @type {Array<[number, string]>} */
  const strings = [
    [1, family],
    [2, style],
    [4, `${family} ${style}`],
    [5, "Version 1.000"],
  ];
  const encoded = strings.map(([, text]) => Buffer.from(text, "utf16le").swap16());
  const header = 6 + strings.length * 12;
  const name = Buffer.alloc(header + encoded.reduce((sum, bytes) => sum + bytes.length, 0));
  name.writeUInt16BE(strings.length, 2);
  name.writeUInt16BE(header, 4);
  let offset = 0;
  strings.forEach(([id], i) => {
    const at = 6 + i * 12;
    name.writeUInt16BE(3, at);
    name.writeUInt16BE(1, at + 2);
    name.writeUInt16BE(0x409, at + 4);
    name.writeUInt16BE(id, at + 6);
    name.writeUInt16BE(encoded[i].length, at + 8);
    name.writeUInt16BE(offset, at + 10);
    encoded[i].copy(name, header + offset);
    offset += encoded[i].length;
  });
  /** @type {Array<[string, Buffer]>} */
  const tables = [
    ["OS/2", os2],
    ["glyf", glyf],
    ["head", head],
    ["name", name],
  ];
  const directory = 12 + tables.length * 16;
  const out = Buffer.alloc(directory + tables.reduce((sum, [, bytes]) => sum + bytes.length, 0));
  out.writeUInt32BE(0x00010000, 0);
  out.writeUInt16BE(tables.length, 4);
  let at = directory;
  tables.forEach(([tag, bytes], i) => {
    const entry = 12 + i * 16;
    out.write(tag, entry, "latin1");
    out.writeUInt32BE(at, entry + 8);
    out.writeUInt32BE(bytes.length, entry + 12);
    bytes.copy(out, at);
    at += bytes.length;
  });
  return out;
}
