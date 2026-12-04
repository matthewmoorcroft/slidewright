// Presenting inside the app. `/present/<deck-id>/` serves a deck's deck.html through the same
// presentation layer `deck present` bundles into its offline file (`decoratePresent`), so the two
// show the same slides the same way; the app only serves local assets from the deck folder
// instead of inlining them, and leaves remote libraries for the browser to load.
//
// The deck id is the library's (library.js `deckId`, from the deck folder's real path), so the
// shared nav's Present item, `/deck/<id>/present`, redirects here, and anything that knows a deck
// folder can link to it with `presentUrlFor(dir)`. Like a session key it is not a secret; the route
// only ever reads a folder the server already knows: a library deck, or one a session reviews.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import * as cheerio from "cheerio";

import { deckPageUrl } from "./app-nav.js";
import { allowOpaqueOriginFontLoad } from "./font-cors.js";
import { DECK_FILE, DECK_HTML, readDeckConfig } from "./deck-config.js";
import { isSplitDeck, readDeckSource } from "./slide-files.js";
import { APP_NAME } from "./identity.js";
import { deckId, findDeck as findLibraryDeck } from "./library.js";
import { normalizeMotion } from "./motion.js";
import { decoratePresent } from "./present.js";
import { openPresentWindow } from "./present-window.js";

export const PRESENT_PATH = "/present";
// How often an open presentation says it is still open, and how long the server counts it as open
// after its last word. A throttled background window still fires timers once a minute.
export const PRESENT_ALIVE_INTERVAL_MS = 20_000;
export const PRESENT_ALIVE_GRACE_MS = 150_000;
const DECK_ID = "[0-9a-f]{16}";

// The deck's own scripts (charts and the like) run here as a top-level page, so the page gets the
// same opaque-origin sandbox as `/artifact/*`: it can script itself and open the presenter window,
// and it can never call the app's same-origin API.
export const PRESENT_CONTENT_SECURITY_POLICY = "sandbox allow-scripts allow-popups";

/** @param {string} deckDir */
export function deckIdFor(deckDir) {
  return deckId(deckDir);
}

/**
 * The in-app presentation of a deck folder. `slide` (1-based) opens on that slide; a skipped slide
 * opens on the next one shown.
 * @param {string} deckDir
 * @param {{ slide?: number }} [options]
 */
export function presentUrlFor(deckDir, { slide } = {}) {
  const start = Number.isInteger(slide) && slide > 0 ? `#${slide}` : "";
  return `${PRESENT_PATH}/${deckIdFor(deckDir)}/${start}`;
}

/** The deck's motion setting; a deck.json that does not read presents as one without a setting. */
function deckMotion(deckDir) {
  try {
    return readDeckConfig(deckDir).config.motion;
  } catch {
    return normalizeMotion(undefined, DECK_FILE);
  }
}

/** The deck folder a reviewed file belongs to: its own folder, when that folder holds a deck.html. */
export function deckDirForFile(file) {
  const dir = path.dirname(file);
  return existsSync(path.join(dir, DECK_HTML)) ? dir : null;
}

/**
 * @param {string} html the deck's deck.html
 * @param {{ leave: { url: string, label?: string }, alive?: string, animations?: boolean,
 *   play?: "steps" | "cycle", every?: number }} options
 *   `leave` is the toolbar's Close; `alive` is the heartbeat URL; `animations`, `play` and `every` are the deck's motion setting (on unless
 *   deck.json turns it off)
 */
export function buildAppPresentHtml(html, { leave, alive, animations = true, play, every }) {
  const $ = cheerio.load(html);
  const counts = decoratePresent($, {
    animations,
    play,
    every,
    leave,
    alive,
    aliveEveryMs: PRESENT_ALIVE_INTERVAL_MS,
  });
  return { html: $.html(), ...counts };
}

/**
 * @typedef {{ dir: string, reviewUrl?: string }} PresentableDeck
 * @param {import("express").Express} app
 * @param {{
 *   stateDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   isSameOrigin: (req: import("express").Request) => boolean,
 *   onAlive?: () => void,
 *   openWindow?: typeof openPresentWindow,
 *   decks: () => Promise<PresentableDeck[]>,
 *   resolveAsset: (root: string, assetPath: string) => Promise<string | null>,
 *   sendNotFound: (req: import("express").Request, res: import("express").Response) => void,
 * }} options `decks` lists the decks open for review beyond the library; `onAlive` hears each
 *   open presentation's heartbeat.
 */
