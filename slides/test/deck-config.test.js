import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildThemeCss,
  DECK_FILE,
  deckDirFor,
  materializeTheme,
  readDeckConfig,
  resolveDeckDesign,
  THEME_DIR,
  themeTopUpFields,
  topUpTheme,
} from "../src/deck-config.js";
import { builtInPacksDir, defaultPackName } from "../src/design-packs.js";
import { writeFixturePack } from "./fixtures/fixture-pack.js";

function deckDir(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "deck-"));
  if (config !== undefined) {
    writeFileSync(path.join(dir, DECK_FILE), typeof config === "string" ? config : JSON.stringify(config));
  }
  return dir;
}

/** @param {() => unknown} fn @param {RegExp} pattern */
function assertValidationError(fn, pattern) {
  assert.throws(fn, (/** @type {any} */ error) => {
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.match(error.message, pattern);
    return true;
  });
}

test("a deck folder with no deck.json uses the default pack in its default colour style", () => {
  const design = resolveDeckDesign(deckDir());
  assert.equal(design.pack.name, defaultPackName());
  assert.equal(design.theme, "light");
  assert.equal(design.themeLabel, "Light");
  assert.deepEqual(design.overrides, []);
  assert.deepEqual(design.materials, []);
});

test("a deck.json that names no design pack uses the default pack", () => {
  assert.equal(resolveDeckDesign(deckDir({ title: "T" })).pack.name, defaultPackName());
  assert.equal(resolveDeckDesign(deckDir({ design: {} })).pack.name, defaultPackName());
  assert.equal(resolveDeckDesign(deckDir({ design: { pack: "neutral" } })).pack.name, "neutral");
});

test("a deck.json can select a built-in pack", () => {
  const design = resolveDeckDesign(deckDir({ design: { pack: "neutral" } }));
  assert.equal(design.pack.name, "neutral");
  assert.equal(design.tokens.get("--blue-500"), "#3b82f6");
});

test("deck token overrides win over the pack and land in the generated theme", () => {
  const design = resolveDeckDesign(deckDir({ design: { pack: "neutral", tokens: { "--accent": "#2272b4" } } }));
  assert.equal(design.tokens.get("--accent"), "#2272b4");
  assert.deepEqual(design.overrides, [["--accent", "#2272b4"]]);
  const css = buildThemeCss(design);
  const overrideBlock = css.slice(css.lastIndexOf(":root"));
  assert.match(overrideBlock, /--accent: #2272b4;/);
  assert.ok(css.indexOf("--blue-500") < css.lastIndexOf("--accent: #2272b4"), "overrides come after the pack");
});

test("a colour style's earlier names still resolve, so a renamed or retired style never breaks a deck", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  writeFixturePack(dir);
  for (const [old, now] of [
    ["navy", "dark"],
    ["oat", "light"],
    ["mono", "light"],
    ["Dark", "dark"],
  ]) {
    writeFileSync(path.join(dir, DECK_FILE), JSON.stringify({ design: { pack: "./brand", theme: old } }));
    assert.equal(resolveDeckDesign(dir).theme, now, old);
  }
  writeFileSync(path.join(dir, DECK_FILE), JSON.stringify({ design: { pack: "./brand", theme: "navy" } }));
  assert.equal(resolveDeckDesign(dir).tokens.get("--slide-bg"), "var(--gray-900)");
});

test("a named pack theme recolours the deck, and deck tokens still win over it", () => {
  const design = resolveDeckDesign(
    deckDir({ design: { pack: "neutral", theme: "dark", tokens: { "--heading": "#ffab00" } } }),
  );
  assert.equal(design.theme, "dark");
  assert.equal(design.themeLabel, "Dark");
  assert.equal(design.tokens.get("--slide-bg"), "var(--gray-900)");
  assert.equal(design.tokens.get("--heading"), "#ffab00");
  const names = design.overrides.map(([name]) => name);
  assert.ok(names.includes("--slide-bg"));
  assert.equal(names.filter((name) => name === "--heading").length, 1);
});

test("an unknown theme is an error that lists the pack's themes", () => {
  assertValidationError(
    () => resolveDeckDesign(deckDir({ design: { pack: "neutral", theme: "pink" } })),
    /Unknown theme "pink" for the neutral pack/,
  );
});

