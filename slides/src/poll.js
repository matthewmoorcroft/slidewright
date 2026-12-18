// A durable wrapper around `slidewright poll` for a deck's review loop.
//
// Lavish keeps queued feedback safe on its side, but once a poll response is written the batch
// counts as delivered: if the agent's poll process dies before the agent reads it, the round is
// gone, and nothing notices a poll that died while waiting. This wrapper closes both gaps:
//
// - The poll runs as a child whose stdout is a file in <deck>/.rounds/, so the raw response
//   reaches disk before anything else happens, even if this process is killed.
// - Each capture becomes a numbered round: NNNN.toon (the raw bytes), NNNN.json (parsed with the
//   TOON decoder, which reads both the tabular and the list form) and NNNN/ (attachments copied
//   out of Lavish's 7-day store). Round numbers only grow; nothing is overwritten.
// - A round stays "saved" until it is printed and "delivered" until the agent acknowledges it
//   with --agent-reply, --agent-reply-file or --ack. Every run first recovers orphaned captures
//   and hands over the oldest unacknowledged round, so a round is never dropped.
// - Transient exits (a killed child, a server error while Lavish restarts) re-arm the poll with
//   backoff. A replaced listener, an ended session and a closed review window stop it.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { decode } from "@toon-format/toon";
import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { describeDirectEdit, isDirectEdit } from "./apply-ops.js";
import { parseArgs } from "./args.js";
import { DECK_HTML, ROUNDS_DIR, deckDirFor, readDeckConfig } from "./deck-config.js";
import { packageRoot } from "./design-packs.js";
import { APP_NAME, CLI_BIN, DECK_COMMAND } from "./identity.js";
import { mapAnnotation, mapSlideId, rebaseSelector } from "./map-annotation.js";
import { firstDraftStep, importFollowupStep, takeImportFollowup } from "./new-deck.js";
import { reviewPathFor } from "./review.js";
import { SLIDES_DIR, isSplitDeck } from "./slide-files.js";
import { summarizeRound, takeSnapshot } from "./snapshots.js";

export { ROUNDS_DIR };
const ROUND_RE = /^(\d{4,})\.toon$/;
const CAPTURE_RE = /^\.capture-(.+)\.toon$/;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const MAX_TRANSIENT_FAILURES = 20;
const STOP_CODES = new Map([
  ["LISTENER_REPLACED", "listener_replaced"],
  ["LISTENER_ACTIVE", "listener_active"],
  ["NOT_FOUND", "no_session"],
  ["VALIDATION_ERROR", "invalid"],
]);

/** The `prompts[N]` count a capture declares, in either TOON form. */
export function declaredPromptCount(text) {
  const match = /^prompts\[(\d+)\](?:\{[^}]*\})?:\s*$/m.exec(text);
  return match ? Number(match[1]) : 0;
}

/**
 * Decode one raw poll capture. Never throws: a capture the decoder cannot read comes back with
 * `parseError`, and `complete` is true only when every declared prompt was read.
 * @param {string} text
 */
export function parsePollCapture(text) {
  const declared = declaredPromptCount(text);
  /** @type {any} */
  let value = null;
  let parseError = null;
  try {
    value = decode(text);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }
  const prompts = Array.isArray(value?.prompts) ? value.prompts : [];
  return { value, declared, prompts, complete: !parseError && prompts.length === declared, parseError };
}

/** A running poll we own: alive, and its command line is a Lavish poll of this file. */
export function defaultIsPollAlive(pid, file) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code !== "EPERM") return false;
  }
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  const command = ps.status === 0 ? ps.stdout : "";
  return command.includes(" poll ") && command.includes(file);
}

/** The CLI entry to run the child poll with: the one this process was started from, when it is ours. */
function cliEntry() {
  const invoked = process.argv[1];
  try {
    if (invoked && ["cli.mjs", "slidewright.js"].includes(path.basename(realpathSync(invoked)))) return invoked;
  } catch {
    // Fall through to the installation's own entry.
  }
  const root = packageRoot();
  const source = path.join(root, "bin", "slidewright.js");
  return existsSync(source) ? source : path.join(root, "dist", "cli.mjs");
}

