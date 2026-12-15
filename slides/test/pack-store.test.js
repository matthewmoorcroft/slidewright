// Your own design packs: the user packs folder, duplicate and rename (built-ins stay read-only),
// and export and import as one ZIP, including the archive checks an import relies on.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveDeckDesign } from "../src/deck-config.js";
import { builtInPacksDir, listAllPacks, resolvePack, userPacksDir, validatePack } from "../src/design-packs.js";
import {
  duplicatePack,
  exportPack,
  exportPackZip,
  importPack,
  packIdFromTitle,
  renamePack,
} from "../src/pack-store.js";
import { runNew } from "../src/scaffold.js";
import { createZip, crc32, readZip } from "../src/zip.js";

function scratch() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pack-store-")));
  return { dir, env: { SLIDEWRIGHT_DESIGNS_DIR: path.join(dir, "designs") } };
}

test("the user packs folder defaults to _designs in the deck library root, or the configured folder", () => {
  assert.equal(userPacksDir({ SLIDEWRIGHT_DECKS_DIR: "/tmp/decks" }), path.resolve("/tmp/decks", "_designs"));
  assert.equal(
    userPacksDir({ SLIDEWRIGHT_DESIGNS_DIR: "/tmp/packs", SLIDEWRIGHT_DECKS_DIR: "/tmp/decks" }),
    path.resolve("/tmp/packs"),
  );
});

test("pack ids come from names and never take a built-in or existing id", () => {
  const { env } = scratch();
  assert.equal(packIdFromTitle("Acme Brand 2026!"), "acme-brand-2026");
  assert.equal(packIdFromTitle("   "), "pack");
  const first = duplicatePack("neutral", { title: "Neutral", env });
  assert.equal(first.id, "neutral-2", "a built-in id is never reused");
  assert.equal(duplicatePack("neutral", { title: "Neutral", env }).id, "neutral-3");
});

test("a duplicate or import with no name given takes a name no listed pack shows", () => {
  const { env } = scratch();
  assert.equal(duplicatePack("neutral", { env }).name, "Neutral copy");
  assert.equal(duplicatePack("neutral", { env }).name, "Neutral copy 2");
  const zip = exportPackZip("neutral", { env }).zip;
  assert.equal(importPack(zip, { env }).name, "Neutral 2");
  assert.equal(importPack(zip, { env }).name, "Neutral 3");
  // A name you choose is kept as given.
  assert.equal(duplicatePack("neutral", { title: "Neutral", env }).name, "Neutral");
  assert.equal(importPack(zip, { env, title: "Neutral copy" }).name, "Neutral copy");
});

test("renaming a built-in pack duplicates it; renaming your own changes only its display name", (t) => {
  const { dir, env } = scratch();
  // Decks resolve packs through the process environment, like the CLI.
  const saved = process.env.SLIDEWRIGHT_DESIGNS_DIR;
  process.env.SLIDEWRIGHT_DESIGNS_DIR = env.SLIDEWRIGHT_DESIGNS_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.SLIDEWRIGHT_DESIGNS_DIR;
    else process.env.SLIDEWRIGHT_DESIGNS_DIR = saved;
  });
  const before = readFileSync(path.join(builtInPacksDir(), "neutral", "_ds_manifest.json"), "utf8");
  const copy = renamePack("neutral", "House style", { env });
  assert.equal(copy.duplicated, true);
  assert.equal(copy.id, "house-style");
  assert.equal(copy.source, "user");
  assert.equal(readFileSync(path.join(builtInPacksDir(), "neutral", "_ds_manifest.json"), "utf8"), before);
  assert.deepEqual(validatePack(copy.dir).errors, []);

  const deck = path.join(dir, "deck");
  runNew([deck, "--title", "Uses my pack", "--design", "house-style"]);
  const again = renamePack("house-style", "House style 2026", { env });
  assert.equal(again.duplicated, false);
  assert.equal(again.id, "house-style", "the id stays, so decks keep resolving");
  assert.equal(resolvePack("house-style", { env }).title, "House style 2026");
  assert.equal(resolveDeckDesign(deck).pack.name, "house-style");
  assert.ok(listAllPacks(env).some((pack) => pack.name === "house-style" && pack.title === "House style 2026"));
  assert.throws(() => renamePack("house-style", "", { env }), /needs a name/);
  assert.throws(() => renamePack("nope", "x", { env }), /No design pack/);
});

