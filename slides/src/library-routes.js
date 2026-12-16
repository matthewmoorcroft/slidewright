// The home page and the deck library's HTTP routes, mounted into the review server.
//
//   GET  /                          the library page
//   GET  /library.js, /library.css  its client script and styles
//   GET  /api/library               decks, roots and design packs, and the hosted decks you can see
//   GET  /library/thumb/:id         slide 1 of a deck as a script-free document, for the card
//   GET  /library/files/:id/<path>  a deck's own files (theme, images), confined to its folder
//   POST /api/library/new           create a deck in the default root (same as `deck new`): starter
//                                   slides, or from a prompt (new-deck.js)
//   POST /api/library/import        create a deck from a .pptx upload or a Google Slides link
//                                   (import-pptx.js; same as `deck import-pptx`)
//   GET  /deck/:id/edit             the nav's Edit page: build the review file, open its session
//   POST /api/library/:id/present   build deck.present.html and open it on this computer
//   POST /api/library/:id/reveal    show the deck folder in the file manager
//   POST /api/library/:id/delete    move the deck folder to the trash (same as `deck delete`)
//   GET  /trash, /trash.js          the Trash page and its client script
//   GET  /api/trash                 trashed decks with the days left before removal
//   POST /api/trash/:id/restore     move a trashed deck back to its folder and the library
//   POST /api/trash/:id/delete      remove a trashed deck for good
//   /designs, /api/designs/...      the Designs pages (design-routes.js)
//   /deck-export.js, /api/deck-export/...    exporting from the deck view (export-routes.js)
//
// Only a deck in the library resolves by id, and only a trash entry slidewright made by its trash
// id. The trash is purged of decks past their 30 days when the server starts and whenever the
// library or the trash is listed (trash.js). Writes happen only through these user actions, and
// every POST requires a same-origin browser request.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { appBarStartHtml, DECK_PAGES } from "./app-nav.js";
import { PPTX_MIME } from "./import-pptx.js";
import { DECK_LENGTHS } from "./new-deck.js";
import { DECK_HTML } from "./deck-config.js";
import { defaultPackName, listAllPacks } from "./design-packs.js";
import { mountDesigns, packCard } from "./design-routes.js";
import { EXPORT_MENU, EXPORT_MENU_STYLE, EXPORT_PANEL_SCRIPT, mountDeckExport } from "./export-routes.js";
import { APP_MARK_SVG, APP_NAME, CLI_BIN } from "./identity.js";
import {
  addDeck,
  deckId,
  deckTitle,
  defaultLibraryRoot,
  findDeck,
  libraryRoots,
  listLibrary,
  newDeckFolder,
  registerDeckForFile,
  thumbnailHtml,
} from "./library.js";
import { createHostedLibrary } from "./hosted/library.js";
import { deleteForever, listTrash, purgeTrashQuietly, restoreDeck, TRASH_DAYS, trashDeck } from "./trash.js";
import { canonicalFile, sessionKey } from "../../src/session-store.js";

// The live-events key the library page connects with. Session keys are 16 hex characters, so
// this can never name a session; the socket only counts as a connected browser.
export const LIBRARY_EVENTS_KEY = "library";

const libraryClientUrl = new URL("./library-client.js", import.meta.url);
const libraryCssUrl = new URL("./library.css", import.meta.url);
const trashClientUrl = new URL("./trash-client.js", import.meta.url);
// Deck documents served here are the user's own files, shown on this origin. They never run
// script here: the thumbnail frame is sandboxed without scripts and the policy says the same.
const DECK_FILE_POLICY = "sandbox allow-same-origin; script-src 'none'";

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// The New deck dialog's ways to start, in the order it offers them.
const NEW_DECK_STARTS = [
  { value: "starter", label: "Starter slides", hint: "A cover and a content slide" },
  { value: "prompt", label: "From a prompt", hint: "Your agent writes the first draft" },
  { value: "existing", label: "From an existing deck", hint: "A .pptx or a Google Slides link" },
];
const CLOSE_BUTTON =
  '<button class="share-close" id="newClose" type="button" aria-label="Close new deck dialog"><svg width="14" height="14" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>';

