// The New deck dialog's three ways to start: starter slides, from a prompt (a brief, links, deck
// guidelines and a first-draft request queued on the board as the user's own note) and from an
// existing deck (a .pptx upload, or a Google Slides link read through a mocked Drive export).
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { encode } from "@toon-format/toon";
import express from "express";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { runApply } from "../src/apply.js";
import { readDeckConfig } from "../src/deck-config.js";
import { mountLibrary, QUEUED_STORAGE_PREFIX } from "../src/library-routes.js";
import { resolvePack } from "../src/design-packs.js";
import {
  BRIEF_FILE,
  BRIEF_QUESTIONS,
  briefMarkdown,
  FIRST_DRAFT_REQUEST,
  firstDraftStep,
  openQuestions,
  promptGuidelines,
  readPromptFields,
  startFromPrompt,
} from "../src/new-deck.js";
import { runDurablePoll } from "../src/poll.js";
import { runNew } from "../src/scaffold.js";
import { literal } from "./fixtures/literal.js";
import { fixturePptx } from "./fixtures/pptx-fixture.js";

async function scratch(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-new-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const root = path.join(dir, "decks");
  const previous = process.env.SLIDEWRIGHT_STATE_DIR;
  process.env.SLIDEWRIGHT_STATE_DIR = stateDir;
  t.after(() => {
    if (previous === undefined) delete process.env.SLIDEWRIGHT_STATE_DIR;
    else process.env.SLIDEWRIGHT_STATE_DIR = previous;
  });
  return { dir, stateDir, root, env: { SLIDEWRIGHT_DECKS_DIR: root, SLIDEWRIGHT_STATE_DIR: stateDir } };
}

const FIELDS = {
  about: "Why the team should move nightly batch jobs to streaming",
  audience: "Engineering leads",
  length: "short",
  context: "We tried this in 2025 and paused it.",
  notes: "Lead with cost.\nhttps://example.com/plan\n  https://example.com/costs  \nnot a link: example.com",
};

