// Who may do what with a hosted deck. The shape follows tellr's per-deck contributors, said in this
// project's own words: the person who first published a deck owns it and always manages it, and
// every other person holds one level on it. Opening the hosting app at all is the platform's own
// check, before any request reaches this module.
//
//   CAN_VIEW    see the deck, its slides and its comments, and comment and reply
//   CAN_EDIT    also resolve and reopen comments, and publish a new version of the deck
//   CAN_MANAGE  also change who has access
//
// A caller without a level on a deck is told the deck does not exist, so deck names never leak.
import { AxiError } from "axi-sdk-js";

export const LEVELS = ["CAN_VIEW", "CAN_EDIT", "CAN_MANAGE"];

/** The lowest level each action needs. */
const ACTION_LEVEL = {
  read: "CAN_VIEW",
  comment: "CAN_VIEW",
  resolve: "CAN_EDIT",
  publish: "CAN_EDIT",
  manage: "CAN_MANAGE",
};

/** `view`, `edit`, `manage` (any case, with or without `CAN_`) to the level's name. */
export function parseLevel(text) {
  const name = String(text ?? "")
    .trim()
    .toUpperCase()
    .replace(/^CAN_/, "");
  const level = `CAN_${name}`;
  if (!LEVELS.includes(level)) {
    throw new AxiError(`Unknown access level "${text}"`, "VALIDATION_ERROR", ["Use view, edit or manage"]);
  }
  return level;
}

/** A principal's comparable form: e-mail addresses and ids compare without case or spaces. */
export function principalKey(principal) {
  return String(principal ?? "")
    .trim()
    .toLowerCase();
}

/**
 * `email=view` (or `id=edit`) to `{ principal, level }`.
 * @param {string} text
 */
export function parseGrant(text) {
  const at = String(text).lastIndexOf("=");
  if (at <= 0) {
    throw new AxiError(`A grant reads <person>=view|edit|manage, not "${text}"`, "VALIDATION_ERROR");
  }
  const principal = principalKey(String(text).slice(0, at));
  if (!principal) throw new AxiError(`A grant needs a person: "${text}"`, "VALIDATION_ERROR");
  return { principal, level: parseLevel(String(text).slice(at + 1)) };
}

function rank(level) {
  return LEVELS.indexOf(level);
}

/**
 * The highest level a caller holds on a deck, or null for none.
 * @param {{ principal: string } | null} caller
 * @param {{ owner: string, grants?: { principal: string, level: string }[] }} meta
 */
export function levelFor(caller, meta) {
  if (!caller?.principal || !meta) return null;
  const who = principalKey(caller.principal);
  if (who === principalKey(meta.owner)) return "CAN_MANAGE";
  let best = null;
  for (const grant of meta.grants ?? []) {
    if (principalKey(grant.principal) !== who || !LEVELS.includes(grant.level)) continue;
    if (best === null || rank(grant.level) > rank(best)) best = grant.level;
  }
  return best;
}

/** Whether a caller may take an action (`read`, `comment`, `resolve`, `publish`, `manage`) on a deck. */
export function can(caller, meta, action) {
  const needed = ACTION_LEVEL[action];
  if (!needed) throw new Error(`Unknown hosted action: ${action}`);
  const level = levelFor(caller, meta);
  return level !== null && rank(level) >= rank(needed);
}

/**
 * Merge grants: a later grant for the same principal replaces the earlier one, and the owner is
 * never listed (the owner always manages).
 */
export function mergeGrants(owner, current, added) {
  const byPrincipal = new Map();
  for (const grant of [...(current ?? []), ...(added ?? [])]) {
    const principal = principalKey(grant.principal);
    if (!principal || principal === principalKey(owner)) continue;
    byPrincipal.set(principal, { principal, level: parseLevel(grant.level) });
  }
  return [...byPrincipal.values()];
}
