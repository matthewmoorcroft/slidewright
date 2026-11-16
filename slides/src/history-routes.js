// The History page and its routes, mounted into the review server:
//
//   GET  /deck/:id/history                  the nav's History page for a library deck
//   GET  /deck-history.js                   its client script
//   GET  /api/deck-history/:id              the deck's snapshots, newest first
//   GET  /api/deck-history/:id/compare      which slides differ between two versions (?a=&b=)
//   POST /api/deck-history/:id/restore      restore a snapshot (the current deck is snapshotted first)
//   POST /api/deck-history/:id/snapshot     take a snapshot now
//   GET  /deck-history/:id/view/:ref/<path> a read-only view of a snapshot, or `current`
//
// Only a deck in the library resolves by id. The id is not a secret, so restore and snapshot are
// same-origin guarded like prompts. Views are served under a CSP sandbox without
// allow-same-origin, so a snapshot's own scripts run with an opaque origin and can never call
// these routes.
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import * as cheerio from "cheerio";

import { appBarStartHtml, deckDesignFor } from "./app-nav.js";
import { DECK_HTML } from "./deck-config.js";
import { deckHistoryPage } from "./history-client.js";
import { APP_MARK_SVG, APP_NAME } from "./identity.js";
import { deckTitle } from "./library.js";
import {
  compareSnapshots,
  describeSince,
  listSnapshots,
  resolveSnapshot,
  restoreSnapshot,
  snapshotFolder,
  takeSnapshot,
} from "./snapshots.js";

const VIEW_CONTENT_SECURITY_POLICY = "sandbox allow-scripts";
const VIEW_ROUTE = /^\/deck-history\/([0-9a-f]{16})\/view\/([^/]+)\/(.+)$/;
// A sandboxed view has an opaque origin, so its fonts are cross-origin requests. Fonts alone are
// readable from anywhere; the deck's HTML and data stay same-origin only.
const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;
// Only the one slide shows, at its native 1280x720, whatever the pack does to body.deck.
const SINGLE_SLIDE_STYLE =
  "<style>html,body{margin:0!important;padding:0!important;width:1280px!important;height:720px!important;min-height:0!important;overflow:hidden!important;display:block!important;background:transparent!important}.slide{margin:0!important}</style>";

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The deck with every top-level slide but slide `n` removed, or null when there is no slide `n`. */
export function singleSlideHtml(html, n) {
  const $ = cheerio.load(html);
  const slides = $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0);
  if (!Number.isInteger(n) || n < 1 || n > slides.length) return null;
  slides.forEach((element, i) => {
    if (i !== n - 1) $(element).remove();
  });
  $(".ls-add-slide").remove();
  if ($("head").length) $("head").append(SINGLE_SLIDE_STYLE);
  else $.root().prepend(SINGLE_SLIDE_STYLE);
  return $.html();
}

