// Which deck a review build belongs to. Kept apart from deck-config.js, with no imports beyond
// node, because the top-level CLI loads it for every open; the file names match deck-config.js
// (DECK_FILE, DECK_HTML) and review.js (reviewPathFor).
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The deck folder a review build belongs to, or null: `<deck>/deck.review.html` beside a deck.json
 * or deck.html. The CLI's open output uses it to send the agent to `deck poll`.
 * @param {string} file
 */
export function deckDirForReview(file) {
  if (path.basename(file) !== "deck.review.html") return null;
  const dir = path.dirname(path.resolve(file));
  return existsSync(path.join(dir, "deck.json")) || existsSync(path.join(dir, "deck.html")) ? dir : null;
}
