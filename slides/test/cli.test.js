import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeArgv } from "../../src/cli.js";

const CLI = fileURLToPath(new URL("../../bin/slidewright.js", import.meta.url));

function runCli(args) {
  const stateDir = mkdtempSync(join(tmpdir(), "deck-cli-"));
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: stateDir, LAVISH_AXI_TELEMETRY: "0" },
  });
}

test("deck with no subcommand prints the deck usage", () => {
  const result = runCli(["deck"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: slidewright deck <command>/);
  assert.match(result.stdout, /\bnew\b/);
  assert.match(result.stdout, /\bmap\b/);
});

test("deck --help prints the same usage", () => {
  const result = runCli(["deck", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: slidewright deck <command>/);
});

test("an unknown deck subcommand is a validation error", () => {
  const result = runCli(["deck", "nope"]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /Unknown deck command: nope/);
});

test("deck is a command, never rewritten into `open deck`", () => {
  assert.deepEqual(normalizeArgv(["deck", "new", "x"]), ["deck", "new", "x"]);
});

test("deck --help says how to run a checkout without touching ~/.slidewright", () => {
  const result = runCli(["deck", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /node <checkout>\/bin\/slidewright\.js deck/);
  assert.match(result.stdout, /SLIDEWRIGHT_STATE_DIR=/);
  assert.match(result.stdout, /SLIDEWRIGHT_PORT=/);
});

test("deck --help describes the hosted review's owner loop", () => {
  const result = runCli(["deck", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  for (const word of ["list_comments", "flagged", "hosted publish", "resolve_comment", "add_comment"]) {
    assert.ok(result.stdout.includes(word), `the help mentions ${word}`);
  }
});
