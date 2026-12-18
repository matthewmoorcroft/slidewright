// check_deck in an app that is bundled into one server file: the built-in packs are not in the
// bundle, so linting a hosted deck needs them copied beside it (copyPackAssets). The bundle is
// built with esbuild and run in its own process, as the deployed app runs it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import * as esbuild from "esbuild";

import { copyPackAssets } from "../src/design-packs.js";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("check_deck works from a bundled server only once the packs are copied beside it", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hosted-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, "entry.mjs");
  writeFileSync(
    entry,
    `import { readFileSync } from "node:fs";
import { lintHostedDeck } from ${JSON.stringify(path.join(root, "slides/src/hosted/edits.js"))};
const html = readFileSync(process.argv[2], "utf8");
const report = await lintHostedDeck({ html, readFile: async () => null });
console.log(JSON.stringify({ pack: report.pack, checked: report.checked }));
`,
  );
  const out = path.join(dir, "app");
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(out, "server.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    banner: { js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);" },
    logLevel: "silent",
  });
  writeFileSync(path.join(out, "package.json"), '{ "name": "bundled-app", "type": "module" }\n');
  const deck = path.join(root, "examples/cleaner-air/deck.html");
  const env = { ...process.env, SLIDEWRIGHT_STATE_DIR: path.join(dir, "state") };

  await assert.rejects(
    run(process.execPath, [path.join(out, "server.mjs"), deck], { env }),
    /Cannot find the designs\/ folder/,
  );

  copyPackAssets(out);
  const { stdout } = await run(process.execPath, [path.join(out, "server.mjs"), deck], { env });
  assert.deepEqual(JSON.parse(stdout), { pack: "neutral", checked: true });
});

test("copyPackAssets carries each layer's layer.json and packs, and nothing else of the layer", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pack-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const install = path.join(dir, "install");
  mkdirSync(path.join(install, "designs/core-pack"), { recursive: true });
  writeFileSync(path.join(install, "package.json"), "{}");
  writeFileSync(path.join(install, "designs/core-pack/_ds_manifest.json"), "{}");
  mkdirSync(path.join(install, "extras/designs/extra-pack"), { recursive: true });
  writeFileSync(path.join(install, "extras/layer.json"), '{ "name": "extras", "defaultPack": "extra-pack" }');
  writeFileSync(path.join(install, "extras/designs/extra-pack/_ds_manifest.json"), "{}");
  writeFileSync(path.join(install, "extras/notes.txt"), "not part of the app");
  const out = path.join(dir, "out");
  copyPackAssets(out, install);
  assert.ok(existsSync(path.join(out, "designs/core-pack/_ds_manifest.json")));
  assert.equal(readFileSync(path.join(out, "extras/layer.json"), "utf8").includes("extra-pack"), true);
  assert.ok(existsSync(path.join(out, "extras/designs/extra-pack/_ds_manifest.json")));
  assert.equal(existsSync(path.join(out, "extras/notes.txt")), false);
});