/** Run `slidewright poll` with stdout going straight to the capture file. */
export function defaultSpawnPoll(args, captureFd) {
  const child = spawn(process.execPath, [cliEntry(), "poll", ...args], {
    stdio: ["ignore", captureFd, "inherit"],
    env: process.env,
  });
  return {
    pid: child.pid,
    kill: (signal) => child.kill(signal),
    done: new Promise((resolve) => {
      child.once("error", () => resolve({ code: 1, signal: null }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }),
  };
}

function writeJsonAtomic(file, value) {
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

function roundNumbers(dir) {
  return readdirSync(dir)
    .map((name) => ROUND_RE.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b);
}

function roundName(n) {
  return String(n).padStart(4, "0");
}

/** Move a capture to the next free round number without ever replacing an existing round. */
function claimRound(dir, capturePath) {
  for (let n = (roundNumbers(dir).at(-1) ?? 0) + 1; ; n++) {
    const target = path.join(dir, `${roundName(n)}.toon`);
    try {
      linkSync(capturePath, target);
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      throw error;
    }
    unlinkSync(capturePath);
    return roundName(n);
  }
}

function copyAttachments(dir, round, prompts) {
  const into = path.join(dir, round);
  return prompts.map((prompt) => {
    const attachments = Array.isArray(prompt?.attachments) ? prompt.attachments : [];
    return attachments.map((attachment) => {
      const source = typeof attachment?.path === "string" ? attachment.path : "";
      if (!source) return { ...attachment, local_path: null, copy_error: "no path" };
      mkdirSync(into, { recursive: true });
      let target = path.join(into, path.basename(attachment.name || source));
      if (existsSync(target)) target = path.join(into, `${attachment.id || Date.now()}-${path.basename(source)}`);
      try {
        copyFileSync(source, target);
        return { ...attachment, local_path: target };
      } catch (error) {
        return { ...attachment, local_path: null, copy_error: error?.code || String(error) };
      }
    });
  });
}

// A comment names its slide by data-slide-id when it was made inside one (the SDK's
// slideTargetOf), so it follows the slide wherever the Edit page moved it, and a comment on a
// slide deleted there says so instead of landing on whatever took its place.
function placePrompt(reviewHtml, prompt) {
  const slideId = prompt?.target?.slide_id;
  if (reviewHtml && typeof slideId === "string" && /^[0-9a-f]{8}$/.test(slideId)) {
    const found = mapSlideId(reviewHtml, slideId, prompt.target.part);
    if (!found) return { slide: { slide_id: slideId, deleted: true } };
    const selector = typeof prompt.selector === "string" ? rebaseSelector(prompt.selector, found.dom) : prompt.selector;
    return { slide: found.slide, ...(selector !== prompt.selector ? { selector } : {}) };
  }
  if (!reviewHtml || typeof prompt?.selector !== "string" || !prompt.selector) return { slide: null };
  const mapped = mapAnnotation(reviewHtml, prompt.selector);
  return { slide: mapped.unmapped ? null : mapped };
}

function reviewedSlideIds(reviewHtml) {
  const $ = cheerio.load(reviewHtml);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element) => $(element).attr("data-slide-id") ?? null);
}

/** Turn a feedback capture into a saved round: raw file, parsed JSON, attachments, slide mapping. */
function saveRound(dir, capturePath, parsed, { file, now, log }) {
  const round = claimRound(dir, capturePath);
  const reviewHtml = file && existsSync(file) ? readFileSync(file, "utf8") : "";
  const attachments = copyAttachments(dir, round, parsed.prompts);
  const prompts = parsed.prompts.map((prompt, i) => ({
    ...prompt,
    ...(attachments[i].length ? { attachments: attachments[i] } : {}),
    ...placePrompt(reviewHtml, prompt),
  }));
  // The first round after a PowerPoint import carries what did not carry over (new-deck.js).
  let followup = null;
  try {
    followup = takeImportFollowup(path.dirname(dir));
  } catch (error) {
    log(`[deck poll] could not read the import notes: ${error instanceof Error ? error.message : String(error)}`);
  }
  const record = {
    round,
    received_at: now().toISOString(),
    // The slide ids in the order the reviewer saw them, so a number in a comment ("slides 71 to
    // 74", an add bar after slide 12) still names the right slide after the deck changes.
    ...(reviewHtml ? { slide_ids: reviewedSlideIds(reviewHtml) } : {}),
    state: "saved",
    file,
    raw: path.join(dir, `${round}.toon`),
    declared: parsed.declared,
    received: prompts.length,
    complete: parsed.complete,
    ...(parsed.parseError ? { parse_error: parsed.parseError } : {}),
    session: parsed.value?.session ?? null,
    prompts,
    artifact_failures: Array.isArray(parsed.value?.artifact_failures) ? parsed.value.artifact_failures : [],
    next_step: typeof parsed.value?.next_step === "string" ? parsed.value.next_step : "",
    ...(followup ? { import_followup: followup } : {}),
  };
  writeJsonAtomic(path.join(dir, `${round}.json`), record);
  return snapshotBeforeRound(dir, record, { now, log });
}

/**
 * Snapshot the deck before the agent applies a round (docs/versioning.md). The round is already on
 * disk, so a failed snapshot is reported on the round and never holds the round back.
 */
function snapshotBeforeRound(dir, record, { now, log }) {
  const deckDir = path.dirname(dir);
  if (!existsSync(path.join(deckDir, DECK_HTML))) return record;
  let result;
  try {
    const taken = takeSnapshot(deckDir, {
      trigger: "round",
      round: record.round,
      summary: summarizeRound(record),
      skipIfUnchanged: true,
      now,
    });
    result = { ...record, snapshot: taken.skipped ? taken.unchanged_since : taken.id };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`[deck poll] could not snapshot the deck before round ${record.round}: ${message}`);
    result = { ...record, snapshot: null, snapshot_error: message };
  }
  writeJsonAtomic(path.join(dir, `${record.round}.json`), result);
  return result;
}

