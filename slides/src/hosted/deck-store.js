// The hosting app's decks: published copies and who may see them, kept in a file store the app
// alone writes. The deck's source stays with its owner; each publish adds a numbered version.
//
//   decks/<id>/meta.json          title, owner, grants, open_to_app, versions (written last, so a
//                                 publish that fails part way leaves the previous version current).
//                                 A removed deck's record gains removed_at before anything else is
//                                 deleted, so a removal that fails part way still hides the deck and
//                                 finishes the next time the app loads or the id is published again
//   decks/<id>/v<n>/<path>        the files of version n (deck.html, deck.json, theme/, assets)
//   decks/<id>/comments/e<n>.json one file per comment event (see comments.js), never rewritten
//
// The app runs as one instance and is the only writer, so one in-process queue serialises every
// change, and reads come from memory after `load()`.
import { AxiError } from "axi-sdk-js";

import {
  COMMENT_LIMITS,
  COMMENT_STATUSES,
  cleanClientId,
  cleanElement,
  cleanText,
  describeThread,
  eventPath,
  eventSeqOf,
  foldThreads,
  parseEvent,
  versionSlides,
  writtenBy,
} from "./comments.js";
import { can, describeAccess, mergeGrants, principalKey, withoutGrants } from "./permissions.js";
import { publishedDeckTitle, readPublishedSlides } from "./published-deck.js";

export const DECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PUBLISH_LIMITS = { maxFiles: 400, maxBytes: 24 * 1024 * 1024 };
export const DECK_HTML_FILE = "deck.html";
export const ACCESS_LIMITS = { maxGrants: 200 };
const META_FILE = "meta.json";

/**
 * @typedef {{ read(path: string): Promise<Buffer | null>, write(path: string, bytes: Buffer): Promise<void>, list(path: string): Promise<string[]>, remove(path: string): Promise<void> }} HostedFiles
 * A file store: `list` names the entries directly inside a folder (none when it is missing), and
 * `remove` deletes a file, or a folder with everything in it (nothing happens when it is missing).
 */

/** In-memory files, for tests and for a server with nothing to keep. */
export function memoryFiles() {
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  return {
    files,
    async read(path) {
      return files.has(path) ? Buffer.from(files.get(path)) : null;
    },
    async write(path, bytes) {
      files.set(path, Buffer.from(bytes));
    },
    async list(path) {
      const prefix = `${path.replace(/\/$/, "")}/`;
      const names = new Set();
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0]);
      }
      return [...names];
    },
    async remove(path) {
      for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
    },
  };
}

export function notFound(what = "deck") {
  return new AxiError(`No such ${what}`, "NOT_FOUND", ["Call list_decks for the decks you can see"]);
}

/** A file path inside a published deck: relative, no `..`, no hidden or empty segments. */
export function assertDeckFilePath(path) {
  const text = String(path ?? "");
  const segments = text.split("/");
  const ok =
    text.length > 0 &&
    text.length <= 300 &&
    !text.includes("\\") &&
    !text.includes("\0") &&
    segments.every((segment) => segment.length > 0 && !segment.startsWith("."));
  if (!ok) throw new AxiError(`Refused file path in the deck: "${text}"`, "VALIDATION_ERROR");
  return text;
}

function assertDeckId(id) {
  if (!DECK_ID_PATTERN.test(String(id ?? ""))) {
    throw new AxiError(`A deck id is 1 to 64 lowercase letters, digits and dashes, not "${id}"`, "VALIDATION_ERROR");
  }
  return String(id);
}

/** The grants after adding some and taking some away, refused when the deck would hold too many. */
function boundedGrants(owner, current, added) {
  const merged = mergeGrants(owner, current, added);
  if (merged.length > ACCESS_LIMITS.maxGrants) {
    throw new AxiError(`A deck has at most ${ACCESS_LIMITS.maxGrants} grants`, "VALIDATION_ERROR");
  }
  return merged;
}

function isRemovedRecord(bytes) {
  try {
    return Boolean(JSON.parse(bytes.toString("utf8"))?.removed_at);
  } catch {
    return false;
  }
}

