// The Edit page's slide toolbar on a hosted deck. Each click, or one text-editing session, is one
// request that carries the toolbar's own items and the hash of every slide it touches; it goes
// through the same path an agent's apply_ops takes, so it is refused when a slide changed since
// the page read it, and it lands as a version for everyone at once, signed with the caller and
// named for what it did. There is no draft: the toolbar changes the deck people are looking at.
//
// Undo is a restore, never a deletion: it puts back the version before the caller's own latest
// change, as a new version, and only while that change is still the deck's newest.
import { AxiError } from "axi-sdk-js";

import { isInstantEdit } from "../apply-ops.js";
import { applyOpsProducer, parseItems, touchedBy } from "./edits.js";
import { principalKey } from "./permissions.js";

/** The version `action` of a change made from the toolbar, which is the one Undo may take back. */
export const TOOLBAR_ACTION = "toolbar";

/** A slide's id, number and hash, which the page needs to send its next change. */
const slideRefs = (slides) =>
  slides.map((slide) => ({ number: slide.number, slide_id: slide.slide_id, hash: slide.hash }));

/**
 * The caller's latest toolbar change, while it is still the deck's newest version.
 * @param {ReturnType<typeof import("./deck-store.js").createDeckStore>} store
 */
function undoable(store, caller, deck) {
  const [newest] = store.listVersions(caller, deck, { limit: 1 }).versions;
  if (!newest || newest.version < 2 || newest.action !== TOOLBAR_ACTION) return null;
  if (newest.author !== principalKey(caller.principal)) return null;
  return { version: newest.version, summary: newest.note };
}

/**
 * What the toolbar needs to draw and to send its next change: the version, each slide's hash and
 * the change Undo would take back. Needs CAN_EDIT, so a viewer is refused and never offered it.
 */
export function toolbarState(store, caller, deck) {
  const working = store.workingCopy(caller, deck);
  return {
    deck: working.meta.id,
    version: working.meta.versions.at(-1).version,
    slides: slideRefs(working.slides),
    undo: undoable(store, caller, deck),
  };
}

/**
 * Apply one toolbar change as a version.
 * @param {{ items?: unknown, base?: Record<string, string> }} request `base` maps each slide the items touch to the hash the page last read
 */
export async function applyToolbarEdits(store, caller, deck, request) {
  const items = parseItems(request.items);
  const refused = items.find(({ target }) => !isInstantEdit(target));
  if (refused) {
    throw new AxiError(
      `Item ${refused.n} is not a toolbar change: use apply_ops over MCP for that`,
      "VALIDATION_ERROR",
    );
  }
  const result = await store.change({
    caller,
    deck,
    action: TOOLBAR_ACTION,
    touches: touchedBy(items),
    base: request.base && typeof request.base === "object" ? request.base : {},
    produce: applyOpsProducer(items),
  });
  const state = toolbarState(store, caller, deck);
  return {
    deck: state.deck,
    // The version this change made, even if another landed straight after it; that one is then not
    // undoable here, because Undo takes back only the newest.
    version: result.version,
    unchanged: result.unchanged,
    summary: result.unchanged ? undefined : result.note,
    slides_touched: result.touched,
    slides: state.slides,
    undo: state.undo?.version === result.version ? state.undo : null,
  };
}

/**
 * Undo the caller's latest toolbar change by restoring the version before it, as a new version.
 * Refused when the deck has moved on or the change was someone else's: an agent's
 * restore_version, or the History page, brings back older versions.
 * @param {{ version?: unknown }} request the version the change being undone made
 */
export async function undoToolbarEdit(store, caller, deck, request) {
  const last = undoable(store, caller, deck);
  if (!last || last.version !== Number(request.version)) {
    throw new AxiError(
      "Undo can only take back your own latest change while nobody has changed the deck since",
      "CONFLICT",
      ["Reload the page; the History page or an agent's restore_version brings back older versions"],
    );
  }
  const restored = await store.restoreVersion({
    caller,
    deck,
    version: last.version - 1,
    baseVersion: last.version,
    note: `Undid: ${last.summary}`,
  });
  const state = toolbarState(store, caller, deck);
  return {
    deck: state.deck,
    version: state.version,
    summary: last.summary,
    restored_from: restored.restored_from,
    slides_touched: restored.touched,
    slides: state.slides,
    undo: state.undo,
  };
}
