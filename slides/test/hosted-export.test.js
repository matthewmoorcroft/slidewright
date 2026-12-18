// Export in the hosting app: the app's server builds PDF, PowerPoint and GIF
// files from a deck's current version with the local exporter. These tests call the request
// handler in process and stand a recording exporter in for Chrome; the real Chrome journey is in
// hosted-export.browser.test.js.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { allowedExportUrl, createHostedExporter, launchHostedBrowser } from "../src/hosted/export.js";
import { callerFromHeaders, createHostedServer } from "../src/hosted/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAMPLE = readFileSync(path.join(root, "examples/cleaner-air/deck.html"), "utf8");
const OWNER = { principal: "owner@example.com" };
const VIEWER = { principal: "viewer@example.com" };
const OTHER_VIEWER = { principal: "other@example.com" };
const STRANGER = { principal: "stranger@example.com" };
const ID = "cleaner-air-1234abcd";

const as = (caller, extra = {}) => ({ "x-forwarded-email": caller.principal, ...extra });
const body = (value) => Buffer.from(JSON.stringify(value));
const parse = (answer) => JSON.parse(answer.body.toString("utf8"));

/** A recording exporter: it keeps what the deck folder held when it ran and writes a file named as the local one is. */
function recordingExporter() {
  const seen = [];
  const exportImpl = async (deckDir, options) => {
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(path.relative(deckDir, full).split(path.sep).join("/"));
      }
    };
    walk(deckDir);
    seen.push({ deckDir, options, files: files.sort(), usedBrowser: Boolean(options.browser) });
    const ext = options.format === "gif" ? "gif" : options.format;
    const file = path.join(deckDir, "exports", `Cleaner air.${ext}`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `built ${options.format} of ${deckDir}`);
    return { format: options.format, file, bytes: 5, slides: 3, took_ms: 7, history_note: "n1" };
  };
  return { seen, exportImpl };
}

/** @param {{ exportImpl?: any, limits?: any, now?: () => number, launch?: () => Promise<any>, tmpRoot?: string }} [options] */
async function setup({ exportImpl, limits, now, launch, tmpRoot } = {}) {
  const store = createDeckStore(memoryFiles(), { now: () => new Date("2026-11-25T12:00:00Z") });
  await store.publish({
    caller: OWNER,
    id: ID,
    files: [
      { path: "deck.html", bytes: Buffer.from(SAMPLE) },
      { path: "theme/theme.css", bytes: Buffer.from("body.deck{}") },
    ],
    grants: [
      { principal: VIEWER.principal, level: "CAN_VIEW" },
      { principal: OTHER_VIEWER.principal, level: "CAN_VIEW" },
    ],
  });
  const closed = [];
  const exporter = createHostedExporter({
    store,
    exportImpl,
    limits,
    now,
    tmpRoot,
    launch:
      launch ??
      (async () => ({
        // Only what confineBrowser touches before the exporter runs; the exporter is a stand-in here.
        newPage: async () => ({ evaluateOnNewDocument() {}, setRequestInterception() {}, on() {} }),
        on() {},
        close: async () => closed.push(true),
      })),
  });
  const server = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    allowedOrigins: ["https://review.example.com"],
    serverInfo: { name: "test-review", version: "0" },
    exporter,
  });
  const call = (caller, method, url, payload) =>
    server.handle({ method, url, headers: as(caller), body: payload ? body(payload) : undefined });
  async function exportAs(caller, payload) {
    const started = await call(caller, "POST", `/api/deck-export/${ID}`, payload);
    if (started.status !== 202) return { started };
    for (let i = 0; i < 200; i += 1) {
      const answer = await call(caller, "GET", `/api/deck-export/${ID}/jobs/${parse(started).job}`);
      if (parse(answer).state === "done" || parse(answer).state === "failed") return { started, answer };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the export never finished");
  }
  return { store, exporter, server, call, exportAs, closed };
}

test("a viewer exports the deck's current files and downloads the file the exporter wrote", async () => {
  const { seen, exportImpl } = recordingExporter();
  const { call, exportAs, exporter } = await setup({ exportImpl });
  const { started, answer } = await exportAs(VIEWER, { format: "pdf" });
  assert.equal(started.status, 202);
  const done = parse(answer);
  assert.equal(done.state, "done");
  assert.equal(done.name, "Cleaner air.pdf");
  assert.equal(done.download, `/api/deck-export/${ID}/download/pdf`);
  assert.deepEqual(seen[0].files, ["deck.html", "theme/theme.css"]);
  assert.ok(seen[0].usedBrowser, "the exporter renders with the Chrome the app launched");
  assert.ok(!("file" in done) && !("history_note" in done), "no server path or history note reaches the page");

  const file = await call(VIEWER, "GET", done.download);
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "application/pdf");
  assert.match(file.headers["content-disposition"], /^attachment; filename="Cleaner air\.pdf"/);
  assert.equal(file.headers["x-content-type-options"], "nosniff");
  assert.equal(file.body.toString(), `built pdf of ${seen[0].deckDir}`);
  exporter.dispose();
});