/** @param {HostedFiles} files */
export function createDeckStore(files, { now = () => new Date(), maxEvents = COMMENT_LIMITS.maxEvents } = {}) {
  /** @type {Map<string, { meta: any, html: string, slides: ReturnType<typeof readPublishedSlides> | null, events: any[], lastSeq: number, threads: Map<string, any> | null }>} */
  const decks = new Map();
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  const serial = (work) => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };

  async function readCurrent(meta) {
    const version = meta.versions.at(-1);
    const bytes = await files.read(`decks/${meta.id}/v${version.version}/${DECK_HTML_FILE}`);
    return bytes ? bytes.toString("utf8") : "";
  }

  /**
   * A deck's comment events, read in batches. `lastSeq` counts every event file by its name, even
   * one that cannot be read, so a new event never lands on a number that is already taken.
   */
  async function readEvents(id) {
    const names = (await files.list(`decks/${id}/comments`)).filter((name) => eventSeqOf(name) !== null);
    const events = [];
    for (let i = 0; i < names.length; i += 10) {
      const batch = await Promise.all(
        names.slice(i, i + 10).map(async (name) => {
          const bytes = await files.read(`decks/${id}/comments/${name}`);
          const event = bytes ? parseEvent(bytes) : null;
          return event && event.seq === eventSeqOf(name) ? event : null;
        }),
      );
      events.push(...batch.filter(Boolean));
    }
    return { events, lastSeq: Math.max(0, ...names.map((name) => eventSeqOf(name))) };
  }

  /** A deck the caller may see, and (for an action beyond reading) may take that action on. */
  function commentable(caller, id, action) {
    const entry = decks.get(String(id ?? ""));
    if (!entry || !can(caller, entry.meta, "read")) throw notFound();
    if (!can(caller, entry.meta, action)) {
      throw new AxiError("Resolving or reopening a comment needs CAN_EDIT on this deck", "FORBIDDEN");
    }
    entry.slides ??= readPublishedSlides(entry.html);
    return entry;
  }

  /** A deck the caller manages; one they cannot see does not exist, one they can see but not manage is refused. */
  function managed(caller, id) {
    const entry = decks.get(String(id ?? ""));
    if (!entry || !can(caller, entry.meta, "read")) throw notFound();
    if (!can(caller, entry.meta, "manage")) {
      throw new AxiError("Changing who has access, or removing the deck, needs CAN_MANAGE on this deck", "FORBIDDEN");
    }
    return entry;
  }

  const threadsOf = (entry) => (entry.threads ??= foldThreads(entry.events));
  const describe = (entry, thread) => describeThread(thread, entry.meta, entry.slides ?? []);

  function threadOf(entry, commentId) {
    const thread = threadsOf(entry).get(String(commentId ?? ""));
    if (!thread) throw new AxiError("No such comment", "NOT_FOUND", ["Call list_comments for the comment ids"]);
    return thread;
  }

  /** Add one event as a new file; an existing file is never overwritten. */
  async function append(entry, type, by, fields) {
    if (entry.events.length >= maxEvents) {
      throw new AxiError(`A deck holds at most ${maxEvents} comment records`, "VALIDATION_ERROR");
    }
    const seq = entry.lastSeq + 1;
    const event = { seq, type, at: now().toISOString(), by: principalKey(by.principal), ...fields };
    const file = eventPath(entry.meta.id, seq);
    if ((await files.read(file)) !== null) {
      throw new AxiError("A comment record is already there; refusing to overwrite it", "SERVER_ERROR");
    }
    await files.write(file, Buffer.from(`${JSON.stringify(event, null, 2)}\n`));
    entry.events.push(event);
    entry.lastSeq = seq;
    entry.threads = null;
    return event;
  }

  /** The slide a comment names, as it was in the version being commented on. */
  function slideInVersion(entry, version, key) {
    const wanted = String(key ?? "").trim();
    const slides = versionSlides(entry.meta, version) ?? [];
    let index = slides.findIndex((slide) => slide.slide_id === wanted);
    if (index === -1 && /^\d+$/.test(wanted)) index = Number(wanted) - 1;
    const record = slides[index];
    if (!record)
      throw new AxiError(`No slide "${wanted}" in version ${version}. Call list_slides for the ids.`, "NOT_FOUND");
    if (!record.slide_id) {
      throw new AxiError(
        `Slide ${index + 1} has no slide id, so it cannot be commented on; the owner can rebuild the deck to give it one`,
        "VALIDATION_ERROR",
      );
    }
    const title = record.title ?? entry.slides.find((slide) => slide.slide_id === record.slide_id)?.title ?? "";
    return { slide_id: record.slide_id, slide_hash: record.hash, slide_title: title };
  }

  /**
   * Check one comment against the deck: the thread this person already made for the same note
   * identity (`sent`), or the fields to write. Writes nothing.
   * @param {any} entry
   * @param {{ principal: string }} caller
   * @param {{ slide: string, text: string, version?: number | string, element?: object, client_id?: string }} note
   */
  function prepareComment(entry, caller, { slide, text, version, element, client_id: clientId }) {
    const identity = cleanClientId(clientId);
    if (identity) {
      const sent = [...threadsOf(entry).values()].find(
        (thread) => thread.client_id === identity && writtenBy(thread, caller.principal),
      );
      if (sent) return { sent };
    }
    const clean = cleanText(text);
    const latest = entry.meta.versions.at(-1).version;
    const anchored = version === undefined || version === null ? latest : Number(version);
    if (!Number.isInteger(anchored) || anchored < 1 || anchored > latest) {
      throw new AxiError(`No version ${version}; this deck is at version ${latest}`, "VALIDATION_ERROR");
    }
    const target = slideInVersion(entry, anchored, slide);
    const place = cleanElement(element);
    return {
      fields: {
        ...target,
        version: anchored,
        text: clean,
        ...(place ? { element: place } : {}),
        ...(identity ? { client_id: identity } : {}),
      },
    };
  }

  async function postComment(entry, caller, fields) {
    const event = await append(entry, "comment", caller, fields);
    return describe(entry, threadsOf(entry).get(`c${event.seq}`));
  }

  /**
   * Delete everything a removed deck left in storage, its record last so a failure part way is
   * found and finished again by the record that is still there.
   */
  async function purge(id) {
    const base = `decks/${id}`;
    const names = await files.list(base);
    for (const name of names.filter((entry) => entry !== META_FILE)) await files.remove(`${base}/${name}`);
    await files.remove(`${base}/${META_FILE}`);
    await files.remove(base).catch(() => {});
  }

  return {
    /** Read every deck's record into memory. A record that cannot be read is skipped, not fatal. */
    async load() {
      decks.clear();
      for (const id of await files.list("decks")) {
        if (!DECK_ID_PATTERN.test(id)) continue;
        const bytes = await files.read(`decks/${id}/meta.json`);
        if (!bytes) continue;
        try {
          const meta = JSON.parse(bytes.toString("utf8"));
          if (meta?.id !== id || !meta.versions?.length) continue;
          if (meta.removed_at) {
            await purge(id).catch(() => {});
            continue;
          }
          const { events, lastSeq } = await readEvents(id);
          decks.set(id, { meta, html: await readCurrent(meta), slides: null, events, lastSeq, threads: null });
        } catch {
          // A damaged record hides one deck; the rest still load.
        }
      }
      return decks.size;
    },

    /** The decks a caller can see, newest first. */
    visibleDecks(caller) {
      return [...decks.values()]
        .map((entry) => entry.meta)
        .filter((meta) => can(caller, meta, "read"))
        .sort((a, b) => String(b.versions.at(-1).published_at).localeCompare(String(a.versions.at(-1).published_at)));
    },

    /** A deck the caller may read, with its current slides; otherwise "no such deck". */
    readable(caller, id) {
      const entry = decks.get(String(id ?? ""));
      if (!entry || !can(caller, entry.meta, "read")) throw notFound();
      entry.slides ??= readPublishedSlides(entry.html);
      return { meta: entry.meta, html: entry.html, slides: entry.slides };
    },

    /**
     * One file of a deck's current version (a stylesheet, an image, a font) for a caller who may
     * read the deck; the path is checked like a published one, so it never leaves the version's
     * folder. Throws "no such deck" before it says anything about the file.
     * @param {{ principal: string } | null} caller
     * @param {string} id
     * @param {string} path
     */
    async readFile(caller, id, path) {
      const entry = decks.get(String(id ?? ""));
      if (!entry || !can(caller, entry.meta, "read")) throw notFound();
      const clean = assertDeckFilePath(path);
      const bytes = await files.read(`decks/${entry.meta.id}/v${entry.meta.versions.at(-1).version}/${clean}`);
      if (!bytes) throw new AxiError("No such file", "NOT_FOUND");
      return bytes;
    },

    /**
     * Publish a version. A new id makes the caller its owner; an existing one needs CAN_EDIT, and
     * changing its grants needs CAN_MANAGE. A caller who cannot see the deck is told it does not
     * exist, the same answer as for a missing deck.
     * @param {{ caller: { principal: string, name?: string }, id: string, files: { path: string, bytes: Buffer }[], grants?: { principal: string, level: string }[], title?: string }} request
     */
    publish({ caller, id, files: published, grants = [], title }) {
      return serial(async () => {
        if (!caller?.principal) throw new AxiError("Publishing needs a signed-in caller", "AUTH_ERROR");
        const deckId = assertDeckId(id);
        const existing = decks.get(deckId)?.meta ?? null;
        if (!existing) {
          // A removal that failed part way leaves files behind that a new deck must never inherit.
          const left = await files.read(`decks/${deckId}/${META_FILE}`);
          if (left && isRemovedRecord(left)) await purge(deckId);
        }
        if (existing && !can(caller, existing, "read")) throw notFound();
        if (existing && !can(caller, existing, "publish")) {
          throw new AxiError("Publishing a new version needs CAN_EDIT on this deck", "FORBIDDEN");
        }
        if (existing && grants.length && !can(caller, existing, "manage")) {
          throw new AxiError("Changing who has access needs CAN_MANAGE on this deck", "FORBIDDEN");
        }
        if (!published.length || published.length > PUBLISH_LIMITS.maxFiles) {
          throw new AxiError(`A publish holds 1 to ${PUBLISH_LIMITS.maxFiles} files`, "VALIDATION_ERROR");
        }
        const seen = new Set();
        let total = 0;
        for (const file of published) {
          assertDeckFilePath(file.path);
          if (seen.has(file.path)) throw new AxiError(`Duplicate file: ${file.path}`, "VALIDATION_ERROR");
          seen.add(file.path);
          total += file.bytes.length;
        }
        if (total > PUBLISH_LIMITS.maxBytes) {
          throw new AxiError(`A publish is at most ${PUBLISH_LIMITS.maxBytes} bytes`, "VALIDATION_ERROR");
        }
        const deckFile = published.find((file) => file.path === DECK_HTML_FILE);
        if (!deckFile) throw new AxiError(`A publish must include ${DECK_HTML_FILE}`, "VALIDATION_ERROR");
        const html = deckFile.bytes.toString("utf8");
        const slides = readPublishedSlides(html);
        if (!slides.length) throw new AxiError("The deck has no slides", "VALIDATION_ERROR");

        const owner = existing?.owner ?? principalKey(caller.principal);
        // Checked before anything is written, so a refused publish leaves no version behind.
        const nextGrants = boundedGrants(owner, existing?.grants, grants);
        const version = (existing?.versions.at(-1)?.version ?? 0) + 1;
        for (const file of published) await files.write(`decks/${deckId}/v${version}/${file.path}`, file.bytes);
        const meta = {
          id: deckId,
          title: String(title || publishedDeckTitle(html, slides)).slice(0, 200),
          owner,
          grants: nextGrants,
          ...(existing?.open_to_app ? { open_to_app: existing.open_to_app } : {}),
          versions: [
            ...(existing?.versions ?? []),
            {
              version,
              published_at: now().toISOString(),
              published_by: principalKey(caller.principal),
              slides: slides.map((slide) => ({ slide_id: slide.slide_id, hash: slide.hash, title: slide.title })),
            },
          ],
        };
        await files.write(`decks/${deckId}/${META_FILE}`, Buffer.from(`${JSON.stringify(meta, null, 2)}\n`));
        // A new version keeps every comment: only the deck's own records change.
        const entry = decks.get(deckId);
        if (entry) Object.assign(entry, { meta, html, slides });
        else decks.set(deckId, { meta, html, slides, events: [], lastSeq: 0, threads: null });
        return { meta, slides, version, created: !existing };
      });
    },

    /**
     * Who holds what on a deck. Needs CAN_MANAGE; a caller with no level is told there is no such deck.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     */
    access(caller, id) {
      return describeAccess(managed(caller, id).meta);
    },

    /**
     * Change who has access in one step: add or raise grants, take grants away, and open the deck
     * to everyone who can open the app (or close it again). The new record is written before
     * memory changes, so a write that fails leaves the old access in force, and the next request
     * after a change already sees it. Needs CAN_MANAGE. The owner's access is not a grant and never changes.
     * @param {{ caller: { principal: string, groups?: string[] } | null, deck: string, grants?: { principal: string, kind?: string, level: string }[], revoke?: { principal: string, kind?: string }[], open?: string | null }} request `open` undefined leaves the setting as it is
     */
    changeAccess({ caller, deck, grants = [], revoke = [], open }) {
      return serial(async () => {
        const entry = managed(caller, deck);
        const owner = principalKey(entry.meta.owner);
        for (const who of [...grants, ...revoke]) {
          if (who.kind !== "group" && principalKey(who.principal) === owner) {
            throw new AxiError("The owner always has CAN_MANAGE; that cannot be changed", "VALIDATION_ERROR");
          }
        }
        const taken = withoutGrants(entry.meta.grants, revoke);
        const next = boundedGrants(owner, taken.grants, grants);
        const meta = { ...entry.meta, grants: next };
        if (open !== undefined) {
          if (open) meta.open_to_app = open;
          else delete meta.open_to_app;
        }
        await files.write(`decks/${meta.id}/${META_FILE}`, Buffer.from(`${JSON.stringify(meta, null, 2)}\n`));
        entry.meta = meta;
        return { ...describeAccess(meta), revoked: taken.removed, not_granted: taken.absent };
      });
    },

    /**
     * Remove a deck for good: its versions, its comments and its record. The record is marked
     * removed and the deck leaves memory first, so nobody reads it from the next request on even
     * if deleting the files fails part way (the removal then finishes on the next load). Needs CAN_MANAGE.
     * @param {{ caller: { principal: string, groups?: string[] } | null, deck: string }} request
     */
    removeDeck({ caller, deck }) {
      return serial(async () => {
        const entry = managed(caller, deck);
        const id = entry.meta.id;
        await files.write(
          `decks/${id}/${META_FILE}`,
          Buffer.from(`${JSON.stringify({ ...entry.meta, removed_at: now().toISOString() }, null, 2)}\n`),
        );
        decks.delete(id);
        // The deck is gone for every caller already; a failure here is cleanup that repeats later.
        const cleanup = await purge(id).then(
          () => "done",
          () => "pending",
        );
        return { deck: id, removed: true, cleanup };
      });
    },

    /**
     * Comment on a slide, as the slide was in a published version (the newest unless `version`
     * names the one the commenter read). Needs CAN_VIEW.
     * `element` names what on the slide the comment is about (see `cleanElement`). `client_id` is
     * the Edit page's identity for the note: sending the same one again returns the comment it
     * already made, so a note whose answer was lost is never posted twice.
     * @param {{ caller: { principal: string } | null, deck: string, slide: string, text: string, version?: number | string, element?: object, client_id?: string }} request
     */
    addComment({ caller, deck, ...note }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "comment");
        const prepared = prepareComment(entry, caller, note);
        return prepared.sent ? describe(entry, prepared.sent) : postComment(entry, caller, prepared.fields);
      });
    },

    /**
     * Several comments at once, as the Edit page sends the notes it queued. Every note is checked
     * (text, version, slide) before the first is written, so a note that cannot be taken leaves
     * nothing of its batch behind. Needs CAN_VIEW. Returns the comments in order.
     * @param {{ caller: { principal: string } | null, deck: string, notes: Array<{ slide: string, text: string, version?: number | string, element?: object, client_id?: string }> }} request
     */
    addComments({ caller, deck, notes }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "comment");
        const prepared = notes.map((note) => prepareComment(entry, caller, note));
        const made = [];
        /** @type {Map<string, object>} */
        const byIdentity = new Map();
        for (const item of prepared) {
          const identity = item.fields?.client_id;
          const again = identity ? byIdentity.get(identity) : undefined;
          const comment = item.sent
            ? describe(entry, item.sent)
            : (again ?? (await postComment(entry, caller, item.fields)));
          if (identity) byIdentity.set(identity, comment);
          made.push(comment);
        }
        return made;
      });
    },

    /**
     * Reply to a comment. Needs CAN_VIEW.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, text: string }} request
     */
    reply({ caller, deck, comment_id: commentId, text }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "comment");
        const thread = threadOf(entry, commentId);
        const clean = cleanText(text);
        const event = await append(entry, "reply", caller, { comment_id: thread.comment_id, text: clean });
        return {
          comment_id: thread.comment_id,
          reply_id: `r${event.seq}`,
          author: event.by,
          at: event.at,
          text: clean,
        };
      });
    },

    /**
     * Mark an open comment resolved, with an optional note. Needs CAN_EDIT.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, note?: string }} request
     */
    resolveComment({ caller, deck, comment_id: commentId, note }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status !== "open")
          throw new AxiError(`Comment ${thread.comment_id} is already resolved`, "VALIDATION_ERROR");
        const text = cleanText(note, { optional: true });
        await append(entry, "resolve", caller, { comment_id: thread.comment_id, ...(text ? { text } : {}) });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * Open a resolved comment again, with an optional note. Needs CAN_EDIT.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, note?: string }} request
     */
    reopenComment({ caller, deck, comment_id: commentId, note }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status !== "resolved")
          throw new AxiError(`Comment ${thread.comment_id} is not resolved`, "VALIDATION_ERROR");
        const text = cleanText(note, { optional: true });
        await append(entry, "reopen", caller, { comment_id: thread.comment_id, ...(text ? { text } : {}) });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * A deck's comments, oldest first, filtered by status (`open` by default), slide (an id or a
     * number) and author. Needs CAN_VIEW.
     * @param {{ principal: string } | null} caller
     * @param {{ deck: string, status?: string, slide?: string, author?: string, limit?: number }} query
     */
    listComments(caller, { deck, status = "open", slide, author, limit }) {
      const entry = commentable(caller, deck, "read");
      if (!COMMENT_STATUSES.includes(status)) {
        throw new AxiError(`status must be ${COMMENT_STATUSES.join(", ")}`, "VALIDATION_ERROR");
      }
      const max = limit === undefined || limit === null ? COMMENT_LIMITS.listDefault : Number(limit);
      if (!Number.isInteger(max) || max < 1 || max > COMMENT_LIMITS.listMax) {
        throw new AxiError(`limit is a whole number from 1 to ${COMMENT_LIMITS.listMax}`, "VALIDATION_ERROR");
      }
      let slideId = null;
      if (slide !== undefined && slide !== null && slide !== "") {
        const wanted = String(slide).trim();
        const everId = entry.meta.versions.some((version) => version.slides.some((s) => s.slide_id === wanted));
        slideId = everId ? wanted : /^\d+$/.test(wanted) ? (entry.slides[Number(wanted) - 1]?.slide_id ?? null) : null;
        if (!slideId)
          throw new AxiError(`No slide "${wanted}" in this deck. Call list_slides for the ids.`, "NOT_FOUND");
      }
      const matching = [...threadsOf(entry).values()].filter(
        (thread) =>
          (status === "all" || thread.status === status) &&
          (!slideId || thread.slide_id === slideId) &&
          (!author || writtenBy(thread, author)),
      );
      return {
        deck: entry.meta.id,
        version: entry.meta.versions.at(-1).version,
        status,
        matching: matching.length,
        truncated: matching.length > max,
        comments: matching.slice(0, max).map((thread) => describe(entry, thread)),
      };
    },

    /**
     * How many comment records a deck holds: it rises with every comment, reply, resolve and
     * reopen, so a page can tell that something changed. Needs CAN_VIEW.
     */
    commentRevision(caller, deck) {
      return commentable(caller, deck, "read").lastSeq;
    },

    /** Open comments in a deck, in total, flagged and per slide id. Needs CAN_VIEW. */
    commentCounts(caller, deck) {
      const entry = commentable(caller, deck, "read");
      const counts = { open: 0, flagged: 0, by_slide: /** @type {Record<string, number>} */ ({}) };
      for (const thread of threadsOf(entry).values()) {
        if (thread.status !== "open") continue;
        counts.open += 1;
        if (describe(entry, thread).flagged) counts.flagged += 1;
        counts.by_slide[thread.slide_id] = (counts.by_slide[thread.slide_id] ?? 0) + 1;
      }
      return counts;
    },
  };
}
