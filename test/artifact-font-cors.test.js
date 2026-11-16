import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { serve } from "../src/server.js";

// The review iframe is sandboxed without allow-same-origin, so its document has an opaque origin
// and the browser loads the deck's @font-face files in CORS mode with `Origin: null`. Without an
// allow header every deck font falls back. Only font loads from an opaque origin are allowed.

function get(base, pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${pathname}`, { headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function withDeckServer(run) {
  const parent = await mkdtemp(path.join(tmpdir(), "slidewright-font-cors-"));
  const dir = path.join(parent, "deck");
  await mkdir(path.join(dir, "fonts"), { recursive: true });
  const artifact = path.join(dir, "deck.review.html");
  await writeFile(artifact, "<!doctype html><html><head></head><body></body></html>");
  await writeFile(path.join(dir, "fonts", "pack-sans-regular.ttf"), "not really a font");
  await writeFile(path.join(dir, "fonts", "pack-sans-regular.woff2"), "not really a font");
  await writeFile(path.join(dir, "notes.txt"), "private notes");
  const server = await serve({ port: 0, stateFile: path.join(parent, "state.json"), version: "9.9.9-test" });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const sessionRes = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: artifact }),
    });
    const session = await sessionRes.json();
    await run(base, session.key);
  } finally {
    await server.close();
    await rm(parent, { recursive: true, force: true });
  }
}

const fontLoad = { origin: "null", "sec-fetch-dest": "font", "sec-fetch-mode": "cors" };

test("/artifact lets the sandboxed review frame load deck-local fonts", async () => {
  await withDeckServer(async (base, key) => {
    for (const file of ["pack-sans-regular.ttf", "pack-sans-regular.woff2"]) {
      const res = await get(base, `/artifact/${key}/fonts/${file}`, fontLoad);
      assert.equal(res.status, 200);
      assert.equal(res.headers["access-control-allow-origin"], "null", file);
      assert.match(String(res.headers.vary), /origin/i);
    }
  });
});

test("/artifact grants no CORS to other origins, non-font loads or non-font files", async () => {
  await withDeckServer(async (base, key) => {
    const font = `/artifact/${key}/fonts/pack-sans-regular.ttf`;
    const cases = [
      [font, { ...fontLoad, origin: "https://evil.example" }],
      [font, { origin: "null", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }],
      [font, { origin: "null" }],
      [`/artifact/${key}/notes.txt`, fontLoad],
    ];
    for (const [pathname, headers] of cases) {
      const res = await get(base, pathname, headers);
      assert.equal(res.headers["access-control-allow-origin"], undefined, `${pathname} ${JSON.stringify(headers)}`);
    }
  });
});
