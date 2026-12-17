// Put `slidewright` on PATH from this checkout: `pnpm run install-cli` builds dist/ and writes a
// small shell shim into a bin folder on PATH (default ~/.local/bin). The shim runs this checkout's
// dist/cli.mjs, so `git pull && pnpm install && pnpm run build` updates the installed command.
//
//   node scripts/install-cli.js [--bin-dir <dir>] [--uninstall]
//   node scripts/install-cli.js --ref <branch|tag|pr/N|stable> [--remote <name>]
//
// `--ref` builds that ref in its own git worktree under the state folder (builds/<ref>) and points
// the shim there instead of at this checkout; a plain run points it back. `stable` is the newest
// release tag (vX.Y.Z, never a -rc one).
//
// It never replaces a `slidewright` it did not write (the shim carries a marker line).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stateDir as defaultStateDir } from "../src/paths.js";
import { CLI_BIN } from "../slides/src/identity.js";

// Gitignored folders that stay on this machine; a build worktree is a fresh checkout without them,
// so they are linked from the main checkout and local packs and decks still load.
export const LOCAL_ONLY_FOLDERS = ["designs-local", "examples-local"];
export const BUILD_REF_ENV = "SLIDEWRIGHT_BUILD_REF";
export const BUILD_COMMIT_ENV = "SLIDEWRIGHT_BUILD_COMMIT";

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

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** The folder name for a ref under builds/. "/" becomes "__", so refs that are not "__" free are refused. */
export function buildFolderName(ref) {
  if (!SAFE_REF.test(ref) || ref.includes("..") || ref.includes("__") || ref.includes("//") || /[/.]$/.test(ref)) {
    throw new Error(`"${ref}" is not a ref this script can build (use a branch, tag, pr/N or stable)`);
  }
  return ref.replaceAll("/", "__");
}

function compareParts(a, b) {
  const i = a.findIndex((n, index) => n !== b[index]);
  return i < 0 ? 0 : a[i] - b[i];
}

/** The newest vX.Y.Z tag among `git ls-remote --tags` lines; release candidates never match. */
export function newestReleaseTag(lsRemoteOutput) {
  let best = null;
  for (const line of lsRemoteOutput.split("\n")) {
    const name = line.split("\t")[1]?.replace(/^refs\/tags\//, "");
    const match = name && RELEASE_TAG.exec(name);
    if (!match) continue;
    const parts = match.slice(1).map(Number);
    const newer = !best || compareParts(parts, best.parts) > 0;
    if (newer) best = { name, parts };
  }
  return best?.name ?? null;
}

// Under `pnpm run`, pnpm sets this to false for its child scripts, so a nested `pnpm install`
// would run whichever pnpm is first on PATH instead of switching to the version the ref pins
// (packageManager), and a lockfile from that pinned version can then fail the newer one's checks.
const MANAGE_PM_VERSIONS = /^(npm|pnpm)_config_manage[_-]package[_-]manager[_-]versions$/i;

/** Environment overrides that unset the variables above, whatever their spelling or case. */
export function unsetManagePackageManagerVersions(env = process.env) {
  return Object.fromEntries(
    Object.keys(env)
      .filter((key) => MANAGE_PM_VERSIONS.test(key))
      .map((key) => [key, undefined]),
  );
}

/**
 * Runs a program and returns its trimmed stdout; `capture: false` shows its output instead.
 * @typedef {(command: string, args: string[], options?: { cwd?: string, env?: Record<string, string | undefined>, capture?: boolean }) => string} Runner
 * @type {Runner}
 */
function defaultRun(command, args, { cwd, env, capture = true } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== undefined)),
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw new Error(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = capture ? `: ${(result.stderr || result.stdout || "").trim()}` : "";
    throw new Error(`\`${command} ${args.join(" ")}\` failed${detail}`);
  }
  return capture ? result.stdout.trim() : "";
}

/**
 * Fetch `ref` from `remote` and name the commit it points at. A branch or tag that only exists
 * locally (an unpushed branch) is used when the remote does not have it.
 * @returns {{ label: string, sha: string }} label is what --version shows as the ref.
 */
