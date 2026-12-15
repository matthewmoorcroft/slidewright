#!/usr/bin/env node
// A git pre-push hook that keeps layers and local-only material off every remote not configured as
// private. A checkout can hold a layer (a top-level folder with a layer.json) and the gitignored
// designs-local/ and examples-local/ folders; a public remote must never receive a commit whose
// tree holds any of them, even one a later commit removes again.
//
//   node scripts/layer-push-guard.js --install   install as this repository's pre-push hook
//   git config --add slidewright.privateRemote https://github.com/<org>/
//                                                a remote whose URL starts with this may receive them
//
// git runs the installed hook with <remote name> <remote url> and one line per pushed ref on stdin:
// <local ref> <local sha> <remote ref> <remote sha>. The hook exits 1 to refuse the whole push.
// It uses only node: builtins, so it runs from the hooks folder without the checkout's packages.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOCAL_ONLY = ["designs-local", "examples-local"];
const ZERO_SHA = /^0+$/;
const HOOK_MARKER = "slidewright layer push guard";

/**
 * @param {string[]} args
 * @param {{ cwd?: string, input?: string }} [options]
 */
function git(args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
  }
  return result.stdout;
}

/**
 * A remote URL in one comparable form: https://host/owner/repo, lower case, without .git. An scp-like
 * SSH address (git@host:owner/repo) and ssh:// URLs map to the same form.
 * @param {string} url
 */
export function normalizeRemoteUrl(url) {
  let text = url.trim();
  const scp = text.match(/^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+)$/);
  if (scp && !text.includes("://")) text = `https://${scp[1]}/${scp[2]}`;
  text = text.replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, "https://");
  return text
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/**
 * @param {string} url the remote's URL
 * @param {string[]} privatePrefixes values of slidewright.privateRemote
 */
export function isPrivateRemote(url, privatePrefixes) {
  const target = normalizeRemoteUrl(url);
  return privatePrefixes.some((prefix) => {
    const base = normalizeRemoteUrl(prefix);
    return base !== "" && base !== "https:" && (target === base || target.startsWith(`${base}/`));
  });
}

/**
 * @param {string} cwd
 * @returns {string[]}
 */
function privatePrefixes(cwd) {
  const result = spawnSync("git", ["config", "--get-all", "slidewright.privateRemote"], { cwd, encoding: "utf8" });
  // git config exits 1 when the key is unset, which means no remote is private.
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}

/**
 * The paths in one commit's tree that only a private remote may receive.
 * @param {string} cwd
 * @param {string} commit
 */
function privatePathsIn(cwd, commit) {
  const top = git(["ls-tree", "-z", commit], { cwd }).split("\0").filter(Boolean);
  const found = [];
  const folders = [];
  for (const entry of top) {
    const [meta, name] = entry.split("\t");
    if (!meta.includes(" tree ")) continue;
    if (LOCAL_ONLY.includes(name)) found.push(`${name}/`);
    else folders.push(name);
  }
  if (folders.length > 0) {
    const checks = git(["cat-file", "--batch-check"], {
      cwd,
      input: folders.map((name) => `${commit}:${name}/layer.json\n`).join(""),
    }).split("\n");
    folders.forEach((name, index) => {
      if (checks[index] && !checks[index].endsWith(" missing")) found.push(`${name}/ (a layer)`);
    });
  }
  return found;
}

/**
 * @typedef {{ localRef: string, localSha: string, remoteRef: string, remoteSha: string }} PushedRef
 * @typedef {{ ref: string, commit: string, paths: string[] }} Refusal
 */

/**
 * @param {string} stdin the lines git gives a pre-push hook
 * @returns {PushedRef[]}
 */
export function parsePushedRefs(stdin) {
  return stdin
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [localRef, localSha, remoteRef, remoteSha] = line.split(/\s+/);
      return { localRef, localSha, remoteRef, remoteSha };
    });
}

