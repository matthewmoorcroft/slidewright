// slidewright must run beside a lavish-axi install without ever finding, adopting, replacing or
// stopping it: its own bin, port, state directory, env vars and /health app id.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { shouldKillProcessOnPort, shutdownServerOnPort, VERSION } from "../src/cli.js";
import { defaultPort, stateDir } from "../src/paths.js";
import {
  CLI_BIN,
  DEFAULT_PORT,
  PORT_ENV,
  SERVER_APP_ID,
  STATE_DIR_ENV,
  STATE_DIR_NAME,
} from "../slides/src/identity.js";

const CLI = fileURLToPath(new URL("../bin/slidewright.js", import.meta.url));
let scratchState = "";
test.before(async () => {
  scratchState = await mkdtemp(path.join(os.tmpdir(), "slidewright-cli-"));
});
test.after(async () => {
  await rm(scratchState, { recursive: true, force: true });
});

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("the identity differs from lavish-axi in every field a server is matched on", () => {
  assert.equal(CLI_BIN, "slidewright");
  assert.notEqual(SERVER_APP_ID, "lavish-axi");
  assert.notEqual(DEFAULT_PORT, 4387);
  assert.notEqual(STATE_DIR_NAME, ".lavish-axi");
  assert.equal(PORT_ENV, "SLIDEWRIGHT_PORT");
  assert.equal(STATE_DIR_ENV, "SLIDEWRIGHT_STATE_DIR");
});

test("the package installs only the slidewright bin and cannot be published by accident", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.name, "slidewright");
  assert.deepEqual(Object.keys(packageJson.bin), ["slidewright"]);
  assert.equal(packageJson.private, true);
});

test("the default port and state directory ignore Lavish's env vars", () => {
  withEnv(
    {
      SLIDEWRIGHT_PORT: undefined,
      SLIDEWRIGHT_STATE_DIR: undefined,
      LAVISH_AXI_PORT: "4387",
      LAVISH_AXI_STATE_DIR: "/x",
    },
    () => {
      assert.equal(defaultPort(), DEFAULT_PORT);
      assert.equal(stateDir(), path.join(os.homedir(), STATE_DIR_NAME));
    },
  );
  withEnv({ SLIDEWRIGHT_PORT: "4555", SLIDEWRIGHT_STATE_DIR: "/tmp/sw-state" }, () => {
    assert.equal(defaultPort(), 4555);
    assert.equal(stateDir(), "/tmp/sw-state");
  });
});

test("a lavish-axi server is never shut down or signalled", async () => {
  const calls = [];
  const lavish = { ok: true, app: "lavish-axi", version: "0.1.74" };
  assert.equal(shouldKillProcessOnPort(VERSION, lavish), false);
  const result = await shutdownServerOnPort(4387, {
    baseUrl: "http://127.0.0.1:4387",
    fetchHealth: async () => lavish,
    requestShutdown: async () => {
      calls.push("shutdown");
    },
    waitForPortFree: async () => true,
    killServerProcess: () => calls.push("kill") > 0,
    processMatchesLavish: () => calls.push("match") > 0,
  });
  assert.deepEqual(result, { server: { status: "not-lavish", port: 4387 } });
  assert.deepEqual(calls, []);
});

test("the CLI leaves a lavish-axi server on its port alone", async (t) => {
  const requests = [];
  const fake = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, app: "lavish-axi", version: "0.1.74", state_id: "0123456789abcdef" }));
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = fake.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const state = await mkdtemp(path.join(os.tmpdir(), "slidewright-identity-"));
  t.after(async () => {
    await new Promise((resolve) => fake.close(resolve));
    await rm(state, { recursive: true, force: true });
  });

  // Async, so the in-process fake server can answer while the CLI runs.
  const child = spawn(process.execPath, [CLI, "stop"], {
    env: {
      ...process.env,
      SLIDEWRIGHT_PORT: String(port),
      SLIDEWRIGHT_STATE_DIR: state,
      LAVISH_AXI_HOST: "127.0.0.1",
      LAVISH_AXI_TELEMETRY: "0",
    },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  await new Promise((resolve) => child.on("close", resolve));
  const result = { stdout };
  assert.match(result.stdout, /status: not-lavish/);
  assert.ok(requests.length > 0, "the CLI probed the fake server");
  assert.deepEqual(
    requests.filter((line) => !line.startsWith("GET /health")),
    [],
    "only /health was requested, never /shutdown",
  );
});

test("update refuses instead of installing whatever npm package holds the name", () => {
  const result = spawnSync(process.execPath, [CLI, "update"], {
    encoding: "utf8",
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: scratchState, LAVISH_AXI_TELEMETRY: "0" },
  });
  assert.match(result.stdout, /not published to npm/);
  assert.match(result.stdout, /VALIDATION_ERROR/);
});

test("help names the slidewright command, never lavish-axi", () => {
  const result = spawnSync(process.execPath, [CLI, "poll", "--help"], {
    encoding: "utf8",
    env: { ...process.env, SLIDEWRIGHT_STATE_DIR: scratchState, LAVISH_AXI_TELEMETRY: "0" },
  });
  assert.match(result.stdout, /Usage: slidewright poll <html-file>/);
  assert.doesNotMatch(result.stdout, /lavish-axi/);
});
