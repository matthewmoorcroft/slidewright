// How Present opens. By default a plain click presents in the same tab, and the presentation goes
// fullscreen on its first key or click; Esc or the toolbar's Exit steps back to the page it came
// from. The shared top bar's Present item also offers "Present on another screen", a window the
// browser places on another display, which the page does itself (present-window-client.js).
//
// A user who wants a browser without the address bar and tabs can choose `app` (`deck
// present-window app`, or SLIDEWRIGHT_PRESENT_WINDOW). The server then opens the presentation as a
// Chromium app window (`--app=<url>`): the slides and a title bar, nothing else. That window runs
// in a browser profile of its own under the state folder, so it never touches the user's everyday
// profile, and the presenter view it opens with P is an app window too. Where there is no Chromium
// browser the caller opens the same tab instead.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs } from "./args.js";
import { DECK_COMMAND, PRESENT_BROWSER_ENV, PRESENT_WINDOW_ENV } from "./identity.js";
import { stateDir as defaultStateDir } from "../../src/paths.js";

export const PRESENT_WINDOW_MODES = Object.freeze(["app", "tab"]);
const SETTINGS_FILE = "settings.json";
// The app window's own browser profile, inside the state folder.
export const PRESENT_PROFILE_DIR = "present-browser";

function readSettings(stateDir) {
  try {
    const settings = JSON.parse(readFileSync(path.join(stateDir, SETTINGS_FILE), "utf8"));
    return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  } catch {
    return {};
  }
}

/**
 * `tab` (present in the same tab) or `app`: the variable when it names a mode, else the saved
 * setting, else `tab`.
 * @param {string} stateDir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ mode: "app" | "tab", source: "env" | "setting" | "default" }}
 */
export function presentWindowMode(stateDir, env = process.env) {
  const fromEnv = String(env[PRESENT_WINDOW_ENV] ?? "")
    .trim()
    .toLowerCase();
  if (fromEnv === "app" || fromEnv === "tab") return { mode: fromEnv, source: "env" };
  const saved = readSettings(stateDir).presentWindow;
  if (saved === "app" || saved === "tab") return { mode: saved, source: "setting" };
  return { mode: "tab", source: "default" };
}

/** @param {string} stateDir @param {"app" | "tab"} mode */
export function savePresentWindowMode(stateDir, mode) {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, SETTINGS_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...readSettings(stateDir), presentWindow: mode }, null, 2)}\n`);
  renameSync(temporary, file);
}

/**
 * The Chromium browser that can open an app window: $SLIDEWRIGHT_PRESENT_BROWSER, else an installed
 * Google Chrome, Chromium or Microsoft Edge. Null when there is none.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, exists?: (file: string) => boolean }} [options]
 */
export function findAppBrowser({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const chosen = String(env[PRESENT_BROWSER_ENV] ?? "").trim();
  if (chosen) return exists(chosen) ? chosen : null;
  // Each branch builds paths with its own platform's separators, so `platform` holds on any host.
  /** @type {string[]} */
  let candidates;
  if (platform === "darwin") {
    const apps = [
      ["Google Chrome", "Google Chrome"],
      ["Chromium", "Chromium"],
      ["Microsoft Edge", "Microsoft Edge"],
    ];
    candidates = ["/Applications", path.posix.join(homedir(), "Applications")].flatMap((root) =>
      apps.map(([app, binary]) => path.posix.join(root, `${app}.app`, "Contents", "MacOS", binary)),
    );
  } else if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    candidates = roots.flatMap((root) => [
      path.win32.join(String(root), "Google", "Chrome", "Application", "chrome.exe"),
      path.win32.join(String(root), "Microsoft", "Edge", "Application", "msedge.exe"),
    ]);
  } else {
    const dirs = String(env.PATH ?? "")
      .split(path.posix.delimiter)
      .filter(Boolean);
    const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
    candidates = names.flatMap((name) => dirs.map((dir) => path.posix.join(dir, name)));
  }
  return candidates.find((file) => exists(file)) ?? null;
}

/** The browser arguments for a presentation app window on `url`. */
export function appWindowArgs(url, profileDir) {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
  ];
}

/**
 * Open `url` in a presentation app window, or say why the caller should open a tab instead.
 * The browser is started detached, so it outlives neither more nor less than the user wants.
 * @param {{ url: string, stateDir: string, env?: NodeJS.ProcessEnv, spawnImpl?: typeof spawn,
 *   findBrowser?: () => string | null }} options
 * @returns {Promise<{ window: "app", browser: string } | { window: "tab", reason: string }>}
 */
export async function openPresentWindow({ url, stateDir, env = process.env, spawnImpl = spawn, findBrowser }) {
  const { mode } = presentWindowMode(stateDir, env);
  if (mode === "tab") return { window: "tab", reason: "Present opens in the same tab" };
  const browser = findBrowser ? findBrowser() : findAppBrowser({ env });
  if (!browser) return { window: "tab", reason: "no Chrome, Chromium or Edge to open an app window with" };
  const profileDir = path.join(stateDir, PRESENT_PROFILE_DIR);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  try {
    await new Promise((resolve, reject) => {
      const child = spawnImpl(browser, appWindowArgs(url, profileDir), { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve(undefined);
      });
    });
  } catch (error) {
    return { window: "tab", reason: `could not start ${browser}: ${error instanceof Error ? error.message : error}` };
  }
  return { window: "app", browser };
}

/**
 * `deck present-window [tab|app]`: show or save how the app presents a deck.
 * @param {string[]} args
 * @param {{ stateDir?: string, env?: NodeJS.ProcessEnv }} [deps]
 */
export function runPresentWindow(args, { stateDir = defaultStateDir(), env = process.env } = {}) {
  const { positional } = parseArgs(args);
  const usage = [`Run \`${DECK_COMMAND} present-window app\` or \`${DECK_COMMAND} present-window tab\``];
  if (positional.length > 1) throw new AxiError("present-window takes one mode", "VALIDATION_ERROR", usage);
  const requested = positional[0];
  if (requested !== undefined) {
    if (requested !== "app" && requested !== "tab") {
      throw new AxiError(`Unknown present-window mode "${requested}"`, "VALIDATION_ERROR", usage);
    }
    savePresentWindowMode(stateDir, requested);
  }
  const { mode, source } = presentWindowMode(stateDir, env);
  const browser = findAppBrowser({ env });
  const help = [];
  if (source === "env" && requested !== undefined && requested !== mode) {
    help.push(`${PRESENT_WINDOW_ENV}=${mode} is set and wins over the saved setting until it is unset`);
  }
  if (mode === "app" && !browser) {
    help.push(
      `No Chrome, Chromium or Edge was found, so Present opens in the same tab; set ${PRESENT_BROWSER_ENV} to one`,
    );
  }
  help.push(
    mode === "app"
      ? "Present opens the deck in its own window with no address bar or tabs; F or the first key goes fullscreen"
      : "Present opens the deck in the same tab, and Esc comes back; hover Present for 'Present on another screen'",
  );
  return {
    present_window: mode,
    source,
    ...(mode === "app" ? { browser: browser ?? "none" } : {}),
    help,
  };
}
