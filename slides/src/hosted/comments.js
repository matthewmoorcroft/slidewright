// Comments on a hosted deck: the records, how they fold into threads, and how a comment stays
// anchored as new versions are published. This module is pure (no files, no callers); the deck
// store applies the permission checks and does the writing.
//
// A comment is a thread, kept as an append-only list of events, each its own file:
//
//   comment   a reviewer's note on one slide, as that slide was in one published version
//   reply     more words on a comment
//   claim     an agent takes the comment up: it is marked as being worked on and signed with whose
//             agent took it
//   release   the claim is given up; the comment is open again
//   resolve   the owner's side marks it dealt with (with an optional note)
//   reopen    it was not dealt with after all (with an optional note)
//
// Publishing never touches a comment. Whether a comment still fits its slide is worked out when it
// is read, by comparing the slide as the comment saw it with the slide in the newest version, so a
// comment on a slide that was deleted or changed since is flagged, never dropped.
import { AxiError } from "axi-sdk-js";

import { principalKey } from "./permissions.js";

export const COMMENT_LIMITS = { maxTextChars: 4000, maxEvents: 2000, listDefault: 50, listMax: 200 };
// `open` is a comment nobody has taken up and `claimed` one an agent is working on; both are
// unresolved.
export const COMMENT_STATUSES = ["open", "claimed", "resolved", "all"];
const EVENT_TYPES = new Set(["comment", "reply", "claim", "release", "resolve", "reopen"]);
// A claim older than this may be taken over by another agent, so an agent that stopped does not
// hold a comment for good.
export const CLAIM_STALE_MS = 2 * 60 * 60 * 1000;
const AGENT_LABEL_MAX = 60;

/** An agent's own name (such as "Claude Code") kept short and on one line, or undefined. */
export function cleanAgentLabel(value) {
  const text = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, AGENT_LABEL_MAX);
  return text || undefined;
}

/** How a claim is signed: whose agent took the comment up. */
export function claimSignature(by, agent) {
  return `${by}'s agent${agent ? ` (${agent})` : ""}`;
}

/** Where an event is kept: one file per event, numbered in the order they happened. */
export function eventPath(deckId, seq) {
  return `decks/${deckId}/comments/e${String(seq).padStart(6, "0")}.json`;
}

const ELEMENT_FIELD_MAX = { kind: 20, label: 40, excerpt: 120, selector: 512 };
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The element a comment was made on, as the Edit page's annotation names it: a kind (`element`,
 * `text`, `cell`), its label, a short excerpt and the selector that finds it. Only those strings
 * are kept, each bounded, so a record never carries more than the page shows; null when none is.
 */
export function cleanElement(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const kept = {};
  for (const [field, max] of Object.entries(ELEMENT_FIELD_MAX)) {
    const text = typeof value[field] === "string" ? value[field].replace(/\s+/g, " ").trim() : "";
    if (text) kept[field] = text.slice(0, max);
  }
  return Object.keys(kept).length ? kept : null;
}

/** The identity the Edit page gives a note when it queues it; it makes a resent note land once. */
export function cleanClientId(value) {
  return typeof value === "string" && CLIENT_ID_PATTERN.test(value) ? value : undefined;
}

/** The sequence number in an event file's name, or null for any other name. */
export function eventSeqOf(fileName) {
  const match = /^e(\d{6,})\.json$/.exec(fileName);
  return match ? Number(match[1]) : null;
}

/** A comment's or reply's text, trimmed; refuses empty, over-long and control characters. */
export function cleanText(text, { optional = false } = {}) {
  if (optional && (text === undefined || text === null || text === "")) return undefined;
  if (typeof text !== "string" || !text.trim()) {
    throw new AxiError("A comment needs some text", "VALIDATION_ERROR");
  }
  const clean = text.trim();
  if (clean.length > COMMENT_LIMITS.maxTextChars) {
    throw new AxiError(`Comment text is at most ${COMMENT_LIMITS.maxTextChars} characters`, "VALIDATION_ERROR");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(clean)) {
    throw new AxiError("Comment text holds a control character", "VALIDATION_ERROR");
  }
  return clean;
}

/**
 * An event read back from its file, or null when it is not a well-formed one (a damaged file
 * hides that one event, not the deck).
 */
