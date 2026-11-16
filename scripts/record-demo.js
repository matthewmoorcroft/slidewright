#!/usr/bin/env node
/* global document, window */
// Records the README's how-it-works animation (docs/media/how-it-works.gif) by
// driving the real app in headless Chrome on the showcase deck in examples/cleaner-air: start a
// deck, review it, comment and send, the agent applies the round, keep a version, present, then
// slides that move (examples/streaming-motion: a build, a scene, a morph and a cycle, and on its
// Edit page a build previewed in place and a slide's motion turned off), export.
// The agent's part is played by the same commands an agent runs (deck poll, deck apply), so a run
// needs no agent and no person, and gives the same animation every time. It uses a scratch state
// folder and port, so it never touches your library or a running slidewright.
//
//   node scripts/record-demo.js [--out docs/media/how-it-works.gif] [--frames <dir>]
//
// The GIF is written by the app's own GIF writer (slides/src/gif.js): one shared palette, and each
// frame only the rectangle that changed, which keeps a minute of screens to about a megabyte.
//
// --frames also writes every screenshot as NNN.png, to check each step by eye.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { launchBrowser } from "../slides/src/browser.js";
import { encodeGif } from "../slides/src/gif.js";
import { decodePng } from "../slides/src/png.js";
import { playPress } from "../slides/src/record.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "slidewright.js");
const DECK_NAME = "cleaner-air";
const SAMPLE = path.join(ROOT, "examples", DECK_NAME);
const WIDTH = 1280;
const HEIGHT = 800;
// Slides of the showcase deck, by data-slide-id: the ones the review scrolls past, the one whose
// two-line title the round shortens, the version it keeps, and the slides it presents.
const TOUR = ["abeaa585", "921b617b", "af7bcdfc"];
const EDITED_SLIDE = "12562c98";
const SHORT_TITLE = "One platform, sensor to alert";
const COMMENT = "Slide 8: the title wraps, shorten it to one line";
const REPLY = "Shortened slide 8's title to one line.";
const KEPT_VERSION = "f4c3eceb";
const PRESENTED = [7];
// The motion sample deck, and how many frames a second its presses are recorded at: enough to
// read as motion, few enough to keep the file in budget.
const MOTION_NAME = "streaming-motion";
const MOTION_SAMPLE = path.join(ROOT, "examples", MOTION_NAME);
const MOTION_FPS = 7;
// On the motion deck's Edit page: the build previewed in place, and the cycle turned off.
const PREVIEWED = "89bb5527";
const STILLED = "18718100";

