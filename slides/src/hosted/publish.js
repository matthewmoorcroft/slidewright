// `deck hosted`: a deck is either local (deck.json has no `hosted` field: this folder is its
// source) or in the app (`hosted: { url, id }`), whose newest version is the deck.
//
//   publish   put a local deck in the app (deck.html, deck.json, theme/ and the files its slides
//             use): the only way in. The app becomes the source, and the deck changes only
//             through the app. `adopt` is another name for it
//   pull      bring this folder to the newest hosted version. The folder is a working copy: for
//             checks and exports, and for reading slides while an agent edits through MCP
//   poll      (`deck poll` on a deck in the app) wait for comments nobody has taken up
//   decks, who, share, unshare, remove   find a deck and manage who has access
//
// Everything goes over HTTPS with the person's own bearer token.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "../args.js";
import { DECK_FILE, DECK_HTML, EXPORTS_DIR, ROUNDS_DIR, SNAPSHOTS_DIR, readDeckConfig } from "../deck-config.js";
import { DECK_COMMAND, HOSTED_TOKEN_COMMAND_ENV, HOSTED_URL_ENV } from "../identity.js";
import { buildSplitDeck, isSplitDeck, readDeckSource, slidesDirFor } from "../slide-files.js";
import { runSplit } from "../split-commands.js";
import { stampSlideIds } from "../slide-ids.js";
import { takeSnapshot } from "../snapshots.js";
import { editDeckJson } from "../rules-commands.js";
import { DECK_ID_PATTERN, PUBLISH_LIMITS } from "./deck-store.js";
import { authorizationHeaderJson, mcpSetupText } from "./mcp-setup.js";
import { parseGrant, parseOpenLevel, parsePrincipal } from "./permissions.js";

// Never published: the deck's history, review state, exports, its per-slide source (deck.html is
// built from it), review and present builds, and linked materials, which stay with the author.
const KEPT_LOCAL = new Set([SNAPSHOTS_DIR, ROUNDS_DIR, ".locks", EXPORTS_DIR, "slides", "materials"]);
const KEPT_LOCAL_FILES = new Set(["deck.review.html", "deck.present.html"]);

/** The deck folder for a deck argument (the folder or a file in it). */
function deckDirFor(target) {
  const resolved = path.resolve(target ?? ".");
  const dir = existsSync(resolved) && lstatSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  if (!existsSync(path.join(dir, DECK_HTML))) {
    throw new AxiError(`No ${DECK_HTML} in ${dir}`, "NOT_FOUND", [`Create a deck with \`${DECK_COMMAND} new <dir>\``]);
  }
  return realpathSync(dir);
}

/** The deck's hosted id: its folder name plus a short hash of where it lives, stable per folder. */
export function hostedDeckId(deckDir) {
  const slug =
    path
      .basename(deckDir)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "deck";
  return `${slug}-${createHash("sha256").update(deckDir).digest("hex").slice(0, 8)}`;
}

/**
 * The files a publish uploads, relative to the deck folder, in a stable order. Symbolic links and
 * hidden files are skipped, so nothing outside the folder is ever read.
 * @returns {{ files: { path: string, bytes: Buffer }[], skipped: string[] }}
 */
export function collectDeckFiles(deckDir) {
  const files = [];
  const skipped = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const full = path.join(dir, name);
      const stat = lstatSync(full);
      if (name.startsWith(".") || stat.isSymbolicLink()) continue;
      if (!prefix && (KEPT_LOCAL.has(name) || KEPT_LOCAL_FILES.has(name))) {
        if (name === "materials") skipped.push(relative);
        continue;
      }
      if (stat.isDirectory()) walk(full, relative);
      else if (stat.isFile()) files.push({ path: relative, bytes: readFileSync(full) });
    }
  };
  walk(deckDir, "");
  const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
  if (files.length > PUBLISH_LIMITS.maxFiles || total > PUBLISH_LIMITS.maxBytes) {
    throw new AxiError(
      `The deck is ${files.length} files and ${total} bytes; a publish is at most ${PUBLISH_LIMITS.maxFiles} files and ${PUBLISH_LIMITS.maxBytes} bytes`,
      "VALIDATION_ERROR",
    );
  }
  return { files, skipped };
}