export function parseEvent(bytes) {
  let event;
  try {
    event = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!event || typeof event !== "object" || !EVENT_TYPES.has(event.type)) return null;
  if (!Number.isInteger(event.seq) || event.seq < 1) return null;
  if (typeof event.by !== "string" || typeof event.at !== "string") return null;
  if (event.type === "comment") {
    if (typeof event.slide_id !== "string" || typeof event.text !== "string") return null;
    if (!Number.isInteger(event.version) || event.version < 1) return null;
  } else if (typeof event.comment_id !== "string") {
    return null;
  }
  if (event.type === "reply" && typeof event.text !== "string") return null;
  return event;
}

/** The slide records of one published version, or null when there is no such version. */
export function versionSlides(meta, version) {
  return meta.versions.find((entry) => entry.version === version)?.slides ?? null;
}

/** How one slide stands in a version, relative to the slide as a comment saw it. */
function stateIn(meta, version, slideId, hash) {
  const slides = versionSlides(meta, version) ?? [];
  const slide = slides.find((entry) => entry.slide_id === slideId);
  if (!slide) return "deleted";
  return slide.hash === hash ? "current" : "changed";
}

/**
 * Whether a comment still fits its slide in the newest version: `current`, `changed` (the slide
 * is there but its content differs from the one commented on) or `deleted`. A flag also names the
 * first version of the run it is in, so the owner knows when the slide moved on.
 */
export function anchorOf(comment, meta) {
  const latest = meta.versions.at(-1).version;
  const state = stateIn(meta, latest, comment.slide_id, comment.slide_hash);
  if (state === "current") return { state };
  let since = latest;
  for (let version = latest - 1; version > comment.version; version -= 1) {
    if (stateIn(meta, version, comment.slide_id, comment.slide_hash) !== state) break;
    since = version;
  }
  return { state, since_version: since };
}

/**
 * Fold events (in any order) into threads, oldest comment first. An event about a comment that is
 * not there is ignored.
 * @param {any[]} events
 * @returns {Map<string, any>}
 */
export function foldThreads(events) {
  const threads = new Map();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type === "comment") {
      const id = `c${event.seq}`;
      threads.set(id, {
        comment_id: id,
        slide_id: event.slide_id,
        slide_title: event.slide_title ?? "",
        slide_hash: event.slide_hash ?? "",
        version: event.version,
        author: event.by,
        created_at: event.at,
        text: event.text,
        element: event.element ?? null,
        client_id: event.client_id ?? "",
        status: "open",
        claim: null,
        replies: [],
        resolution: null,
        reopened: null,
      });
      continue;
    }
    const thread = threads.get(event.comment_id);
    if (!thread) continue;
    const note = typeof event.text === "string" && event.text ? event.text : undefined;
    if (event.type === "reply") {
      thread.replies.push({ reply_id: `r${event.seq}`, author: event.by, at: event.at, text: event.text });
    } else if (event.type === "claim" && thread.status !== "resolved") {
      const agent = typeof event.agent === "string" && event.agent ? event.agent : undefined;
      thread.status = "claimed";
      thread.claim = {
        by: event.by,
        at: event.at,
        ...(agent ? { agent } : {}),
        signed: claimSignature(event.by, agent),
      };
    } else if (event.type === "release" && thread.status === "claimed") {
      thread.status = "open";
      thread.claim = null;
    } else if (event.type === "resolve" && thread.status !== "resolved") {
      thread.status = "resolved";
      thread.claim = null;
      thread.resolution = { by: event.by, at: event.at, ...(note ? { note } : {}) };
      thread.reopened = null;
    } else if (event.type === "reopen" && thread.status === "resolved") {
      thread.status = "open";
      thread.resolution = null;
      thread.reopened = { by: event.by, at: event.at, ...(note ? { note } : {}) };
    }
  }
  return threads;
}

/**
 * A thread as the tools return it: the thread plus where its slide stands now.
 * @param {any} thread
 * @param {{ versions: any[] }} meta
 * @param {{ slide_id: string | null, number: number }[]} currentSlides
 */
export function describeThread(thread, meta, currentSlides) {
  const anchor = anchorOf(thread, meta);
  const here = currentSlides.find((slide) => slide.slide_id === thread.slide_id);
  const visible = { ...thread };
  delete visible.slide_hash;
  return {
    ...visible,
    slide_number: anchor.state === "deleted" ? null : (here?.number ?? null),
    anchor,
    flagged: anchor.state !== "current",
  };
}

/** Whether a principal wrote a thread's comment (case-insensitive). */
export function writtenBy(thread, author) {
  return principalKey(thread.author) === principalKey(author);
}
