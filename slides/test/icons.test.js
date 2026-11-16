import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolvePack, validatePack } from "../src/design-packs.js";
import { iconSnippet, listIcons, normalizeIconAliases, searchIcons } from "../src/icons.js";

const GLYPH = (body) => `<svg viewBox="0 0 16 16" fill="currentColor"><path d="${body}"/></svg>`;
const COLOUR = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#1a73e8" d="M0 0h32v32z"/></svg>`;

/** A copy of the neutral pack with a small icon library and an alias table of its own. */
function iconPack() {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "icons-")), "pack");
  cpSync(path.join(resolvePack("neutral").dir), dir, { recursive: true });
  mkdirSync(path.join(dir, "assets", "icons", "ui"), { recursive: true });
  mkdirSync(path.join(dir, "assets", "icons", "brand"), { recursive: true });
  for (const name of ["TableStreamIcon", "TableIcon", "StreamIcon", "CatalogCloudIcon"]) {
    writeFileSync(path.join(dir, "assets", "icons", "ui", `${name}.svg`), GLYPH("M0 0h16v16z"));
  }
  writeFileSync(path.join(dir, "assets", "icons", "brand", "catalog-icon-full-color.svg"), COLOUR);
  writeFileSync(path.join(dir, "assets", "icons", "brand", "serving-icon-full-color.svg"), COLOUR);
  writeFileSync(
    path.join(dir, "icon-aliases.json"),
    JSON.stringify({
      version: 1,
      products: [{ product: "Catalog", icon: "catalog-icon-full-color" }],
      aliases: [
        { terms: ["catalog"], icons: ["catalog-icon-full-color"] },
        {
          terms: ["model serving", "serving"],
          icons: ["serving-icon-full-color"],
          note: "Serving has no logo of its own",
        },
      ],
    }),
  );
  return resolvePack(dir);
}

const pack = iconPack();

test("icon search matches every query word, UI glyphs first", () => {
  const results = searchIcons(pack, "table stream");
  assert.ok(results.some((icon) => icon.name === "TableStreamIcon" && icon.set === "ui"));
  assert.ok(results.every((icon) => /table/i.test(icon.name) && /stream/i.test(icon.name)));
});

test("an icon snippet is inline SVG that sizes at 1em and tints with currentColor", () => {
  const svg = iconSnippet(pack, "StreamIcon");
  assert.match(svg, /^<svg class="icon" viewBox="0 0 16 16"/);
  assert.match(svg, /aria-hidden="true">/);
  assert.match(svg, /fill="currentColor"/);
});

test("brand icons are available in full colour", () => {
  const icon = listIcons(pack).find((entry) => entry.name === "catalog-icon-full-color");
  assert.equal(icon?.set, "brand");
  assert.doesNotMatch(iconSnippet(pack, "catalog-icon-full-color"), /currentColor/);
});

test("an unknown icon is a not-found error that points at search", () => {
  assert.throws(() => iconSnippet(pack, "noSuchIcon"), /no icon named noSuchIcon/);
});

test("the neutral pack has no icon library", () => {
  assert.deepEqual(listIcons(resolvePack("neutral")), []);
});

test("words with no icon of their own reach the right icons through the pack's aliases", () => {
  for (const query of ["model serving", "serving", "Model Serving endpoint"]) {
    assert.equal(searchIcons(pack, query)[0]?.name, "serving-icon-full-color", query);
  }
  assert.match(searchIcons(pack, "serving")[0].note ?? "", /no logo of its own/);
});

test("an alias match comes first, then the name matches, each icon once", () => {
  const results = searchIcons(pack, "catalog");
  assert.equal(results[0].name, "catalog-icon-full-color");
  assert.equal(new Set(results.map((icon) => icon.name)).size, results.length);
  assert.ok(
    results.some((icon) => icon.name === "CatalogCloudIcon"),
    "name matches still follow",
  );
});

test("deck icons lists the product icons when nothing matches", async () => {
  const { runIcons } = await import("../src/design-commands.js");
  const miss = runIcons(["zzz-no-such-thing", "--design", pack.dir]);
  assert.equal(miss.matches, 0);
  assert.ok(miss.products.some((entry) => entry.product === "Catalog" && entry.icon === "catalog-icon-full-color"));
  assert.ok(miss.help.some((line) => /No icon matched/.test(line)));
  const hit = runIcons(["model serving", "--design", pack.dir]);
  assert.equal(hit.icons[0].name, "serving-icon-full-color");
  assert.match(hit.notes?.[0] ?? "", /no logo of its own/);
});

test("the pack checks refuse an alias table that names an icon the pack does not have", () => {
  const aliases = { version: 1, products: [], aliases: [{ terms: ["x"], icons: ["noSuchIcon"] }] };
  assert.throws(() => normalizeIconAliases(aliases, listIcons(pack)), /noSuchIcon, which the pack does not have/);
  assert.throws(() => normalizeIconAliases({ version: 1, aliases: [{ terms: [], icons: [] }] }, []), /terms/);
  assert.deepEqual(validatePack(pack.dir).errors, [], "a pack with a valid alias table passes");
});
