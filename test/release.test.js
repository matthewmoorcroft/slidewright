// Intent: releases are cut by pull request and published by a tag, and the local commands and the
// release workflow share one definition of a valid release (the task's spec: release, release:tag,
// release:rc, and a workflow that verifies the version, the notes and main ancestry).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ReleaseError,
  cutRelease,
  findSection,
  nextVersion,
  notesForTag,
  parseTag,
  renameUnreleased,
  tagCandidate,
  tagRelease,
  verifyRelease,
} from "../scripts/release.js";

// The release code runs real git; keep it off this machine's global git settings and hooks.
process.env.GIT_CONFIG_GLOBAL = path.join(tmpdir(), "release-test-no-global-config");
process.env.GIT_CONFIG_NOSYSTEM = "1";
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

const FIXTURE_VERSION = "0.1.79";
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A checkout holding the repository's version files (at the fixture version) and one release note, with a bare origin. */
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remote.git");
  const work = path.join(dir, "work");
  git(dir, "init", "--bare", "-b", "main", remote);
  git(dir, "init", "-b", "main", work);
  for (const file of ["package.json", "plugin.json"]) {
    // The live version moves with every release, so the fixture pins its own.
    const text = readFileSync(path.join(REPO_ROOT, file), "utf8");
    writeFileSync(path.join(work, file), text.replace(/^(\s*"version":\s*")[^"]*(")/m, `$1${FIXTURE_VERSION}$2`));
  }
  writeFileSync(
    path.join(work, "RELEASE_NOTES.md"),
    "# Release notes\n\nIntro.\n\n## Unreleased\n\n- Added a thing.\n\n## 0.1.0 - 2026-01-01\n\n- First.\n",
  );
  git(work, "add", ".");
  git(work, "commit", "-m", "chore: seed");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "origin", "main");
  return { work, remote };
}

function remoteTags(work) {
  return git(work, "ls-remote", "--tags", "origin")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t")[1]);
}

test("nextVersion bumps by name or exact version and never goes backwards", () => {
  assert.equal(nextVersion("0.1.79", "minor"), "0.2.0");
  assert.equal(nextVersion("0.1.79", "patch"), "0.1.80");
  assert.equal(nextVersion("0.1.79", "major"), "1.0.0");
  assert.equal(nextVersion("0.1.79", "0.3.1"), "0.3.1");
  for (const bad of ["0.1.79", "0.1.2", "banana", "1.2", "v0.2.0"]) {
    assert.throws(() => nextVersion("0.1.79", bad), ReleaseError, bad);
  }
});

test("parseTag reads full and rc tags and rejects everything else", () => {
  assert.deepEqual(parseTag("v0.2.0"), { version: "0.2.0", rc: null });
  assert.deepEqual(parseTag("v0.2.0-rc.3"), { version: "0.2.0", rc: 3 });
  for (const bad of ["0.2.0", "v0.2", "v0.2.0-beta.1", "v0.2.0-rc", "vfoo"]) assert.equal(parseTag(bad), null, bad);
});

test("renameUnreleased moves the entries under a dated version and leaves an empty Unreleased", () => {
  const before = "# Notes\n\nRule.\n\n## Unreleased\n\n- One.\n- Two.\n\n## 0.1.0 - 2026-01-01\n\n- Old.\n";
  assert.equal(
    renameUnreleased(before, "0.2.0", "2026-12-17"),
    "# Notes\n\nRule.\n\n## Unreleased\n\n## 0.2.0 - 2026-12-17\n\n- One.\n- Two.\n\n## 0.1.0 - 2026-01-01\n\n- Old.\n",
  );
  assert.throws(
    () => renameUnreleased("# Notes\n\n## Unreleased\n\n## 0.1.0\n\n- Old.\n", "0.2.0", "d"),
    /nothing under/,
  );
  assert.throws(() => renameUnreleased(before, "0.1.0", "d"), /already has a 0.1.0 section/);
});

test("notesForTag needs a version section for a release and falls back to Unreleased for an rc", () => {
  const notes = "## Unreleased\n\n- Next.\n\n## 0.2.0 - 2026-12-17\n\n- Shipped.\n";
  assert.equal(notesForTag(notes, "v0.2.0"), "- Shipped.\n");
  assert.equal(notesForTag(notes, "v0.2.0-rc.1"), "- Shipped.\n");
  assert.equal(notesForTag(notes, "v0.3.0-rc.1"), "- Next.\n");
  assert.throws(() => notesForTag(notes, "v0.3.0"), /no "## 0.3.0" section/);
  assert.equal(findSection("## Unreleased\n\n## 0.2.0\n\n- x\n", "Unreleased")?.body, "");
});

test("release cuts release/vX.Y.Z with versions and notes updated and pushes nothing", async (t) => {
  const { work } = setup(t);
  const pluginBefore = readFileSync(path.join(work, "plugin.json"), "utf8");
  const result = await cutRelease(work, { spec: "minor", date: "2026-12-17" });

  assert.deepEqual(result, { branch: "release/v0.2.0", version: "0.2.0" });
  assert.equal(git(work, "branch", "--show-current"), "release/v0.2.0");
  assert.equal(git(work, "log", "-1", "--format=%s"), "chore(release): v0.2.0");
  assert.equal(JSON.parse(readFileSync(path.join(work, "package.json"), "utf8")).version, "0.2.0");
  assert.equal(readFileSync(path.join(work, "plugin.json"), "utf8"), pluginBefore.replace('"0.1.79"', '"0.2.0"'));
  assert.equal(
    readFileSync(path.join(work, "RELEASE_NOTES.md"), "utf8"),
    "# Release notes\n\nIntro.\n\n## Unreleased\n\n## 0.2.0 - 2026-12-17\n\n- Added a thing.\n\n## 0.1.0 - 2026-01-01\n\n- First.\n",
  );
  assert.equal(git(work, "status", "--porcelain"), "");
  assert.equal(git(work, "ls-remote", "--heads", "origin", "release/*"), "");
});

test("release refuses a dirty tree, a branch other than main, a stale main and empty notes", async (t) => {
  const { work } = setup(t);
  writeFileSync(path.join(work, "stray.txt"), "x");
  await assert.rejects(cutRelease(work, { spec: "minor" }), /uncommitted changes/);
  rmSync(path.join(work, "stray.txt"));

  git(work, "checkout", "-b", "feature");
  await assert.rejects(cutRelease(work, { spec: "minor" }), /run this on main/);
  git(work, "checkout", "main");

  writeFileSync(path.join(work, "later.txt"), "x");
  git(work, "add", ".");
  git(work, "commit", "-m", "chore: local only");
  await assert.rejects(cutRelease(work, { spec: "minor" }), /main is not at origin\/main/);
  git(work, "reset", "--hard", "origin/main");

  writeFileSync(path.join(work, "RELEASE_NOTES.md"), "# Release notes\n\n## Unreleased\n");
  git(work, "commit", "-am", "chore: empty notes");
  git(work, "push", "origin", "main");
  await assert.rejects(cutRelease(work, { spec: "minor" }), /nothing under "## Unreleased"/);
  await assert.rejects(cutRelease(work, { spec: "0.1.79" }), /not above the current version/);
  assert.equal(git(work, "branch", "--list", "release/*"), "");
});

test("release:tag pushes vX.Y.Z at main once the release branch is merged", async (t) => {
  const { work } = setup(t);
  await cutRelease(work, { spec: "minor", date: "2026-12-17" });
  git(work, "checkout", "main");
  git(work, "merge", "--ff-only", "release/v0.2.0");
  git(work, "push", "origin", "main");

  assert.deepEqual(tagRelease(work, { dryRun: true }), { tag: "v0.2.0" });
  assert.deepEqual(remoteTags(work), []);
  assert.deepEqual(tagRelease(work), { tag: "v0.2.0" });
  assert.deepEqual(remoteTags(work), ["refs/tags/v0.2.0", "refs/tags/v0.2.0^{}"]);
  assert.equal(git(work, "ls-remote", "origin", "refs/tags/v0.2.0^{}").split("\t")[0], git(work, "rev-parse", "HEAD"));
  assert.throws(() => tagRelease(work), /tag v0.2.0 already exists/);
});

test("release:tag refuses mismatched versions, a missing notes section and a branch off main", async (t) => {
  const { work } = setup(t);
  const plugin = path.join(work, "plugin.json");
  writeFileSync(plugin, readFileSync(plugin, "utf8").replace('"0.1.79"', '"0.2.0"'));
  git(work, "commit", "-am", "chore: skew plugin version");
  git(work, "push", "origin", "main");
  assert.throws(() => tagRelease(work), /package.json is 0.1.79 but plugin.json is 0.2.0/);

  git(work, "reset", "--hard", "HEAD~1");
  git(work, "push", "--force", "origin", "main");
  assert.throws(() => tagRelease(work), /no "## 0.1.79" section/);

  git(work, "checkout", "-b", "feature");
  assert.throws(() => tagRelease(work), /run this on main/);
  assert.deepEqual(remoteTags(work), []);
});

test("release:rc numbers candidates on the pushed commit and refuses unpushed or already released versions", async (t) => {
  const { work } = setup(t);
  await cutRelease(work, { spec: "minor", date: "2026-12-17" });
  assert.throws(() => tagCandidate(work), /not pushed to origin at this commit/);

  git(work, "push", "-u", "origin", "release/v0.2.0");
  assert.deepEqual(tagCandidate(work), { tag: "v0.2.0-rc.1" });
  assert.deepEqual(tagCandidate(work), { tag: "v0.2.0-rc.2" });
  assert.deepEqual(
    remoteTags(work).filter((ref) => !ref.endsWith("^{}")),
    ["refs/tags/v0.2.0-rc.1", "refs/tags/v0.2.0-rc.2"],
  );
  assert.equal(
    git(work, "ls-remote", "origin", "refs/tags/v0.2.0-rc.2^{}").split("\t")[0],
    git(work, "rev-parse", "HEAD"),
  );

  git(work, "checkout", "main");
  git(work, "merge", "--ff-only", "release/v0.2.0");
  git(work, "push", "origin", "main");
  tagRelease(work);
  assert.throws(() => tagCandidate(work), /v0.2.0 is already released/);

  git(work, "checkout", "--detach");
  assert.throws(() => tagCandidate(work), /HEAD is detached/);
});

test("verify accepts a main release, rejects a full tag off main and still allows an rc off main", async (t) => {
  const { work } = setup(t);
  await cutRelease(work, { spec: "minor", date: "2026-12-17" });
  const onBranch = { mainRef: "origin/main" };
  assert.match(verifyRelease(work, { ...onBranch, tag: "v0.2.0" }).join("\n"), /v0.2.0 is not on main/);
  assert.deepEqual(verifyRelease(work, { ...onBranch, tag: "v0.2.0-rc.1" }), []);
  assert.match(verifyRelease(work, { ...onBranch, tag: "v0.2.1-rc.1" }).join("\n"), /does not match version 0.2.0/);
  assert.match(verifyRelease(work, { tag: "v0.2" }).join("\n"), /not vX.Y.Z/);

  git(work, "checkout", "main");
  git(work, "merge", "--ff-only", "release/v0.2.0");
  git(work, "push", "origin", "main");
  assert.deepEqual(verifyRelease(work, { ...onBranch, tag: "v0.2.0" }), []);
});

test("verify on a pull request checks that a release branch carries its own version and notes", async (t) => {
  const { work } = setup(t);
  assert.deepEqual(verifyRelease(work, { headRef: "feature/x" }), []);
  assert.match(verifyRelease(work, { headRef: "release/v0.2.0" }).join("\n"), /does not match version 0.1.79/);

  await cutRelease(work, { spec: "minor", date: "2026-12-17" });
  assert.deepEqual(verifyRelease(work, { headRef: "release/v0.2.0" }), []);
  writeFileSync(path.join(work, "RELEASE_NOTES.md"), "# Release notes\n");
  assert.match(verifyRelease(work, { headRef: "release/v0.2.0" }).join("\n"), /no "## Unreleased" section/);
});