test("the panel's state lists the caller's own finished files and the slides that move", async () => {
  const { exportImpl } = recordingExporter();
  const { call, exportAs, exporter } = await setup({ exportImpl });
  await exportAs(VIEWER, { format: "pptx" });
  const mine = parse(await call(VIEWER, "GET", `/api/deck-export/${ID}`));
  assert.equal(mine.files.pptx.name, "Cleaner air.pptx");
  assert.equal(mine.files.pptx.download, `/api/deck-export/${ID}/download/pptx`);
  assert.equal(mine.google, null);
  assert.ok(Array.isArray(mine.moving_slides));
  const theirs = parse(await call(OTHER_VIEWER, "GET", `/api/deck-export/${ID}`));
  assert.deepEqual(theirs.files, {}, "another person's export is not listed");
  exporter.dispose();
});

test("a person with no access gets the answer for a deck that does not exist, and no one reads another's job", async () => {
  const { exportImpl } = recordingExporter();
  const { call, exportAs, exporter } = await setup({ exportImpl });
  const missing = await call(STRANGER, "POST", "/api/deck-export/no-such-deck", { format: "pdf" });
  const hidden = await call(STRANGER, "POST", `/api/deck-export/${ID}`, { format: "pdf" });
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.toString().replace(ID, "x"), missing.body.toString().replace("no-such-deck", "x"));

  const { started } = await exportAs(VIEWER, { format: "pdf" });
  const jobId = parse(started).job;
  assert.equal((await call(OTHER_VIEWER, "GET", `/api/deck-export/${ID}/jobs/${jobId}`)).status, 404);
  assert.equal((await call(OTHER_VIEWER, "GET", `/api/deck-export/${ID}/download/pdf`)).status, 404);
  assert.equal((await call(STRANGER, "GET", `/api/deck-export/${ID}/download/pdf`)).status, 404);
  exporter.dispose();
});

test("Google Slides export is refused here and starts nothing", async () => {
  const { seen, exportImpl } = recordingExporter();
  const { call, exporter } = await setup({ exportImpl });
  const answer = await call(VIEWER, "POST", `/api/deck-export/${ID}`, { format: "gslides" });
  assert.equal(answer.status, 400);
  assert.match(parse(answer).error, /Google Slides export stays on your computer/);
  assert.equal(seen.length, 0);
  exporter.dispose();
});

test("a bad request is answered in the words the local export uses", async () => {
  const { exportImpl } = recordingExporter();
  const { call, exporter } = await setup({ exportImpl });
  const gif = await call(VIEWER, "POST", `/api/deck-export/${ID}`, { format: "gif" });
  assert.equal(parse(gif).error, "A GIF records one slide: slide must be a whole number from 1");
  const pdf = await call(VIEWER, "POST", `/api/deck-export/${ID}`, { format: "pdf", still: true });
  assert.equal(parse(pdf).error, "A PDF never moves: still applies to PowerPoint and Google Slides");
  exporter.dispose();
});

test("a GIF export names its slide and is downloaded by it", async () => {
  const { seen, exportImpl } = recordingExporter();
  const { call, exportAs, exporter } = await setup({ exportImpl });
  const { answer } = await exportAs(VIEWER, { format: "gif", slide: 2 });
  assert.equal(seen[0].options.slide, 2);
  assert.equal(parse(answer).download, `/api/deck-export/${ID}/download/gif?slide=2`);
  assert.equal((await call(VIEWER, "GET", `/api/deck-export/${ID}/download/gif?slide=2`)).status, 200);
  assert.equal((await call(VIEWER, "GET", `/api/deck-export/${ID}/download/gif?slide=3`)).status, 404);
  assert.equal((await call(VIEWER, "GET", `/api/deck-export/${ID}/download/gif`)).status, 404);
  exporter.dispose();
});

test("a person has one export at a time and the app queues only a few", async () => {
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => (release = () => resolve(undefined)));
  const { exportImpl } = recordingExporter();
  const slow = async (deckDir, options) => {
    await gate;
    return exportImpl(deckDir, options);
  };
  const { call, exporter } = await setup({ exportImpl: slow, limits: { waiting: 1 } });
  assert.equal((await call(VIEWER, "POST", `/api/deck-export/${ID}`, { format: "pdf" })).status, 202);
  const again = await call(VIEWER, "POST", `/api/deck-export/${ID}`, { format: "pptx" });
  assert.equal(again.status, 409);
  assert.match(parse(again).error, /already have an export running/);
  assert.equal((await call(OTHER_VIEWER, "POST", `/api/deck-export/${ID}`, { format: "pdf" })).status, 202);
  const busy = await call(OWNER, "POST", `/api/deck-export/${ID}`, { format: "pdf" });
  assert.equal(busy.status, 429);
  release();
  exporter.dispose();
});

