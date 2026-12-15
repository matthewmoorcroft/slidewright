// The pre-push guard keeps a layer and local-only folders off any remote not configured as private.
// Intent: a checkout that holds a private layer must not be able to publish it to a public remote,
// even through history a later commit cleans up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { findRefusals, installHook, isPrivateRemote, normalizeRemoteUrl } from "../scripts/layer-push-guard.js";

// Each test repository ignores this machine's global and system git settings, such as a global
// core.hooksPath that would shadow the hook under test.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), "layer-push-guard-no-global-config"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function run(cwd, args) {
  const result = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function git(cwd, ...args) {
  const result = run(cwd, args);
  assert.equal(result.status, 0, result.out);
  return result.out.trim();
}

/** A checkout with one core commit, and a bare remote for each name given. */
function setup(t, remotes = ["public"]) {
  const dir = mkdtempSync(path.join(tmpdir(), "layer-push-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  commit(work, { "README.md": "A deck tool.\n" }, "core");
  for (const name of remotes) {
    const bare = path.join(dir, `${name}.git`);
    git(dir, "init", "-q", "--bare", bare);
    git(work, "remote", "add", name, bare);
    git(work, "push", "-q", name, "main");
  }
  return { dir, work };
}

function commit(work, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(work, rel);
    if (content === null) {
      rmSync(full);
      continue;
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(work, "add", "-A", "-f");
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

const LAYER = {
  "brand/layer.json": '{ "name": "brand", "packs": "designs", "defaultPack": "brand" }\n',
  "brand/designs/brand/pack.css": ".slide { color: black; }\n",
};

function refusals(work, remoteName, privateRemotes = []) {
  const head = git(work, "rev-parse", "HEAD");
  return findRefusals({
    cwd: work,
    remoteName,
    remoteUrl: git(work, "remote", "get-url", remoteName),
    refs: [{ localRef: "refs/heads/main", localSha: head, remoteRef: "refs/heads/main", remoteSha: "0".repeat(40) }],
    privateRemotes,
  });
}

test("remote URLs compare in one form, and a private prefix matches only its own owner", () => {
  assert.equal(normalizeRemoteUrl("git@github.com:Acme/Decks.git"), "https://github.com/acme/decks");
  assert.equal(normalizeRemoteUrl("ssh://git@github.com/acme/decks"), "https://github.com/acme/decks");
  assert.equal(normalizeRemoteUrl("https://token@github.com/acme/decks.git/"), "https://github.com/acme/decks");
  assert.ok(isPrivateRemote("git@github.com:acme-private/decks.git", ["https://github.com/acme-private/"]));
  assert.ok(!isPrivateRemote("https://github.com/acme-private-fork/decks", ["https://github.com/acme-private"]));
  assert.ok(!isPrivateRemote("https://github.com/someone/decks", []));
});

test("a commit with only core files may go to a public remote", (t) => {
  const { work } = setup(t);
  commit(work, { "src/a.js": "export const a = 1;\n" }, "core change");
  assert.deepEqual(refusals(work, "public"), []);
});

test("a layer folder is refused on a public remote and allowed on a private one", (t) => {
  const { work } = setup(t, ["public", "private"]);
  const layered = commit(work, LAYER, "add the layer");
  assert.deepEqual(refusals(work, "private", [git(work, "remote", "get-url", "private")]), []);
  const publicRefusals = refusals(work, "public");
  assert.equal(publicRefusals.length, 1);
  assert.equal(publicRefusals[0].commit, layered);
  assert.deepEqual(publicRefusals[0].paths, ["brand/ (a layer)"]);
});

test("a layer added and later removed is still refused, since the remote keeps the history", (t) => {
  const { work } = setup(t);
  const layered = commit(work, LAYER, "add the layer");
  commit(work, { "brand/layer.json": null, "brand/designs/brand/pack.css": null }, "move the layer out");
  const found = refusals(work, "public");
  assert.equal(found.length, 1);
  assert.equal(found[0].commit, layered);
});

test("committed local-only folders are refused on a public remote", (t) => {
  const { work } = setup(t);
  commit(work, { "designs-local/client/pack.css": "x\n", "examples-local/talk/deck.json": "{}\n" }, "local");
  assert.deepEqual(refusals(work, "public")[0].paths, ["designs-local/", "examples-local/"]);
});

test("a folder without a layer.json is core and may go public", (t) => {
  const { work } = setup(t);
  commit(work, { "brand/notes.md": "Not a layer.\n" }, "a plain folder");
  assert.deepEqual(refusals(work, "public"), []);
});

test("the installed hook makes git refuse the push and leaves the remote unchanged", (t) => {
  const { dir, work } = setup(t, ["public", "private"]);
  installHook(work);
  git(work, "config", "--add", "slidewright.privateRemote", path.join(dir, "private.git"));
  const before = git(path.join(dir, "public.git"), "rev-parse", "main");
  commit(work, LAYER, "add the layer");

  const pushed = run(work, ["push", "public", "main"]);
  assert.notEqual(pushed.status, 0);
  assert.match(pushed.out, /Push to .*public\.git refused/);
  assert.match(pushed.out, /brand\/ \(a layer\)/);
  assert.equal(git(path.join(dir, "public.git"), "rev-parse", "main"), before);

  assert.equal(run(work, ["push", "-q", "private", "main"]).status, 0);
  assert.equal(git(path.join(dir, "private.git"), "rev-parse", "main"), git(work, "rev-parse", "HEAD"));
});

test("the hook covers every worktree of the checkout", (t) => {
  const { dir, work } = setup(t);
  installHook(work);
  const tree = path.join(dir, "tree");
  git(work, "worktree", "add", "-q", "-b", "topic", tree);
  commit(tree, LAYER, "add the layer in a worktree");
  const pushed = run(tree, ["push", "public", "topic"]);
  assert.notEqual(pushed.status, 0);
  assert.match(pushed.out, /refused/);
});

test("installing leaves another pre-push hook in place", (t) => {
  const { work } = setup(t);
  const hook = path.join(work, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  assert.throws(() => installHook(work), /already exists/);
});