/**
 * The round the agent is working on now, or null: a round saved or delivered and not yet replied
 * to. The Edit page's instant edits wait for it (instant-edits.js).
 * @param {string} deckDir
 */
export function pendingRound(deckDir) {
  const dir = path.join(deckDir, ROUNDS_DIR);
  if (!existsSync(dir)) return null;
  const entry = readRounds(dir).find(({ record }) => record.state === "saved" || record.state === "delivered");
  return entry ? entry.record : null;
}

function readRounds(dir) {
  return roundNumbers(dir)
    .map((n) => path.join(dir, `${roundName(n)}.json`))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, record: JSON.parse(readFileSync(file, "utf8")) }));
}

function setState(entry, state, now) {
  const record = { ...entry.record, state, [`${state}_at`]: now().toISOString() };
  writeJsonAtomic(entry.file, record);
  return record;
}

/** What a capture means for the loop. */
function classify(text, parsed) {
  if (!text.trim()) return { kind: "transient", reason: "the poll exited without a response" };
  const value = parsed.value;
  if (value && typeof value.error === "string") {
    const stop = STOP_CODES.get(value.code);
    return stop
      ? { kind: "stop", status: stop, message: value.error, help: value.help }
      : { kind: "transient", reason: `${value.code || "error"}: ${value.error}` };
  }
  const status = value?.session?.status;
  if (status === "feedback" || (parsed.parseError && parsed.declared > 0)) return { kind: "round" };
  if (status === "ended" || status === "browser_disconnected" || status === "waiting") {
    return { kind: "stop", status, next: value?.next_step || "" };
  }
  if (parsed.parseError) return { kind: "round" };
  return { kind: "transient", reason: `unexpected poll output (${status || "no status"})` };
}

