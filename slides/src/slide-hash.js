// Per-slide content hashes. The normalisation matches tellr's slide hash (strip comments,
// collapse whitespace, lowercase, sha256 truncated to 16 hex characters), so a hash names the
// same content in both tools. A slide's positional id and index and its identity stamp are
// removed first, so moving, renumbering or stamping a slide never reads as an edit.
import { createHash } from "node:crypto";

import * as cheerio from "cheerio";

export function normalizeHtml(html) {
  if (!html) return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .trim();
}

export function contentHash(html) {
  return createHash("sha256").update(normalizeHtml(html), "utf8").digest("hex").slice(0, 16);
}

/** Hash one slide's outer HTML with its root `id`, `data-slide-index` and `data-slide-id` removed. */
export function slideContentHash(slideHtml) {
  const $ = cheerio.load(slideHtml, null, false);
  const root = $.root().children().first();
  root.removeAttr("id");
  root.removeAttr("data-slide-index");
  root.removeAttr("data-slide-id");
  return contentHash($.html());
}

/** `[{ index, id, hash }]` for every `.slide` in a deck, in document order. */
export function deckSlideHashes(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .map((element, i) => ({
      index: i + 1,
      id: $(element).attr("id") ?? null,
      slide_id: $(element).attr("data-slide-id") ?? null,
      hash: slideContentHash($.html(element)),
    }));
}