/** A free loopback port for the scratch server. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const outIndex = process.argv.indexOf("--out");
  const out = path.resolve(outIndex > 0 ? process.argv[outIndex + 1] : path.join(ROOT, "docs/media/how-it-works.gif"));
  const framesIndex = process.argv.indexOf("--frames");
  const framesDir = framesIndex > 0 ? path.resolve(process.argv[framesIndex + 1]) : "";
  // A short scratch path, since the library shows deck folders.
  const scratch = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "slidewright-demo-"));
  const port = await freePort();
  const env = {
    ...process.env,
    SLIDEWRIGHT_STATE_DIR: path.join(scratch, "state"),
    SLIDEWRIGHT_DECKS_DIR: path.join(scratch, "decks"),
    SLIDEWRIGHT_DESIGNS_DIR: path.join(scratch, "designs"),
    SLIDEWRIGHT_PORT: String(port),
    LAVISH_AXI_NO_OPEN: "1",
    LAVISH_AXI_TELEMETRY: "0",
  };
  const run = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
  const base = `http://127.0.0.1:${port}`;
  const deck = path.join(scratch, "decks", DECK_NAME);
  /** @type {import("node:child_process").ChildProcess[]} */
  const children = [];
  let browser;
  try {
    mkdirSync(path.dirname(deck), { recursive: true });
    cpSync(SAMPLE, deck, { recursive: true });
    run("deck", "theme", deck);
    run("deck", "review", deck);
    const motionDeck = path.join(scratch, "decks", MOTION_NAME);
    cpSync(MOTION_SAMPLE, motionDeck, { recursive: true });
    // The cycle runs faster here than in the sample, so a whole loop fits in a few seconds.
    const motionHtml = path.join(motionDeck, "deck.html");
    const cycling = readFileSync(motionHtml, "utf8");
    const faster = cycling.replace(/data-play-every="\d+"( data-hold\d+="[\d.]+")*/, 'data-play-every="550"');
    if (faster === cycling) throw new Error("the motion sample has no cycling slide");
    writeFileSync(motionHtml, faster);
    run("deck", "theme", motionDeck);
    run("deck", "add", motionDeck);
    const opened = run(path.join(deck, "deck.review.html"), "--no-open");
    const sessionUrl = /url: "([^"]+\/session\/[^"]+)"/.exec(opened)?.[1];
    if (!sessionUrl) throw new Error(`no session URL in:\n${opened}`);
    const library = await (await fetch(`${base}/api/library`)).json();
    const deckId = library.decks.find((entry) => entry.dir.endsWith(DECK_NAME))?.id;
    if (!deckId) throw new Error("the sample deck is not in the scratch library");
    const motionId = library.decks.find((entry) => entry.dir.endsWith(MOTION_NAME))?.id;
    if (!motionId) throw new Error("the motion sample deck is not in the scratch library");

    browser = await launchBrowser({ env });
    const page = await browser.newPage();
    await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });

    /** @type {{ png: Buffer, delayMs: number }[]} */
    const frames = [];
    const snap = async (delayMs) => {
      frames.push({ png: Buffer.from(await page.screenshot({ type: "png" })), delayMs });
    };
    // A caption pill just under the top bar, so each step says what it shows (the app's own toasts use
    // the bottom of the page).
    const caption = (text, at = "top") =>
      page.evaluate(
        (label, place) => {
          let pill = document.getElementById("sw-demo-caption");
          if (!pill) {
            pill = document.createElement("div");
            pill.id = "sw-demo-caption";
            pill.style.cssText =
              "position:fixed;left:50%;top:68px;transform:translateX(-50%);z-index:2147483647;" +
              "background:rgba(11,32,38,.92);color:#fff;font:600 18px/1.3 system-ui,sans-serif;" +
              "padding:10px 20px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);pointer-events:none";
            document.body.append(pill);
          }
          // "top" sits under the app's top bar, "bottom" along the foot of the page, and "left" in
          // the margin beside a centred dialog.
          const side = place === "left";
          Object.assign(pill.style, {
            top: place === "top" ? "68px" : side ? "120px" : "auto",
            bottom: place === "bottom" ? "22px" : "auto",
            left: side ? "24px" : "50%",
            transform: side ? "none" : "translateX(-50%)",
            maxWidth: side ? "270px" : "none",
            borderRadius: side ? "16px" : "999px",
          });
          pill.textContent = label;
        },
        text,
        at,
      );
    const typeInto = async (selector, text, frame = page) => {
      await frame.click(selector);
      for (let i = 0; i < text.length; i += 4) {
        await frame.type(selector, text.slice(i, i + 4));
        await snap(90);
      }
    };
    const artifact = async () => {
      for (let i = 0; i < 50; i++) {
        const frame = page.frames().find((entry) => entry.url().includes("/artifact/"));
        if (frame && (await frame.$(".slide").catch(() => null))) return frame;
        await sleep(200);
      }
      throw new Error("the review frame never loaded");
    };
    // Scroll a slide (or a slide's toolbar) to just below the caption, so the caption never
    // covers it.
    const showSlide = (frame, selector, offset = 140) =>
      frame.evaluate(
        (target, by) => {
          document.querySelector(target)?.scrollIntoView({ block: "start" });
          window.scrollBy(0, -by);
        },
        selector,
        offset,
      );

    // 1. The library and the New deck dialog.
    await page.goto(base + "/", { waitUntil: "networkidle0" });
    await caption("1  Your decks, in the library");
    await snap(1800);
    await page.click("#newDeck");
    await sleep(300);
    await page.click('input[name="start"][value="prompt"]');
    await caption("2  New deck: from starter slides, a prompt, or an existing deck", "left");
    await typeInto("#newName", "storm-alerts");
    await snap(900);
    await typeInto("#newDeckTitle", "Storm alerts in minutes");
    await typeInto("#newAbout", "How a weather service turns live readings into alerts");
    await snap(1600);
    await page.keyboard.press("Escape");

    // 2. Review: the deck in the Edit page, then a comment on one slide, sent as a round.
    // The agent listens first, as it would after opening the deck for review.
    const poll = spawn(process.execPath, [CLI, "deck", "poll", deck], { env, stdio: "ignore" });
    children.push(poll);
    await page.goto(sessionUrl, { waitUntil: "networkidle0" });
    let frame = await artifact();
    await caption("3  Review every slide in the browser");
    for (const id of TOUR) {
      await showSlide(frame, `[data-slide-id="${id}"]`);
      await sleep(500);
      await snap(1100);
    }
    await showSlide(frame, `[data-slide-id="${EDITED_SLIDE}"]`);
    await sleep(500);
    await caption("4  Comment, then send the round to your agent");
    await snap(1300);
    await typeInto("#chatInput", COMMENT);
    await page.click("#send");
    await snap(1200);
    await new Promise((resolve) => (poll.exitCode !== null ? resolve(null) : poll.once("exit", resolve)));

    // 3. The agent's part: the same commands an agent runs on that round.
    const $ = cheerio.load(readFileSync(path.join(deck, "deck.html"), "utf8"));
    const slide = $(`[data-slide-id="${EDITED_SLIDE}"]`);
    slide.find("h2").first().text(SHORT_TITLE);
    const edit = path.join(scratch, "edit.html");
    writeFileSync(edit, $.html(slide));
    await caption("5  Your agent applies the round, and the slide updates");
    await snap(900);
    run("deck", "apply", deck, "--op", "EDIT", "--slides", EDITED_SLIDE, "--from", edit);
    const reply = spawn(process.execPath, [CLI, "deck", "poll", deck, "--agent-reply", REPLY], {
      env,
      stdio: "ignore",
    });
    children.push(reply);
    for (let i = 0; i < 6; i++) {
      await sleep(400);
      if (i === 2) {
        frame = await artifact();
        await showSlide(frame, `[data-slide-id="${EDITED_SLIDE}"]`);
      }
      await snap(350);
    }
    await snap(1200);

    // 4. Versions of a slide: keep one.
    frame = await artifact();
    const keep = `.ls-slide-tools[data-for="${KEPT_VERSION}"] [data-ls-op="keep-variant"]`;
    await showSlide(frame, `.ls-slide-tools[data-for="${KEPT_VERSION}"]`, 90);
    await sleep(400);
    await caption("6  Compare versions of a slide and keep the best");
    await snap(1100);
    await frame.click(keep);
    await sleep(400);
    await snap(1200);

    // 5. Present.
    await page.goto(`${base}/present/${deckId}/#1`, { waitUntil: "networkidle0" });
    await sleep(600);
    await caption("7  Present full screen, with a presenter view", "bottom");
    await snap(1600);
    for (const number of PRESENTED) {
      await page.keyboard.type(String(number));
      await page.keyboard.press("Enter");
      await sleep(400);
      await caption("7  Present full screen, with a presenter view", "bottom");
      await snap(1400);
    }

    // 6. Slides that move: a build, a scene, a morph and a cycle. Each press is recorded a frame at
    // a time (record.js), so the motion reads the same on any machine. The first key would ask for
    // fullscreen, which in headless Chrome resizes the page and skips a morph.
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(window.Element.prototype, "requestFullscreen", { value: undefined, configurable: true });
    });
    const moving = (text) => caption(`8  Slides that move: ${text}`, "bottom");
    const step = (key, record = true) => playPress(page, key, { fps: MOTION_FPS, capture: record ? snap : null });
    const jumpTo = async (number) => {
      await page.keyboard.type(String(number));
      await page.keyboard.press("Enter");
      await sleep(300);
    };
    await page.goto(`${base}/present/${motionId}/#1`, { waitUntil: "networkidle0" });
    await sleep(500);
    await moving("each part arrives as you explain it");
    await snap(600);
    for (let i = 0; i < 3; i++) {
      await step("ArrowRight");
      await snap(i === 2 ? 700 : 150);
    }
    await jumpTo(2);
    await moving("a scene changes with each step");
    await snap(500);
    for (let i = 0; i < 4; i++) {
      // Steps 2 and 3 are like step 1, so they play unrecorded; step 4 moves rows to the sink.
      await step("ArrowRight", i === 0 || i === 3);
      await snap(i === 3 ? 1000 : 300);
    }
    await jumpTo(3);
    await step("ArrowRight", false);
    await moving("one slide morphs into the next");
    await snap(500);
    await step("ArrowRight");
    await snap(900);
    await jumpTo(5);
    await moving("a cycle plays by itself; A walks it step by step");
    for (let i = 0; i < 7; i++) {
      await sleep(240);
      await snap(300);
    }
    await page.keyboard.press("a");
    await sleep(300);
    await snap(1200);

    // 7. Motion on the Edit page: a slide's build previewed in place, then a slide turned still.
    run("deck", "review", motionDeck);
    const motionOpened = run(path.join(motionDeck, "deck.review.html"), "--no-open");
    const motionSession = /url: "([^"]+\/session\/[^"]+)"/.exec(motionOpened)?.[1];
    if (!motionSession) throw new Error(`no session URL in:\n${motionOpened}`);
    await page.goto(motionSession, { waitUntil: "networkidle0" });
    frame = await artifact();
    const tool = (id, op) => `.ls-slide-tools[data-for="${id}"] [data-ls-op="${op}"]`;
    await showSlide(frame, "#ls-deck-motion", 70);
    await sleep(400);
    // The caption sits at the foot while the deck switch at the top is in view, and moves back up
    // once the app's own toast takes the foot.
    const editMotion = (at) => caption("9  On the Edit page: preview a slide's motion, turn it off or on", at);
    await editMotion("bottom");
    await snap(1200);
    await frame.click(tool(PREVIEWED, "step-prev"));
    await frame.click(tool(PREVIEWED, "step-prev"));
    await sleep(500);
    await snap(1300);
    await frame.click(tool(PREVIEWED, "step-play"));
    for (let i = 0; i < 9; i++) {
      await sleep(380);
      await snap(380);
    }
    await showSlide(frame, `.ls-slide-tools[data-for="${STILLED}"]`, 90);
    await sleep(400);
    await editMotion("top");
    await snap(900);
    await frame.click(`${tool(STILLED, "play")}[data-play="still"]`);
    await sleep(400);
    await snap(1600);

    // 8. Export.
    await page.goto(`${base}/deck/${deckId}/export`, { waitUntil: "networkidle0" });
    await caption("10  Export to PDF, PowerPoint, Google Slides or a GIF", "bottom");
    await snap(1500);
    const exportButton = await page.$$eval("button", (buttons) =>
      buttons.findIndex((button) => /export powerpoint/i.test(button.textContent || "")),
    );
    if (exportButton >= 0) {
      await (await page.$$("button"))[exportButton].click();
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if (
          await page.evaluate(
            () => /pptx/i.test(document.body.innerText) && !/exporting/i.test(document.body.innerText),
          )
        )
          break;
      }
      await sleep(300);
      await caption("10  Export to PDF, PowerPoint, Google Slides or a GIF", "bottom");
      await snap(1800);
    }

    // 9. How to get it.
    await page.setContent(
      `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0f172a;color:#fff;font-family:system-ui,sans-serif">
        <div style="text-align:center">
          <div style="font-size:56px;font-weight:700;margin-bottom:28px">slidewright</div>
          <pre style="display:inline-block;text-align:left;font:20px/1.6 ui-monospace,monospace;background:#1e293b;padding:24px 32px;border-radius:12px;margin:0">cd slidewright
pnpm install && pnpm run install-cli
slidewright setup hooks</pre>
        </div>
      </body>`,
    );
    await snap(2600);

    if (framesDir) {
      mkdirSync(framesDir, { recursive: true });
      frames.forEach((entry, i) => writeFileSync(path.join(framesDir, `${String(i).padStart(3, "0")}.png`), entry.png));
    }
    mkdirSync(path.dirname(out), { recursive: true });
    const gif = encodeGif(frames.map((entry) => ({ image: decodePng(entry.png), delayMs: entry.delayMs })));
    writeFileSync(out, gif);
    const seconds = frames.reduce((sum, entry) => sum + entry.delayMs, 0) / 1000;
    process.stdout.write(
      `Wrote ${path.relative(process.cwd(), out)}: ${frames.length} screenshots, ${seconds.toFixed(1)} s, ${(gif.length / 1e6).toFixed(2)} MB\n`,
    );
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await browser?.close();
    try {
      run("stop");
    } catch {
      // The scratch server may already be gone.
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
  process.exitCode = 1;
});