test("an exporter failure is a failed job that names no folder on the server, and Chrome is closed", async () => {
  const failing = async (deckDir) => {
    throw new Error(`No Chrome to render ${path.join(deckDir, "deck.html")} with`);
  };
  const { exportAs, exporter, closed } = await setup({ exportImpl: failing });
  const { answer } = await exportAs(VIEWER, { format: "pdf" });
  const failed = parse(answer);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, `No Chrome to render ${path.join("the deck", "deck.html")} with`);
  assert.ok(!failed.error.includes(os.tmpdir()));
  assert.equal(closed.length, 1);
  exporter.dispose();
});

test("an exporter failure names no server folder in any spelling of it", async () => {
  const failing = async (deckDir) => {
    const job = path.dirname(deckDir);
    throw new Error(`cannot write ${job}/a and ${realpathSync(job)}/b`);
  };
  const { exportAs, exporter } = await setup({ exportImpl: failing });
  const { answer } = await exportAs(VIEWER, { format: "pdf" });
  const message = parse(answer).error;
  assert.equal(message, "cannot write the server/a and the server/b");
  exporter.dispose();
});

test("a finished export's folder is removed after the keeping time with no further request", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "hosted-export-sweep-"));
  const { exportImpl } = recordingExporter();
  const { exportAs, exporter } = await setup({ exportImpl, tmpRoot, limits: { keepMs: 10 } });
  await exportAs(VIEWER, { format: "pdf" });
  const [appFolder] = readdirSync(tmpRoot);
  assert.equal(readdirSync(path.join(tmpRoot, appFolder)).length, 1, "the finished job's folder is held");
  // The sweep fires keepMs plus a second after the job ends; nothing asks the app in between.
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.deepEqual(readdirSync(path.join(tmpRoot, appFolder)), []);
  exporter.dispose();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("an export that runs too long is stopped and its Chrome closed", async () => {
  const never = () => new Promise(() => {});
  const { exportAs, exporter, closed } = await setup({ exportImpl: never, limits: { runMs: 30 } });
  const { answer } = await exportAs(VIEWER, { format: "pdf" });
  assert.equal(parse(answer).state, "failed");
  assert.match(parse(answer).error, /took too long/);
  assert.equal(closed.length, 1);
  exporter.dispose();
});

test("a finished export's files go after the keeping time", async () => {
  let clock = 1_800_000_000_000;
  const { exportImpl } = recordingExporter();
  const { call, exportAs, exporter } = await setup({ exportImpl, now: () => clock, limits: { keepMs: 60_000 } });
  const { answer } = await exportAs(VIEWER, { format: "pdf" });
  assert.equal((await call(VIEWER, "GET", parse(answer).download)).status, 200);
  clock += 61_000;
  assert.equal((await call(VIEWER, "GET", parse(answer).download)).status, 404);
  exporter.dispose();
});

test("the panel script the app serves is the local panel told it is hosted, and it is absent without an exporter", async () => {
  const { exportImpl } = recordingExporter();
  const { call, exporter } = await setup({ exportImpl });
  const script = await call(VIEWER, "GET", "/deck-export.js");
  assert.equal(script.status, 200);
  assert.match(script.headers["content-type"], /javascript/);
  assert.match(script.body.toString(), /"hosted":\{"keepMinutes":10\}/);
  exporter.dispose();

  const store = createDeckStore(memoryFiles());
  const bare = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    serverInfo: { name: "bare", version: "0" },
  });
  const none = await bare.handle({ method: "GET", url: "/deck-export.js", headers: as(VIEWER) });
  assert.equal(none.status, 404);
});

test("a download another site starts is refused", async () => {
  const { exportImpl } = recordingExporter();
  const { server, exportAs, exporter } = await setup({ exportImpl });
  const { answer } = await exportAs(VIEWER, { format: "pdf" });
  const refused = await server.handle({
    method: "GET",
    url: parse(answer).download,
    headers: as(VIEWER, { "sec-fetch-site": "cross-site" }),
  });
  assert.equal(refused.status, 403);
  exporter.dispose();
});

