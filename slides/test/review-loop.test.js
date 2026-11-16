// The baseline review loop end to end against a real Lavish server: scaffold, review build,
// a round with a pasted image and an add-slide bar, the durable poll, a targeted edit, the
// rebuilt review file, and the reply on the board.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { runApply } from "../src/apply.js";
import { ROUNDS_DIR, runDurablePoll } from "../src/poll.js";
import { runReview } from "../src/review.js";
import { runNew } from "../src/scaffold.js";

const PNG_2x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR42mP8z8BQz0BkYGAAADAAA/8W1p0AAAAASUVORK5CYII=",
  "base64",
);

test("review build, annotate with an image, durable poll, apply, rebuild and reply", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deck-loop-"));
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir);
  const saved = { ...process.env };
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(stateDir, "state.json"),
    version: VERSION,
  });
  Object.assign(process.env, {
    SLIDEWRIGHT_STATE_DIR: stateDir,
    SLIDEWRIGHT_PORT: String(server.port),
    LAVISH_AXI_HOST: "127.0.0.1",
    LAVISH_AXI_LINK_HOST: "127.0.0.1",
    LAVISH_AXI_TELEMETRY: "0",
    LAVISH_AXI_NO_OPEN: "1",
  });
  const base = `http://127.0.0.1:${server.port}`;
  const quiet = { log: () => {} };
  try {
    const deckDir = path.join(dir, "deck");
    runNew([deckDir, "--title", "Loop"]);
    const { review } = await runReview([deckDir]);
    const opened = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: review, noGate: true }),
    }).then((response) => response.json());
    const key = opened.key;
    assert.ok(key, JSON.stringify(opened));

    const upload = await fetch(`${base}/api/${key}/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png", origin: base },
      body: PNG_2x1,
    }).then((response) => response.json());
    const { attachment } = upload;
    assert.ok(attachment, JSON.stringify(upload));
    const queued = await fetch(`${base}/api/${key}/prompts`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        prompts: [
          {
            uid: "1",
            prompt: "Say what the claim is",
            selector: "#slide-2 h2",
            tag: "h2",
            text: "State the slide's key insight as a full sentence",
            attachments: [{ id: attachment.id }],
          },
          { uid: "2", prompt: "Add a slide on costs here", selector: "#add-after-1", tag: "div", text: "" },
        ],
      }),
    });
    assert.equal(queued.status, 200);

    const round = await runDurablePoll({ deckDir, timeoutMs: "10000", ...quiet });
    assert.equal(round.status, "feedback");
    assert.equal(round.round, "0001");
    assert.equal(round.received, 2);
    assert.equal(round.complete, true);
    assert.match(
      readFileSync(round.raw, "utf8"),
      /^prompts\[2\]:$/m,
      "an image attachment makes Lavish use the list form",
    );
    const slideId = /id="slide-2"[^>]*data-slide-id="([0-9a-f]{8})"/.exec(readFileSync(review, "utf8"))?.[1];
    assert.ok(slideId, "the review build carries the slide's stable id");
    assert.deepEqual(round.prompts[0].slide, { id: "slide-2", index: 2, slide_id: slideId });
    assert.deepEqual(round.prompts[1].slide, { addAfter: 1 });
    const [image] = round.prompts[0].attachments;
    assert.ok(image.startsWith(path.join(deckDir, ROUNDS_DIR, "0001")));
    assert.deepEqual(readFileSync(image), PNG_2x1);

    const fragment = path.join(dir, "edit.html");
    writeFileSync(fragment, '<div class="slide slide-content"><h2>Streaming cuts latency to seconds</h2></div>');
    const applied = await runApply([deckDir, "--op", "EDIT", "--slides", "2", "--from", fragment]);
    assert.equal(applied.review_rebuilt, true);
    assert.match(readFileSync(review, "utf8"), /Streaming cuts latency to seconds/);

    const replied = await runDurablePoll({ deckDir, agentReply: "Retitled slide 2.", timeoutMs: "200", ...quiet });
    assert.equal(replied.status, "waiting");
    const state = JSON.parse(readFileSync(path.join(stateDir, "state.json"), "utf8"));
    assert.equal(state.sessions[key].chat.at(-1).text, "Retitled slide 2.");
    assert.equal(JSON.parse(readFileSync(path.join(deckDir, ROUNDS_DIR, "0001.json"), "utf8")).state, "replied");
    assert.ok(!existsSync(path.join(deckDir, ROUNDS_DIR, "0002.toon")));
  } finally {
    await server.close();
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  }
});
