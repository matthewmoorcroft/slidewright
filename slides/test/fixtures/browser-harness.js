// Shared by the browser suites that drive the app's pages: a server, a private Chrome and the
// chrome-devtools-axi helpers. Opt-in; callers skip unless LAVISH_AXI_BROWSER_E2E=1.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { VERSION } from "../../../src/cli.js";
import { serve } from "../../../src/server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** A server, a private Chrome and the chrome-devtools-axi helpers the tests drive it with. */
export async function withBrowser(label, run) {
  const temp = await mkdtemp(path.join(tmpdir(), `${label}-`));
  const stateDir = path.join(temp, "state");
  await mkdir(stateDir);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const env = {
    ...process.env,
    CHROME_DEVTOOLS_AXI_SESSION: `${label}-${process.pid}`,
    CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
  };
  // The server runs in this process, so the browser driver must not block its event loop.
  const axi = (...args) =>
    new Promise((resolve, reject) => {
      execFile(
        "chrome-devtools-axi",
        args,
        { cwd: repoRoot, env, encoding: "utf8", timeout: 45_000 },
        (error, stdout, stderr) => {
          if (error) reject(new Error(`${args.join(" ")}\n${stdout}\n${stderr}\n${error.message}`));
          else resolve(stdout);
        },
      );
    });
  const evaluate = async (expression) => {
    const output = await axi("eval", expression);
    const raw = output.match(/^result: (.*)$/m)?.[1];
    assert.ok(raw, output);
    let value = JSON.parse(raw);
    while (typeof value === "string" && /^["{[]/.test(value)) value = JSON.parse(value);
    return value;
  };
  const pageId = async (pattern) => {
    const line = (await axi("pages")).split("\n").find((row) => pattern.test(row));
    assert.ok(line, `no page matching ${pattern}`);
    return line.trim().split(",")[0];
  };
  try {
    await run({ temp, base, axi, evaluate, pageId });
  } finally {
    spawnSync("chrome-devtools-axi", ["stop"], { env, encoding: "utf8", timeout: 30_000 });
    await server.close();
    await rm(temp, { recursive: true, force: true });
  }
}