function roundOutput(record, { deckDir, redelivered }) {
  const bySlide = new Map();
  for (const prompt of record.prompts) {
    const key = prompt.slide?.id ?? (prompt.slide?.addAfter ? `add after ${prompt.slide.addAfter}` : "unanchored");
    bySlide.set(key, (bySlide.get(key) ?? 0) + 1);
  }
  // Direct edits (slide toolbar operations and in-place text edits) are applied by code, not the
  // model, so they are listed apart, grouped by slide, and left out of `prompts`.
  const numbered = record.prompts.map((prompt, i) => ({ n: i + 1, prompt }));
  const direct = numbered.filter(({ prompt }) => isDirectEdit(prompt));
  /** @type {Map<string, { slide_id: string, slide: number | null, edits: Array<Record<string, unknown>> }>} */
  const directBySlide = new Map();
  for (const { n, prompt } of direct) {
    const slideId = String(prompt.target.slide_id ?? "");
    if (!directBySlide.has(slideId)) {
      const shown = Number(prompt.target.slide_number ?? prompt.slide?.index);
      directBySlide.set(slideId, { slide_id: slideId, slide: Number.isFinite(shown) ? shown : null, edits: [] });
    }
    directBySlide.get(slideId)?.edits.push({ n, type: prompt.target.type, edit: describeDirectEdit(prompt.target) });
  }
  const applyOps = `${DECK_COMMAND} apply-ops ${deckDir} ${record.round}`;
  const directFirst = !direct.length
    ? ""
    : record.direct_edits_applied
      ? `The ${direct.length} direct edit(s) were already applied at ${record.direct_edits_applied.at}. `
      : `Run \`${applyOps}\` first: it applies the ${direct.length} direct edit(s) (slide operations and text edits) without the model, verifies every other slide is unchanged, and lists what is left. `;
  const ended = Boolean(record.session?.session_ended);
  const reply = `Then run \`${DECK_COMMAND} poll ${deckDir} --agent-reply "<what changed>"\` (or --agent-reply-file <path>) to reply on the board and wait for the next round.`;
  // A deck from the New deck dialog's "From a prompt" waits for its first draft (new-deck.js).
  let draft = "";
  try {
    draft = firstDraftStep(deckDir, readDeckConfig(deckDir).config);
  } catch {
    // An unreadable deck.json is reported by the commands that need it.
  }
  const imported = importFollowupStep(deckDir, record.import_followup);
  if (imported) draft = draft ? `${imported} ${draft}` : imported;
  const gone = numbered.filter(({ prompt }) => prompt.slide?.deleted);
  let flag = "";
  if (gone.length) {
    const ns = gone.map(({ n }) => n);
    const ids = [...new Set(gone.map(({ prompt }) => prompt.slide.slide_id))].join(", ");
    const which =
      ns.length === 1 ? `Comment ${ns[0]} is on a slide that was` : `Comments ${ns.join(", ")} are on slides that were`;
    flag = `${which} deleted (${ids}) on the Edit page before the round was sent: ask the reviewer what they want, and bring a slide back only if asked (\`${DECK_COMMAND} snapshots ${deckDir}\`, then \`${DECK_COMMAND} restore\`). `;
  }
  const next =
    flag +
    (ended
      ? `${directFirst}${draft ? `${draft} ` : ""}${record.next_step} The session has ended: apply this round, then run \`${DECK_COMMAND} poll ${deckDir} --ack\` (it marks the round handled and returns at once, so the reviewer's Edit-page changes are not refused when they reopen the deck), and stop polling.`
      : draft
        ? `${directFirst}${draft} ${reply}`
        : direct.length && direct.length === numbered.length
          ? `${directFirst}Nothing else in this round needs the model. ${reply}`
          : isSplitDeck(deckDir)
            ? `${directFirst}Apply the ${direct.length ? "remaining prompts" : "round"} to the slide files in ${path.join(deckDir, SLIDES_DIR)}/ (\`${DECK_COMMAND} prompt edit\` and \`${DECK_COMMAND} apply\` for targeted slide edits). For a large round, \`${DECK_COMMAND} round plan ${deckDir} ${record.round}\` splits it into disjoint slide groups for parallel sub-agents. Then \`${DECK_COMMAND} review ${deckDir}\`. ${reply}`
            : `${directFirst}Apply the ${direct.length ? "remaining prompts" : "round"} to ${path.join(deckDir, DECK_HTML)} (\`${DECK_COMMAND} prompt edit\` and \`${DECK_COMMAND} apply\` for targeted slide edits), then \`${DECK_COMMAND} review ${deckDir}\`. ${reply}`);
  return {
    round: record.round,
    status: "feedback",
    redelivered,
    ...(redelivered
      ? {
          warning: `Round ${record.round} was delivered at ${record.delivered_at} and never acknowledged. Check deck.html before applying it again; pass --ack once it is handled.`,
        }
      : {}),
    ...(record.snapshot ? { snapshot: record.snapshot } : {}),
    ...(record.snapshot_error ? { snapshot_error: record.snapshot_error } : {}),
    complete: record.complete,
    declared: record.declared,
    received: record.received,
    ...(record.parse_error ? { parse_error: record.parse_error } : {}),
    raw: record.raw,
    json: record.raw.replace(/\.toon$/, ".json"),
    by_slide: [...bySlide.entries()].map(([slide, prompts]) => ({ slide, prompts })),
    ...(direct.length
      ? {
          direct_edits: {
            count: direct.length,
            apply: applyOps,
            ...(record.direct_edits_applied ? { applied_at: record.direct_edits_applied.at } : {}),
            by_slide: [...directBySlide.values()],
          },
        }
      : {}),
    prompts: numbered
      .filter(({ prompt }) => !isDirectEdit(prompt))
      .map(({ n, prompt }) => ({
        n,
        slide: prompt.slide ?? null,
        prompt: prompt.prompt ?? "",
        selector: prompt.selector ?? "",
        text: prompt.text ?? "",
        ...(prompt.tag ? { tag: prompt.tag } : {}),
        ...(prompt.target ? { target: prompt.target } : {}),
        ...(prompt.attachments ? { attachments: prompt.attachments.map((a) => a.local_path ?? a.path) } : {}),
      })),
    ...(record.artifact_failures.length ? { artifact_failures: record.artifact_failures } : {}),
    next_step: record.complete
      ? next
      : `Round ${record.round} is incomplete (${record.received} of ${record.declared} prompts read). Read the raw capture at ${record.raw} before applying. ${next}`,
  };
}

