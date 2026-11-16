// Put `slidewright` on PATH from this checkout: `pnpm run install-cli` builds dist/ and writes a
// small shell shim into a bin folder on PATH (default ~/.local/bin). The shim runs this checkout's
// dist/cli.mjs, so `git pull && pnpm install && pnpm run build` updates the installed command.
//
//   node scripts/install-cli.js [--bin-dir <dir>] [--uninstall]
//
// It never replaces a `slidewright` it did not write (the shim carries a marker line).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CLI_BIN } from "../slides/src/identity.js";

export const SHIM_MARKER = `# ${CLI_BIN} shim written by scripts/install-cli.js`;

export function shimScript(entry, fallbackNode = process.execPath) {
  const quoted = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh
${SHIM_MARKER}
NODE=$(command -v node 2>/dev/null) || NODE=${quoted(fallbackNode)}
exec "$NODE" ${quoted(entry)} "$@"
`;
}

export function installShim({ binDir, entry, uninstall = false }) {
  const target = path.join(binDir, CLI_BIN);
  const ours = existsSync(target) && readFileSync(target, "utf8").includes(SHIM_MARKER);
  if (existsSync(target) && !ours) {
    throw new Error(`${target} exists and was not written by this script; remove it first or pass --bin-dir`);
  }
  if (uninstall) {
    if (ours) rmSync(target);
    return { removed: ours, target };
  }
  if (!existsSync(entry)) throw new Error(`${entry} is missing; run \`pnpm run build\` first`);
  mkdirSync(binDir, { recursive: true });
  writeFileSync(target, shimScript(entry));
  chmodSync(target, 0o755);
  const onPath = (process.env.PATH || "").split(path.delimiter).some((dir) => path.resolve(dir) === binDir);
  return { installed: target, entry, onPath };
}

function main(argv) {
  const binIndex = argv.indexOf("--bin-dir");
  const binDir = path.resolve(binIndex >= 0 ? argv[binIndex + 1] || "" : path.join(os.homedir(), ".local", "bin"));
  const entry = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
  const result = installShim({ binDir, entry, uninstall: argv.includes("--uninstall") });
  if (result.installed) {
    console.log(`Installed ${result.installed} -> ${result.entry}`);
    if (!result.onPath)
      console.log(`Add ${binDir} to your PATH, for example in ~/.zshrc: export PATH="${binDir}:$PATH"`);
    console.log(`Run \`${CLI_BIN}\` to open the library.`);
  } else {
    console.log(result.removed ? `Removed ${result.target}` : `Nothing to remove at ${result.target}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