test("export writes the bundle at the ZIP root and import brings it back as a new pack", () => {
  const { dir, env } = scratch();
  const out = path.join(dir, "neutral.zip");
  const exported = exportPack("neutral", { out, env });
  assert.equal(exported.zip, out);
  const names = readZip(readFileSync(out)).map((file) => file.name);
  assert.ok(names.includes("_ds_manifest.json"));
  assert.ok(names.includes("principles.json") && names.includes("principles.md"));
  assert.ok(names.includes("templates/card-grid/index.html"));
  assert.ok(!names.some((name) => name.split("/").some((part) => part.startsWith("."))), "no dotfiles");

  const imported = importPack(out, { env });
  assert.equal(imported.id, "neutral-2");
  assert.equal(imported.name, "Neutral 2", "an import never shows the same name as a pack already listed");
  assert.deepEqual(imported.warnings, []);
  assert.deepEqual(validatePack(imported.dir).errors, []);
  const renamed = importPack(readFileSync(out), { env, title: "Shared brand" });
  assert.equal(renamed.id, "shared-brand");
  assert.equal(resolvePack("shared-brand", { env }).title, "Shared brand");
});

test("import takes a folder or a ZIP with one top folder, and repairs derived files", () => {
  const { dir, env } = scratch();
  const fromFolder = importPack(path.join(builtInPacksDir(), "neutral"), { env });
  assert.equal(fromFolder.id, "neutral-2");

  const { zip } = exportPackZip("neutral", { env });
  const nested = createZip(readZip(zip).map((file) => ({ ...file, name: `neutral-export/${file.name}` })));
  assert.equal(importPack(nested, { env }).id, "neutral-3");

  const files = readZip(zip).map((file) => {
    if (file.name === "_ds_manifest.json") {
      const manifest = JSON.parse(file.data.toString("utf8"));
      manifest.tokens = [];
      return { ...file, data: Buffer.from(JSON.stringify(manifest)) };
    }
    if (file.name === "principles.md") return { ...file, data: Buffer.from("stale") };
    return file;
  });
  const repaired = importPack(createZip([...files, { name: "__MACOSX/._x", data: Buffer.from("junk") }]), { env });
  assert.deepEqual(repaired.warnings, [
    "manifest tokens[] were regenerated from the CSS",
    "principles.md was regenerated from principles.json",
  ]);
  assert.deepEqual(validatePack(repaired.dir), { errors: [], warnings: [] });
  assert.equal(existsSync(path.join(repaired.dir, "__MACOSX")), false);
  assert.ok(dir);
});

test("an import that breaks the pack rules is refused and leaves nothing behind", () => {
  const { dir, env } = scratch();
  const { zip } = exportPackZip("neutral", { env });
  const without = (name) => createZip(readZip(zip).filter((file) => file.name !== name));
  assert.throws(() => importPack(without("colors_and_type.css"), { env }), /does not pass the pack rules/);
  assert.throws(() => importPack(without("_ds_manifest.json"), { env }), /No _ds_manifest\.json/);
  const withBinary = createZip([...readZip(zip), { name: "logo.png", data: Buffer.from([0x89, 0x50]) }]);
  assert.throws(
    () => importPack(withBinary, { env }),
    (/** @type {any} */ error) =>
      /pack rules/.test(error.message) && error.suggestions.some((line) => /outside assets\/ and fonts\//.test(line)),
  );
  const brokenPrinciples = createZip(
    readZip(zip).map((file) => (file.name === "principles.json" ? { ...file, data: Buffer.from("{}") } : file)),
  );
  assert.throws(() => importPack(brokenPrinciples, { env }), /pack rules/);

  const linked = path.join(dir, "linked");
  mkdirSync(linked);
  for (const file of readZip(zip)) {
    mkdirSync(path.dirname(path.join(linked, file.name)), { recursive: true });
    writeFileSync(path.join(linked, file.name), file.data);
  }
  symlinkSync("/etc/hosts", path.join(linked, "assets-link"));
  assert.throws(() => importPack(linked, { env }), /pack rules/);
  assert.deepEqual(
    listAllPacks(env).filter((pack) => pack.source === "user"),
    [],
    "no pack landed",
  );
});

test("the ZIP reader refuses unsafe archives", () => {
  const ok = createZip([{ name: "a/b.txt", data: Buffer.from("hello") }]);
  assert.deepEqual(
    readZip(ok).map((file) => [file.name, file.data.toString()]),
    [["a/b.txt", "hello"]],
  );
  for (const name of ["../escape.txt", "/abs.txt", "a/../../b", "a\\b.txt", "C:/x"]) {
    assert.throws(() => readZip(createZip([{ name, data: Buffer.from("x") }])), /Not a usable ZIP/, name);
  }
  assert.throws(() => readZip(Buffer.from("not a zip at all, just text")), /no end of central directory/);
  const big = createZip([{ name: "big.txt", data: Buffer.alloc(4096, 97) }]);
  assert.throws(() => readZip(big, { maxEntryBytes: 1024 }), /entry limit/);
  assert.throws(() => readZip(big, { maxTotalBytes: 1024 }), /limit once unpacked/);
  const corrupt = Buffer.from(ok);
  corrupt[30 + "a/b.txt".length] ^= 0xff; // flip the first data byte of the stored entry
  assert.throws(() => readZip(corrupt), /corrupt|inflate/);
  const symlink = Buffer.from(ok);
  const central = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  symlink.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  assert.throws(() => readZip(symlink), /symlink/);
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});
