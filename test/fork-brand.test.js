// slidewright is branded as itself in everything a person sees: the browser chrome, its error and
// empty states, and CLI output. "Lavish" survives only as attribution (NOTICE) and in
// internal names that never reach a screen, so upstream merges stay cheap.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createChromeHtml, createWhiteboardFrameHtml } from "../src/server.js";
import { APP_MARK_SVG, APP_NAME } from "../slides/src/identity.js";

const LAVISH_WORD = /\bLavish\b/;
const CLI = fileURLToPath(new URL("../bin/slidewright.js", import.meta.url));

// The only capitalised "Lavish" words left in shipped source, each with why no one sees it.
const INTERNAL_ONLY = new Map([
  ["src/server.js", ['"Lavish-Poll-State"']], // an HTTP header name the CLI reads, never rendered
  ["src/telemetry.js", ['"Lavish Editor CLI"']], // the analytics event title, never rendered
]);
// skill.js generates skills/lavish/SKILL.md, which describes Lavish itself and stays as it is.
const DESCRIBES_UPSTREAM = new Set(["src/skill.js"]);

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\"'`])\/\/.*$/gm, "$1");
}

async function shippedSources() {
  const files = [];
  for (const dir of ["src", "slides/src"]) {
    for (const name of await readdir(new URL(`../${dir}/`, import.meta.url))) {
      if (/\.(js|css)$/.test(name)) files.push(`${dir}/${name}`);
    }
  }
  return files;
}

test("no shipped string names Lavish outside attribution and internal-only names", async () => {
  const offenders = [];
  for (const file of await shippedSources()) {
    if (DESCRIBES_UPSTREAM.has(file)) continue;
    let code = stripComments(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
    for (const allowed of INTERNAL_ONLY.get(file) || []) code = code.replaceAll(allowed, "");
    for (const line of code.split("\n")) if (LAVISH_WORD.test(line)) offenders.push(`${file}: ${line.trim()}`);
  }
  assert.deepEqual(offenders, []);
});

test("the review chrome reads as slidewright: title, wordmark, favicon and dialogs", () => {
  const html = createChromeHtml({ key: "abc", file: "/tmp/deck.review.html" });
  assert.doesNotMatch(html, LAVISH_WORD);
  assert.ok(html.includes(`<title>${APP_NAME}</title>`));
  assert.ok(html.includes(`<span class="brand-mark">${APP_NAME}</span>`));
  assert.ok(html.includes(`<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">`));
  assert.ok(html.includes(`<img class="brand-logo" src="data:image/svg+xml,${APP_MARK_SVG}"`));
  assert.ok(html.includes(`not part of ${APP_NAME}.`), "the share dialog names this app, not Lavish");
  assert.match(html, /"appName":"slidewright"/, "the chrome client gets the name from the server");

  const titled = createChromeHtml({ key: "abc", file: "/tmp/deck.review.html" }, { title: "Q3 deck" });
  assert.ok(titled.includes(`<title>Q3 deck</title>`));
  assert.doesNotMatch(createWhiteboardFrameHtml("token"), LAVISH_WORD);
});

test("the app mark is its own, an inline mark with no external reference", () => {
  assert.match(APP_MARK_SVG, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg'/);
  assert.doesNotMatch(APP_MARK_SVG, /[#"]/, "the mark embeds in a double-quoted data: URI");
});

test("CLI help and guidance name slidewright, not Lavish", async (t) => {
  const state = await mkdtemp(path.join(os.tmpdir(), "slidewright-brand-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const commands = [
    ["--help"],
    ["poll", "--help"],
    ["stop", "--help"],
    ["share", "--help"],
    ["deck", "--help"],
    ["design"],
  ];
  for (const argv of commands) {
    const result = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: "utf8",
      env: { ...process.env, SLIDEWRIGHT_STATE_DIR: state, LAVISH_AXI_TELEMETRY: "0" },
    });
    assert.ok(result.stdout.length > 0, `${argv.join(" ")} printed output`);
    assert.doesNotMatch(result.stdout, LAVISH_WORD, argv.join(" "));
  }
});

test("NOTICE keeps the lavish-axi attribution", async () => {
  const notice = await readFile(new URL("../NOTICE", import.meta.url), "utf8");
  assert.match(notice, /Lavish Editor \(lavish-axi\)/);
  assert.match(notice, /github\.com\/kunchenguid\/lavish-axi/);
});

test("the README presents slidewright on its own and names Lavish only in its credits", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const [body, credits] = readme.split("\n## Credits and licence\n");
  assert.doesNotMatch(body, /lavish/i);
  assert.match(credits, /github\.com\/kunchenguid\/lavish-axi/);
  assert.match(credits, /MIT/);
});