export function resolveRef({ ref, remote, repoRoot, run = defaultRun }) {
  const git = (...args) => run("git", args, { cwd: repoRoot });
  const fetchCommit = (source) => {
    git("fetch", "--no-tags", remote, source);
    return git("rev-parse", "FETCH_HEAD^{commit}");
  };
  if (ref === "stable") {
    const tag = newestReleaseTag(git("ls-remote", "--tags", remote, "refs/tags/v*"));
    if (!tag) {
      throw new Error(`${remote} has no release tag (vX.Y.Z) yet; run install-cli without --ref to use this checkout`);
    }
    return { label: tag, sha: fetchCommit(`refs/tags/${tag}`) };
  }
  const pr = /^pr\/(\d+)$/.exec(ref);
  if (pr) return { label: ref, sha: fetchCommit(`refs/pull/${pr[1]}/head`) };
  const remoteRefs = git("ls-remote", remote, `refs/heads/${ref}`, `refs/tags/${ref}`)
    .split("\n")
    .map((line) => line.split("\t")[1])
    .filter((name) => name && !name.endsWith("^{}"));
  const tag = remoteRefs.find((name) => name.startsWith("refs/tags/"));
  const branch = remoteRefs.find((name) => name.startsWith("refs/heads/"));
  const found = tag && (!branch || /^v\d/.test(ref)) ? tag : branch;
  if (found) return { label: ref, sha: fetchCommit(found) };
  try {
    return { label: ref, sha: git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`) };
  } catch {
    throw new Error(`${ref} is not a branch or tag on ${remote} or in this checkout`);
  }
}

// `git worktree list` prints long, forward-slash paths while a temp folder can arrive as an 8.3
// short name (C:\Users\RUNNER~1); only the native realpath expands those to one spelling.
function sameFolder(a, b) {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/** Create the worktree for `dir` at `sha`, or move the one already there; it is always detached. */
export function ensureWorktree({ repoRoot, dir, sha, run = defaultRun }) {
  const git = (...args) => run("git", args, { cwd: repoRoot });
  if (existsSync(dir)) {
    const registered = git("worktree", "list", "--porcelain")
      .split("\n")
      .some((line) => line.startsWith("worktree ") && sameFolder(line.slice("worktree ".length), dir));
    if (!registered) throw new Error(`${dir} exists but is not a worktree of this checkout; remove it and retry`);
    run("git", ["checkout", "--detach", sha], { cwd: dir });
    return;
  }
  git("worktree", "prune");
  mkdirSync(path.dirname(dir), { recursive: true });
  git("worktree", "add", "--detach", dir, sha);
}

/** Link the machine-local folders from the main checkout into a build worktree. */
export function linkLocalFolders({ repoRoot, dir }) {
  const linked = [];
  for (const name of LOCAL_ONLY_FOLDERS) {
    const source = path.join(repoRoot, name);
    const link = path.join(dir, name);
    if (!existsSync(source)) continue;
    let existing = null;
    try {
      existing = lstatSync(link);
    } catch {
      // nothing there yet
    }
    if (existing && !existing.isSymbolicLink()) continue;
    if (existing) rmSync(link);
    // A junction needs no privilege on Windows; elsewhere it is an ordinary directory symlink.
    symlinkSync(source, link, "junction");
    linked.push(name);
  }
  return linked;
}

/**
 * Build `ref` in builds/<ref> under the state folder and point the shim at it.
 * @param {{ ref: string, remote?: string, repoRoot?: string, stateDir?: string, binDir: string, run?: Runner, log?: (line: string) => void }} options
 * @returns {{ label: string, sha: string, dir: string, linked: string[], version: string, stamped: boolean, shim: ReturnType<typeof installShim> }}
 */
export function installFromRef({
  ref,
  remote = "origin",
  repoRoot = fileURLToPath(new URL("..", import.meta.url)),
  stateDir = defaultStateDir(),
  binDir,
  run = defaultRun,
  log = () => {},
}) {
  const folder = buildFolderName(ref);
  log(`Fetching ${ref} from ${remote}`);
  const { label, sha } = resolveRef({ ref, remote, repoRoot, run });
  const commit = sha.slice(0, 7);
  const dir = path.join(stateDir, "builds", folder);
  log(`Preparing ${dir} at ${commit}`);
  ensureWorktree({ repoRoot, dir, sha, run });
  const linked = linkLocalFolders({ repoRoot, dir });
  // The stamp makes the built version differ from the same number on main, so a running server of
  // that number is replaced rather than kept (the CLI replaces a server only on a version change).
  const env = { [BUILD_REF_ENV]: label, [BUILD_COMMIT_ENV]: commit, ...unsetManagePackageManagerVersions() };
  log("Installing dependencies and building (this takes a minute)");
  run("pnpm", ["install", "--frozen-lockfile"], { cwd: dir, env, capture: false });
  run("pnpm", ["run", "build"], { cwd: dir, env, capture: false });
  const entry = path.join(dir, "dist", "cli.mjs");
  if (!existsSync(entry)) throw new Error(`${entry} is missing after the build`);
  const version = run(process.execPath, [entry, "--version"], { cwd: dir });
  const shim = installShim({ binDir, entry });
  return { label, sha, dir, linked, version, stamped: version.includes(commit), shim };
}

export function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    return next;
  };
  return {
    binDir: path.resolve(value("--bin-dir") ?? path.join(os.homedir(), ".local", "bin")),
    ref: value("--ref"),
    remote: value("--remote"),
    uninstall: argv.includes("--uninstall"),
  };
}

function reportShim(result, binDir) {
  console.log(`Installed ${result.installed} -> ${result.entry}`);
  if (!result.onPath) console.log(`Add ${binDir} to your PATH, for example in ~/.zshrc: export PATH="${binDir}:$PATH"`);
}

function main(argv) {
  const { binDir, ref, remote, uninstall } = parseArgs(argv);
  if (ref && uninstall) throw new Error("--ref and --uninstall cannot be used together");
  if (ref) {
    const built = installFromRef({ ref, remote, binDir, log: (line) => console.log(line) });
    reportShim(built.shim, binDir);
    console.log(`Built ${built.label} at ${built.sha.slice(0, 7)}: ${CLI_BIN} --version prints ${built.version}`);
    if (built.linked.length) console.log(`Linked ${built.linked.join(" and ")} from this checkout.`);
    if (!built.stamped) {
      console.log(
        `This ref's build did not stamp its commit (it predates that feature), so a ${CLI_BIN} server already running ` +
          `with the same version keeps running. Run \`${CLI_BIN} stop\` to start the new build.`,
      );
    }
    console.log(
      `To go back: \`pnpm run install-cli\` in this checkout, or \`pnpm run install-cli -- --ref stable\` for the newest release.`,
    );
    return;
  }
  if (remote) throw new Error("--remote only applies with --ref");
  const entry = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
  const result = installShim({ binDir, entry, uninstall });
  if (result.installed) {
    reportShim(result, binDir);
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