test("a job's deck folder is removed when it ends and everything goes on dispose", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "hosted-export-test-"));
  const { exportImpl, seen } = recordingExporter();
  const { exportAs, exporter } = await setup({ exportImpl, tmpRoot });
  await exportAs(VIEWER, { format: "pdf" });
  assert.ok(!existsSync(seen[0].deckDir), "the materialized deck is gone once the export ends");
  assert.ok(readdirSync(tmpRoot).length > 0, "the finished file is kept for download");
  exporter.dispose();
  assert.deepEqual(readdirSync(tmpRoot), []);
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("the hosted Edit page shows the Export menu only when the app can export", async () => {
  const { exportImpl } = recordingExporter();
  const { call, exporter } = await setup({ exportImpl });
  const page = async (caller) => (await call(caller, "GET", `/deck/${ID}/edit`)).body.toString();
  const withMenu = await page(VIEWER);
  assert.match(withMenu, new RegExp(`<details class="export-menu" data-export-menu data-deck-id="${ID}"`));
  assert.match(withMenu, /<script src="\/deck-export\.js" defer><\/script>/);
  assert.doesNotMatch(withMenu, /data-export-format="gslides"/, "Google Slides stays local");
  assert.match(withMenu, /data-export-format="pdf"/);
  exporter.dispose();

  const store = createDeckStore(memoryFiles());
  await store.publish({ caller: OWNER, id: ID, files: [{ path: "deck.html", bytes: Buffer.from(SAMPLE) }] });
  const bare = createHostedServer({
    store,
    identify: (headers) => callerFromHeaders(headers, ["x-forwarded-email"]),
    serverInfo: { name: "bare", version: "0" },
  });
  const without = await bare.handle({ method: "GET", url: `/deck/${ID}/edit`, headers: as(OWNER) });
  assert.doesNotMatch(without.body.toString(), /data-export-menu/);
});

test("the presenter page a GIF is recorded from loads as a page and as nothing else", () => {
  const roots = ["/tmp/slidewright-export-a1/job-1/deck"];
  const present = `file://${path.join(os.tmpdir(), "slidewright-record-Ab12Cd", "present.html")}`;
  assert.equal(allowedExportUrl(present, roots, { navigation: true }), true);
  assert.equal(allowedExportUrl(`${present}#2`, roots, { navigation: true }), true);
  assert.equal(allowedExportUrl(present, roots), false, "not as a resource or a frame");
  for (const other of [
    path.join(os.tmpdir(), "slidewright-record-Ab12Cd", "secret.txt"),
    path.join(os.tmpdir(), "other-folder", "present.html"),
    path.join(os.tmpdir(), "slidewright-record-Ab12Cd", "sub", "present.html"),
    "/etc/present.html",
  ]) {
    assert.equal(allowedExportUrl(`file://${other}`, roots, { navigation: true }), false, other);
  }
});

test("a job's page may load its own deck folder and what it makes itself, and nothing else", () => {
  const root = path.join(os.tmpdir(), "slidewright-export-a1", "job-1", "deck");
  const roots = [root];
  const deck = pathToFileURL(root).href;
  const sibling = pathToFileURL(path.join(os.tmpdir(), "slidewright-export-a1")).href;
  for (const url of [
    `${deck}/deck.html`,
    `${deck}/theme/font%20one.woff2`,
    `${deck}/exports/out.pdf`,
    "data:text/css;base64,AAAA",
    "blob:null/5b1f",
    "about:blank",
  ]) {
    assert.equal(allowedExportUrl(url, roots), true, url);
  }
  for (const url of [
    "file:///proc/self/environ",
    `${sibling}/job-2/deck/deck.html`,
    `${sibling}/job-1/deck-other/secret.txt`,
    `${deck}/../../job-2/deck/deck.html`,
    `${deck}/%2e%2e/%2e%2e/job-2/deck/deck.html`,
    `${deck}/..%2fsecret`,
    "http://169.254.169.254/latest/meta-data",
    "http://127.0.0.1:8080/",
    "https://example.com/x.js",
    "ws://127.0.0.1:9229/",
    "ftp://example.com/x",
    "file://remote-host/etc/passwd",
  ]) {
    assert.equal(allowedExportUrl(url, roots), false, url);
  }
});

// A platform with no Chrome installed launches the one it ships (such as @sparticuz/chromium)
// through its own puppeteer module (such as puppeteer-core); the job's Chrome stays off the network.
test("a platform's own puppeteer module launches the job's Chrome with the no-network flags", async () => {
  const launches = [];
  const browser = { close: async () => {} };
  const puppeteerCore = { launch: async (options) => (launches.push(options), browser) };
  const launched = await launchHostedBrowser({
    puppeteer: puppeteerCore,
    executablePath: "/tmp/chromium",
    args: ["--single-process"],
  });
  assert.equal(launched, browser);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].executablePath, "/tmp/chromium");
  for (const flag of ["--single-process", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>"]) {
    assert.ok(launches[0].args.includes(flag), flag);
  }
});