export function mountPresentRoutes(
  app,
  {
    stateDir,
    env = process.env,
    isSameOrigin,
    onAlive,
    openWindow = openPresentWindow,
    decks,
    resolveAsset,
    sendNotFound,
  },
) {
  /** @returns {Promise<PresentableDeck | null>} */
  async function findDeck(id) {
    // A library deck goes back to its Edit page, which opens (or reopens) its review.
    const inLibrary = findLibraryDeck(id, stateDir, env);
    if (inLibrary) return { dir: inLibrary, reviewUrl: deckPageUrl(id, "edit") };
    for (const deck of await decks()) {
      try {
        if (deckIdFor(deck.dir) === id) return deck;
      } catch {
        // A folder that no longer exists cannot be presented; keep looking.
      }
    }
    return null;
  }

  const queryOf = (req) => (req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "");

  // The shared nav's Present page. A redirect keeps the `#N` start slide, which never reaches the
  // server.
  app.get(new RegExp(`^/deck/(${DECK_ID})/present$`), (req, res) => {
    res.redirect(302, `${PRESENT_PATH}/${req.params[0]}/${queryOf(req)}`);
  });

  // Present in a window of its own, on this computer. Only a same-origin page on this computer
  // opens one (a browser elsewhere, such as a phone over Tailscale, would put the window on the
  // wrong screen); otherwise, or with no Chromium browser, the answer is `tab` and the page
  // navigates to the presentation itself.
  app.post(new RegExp(`^/api/present/(${DECK_ID})/window$`), async (req, res, next) => {
    try {
      if (!isSameOrigin(req)) {
        res.status(403).json({ error: "cross-origin request rejected" });
        return;
      }
      const id = req.params[0];
      const deck = await findDeck(id);
      if (!deck) {
        res.status(404).json({ error: "deck not found" });
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        res.json({ window: "tab", reason: "the request came from another computer" });
        return;
      }
      const slide = Number(req.body?.slide);
      const url = `http://${req.get("host")}${presentUrlFor(deck.dir, { slide })}`;
      res.json(await openWindow({ url, stateDir, env }));
    } catch (error) {
      next(error);
    }
  });

  // The open presentation's heartbeat: a no-cors GET from its opaque-origin page. It only counts
  // the presentation as open, so it needs no guard beyond the deck id's shape.
  app.get(new RegExp(`^/api/present/(${DECK_ID})/alive$`), (_req, res) => {
    onAlive?.();
    res.setHeader("cache-control", "no-store");
    res.status(204).end();
  });

  app.get(new RegExp(`^${PRESENT_PATH}/(${DECK_ID})$`), (req, res) => {
    res.redirect(302, `${PRESENT_PATH}/${req.params[0]}/${queryOf(req)}`);
  });

  app.get(new RegExp(`^${PRESENT_PATH}/(${DECK_ID})/$`), async (req, res, next) => {
    try {
      res.setHeader("content-security-policy", PRESENT_CONTENT_SECURITY_POLICY);
      res.setHeader("cache-control", "no-store");
      const deck = await findDeck(req.params[0]);
      const deckHtml = deck ? path.join(deck.dir, DECK_HTML) : "";
      if (!deck || !existsSync(deckHtml)) {
        sendNotFound(req, res);
        return;
      }
      // Exit: Present opens in the tab it was started from, so leaving steps back to the page it
      // came from; a window opened for it (another screen, or an app window) closes instead.
      const leave = { url: deck.reviewUrl ?? "/", label: "Exit" };
      // A split deck presents its slide files as they are now, so an edit shows without a build.
      const source = isSplitDeck(deck.dir) ? readDeckSource(deck.dir) : await readFile(deckHtml, "utf8");
      const motion = deckMotion(deck.dir);
      const built = buildAppPresentHtml(source, {
        leave,
        alive: `/api/present/${req.params[0]}/alive`,
        animations: motion.enabled,
        play: motion.play,
        every: motion.every,
      });
      if (built.slides === 0) {
        res
          .status(422)
          .type("html")
          .send(
            `<!doctype html><title>Nothing to present</title><p>This deck has no slides yet. Add a slide in ${APP_NAME}, then present again.</p>`,
          );
        return;
      }
      res.type("html").send(built.html);
    } catch (error) {
      next(error);
    }
  });

  app.get(new RegExp(`^${PRESENT_PATH}/(${DECK_ID})/(.+)$`), async (req, res, next) => {
    try {
      res.setHeader("content-security-policy", PRESENT_CONTENT_SECURITY_POLICY);
      const deck = await findDeck(req.params[0]);
      if (!deck) {
        sendNotFound(req, res);
        return;
      }
      const file = await resolveAsset(deck.dir, req.params[1]);
      if (!file) {
        res.status(403).send("Forbidden");
        return;
      }
      if (!existsSync(file)) {
        res.status(404).send("Not found");
        return;
      }
      // The sandboxed page loads the deck's and its pack's @font-face files from an opaque origin.
      allowOpaqueOriginFontLoad(req, res, file);
      res.sendFile(file, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });
}

function isLoopbackAddress(address) {
  const value = String(address ?? "").replace(/^::ffff:/i, "");
  return value === "::1" || /^127\./.test(value);
}

/**
 * The decks the server can present: the folder of every reviewed file that belongs to a deck,
 * each with the review session to go back to.
 * @param {Array<{ key: string, file: string }>} sessions
 * @param {(key: string) => string} reviewUrlFor
 * @returns {PresentableDeck[]}
 */
export function decksFromSessions(sessions, reviewUrlFor) {
  /** @type {Map<string, PresentableDeck & { file: string }>} */
  const byDir = new Map();
  for (const session of sessions) {
    const dir = deckDirForFile(session.file);
    if (!dir) continue;
    const isReview = /\.review\.html$/i.test(session.file);
    const known = byDir.get(dir);
    if (!known || (isReview && !/\.review\.html$/i.test(known.file))) {
      byDir.set(dir, { dir, reviewUrl: reviewUrlFor(session.key), file: session.file });
    }
  }
  return [...byDir.values()].map(({ dir, reviewUrl }) => ({ dir, reviewUrl }));
}
