// The hosting app's decks: published copies and who may see them, kept in a file store the app
// alone writes. The deck's source stays with its owner; each publish adds a numbered version.
//
//   decks/<id>/meta.json          title, owner, grants, versions (written last, so a publish that
//                                 fails part way leaves the previous version current)
//   decks/<id>/v<n>/<path>        the files of version n (deck.html, deck.json, theme/, assets)
//
// The app runs as one instance and is the only writer, so one in-process queue serialises every
// change, and reads come from memory after `load()`.
import { AxiError } from "axi-sdk-js";

import { can, mergeGrants, principalKey } from "./permissions.js";
import { publishedDeckTitle, readPublishedSlides } from "./published-deck.js";

export const DECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PUBLISH_LIMITS = { maxFiles: 400, maxBytes: 24 * 1024 * 1024 };
export const DECK_HTML_FILE = "deck.html";

/**
 * @typedef {{ read(path: string): Promise<Buffer | null>, write(path: string, bytes: Buffer): Promise<void>, list(path: string): Promise<string[]> }} HostedFiles
 * A file store: `list` names the entries directly inside a folder (none when it is missing).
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

/** @param {HostedFiles} files */
export function createDeckStore(files, { now = () => new Date() } = {}) {
  /** @type {Map<string, { meta: any, html: string, slides: ReturnType<typeof readPublishedSlides> | null }>} */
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
          decks.set(id, { meta, html: await readCurrent(meta), slides: null });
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

        const version = (existing?.versions.at(-1)?.version ?? 0) + 1;
        for (const file of published) await files.write(`decks/${deckId}/v${version}/${file.path}`, file.bytes);
        const owner = existing?.owner ?? principalKey(caller.principal);
        const meta = {
          id: deckId,
          title: String(title || publishedDeckTitle(html, slides)).slice(0, 200),
          owner,
          grants: mergeGrants(owner, existing?.grants, grants),
          versions: [
            ...(existing?.versions ?? []),
            {
              version,
              published_at: now().toISOString(),
              published_by: principalKey(caller.principal),
              slides: slides.map((slide) => ({ slide_id: slide.slide_id, hash: slide.hash })),
            },
          ],
        };
        await files.write(`decks/${deckId}/meta.json`, Buffer.from(`${JSON.stringify(meta, null, 2)}\n`));
        decks.set(deckId, { meta, html, slides });
        return { meta, slides, version, created: !existing };
      });
    },
  };
}
