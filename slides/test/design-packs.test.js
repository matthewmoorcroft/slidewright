import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as cheerio from "cheerio";

import {
  builtInPacksDir,
  CORE_CLASSES,
  defaultPackName,
  listPacks,
  manifestTokensFromCss,
  packTokens,
  parseRootTokens,
  REQUIRED_TOKENS,
  resolvePack,
  validatePack,
} from "../src/design-packs.js";
import { listTemplates, templateSlideHtml } from "../src/templates.js";

function copyOfNeutral() {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "pack-")), "copy");
  cpSync(path.join(builtInPacksDir(), "neutral"), dir, { recursive: true });
  return dir;
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
}

test("the built-in packs include neutral, sorted, each listed once", () => {
  const names = listPacks().map((pack) => pack.name);
  assert.ok(names.includes("neutral"));
  assert.deepEqual(names, [...new Set(names)].sort());
});

const PACK_NAMES = listPacks().map((pack) => pack.name);

for (const name of PACK_NAMES) {
  test(`${name} pack passes tellr's importer rules and the pack contract`, () => {
    const { errors } = validatePack(resolvePack(name).dir);
    assert.deepEqual(errors, []);
  });

  test(`${name} pack defines every required token and styles every core class`, () => {
    const pack = resolvePack(name);
    const tokens = packTokens(pack);
    for (const token of REQUIRED_TOKENS) assert.ok(tokens.has(token), `${name} is missing ${token}`);
    const css = pack.cssPaths.map((rel) => readFileSync(path.join(pack.dir, rel), "utf8")).join("\n");
    for (const cls of CORE_CLASSES) assert.match(css, new RegExp(`\\.${cls}(?![\\w-])`), `${name} lacks .${cls}`);
  });
}

test("a pack's colour styles must not share a name, and only one is the default", () => {
  const dir = copyOfNeutral();
  const file = path.join(dir, "_ds_manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.themes = [
    { name: "light", default: true, tokens: {} },
    { name: "paper", label: "Light", default: true, tokens: {} },
  ];
  manifest.deck.sampleTemplate = "missing";
  writeFileSync(file, JSON.stringify(manifest));
  const { errors } = validatePack(dir);
  assert.ok(
    errors.some((error) => /both answer to "light"/.test(error)),
    errors.join("; "),
  );
  assert.ok(errors.includes("more than one theme is marked default"));
  assert.ok(errors.some((error) => /sampleTemplate missing/.test(error)));
});

test("no pack commits excluded asset formats", () => {
  for (const pack of listPacks()) {
    const banned = walk(pack.dir).filter((rel) => /\.(eps|zip|ai|ase|ico)$/i.test(rel));
    assert.deepEqual(banned, [], `${pack.name} ships ${banned.join(", ")}`);
  }
});