/** The History page: the shared top bar, then the panel the client script builds. */
export function createHistoryHtml({ id, title, design = null }) {
  const config = JSON.stringify({ appName: APP_NAME, id, title, editUrl: `/deck/${id}/edit` }).replaceAll(
    "<",
    "\\u003c",
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>History · ${escapeHtml(title)} · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
</head>
<body class="lavish deck-history">
<div class="bar">${appBarStartHtml({ active: "history", deck: { id, title, design } })}<div class="spacer" aria-hidden="true"></div><span id="deckHistoryBarSlot"></span></div>
<main id="deckHistoryRoot" class="dh-root"></main>
<script id="deck-history-config" type="application/json">${config}</script>
<script src="/deck-history.js"></script>
</body>
</html>`;
}

/** A file under `root` (after realpath), or null when it is missing or escapes the root. */
function confinedFile(root, rel) {
  let base;
  let target;
  try {
    base = realpathSync(root);
    target = realpathSync(path.resolve(base, rel));
  } catch {
    return null;
  }
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) return null;
  return statSync(target).isFile() ? target : null;
}

function listing(deckDir) {
  const { snapshots, notes, unreadable } = listSnapshots(deckDir);
  return {
    snapshots: snapshots.map((entry) => ({
      id: entry.id,
      created_at: entry.created_at,
      trigger: entry.trigger,
      round: entry.round ?? null,
      summary: entry.summary ?? "",
      label: entry.label ?? "",
      source: entry.source ?? null,
      slide_count: entry.slide_count ?? null,
      since_previous: describeSince(entry.since_previous),
      exists: entry.exists,
    })),
    notes: notes.map((note) => ({
      kind: "note",
      id: note.id,
      created_at: note.created_at,
      trigger: note.trigger,
      summary: note.summary ?? "",
    })),
    unreadable,
  };
}

function sendError(res, error) {
  const code = /** @type {any} */ (error)?.code;
  const status = code === "NOT_FOUND" ? 404 : code === "VALIDATION_ERROR" ? 400 : 500;
  res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
}

/**
 * @param {import("express").Express} app
 * @param {{ resolveDeck: (id: string) => string | null, isSameOrigin: (req: import("express").Request) => boolean }} options
 */
export function registerDeckHistoryRoutes(app, { resolveDeck, isSameOrigin }) {
  const clientScript = `(${deckHistoryPage.toString()})();\n`;

  function deckFor(req, res) {
    const dir = resolveDeck(String(req.params.id));
    if (!dir) res.status(404).json({ error: "That deck is not in the library" });
    return dir;
  }

  app.get("/deck/:id/history", (req, res) => {
    const dir = resolveDeck(String(req.params.id));
    if (!dir) {
      res.redirect(303, "/");
      return;
    }
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
    res.type("html").send(createHistoryHtml({ id: req.params.id, title: deckTitle(dir), design: deckDesignFor(dir) }));
  });

  app.get("/deck-history.js", (_req, res) => {
    res.type("application/javascript").set("cache-control", "no-cache").send(clientScript);
  });

  app.get("/api/deck-history/:id", (req, res) => {
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    try {
      res.json({ dir: deckDir, title: deckTitle(deckDir), ...listing(deckDir) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/deck-history/:id/compare", (req, res) => {
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    try {
      res.json(compareSnapshots(deckDir, String(req.query.a ?? ""), String(req.query.b ?? "current")));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/deck-history/:id/restore", (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: "cross-origin restore rejected" });
      return;
    }
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    const id = String(req.body?.id ?? "");
    try {
      // The page restores only a full id from its list, never a prefix.
      if (resolveSnapshot(deckDir, id).id !== id) {
        res.status(400).json({ error: "Name a snapshot by its full id" });
        return;
      }
      res.json({ status: "restored", ...restoreSnapshot(deckDir, id), ...listing(deckDir) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/deck-history/:id/snapshot", (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: "cross-origin snapshot rejected" });
      return;
    }
    const deckDir = deckFor(req, res);
    if (!deckDir) return;
    const label = String(req.body?.label ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    try {
      const taken = takeSnapshot(deckDir, { trigger: "manual", summary: label || "Saved from History", label });
      res.json({ status: "taken", id: taken.id, ...listing(deckDir) });
    } catch (error) {
      sendError(res, error);
    }
  });

  // Read-only views. `current` is the live deck folder; any other ref must be a snapshot id from
  // the index. An imported backup holds only deck.html, so its images and fonts come from the deck.
  app.get(VIEW_ROUTE, (req, res, next) => {
    try {
      const [, id, rawRef, rawRest] = /** @type {RegExpMatchArray} */ (VIEW_ROUTE.exec(req.path));
      const deckDir = resolveDeck(id);
      const ref = decodeURIComponent(rawRef);
      const rel = decodeURIComponent(rawRest);
      if (!deckDir) {
        res.status(404).send("Not found");
        return;
      }
      const roots = [];
      if (ref === "current") roots.push(deckDir);
      else {
        let entry = null;
        try {
          entry = resolveSnapshot(deckDir, ref);
        } catch {
          // Unknown or ambiguous: not found below.
        }
        if (!entry || entry.id !== ref) {
          res.status(404).send("Not found");
          return;
        }
        roots.push(snapshotFolder(deckDir, entry));
        if (entry.assets === "deck") roots.push(deckDir);
      }
      const file = roots.map((root) => confinedFile(root, rel)).find(Boolean);
      if (!file) {
        res.status(404).send("Not found");
        return;
      }
      res.setHeader("content-security-policy", VIEW_CONTENT_SECURITY_POLICY);
      res.setHeader("cache-control", "no-store");
      if (FONT_FILE.test(file)) res.setHeader("access-control-allow-origin", "*");
      if (rel === DECK_HTML && req.query.slide !== undefined) {
        const html = singleSlideHtml(readFileSync(file, "utf8"), Number(req.query.slide));
        if (html === null) {
          res.status(404).send("No such slide");
          return;
        }
        res.type("html").send(html);
        return;
      }
      res.sendFile(file, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });
}