/** Run the token command and return the token it prints (raw text, or JSON with access_token). */
export function tokenFromCommand(command, { run = spawnSync } = {}) {
  if (!command) {
    throw new AxiError("No token command for the hosting app", "VALIDATION_ERROR", [
      `Set ${HOSTED_TOKEN_COMMAND_ENV} to a command that prints your bearer token`,
    ]);
  }
  // shell: true lets Node pick /bin/sh or cmd.exe and pass cmd.exe the command verbatim, so a quoted path survives on Windows.
  const result = run(command, [], { shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    throw new AxiError(`The token command failed (exit ${result.status})`, "AUTH_ERROR", [
      String(result.stderr ?? "")
        .trim()
        .slice(0, 300) || "Sign in again, then retry",
    ]);
  }
  return tokenFromOutput(result.stdout);
}

/** A token command's output: raw text, or JSON with access_token. */
export function tokenFromOutput(stdout) {
  const output = String(stdout ?? "").trim();
  try {
    const parsed = JSON.parse(output);
    if (typeof parsed?.access_token === "string") return parsed.access_token;
  } catch {
    // Not JSON: the output is the token itself.
  }
  if (!output || /\s/.test(output)) throw new AxiError("The token command printed no token", "AUTH_ERROR");
  return output;
}

/**
 * The hosting app's origin from a flag, the deck's recorded app, or the environment; https, or
 * this computer for a test.
 */
export function hostedUrl(flag, deckUrl, env = process.env) {
  const url = flag ?? deckUrl ?? env[HOSTED_URL_ENV];
  if (!url) {
    throw new AxiError("No hosting app URL", "VALIDATION_ERROR", [`Pass --url <app url> or set ${HOSTED_URL_ENV}`]);
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new AxiError("The hosting app URL must be https", "VALIDATION_ERROR");
  }
  return parsed.origin;
}

/**
 * @param {string} url
 * @param {string} pathname
 * @param {string} token
 * @param {{ method?: string, body?: object, fetchImpl?: typeof fetch }} [options]
 */
async function call(url, pathname, token, { method = "GET", body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${url}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await response.text();
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    // A sign-in redirect or a proxy page: reported below by status.
  }
  if (!response.ok || value === null) {
    const hint =
      response.status >= 300 && response.status < 400
        ? "The app asked for a sign-in: is the token command right?"
        : null;
    throw new AxiError(
      `The hosting app answered ${response.status}${value?.error ? `: ${value.error}` : ""}`,
      response.status === 404 ? "NOT_FOUND" : "SERVER_ERROR",
      hint ? [hint] : undefined,
    );
  }
  return value;
}

/**
 * The hosted id a command means: `--id`, else the id of the deck folder it names, else (for a
 * command about a deck that may no longer be on this computer) the argument itself as an id.
 */
function hostedIdFor(positional, flags) {
  if (flags.id) return flags.id;
  const target = positional[0];
  const named = target && existsSync(path.resolve(target)) ? hostedOf(deckDirFor(target)) : null;
  if (named) return named.id;
  // A path that is not there is never read as "the deck in its folder": removing or sharing the
  // wrong deck on a typo is worse than an error.
  if (target && existsSync(path.resolve(target))) return hostedDeckId(deckDirFor(target));
  if (target && DECK_ID_PATTERN.test(target)) return target;
  throw new AxiError(`No deck folder or hosted deck id "${target ?? ""}"`, "NOT_FOUND", [
    `Name the deck folder, or its hosted id from \`${DECK_COMMAND} hosted decks\``,
  ]);
}

/** The hosting app and deck id deck.json names, or null for a deck whose source is its folder. */
function hostedOf(deckDir) {
  return existsSync(path.join(deckDir, DECK_FILE)) ? (readDeckConfig(deckDir).config.hosted ?? null) : null;
}

// What this folder last held from the app: its version, each file's hash, and the hash of the
// deck document then. `pull` compares the folder against it to tell work that is only here.
const SYNC_FILE = ".hosted.json";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readSync(deckDir) {
  try {
    return JSON.parse(readFileSync(path.join(deckDir, SYNC_FILE), "utf8"));
  } catch {
    return null;
  }
}

/** The deck as this folder has it now (a split deck's slide files assembled), or null when there is none. */
function localDeckSha(deckDir) {
  try {
    return sha256(Buffer.from(readDeckSource(deckDir)));
  } catch {
    return null;
  }
}

/** deck.json without the two fields that differ between a folder and the app's copy. */
function deckJsonSha(bytes) {
  const raw = JSON.parse(bytes.toString("utf8"));
  delete raw.slides;
  delete raw.hosted;
  return sha256(Buffer.from(JSON.stringify(raw)));
}

/** Record what this folder now holds from the app, for the next pull's check for local changes. */
function writeSync(deckDir, { url, id, version, files }) {
  const state = {
    url,
    id,
    version,
    files,
    deck_sha: localDeckSha(deckDir),
    deck_json_sha: deckJsonSha(readFileSync(path.join(deckDir, DECK_FILE))),
  };
  writeFileSync(path.join(deckDir, SYNC_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * The published files this folder holds differently from what it last got from the app, and the
 * app does not hold either: work a pull would replace. deck.html and deck.json are compared as
 * documents, because a folder legitimately differs from the app's copy there (a split deck's
 * build, the `hosted` field, the slide-file order).
 */
function localChanges(deckDir, state, manifest) {
  const hostedSha = new Map(manifest.files.map((file) => [file.path, file.sha256]));
  const changed = [];
  for (const [file, recorded] of Object.entries(state.files ?? {})) {
    const local = path.join(deckDir, ...file.split("/"));
    const bytes = existsSync(local) && lstatSync(local).isFile() ? readFileSync(local) : null;
    if (file === DECK_HTML) {
      const now = localDeckSha(deckDir);
      if (now !== state.deck_sha && now !== hostedSha.get(file)) changed.push(file);
    } else if (file === DECK_FILE) {
      if (!bytes || (deckJsonSha(bytes) !== state.deck_json_sha && sha256(bytes) !== hostedSha.get(file))) {
        changed.push(file);
      }
    } else if (!bytes || (sha256(bytes) !== recorded && sha256(bytes) !== hostedSha.get(file))) {
      changed.push(file);
    }
  }
  return changed;
}

/** deck.json as the app holds it: no slide-file order, because the app's copy is one deck.html. */
function hostedDeckJson(bytes) {
  const raw = JSON.parse(bytes.toString("utf8"));
  delete raw.slides;
  return Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
}

/**
 * `deck hosted publish <deck>` (or `adopt`): put this deck in the app, which then holds its newest
 * version. The folder's deck.json gains `hosted: { url, id }`; the app then changes the deck only
 * through its MCP tools, and this folder is a working copy that `pull` brings up to date. A deck an
 * earlier build published as a review copy has no `hosted` field here and the same id, so its
 * owner's publish turns that copy into the app-held deck.
 */
async function publish(positional, flags, { fetchImpl, token }) {
  const deckDir = deckDirFor(positional[0]);
  if (hostedOf(deckDir)) {
    throw new AxiError("This deck is already hosted: its source is the app", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} hosted pull ${positional[0] ?? "."}\` to bring this folder to the newest version`,
    ]);
  }
  const url = hostedUrl(flags.url);
  const id = flags.id ?? hostedDeckId(deckDir);
  if (!DECK_ID_PATTERN.test(id)) throw new AxiError(`"${id}" is not a hosted deck id`, "VALIDATION_ERROR");
  const grants = grantList(flags.grant).map(parseGrant);
  if (isSplitDeck(deckDir)) buildSplitDeck(deckDir);
  // Slides are named by id in every edit and comment; a single-file deck gets any missing ids now.
  const html = readFileSync(path.join(deckDir, DECK_HTML), "utf8");
  const stamped = stampSlideIds(html);
  if (stamped.stamped) writeFileSync(path.join(deckDir, DECK_HTML), stamped.html);
  editDeckJson(deckDir, (raw) => {
    raw.hosted = { url, id };
    return { write: true };
  });
  let result;
  let collected;
  try {
    collected = collectDeckFiles(deckDir);
    const upload = collected.files.map((file) =>
      file.path === DECK_FILE ? { ...file, bytes: hostedDeckJson(file.bytes) } : file,
    );
    result = await call(url, `/api/decks/${encodeURIComponent(id)}/versions`, token(), {
      method: "POST",
      fetchImpl,
      body: {
        title: flags.title,
        grants,
        // The app refuses a publish without it: only a client that writes the `hosted` pointer below may put a deck in.
        adopt: true,
        note: flags.note,
        files: upload.map((file) => ({ path: file.path, base64: file.bytes.toString("base64") })),
      },
    });
    collected = { ...collected, files: upload };
  } catch (error) {
    // Not published: the folder goes back to being the source.
    editDeckJson(deckDir, (raw) => {
      delete raw.hosted;
      return { write: true };
    });
    throw error;
  }
  const published = collected.files;
  writeSync(deckDir, {
    url,
    id,
    version: result.version,
    files: Object.fromEntries(published.map((file) => [file.path, sha256(file.bytes)])),
  });
  return {
    published: result,
    hosted: { url, id },
    files: published.length,
    ...(stamped.stamped ? { slide_ids_added: stamped.stamped } : {}),
    ...(collected.skipped.length ? { kept_local: collected.skipped } : {}),
    mcp: `${url}/mcp`,
    next_step: `The app now holds the deck and this folder is no longer its source. Change it with the app's MCP tools (read_deck, apply_ops, write_slide); this folder is a working copy: \`${DECK_COMMAND} hosted pull\` brings it to the newest version`,
  };
}

/**
 * `deck hosted pull [<folder>] [--id <id>] [--url <app>] [--force]`: bring a folder to the newest
 * hosted version. A folder with work the app does not have (changed since it last matched) is
 * refused without --force, and a snapshot is taken before any file is replaced. A folder split
 * into one file per slide becomes a single-file deck, because the app's copy is one deck.html.
 */
async function pull(positional, flags, switches, { fetchImpl, token }) {
  const deckDir = path.resolve(positional[0] ?? ".");
  const known = existsSync(path.join(deckDir, DECK_FILE)) ? hostedOf(deckDir) : null;
  const id = flags.id ?? known?.id;
  if (!id) {
    throw new AxiError("No hosted deck named", "VALIDATION_ERROR", [
      `Run it in a deck folder that was published, or pass --id <id> (and --url <app>); \`${DECK_COMMAND} hosted decks\` lists them`,
    ]);
  }
  const url = hostedUrl(flags.url, known?.url);
  const bearer = token();
  const manifest = await call(url, `/api/decks/${encodeURIComponent(id)}/manifest`, bearer, { fetchImpl });
  if (manifest.source !== "hosted") {
    throw new AxiError(
      `${id} is a review copy: its source is still its owner's folder, so there is nothing to pull`,
      "VALIDATION_ERROR",
      ["Its owner makes the app hold it with `deck hosted publish`; then pull works"],
    );
  }
  const state = readSync(deckDir);
  const hasDeck = existsSync(path.join(deckDir, DECK_HTML));
  const nowSha = hasDeck ? localDeckSha(deckDir) : null;
  const behind = !state || state.version !== manifest.version || nowSha !== state.deck_sha;
  if (!behind) return { deck: deckDir, hosted: { url, id }, version: manifest.version, status: "up to date" };
  if (hasDeck && !switches.force) {
    const hostedDeck = manifest.files.find((file) => file.path === DECK_HTML);
    const changed = state ? localChanges(deckDir, state, manifest) : nowSha === hostedDeck?.sha256 ? [] : [DECK_HTML];
    if (changed.length) {
      throw new AxiError(
        `This folder has changes the app does not have (${changed.join(", ")}), and pulling would replace them`,
        "VALIDATION_ERROR",
        changed.every((file) => file === DECK_HTML)
          ? [
              "Send them to the app first with the apply_ops or write_slide tools, or pull with --force (a snapshot is taken first)",
            ]
          : [
              "The app's tools carry slide changes only, so it cannot take deck.json, theme or asset changes; pull with --force to replace them (a snapshot is taken first)",
            ],
      );
    }
  }
  mkdirSync(deckDir, { recursive: true });
  const downloads = [];
  for (const file of manifest.files) {
    assertSafeRelative(file.path);
    const local = path.join(deckDir, ...file.path.split("/"));
    if (existsSync(local) && lstatSync(local).isFile() && sha256(readFileSync(local)) === file.sha256) continue;
    const got = await call(
      url,
      `/api/decks/${encodeURIComponent(id)}/files/${file.path.split("/").map(encodeURIComponent).join("/")}`,
      bearer,
      { fetchImpl },
    );
    const bytes = Buffer.from(got.base64, "base64");
    if (sha256(bytes) !== file.sha256) {
      throw new AxiError(`${file.path} did not arrive intact; nothing was changed`, "SERVER_ERROR");
    }
    downloads.push({ path: file.path, local, bytes });
  }
  let snapshot = null;
  if (hasDeck && downloads.length) {
    const taken = takeSnapshot(deckDir, {
      trigger: "pull",
      summary: `Before pulling version ${manifest.version} from the app`,
      skipIfUnchanged: true,
    });
    snapshot = taken.skipped ? taken.unchanged_since : taken.id;
  }
  const wasSplit = isSplitDeck(deckDir);
  // The app's deck.json has no slide-file order; a split folder keeps its own when deck.html is not replaced.
  const ownSlides = wasSplit ? JSON.parse(readFileSync(path.join(deckDir, DECK_FILE), "utf8")).slides : null;
  const redeck = downloads.some((file) => file.path === DECK_HTML);
  for (const file of downloads) {
    mkdirSync(path.dirname(file.local), { recursive: true });
    const temp = `${file.local}.pull-${process.pid}`;
    writeFileSync(temp, file.bytes);
    renameSync(temp, file.local);
  }
  // Only files this folder got from the app and the app has since dropped: a file added here
  // since is the author's own and stays.
  const wanted = new Set(manifest.files.map((file) => file.path));
  const removed = [];
  for (const file of Object.keys(state?.files ?? {})) {
    if (wanted.has(file)) continue;
    rmSync(path.join(deckDir, ...file.split("/")), { force: true });
    removed.push(file);
  }
  const resplit = wasSplit && redeck;
  editDeckJson(deckDir, (raw) => {
    raw.hosted = { url, id };
    if (resplit) delete raw.slides;
    else if (ownSlides) raw.slides = ownSlides;
    return { write: true };
  });
  // A split deck keeps its slide files as the source: they are made again from the pulled deck.
  if (resplit) {
    rmSync(slidesDirFor(deckDir), { recursive: true, force: true });
    runSplit([deckDir]);
  }
  writeSync(deckDir, {
    url,
    id,
    version: manifest.version,
    files: Object.fromEntries(manifest.files.map((file) => [file.path, file.sha256])),
  });
  return {
    deck: deckDir,
    hosted: { url, id },
    version: manifest.version,
    status: "pulled",
    written: downloads.map((file) => file.path),
    removed,
    ...(snapshot ? { snapshot } : {}),
    ...(resplit ? { slides_rebuilt: "slides/ was made again from the app's deck.html" } : {}),
  };
}

function assertSafeRelative(file) {
  const parts = String(file).split("/");
  if (
    !file ||
    path.isAbsolute(file) ||
    file.includes("\\") ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new AxiError(`The app named a file outside the deck folder: ${file}`, "SERVER_ERROR");
  }
}

const POLL_DEFAULT_MS = 30 * 60 * 1000;
// Short, because each pass also looks for notes typed on the local Edit page.
const POLL_WAIT_SECONDS = 5;

/**
 * `deck poll` on a deck in the app: wait until a comment nobody has taken up arrives, and return
 * it. A comment an agent has claimed does not wake it again; `--timeout-ms` ends the wait. Only
 * comments for the caller's own agent wake it, unless `--all`.
 * Notes typed on the folder's own local Edit page are never sent to the app, so the same poll
 * also returns them, from `localNotes`, to the agent that owns the folder.
 * @param {string} deckDir
 * @param {{ "timeout-ms"?: string, all?: boolean }} flags
 */
export async function runHostedPoll(
  deckDir,
  flags,
  {
    fetchImpl = fetch,
    run = spawnSync,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    localNotes = async () => null,
  } = {},
) {
  const hosted = hostedOf(deckDir);
  if (!hosted) throw new AxiError("This deck is not hosted", "VALIDATION_ERROR");
  const bearer = tokenFromCommand(process.env[HOSTED_TOKEN_COMMAND_ENV], { run });
  const limit = flags["timeout-ms"] === undefined ? POLL_DEFAULT_MS : Number(flags["timeout-ms"]);
  if (!Number.isFinite(limit) || limit < 0)
    throw new AxiError("--timeout-ms is a number of milliseconds", "VALIDATION_ERROR");
  const deadline = Date.now() + limit;
  const base = `/api/decks/${encodeURIComponent(hosted.id)}/comments?status=open${flags.all ? "&all=1" : ""}`;
  for (;;) {
    const notes = await localNotes();
    const remaining = Math.max(0, deadline - Date.now());
    // The app's wait is cut short so a note typed locally is picked up within a few seconds.
    const seconds = notes ? 0 : Math.min(POLL_WAIT_SECONDS, Math.floor(remaining / 1000));
    const answer = await call(hosted.url, `${base}&wait=${seconds}`, bearer, { fetchImpl });
    const comments = answer.comments ?? [];
    if (comments.length || notes || remaining === 0) {
      const state = readSync(deckDir);
      return {
        deck: deckDir,
        hosted,
        version: answer.version,
        status: comments.length || notes ? "comments" : "timeout",
        comments: comments.map((comment) => ({
          comment_id: comment.comment_id,
          slide_id: comment.slide_id,
          slide_number: comment.slide_number,
          author: comment.author,
          to: comment.to_label,
          created_at: comment.created_at,
          text: comment.text,
          ...(comment.element ? { element: comment.element } : {}),
          flagged: comment.flagged,
        })),
        ...(notes ? { local_notes: notes } : {}),
        ...(comments.length || notes
          ? {
              next_step:
                `${comments.length ? `Take each one up with the app's claim_comment tool (a comment for a colleague's agent, or for a person, shows only with --all)${state && state.version !== answer.version ? `; this folder is at version ${state.version} and the app is at ${answer.version}, so run \`${DECK_COMMAND} hosted pull\`` : ""}; change slides with apply_ops or write_slide; then resolve_comment with a note. ` : ""}${notes ? `local_notes are typed on this folder's own Edit page and went only to you, never to the app: make the changes they ask for through the app's apply_ops or write_slide, then run \`${DECK_COMMAND} poll ${deckDir} --ack\` to mark them handled.` : ""}`.trim(),
            }
          : {}),
      };
    }
    if (seconds === 0) await sleep(Math.min(remaining, 1000));
  }
}

const grantList = (text) =>
  (text ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** @param {string[]} args */
export async function runHosted(args, { fetchImpl = fetch, run = spawnSync } = {}) {
  const [action, ...rest] = args;
  const { positional, flags, switches } = parseArgs(rest, {
    values: ["url", "id", "grant", "title", "token-command", "open-to-app", "name", "note"],
    booleans: ["yes", "header", "force"],
  });
  const token = () => tokenFromCommand(flags["token-command"] ?? process.env[HOSTED_TOKEN_COMMAND_ENV], { run });
  // The helper's stdout is read by an agent client as one JSON object, so it takes no URL and
  // prints nothing else. Without --header the command refuses rather than echo a token.
  if (action === "token") {
    if (!switches.header) {
      throw new AxiError("The token is only printed as an authorization header", "VALIDATION_ERROR", [
        `Run \`${DECK_COMMAND} hosted token --header\`; \`${DECK_COMMAND} hosted mcp\` shows how to wire it into a client`,
      ]);
    }
    return authorizationHeaderJson(token());
  }
  if (action === "publish" || action === "adopt") return publish(positional, flags, { fetchImpl, token });
  if (action === "pull") return pull(positional, flags, switches, { fetchImpl, token });
  const named = positional[0] && existsSync(path.resolve(positional[0])) ? hostedOf(deckDirFor(positional[0])) : null;
  const url = hostedUrl(flags.url, named?.url);
  if (action === "mcp") {
    return mcpSetupText({ endpoint: `${url}/mcp`, name: flags.name, tokenCommand: flags["token-command"] });
  }
  if (action === "decks") {
    return { url, ...(await call(url, "/api/decks", token(), { fetchImpl })) };
  }
  if (action === "who") {
    const id = hostedIdFor(positional, flags);
    return { url, ...(await call(url, `/api/decks/${encodeURIComponent(id)}/access`, token(), { fetchImpl })) };
  }
  if (action === "share" || action === "unshare") {
    const id = hostedIdFor(positional, flags);
    const body =
      action === "share"
        ? { grants: grantList(flags.grant).map(parseGrant) }
        : {
            // Without --id the first positional is the deck; with it, every positional is a person or group.
            revoke: positional
              .slice(flags.id ? 0 : 1)
              .flatMap((item) => grantList(item))
              .map(parsePrincipal),
          };
    if (action === "share" && flags["open-to-app"] !== undefined) {
      body.open_to_app = parseOpenLevel(flags["open-to-app"]) ? flags["open-to-app"].toLowerCase() : "none";
    }
    if (action === "unshare" && !body.revoke.length) {
      throw new AxiError("Name who to take away: a person or group:<name>", "VALIDATION_ERROR", [
        `${DECK_COMMAND} hosted unshare <deck> colleague@example.com group:reviewers`,
      ]);
    }
    if (action === "share" && !body.grants.length && body.open_to_app === undefined) {
      throw new AxiError("Name who to share with, or open it to everyone", "VALIDATION_ERROR", [
        `${DECK_COMMAND} hosted share <deck> --grant colleague@example.com=view,group:reviewers=edit`,
        `${DECK_COMMAND} hosted share <deck> --open-to-app view`,
      ]);
    }
    return {
      url,
      ...(await call(url, `/api/decks/${encodeURIComponent(id)}/access`, token(), { method: "POST", body, fetchImpl })),
    };
  }
  if (action === "remove") {
    const id = hostedIdFor(positional, flags);
    if (!switches.yes) {
      throw new AxiError(
        `Removing ${id} deletes every version and every comment from the hosting app, for everyone`,
        "VALIDATION_ERROR",
        [`Run it again with --yes to remove it; your local deck is not touched`],
      );
    }
    return {
      url,
      ...(await call(url, `/api/decks/${encodeURIComponent(id)}`, token(), { method: "DELETE", fetchImpl })),
    };
  }
  throw new AxiError(`Unknown hosted action: ${action ?? "(none)"}`, "VALIDATION_ERROR", [
    `Run \`${DECK_COMMAND} hosted publish|pull|decks|who|share|unshare|remove|mcp|token\`; see \`${DECK_COMMAND} --help\``,
  ]);
}
