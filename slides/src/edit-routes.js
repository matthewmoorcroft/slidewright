// The Edit page's instant edits (instant-edits.js), mounted into the review server:
//
//   POST /api/deck-edit/:key        apply one change (`items`, direct-edit targets) as a version
//   POST /api/deck-edit/:key/undo   undo the latest Edit-page change (`snapshot`, from /last)
//   GET  /api/deck-edit/:key/last   the latest Edit-page change, while Undo can still bring it back
//
// The key names a session that reviews a deck (`<deck>/deck.review.html`). It is not a secret,
// so every route is same-origin guarded, header-less callers included: only the chrome page calls
// them, relaying the artifact's request after a real click (src/chrome-client.js). Changes to one
// deck run one at a time.
import { AxiError } from "axi-sdk-js";

import { applyInstantEdits, lastInstantEdit, undoInstantEdit } from "./instant-edits.js";
import { deckDirForReview } from "./review-target.js";

const STATUS = { VALIDATION_ERROR: 400, NOT_FOUND: 404, CONFLICT: 409 };

/**
 * @param {import("express").Express} app
 * @param {{ isSameOrigin: (req: import("express").Request) => boolean,
 *   sessionFile: (key: string) => Promise<string | null> }} options
 */
export function registerDeckEditRoutes(app, { isSameOrigin, sessionFile }) {
  /** @type {Map<string, Promise<unknown>>} the change running on each deck */
  const running = new Map();

  function oneAtATime(deckDir, work) {
    const result = (running.get(deckDir) ?? Promise.resolve()).catch(() => {}).then(work);
    running.set(deckDir, result);
    result
      .finally(() => {
        if (running.get(deckDir) === result) running.delete(deckDir);
      })
      .catch(() => {});
    return result;
  }

  function route(work) {
    return async (req, res) => {
      if (!isSameOrigin(req)) {
        res.status(403).json({ error: "cross-origin edit rejected" });
        return;
      }
      try {
        const file = /^[0-9a-f]{16}$/.test(String(req.params.key)) ? await sessionFile(String(req.params.key)) : null;
        const deckDir = file ? deckDirForReview(file) : null;
        if (!deckDir) {
          res.status(404).json({ error: "This page is not a deck's Edit page" });
          return;
        }
        res.json(await oneAtATime(deckDir, () => work(deckDir, req.body ?? {})));
      } catch (error) {
        const code = error instanceof AxiError ? /** @type {any} */ (error).code : "";
        res
          .status(/** @type {Record<string, number>} */ (STATUS)[code] ?? 500)
          .json({ error: error instanceof Error ? error.message : String(error) });
      }
    };
  }

  app.post(
    "/api/deck-edit/:key",
    route((deckDir, body) => applyInstantEdits(deckDir, body.items)),
  );
  app.post(
    "/api/deck-edit/:key/undo",
    route((deckDir, body) => undoInstantEdit(deckDir, String(body.snapshot ?? ""))),
  );
  app.get(
    "/api/deck-edit/:key/last",
    route((deckDir) => ({ last: lastInstantEdit(deckDir) })),
  );
}
