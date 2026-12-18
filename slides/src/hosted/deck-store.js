// The hosting app's decks: the versions of each deck, who may see and edit them, and their
// comments, kept in a file store the app alone writes. A deck's source is the app itself
// (`source: "hosted"`, set by every publish), where agents change it only through `change` and
// `restoreVersion`. A record with no `source` is a review copy that an earlier build stored: it
// stays viewable, with a notice, until its owner publishes it again.
//
//   decks/<id>/meta.json          title, owner, grants, open_to_app, source, versions. It is the
//                                 commit point: a version counts once the record naming it is
//                                 written, with a conditional write against the tag it was read
//                                 at: where the storage can compare and set, a second instance
//                                 running this code is refused, never overwritten; a volume cannot,
//                                 so there the app runs as one instance, and a second copy or an
//                                 older build (which writes the record unconditionally) must stop
//                                 first (see files.js). A write that
//                                 fails part way leaves the previous version current. A removed
//                                 deck's record gains removed_at before anything else is deleted,
//                                 so a removal that fails part way still hides the deck and finishes
//                                 the next time the app loads or the id is published again
//   decks/<id>/<dir>/...          one version's folder: deck.html, files.json and the files that
//                                 version changed (see versions.js)
//   decks/<id>/comments/e<n>.json one file per comment event (see comments.js), never rewritten
//   decks/<id>/layout.json        the browser-measured layout warnings (see layout.js), rewritten
//                                 against the tag it was read at
//
// One in-process queue serialises every change, in the order requests arrive, and reads come from
// memory after `load()`. On storage with a real conditional write, the conditional commit also keeps a second instance from overwriting.
import { AxiError } from "axi-sdk-js";

import {
  CLAIM_STALE_MS,
  COMMENT_LIMITS,
  COMMENT_STATUSES,
  cleanAgentLabel,
  cleanClientId,
  cleanElement,
  cleanText,
  describeThread,
  effectiveTo,
  eventPath,
  eventSeqOf,
  foldThreads,
  isFor,
  isForAgentOf,
  knownPeople,
  parseEvent,
  parseTo,
  toLabel,
  versionSlides,
  writtenBy,
} from "./comments.js";
import {
  dismissLayout,
  emptyLayout,
  foldLayoutReport,
  layoutBytes,
  layoutForCheck,
  layoutForPage,
  layoutPath,
  layoutStamp,
  parseLayout,
  queueLayout,
} from "./layout.js";
import { can, describeAccess, mergeGrants, principalKey, withoutGrants } from "./permissions.js";
import { PreconditionFailed, assertHostedFiles, memoryFiles } from "./files.js";
import { publishedDeckTitle, readPublishedSlides } from "./published-deck.js";
import {
  DECK_HTML_FILE,
  FILE_LIST,
  cleanNote,
  decodeFileList,
  describeVersion,
  diffFiles,
  encodeFileList,
  newVersionDir,
  sha256Of,
  slideRecords,
  slidesTouched,
  versionDir,
} from "./versions.js";

export { DECK_HTML_FILE, memoryFiles };

export const DECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PUBLISH_LIMITS = { maxFiles: 400, maxBytes: 24 * 1024 * 1024 };
export const ACCESS_LIMITS = { maxGrants: 200 };
const META_FILE = "meta.json";

/** How a deck is held: `hosted` (the app is its source) or `review-copy` (an earlier build's copy; the owner's folder is still its source). */
export const deckSource = (meta) => (meta?.source === "hosted" ? "hosted" : "review-copy");
export const REVIEW_COPY_HINT = "Its owner makes the app hold it with `deck hosted publish`";
/** Shown beside a review copy wherever a deck is listed or read, until its owner publishes it again. */
export const REVIEW_COPY_NOTICE = `This deck is a review copy: its source is still its owner's folder, and nobody can change it here. ${REVIEW_COPY_HINT}, after which the app holds the deck and people and agents edit it here.`;
/** The listing fields that say how a deck is held; a review copy also carries its notice. */
export const heldFields = (meta) =>
  deckSource(meta) === "hosted" ? { source: "hosted" } : { source: "review-copy", notice: REVIEW_COPY_NOTICE };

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

const metaBytes = (meta) => Buffer.from(`${JSON.stringify(meta, null, 2)}\n`);

/** The error for a write that lost to another writer: nothing was overwritten. */
function lostRace() {
  return new AxiError(
    "Someone else changed this deck while your change was being made, so nothing was written. Read the deck again, then repeat the change if it still applies.",
    "CONFLICT",
  );
}

/**
 * @param {import("./files.js").HostedFiles} files
 * @param {{ now?: () => Date, maxEvents?: number }} [options]
 */