/**
 * What a push would send that the remote may not receive. Every commit the remote does not already
 * have is read, not only each ref's tip, because the remote keeps the whole history it receives.
 * @param {{ cwd: string, remoteName: string, remoteUrl: string, refs: PushedRef[], privateRemotes?: string[] }} push
 * @returns {Refusal[]}
 */
export function findRefusals({ cwd, remoteName, remoteUrl, refs, privateRemotes = privatePrefixes(cwd) }) {
  if (isPrivateRemote(remoteUrl, privateRemotes)) return [];
  /** @type {Refusal[]} */
  const refusals = [];
  for (const ref of refs) {
    if (ZERO_SHA.test(ref.localSha)) continue;
    const exclude = [];
    // A push to a bare URL has no tracking refs, so the whole history is read.
    if (remoteName && remoteName !== remoteUrl) exclude.push(`--remotes=${remoteName}/*`);
    if (!ZERO_SHA.test(ref.remoteSha) && spawnSync("git", ["cat-file", "-e", ref.remoteSha], { cwd }).status === 0) {
      exclude.push(ref.remoteSha);
    }
    const args = ["rev-list", ref.localSha];
    if (exclude.length > 0) args.push("--not", ...exclude);
    const commits = git(args, { cwd }).split("\n").filter(Boolean);
    for (const commit of commits) {
      const paths = privatePathsIn(cwd, commit);
      if (paths.length > 0) {
        refusals.push({ ref: ref.localRef, commit, paths });
        break;
      }
    }
  }
  return refusals;
}

/** @param {Refusal[]} refusals @param {string} remoteUrl */
export function formatRefusals(refusals, remoteUrl) {
  const lines = refusals.map(
    (refusal) => `  ${refusal.ref}: commit ${refusal.commit.slice(0, 12)} holds ${refusal.paths.join(", ")}`,
  );
  return [
    `Push to ${remoteUrl} refused: it would publish a layer or local-only material.`,
    ...lines,
    "Push it to a private remote instead, one listed in git config slidewright.privateRemote.",
    "",
  ].join("\n");
}

/**
 * Installs the guard as the repository's pre-push hook, in the common git folder so every worktree
 * of the checkout runs it. A pre-push hook that is not this guard is left alone.
 * @param {string} cwd
 * @returns {string} the hook's path
 */
export function installHook(cwd) {
  const commonDir = path.resolve(cwd, git(["rev-parse", "--git-common-dir"], { cwd }).trim());
  const hooks = path.join(commonDir, "hooks");
  mkdirSync(hooks, { recursive: true });
  const hook = path.join(hooks, "pre-push");
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(HOOK_MARKER)) {
    throw new Error(`${hook} already exists and is not the ${HOOK_MARKER}; add the guard to it by hand.`);
  }
  const script = path.join(hooks, "slidewright-layer-push-guard.mjs");
  copyFileSync(fileURLToPath(import.meta.url), script);
  // The copy is .mjs so node reads it as a module whatever package.json sits above the hooks folder.
  writeFileSync(
    hook,
    `#!/bin/sh\n# ${HOOK_MARKER}\nexec node "$(dirname "$0")/slidewright-layer-push-guard.mjs" "$@"\n`,
  );
  chmodSync(hook, 0o755);
  return hook;
}

function main() {
  const [first, second] = process.argv.slice(2);
  if (first === "--install") {
    process.stdout.write(`Installed ${installHook(process.cwd())}\n`);
    return;
  }
  const remoteName = first ?? "";
  const remoteUrl = second ?? first ?? "";
  try {
    const refs = parsePushedRefs(readFileSync(0, "utf8"));
    const refusals = findRefusals({ cwd: process.cwd(), remoteName, remoteUrl, refs });
    if (refusals.length > 0) {
      process.stderr.write(formatRefusals(refusals, remoteUrl));
      process.exitCode = 1;
    }
  } catch (error) {
    // A guard that cannot read the push refuses it rather than let it through unread.
    process.stderr.write(`Push refused: the layer push guard could not read the push (${error.message}).\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
