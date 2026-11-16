#!/usr/bin/env node
// Times one review round applied the old way (one deck.html, one agent, one comment after another)
// against the split deck (one file per slide, `deck round plan`, four groups in parallel, one
// build). The edits are simulated deterministically: each of the N comments retitles one slide,
// so both ways must end with the same slides, which the script checks.
//
//   node scripts/bench-slide-files.js <deck-folder> [--comments 20] [--groups 4]
//
// The deck folder is copied into a temp folder first and never written. Every command runs as a
// fresh `slidewright deck …` process, the way an agent runs it, with a temp state folder.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as cheerio from "cheerio";

import { deckSlideHashes } from "../slides/src/slide-hash.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "slidewright.js");

const args = process.argv.slice(2);
const source = args.find((arg) => !arg.startsWith("--"));
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(args[at + 1]);
};
if (!source) {
  console.error("Usage: node scripts/bench-slide-files.js <deck-folder> [--comments 20] [--groups 4]");
  process.exit(2);
}
const COMMENTS = flag("comments", 20);
const GROUPS = flag("groups", 4);
const work = mkdtempSync(path.join(tmpdir(), "bench-slide-files-"));
const env = { ...process.env, SLIDEWRIGHT_STATE_DIR: path.join(work, "state"), LAVISH_AXI_TELEMETRY: "0" };
mkdirSync(env.SLIDEWRIGHT_STATE_DIR);

function copyDeck(name) {
  const dir = path.join(work, name);
  mkdirSync(dir);
  cpSync(path.join(source, "deck.html"), path.join(dir, "deck.html"));
  for (const extra of ["fonts", "assets", "theme", "deck.json"]) {
    try {
      cpSync(path.join(source, extra), path.join(dir, extra), { recursive: true });
    } catch {
      // Optional parts of a deck folder.
    }
  }
  return dir;
}

const cli = (...cmd) => execFileSync(process.execPath, [BIN, "deck", ...cmd], { env, encoding: "utf8" });
const cliAsync = (...cmd) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "deck", ...cmd], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(out))));
  });

/** The comment targets: N slides spread evenly over the deck, skipping the cover. */
function targets(count, slides) {
  const out = [];
  for (let k = 0; k < count; k++) out.push(2 + Math.floor((k * (slides - 1)) / count));
  return [...new Set(out)];
}

/**
 * The simulated agent: its revised slide is the slide with " (revised)" on its first heading,
 * returned with its <style> blocks and chart scripts, as the edit contract asks.
 */
function revise(unitHtml) {
  const $ = cheerio.load(unitHtml, null, false);
  const heading = $(".slide").first().find("h1, h2, h3").first();
  if (heading.length) heading.append(" (revised)");
  else $(".slide").first().attr("data-revised", "");
  return $.root()
    .children()
    .toArray()
    .filter((node) => node.name === "style" || node.name === "script" || $(node).hasClass("slide"))
    .map((node) => $.html(node))
    .join("\n");
}

function slideUnit($, element) {
  const styles = [];
  for (let prev = element.prev; prev; prev = prev.prev) {
    if (prev.type === "text" && !prev.data.trim()) continue;
    if (prev.type === "style" || prev.name === "style") styles.unshift($.html(prev));
    else break;
  }
  return revise([...styles, $.html(element)].join("\n"));
}

const time = async (fn) => {
  const start = process.hrtime.bigint();
  const result = await fn();
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, result };
};

// ----- the old way: one deck.html, one comment after another -----
const oldDir = copyDeck("single-file");
const deckBytes = readFileSync(path.join(oldDir, "deck.html")).length;
const slideCount = deckSlideHashes(readFileSync(path.join(oldDir, "deck.html"), "utf8")).length;
const picks = targets(COMMENTS, slideCount);
cli("review", oldDir);
let oldRead = 0;
let oldWritten = 0;
const old = await time(async () => {
  for (const n of picks) {
    const context = cli("prompt", "edit", oldDir, "--op", "EDIT", "--slides", String(n));
    oldRead += Buffer.byteLength(context);
    const $ = cheerio.load(readFileSync(path.join(oldDir, "deck.html"), "utf8"));
    const unit = slideUnit($, $(".slide").toArray()[n - 1]);
    const from = path.join(work, `old-${n}.html`);
    writeFileSync(from, unit);
    oldWritten += Buffer.byteLength(unit);
    cli("apply", oldDir, "--op", "EDIT", "--slides", String(n), "--from", from);
  }
});

// ----- the new way: split, plan, four groups in parallel, one build -----
const newDir = copyDeck("split");
const split = await time(async () => cli("split", newDir));
cli("build", newDir);
const order = JSON.parse(readFileSync(path.join(newDir, "deck.json"), "utf8")).slides.map((entry) => entry.id);
mkdirSync(path.join(newDir, ".rounds"), { recursive: true });
writeFileSync(
  path.join(newDir, ".rounds", "0001.json"),
  JSON.stringify({
    round: "0001",
    state: "delivered",
    slide_ids: order,
    prompts: picks.map((n) => ({
      prompt: "Make the title say what the slide proves",
      selector: `#slide-${n} h2`,
      slide: { id: `slide-${n}`, index: n, slide_id: order[n - 1] },
    })),
  }),
);
let newRead = 0;
let newWritten = 0;
const plan = await time(async () => cli("round", "plan", newDir, "1", "--groups", String(GROUPS)));
const planned = JSON.parse(readFileSync(path.join(newDir, ".rounds", "0001.plan", "plan.json"), "utf8"));
const fanout = await time(() =>
  Promise.all(
    planned.groups.map(async (group) => {
      newRead += readFileSync(group.pack).length;
      for (const slide of group.slides) {
        const unit = revise(readFileSync(path.join(newDir, slide.file), "utf8"));
        const from = path.join(work, `new-${slide.id}.html`);
        writeFileSync(from, unit);
        newWritten += Buffer.byteLength(unit);
        await cliAsync(
          "apply",
          newDir,
          "--op",
          "EDIT",
          "--slides",
          slide.id,
          "--base",
          slide.base,
          "--no-build",
          "--no-snapshot",
          "--from",
          from,
        );
      }
    }),
  ),
);
const finish = await time(async () => {
  cli("round", "check", newDir, "1");
  cli("build", newDir);
});

// Both ways must produce the same slides.
const hashesOf = (dir) => deckSlideHashes(readFileSync(path.join(dir, "deck.html"), "utf8")).map((slide) => slide.hash);
const same = JSON.stringify(hashesOf(oldDir)) === JSON.stringify(hashesOf(newDir));

const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;
const s = (ms) => `${(ms / 1000).toFixed(2)} s`;
const report = {
  deck: source,
  slides: slideCount,
  deck_html: kb(deckBytes),
  comments: picks.length,
  groups: planned.groups.length,
  old_way: {
    tool_time: s(old.ms),
    per_comment: s(old.ms / picks.length),
    agent_reads: kb(oldRead),
    agent_writes: kb(oldWritten),
    deck_html_rewrites: picks.length,
  },
  split_way: {
    split_once: s(split.ms),
    plan: s(plan.ms),
    parallel_edits: s(fanout.ms),
    check_and_build: s(finish.ms),
    tool_time: s(plan.ms + fanout.ms + finish.ms),
    agent_reads: kb(newRead),
    agent_writes: kb(newWritten),
    deck_html_rewrites: 1,
  },
  same_result: same,
  work,
};
console.log(JSON.stringify(report, null, 2));
if (!same) process.exitCode = 1;