test("every manifest template entry exists and names a slide layout", () => {
  for (const pack of listPacks()) {
    for (const template of pack.manifest.templates) {
      const html = readFileSync(path.join(pack.dir, template.entryPath), "utf8");
      assert.match(html, /class="slide slide-/, `${pack.name} ${template.entryPath} has no slide`);
    }
  }
});

test("each pack's layout guide names only templates the pack has, and every new layout", () => {
  for (const pack of listPacks()) {
    const principles = JSON.parse(readFileSync(path.join(pack.dir, "principles.json"), "utf8"));
    const guide = principles.sections.find((section) => section.id === "layouts");
    assert.ok(guide, `${pack.name} has no layouts section`);
    const slugs = new Set(pack.manifest.templates.map((template) => template.entryPath.split("/")[1]));
    const named = [...guide.rules.join(" ").matchAll(/`([a-z][a-z-]*)`/g)].map((match) => match[1]);
    for (const slug of named) assert.ok(slugs.has(slug), `${pack.name}'s layout guide names ${slug}`);
    for (const slug of [
      "hero-metric",
      "quote",
      "matrix",
      "timeline",
      "bento",
      "from-to",
      "steps",
      "architecture",
      "data-table",
      "flow-loop",
    ]) {
      assert.ok(slugs.has(slug), `${pack.name} lacks the ${slug} template`);
      assert.ok(named.includes(slug), `${pack.name}'s layout guide never names ${slug}`);
    }
  }
});

test("every arrow in a template says what moves along it, and a comparison row uses no arrow", () => {
  for (const pack of listPacks()) {
    for (const template of pack.manifest.templates) {
      const $ = cheerio.load(readFileSync(path.join(pack.dir, template.entryPath), "utf8"));
      $(".lane-link, .flow-arrow").each((_, element) => {
        const label = $(element).text().trim();
        assert.ok(label, `${pack.name} ${template.entryPath} has an unlabelled ${$(element).attr("class")}`);
      });
      if ($(".from-to").length) {
        assert.equal($(".from-to [class*=arrow]").length, 0, `${pack.name} from-to draws an arrow`);
        assert.equal($(".from-to .from-to-sep").length, $(".from-to > .from").length);
      }
    }
  }
});

test("resolvePack falls back to the default pack when no pack is named", () => {
  assert.equal(resolvePack(undefined).name, defaultPackName());
  assert.equal(resolvePack("").name, defaultPackName());
  assert.equal(resolvePack("  ").name, defaultPackName());
});

test("resolvePack resolves a folder path relative to the deck", () => {
  const dir = copyOfNeutral();
  const pack = resolvePack("./copy", { baseDir: path.dirname(dir) });
  assert.equal(pack.dir, dir);
  assert.equal(pack.builtIn, false);
});

test("resolvePack refuses an unknown pack name instead of falling back", () => {
  assert.throws(
    () => resolvePack("acme"),
    (/** @type {any} */ error) => {
      assert.match(error.message, /Unknown design pack: acme/);
      assert.match(error.suggestions.join(" "), /neutral/);
      return true;
    },
  );
});

test("validatePack reports each tellr importer refusal", () => {
  const dir = copyOfNeutral();
  writeFileSync(path.join(dir, "logo.eps"), "x");
  writeFileSync(path.join(dir, "stray.png"), "x");
  symlinkSync(path.join(dir, "README.md"), path.join(dir, "assets-link.md"));
  rmSync(path.join(dir, "templates", "cover"), { recursive: true });
  const { errors } = validatePack(dir);
  assert.ok(errors.some((error) => /logo\.eps: \.eps files/.test(error)));
  assert.ok(errors.some((error) => /stray\.png is outside assets\/ and fonts\//.test(error)));
  assert.ok(errors.some((error) => /assets-link\.md is a symlink/.test(error)));
  assert.ok(errors.some((error) => /templates\/cover\/index\.html does not exist/.test(error)));
});

test("validatePack reports a missing manifest, a missing required token and stale manifest tokens", () => {
  const noManifest = copyOfNeutral();
  rmSync(path.join(noManifest, "_ds_manifest.json"));
  assert.deepEqual(validatePack(noManifest).errors, ["missing _ds_manifest.json at the pack root"]);

  const dir = copyOfNeutral();
  const cssFile = path.join(dir, "colors_and_type.css");
  writeFileSync(cssFile, readFileSync(cssFile, "utf8").replace(/\s*--accent-contrast:[^;]+;/, ""));
  const { errors } = validatePack(dir);
  assert.ok(errors.some((error) => /required token --accent-contrast is not defined/.test(error)));
  assert.ok(errors.some((error) => /manifest tokens are out of sync/.test(error)));
});

test("manifest tokens mirror the CSS verbatim, with a kind from the resolved value", () => {
  const tokens = manifestTokensFromCss([
    { path: "colors_and_type.css", css: ":root { --red: #f00; --accent: var(--red); --fs-body: 16px; --gap: 8px; }" },
  ]);
  assert.deepEqual(tokens, [
    { name: "--red", value: "#f00", kind: "color", definedIn: "colors_and_type.css" },
    { name: "--accent", value: "var(--red)", kind: "color", definedIn: "colors_and_type.css" },
    { name: "--fs-body", value: "16px", kind: "font", definedIn: "colors_and_type.css" },
    { name: "--gap", value: "8px", kind: "spacing", definedIn: "colors_and_type.css" },
  ]);
});

test("parseRootTokens ignores comments and non-root rules", () => {
  assert.deepEqual(parseRootTokens("/* :root { --x: 1; } */ .a { --y: 2; } :root { --z: 3px; }"), [["--z", "3px"]]);
});

test("the neutral pack needs no fonts or assets to render", () => {
  const pack = resolvePack("neutral");
  assert.equal(existsSync(path.join(pack.dir, "fonts")), false);
  assert.deepEqual(pack.manifest.fonts, []);
});

test("type-scale tokens defined through var() references still count", () => {
  const dir = copyOfNeutral();
  const cssFile = path.join(dir, "colors_and_type.css");
  const css = readFileSync(cssFile, "utf8")
    .replace("--fs-body: 16px;", "--base-size: 16px;\n  --fs-body: var(--base-size);")
    .replace(/--fs-(display|title|heading|subheading|small|label|caption): \d+px;/g, "--fs-$1: var(--base-size);");
  writeFileSync(cssFile, css);
  const { errors } = validatePack(dir);
  assert.ok(!errors.some((error) => /type scale/.test(error)), errors.join("; "));
});

test("every built-in pack ships the return arrow, drawn with borders so PowerPoint keeps its lines", () => {
  for (const name of PACK_NAMES) {
    const pack = resolvePack(name);
    const css = readFileSync(path.join(pack.dir, "slides.css"), "utf8");
    for (const cls of ["flow-loop", "flow-return", "flow-return-head"]) {
      assert.match(css, new RegExp(`\\.${cls} \\{`), `${name} styles .${cls}`);
    }
    assert.doesNotMatch(
      css,
      /\.flow-return[\w-]*::(before|after)/,
      `${name}: no pseudo-element, which would picture the U`,
    );
    assert.ok(
      listTemplates(pack).some((entry) => entry.slug === "flow-loop"),
      `${name} has the flow-loop template`,
    );
  }
});

test("every built-in pack has a plain data table: a label column and right-aligned figures, no status column", () => {
  for (const name of PACK_NAMES) {
    const pack = resolvePack(name);
    const html = templateSlideHtml(pack, "data-table");
    assert.match(html, /<table class="data">/);
    assert.match(html, /<th class="num">/, "figure columns are marked for right alignment");
    assert.doesNotMatch(html, /recommended|status|badge|pill/i, "a plain table, not a decision or status table");
    const css = readFileSync(path.join(pack.dir, "slides.css"), "utf8");
    assert.match(css, /\.slide table\.data \.num \{[^}]*text-align: right;[^}]*tabular-nums/);
  }
});

test("only the default pack describes itself as the fallback for a deck that names none", () => {
  for (const name of PACK_NAMES) {
    if (name === defaultPackName()) continue;
    const dir = resolvePack(name).dir;
    const manifest = JSON.parse(readFileSync(path.join(dir, "_ds_manifest.json"), "utf8"));
    const readme = readFileSync(path.join(dir, "README.md"), "utf8");
    for (const [where, text] of [
      ["_ds_manifest.json description", manifest.description],
      ["README.md", readme],
    ]) {
      assert.doesNotMatch(text, /fallback|names no design pack/i, `${name} ${where} claims to be the default pack`);
    }
  }
});