export function createDeckStore(files, { now = () => new Date(), maxEvents = COMMENT_LIMITS.maxEvents } = {}) {
  assertHostedFiles(files);
  /** @type {Map<string, { meta: any, tag: string, html: string, list: Map<string, import("./versions.js").StoredFile>, slides: ReturnType<typeof readPublishedSlides> | null, events: any[], lastSeq: number, threads: Map<string, any> | null, layout: import("./layout.js").LayoutRecord, layoutTag: string | null }>} */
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

  /**
   * The files of one version, as its list says. A version written before lists existed holds all
   * its files in its own folder, so its list is made by reading that folder.
   * @returns {Promise<Map<string, import("./versions.js").StoredFile>>}
   */
  async function readList(id, record) {
    const dir = versionDir(record);
    const stored = await files.read(`decks/${id}/${dir}/${FILE_LIST}`);
    const decoded = stored ? decodeFileList(stored) : null;
    if (decoded) return decoded;
    const list = new Map();
    const walk = async (folder, prefix) => {
      for (const name of await files.list(folder)) {
        const bytes = await files.read(`${folder}/${name}`);
        const relative = prefix ? `${prefix}/${name}` : name;
        if (bytes) list.set(relative, { dir, bytes: bytes.length, sha256: sha256Of(bytes) });
        else await walk(`${folder}/${name}`, relative);
      }
    };
    await walk(`decks/${id}/${dir}`, "");
    return list;
  }

  const storedPath = (id, list, path) => {
    const file = list.get(path);
    return file ? `decks/${id}/${file.dir}/${path}` : null;
  };

  /** One deck's record and current version, read from the files. Null when it is not there or was removed. */
  async function loadEntry(id) {
    const tagged = await files.readTagged(`decks/${id}/${META_FILE}`);
    if (!tagged) return null;
    const meta = JSON.parse(tagged.bytes.toString("utf8"));
    if (meta?.id !== id || !meta.versions?.length) return null;
    if (meta.removed_at) {
      await purge(id).catch(() => {});
      return null;
    }
    const { events, lastSeq } = await readEvents(id);
    const layoutFile = await files.readTagged(layoutPath(id));
    const list = await readList(id, meta.versions.at(-1));
    const bytes = await files.read(storedPath(id, list, DECK_HTML_FILE) ?? `decks/${id}/none`);
    return {
      meta,
      tag: tagged.tag,
      html: bytes ? bytes.toString("utf8") : "",
      list,
      slides: null,
      events,
      lastSeq,
      threads: null,
      layout: parseLayout(layoutFile?.bytes),
      layoutTag: layoutFile?.tag ?? null,
    };
  }

  /** Read a deck again from the files, as after a refused write, so the next request sees what won. */
  async function refresh(id) {
    const entry = await loadEntry(id).catch(() => null);
    if (entry) decks.set(id, entry);
    else decks.delete(id);
  }

  /** Write a deck's record with the tag it was read at; a record that moved on refuses the write. */
  async function commitMeta(meta, expected) {
    try {
      return await files.writeIf(`decks/${meta.id}/${META_FILE}`, metaBytes(meta), expected);
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
      await refresh(meta.id);
      throw lostRace();
    }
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
      throw new AxiError(
        "Resolving, reopening, claiming or releasing a comment needs CAN_EDIT on this deck",
        "FORBIDDEN",
      );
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
    // Another instance may have taken the next number: the create-only write refuses, the events
    // already in the files are read, and the next free number is tried.
    for (let attempt = 0; attempt < 5; attempt++) {
      const seq = entry.lastSeq + 1;
      const event = { seq, type, at: now().toISOString(), by: principalKey(by.principal), ...fields };
      try {
        await files.writeIf(eventPath(entry.meta.id, seq), Buffer.from(`${JSON.stringify(event, null, 2)}\n`), null);
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
        await syncEvents(entry);
        continue;
      }
      entry.events.push(event);
      entry.lastSeq = seq;
      entry.threads = null;
      return event;
    }
    throw new AxiError("Could not find a free comment record number; try again", "SERVER_ERROR");
  }

  /** Read comment records another instance wrote since this one last looked. */
  async function syncEvents(entry) {
    const id = entry.meta.id;
    const names = (await files.list(`decks/${id}/comments`)).filter((name) => (eventSeqOf(name) ?? 0) > entry.lastSeq);
    for (const name of names) {
      const bytes = await files.read(`decks/${id}/comments/${name}`);
      const event = bytes ? parseEvent(bytes) : null;
      if (event && event.seq === eventSeqOf(name)) entry.events.push(event);
    }
    entry.lastSeq = Math.max(entry.lastSeq, ...names.map((name) => eventSeqOf(name)));
    entry.threads = null;
  }

  /**
   * A claimed comment belongs to the agent that took it up until it resolves or releases it, or
   * the claim goes stale; the deck's managers may always step in.
   */
  function refuseOthersClaim(entry, thread, caller) {
    const claim = thread.claim;
    if (!claim || writtenBy({ author: claim.by }, caller.principal) || can(caller, entry.meta, "manage")) return;
    if (now().getTime() - Date.parse(claim.at) >= CLAIM_STALE_MS) return;
    throw new AxiError(
      `Comment ${thread.comment_id} is being worked on by ${claim.signed} since ${claim.at}`,
      "CONFLICT",
      ["Leave it to them, or ask a manager of the deck to release it"],
    );
  }

  /**
   * Who a comment is for when its writer names no one: the writer's own agent when they can edit
   * the deck, otherwise the deck owner's, so a viewer's comment still reaches an agent that may act.
   */
  function defaultTo(entry, caller) {
    const person = can(caller, entry.meta, "resolve") ? caller.principal : entry.meta.owner;
    return { person: principalKey(person), for: "agent" };
  }

  /** Why a comment is not the caller's to act on, naming who it is for. */
  function notYours(thread, entry) {
    const to = effectiveTo(thread, entry.meta);
    const who = toLabel(to);
    if (!to) return `Comment ${thread.comment_id} is for nobody; its writer or a manager can give it to someone`;
    return to.for === "person"
      ? `Comment ${thread.comment_id} is for ${who} to read; ${who} can give it to their agent`
      : `Comment ${thread.comment_id} is for ${who}, not for you`;
  }

  /** Whether the caller may hand a thread on: its addressee, the holder of its claim, its writer or a manager. */
  function mayHandle(entry, thread, caller) {
    return (
      isFor(thread, entry.meta, caller.principal) ||
      (thread.claim && writtenBy({ author: thread.claim.by }, caller.principal)) ||
      writtenBy(thread, caller.principal) ||
      can(caller, entry.meta, "manage")
    );
  }

  /** The newest version the resolver made since the comment was taken up (or written), or undefined. */
  function fixVersionOf(entry, thread, caller, explicit) {
    const latest = entry.meta.versions.at(-1).version;
    if (explicit !== undefined && explicit !== null) {
      const wanted = Number(explicit);
      if (!Number.isInteger(wanted) || wanted < 1 || wanted > latest) {
        throw new AxiError(`No version ${explicit}; this deck is at version ${latest}`, "VALIDATION_ERROR");
      }
      if (wanted < thread.version) {
        throw new AxiError(
          `Comment ${thread.comment_id} was made on version ${thread.version}; a fix cannot be version ${wanted}`,
          "VALIDATION_ERROR",
        );
      }
      return wanted;
    }
    const since = Date.parse(thread.claim?.at ?? thread.created_at);
    const made = entry.meta.versions
      .filter(
        (version) =>
          version.version > thread.version &&
          principalKey(version.published_by) === principalKey(caller.principal) &&
          Date.parse(version.published_at) >= since,
      )
      .at(-1);
    return made?.version;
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

  /** The deck as it stands, for a caller who may change it (CAN_EDIT on a hosted deck). */
  function working(caller, id) {
    const entry = editable(caller, id);
    return {
      meta: entry.meta,
      html: entry.html,
      slides: entry.slides,
      readFile: async (path) => {
        const stored = storedPath(entry.meta.id, entry.list, path);
        return stored ? files.read(stored) : null;
      },
      layout: layoutForCheck(entry.layout, entry.meta.versions.at(-1).version),
    };
  }

  /**
   * Change a deck's layout record and write it against the tag it was read at. A record another
   * writer moved on is read again and the change made to that, so two editors reporting at once
   * both land.
   * @param {any} entry
   * @param {(layout: import("./layout.js").LayoutRecord) => { layout: import("./layout.js").LayoutRecord, changed: boolean }} change
   */
  async function changeLayout(entry, change) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = change(entry.layout);
      if (!result.changed) return result;
      try {
        entry.layoutTag = await files.writeIf(layoutPath(entry.meta.id), layoutBytes(result.layout), entry.layoutTag);
        entry.layout = result.layout;
        return result;
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
        const current = await files.readTagged(layoutPath(entry.meta.id));
        entry.layout = parseLayout(current?.bytes);
        entry.layoutTag = current?.tag ?? null;
      }
    }
    throw lostRace();
  }

  /** A deck the caller may see; one they cannot see does not exist. */
  function visible(caller, id) {
    const entry = decks.get(String(id ?? ""));
    if (!entry || !can(caller, entry.meta, "read")) throw notFound();
    return entry;
  }

  /** A deck whose layout the caller may report on or dismiss warnings of: CAN_EDIT. */
  function layoutEditable(caller, id) {
    const entry = visible(caller, id);
    if (!can(caller, entry.meta, "layout")) {
      throw new AxiError("Reporting or dismissing layout warnings needs CAN_EDIT on this deck", "FORBIDDEN");
    }
    return entry;
  }

  /** A hosted deck the caller may change: unseen is "no such deck", seen but read-only is refused. */
  function editable(caller, id) {
    const entry = decks.get(String(id ?? ""));
    if (!entry || !can(caller, entry.meta, "read")) throw notFound();
    if (!can(caller, entry.meta, "publish")) {
      throw new AxiError(
        "Reading the whole deck, changing it and its versions need CAN_EDIT on this deck",
        "FORBIDDEN",
      );
    }
    if (entry.meta.source !== "hosted") {
      throw new AxiError(
        "This deck is a review copy: its source is still its owner's folder, so the app does not change it until its owner runs `deck hosted publish`",
        "VALIDATION_ERROR",
        [REVIEW_COPY_HINT],
      );
    }
    entry.slides ??= readPublishedSlides(entry.html);
    return entry;
  }

  /**
   * Write one new version and make it current. The version's files go into a folder of their own
   * first, then the deck's record is written conditionally against the tag it was read at: that
   * write is the commit, so a deck changed meanwhile by another writer refuses it and keeps its
   * newest version. Anything written before a refusal is unreferenced and never read.
   * @returns {Promise<{ meta: any, record: any, slides: ReturnType<typeof readPublishedSlides>, version: number }>}
   */
  async function commitVersion({
    entry,
    meta,
    caller,
    html,
    replace,
    drop,
    previous,
    action,
    note,
    touches = [],
    restoredFrom = undefined,
  }) {
    const slides = readPublishedSlides(html);
    if (!slides.length) throw new AxiError("The change would leave the deck with no slides", "VALIDATION_ERROR");
    const version = (meta.versions.at(-1)?.version ?? 0) + 1;
    const dir = newVersionDir(version);
    const list = new Map(previous ?? []);
    for (const path of drop) list.delete(path);
    const put = async (path, bytes) => {
      await files.writeIf(`decks/${meta.id}/${dir}/${path}`, bytes, null);
      list.set(path, { dir, bytes: bytes.length, sha256: sha256Of(bytes) });
    };
    for (const [path, bytes] of replace) if (path !== DECK_HTML_FILE) await put(path, bytes);
    await put(DECK_HTML_FILE, Buffer.from(html));
    await files.writeIf(`decks/${meta.id}/${dir}/${FILE_LIST}`, encodeFileList(list), null);

    const before = entry ? (entry.slides ??= readPublishedSlides(entry.html)) : [];
    const records = slideRecords(slides);
    const record = {
      version,
      dir,
      published_at: now().toISOString(),
      published_by: principalKey(caller.principal),
      action,
      note,
      touched: slidesTouched(slideRecords(before), records, touches).slice(0, 100),
      slides: records,
      ...(restoredFrom ? { restored_from: restoredFrom } : {}),
    };
    const next = { ...meta, versions: [...meta.versions, record] };
    const tag = await commitMeta(next, entry?.tag ?? null);
    // A new version keeps every comment: only the deck's own records change.
    if (entry) Object.assign(entry, { meta: next, tag, html, slides, list });
    else {
      decks.set(meta.id, {
        meta: next,
        tag,
        html,
        slides,
        list,
        events: [],
        lastSeq: 0,
        threads: null,
        layout: emptyLayout(),
        layoutTag: null,
      });
    }
    return { meta: next, record, slides, version };
  }

  /**
   * Check one comment against the deck: the thread this person already made for the same note
   * identity (`sent`), or the fields to write. Writes nothing.
   * @param {any} entry
   * @param {{ principal: string }} caller
   * @param {{ slide: string, text: string, version?: number | string, element?: object, client_id?: string, to?: string, forWhom?: string }} note
   */
  function prepareComment(entry, caller, { slide, text, version, element, client_id: clientId, to, forWhom }) {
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
    const addressee = to === undefined || to === null ? defaultTo(entry, caller) : parseTo(entry.meta, to, forWhom);
    return {
      fields: {
        ...target,
        version: anchored,
        text: clean,
        to: addressee,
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
        try {
          const entry = await loadEntry(id);
          if (entry) decks.set(id, entry);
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
      const stored = storedPath(entry.meta.id, entry.list, clean);
      const bytes = stored ? await files.read(stored) : null;
      if (!bytes) throw new AxiError("No such file", "NOT_FOUND");
      return bytes;
    },

    /**
     * The files of a deck's newest version, with their sizes and hashes, for a caller who may
     * read it: what `deck hosted pull` compares its folder against.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     */
    manifest(caller, id) {
      const entry = decks.get(String(id ?? ""));
      if (!entry || !can(caller, entry.meta, "read")) throw notFound();
      const record = entry.meta.versions.at(-1);
      return {
        deck: entry.meta.id,
        version: record.version,
        ...heldFields(entry.meta),
        files: [...entry.list].sort().map(([path, file]) => ({ path, bytes: file.bytes, sha256: file.sha256 })),
      };
    },

    /**
     * Publish a deck into the app: the only way in. The app becomes the deck's source, so from
     * then on the deck changes only through `change` and `restoreVersion`, and a whole-deck
     * publish of it is refused. A new id makes the caller its owner; a review copy that an
     * earlier build stored becomes app-held by its owner's publish (it needs CAN_MANAGE, because
     * the owner's folder stops being the source), and changing grants needs CAN_MANAGE too. A
     * caller who cannot see the deck is told it does not exist, the same answer as for a missing
     * deck. `adopt` is accepted and means nothing more: every publish does what it asked for.
     * @param {{ caller: { principal: string, name?: string }, id: string, files: { path: string, bytes: Buffer }[], grants?: { principal: string, level: string }[], title?: string, adopt?: boolean, note?: string }} request
     */
    publish({ caller, id, files: published, grants = [], title, note }) {
      return serial(async () => {
        if (!caller?.principal) throw new AxiError("Publishing needs a signed-in caller", "AUTH_ERROR");
        const deckId = assertDeckId(id);
        const entry = decks.get(deckId) ?? null;
        const existing = entry?.meta ?? null;
        if (!existing) {
          // A removal that failed part way leaves files behind that a new deck must never inherit.
          const left = await files.read(`decks/${deckId}/${META_FILE}`);
          if (left && isRemovedRecord(left)) await purge(deckId);
        }
        if (existing && !can(caller, existing, "read")) throw notFound();
        if (existing?.source === "hosted") {
          throw new AxiError(
            "This deck is already in the app: its source is the app, so a whole-deck publish would overwrite other people's slide edits",
            "VALIDATION_ERROR",
            ["Read it with `deck hosted pull`, and change it with the app's apply_ops and write_slide tools"],
          );
        }
        // Only a review copy reaches here, and the owner's folder stops being its source.
        if (existing && !can(caller, existing, "manage")) {
          throw new AxiError(
            "Making the app hold a review copy needs CAN_MANAGE on this deck: its owner's folder stops being the source",
            "FORBIDDEN",
          );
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
        if (slides.some((slide) => !slide.slide_id)) {
          throw new AxiError(
            "Every slide needs a data-slide-id before the app can hold the deck: edits and comments name slides by it",
            "VALIDATION_ERROR",
            ["Run `deck stamp-ids <deck>`, then publish again"],
          );
        }

        const owner = existing?.owner ?? principalKey(caller.principal);
        // Checked before anything is written, so a refused publish leaves no version behind.
        const nextGrants = boundedGrants(owner, existing?.grants, grants);
        const { replace, drop } = diffFiles(
          entry?.list ?? null,
          published.filter((file) => file.path !== DECK_HTML_FILE),
        );
        const committed = await commitVersion({
          entry,
          meta: {
            id: deckId,
            title: String(title || publishedDeckTitle(html, slides)).slice(0, 200),
            owner,
            grants: nextGrants,
            ...(existing?.open_to_app ? { open_to_app: existing.open_to_app } : {}),
            source: "hosted",
            versions: existing?.versions ?? [],
          },
          caller,
          html,
          replace,
          drop,
          previous: entry?.list ?? null,
          action: "publish",
          note: cleanNote(note, existing ? "Review copy now held by the app" : "Published from a local deck"),
        });
        return { meta: committed.meta, slides: committed.slides, version: committed.version, created: !existing };
      });
    },

    /**
     * Change a hosted deck. The change is made by `produce`, which is given the deck as it is now
     * and returns the new deck document (and any other file it changed). Before it runs, every
     * slide in `touches` must still hash the way the agent read it (`base`, slide id to hash): a
     * slide that changed or went since is refused, and a slide with no hash given is refused too,
     * so an edit is never made on a guess. Slides the change does not touch may have changed
     * since, which is why edits to different slides never collide. Writes run one at a time in
     * the order they arrive. Needs CAN_EDIT.
     * @param {{
     *   caller: { principal: string, groups?: string[] } | null, deck: string, action: string,
     *   touches?: string[], base?: Record<string, string>, note?: string,
     *   produce: (current: { html: string, slides: any[], readFile: (path: string) => Promise<Buffer | null> }) => Promise<{ html: string, files?: Map<string, Buffer>, summary?: string, report?: any }> | { html: string, files?: Map<string, Buffer>, summary?: string, report?: any },
     * }} request
     */
    change({ caller, deck, action, touches = [], base = {}, note, produce }) {
      return serial(async () => {
        const entry = editable(caller, deck);
        const current = entry.slides ?? readPublishedSlides(entry.html);
        entry.slides = current;
        const stale = [];
        for (const id of touches) {
          const wanted = base?.[id];
          const slide = current.find((candidate) => candidate.slide_id === id);
          if (typeof wanted !== "string" || !wanted) {
            throw new AxiError(
              `Slide ${id} needs the hash you read it at (base.${id}); read the deck or the slide first`,
              "VALIDATION_ERROR",
            );
          }
          if (!slide) stale.push({ slide_id: id, current_hash: null, state: "deleted or never there" });
          else if (slide.hash !== wanted)
            stale.push({ slide_id: id, current_hash: slide.hash, state: `changed (now ${slide.hash})` });
        }
        if (stale.length) {
          const error = new AxiError(
            `Not changed: ${stale.map((slide) => `slide ${slide.slide_id} ${slide.state}`).join(", ")} since you read it. Read it again and repeat the change if it still applies.`,
            "CONFLICT",
          );
          throw error;
        }
        const readFile = async (path) => {
          const stored = storedPath(entry.meta.id, entry.list, path);
          return stored ? files.read(stored) : null;
        };
        const result = await produce({ html: entry.html, slides: current, readFile });
        const changedFiles = [...(result.files ?? new Map())].filter(
          ([path, bytes]) => entry.list.get(path)?.sha256 !== sha256Of(bytes),
        );
        const unchanged = result.html === entry.html && changedFiles.length === 0;
        if (unchanged) {
          return { unchanged: true, version: entry.meta.versions.at(-1).version, touched: [], report: result.report };
        }
        const committed = await commitVersion({
          entry,
          meta: { ...entry.meta },
          caller,
          html: result.html,
          replace: new Map(changedFiles),
          drop: new Set(),
          previous: entry.list,
          action,
          note: cleanNote(note, result.summary ?? action),
          touches,
        });
        return {
          unchanged: false,
          version: committed.version,
          note: committed.record.note,
          touched: committed.record.touched,
          slides: committed.slides.length,
          report: result.report,
        };
      });
    },

    /**
     * The deck as it stands (its document, slides with their hashes, and a reader for its other
     * files) for a caller who may change it. Needs CAN_EDIT on a hosted deck.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     */
    workingCopy: (caller, id) => working(caller, id),

    /**
     * The layout warnings the Edit page shows for a deck, for a caller who may read it.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     */
    layoutWarnings(caller, id) {
      return layoutForPage(visible(caller, id).layout);
    },

    /**
     * The stored warning records, as the Edit page's first paint takes them, and the stamp of the
     * record they are from.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     */
    layoutRecords(caller, id) {
      const { layout } = visible(caller, id);
      return { records: layout.warnings, stamp: layoutStamp(layout) };
    },

    /**
     * Fold one browser measurement of a deck into its warnings. The page names the version it
     * measured; a pass for any other version is `stale` and changes nothing. Needs CAN_EDIT.
     * @param {{ caller: { principal: string, groups?: string[] } | null, id: string, report: unknown }} request
     */
    recordLayout({ caller, id, report }) {
      return serial(async () => {
        const entry = layoutEditable(caller, id);
        const version = entry.meta.versions.at(-1).version;
        const at = now().toISOString();
        let stale = false;
        const result = await changeLayout(entry, (layout) => {
          const folded = foldLayoutReport(layout, report, { version, at });
          stale = folded.stale;
          return folded;
        });
        return { status: stale ? "stale" : "recorded", changed: result.changed, ...layoutForPage(entry.layout) };
      });
    },

    /**
     * Ask for layout warnings to be fixed: they are marked queued, which `check_deck` reports as
     * a repair request. Needs CAN_EDIT.
     * @param {{ caller: { principal: string, groups?: string[] } | null, id: string, warnings: unknown }} request
     */
    queueLayoutWarnings({ caller, id, warnings }) {
      return serial(async () => {
        const entry = layoutEditable(caller, id);
        // Only check_deck reads a request, and it works only on a deck the app holds the source of.
        if (entry.meta.source !== "hosted") {
          throw new AxiError(
            "This deck's source is its owner's local folder, so no agent here can act on a fix request",
            "VALIDATION_ERROR",
            ["The owner can make the app its source with `deck hosted adopt`"],
          );
        }
        const at = now().toISOString();
        const result = await changeLayout(entry, (layout) =>
          queueLayout(layout, warnings, { version: entry.meta.versions.at(-1).version, at }),
        );
        return { status: result.changed ? "queued" : "unchanged", ...layoutForPage(entry.layout) };
      });
    },

    /**
     * Dismiss one layout warning: it needs no fix. Needs CAN_EDIT.
     * @param {{ caller: { principal: string, groups?: string[] } | null, id: string, warning: string }} request
     */
    dismissLayoutWarning({ caller, id, warning }) {
      return serial(async () => {
        const entry = layoutEditable(caller, id);
        const result = await changeLayout(entry, (layout) =>
          dismissLayout(layout, String(warning ?? ""), entry.meta.versions.at(-1).version),
        );
        return { status: result.changed ? "dismissed" : "unchanged", ...layoutForPage(entry.layout) };
      });
    },

    /**
     * The versions of a deck, newest first: who made each, when, what it did and which slides it
     * touched. Needs CAN_EDIT. `limit` is at most 500 newest; `all` lists every version, for the
     * History page, which thins the list itself.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     * @param {{ limit?: number, all?: boolean }} [options]
     */
    listVersions(caller, id, { limit = 50, all = false } = {}) {
      const entry = editable(caller, id);
      const max = all ? Infinity : Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
      const stored = entry.meta.versions;
      return {
        deck: entry.meta.id,
        version: stored.at(-1).version,
        total: stored.length,
        versions: stored
          .slice(-max)
          .reverse()
          .map((record) => describeVersion(record)),
      };
    },

    /**
     * The slide records (id, title, hash, in order) of the named versions, read from the deck's
     * record without opening any file, for a caller who may change the deck. A version the deck
     * does not have is left out.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     * @param {number[]} versions
     * @returns {Map<number, { slide_id: string | null, hash: string, title?: string }[]>}
     */
    versionSlideRecords(caller, id, versions) {
      const entry = editable(caller, id);
      const wanted = new Set(versions);
      return new Map(
        entry.meta.versions
          .filter((record) => wanted.has(record.version))
          .map((record) => [record.version, record.slides]),
      );
    },

    /**
     * One earlier version's deck document and its slide records (id, title, hash, in order), for
     * a caller who may change the deck (the level that lists its versions), so a person can see a
     * slide as a version had it.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     * @param {number | string} version
     */
    async readVersion(caller, id, version) {
      const entry = editable(caller, id);
      const record = entry.meta.versions.find((candidate) => candidate.version === Number(version));
      if (!record) throw new AxiError(`No version ${version} of this deck`, "NOT_FOUND");
      const list = await readList(entry.meta.id, record);
      const bytes = await files.read(storedPath(entry.meta.id, list, DECK_HTML_FILE) ?? `decks/${entry.meta.id}/none`);
      if (!bytes) throw new AxiError(`Version ${version} has no ${DECK_HTML_FILE}`, "NOT_FOUND");
      const html = bytes.toString("utf8");
      return { version: record.version, html, slides: record.slides };
    },

    /**
     * One file (a stylesheet, an image, a font) as an earlier version had it, for a caller who
     * may change the deck; the path is checked like a published one.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * @param {string} id
     * @param {number | string} version
     * @param {string} path
     */
    async readVersionFile(caller, id, version, path) {
      const entry = editable(caller, id);
      const record = entry.meta.versions.find((candidate) => candidate.version === Number(version));
      if (!record) throw new AxiError("No such file", "NOT_FOUND");
      const clean = assertDeckFilePath(path);
      const stored = storedPath(entry.meta.id, await readList(entry.meta.id, record), clean);
      const bytes = stored ? await files.read(stored) : null;
      if (!bytes) throw new AxiError("No such file", "NOT_FOUND");
      return bytes;
    },

    /**
     * Go back to the deck as an earlier version had it, as a new version: nothing is deleted, so
     * the restore can be undone by restoring the version before it. `baseVersion`, when given,
     * must still be the newest version. Needs CAN_EDIT on a hosted deck.
     * @param {{ caller: { principal: string, groups?: string[] } | null, deck: string, version: number | string, baseVersion?: number | string, note?: string }} request
     */
    restoreVersion({ caller, deck, version, baseVersion, note }) {
      return serial(async () => {
        const entry = editable(caller, deck);
        const latest = entry.meta.versions.at(-1).version;
        const wanted = Number(version);
        const record = entry.meta.versions.find((candidate) => candidate.version === wanted);
        if (!Number.isInteger(wanted) || !record) {
          throw new AxiError(`No version ${version}; this deck is at version ${latest}`, "VALIDATION_ERROR", [
            "Call list_versions for the versions",
          ]);
        }
        if (baseVersion !== undefined && baseVersion !== null && Number(baseVersion) !== latest) {
          throw new AxiError(
            `The deck is at version ${latest}, not ${baseVersion}; someone changed it since you looked`,
            "CONFLICT",
          );
        }
        if (wanted === latest) {
          return { unchanged: true, version: latest, touched: [] };
        }
        const list = await readList(entry.meta.id, record);
        const bytes = await files.read(
          storedPath(entry.meta.id, list, DECK_HTML_FILE) ?? `decks/${entry.meta.id}/none`,
        );
        if (!bytes) throw new AxiError(`Version ${wanted} has no ${DECK_HTML_FILE} to restore`, "SERVER_ERROR");
        const committed = await commitVersion({
          entry,
          meta: { ...entry.meta },
          caller,
          html: bytes.toString("utf8"),
          replace: new Map(),
          drop: new Set(),
          previous: list,
          action: "restore",
          note: cleanNote(note, `Restored version ${wanted}`),
          restoredFrom: wanted,
        });
        return {
          unchanged: false,
          version: committed.version,
          touched: committed.record.touched,
          restored_from: wanted,
        };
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
        entry.tag = await commitMeta(meta, entry.tag);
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
        await commitMeta({ ...entry.meta, removed_at: now().toISOString() }, entry.tag);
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
     * already made, so a note whose answer was lost is never posted twice. `to` (@name, an
     * address or nobody) and `forWhom` (`agent`, the default, or `person`) say who it is for;
     * without `to` it is for the writer's own agent, or the owner's when the writer cannot edit.
     * @param {{ caller: { principal: string } | null, deck: string, slide: string, text: string, version?: number | string, element?: object, client_id?: string, to?: string, forWhom?: string }} request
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
     * @param {{ caller: { principal: string } | null, deck: string, notes: Array<{ slide: string, text: string, version?: number | string, element?: object, client_id?: string, to?: string, forWhom?: string }> }} request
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
     * Mark an open comment resolved, with an optional note, linking the version the fix made: the
     * newest one the resolver published since taking it up, or `version` when given. Needs CAN_EDIT.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, note?: string, version?: number | string }} request
     */
    resolveComment({ caller, deck, comment_id: commentId, note, version }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status === "resolved")
          throw new AxiError(`Comment ${thread.comment_id} is already resolved`, "VALIDATION_ERROR");
        refuseOthersClaim(entry, thread, caller);
        const text = cleanText(note, { optional: true });
        const fix = fixVersionOf(entry, thread, caller, version);
        await append(entry, "resolve", caller, {
          comment_id: thread.comment_id,
          ...(text ? { text } : {}),
          ...(fix ? { version: fix } : {}),
        });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * Take a comment up: it is marked as being worked on and signed with whose agent took it
     * (`agent` is the agent's own name, optional). Taking it again as the same person renews the
     * claim's time; a comment another person's agent holds is refused until that claim goes stale.
     * Needs CAN_EDIT, and the comment must be for the caller's agent.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, agent?: string }} request
     */
    claimComment({ caller, deck, comment_id: commentId, agent }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status === "resolved") {
          throw new AxiError(`Comment ${thread.comment_id} is already resolved`, "VALIDATION_ERROR");
        }
        // Only the addressed person's agent may take a comment up, a stale claim included.
        if (!isForAgentOf(thread, entry.meta, caller.principal)) {
          throw new AxiError(notYours(thread, entry), "FORBIDDEN", [
            "A comment for a person reaches an agent when that person gives it to their agent",
          ]);
        }
        const own = thread.claim && writtenBy({ author: thread.claim.by }, caller.principal);
        if (thread.claim && !own && now().getTime() - Date.parse(thread.claim.at) < CLAIM_STALE_MS) {
          throw new AxiError(
            `Comment ${thread.comment_id} is being worked on by ${thread.claim.signed} since ${thread.claim.at}`,
            "CONFLICT",
            ["Leave it to them; once their claim is two hours old, the agent the comment is for can take it over"],
          );
        }
        // The holder claiming again renews the claim, so work that runs past two hours is not taken over.
        const label = cleanAgentLabel(agent) ?? (own ? thread.claim.agent : undefined);
        await append(entry, "claim", caller, { comment_id: thread.comment_id, ...(label ? { agent: label } : {}) });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * Give a claim up, so the comment is open again for the agent it is addressed to. The agent
     * that holds it, a manager of the deck, or anyone once the claim is stale may release it. Needs CAN_EDIT.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string }} request
     */
    releaseComment({ caller, deck, comment_id: commentId }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status !== "claimed") {
          throw new AxiError(`Comment ${thread.comment_id} is not being worked on`, "VALIDATION_ERROR");
        }
        refuseOthersClaim(entry, thread, caller);
        await append(entry, "release", caller, { comment_id: thread.comment_id });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * Hand a comment to someone else, by @name or address (`forWhom` `agent`, the default, or
     * `person`), or to nobody. The comment starts again from open: a claim was for the old
     * addressee. Its writer, its addressee, the holder of its claim and a manager may hand it on;
     * a comment for nobody may also be taken by anyone who can edit, for their own agent.
     * The thread keeps every past value in `to_history`. Needs CAN_VIEW at least.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, to: string, forWhom?: string }} request
     */
    assignComment({ caller, deck, comment_id: commentId, to, forWhom }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "comment");
        const thread = threadOf(entry, commentId);
        if (thread.status === "resolved") {
          throw new AxiError(
            `Comment ${thread.comment_id} is resolved; reopen it before handing it on`,
            "VALIDATION_ERROR",
          );
        }
        const target = parseTo(entry.meta, to, forWhom);
        const current = effectiveTo(thread, entry.meta);
        const takesForSelf =
          current === null &&
          can(caller, entry.meta, "resolve") &&
          target?.for === "agent" &&
          target.person === principalKey(caller.principal);
        if (!mayHandle(entry, thread, caller) && !takesForSelf) {
          throw new AxiError(notYours(thread, entry), "FORBIDDEN");
        }
        const same = (a, b) => (a === null || b === null ? a === b : a.person === b.person && a.for === b.for);
        if (!same(current, target))
          await append(entry, "assign", caller, { comment_id: thread.comment_id, to: target });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * Give a comment to the caller's own agent: the comment must be for the caller (to read) or for
     * nobody. Needs CAN_EDIT, since an agent acts with the person's access.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string }} request
     */
    giveToMyAgent({ caller, deck, comment_id: commentId }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "resolve");
        const thread = threadOf(entry, commentId);
        if (thread.status === "resolved") {
          throw new AxiError(`Comment ${thread.comment_id} is resolved; reopen it first`, "VALIDATION_ERROR");
        }
        const current = effectiveTo(thread, entry.meta);
        const mine = principalKey(caller.principal);
        if (current && current.person !== mine) throw new AxiError(notYours(thread, entry), "FORBIDDEN");
        if (!current || current.for === "person") {
          await append(entry, "assign", caller, { comment_id: thread.comment_id, to: { person: mine, for: "agent" } });
        }
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * The people a To field suggests: the owner and everyone granted directly. Anyone who can
     * comment may read it. People who hold access only through a group are not listed, because
     * the app cannot list a group's members: they are addressed by typing their address.
     * @param {{ principal: string } | null} caller
     * @returns {string[]}
     */
    people(caller, deck) {
      return knownPeople(commentable(caller, deck, "comment").meta).map((person) => person.principal);
    },

    /**
     * Wait for a comment nobody has taken up. Answers at once when there is one, else waits up to
     * `timeoutMs` (checking the files for comments another instance wrote), and answers with none
     * when the time is up. Needs CAN_VIEW; the caller's access is checked again on every look.
     * @param {{ principal: string, groups?: string[] } | null} caller
     * Only a comment for the caller's own agent wakes it, unless `all`: a comment for a person, or
     * for another person's agent, is not the caller's to act on.
     * @param {{ deck: string, timeoutMs?: number, tickMs?: number, syncMs?: number, all?: boolean }} request
     */
    async waitForOpenComments(caller, { deck, timeoutMs = 20_000, tickMs = 500, syncMs = 5_000, all = false }) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      let synced = Date.now();
      for (;;) {
        const entry = commentable(caller, deck, "read");
        const open = [...threadsOf(entry).values()].filter(
          (thread) => thread.status === "open" && (all || isForAgentOf(thread, entry.meta, caller.principal)),
        );
        if (open.length || Date.now() >= deadline) {
          return {
            deck: entry.meta.id,
            version: entry.meta.versions.at(-1).version,
            comments: open.map((thread) => describe(entry, thread)),
          };
        }
        await new Promise((resolve) => setTimeout(resolve, tickMs));
        if (Date.now() - synced >= syncMs) {
          synced = Date.now();
          // Through the queue: append's write and its push of the event must not interleave with a
          // sync, or the sync reads the new file first and the event is held twice.
          await serial(() => syncEvents(commentable(caller, deck, "read")));
        }
      }
    },

    /**
     * Open a resolved comment again, with an optional note. Needs CAN_EDIT, or being the person
     * who wrote the comment: whoever asked for a change can say it was not done.
     * @param {{ caller: { principal: string } | null, deck: string, comment_id: string, note?: string }} request
     */
    reopenComment({ caller, deck, comment_id: commentId, note }) {
      return serial(async () => {
        const entry = commentable(caller, deck, "comment");
        const thread = threadOf(entry, commentId);
        if (!can(caller, entry.meta, "resolve") && !writtenBy(thread, caller.principal)) {
          throw new AxiError("Reopening a comment needs CAN_EDIT, or being the person who wrote it", "FORBIDDEN");
        }
        if (thread.status !== "resolved")
          throw new AxiError(`Comment ${thread.comment_id} is not resolved`, "VALIDATION_ERROR");
        const text = cleanText(note, { optional: true });
        await append(entry, "reopen", caller, { comment_id: thread.comment_id, ...(text ? { text } : {}) });
        return describe(entry, threadOf(entry, thread.comment_id));
      });
    },

    /**
     * A deck's comments, oldest first, filtered by status (`open` by default), slide (an id or a
     * number) and author. Past `limit` it keeps the oldest, or the newest with `newest`. Needs
     * CAN_VIEW. Only the comments for the caller (to read, or for their agent) come back unless `all`.
     * @param {{ principal: string } | null} caller
     * @param {{ deck: string, status?: string, slide?: string, author?: string, limit?: number, newest?: boolean, all?: boolean }} query
     */
    listComments(caller, { deck, status = "open", slide, author, limit, newest = false, all = false }) {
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
          (all || isFor(thread, entry.meta, caller.principal)) &&
          (!author || writtenBy(thread, author)),
      );
      return {
        deck: entry.meta.id,
        version: entry.meta.versions.at(-1).version,
        status,
        scope: all ? "all" : "yours",
        matching: matching.length,
        truncated: matching.length > max,
        comments: (newest ? matching.slice(-max) : matching.slice(0, max)).map((thread) => describe(entry, thread)),
      };
    },

    /**
     * How many comment records a deck holds: it rises with every comment, reply, resolve,
     * reopen, claim and release, so a page can tell that something changed. Needs CAN_VIEW.
     */
    commentRevision(caller, deck) {
      return commentable(caller, deck, "read").lastSeq;
    },

    /**
     * Comments not yet resolved in a deck, in total (`open`, claimed ones included), how many of
     * those are claimed, how many are flagged, and per slide id. Needs CAN_VIEW.
     */
    commentCounts(caller, deck) {
      const entry = commentable(caller, deck, "read");
      const counts = { open: 0, claimed: 0, flagged: 0, by_slide: /** @type {Record<string, number>} */ ({}) };
      for (const thread of threadsOf(entry).values()) {
        if (thread.status === "resolved") continue;
        counts.open += 1;
        if (thread.status === "claimed") counts.claimed += 1;
        if (describe(entry, thread).flagged) counts.flagged += 1;
        counts.by_slide[thread.slide_id] = (counts.by_slide[thread.slide_id] ?? 0) + 1;
      }
      return counts;
    },
  };
}
