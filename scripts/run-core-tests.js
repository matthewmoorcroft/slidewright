// Runs the test suite on the core alone: a copy of the tracked tree without any layer folder (a
// top-level folder holding a layer.json) and without the local-only designs-local/ and
// examples-local/. It proves the core works and passes its tests when no layer is installed.
//
//   node scripts/run-core-tests.js [node --test arguments]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_ONLY = ["designs-local", "examples-local"];

const layers = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "layer.json")))
  .map((entry) => entry.name);
const skip = new Set([...layers, ...LOCAL_ONLY]);

const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
});
if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);

const copy = mkdtempSync(path.join(os.tmpdir(), "slidewright-core-"));
try {
  for (const file of listed.stdout.split("\0").filter(Boolean)) {
    if (skip.has(file.split("/")[0]) || !existsSync(path.join(root, file))) continue;
    mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    cpSync(path.join(root, file), path.join(copy, file), { recursive: true, verbatimSymlinks: true });
  }
  for (const name of ["node_modules", "dist"]) {
    if (existsSync(path.join(root, name))) symlinkSync(path.join(root, name), path.join(copy, name));
  }
  const state = path.join(copy, ".test-state");
  const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2)], {
    cwd: copy,
    stdio: "inherit",
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: state },
  });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(copy, { recursive: true, force: true });
}
