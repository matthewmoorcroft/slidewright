#!/usr/bin/env node
// Release tooling. Versions are cut by pull request and published by a tag:
//
//   pnpm run release <patch|minor|major|X.Y.Z>   branch release/vX.Y.Z with the version bumped and
//                                                the Unreleased notes renamed; pushes nothing
//   pnpm run release:tag                         on an up-to-date main, tag vX.Y.Z and push the tag
//   pnpm run release:rc                          tag vX.Y.Z-rc.N on the current branch's pushed commit
//
// The release workflow (.github/workflows/release.yml) calls `verify` and `notes` below, so the
// local commands and CI agree on what a valid release is. Every option takes `--remote <name>`
// (default origin). It uses only node: builtins apart from the plugin manifest generator, which
// is imported only when a version is bumped, so the workflow's publish job needs no install.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOTES_FILE = "RELEASE_NOTES.md";
const UNRELEASED = "Unreleased";
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const TAG_PATTERN = /^v(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/;

export class ReleaseError extends Error {}

/** @param {string} text @returns {[number, number, number] | null} */
export function parseVersion(text) {
  const match = VERSION_PATTERN.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** @returns {number} negative when a < b */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new ReleaseError(`cannot compare ${a} and ${b}`);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** @param {string} current @param {string} spec patch, minor, major or an exact X.Y.Z @returns {string} */
export function nextVersion(current, spec) {
  const parts = parseVersion(current);
  if (!parts) throw new ReleaseError(`package.json version ${current} is not X.Y.Z`);
  const [major, minor, patch] = parts;
  const next =
    spec === "patch"
      ? `${major}.${minor}.${patch + 1}`
      : spec === "minor"
        ? `${major}.${minor + 1}.0`
        : spec === "major"
          ? `${major + 1}.0.0`
          : spec;
  if (!parseVersion(next)) throw new ReleaseError(`${spec} is not patch, minor, major or a version like 1.2.3`);
  if (compareVersions(next, current) <= 0) {
    throw new ReleaseError(`${next} is not above the current version ${current}`);
  }
  return next;
}

/** @param {string} tag @returns {{ version: string, rc: number | null } | null} */
export function parseTag(tag) {
  const match = TAG_PATTERN.exec(tag);
  return match ? { version: match[1], rc: match[2] === undefined ? null : Number(match[2]) } : null;
}

/**
 * The notes file is a list of `## <name>` sections; a version section's name starts with the
 * version, so `## 0.2.0 - 2026-12-17` is found by `0.2.0`.
 *
 * @param {string} markdown
 * @param {string} name `Unreleased` or a version
 * @returns {{ start: number, end: number, body: string } | null} line range and trimmed body
 */
export function findSection(markdown, name) {
  const lines = markdown.split(/\r?\n/);
  const headingName = (line) => (line.startsWith("## ") ? line.slice(3).trim() : null);
  const start = lines.findIndex((line) => {
    const heading = headingName(line);
    return heading !== null && (heading === name || heading.startsWith(`${name} `));
  });
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && headingName(line) !== null);
  if (end < 0) end = lines.length;
  return {
    start,
    end,
    body: lines
      .slice(start + 1, end)
      .join("\n")
      .trim(),
  };
}

/**
 * Moves the Unreleased entries under a dated version heading and leaves a fresh empty Unreleased.
 *
 * @param {string} markdown
 * @param {string} version
 * @param {string} date YYYY-MM-DD
 */
export function renameUnreleased(markdown, version, date) {
  const section = findSection(markdown, UNRELEASED);
  if (!section) throw new ReleaseError(`${NOTES_FILE} has no "## ${UNRELEASED}" section`);
  if (!section.body) {
    throw new ReleaseError(`${NOTES_FILE} has nothing under "## ${UNRELEASED}"; add the release's notes first`);
  }
  if (findSection(markdown, version)) throw new ReleaseError(`${NOTES_FILE} already has a ${version} section`);
  const lines = markdown.split(/\r?\n/);
  const before = lines.slice(0, section.start).join("\n");
  const after = lines.slice(section.end).join("\n");
  const rest = after.trim() ? `\n\n${after.trim()}` : "";
  return `${before}\n## ${UNRELEASED}\n\n## ${version} - ${date}\n\n${section.body}${rest}\n`;
}

/**
 * The text a release publishes. A full release needs its own version section. A release
 * candidate uses that section when the release branch has already renamed Unreleased, and
 * Unreleased otherwise.
 *
 * @param {string} markdown
 * @param {string} tag
 */
export function notesForTag(markdown, tag) {
  const parsed = parseTag(tag);
  if (!parsed) throw new ReleaseError(`${tag} is not vX.Y.Z or vX.Y.Z-rc.N`);
  const versioned = findSection(markdown, parsed.version);
  const section = versioned ?? (parsed.rc === null ? null : findSection(markdown, UNRELEASED));
  if (!section) throw new ReleaseError(`${NOTES_FILE} has no "## ${parsed.version}" section for ${tag}`);
  if (!section.body) throw new ReleaseError(`${NOTES_FILE} has an empty section for ${tag}`);
  return `${section.body}\n`;
}

/** @param {string} root @returns {{ pkg: string, plugin: string }} */
export function readVersions(root) {
  const read = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8")).version;
  return { pkg: read("package.json"), plugin: read("plugin.json") };
}

/** @returns {string} the version package.json and plugin.json agree on */
function agreedVersion(root) {
  const { pkg, plugin } = readVersions(root);
  if (pkg !== plugin) throw new ReleaseError(`package.json is ${pkg} but plugin.json is ${plugin}`);
  if (!parseVersion(pkg)) throw new ReleaseError(`version ${pkg} is not X.Y.Z`);
  return pkg;
}

/**
 * @param {string} root
 * @param {string[]} args
 * @param {{ allowFailure?: boolean }} [options]
 */
function git(root, args, options = {}) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0 && !options.allowFailure) {
    throw new ReleaseError(`git ${args.join(" ")} failed: ${(result.stderr || "").trim() || `exit ${result.status}`}`);
  }
  return { ok: result.status === 0, out: (result.stdout || "").trim() };
}

