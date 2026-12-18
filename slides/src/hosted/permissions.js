// Who may do what with a hosted deck. The shape follows tellr's per-deck contributors, said in this
// project's own words: the person who first published a deck owns it and always manages it, and
// every other person holds one level on it, given to them directly, through a group they belong
// to, or to everyone who can open the app. Opening the hosting app at all is the platform's own
// check, before any request reaches this module.
//
//   CAN_VIEW    see the deck, its slides and its comments, and comment and reply
//   CAN_EDIT    also resolve and reopen comments, and change the deck in the app (its MCP tools)
//   CAN_MANAGE  also change who has access, and remove the deck
//
// The highest level a caller holds wins. A caller without one is told the deck does not exist, so
// deck names never leak. Who is in which group is the platform's to say: the server asks its
// adapter for the caller's groups on every request and never keeps the answer, so a change on the
// platform side takes effect on the next request.
import { AxiError } from "axi-sdk-js";

export const LEVELS = ["CAN_VIEW", "CAN_EDIT", "CAN_MANAGE"];

/** The levels a deck may be opened to everyone at; handing every user CAN_MANAGE is never offered. */
export const OPEN_LEVELS = ["CAN_VIEW", "CAN_EDIT"];

export const GROUP_PREFIX = "group:";

/** The lowest level each action needs. */
const ACTION_LEVEL = {
  read: "CAN_VIEW",
  comment: "CAN_VIEW",
  resolve: "CAN_EDIT",
  publish: "CAN_EDIT",
  layout: "CAN_EDIT",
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

/** A principal's comparable form: e-mail addresses, ids and group names compare without case or spaces. */
export function principalKey(principal) {
  return String(principal ?? "")
    .trim()
    .toLowerCase();
}

/** A grant's kind: stored grants without one are people, so earlier records keep their meaning. */
export function grantKind(grant) {
  return grant?.kind === "group" ? "group" : "user";
}

/**
 * `person` or `group:name` (a person's e-mail address or id, or a group's name) to
 * `{ principal, kind }`; a person's form carries no `kind`, a group's carries `kind: "group"`.
 * @param {unknown} text
 */
export function parsePrincipal(text) {
  const raw = String(text ?? "").trim();
  const isGroup = raw.toLowerCase().startsWith(GROUP_PREFIX);
  const principal = principalKey(isGroup ? raw.slice(GROUP_PREFIX.length) : raw);
  // eslint-disable-next-line no-control-regex
  if (!principal || principal.length > 300 || /[\u0000-\u001f\u007f]/.test(principal)) {
    throw new AxiError(`Name a person or ${GROUP_PREFIX}<group>, not "${raw}"`, "VALIDATION_ERROR");
  }
  return isGroup ? { principal, kind: "group" } : { principal };
}

/**
 * `email=view`, `id=edit` or `group:name=manage` to `{ principal, level }` (plus `kind` for a group).
 * @param {string} text
 */
export function parseGrant(text) {
  const at = String(text).lastIndexOf("=");
  if (at <= 0) {
    throw new AxiError(`A grant reads <person>=view|edit|manage, not "${text}"`, "VALIDATION_ERROR");
  }
  return { ...parsePrincipal(String(text).slice(0, at)), level: parseLevel(String(text).slice(at + 1)) };
}

/**
 * `view`, `edit` or `none` to the level a deck is opened to everyone at, or null for private.
 * @param {unknown} text
 */
export function parseOpenLevel(text) {
  const word = String(text ?? "")
    .trim()
    .toLowerCase();
  if (word === "none" || word === "private") return null;
  const level = parseLevel(word);
  if (!OPEN_LEVELS.includes(level)) {
    throw new AxiError("A deck can be opened to everyone at view or edit, never manage", "VALIDATION_ERROR", [
      "Use view, edit or none",
    ]);
  }
  return level;
}

/**
 * A request's access change, read from JSON (the MCP tool and the HTTP route share it): grants
 * `{ principal, kind?, level }` where level `none` takes the grant away, `revoke` entries
 * `{ principal, kind? }`, and `open_to_app` as `view`, `edit` or `none`.
 * @param {{ grants?: unknown, revoke?: unknown, open_to_app?: unknown }} request
 * @returns {{ grants: { principal: string, kind?: string, level: string }[], revoke: { principal: string, kind?: string }[], open: string | null | undefined }}
 */
export function parseAccessChange(request) {
  const list = (value, name) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new AxiError(`${name} must be a list`, "VALIDATION_ERROR");
    return value;
  };
  const entry = (item) => {
    if (!item || typeof item !== "object" || typeof item.principal !== "string") {
      throw new AxiError("Each entry needs a principal", "VALIDATION_ERROR");
    }
    if (item.kind !== undefined && item.kind !== "user" && item.kind !== "group") {
      throw new AxiError('kind is "user" or "group"', "VALIDATION_ERROR");
    }
    // A plain `group:` prefix in the text and an explicit kind both name a group; they must agree.
    const named = parsePrincipal(item.principal);
    if (item.kind === "group" && named.kind !== "group") return { principal: named.principal, kind: "group" };
    if (item.kind === "user" && named.kind === "group") {
      throw new AxiError(`"${item.principal}" names a group but kind says user`, "VALIDATION_ERROR");
    }
    return named;
  };
  const grants = [];
  const revoke = list(request.revoke, "revoke").map(entry);
  for (const item of list(request.grants, "grants")) {
    const who = entry(item);
    if (String(item.level ?? "").toLowerCase() === "none") revoke.push(who);
    else grants.push({ ...who, level: parseLevel(item.level) });
  }
  const open =
    request.open_to_app === undefined || request.open_to_app === null ? undefined : parseOpenLevel(request.open_to_app);
  return { grants, revoke, open };
}