/**
 * Promote or discard captures left by earlier runs. Returns whether an earlier run's poll is still
 * listening (then this run takes it over rather than failing with LISTENER_ACTIVE).
 */
function recoverCaptures(dir, { file, isPollAlive, now, log }) {
  let liveOrphan = false;
  for (const name of readdirSync(dir)) {
    const match = CAPTURE_RE.exec(name);
    if (!match) continue;
    const capturePath = path.join(dir, name);
    const metaPath = path.join(dir, `.capture-${match[1]}.json`);
    const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
    if (meta.child_pid && isPollAlive(meta.child_pid, meta.file || file)) {
      liveOrphan = true;
      continue;
    }
    const text = readFileSync(capturePath, "utf8");
    const parsed = parsePollCapture(text);
    if (classify(text, parsed).kind === "round") {
      const record = saveRound(dir, capturePath, parsed, { file: meta.file || file, now, log });
      log(`[deck poll] recovered round ${record.round} from an interrupted poll`);
    } else {
      rmSync(capturePath, { force: true });
    }
    rmSync(metaPath, { force: true });
  }
  return liveOrphan;
}

/**
 * @param {{
 *   deckDir: string, file?: string, owner?: string, takeover?: boolean, agentReply?: string,
 *   agentReplyFile?: string, ack?: boolean, timeoutMs?: string,
 *   spawnPoll?: (args: string[], captureFd: number) => { pid?: number, kill: (signal?: NodeJS.Signals) => unknown, done: Promise<{ code: number | null, signal: NodeJS.Signals | null }> },
 *   sleep?: (ms: number) => Promise<void>,
 *   isPollAlive?: (pid: number, file: string) => boolean, now?: () => Date, log?: (line: string) => void,
 * }} options
 */
