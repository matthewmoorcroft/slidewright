// Headless Chrome for the commands that render a deck: `deck check` and `deck export`. Puppeteer
// is a dependency, but its install script (which downloads a Chrome of its own) does not run
// (pnpm-workspace.yaml), so this uses whichever Chrome is on the machine: $PUPPETEER_EXECUTABLE_PATH,
// then the Chrome puppeteer pins when it has been downloaded, then the installed Google Chrome.
import { existsSync } from "node:fs";

import { AxiError } from "axi-sdk-js";

// A variable specifier keeps esbuild from inlining puppeteer and loads it only when a command needs
// a browser, so `deck --help` stays cheap.
const PUPPETEER_MODULE = "puppeteer";

// Decks load their fonts and images by relative path. From file:// Chrome treats every file as its
// own origin, so without this flag each @font-face load is refused and the slides render in a
// fallback font.
const ARGS = ["--allow-file-access-from-files", "--font-render-hinting=none"];

export const INSTALL_HINT = "Install Google Chrome, or run `npx puppeteer browsers install chrome` in the checkout";

/** The puppeteer module, or null when it is not installed. */
export async function loadPuppeteer() {
  try {
    return (await import(PUPPETEER_MODULE)).default;
  } catch {
    return null;
  }
}

/**
 * Launch a headless Chrome. Throws a `DEPENDENCY_ERROR` with an install hint when there is none.
 * A hosting platform that ships its own Chrome (a container with none installed) names it with
 * `executablePath`, and adds the flags that Chrome needs there with `args`; the deck flags stay.
 * @param {{ puppeteer?: any, env?: NodeJS.ProcessEnv, executablePath?: string, args?: string[] }} [options]
 */
export async function launchBrowser({ puppeteer, env = process.env, executablePath, args = [] } = {}) {
  const module = puppeteer ?? (await loadPuppeteer());
  if (!module) throw new AxiError("Puppeteer is not installed", "DEPENDENCY_ERROR", ["Run `pnpm install`"]);
  const attempts = [];
  if (executablePath) attempts.push({ executablePath });
  else if (env.PUPPETEER_EXECUTABLE_PATH) attempts.push({ executablePath: env.PUPPETEER_EXECUTABLE_PATH });
  else {
    let pinned = "";
    try {
      pinned = String(await module.executablePath());
    } catch {
      // No pinned browser configured.
    }
    if (pinned && existsSync(pinned)) attempts.push({});
    attempts.push({ channel: "chrome" });
  }
  let lastError;
  for (const attempt of attempts) {
    try {
      return await module.launch({ headless: true, args: [...ARGS, ...args], ...attempt });
    } catch (error) {
      lastError = error;
    }
  }
  throw new AxiError(
    `No Chrome to render the deck with (${lastError instanceof Error ? lastError.message.split("\n")[0] : lastError})`,
    "DEPENDENCY_ERROR",
    [INSTALL_HINT, "Or point PUPPETEER_EXECUTABLE_PATH at a Chrome or Chromium binary"],
  );
}