function rank(level) {
  return LEVELS.indexOf(level);
}

/**
 * The highest level a caller holds on a deck, or null for none: as the owner, through a grant to
 * them, through a grant to a group in `caller.groups`, or through the deck's open-to-everyone level.
 * @param {{ principal: string, groups?: string[] } | null} caller
 * @param {{ owner: string, grants?: { principal: string, kind?: string, level: string }[], open_to_app?: string | null }} meta
 */
export function levelFor(caller, meta) {
  if (!caller?.principal || !meta) return null;
  const who = principalKey(caller.principal);
  if (who === principalKey(meta.owner)) return "CAN_MANAGE";
  const groups = new Set((caller.groups ?? []).map(principalKey));
  let best = OPEN_LEVELS.includes(meta.open_to_app ?? "") ? meta.open_to_app : null;
  for (const grant of meta.grants ?? []) {
    if (!LEVELS.includes(grant.level)) continue;
    const key = principalKey(grant.principal);
    const applies = grantKind(grant) === "group" ? groups.has(key) : key === who;
    if (applies && (best === null || rank(grant.level) > rank(best))) best = grant.level;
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

/** A grant's identity: a person and a group of the same name are different grants. */
const grantId = (grant) => `${grantKind(grant)}:${principalKey(grant.principal)}`;

/** A stored grant: people carry no `kind`, so a record written before groups reads the same. */
const stored = (grant) => ({
  principal: principalKey(grant.principal),
  ...(grantKind(grant) === "group" ? { kind: "group" } : {}),
  level: parseLevel(grant.level),
});

/**
 * Merge grants: a later grant for the same person or group replaces the earlier one, and the
 * owner is never listed (the owner always manages).
 */
export function mergeGrants(owner, current, added) {
  const byId = new Map();
  for (const grant of [...(current ?? []), ...(added ?? [])]) {
    if (!principalKey(grant.principal)) continue;
    if (grantKind(grant) === "user" && principalKey(grant.principal) === principalKey(owner)) continue;
    byId.set(grantId(grant), stored(grant));
  }
  return [...byId.values()];
}

/** The grants left after taking `removed` (people or groups) away; also the ones that were not there. */
export function withoutGrants(current, removed) {
  const gone = new Set(removed.map(grantId));
  const present = new Set((current ?? []).map(grantId));
  return {
    grants: (current ?? []).filter((grant) => !gone.has(grantId(grant))),
    removed: removed.filter((who) => present.has(grantId(who))),
    absent: removed.filter((who) => !present.has(grantId(who))),
  };
}

/** Who holds what on a deck, for the people who may change it: the owner first. */
export function describeAccess(meta) {
  return {
    deck: meta.id,
    title: meta.title,
    owner: meta.owner,
    open_to_app: meta.open_to_app ?? null,
    access: [
      { principal: meta.owner, kind: "user", level: "CAN_MANAGE", owner: true },
      ...(meta.grants ?? []).map((grant) => ({
        principal: grant.principal,
        kind: grantKind(grant),
        level: grant.level,
      })),
    ],
  };
}
