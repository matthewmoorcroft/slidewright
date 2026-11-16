// Regenerates each built-in design pack's `_ds_manifest.json` `tokens[]` from its CSS, so the
// manifest and the stylesheets never disagree (tellr dedups tokens across the two sources by
// name and value), and its `principles.md` from `principles.json`. `--check` reports drift
// without writing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import prettier from "prettier";

import { listPacks, MANIFEST_FILE, manifestTokensFromCss, readPackCss } from "../slides/src/design-packs.js";
import { loadPrinciples, PRINCIPLES_MD, renderPrinciplesMarkdown } from "../slides/src/principles.js";

const check = process.argv.includes("--check");
const stale = [];

async function update(file, next, { format = true } = {}) {
  const current = existsSync(file) ? readFileSync(file, "utf8") : null;
  const options = (await prettier.resolveConfig(file)) || {};
  const formatted = format ? await prettier.format(next, { ...options, filepath: file }) : next;
  if (formatted === current) return;
  if (check) stale.push(path.relative(process.cwd(), file));
  else writeFileSync(file, formatted);
}

for (const pack of listPacks()) {
  const file = path.join(pack.dir, MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.tokens = manifestTokensFromCss(readPackCss(pack));
  await update(file, JSON.stringify(manifest));
  const principles = loadPrinciples(pack);
  // Written verbatim: validatePack compares the file with a fresh render.
  if (principles) {
    await update(path.join(pack.dir, PRINCIPLES_MD), renderPrinciplesMarkdown(principles), { format: false });
  }
}

if (stale.length > 0) {
  process.stderr.write(`Design packs are stale: ${stale.join(", ")}. Run pnpm run build:designs.\n`);
  process.exitCode = 1;
}