test("a deck can use its own design pack by folder path", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  cpSync(path.join(builtInPacksDir(), "neutral"), path.join(dir, "brand"), { recursive: true });
  const design = resolveDeckDesign(dir);
  assert.equal(design.pack.dir, path.join(dir, "brand"));
  assert.equal(design.pack.builtIn, false);
});

test("invalid deck.json is refused with the field that is wrong", () => {
  assertValidationError(() => readDeckConfig(deckDir("{ nope")), /deck\.json is not valid JSON/);
  assertValidationError(() => readDeckConfig(deckDir({ design: { pack: 3 } })), /design\.pack must be a string/);
  assertValidationError(
    () => readDeckConfig(deckDir({ design: { tokens: { accent: "#fff" } } })),
    /design\.tokens key "accent" must start with --/,
  );
  assertValidationError(
    () => readDeckConfig(deckDir({ design: { tokens: { "--accent": "red; } body { display: none" } } })),
    /design\.tokens\["--accent"\] may not contain/,
  );
  assertValidationError(
    () => readDeckConfig(deckDir({ materials: [{ kind: "doc" }] })),
    /materials\[0\] needs exactly one of path or url/,
  );
  assertValidationError(
    () => readDeckConfig(deckDir({ materials: [{ path: "a.md", kind: "poster" }] })),
    /materials\[0\]\.kind must be one of/,
  );
});

test("linked materials resolve against the deck folder and report whether they exist", () => {
  const dir = deckDir({
    materials: [
      { path: "materials/brief.md", note: "The customer brief" },
      { path: "materials/arch.png" },
      { url: "https://example.com/reference-deck" },
    ],
  });
  mkdirSync(path.join(dir, "materials"));
  writeFileSync(path.join(dir, "materials", "brief.md"), "# Brief");
  const { materials } = resolveDeckDesign(dir);
  assert.deepEqual(
    materials.map(({ kind, location, exists, note }) => ({ kind, location, exists, note })),
    [
      { kind: "doc", location: path.join(dir, "materials", "brief.md"), exists: true, note: "The customer brief" },
      { kind: "image", location: path.join(dir, "materials", "arch.png"), exists: false, note: "" },
      { kind: "link", location: "https://example.com/reference-deck", exists: null, note: "" },
    ],
  );
});

test("an unknown override token is kept but reported, to catch typos", () => {
  const design = resolveDeckDesign(deckDir({ design: { pack: "neutral", tokens: { "--acent": "#000" } } }));
  assert.deepEqual(design.overrides, [["--acent", "#000"]]);
  assert.ok(design.warnings.some((warning) => /--acent is not a token of the neutral pack/.test(warning)));
});

test("materializeTheme writes one stylesheet, the files it and the slides use, and a record of its source", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  writeFixturePack(dir);
  const result = materializeTheme(dir);
  const theme = path.join(dir, THEME_DIR);
  assert.equal(result.pack, "brand");
  const css = readFileSync(path.join(theme, "theme.css"), "utf8");
  assert.match(css, /Generated by \S+ from the Fixture design pack \(brand 2026\.1\.1\)/);
  assert.match(css, /url\("fonts\/fixture-sans-regular\.ttf"\)/);
  assert.ok(existsSync(path.join(theme, "fonts", "fixture-sans-regular.ttf")));
  assert.ok(existsSync(path.join(theme, "fonts", "OFL.txt")), "the fonts' licence travels with them");
  assert.ok(existsSync(path.join(theme, "assets", "motifs", "nodal.svg")), "theme.css draws the motif");
  assert.equal(existsSync(path.join(theme, "assets", "logos")), false, "no slide uses a logo yet");
  assert.equal(existsSync(path.join(theme, "assets", "icons")), false, "icons are inlined, not copied");
  const record = JSON.parse(readFileSync(path.join(theme, "theme.json"), "utf8"));
  assert.equal(record.pack, "brand");
  assert.equal(record.version, "2026.1.1");
});

test("materializeTheme copies only the logos the slides link to, not the pack's whole assets folder", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  const brand = writeFixturePack(dir);
  writeFileSync(
    path.join(dir, "deck.html"),
    '<div class="slide"><img class="deck-logo" src="theme/assets/logos/primary-lockup.svg"></div>',
  );
  materializeTheme(dir);
  const logos = readdirSync(path.join(dir, THEME_DIR, "assets", "logos"));
  assert.deepEqual(logos, ["primary-lockup.svg"]);
  const packLogos = readdirSync(path.join(brand, "assets", "logos"));
  assert.ok(packLogos.length > 10, "the pack has many more logos than the deck uses");
});

