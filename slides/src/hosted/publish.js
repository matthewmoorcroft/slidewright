// `deck hosted`: publish a deck to a hosting app for review, list the decks there, and share,
// unshare, show who has access to, or remove one. The deck's source stays here; a publish uploads a
// copy of the built deck (deck.html, deck.json, theme/ and the files its slides use) as a new
// version, over HTTPS, with the publisher's own bearer token.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "../args.js";
import { DECK_HTML, EXPORTS_DIR, ROUNDS_DIR, SNAPSHOTS_DIR } from "../deck-config.js";
import { DECK_COMMAND, HOSTED_TOKEN_COMMAND_ENV, HOSTED_URL_ENV } from "../identity.js";
import { buildSplitDeck, isSplitDeck } from "../slide-files.js";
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
  const result = run("/bin/sh", ["-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    throw new AxiError(`The token command failed (exit ${result.status})`, "AUTH_ERROR", [
      String(result.stderr ?? "")
        .trim()
        .slice(0, 300) || "Sign in again, then retry",
    ]);
  }
  const output = String(result.stdout ?? "").trim();
  try {
    const parsed = JSON.parse(output);
    if (typeof parsed?.access_token === "string") return parsed.access_token;
  } catch {
    // Not JSON: the output is the token itself.
  }
  if (!output || /\s/.test(output)) throw new AxiError("The token command printed no token", "AUTH_ERROR");
  return output;
}

function hostedUrl(flag) {
  const url = flag ?? process.env[HOSTED_URL_ENV];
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
  // A path that is not there is never read as "the deck in its folder": removing or sharing the
  // wrong deck on a typo is worse than an error.
  if (target && existsSync(path.resolve(target))) return hostedDeckId(deckDirFor(target));
  if (target && DECK_ID_PATTERN.test(target)) return target;
  throw new AxiError(`No deck folder or hosted deck id "${target ?? ""}"`, "NOT_FOUND", [
    `Name the deck folder, or its hosted id from \`${DECK_COMMAND} hosted decks\``,
  ]);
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
    values: ["url", "id", "grant", "title", "token-command", "open-to-app", "name"],
    booleans: ["yes", "header"],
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
  const url = hostedUrl(flags.url);
  if (action === "mcp") {
    return mcpSetupText({ endpoint: `${url}/mcp`, name: flags.name, tokenCommand: flags["token-command"] });
  }
  if (action === "decks") {
    return { url, ...(await call(url, "/api/decks", token(), { fetchImpl })) };
  }
  if (action === "publish") {
    const deckDir = deckDirFor(positional[0]);
    const grants = grantList(flags.grant).map(parseGrant);
    // The browser and the hosting app read deck.html, which a split deck builds first.
    if (isSplitDeck(deckDir)) buildSplitDeck(deckDir);
    const { files, skipped } = collectDeckFiles(deckDir);
    const id = flags.id ?? hostedDeckId(deckDir);
    const result = await call(url, `/api/decks/${encodeURIComponent(id)}/versions`, token(), {
      method: "POST",
      fetchImpl,
      body: {
        title: flags.title,
        grants,
        files: files.map((file) => ({ path: file.path, base64: file.bytes.toString("base64") })),
      },
    });
    return {
      published: result,
      files: files.length,
      ...(skipped.length ? { kept_local: skipped } : {}),
      mcp: `${url}/mcp`,
    };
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
    `Run \`${DECK_COMMAND} hosted publish|decks|who|share|unshare|remove|mcp|token\`; see \`${DECK_COMMAND} --help\``,
  ]);
}
