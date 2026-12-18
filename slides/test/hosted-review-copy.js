// A review copy as an earlier build stored it: the same files and record, with no `source`. The
// current build only ever writes app-held decks, so a test that needs one rewrites the storage.
import { createDeckStore } from "../src/hosted/deck-store.js";
import { readPublishedSlides } from "../src/hosted/published-deck.js";
import { slideRecords } from "../src/hosted/versions.js";

/**
 * Turn a published deck into a stored review copy and return a store that loaded it. `html`
 * replaces the deck document, for a copy whose slides carry no ids.
 * @param {ReturnType<typeof import("../src/hosted/files.js").memoryFiles>} files
 * @param {string} id
 * @param {{ html?: string, now?: () => Date }} [options]
 */
export async function loadAsReviewCopy(files, id, { html, now } = {}) {
  const metaPath = `decks/${id}/meta.json`;
  const meta = JSON.parse(files.files.get(metaPath).toString());
  delete meta.source;
  if (html !== undefined) {
    const newest = meta.versions.at(-1);
    files.files.set(`decks/${id}/${newest.dir}/deck.html`, Buffer.from(html));
    newest.slides = slideRecords(readPublishedSlides(html));
  }
  files.files.set(metaPath, Buffer.from(JSON.stringify(meta)));
  const store = createDeckStore(files, now ? { now } : {});
  await store.load();
  return store;
}
