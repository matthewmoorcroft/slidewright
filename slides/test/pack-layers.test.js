import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  builtInPackDir,
  builtInPackRoots,
  DEFAULT_PACK,
  defaultPackName,
  listPacks,
  packLayers,
  packageRoot,
} from "../src/design-packs.js";

/** A repository root with the neutral pack only, like the core on its own. */
function coreRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), "sw-layers-"));
  writeFileSync(path.join(root, "package.json"), "{}");
  cpSync(path.join(packageRoot(), "designs", "neutral"), path.join(root, "designs", "neutral"), { recursive: true });
  return root;
}

function addPack(dir, name) {
  cpSync(path.join(packageRoot(), "designs", "neutral"), path.join(dir, name), { recursive: true });
}

test("the core on its own offers neutral, which is the default", () => {
  const root = coreRoot();
  try {
    assert.equal(DEFAULT_PACK, "neutral");
    assert.deepEqual(packLayers(root), []);
    assert.equal(defaultPackName(root), "neutral");
    assert.deepEqual(builtInPackRoots(root), [path.join(root, "designs")]);
    assert.equal(builtInPackDir("neutral", root), path.join(root, "designs", "neutral"));
    assert.equal(builtInPackDir("brand", root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a layer folder with a layer.json adds its packs and may choose the default", () => {
  const root = coreRoot();
  try {
    mkdirSync(path.join(root, "acme"));
    writeFileSync(path.join(root, "acme", "layer.json"), JSON.stringify({ defaultPack: "brand" }));
    addPack(path.join(root, "acme", "designs"), "brand");
    const [layer] = packLayers(root);
    assert.equal(layer.name, "acme");
    assert.equal(layer.packsDir, path.join(root, "acme", "designs"));
    assert.equal(builtInPackDir("brand", root), path.join(root, "acme", "designs", "brand"));
    assert.equal(defaultPackName(root), "brand");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a layer whose chosen default is not installed leaves the core default", () => {
  const root = coreRoot();
  try {
    mkdirSync(path.join(root, "acme"));
    writeFileSync(path.join(root, "acme", "layer.json"), JSON.stringify({ defaultPack: "missing" }));
    assert.equal(defaultPackName(root), "neutral");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a folder without a layer.json, and a layer path that leaves its folder, are ignored", () => {
  const root = coreRoot();
  try {
    mkdirSync(path.join(root, "notes"));
    mkdirSync(path.join(root, "evil"));
    writeFileSync(path.join(root, "evil", "layer.json"), JSON.stringify({ packs: "../designs" }));
    assert.deepEqual(packLayers(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("designs-local/ packs load beside the built-ins, and the core wins a name clash", () => {
  const root = coreRoot();
  try {
    addPack(path.join(root, "designs-local"), "client");
    addPack(path.join(root, "designs-local"), "neutral");
    assert.equal(builtInPackDir("client", root), path.join(root, "designs-local", "client"));
    assert.equal(builtInPackDir("neutral", root), path.join(root, "designs", "neutral"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("listPacks lists the installed built-ins once each, whatever layers are present", () => {
  const names = listPacks().map((pack) => pack.name);
  assert.ok(names.includes("neutral"));
  assert.equal(new Set(names).size, names.length);
  assert.ok(listPacks().every((pack) => pack.builtIn));
});
