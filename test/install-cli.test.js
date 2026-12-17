import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { versionLine } from "../src/cli.js";
import {
  BUILD_COMMIT_ENV,
  BUILD_REF_ENV,
  buildFolderName,
  installFromRef,
  newestReleaseTag,
  unsetManagePackageManagerVersions,
  parseArgs,
} from "../scripts/install-cli.js";

// Real git against a local bare repository standing in for the remote: refs, fetches and worktrees
// are the behavior under test, so none of them is faked. Only pnpm is replaced (see `run` below).
function git(cwd, ...args) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commitFile(repo, file, content, message) {
  writeFileSync(path.join(repo, file), content);
  git(repo, "add", file);
  git(repo, "commit", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

// A remote with main, a feature branch, release tags, a release candidate and a pull request head,
// and a checkout of it that holds a machine-local designs-local folder.
function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "install-cli-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "main");
  const shas = { main: commitFile(seed, "a.txt", "one", "first") };
  git(seed, "tag", "v0.9.5");
  git(seed, "tag", "v0.10.0");
  git(seed, "tag", "v0.11.0-rc.1");
  git(seed, "checkout", "-b", "feature/x");
  shas.feature = commitFile(seed, "b.txt", "two", "feature");
  git(seed, "checkout", "main");
  git(root, "clone", "--bare", seed, remote);
  git(remote, "update-ref", "refs/pull/9/head", shas.feature);
  const checkout = path.join(root, "checkout");
  git(root, "clone", remote, checkout);
  mkdirSync(path.join(checkout, "designs-local"));
  writeFileSync(path.join(checkout, "designs-local", "pack.txt"), "local pack");
  return { root, remote, checkout, shas, stateDir: path.join(root, "state"), binDir: path.join(root, "bin") };
}

// Stands in for `pnpm install` and `pnpm run build`: the build writes the cli the shim will run,
// from the stamp the script passed in the environment, as scripts/build.js does.
function runner(calls) {
  /** @type {import("../scripts/install-cli.js").Runner} */
  return (command, args, { cwd, env } = {}) => {
    if (command === "pnpm") {
      calls.push({ args, cwd, env });
      if (args[0] === "run") {
        mkdirSync(path.join(cwd, "dist"), { recursive: true });
        const stamp = `${env[BUILD_REF_ENV]}, ${env[BUILD_COMMIT_ENV]}`;
        writeFileSync(path.join(cwd, "dist", "cli.mjs"), `console.log("0.1.79 (${stamp})");\n`);
      }
      return "";
    }
    const result = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    assert.equal(result.status, 0, `${command} ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
}

test("each ref gets its own build folder and an unsafe ref is refused", () => {
  assert.equal(buildFolderName("pr/9"), "pr__9");
  assert.equal(buildFolderName("v0.2.0-rc.1"), "v0.2.0-rc.1");
  for (const ref of ["--upload-pack=x", "a..b", "a__b", "a/", "", "a b"]) {
    assert.throws(() => buildFolderName(ref), /not a ref this script can build/, ref);
  }
});

test("stable is the newest release tag by number, never a release candidate", () => {
  const lines = [
    "1111\trefs/tags/v0.9.5",
    "2222\trefs/tags/v0.10.0",
    "3333\trefs/tags/v0.10.0^{}",
    "4444\trefs/tags/v0.11.0-rc.1",
    "5555\trefs/tags/lavish-axi-v0.1.79",
  ].join("\n");
  assert.equal(newestReleaseTag(lines), "v0.10.0");
  assert.equal(newestReleaseTag("4444\trefs/tags/v0.11.0-rc.1"), null);
  assert.equal(newestReleaseTag(""), null);
});

test("--ref and --remote each need a value", () => {
  assert.equal(parseArgs(["--ref", "pr/9", "--remote", "public", "--bin-dir", "/tmp/b"]).ref, "pr/9");
  assert.equal(parseArgs(["--ref", "pr/9", "--remote", "public"]).remote, "public");
  assert.equal(parseArgs([]).ref, undefined);
  assert.throws(() => parseArgs(["--ref"]), /--ref needs a value/);
  assert.throws(() => parseArgs(["--ref", "--uninstall"]), /--ref needs a value/);
});

test("--ref pr/N builds that pull request in a worktree under the state folder and points the shim at it", (t) => {
  const f = fixture(t);
  const calls = [];
  const built = installFromRef({
    ref: "pr/9",
    repoRoot: f.checkout,
    stateDir: f.stateDir,
    binDir: f.binDir,
    run: runner(calls),
  });
  const dir = path.join(f.stateDir, "builds", "pr__9");
  assert.equal(built.dir, dir);
  assert.equal(git(dir, "rev-parse", "HEAD"), f.shas.feature);
  assert.equal(readFileSync(path.join(dir, "b.txt"), "utf8"), "two");
  assert.equal(git(f.checkout, "rev-parse", "--abbrev-ref", "HEAD"), "main", "the checkout is left alone");
  assert.deepEqual(
    calls.map((c) => c.args.join(" ")),
    ["install --frozen-lockfile", "run build"],
  );
  assert.ok(calls.every((c) => c.cwd === dir));
  assert.equal(calls[1].env[BUILD_REF_ENV], "pr/9");
  assert.equal(calls[1].env[BUILD_COMMIT_ENV], f.shas.feature.slice(0, 7));
  assert.equal(built.version, `0.1.79 (pr/9, ${f.shas.feature.slice(0, 7)})`);
  assert.equal(built.stamped, true);
  const shim = readFileSync(path.join(f.binDir, "slidewright"), "utf8");
  assert.ok(shim.includes(`'${path.join(dir, "dist", "cli.mjs")}'`));
});

test("the worktree links designs-local from the main checkout, and a later install reuses and moves it", (t) => {
  const f = fixture(t);
  const calls = [];
  const options = { repoRoot: f.checkout, stateDir: f.stateDir, binDir: f.binDir, run: runner(calls) };
  const first = installFromRef({ ref: "feature/x", ...options });
  const link = path.join(first.dir, "designs-local");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(path.join(link, "pack.txt"), "utf8"), "local pack");
  assert.equal(existsSync(path.join(first.dir, "examples-local")), false, "only folders that exist are linked");
  assert.deepEqual(first.linked, ["designs-local"]);
  assert.equal(git(first.dir, "rev-parse", "HEAD"), f.shas.feature);

  const second = installFromRef({ ref: "main", ...options });
  assert.equal(second.dir, path.join(f.stateDir, "builds", "main"));
  const third = installFromRef({ ref: "feature/x", ...options });
  assert.equal(third.dir, first.dir, "the same ref reuses its worktree");
  assert.equal(git(first.dir, "worktree", "list").split("\n").length, 3);
});

test("--ref stable builds the newest release tag and says so when there is none", (t) => {
  const f = fixture(t);
  const options = { repoRoot: f.checkout, stateDir: f.stateDir, binDir: f.binDir, run: runner([]) };
  const built = installFromRef({ ref: "stable", ...options });
  assert.equal(built.label, "v0.10.0");
  assert.equal(built.dir, path.join(f.stateDir, "builds", "stable"));
  assert.equal(git(built.dir, "rev-parse", "HEAD"), f.shas.main);
  assert.match(built.version, /v0\.10\.0/);

  git(f.remote, "tag", "-d", "v0.9.5");
  git(f.remote, "tag", "-d", "v0.10.0");
  assert.throws(() => installFromRef({ ref: "stable", ...options }), /has no release tag \(vX\.Y\.Z\) yet/);
});

test("an unknown ref fails before anything is built or the shim is touched", (t) => {
  const f = fixture(t);
  const calls = [];
  assert.throws(
    () =>
      installFromRef({
        ref: "nope",
        repoRoot: f.checkout,
        stateDir: f.stateDir,
        binDir: f.binDir,
        run: runner(calls),
      }),
    /nope is not a branch or tag/,
  );
  assert.deepEqual(calls, []);
  assert.equal(existsSync(path.join(f.binDir, "slidewright")), false);
});

test("--version names the ref and commit of a stamped build and only the version otherwise", () => {
  assert.equal(versionLine({ version: "0.2.0+1a2b3c4", ref: "pr/9", commit: "1a2b3c4" }), "0.2.0 (pr/9, 1a2b3c4)");
  assert.equal(versionLine({ version: "0.2.0+1a2b3c4", ref: "", commit: "1a2b3c4" }), "0.2.0 (1a2b3c4)");
  assert.equal(versionLine({ version: "0.2.0", ref: "", commit: "" }), "0.2.0");
});

test("every spelling of manage-package-manager-versions is unset, and nothing else", () => {
  const env = {
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_manage_package_manager_versions: "false",
    NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
    "npm_config_manage-package-manager-versions": "false",
    npm_config_registry: "https://registry.example.com",
    PATH: "/usr/bin",
  };
  const unset = unsetManagePackageManagerVersions(env);
  assert.deepEqual(Object.keys(unset).sort(), [
    "NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
    "npm_config_manage-package-manager-versions",
    "npm_config_manage_package_manager_versions",
    "pnpm_config_manage_package_manager_versions",
  ]);
  assert.ok(Object.values(unset).every((value) => value === undefined));
});

// The sh stand-in for pnpm records the environment it was started with, which is what pnpm reads.
test(
  "the worktree's pnpm starts without manage-package-manager-versions=false, as pnpm sets it for scripts",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const fakeBin = path.join(f.root, "fakebin");
    mkdirSync(fakeBin);
    const record = path.join(f.root, "pnpm-env.txt");
    writeFileSync(
      path.join(fakeBin, "pnpm"),
      `#!/bin/sh\nenv >> "${record}"\nmkdir -p dist\necho 'console.log("0.1.79")' > dist/cli.mjs\n`,
    );
    chmodSync(path.join(fakeBin, "pnpm"), 0o755);
    const saved = { ...process.env };
    t.after(() => {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH}`;
    process.env.npm_config_manage_package_manager_versions = "false";
    process.env.pnpm_config_manage_package_manager_versions = "false";

    installFromRef({ ref: "main", repoRoot: f.checkout, stateDir: f.stateDir, binDir: f.binDir });

    const seen = readFileSync(record, "utf8");
    assert.match(seen, /^SLIDEWRIGHT_BUILD_COMMIT=/m, "the stand-in ran with the build stamp");
    assert.doesNotMatch(seen, /manage_package_manager_versions/i);
  },
);