test("topUpTheme adds a pack file a slide now links to, and reports one the pack does not have", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  writeFixturePack(dir);
  materializeTheme(dir);
  const logo = "assets/logos/primary-lockup.svg";
  const html = `<div class="slide"><img src="theme/${logo}"><img src="theme/assets/logos/nope.svg">
    <div style="background: url('theme/assets/../../deck.json')"></div></div>`;
  const result = topUpTheme(dir, html);
  assert.deepEqual(result, { added: [logo], missing: ["assets/logos/nope.svg"] });
  assert.ok(existsSync(path.join(dir, THEME_DIR, logo)));
  assert.deepEqual(topUpTheme(dir, html), { added: [], missing: ["assets/logos/nope.svg"] }, "only what is missing");
  assert.deepEqual(themeTopUpFields(result), {
    theme_added: [`theme/${logo}`],
    theme_missing: ["theme/assets/logos/nope.svg"],
  });
});

test("topUpTheme leaves a deck with no generated theme alone, and never follows a symlink out of the pack", () => {
  const plain = deckDir({});
  assert.deepEqual(topUpTheme(plain, '<img src="theme/assets/logos/x.svg">'), { added: [], missing: [] });
  assert.equal(existsSync(path.join(plain, THEME_DIR)), false);

  const dir = deckDir({ design: { pack: "./brand" } });
  const brand = path.join(dir, "brand");
  cpSync(path.join(builtInPacksDir(), "neutral"), brand, { recursive: true });
  mkdirSync(path.join(brand, "assets", "logos"), { recursive: true });
  const secret = path.join(dir, "secret.txt");
  writeFileSync(secret, "not a pack file");
  symlinkSync(secret, path.join(brand, "assets", "logos", "escape.svg"));
  materializeTheme(dir);
  const result = topUpTheme(dir, '<img src="theme/assets/logos/escape.svg">');
  assert.deepEqual(result, { added: [], missing: ["assets/logos/escape.svg"] });
  assert.equal(existsSync(path.join(dir, THEME_DIR, "assets", "logos", "escape.svg")), false);
});

test("switching a deck's pack regenerates its theme folder from scratch", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  writeFixturePack(dir);
  materializeTheme(dir);
  writeFileSync(path.join(dir, DECK_FILE), JSON.stringify({ design: { pack: "neutral" } }));
  materializeTheme(dir);
  const theme = path.join(dir, THEME_DIR);
  assert.equal(existsSync(path.join(theme, "fonts")), false);
  assert.match(readFileSync(path.join(theme, "theme.css"), "utf8"), /the Neutral design pack/);
});

test("materializeTheme refuses to replace a theme folder it did not generate", () => {
  const dir = deckDir({});
  mkdirSync(path.join(dir, THEME_DIR));
  writeFileSync(path.join(dir, THEME_DIR, "mine.css"), "body{}");
  assertValidationError(() => materializeTheme(dir), /was not generated from a design pack/);
  assert.ok(existsSync(path.join(dir, THEME_DIR, "mine.css")));
});

test("pack CSS from a subfolder keeps working once joined into the theme stylesheet", () => {
  const dir = deckDir({ design: { pack: "./brand" } });
  const brand = path.join(dir, "brand");
  cpSync(path.join(builtInPacksDir(), "neutral"), brand, { recursive: true });
  mkdirSync(path.join(brand, "css"));
  writeFileSync(path.join(brand, "css", "extra.css"), '.hero { background: url("../assets/hero.png"); }');
  const manifestFile = path.join(brand, "_ds_manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.globalCssPaths.push("css/extra.css");
  writeFileSync(manifestFile, JSON.stringify(manifest));
  const css = buildThemeCss(resolveDeckDesign(dir));
  assert.match(css, /url\("assets\/hero\.png"\)/);
});

test("a deck path that does not exist is an error, never the parent folder", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "deck-parent-"));
  assert.throws(
    () => deckDirFor(path.join(parent, "typo")),
    (/** @type {any} */ error) => error.code === "NOT_FOUND" && /No deck folder at/.test(error.message),
  );
  assert.equal(existsSync(path.join(parent, THEME_DIR)), false);
  assert.equal(deckDirFor(path.join(parent, "deck.html")), parent, "an HTML path names its folder");
  assert.equal(deckDirFor(parent), parent);
});