test("readPromptFields needs the subject, checks the length and splits links from notes", () => {
  const fields = readPromptFields(FIELDS);
  assert.deepEqual(fields.links, ["https://example.com/plan", "https://example.com/costs"]);
  assert.equal(fields.notes, "Lead with cost.\nnot a link: example.com");
  assert.throws(() => readPromptFields({ about: "  " }), /Say what the deck is about/);
  assert.throws(() => readPromptFields({ about: "x", length: "epic" }), /Length must be one of/);
  assert.deepEqual(promptGuidelines(fields), [
    "Write for this audience: Engineering leads",
    "Aim for about 8 slides (short deck)",
  ]);
  const brief = briefMarkdown("Streaming", fields);
  assert.match(brief, /^# Brief: Streaming/);
  assert.match(brief, /## Audience\n\nEngineering leads/);
  assert.match(brief, /Short: about 8 slides/);
  assert.match(brief, /- https:\/\/example\.com\/plan/);
  assert.match(brief, /prompt generate <deck> --brief materials\/brief\.md/);
});

test("the brief asks what a rough first draft needs, and lists only the questions left blank", () => {
  const answered = readPromptFields({
    ...FIELDS,
    goal: "Approve a two-week streaming pilot",
    points: "Cost drops by a third.\nLatency falls from hours to minutes.",
  });
  assert.equal(answered.goal, "Approve a two-week streaming pilot");
  assert.deepEqual(openQuestions(answered), []);
  assert.deepEqual(promptGuidelines(answered), [
    "Write for this audience: Engineering leads",
    "Build toward what the audience should decide or do: Approve a two-week streaming pilot",
    "Aim for about 8 slides (short deck)",
  ]);
  const full = briefMarkdown("Streaming", answered);
  assert.match(full, /## What they should decide or do\n\nApprove a two-week streaming pilot/);
  assert.match(full, /## Points to make\n\nCost drops by a third\./);
  assert.doesNotMatch(full, /Still to ask/);
  assert.doesNotMatch(full, /agent-reply/);

  const thin = readPromptFields({ about: "Streaming for data engineers" });
  assert.deepEqual(
    openQuestions(thin),
    BRIEF_QUESTIONS.map(({ ask }) => ask),
  );
  const brief = briefMarkdown("Streaming", thin);
  for (const { ask } of BRIEF_QUESTIONS) assert.ok(brief.includes(`- ${ask}`), ask);
  assert.match(brief, /ask the author the questions under "Still to ask" once, together/);
  assert.match(brief, /poll <deck> --agent-reply/);
  assert.throws(() => readPromptFields({ about: "x", goal: "g".repeat(301) }), /longer than 300/);
});

test("a first draft with open questions has the agent ask them once on the board before it writes", () => {
  const ask = [BRIEF_QUESTIONS[1].ask];
  const step = firstDraftStep("/decks/streaming", { first_draft: { brief: BRIEF_FILE, ask } });
  assert.match(step, /^The brief leaves one question open \(What should they decide/);
  assert.match(step, /ask it once, conversationally, in one short reply on the board/);
  assert.match(step, /poll \/decks\/streaming --agent-reply/);
  assert.match(step, /waiting for its first draft/);
  const plain = firstDraftStep("/decks/streaming", { first_draft: { brief: BRIEF_FILE } });
  assert.match(plain, /^This deck is waiting for its first draft/);
});

test("startFromPrompt writes the brief, links the materials and adds the deck guidelines", async (t) => {
  const { dir } = await scratch(t);
  const deck = path.join(dir, "streaming");
  runNew([deck, "--title", "Streaming"]);
  const at = new Date("2026-10-08T09:00:00Z");
  const started = startFromPrompt(deck, "Streaming", FIELDS, { now: () => at });
  assert.equal(started.request, FIRST_DRAFT_REQUEST);
  assert.match(readFileSync(path.join(deck, BRIEF_FILE), "utf8"), /Why the team should move/);
  const { config } = readDeckConfig(deck);
  assert.deepEqual(config.materials, [
    { path: BRIEF_FILE, kind: "doc", note: "The brief from the New deck dialog" },
    { url: "https://example.com/plan", kind: "link", note: "" },
    { url: "https://example.com/costs", kind: "link", note: "" },
  ]);
  assert.deepEqual(config.first_draft, {
    brief: BRIEF_FILE,
    requested_at: at.toISOString(),
    ask: openQuestions(readPromptFields(FIELDS)),
  });
  assert.deepEqual(config.rules.guidelines, [
    "Write for this audience: Engineering leads",
    "Aim for about 8 slides (short deck)",
  ]);
});

test("a waiting first draft steers deck poll to generate and DRAFT, and apply DRAFT clears it", async (t) => {
  const { dir } = await scratch(t);
  const deck = path.join(dir, "streaming");
  runNew([deck, "--title", "Streaming"]);
  startFromPrompt(deck, "Streaming", FIELDS);
  const review = path.join(deck, "deck.review.html");
  writeFileSync(review, readFileSync(path.join(deck, "deck.html")));
  const raw = encode({
    session: { file: review, status: "feedback" },
    prompts: [{ uid: "", prompt: FIRST_DRAFT_REQUEST, selector: "", tag: "message", text: "Freeform message" }],
    next_step: "Apply the requested changes.",
  });
  const spawnPoll = (_args, fd) => {
    writeSync(fd, raw);
    return { pid: 424242, kill: () => {}, done: Promise.resolve({ code: 0, signal: null }) };
  };
  const out = await runDurablePoll({
    deckDir: deck,
    spawnPoll,
    sleep: async () => {},
    isPollAlive: () => false,
    log: () => {},
  });
  assert.equal(out.prompts[0].prompt, FIRST_DRAFT_REQUEST);
  assert.match(out.next_step, /waiting for its first draft/);
  assert.match(out.next_step, new RegExp(literal(`prompt generate ${deck} --brief ${path.join(deck, BRIEF_FILE)}`)));
  assert.match(out.next_step, /apply .* --op DRAFT --from <file>/);

  const draft = path.join(dir, "draft.html");
  writeFileSync(
    draft,
    '<div class="slide slide-cover"><h1>Streaming</h1></div><div class="slide slide-content"><h2>Why</h2></div>',
  );
  const applied = await runApply([deck, "--op", "DRAFT", "--from", draft, "--no-snapshot"]);
  assert.equal(applied.first_draft, "done");
  assert.equal(Object.hasOwn(readDeckConfig(deck).config, "first_draft"), false);
});

test("the chrome still keeps queued notes where the library puts the first-draft request", () => {
  const chrome = readFileSync(new URL("../../src/chrome-client.js", import.meta.url), "utf8");
  assert.ok(chrome.includes(`const queueStorageKey = "${QUEUED_STORAGE_PREFIX}" + key;`));
});

async function startServer(t) {
  const ctx = await scratch(t);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(ctx.stateDir, "state.json"),
    version: VERSION,
    env: { ...process.env, ...ctx.env },
    detectTailscale: null,
    openPath: async () => {},
  });
  t.after(() => server.close());
  return { ...ctx, base: `http://127.0.0.1:${server.port}` };
}

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("New deck from a prompt makes the deck, and hands the library the note to queue on its Edit page", async (t) => {
  const { base, root } = await startServer(t);
  const body = { start: "prompt", name: "streaming", title: "Streaming", pack: "neutral", ...FIELDS };
  assert.equal((await post(`${base}/api/library/new`, body)).status, 403, "header-less requests cannot create");
  const missing = await post(`${base}/api/library/new`, { ...body, about: "" }, { origin: base });
  assert.equal(missing.status, 400);
  assert.equal(existsSync(path.join(root, "streaming")), false, "a refused prompt leaves no deck behind");

  const created = await post(`${base}/api/library/new`, body, { origin: base }).then((response) => response.json());
  assert.equal(created.dir, path.join(root, "streaming"));
  assert.ok(existsSync(path.join(created.dir, BRIEF_FILE)));
  assert.deepEqual(created.guidelines, promptGuidelines(readPromptFields(FIELDS)));
  assert.deepEqual(created.first_draft.prompt, {
    uid: "",
    prompt: FIRST_DRAFT_REQUEST,
    selector: "",
    tag: "message",
    text: "Freeform message",
  });
  assert.match(created.first_draft.command, /deck poll /);
  assert.equal(created.first_draft.ask, `Build the deck in ${created.dir}`);

  const edit = await fetch(`${base}/deck/${created.id}/edit`, {
    redirect: "manual",
    headers: { "sec-fetch-site": "same-origin" },
  });
  const key = /^\/session\/([0-9a-f]{16})$/.exec(String(edit.headers.get("location")))?.[1];
  assert.ok(key);
  assert.equal(
    created.first_draft.storage_key,
    `${QUEUED_STORAGE_PREFIX}${key}`,
    "the note lands in the Edit page's queue",
  );

  const starter = await post(`${base}/api/library/new`, { name: "plain", pack: "neutral" }, { origin: base }).then(
    (response) => response.json(),
  );
  assert.equal(starter.first_draft, undefined, "starter slides queue nothing");
  assert.equal(existsSync(path.join(starter.dir, BRIEF_FILE)), false);
});

test("New deck from an existing .pptx: same-origin upload, size-capped, onto the chosen pack", async (t) => {
  const { base, root } = await startServer(t);
  const bytes = await fixturePptx();
  const upload = (query, headers = {}, data = bytes) =>
    fetch(`${base}/api/library/import?${new URLSearchParams(query)}`, {
      method: "POST",
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ...headers,
      },
      body: new Uint8Array(data),
    });
  assert.equal((await upload({ name: "roadmap" })).status, 403);
  assert.equal((await upload({ name: "roadmap" }, { origin: "http://evil.test" })).status, 403);
  const refused = await upload({ name: "bad" }, { origin: base }, Buffer.from("%PDF-1.7"));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /not a PowerPoint deck/);
  assert.equal(existsSync(path.join(root, "bad")), false);

  const created = await upload(
    { name: "roadmap", pack: "neutral", theme: "dark", file: "roadmap.pptx" },
    { origin: base },
  ).then((response) => response.json());
  assert.equal(created.dir, path.join(root, "roadmap"));
  assert.equal(created.slides, 8);
  assert.ok(created.lost.some((line) => /^Slide 5 had a chart/.test(line)));
  assert.equal(readDeckConfig(created.dir).config.imported_from.source, "roadmap.pptx");
  const listed = await fetch(`${base}/api/library`).then((response) => response.json());
  assert.ok(
    listed.decks.some((deck) => deck.id === created.id),
    "the imported deck is in the library",
  );
  const neutral = listed.packs.find((pack) => pack.name === "neutral");
  assert.deepEqual(
    neutral.styles.map((style) => style.name),
    resolvePack("neutral").manifest.themes.map((theme) => theme.name),
    "the dialog's colour styles are the ones the pack declares",
  );
  assert.ok(neutral.sample_template, "each style is previewed with the pack's sample slide");
});

test("an upload past the limit is drained and answered 413", async (t) => {
  const { dir, stateDir } = await scratch(t);
  const app = express();
  mountLibrary(app, {
    stateDir,
    env: { SLIDEWRIGHT_DECKS_DIR: path.join(dir, "decks") },
    isSameOrigin: () => true,
    resolveAsset: async () => null,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const { PPTX_LIMITS } = await import("../src/import-pptx.js");
  const big = Buffer.alloc(PPTX_LIMITS.maxFileBytes + 1024);
  const response = await fetch(`http://127.0.0.1:${port}/api/library/import?name=huge`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(big),
  });
  assert.equal(response.status, 413);
  assert.equal(existsSync(path.join(dir, "decks", "huge")), false);
});

test("New deck from a Google Slides link reads it with one Drive export and writes nothing to Drive", async (t) => {
  const { dir, stateDir } = await scratch(t);
  const bytes = await fixturePptx();
  const calls = [];
  const app = express();
  app.use(express.json());
  mountLibrary(app, {
    stateDir,
    env: { SLIDEWRIGHT_DECKS_DIR: path.join(dir, "decks"), SLIDEWRIGHT_GOOGLE_ACCESS_TOKEN: "test-token" },
    isSameOrigin: () => true,
    resolveAsset: async () => null,
    google: {
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), method: init?.method });
        if (String(url).includes("/files/1NoAccessNoAccessNoAccess/")) {
          return new Response(JSON.stringify({ error: { message: "File not found" } }), { status: 404 });
        }
        return new Response(new Uint8Array(bytes), { status: 200 });
      },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${port}`;

  const notLink = await post(`${base}/api/library/import`, { name: "x", link: "https://example.com/deck" });
  assert.equal(notLink.status, 400);
  assert.match((await notLink.json()).error, /not a Google Slides link/);
  const noAccess = await post(`${base}/api/library/import`, {
    name: "x",
    link: "https://docs.google.com/presentation/d/1NoAccessNoAccessNoAccess/edit",
  });
  assert.equal(noAccess.status, 400);
  const refusal = await noAccess.json();
  assert.match(refusal.error, /would not share that deck/);
  assert.ok(
    refusal.help.some((line) => line.includes("drive.readonly")),
    "the error names the login to run",
  );
  assert.equal(existsSync(path.join(dir, "decks", "x")), false);

  const created = await post(`${base}/api/library/import`, {
    name: "from-google",
    pack: "neutral",
    link: "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUv/edit",
  }).then((response) => response.json());
  assert.equal(created.slides, 8);
  assert.ok(
    calls.every((call) => call.method === "GET"),
    "Drive is only read",
  );
  assert.equal(readDeckConfig(created.dir).config.imported_from.source, "Google Slides 1AbCdEfGhIjKlMnOpQrStUv");
});

test("the first review round after a PowerPoint import carries what did not carry over, and only that round", async (t) => {
  const { dir } = await scratch(t);
  const deck = path.join(dir, "roadmap");
  const { importPptx } = await import("../src/import-pptx.js");
  importPptx(await fixturePptx(), deck, { design: "neutral" });
  const pending = readDeckConfig(deck).config.import_followup;
  assert.equal(pending.report, "import-report.md");
  assert.ok(pending.lost.some((line) => /^Slide 5 had a chart/.test(line)));
  assert.ok(!pending.lost.some((line) => /animations/.test(line)), "animations need nothing rebuilt");

  const review = path.join(deck, "deck.review.html");
  writeFileSync(review, readFileSync(path.join(deck, "deck.html")));
  const round = (prompt) =>
    encode({
      session: { file: review, status: "feedback" },
      prompts: [{ uid: "", prompt, selector: "", tag: "message", text: "Freeform message" }],
      next_step: "Apply the requested changes.",
    });
  const poll = (raw) =>
    runDurablePoll({
      deckDir: deck,
      spawnPoll: (_args, fd) => {
        writeSync(fd, raw);
        return { pid: 424242, kill: () => {}, done: Promise.resolve({ code: 0, signal: null }) };
      },
      sleep: async () => {},
      isPollAlive: () => false,
      log: () => {},
      ack: true,
    });
  const first = await poll(round("Tidy it up"));
  assert.match(first.next_step, /imported from PowerPoint and some content did not carry over/);
  assert.match(first.next_step, /Slide 5 had a chart/);
  assert.match(first.next_step, new RegExp(literal(path.join(deck, "import-report.md"))));
  assert.equal(Object.hasOwn(readDeckConfig(deck).config, "import_followup"), false);
  const second = await poll(round("Shorter titles"));
  assert.doesNotMatch(second.next_step, /did not carry over/);
});