export function createLibraryHtml() {
  const config = JSON.stringify({
    appName: APP_NAME,
    cli: CLI_BIN,
    eventsKey: LIBRARY_EVENTS_KEY,
    exportMenu: EXPORT_MENU,
    pptxMime: PPTX_MIME,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Library · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
<link rel="stylesheet" href="/designs.css">
${EXPORT_MENU_STYLE}
${EXPORT_PANEL_SCRIPT}
</head>
<body class="lavish library">
<div class="bar">${appBarStartHtml({ active: "library" })}<div class="spacer" aria-hidden="true"></div><button class="button" id="newDeck" type="button">New deck</button></div>
<main class="library-main">
<div class="library-banner" id="serverBanner" role="status" hidden></div>
<div class="library-tools"><input class="library-search" id="search" type="search" placeholder="Search decks" aria-label="Search decks" autocomplete="off"><span class="library-count" id="deckCount" role="status" aria-live="polite"></span><a class="deck-link library-trash-link" id="trashLink" href="/trash">Trash</a></div>
<div class="library-grid" id="decks"></div>
<div class="library-empty" id="empty" hidden></div>
<section class="library-hosted" id="hostedSection" aria-labelledby="hostedTitle" hidden><h2 class="library-section" id="hostedTitle">Hosted decks</h2><p class="library-roots" id="hostedNote"></p><div class="library-grid" id="hostedDecks"></div></section>
<p class="library-roots" id="roots"></p>
</main>
<div class="share-overlay" id="newDialog" role="dialog" aria-modal="true" aria-labelledby="newTitle" hidden><form class="share-card library-new-card" id="newForm"><div class="share-head"><div><div class="share-kicker">From a design pack</div><h2 id="newTitle">New deck</h2></div>${CLOSE_BUTTON}</div><fieldset class="np-start" id="newStart" role="radiogroup" aria-label="Start from"><legend>Start from</legend>${NEW_DECK_STARTS.map(({ value, label, hint }, i) => `<label class="np-start-option"><input type="radio" name="start" value="${value}"${i === 0 ? " checked" : ""}><span class="np-start-label">${escapeHtml(label)}</span><span class="np-start-hint">${escapeHtml(hint)}</span></label>`).join("")}</fieldset><div class="share-grid"><label>Name<input id="newName" name="name" required maxlength="80" placeholder="quarterly-review" autocomplete="off"></label><label>Title<input id="newDeckTitle" name="title" maxlength="200" placeholder="Shown on the cover slide" autocomplete="off"></label></div><div class="share-grid np-section" id="newPromptFields" data-start="prompt" hidden><label class="np-wide">What is the deck about?<textarea id="newAbout" name="about" rows="2" maxlength="600" placeholder="One or two lines: the subject and the point the deck makes"></textarea></label><label>Who will be in the room?<input id="newAudience" name="audience" maxlength="300" placeholder="Optional: who it is for" autocomplete="off"></label><label>How long should it be?<select id="newLength" name="length"><option value="">Let the agent decide</option>${Object.entries(
    DECK_LENGTHS,
  )
    .map(([value, { slides, label }]) => `<option value="${value}">${label}, about ${slides} slides</option>`)
    .join(
      "",
    )}</select></label><label class="np-wide">What should they decide or do afterwards?<input id="newGoal" name="goal" maxlength="300" placeholder="Optional: approve the pilot, pick an option, try it this week" autocomplete="off"></label><label class="np-wide">Which points must it make?<textarea id="newPoints" name="points" rows="2" maxlength="4000" placeholder="Optional: three to five points, and the numbers or results that back them"></textarea></label><label class="np-wide">What else should your agent know?<textarea id="newContext" name="context" rows="2" maxlength="20000" placeholder="Optional: background, what you already know, what to avoid"></textarea></label><label class="np-wide">Anything to draw on?<textarea id="newNotes" name="notes" rows="2" maxlength="20000" placeholder="Optional: pasted notes, or links one per line"></textarea></label><p class="share-note np-wide">Leave a question blank and your agent asks it on the deck's board before it writes. Saved as materials/brief.md. The first-draft request is queued on the deck's Edit page as your note: send it when your agent is listening. ${escapeHtml(APP_NAME)} runs no agent of its own.</p></div><div class="share-grid np-section" id="newExistingFields" data-start="existing" hidden><label class="np-wide">PowerPoint file<input id="newFile" name="file" type="file" accept=".pptx,${PPTX_MIME}"></label><label class="np-wide">Or a Google Slides link<input id="newLink" name="link" type="url" placeholder="https://docs.google.com/presentation/d/…" autocomplete="off"></label><p class="share-note np-wide">Imports the content, not the look: titles, bullets, links, pictures, tables and speaker notes land on the pack's templates. Charts, SmartArt, drawn shapes, video and animations are listed for you to rebuild. A Google link is read with your Google login and nothing is written to Drive.</p></div><fieldset class="np-packs library-new-packs" id="newPacks" role="radiogroup" aria-label="Design pack"></fieldset><fieldset class="np-styles" id="newStyles" role="radiogroup" aria-label="Colour style" hidden></fieldset><p class="share-note library-new-where" id="newWhere"></p><div class="share-status" id="newStatus" role="status"></div><div class="share-actions"><button class="share-cancel" id="newCancel" type="button">Cancel</button><button class="button" id="newCreate" type="submit">Create deck</button></div></form><div class="share-card library-new-card" id="newDone" hidden><div class="share-head"><div><div class="share-kicker" id="newDoneKicker">Created</div><h2 id="newDoneTitle">Your deck is ready</h2></div></div><div id="newDoneBody"></div><div class="share-actions"><button class="share-cancel" id="newDoneClose" type="button">Back to the library</button><button class="button" id="newDoneOpen" type="button">Open the Edit page</button></div></div></div>
<div class="share-overlay" id="deleteDialog" role="dialog" aria-modal="true" aria-labelledby="deleteTitle" hidden><div class="share-card"><div class="share-head"><div><div class="share-kicker">Move to Trash</div><h2 id="deleteTitle">Delete this deck?</h2></div></div><p class="share-note" id="deleteWhat"></p><p class="share-note">The folder moves to the Trash and is removed for good after ${TRASH_DAYS} days. Restore it from the Trash before then.</p><div class="share-status" id="deleteStatus" role="status"></div><div class="share-actions"><button class="share-cancel" id="deleteCancel" type="button">Cancel</button><button class="button button-danger" id="deleteConfirm" type="button">Move to Trash</button></div></div></div>
<div class="library-toast" id="toast" role="status" aria-live="polite" hidden></div>
<script id="library-config" type="application/json">${config}</script>
<script src="/library.js"></script>
</body>
</html>`;
}

export function createTrashHtml() {
  const config = JSON.stringify({
    appName: APP_NAME,
    cli: CLI_BIN,
    eventsKey: LIBRARY_EVENTS_KEY,
    days: TRASH_DAYS,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Trash · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
</head>
<body class="lavish library">
<div class="bar">${appBarStartHtml({ active: "library" })}</div>
<main class="library-main">
<div class="library-banner" id="serverBanner" role="status" hidden></div>
<div class="trash-head"><a class="deck-link" href="/">Back to the library</a><h1>Trash</h1><p>Deleted decks wait here for ${TRASH_DAYS} days, then they are removed for good. Restore puts a deck back in its folder and the library.</p></div>
<div class="trash-list" id="entries"></div>
<div class="library-empty" id="empty" hidden><h2>The Trash is empty</h2><p>Decks you delete from the library wait here for ${TRASH_DAYS} days.</p></div>
</main>
<div class="share-overlay" id="forgetDialog" role="dialog" aria-modal="true" aria-labelledby="forgetTitle" hidden><div class="share-card"><div class="share-head"><div><div class="share-kicker">Delete forever</div><h2 id="forgetTitle">Remove this deck for good?</h2></div></div><p class="share-note" id="forgetWhat"></p><p class="share-note">Its folder and every file in it are removed now. This cannot be undone.</p><div class="share-status" id="forgetStatus" role="status"></div><div class="share-actions"><button class="share-cancel" id="forgetCancel" type="button">Cancel</button><button class="button button-danger" id="forgetConfirm" type="button">Delete forever</button></div></div></div>
<div class="library-toast" id="toast" role="status" aria-live="polite" hidden></div>
<script id="trash-config" type="application/json">${config}</script>
<script src="/trash.js"></script>
</body>
</html>`;
}

// A deck page that could not open: the shared bar, what went wrong, and the way back.
function createDeckErrorHtml(dir, message) {
  let deck = null;
  try {
    deck = { id: deckId(dir), title: deckTitle(dir) };
  } catch {
    // The bar shows no deck title.
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(deck?.title || "Deck")} · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
</head>
<body class="lavish library">
<div class="bar">${appBarStartHtml({ active: "edit", deck })}</div>
<main class="library-main"><div class="library-empty"><h2>This deck could not open</h2><p>${escapeHtml(message)}</p><p><a class="deck-link" href="/">Back to the library</a></p></div></main>
</body>
</html>`;
}

// Where the review chrome keeps a session's queued notes (src/chrome-client.js `queueStorageKey`).
// The library writes the first-draft request there before it opens the Edit page, so the request
// is the user's own queued note, sent (or removed) like any other.
export const QUEUED_STORAGE_PREFIX = "lavish-axi:queued:";

// The New deck dialog's pack cards: id, name, colour styles, swatches and the principles summary.
function packsForForm(env) {
  return listAllPacks(env).map((pack) => {
    const card = packCard(pack);
    return {
      name: card.id,
      label: card.name,
      source: card.source,
      themes: card.themes,
      styles: card.styles,
      sample_template: card.sample_template,
      swatches: card.swatches.slice(0, 8).map(({ name, value }) => ({ name, value })),
      fonts: card.fonts,
      summary: card.summary,
      highlights: card.highlights,
    };
  });
}

function sendError(res, error) {
  if (error instanceof AxiError) {
    const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
    res.status(status).json({ error: error.message, help: error.suggestions || [] });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
}

// A .pptx upload is read as the raw request body, drained to its end before a 413 so the browser
// sees the answer rather than a reset connection (the attachment upload does the same).
function readUploadBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else chunks.length = 0;
    });
    req.on("end", () => resolve(total > maxBytes ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * @param {import("express").Express} app
 * @param {{
 *   stateDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   isSameOrigin: (req: import("express").Request) => boolean,
 *   resolveAsset: (root: string, assetPath: string) => Promise<string | null>,
 *   openSession?: (file: string) => Promise<{ url: string, status: string }>,
 *   openPath?: (target: string) => Promise<unknown>,
 *   now?: () => number,
 *   google?: { fetchImpl?: typeof fetch, mintToken?: () => Promise<string> },
 *   hostedLibrary?: ReturnType<typeof createHostedLibrary>,
 * }} options
 */
export function mountLibrary(
  app,
  {
    stateDir,
    env = process.env,
    isSameOrigin,
    resolveAsset,
    openSession,
    openPath,
    now = Date.now,
    google = {},
    hostedLibrary = createHostedLibrary({ env, now }),
  },
) {
  // A deck deleted 30 days ago or more goes when the server starts.
  purgeTrashQuietly({ stateDir, now: now() });
  const openOnDesktop = openPath ?? (async (target) => (await import("open")).default(target));
  const deckFor = (req, res) => {
    const dir = findDeck(req.params.id, stateDir, env);
    if (!dir) res.status(404).json({ error: "That deck is not in the library", help: ["Reload the library"] });
    return dir;
  };
  const sameOrigin = (req, res) => {
    if (isSameOrigin(req)) return true;
    res.status(403).json({ error: "cross-origin request rejected" });
    return false;
  };

  app.get("/", (_req, res) => {
    res.type("html").send(createLibraryHtml());
  });

  // The Designs pages: every pack, its principles, and making your own (design-routes.js).
  mountDesigns(app, { env, isSameOrigin, resolveAsset });
  // Exporting from the deck view, and an old Export page link (export-routes.js).
  mountDeckExport(app, { resolveDeck: (id) => findDeck(id, stateDir, env), isSameOrigin });

  // The nav's Edit page: build the review file and open the deck's review session. Opening is the
  // user's own request, so it reopens a session they ended; a navigation from another site (which
  // browsers mark with Sec-Fetch-Site) never gets that far.
  app.get("/deck/:id/edit", async (req, res) => {
    const site = String(req.get("sec-fetch-site") || "");
    if (site === "cross-site" || site === "same-site") {
      res.status(403).type("text").send("Open this deck from the library");
      return;
    }
    const dir = findDeck(req.params.id, stateDir, env);
    if (!dir) {
      res.redirect(303, "/");
      return;
    }
    try {
      const { runReview } = await import("./review.js");
      const { review } = await runReview([path.join(dir, DECK_HTML)]);
      registerDeckForFile(review, stateDir);
      const session = await openSession(review);
      const url = new URL(session.url);
      // An export link (`?export=`, export-routes.js) opens the deck's export panel there.
      const wanted = String(req.query.export ?? "");
      if (/^[a-z]{1,12}$/.test(wanted)) url.searchParams.set("export", wanted);
      // Stay on the address the browser used (loopback or the tailnet name).
      res.redirect(303, `${url.pathname}${url.search}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res
        .status(error instanceof AxiError ? 400 : 500)
        .type("html")
        .send(createDeckErrorHtml(dir, message));
    }
  });

  app.get("/library.js", async (_req, res, next) => {
    try {
      res.type("application/javascript").send(await readFile(libraryClientUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/library.css", async (_req, res, next) => {
    try {
      res.type("text/css").send(await readFile(libraryCssUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/library", async (_req, res) => {
    try {
      // Listing the trash purges it; the count labels the library's Trash link.
      const trash = listTrash({ stateDir, now: now() }).length;
      res.json({
        decks: listLibrary(stateDir, env),
        roots: libraryRoots(stateDir, env),
        new_deck_root: libraryRoots(stateDir, env)[0] ?? defaultLibraryRoot(env),
        packs: packsForForm(env),
        default_pack: defaultPackName(),
        // Which deck pages exist, so a card links to them instead of a fallback.
        pages: DECK_PAGES,
        trash,
        // Decks in the hosting app, when this computer is set up to reach one.
        hosted: await hostedLibrary(),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/library/thumb/:id", (req, res) => {
    const dir = deckFor(req, res);
    if (!dir) return;
    try {
      res.setHeader("content-security-policy", DECK_FILE_POLICY);
      res.setHeader("cache-control", "no-cache");
      res.type("html").send(thumbnailHtml(dir, `/library/files/${req.params.id}/`));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get(/^\/library\/files\/([0-9a-f]{16})\/(.+)$/, async (req, res, next) => {
    try {
      const dir = findDeck(req.params[0], stateDir, env);
      if (!dir) {
        res.status(404).send("Not found");
        return;
      }
      const file = await resolveAsset(dir, decodeURIComponent(req.params[1]));
      if (!file) {
        res.status(403).send("Forbidden");
        return;
      }
      res.setHeader("content-security-policy", DECK_FILE_POLICY);
      res.sendFile(file, { dotfiles: "deny" });
    } catch (error) {
      next(error);
    }
  });

  // New deck: starter slides, or (start "prompt") a starter deck waiting for its first draft, with
  // the first-draft request the library queues on the deck's board (new-deck.js).
  app.post("/api/library/new", async (req, res) => {
    if (!sameOrigin(req, res)) return;
    try {
      const { runNew } = await import("./scaffold.js");
      const start = String(req.body?.start ?? "starter");
      if (start !== "starter" && start !== "prompt") {
        throw new AxiError("start must be starter or prompt", "VALIDATION_ERROR");
      }
      const name = String(req.body?.name ?? "");
      const title = String(req.body?.title ?? "").trim() || name.trim();
      const pack = String(req.body?.pack ?? "").trim();
      const theme = String(req.body?.theme ?? "").trim();
      let fields = null;
      if (start === "prompt") {
        const { readPromptFields } = await import("./new-deck.js");
        // Checked before anything is written, so a missing brief leaves no half-made deck.
        fields = readPromptFields(req.body ?? {});
      }
      const dir = newDeckFolder(name, stateDir, env);
      const args = [dir, "--title", title];
      if (pack) args.push("--design", pack);
      if (theme) args.push("--theme", theme);
      const created = runNew(args);
      const { id } = addDeck(dir, stateDir);
      if (!fields) {
        res.json({ id, dir, deck: created.deck, design: created.design });
        return;
      }
      const { startFromPrompt } = await import("./new-deck.js");
      const started = startFromPrompt(dir, title, req.body ?? {});
      // The Edit page opens the review file's session; its key names where the queued note goes.
      const { runReview } = await import("./review.js");
      const { review } = await runReview([path.join(dir, DECK_HTML)]);
      const key = sessionKey(await canonicalFile(review));
      res.json({
        id,
        dir,
        deck: created.deck,
        design: created.design,
        brief: started.brief,
        links: started.links,
        guidelines: started.guidelines,
        first_draft: {
          storage_key: `${QUEUED_STORAGE_PREFIX}${key}`,
          prompt: { uid: "", prompt: started.request, selector: "", tag: "message", text: "Freeform message" },
          ask: `Build the deck in ${dir}`,
          command: `${CLI_BIN} deck poll ${dir}`,
        },
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  // From an existing deck: a .pptx as the raw body (name, title, pack and theme in the query), or
  // JSON { link } naming a Google Slides deck, which Drive exports as a .pptx (one read-only GET).
  app.post("/api/library/import", async (req, res) => {
    if (!sameOrigin(req, res)) return;
    try {
      const { importPptx, PPTX_LIMITS } = await import("./import-pptx.js");
      const isJson = req.is("application/json");
      const fields = isJson ? (req.body ?? {}) : req.query;
      let buffer;
      let sourceLabel;
      if (isJson) {
        const { exportGoogleSlidesAsPptx, googleCredentials, googleSlidesFileId } = await import("./google-slides.js");
        const fileId = googleSlidesFileId(String(fields.link ?? ""));
        if (!fileId) {
          throw new AxiError("That is not a Google Slides link", "VALIDATION_ERROR", [
            "Paste the deck's address from the browser: https://docs.google.com/presentation/d/…",
          ]);
        }
        newDeckFolder(String(fields.name ?? ""), stateDir, env);
        const credentials = await googleCredentials({
          env,
          ...(google.mintToken ? { mintToken: google.mintToken } : {}),
        });
        buffer = await exportGoogleSlidesAsPptx(fileId, { credentials, fetchImpl: google.fetchImpl ?? fetch });
        sourceLabel = `Google Slides ${fileId}`;
      } else {
        buffer = await readUploadBody(req, PPTX_LIMITS.maxFileBytes);
        if (!buffer) {
          res.status(413).json({
            error: `The deck is larger than the ${PPTX_LIMITS.maxFileBytes / 1024 / 1024} MB import limit`,
            help: ["Remove large videos or pictures and save it again"],
          });
          return;
        }
        sourceLabel =
          String(fields.file ?? "")
            .trim()
            .slice(0, 200) || "an uploaded .pptx";
      }
      const name = String(fields.name ?? "");
      const dir = newDeckFolder(name, stateDir, env);
      const imported = importPptx(buffer, dir, {
        design: String(fields.pack ?? "").trim() || null,
        theme: String(fields.theme ?? "").trim() || null,
        title: String(fields.title ?? "").trim(),
        sourceLabel,
      });
      const { id } = addDeck(dir, stateDir);
      res.json({ id, dir, ...imported });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/library/:id/present", async (req, res) => {
    if (!sameOrigin(req, res)) return;
    const dir = deckFor(req, res);
    if (!dir) return;
    try {
      const { runPresent } = await import("./present.js");
      const built = await runPresent([dir]);
      await openOnDesktop(built.present);
      res.json({
        present: built.present,
        slides: built.slides,
        ...(built.warnings ? { warnings: built.warnings } : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/library/:id/reveal", async (req, res) => {
    if (!sameOrigin(req, res)) return;
    const dir = deckFor(req, res);
    if (!dir) return;
    try {
      await openOnDesktop(dir);
      res.json({ dir });
    } catch (error) {
      sendError(res, error);
    }
  });

  // Delete moves the folder to the trash; it never removes a file (trash.js).
  app.post("/api/library/:id/delete", (req, res) => {
    if (!sameOrigin(req, res)) return;
    const dir = deckFor(req, res);
    if (!dir) return;
    try {
      res.json(trashDeck(dir, { stateDir, env, now: now() }));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/trash", (_req, res) => {
    res.type("html").send(createTrashHtml());
  });

  app.get("/trash.js", async (_req, res, next) => {
    try {
      res.type("application/javascript").send(await readFile(trashClientUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/trash", (_req, res) => {
    try {
      res.json({ days: TRASH_DAYS, entries: listTrash({ stateDir, now: now() }) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/trash/:id/restore", (req, res) => {
    if (!sameOrigin(req, res)) return;
    try {
      res.json(restoreDeck(req.params.id, { stateDir }));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/trash/:id/delete", (req, res) => {
    if (!sameOrigin(req, res)) return;
    try {
      res.json(deleteForever(req.params.id, { stateDir }));
    } catch (error) {
      sendError(res, error);
    }
  });
}