export async function runDurablePoll({
  deckDir,
  file,
  owner,
  takeover = false,
  agentReply,
  agentReplyFile,
  ack = false,
  timeoutMs,
  spawnPoll = defaultSpawnPoll,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isPollAlive = defaultIsPollAlive,
  now = () => new Date(),
  log = (line) => process.stderr.write(`${line}\n`),
}) {
  const dir = path.join(deckDir, ROUNDS_DIR);
  mkdirSync(dir, { recursive: true });
  const review = reviewPathFor(path.join(deckDir, DECK_HTML));
  const target = file || (existsSync(review) ? review : path.join(deckDir, DECK_HTML));
  const replying = Boolean(agentReply || agentReplyFile);

  const liveOrphan = recoverCaptures(dir, { file: target, isPollAlive, now, log });
  if (replying || ack) {
    for (const entry of readRounds(dir)) if (entry.record.state === "delivered") setState(entry, "replied", now);
  }
  const pending = readRounds(dir).find((entry) => entry.record.state === "saved" || entry.record.state === "delivered");
  if (pending) {
    const redelivered = pending.record.state === "delivered";
    /** @type {Record<string, any>} */
    const output = roundOutput(pending.record, { deckDir, redelivered });
    setState(pending, "delivered", now);
    if (replying) {
      output.reply_posted = false;
      output.next_step = `Your reply was not posted because round ${pending.record.round} was still waiting for you. ${output.next_step}`;
    }
    return output;
  }

  // A bare poll is the agent's own waiting round, so the review shows the agent listening. An
  // owner label marks a supervisor listening on someone else's behalf, which the review shows as
  // an external listener at work; only a caller that names one passes it.
  const baseArgs = [target, ...(owner ? ["--owner", owner] : [])];
  if (timeoutMs) baseArgs.push("--timeout-ms", timeoutMs);
  let replyArgs = agentReply
    ? ["--agent-reply", agentReply]
    : agentReplyFile
      ? ["--agent-reply-file", agentReplyFile]
      : [];
  let failures = 0;
  // Set when a reply went out on an attempt that then exited silently: it was most likely shown,
  // but it cannot be confirmed, so the output says so rather than posting it twice.
  let replyUnconfirmed = false;
  log(
    `[deck poll] Capturing each response under ${dir} before it is read. If this is interrupted, re-run \`${DECK_COMMAND} poll ${deckDir}\`; nothing is lost.`,
  );
  for (;;) {
    const id = `${now().toISOString().replace(/[-:.]/g, "")}-${process.pid}`;
    const capturePath = path.join(dir, `.capture-${id}.toon`);
    const metaPath = path.join(dir, `.capture-${id}.json`);
    const fd = openSync(capturePath, "w");
    const args = [...baseArgs, ...(takeover || liveOrphan ? ["--takeover"] : []), ...replyArgs];
    const child = spawnPoll(args, fd);
    closeSync(fd);
    writeJsonAtomic(metaPath, {
      wrapper_pid: process.pid,
      child_pid: child.pid,
      file: target,
      started_at: now().toISOString(),
    });
    const forward = (signal) => child.kill(signal);
    process.once("SIGINT", forward);
    process.once("SIGTERM", forward);
    let result;
    try {
      result = await child.done;
    } finally {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    }

    const text = existsSync(capturePath) && statSync(capturePath).size > 0 ? readFileSync(capturePath, "utf8") : "";
    const parsed = parsePollCapture(text);
    const verdict = classify(text, parsed);
    if (verdict.kind === "round") {
      const record = saveRound(dir, capturePath, parsed, { file: target, now, log });
      rmSync(metaPath, { force: true });
      /** @type {Record<string, any>} */
      const output = roundOutput(record, { deckDir, redelivered: false });
      setState({ file: path.join(dir, `${record.round}.json`), record }, "delivered", now);
      if (replyUnconfirmed) output.reply_posted = "unconfirmed";
      return output;
    }
    rmSync(capturePath, { force: true });
    rmSync(metaPath, { force: true });
    if (verdict.kind === "stop") {
      if (verdict.status === "listener_active") {
        return {
          status: verdict.status,
          message: verdict.message,
          next_step: `Another poll is listening on ${target}. If it is yours and alive, leave it; otherwise re-run with --takeover.`,
        };
      }
      return {
        status: verdict.status,
        ...(verdict.message ? { message: verdict.message } : {}),
        next_step: verdict.next || (verdict.help ? [].concat(verdict.help).join(" ") : ""),
      };
    }
    if (result.signal === "SIGINT" || result.signal === "SIGTERM") {
      process.exitCode = result.signal === "SIGINT" ? 130 : 143;
      return {
        status: "interrupted",
        next_step: `The poll was interrupted before feedback arrived. Re-run \`${DECK_COMMAND} poll ${deckDir}\`; feedback stays queued.`,
      };
    }
    failures++;
    if (failures >= MAX_TRANSIENT_FAILURES) {
      throw new AxiError(`The poll failed ${failures} times in a row (${verdict.reason})`, "SERVER_ERROR", [
        `Feedback stays queued in ${APP_NAME}. Check the review server with \`${CLI_BIN}\`, then re-run \`${DECK_COMMAND} poll ${deckDir}\``,
      ]);
    }
    // A clean error report means the request never reached a listening server, so the reply was
    // not shown and is sent again; after a silent exit it may have been, so it is not.
    if (!text.trim() && replyArgs.length) {
      replyArgs = [];
      replyUnconfirmed = true;
    }
    const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
    log(`[deck poll] ${verdict.reason}; polling again in ${Math.round(delay / 1000)}s`);
    await sleep(delay);
  }
}