function currentBranch(root) {
  const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
  return branch.ok ? branch.out : null;
}

function requireClean(root) {
  if (git(root, ["status", "--porcelain"]).out) {
    throw new ReleaseError("the working tree has uncommitted changes; commit or stash them first");
  }
}

function tagExists(root, remote, tag) {
  if (git(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { allowFailure: true }).ok) return true;
  return git(root, ["ls-remote", "--tags", remote, `refs/tags/${tag}`]).out !== "";
}

/** Requires local main to be exactly the remote's main, so a tag or release branch is never cut from stale code. */
function requireUpToDateMain(root, remote) {
  if (currentBranch(root) !== "main") throw new ReleaseError("run this on main");
  requireClean(root);
  const remoteHead = git(root, ["ls-remote", remote, "refs/heads/main"]).out.split(/\s+/)[0];
  const head = git(root, ["rev-parse", "HEAD"]).out;
  if (remoteHead !== head) {
    throw new ReleaseError(
      `main is not at ${remote}/main (${remoteHead.slice(0, 7) || "missing"}); pull or push first`,
    );
  }
}

/**
 * @param {string} root
 * @param {{ spec: string, remote?: string, date?: string }} options
 * @returns {Promise<{ branch: string, version: string }>}
 */
export async function cutRelease(root, { spec, remote = "origin", date = new Date().toISOString().slice(0, 10) }) {
  const current = agreedVersion(root);
  const version = nextVersion(current, spec);
  requireUpToDateMain(root, remote);
  const branch = `release/v${version}`;
  if (git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true }).ok) {
    throw new ReleaseError(`branch ${branch} already exists`);
  }
  if (tagExists(root, remote, `v${version}`)) throw new ReleaseError(`tag v${version} already exists`);

  const notesPath = path.join(root, NOTES_FILE);
  const notes = renameUnreleased(readFileSync(notesPath, "utf8"), version, date);

  const packagePath = path.join(root, "package.json");
  const packageText = readFileSync(packagePath, "utf8");
  const updatedPackage = packageText.replace(/^(\s*"version":\s*")[^"]*(")/m, `$1${version}$2`);
  if (updatedPackage === packageText) throw new ReleaseError("could not find the version line in package.json");

  git(root, ["checkout", "-b", branch]);
  writeFileSync(packagePath, updatedPackage);
  // plugin.json is generated from package.json; writing it the same way keeps `build-plugin --check` green.
  const { createPluginManifestJson } = await import("../src/plugin.js");
  writeFileSync(path.join(root, "plugin.json"), createPluginManifestJson(JSON.parse(updatedPackage)));
  writeFileSync(notesPath, notes);
  git(root, ["add", "package.json", "plugin.json", NOTES_FILE]);
  git(root, ["commit", "-m", `chore(release): v${version}`]);
  return { branch, version };
}

/** @returns {{ tag: string }} */
export function tagRelease(root, { remote = "origin", dryRun = false } = {}) {
  requireUpToDateMain(root, remote);
  const version = agreedVersion(root);
  const tag = `v${version}`;
  notesForTag(readFileSync(path.join(root, NOTES_FILE), "utf8"), tag);
  if (tagExists(root, remote, tag)) throw new ReleaseError(`tag ${tag} already exists`);
  if (dryRun) return { tag };
  git(root, ["tag", "-a", tag, "-m", `slidewright ${version}`]);
  const pushed = git(root, ["push", remote, `refs/tags/${tag}`], { allowFailure: true });
  if (!pushed.ok) {
    git(root, ["tag", "-d", tag]);
    throw new ReleaseError(`could not push ${tag} to ${remote}; the local tag was removed`);
  }
  return { tag };
}

/** @returns {{ tag: string }} */
export function tagCandidate(root, { remote = "origin", dryRun = false } = {}) {
  const branch = currentBranch(root);
  if (!branch) throw new ReleaseError("HEAD is detached; check out the branch to tag");
  requireClean(root);
  const head = git(root, ["rev-parse", "HEAD"]).out;
  const remoteHead = git(root, ["ls-remote", remote, `refs/heads/${branch}`]).out.split(/\s+/)[0];
  if (remoteHead !== head) {
    throw new ReleaseError(`${branch} is not pushed to ${remote} at this commit; push it first`);
  }
  const version = agreedVersion(root);
  if (tagExists(root, remote, `v${version}`)) {
    throw new ReleaseError(
      `v${version} is already released; a candidate needs the next version, so run pnpm run release first and tag its branch`,
    );
  }
  notesForTag(readFileSync(path.join(root, NOTES_FILE), "utf8"), `v${version}-rc.1`);

  const prefix = `refs/tags/v${version}-rc.`;
  const existing = git(root, ["ls-remote", "--tags", remote, `${prefix}*`])
    .out.split("\n")
    .filter(Boolean);
  const local = git(root, ["tag", "--list", `v${version}-rc.*`])
    .out.split("\n")
    .filter(Boolean);
  const numbers = [...existing.map((line) => line.split(/\s+/)[1]), ...local.map((name) => `refs/tags/${name}`)]
    .map((ref) => Number(ref.slice(prefix.length)))
    .filter(Number.isInteger);
  const tag = `v${version}-rc.${Math.max(0, ...numbers) + 1}`;
  if (dryRun) return { tag };
  git(root, ["tag", "-a", tag, "-m", `slidewright ${tag}`]);
  const pushed = git(root, ["push", remote, `refs/tags/${tag}`], { allowFailure: true });
  if (!pushed.ok) {
    git(root, ["tag", "-d", tag]);
    throw new ReleaseError(`could not push ${tag} to ${remote}; the local tag was removed`);
  }
  return { tag };
}

/**
 * What the workflow checks. With a tag: it is well formed, names the version in package.json and
 * plugin.json, has notes, and (full releases only) sits on main. Without one (a pull request):
 * the versions agree, the notes file has an Unreleased section, and a release/vX.Y.Z branch
 * really carries X.Y.Z with its notes section.
 *
 * @param {string} root
 * @param {{ tag?: string, headRef?: string, mainRef?: string }} options
 * @returns {string[]} problems; empty when the release is valid
 */
export function verifyRelease(root, { tag, headRef, mainRef = "origin/main" } = {}) {
  const problems = [];
  let version = null;
  try {
    version = agreedVersion(root);
  } catch (error) {
    problems.push(error.message);
  }
  const notesPath = path.join(root, NOTES_FILE);
  if (!existsSync(notesPath)) return [...problems, `${NOTES_FILE} is missing`];
  const notes = readFileSync(notesPath, "utf8");

  if (tag) {
    const parsed = parseTag(tag);
    if (!parsed) return [...problems, `${tag} is not vX.Y.Z or vX.Y.Z-rc.N`];
    if (version && parsed.version !== version) {
      problems.push(`${tag} does not match version ${version} in package.json and plugin.json`);
    }
    try {
      notesForTag(notes, tag);
    } catch (error) {
      problems.push(error.message);
    }
    if (parsed.rc === null) {
      const onMain = git(root, ["merge-base", "--is-ancestor", "HEAD", mainRef], { allowFailure: true });
      if (!onMain.ok) problems.push(`${tag} is not on main; a full release is tagged on main only`);
    }
    return problems;
  }

  if (!findSection(notes, UNRELEASED)) problems.push(`${NOTES_FILE} has no "## ${UNRELEASED}" section`);
  const branch = headRef ? /^release\/v(\d+\.\d+\.\d+)$/.exec(headRef) : null;
  if (branch) {
    if (version && branch[1] !== version) problems.push(`${headRef} does not match version ${version}`);
    const section = findSection(notes, branch[1]);
    if (!section || !section.body) problems.push(`${NOTES_FILE} has no notes under "## ${branch[1]}"`);
    if (git(root, ["tag", "--list", `v${branch[1]}`]).out) problems.push(`tag v${branch[1]} already exists`);
  }
  return problems;
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function run(argv, root = path.resolve(fileURLToPath(new URL("..", import.meta.url)))) {
  const [command, ...args] = argv;
  const remote = optionValue(args, "--remote") ?? "origin";
  const dryRun = args.includes("--dry-run");
  if (command === "release") {
    const spec = args.find((arg) => !arg.startsWith("--") && arg !== remote);
    if (!spec) throw new ReleaseError("usage: pnpm run release <patch|minor|major|X.Y.Z>");
    const { branch, version } = await cutRelease(root, { spec, remote });
    console.log(`Created ${branch} with ${version} committed. Nothing is pushed.`);
    console.log(
      `Next: git push -u ${remote} ${branch}, open a pull request, merge it, then pnpm run release:tag on main.`,
    );
  } else if (command === "tag") {
    const { tag } = tagRelease(root, { remote, dryRun });
    console.log(
      dryRun
        ? `Would tag ${tag} and push it to ${remote}.`
        : `Pushed ${tag} to ${remote}; the release workflow publishes it.`,
    );
  } else if (command === "rc") {
    const { tag } = tagCandidate(root, { remote, dryRun });
    console.log(
      dryRun
        ? `Would tag ${tag} and push it to ${remote}.`
        : `Pushed ${tag} to ${remote}; the release workflow publishes a prerelease.`,
    );
  } else if (command === "verify") {
    const problems = verifyRelease(root, {
      tag: optionValue(args, "--tag"),
      headRef: optionValue(args, "--head-ref"),
      mainRef: optionValue(args, "--main-ref"),
    });
    if (problems.length) throw new ReleaseError(problems.join("\n"));
    console.log("Release metadata is valid.");
  } else if (command === "notes") {
    const tag = optionValue(args, "--tag");
    if (!tag) throw new ReleaseError("usage: release.js notes --tag <vX.Y.Z[-rc.N]>");
    process.stdout.write(notesForTag(readFileSync(path.join(root, NOTES_FILE), "utf8"), tag));
  } else {
    throw new ReleaseError("usage: release.js <release|tag|rc|verify|notes> [options]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof ReleaseError ? `release: ${error.message}` : error);
    process.exit(1);
  });
}