/**
 * The notes typed on the local Edit page of a deck the app holds, as a function for the hosted
 * poll: it returns the next round of them, or null when none is queued. It only looks: the child
 * poll never starts or replaces a local server, and any failure counts as no notes. `ack` marks
 * the round the agent already read as handled on its first call.
 * @param {string} deckDir
 * @param {{ ack?: boolean, spawnPoll?: typeof defaultSpawnPoll }} options
 */
export function localNotesOf(deckDir, { ack = false, spawnPoll = defaultSpawnPoll } = {}) {
  let acknowledge = ack;
  return async () => {
    if (!existsSync(reviewPathFor(path.join(deckDir, DECK_HTML)))) return null;
    let round;
    try {
      round = await runDurablePoll({
        deckDir,
        timeoutMs: "0",
        ack: acknowledge,
        spawnPoll: (args, fd) => spawnPoll([...args, "--no-start"], fd),
        // Throwing ends the durable poll's retry loop at its first failure, which would otherwise
        // back off for minutes before giving up.
        sleep: async () => {
          throw new Error("no local notes");
        },
        log: () => {},
      });
    } catch {
      return null;
    }
    acknowledge = false;
    return round.status === "feedback" ? hostedNotesOf(round) : null;
  };
}

/**
 * A local round as the hosted poll hands it over: what was typed, without the local round's own
 * instructions, which point at the local folder and at replies a hosted deck refuses.
 */
function hostedNotesOf(round) {
  return {
    round: round.round,
    redelivered: round.redelivered,
    complete: round.complete,
    prompts: round.prompts,
    ...(round.direct_edits
      ? { direct_edits: { count: round.direct_edits.count, by_slide: round.direct_edits.by_slide } }
      : {}),
    ...(round.artifact_failures ? { artifact_failures: round.artifact_failures } : {}),
  };
}

export async function runPoll(args) {
  const { positional, flags, switches } = parseArgs(args, {
    values: ["owner", "agent-reply", "agent-reply-file", "timeout-ms"],
    booleans: ["takeover", "ack", "all"],
  });
  if (flags["agent-reply"] && flags["agent-reply-file"]) {
    throw new AxiError("Pass --agent-reply or --agent-reply-file, not both", "VALIDATION_ERROR");
  }
  let agentReply = flags["agent-reply"];
  let agentReplyFile = flags["agent-reply-file"];
  if (agentReplyFile === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    agentReply = Buffer.concat(chunks).toString("utf8");
    agentReplyFile = undefined;
  }
  const target = positional[0] ?? ".";
  const deckDir = deckDirFor(target);
  // A deck the app holds takes its comments from the app, and also hands over the notes typed on
  // its local Edit page, which stay with this agent.
  if (readDeckConfig(deckDir).config.hosted) {
    if (agentReply || agentReplyFile) {
      throw new AxiError(
        "A hosted deck has no round to reply to: answer a comment with the app's reply and resolve_comment tools",
        "VALIDATION_ERROR",
      );
    }
    const localNotes = localNotesOf(deckDir, { ack: Boolean(switches.ack) });
    if (switches.ack) {
      // The pass that acknowledges can capture a newer round; it is handed over, never dropped.
      const notes = await localNotes();
      return {
        deck: deckDir,
        status: notes ? "comments" : "acknowledged",
        ...(notes
          ? {
              local_notes: notes,
              next_step: `local_notes arrived while acknowledging. They went only to you, never to the app: make the changes they ask for through the app's apply_ops or write_slide, then run \`${DECK_COMMAND} poll ${deckDir} --ack\` again.`,
            }
          : {}),
      };
    }
    return (await import("./hosted/publish.js")).runHostedPoll(
      deckDir,
      { ...flags, all: switches.all },
      { localNotes },
    );
  }
  return runDurablePoll({
    deckDir,
    file: target.endsWith(".html") ? path.resolve(target) : undefined,
    owner: flags.owner,
    takeover: Boolean(switches.takeover),
    agentReply,
    agentReplyFile,
    ack: Boolean(switches.ack),
    timeoutMs: flags["timeout-ms"],
  });
}
