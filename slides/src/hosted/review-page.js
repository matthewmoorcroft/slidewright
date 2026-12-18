// The hosted deck's Edit page: the same review chrome and review build the local app serves for a
// deck on disk (src/server.js `createChromeHtml`, slides/src/review.js `buildReviewHtml`), built
// from a deck in the hosting app's store. Everyone who can open the deck views, comments and
// presents. Someone with CAN_EDIT also gets the local page's slide toolbar and text editing: each
// change is one version for everyone (toolbar.js). A viewer's build leaves them out.
//
// Pure: the server decides who may see what and passes it in, so everything here is a function of
// what it is given. The comment store is the one source: the Conversation panel is that store's
// threads drawn as chat entries, and a note sent from an annotation card becomes one comment.
import { AxiError } from "axi-sdk-js";

import { chatEntryForPrompt } from "../../../src/chat-messages.js";
import { injectLavishSdk } from "../../../src/html-transform.js";
import { createChromeHtml, extractArtifactHead } from "../../../src/server.js";
import { APP_NAME } from "../identity.js";
import { normalizeMotion } from "../motion.js";
import { buildReviewHtml } from "../review.js";

/** At most this many notes in one send; more than a person writes between two sends. */
export const MAX_NOTES_PER_SEND = 50;

/** The artifact token for a version: the chrome only needs one that names it and differs per load. */
export const artifactTokenFor = (version, sequence = 0) => `h${version}-${sequence}`;

/**
 * The deck's review document: its review build with the annotation SDK. It is served with a
 * sandbox policy (no allow-same-origin), so the deck's scripts cannot call the app as the viewer.
 * @param {string} html the deck's deck.html
 * @param {string} deckId
 * @param {number} version
 * @param {string} token
 * @param {{ editable?: boolean, deckConfig?: Buffer | null, slides?: Array<{ slide_id: string, hash: string }> }} [options]
 *   `editable` adds the slide toolbar, with each slide's hash (from `slides`, the store's read of the deck)
 *   for the toolbar to send back; `deckConfig` is the deck's deck.json
 */
export function reviewDocument(
  html,
  deckId,
  version,
  token,
  { editable = false, deckConfig = null, slides = [] } = {},
) {
  const review = editable
    ? buildReviewHtml(html, {
        motion: motionOf(deckConfig),
        slideHashes: new Map(slides.map((slide) => [slide.slide_id, slide.hash])),
      })
    : buildReviewHtml(html, { viewOnly: true });
  // The deck's relative files (theme, images, fonts) resolve against this document's own address,
  // `/deck/<id>/artifact/`, which serves them; a base tag or an SDK tag the deck carried would
  // point somewhere else or run the SDK twice.
  const own = review
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*\bsrc="\/sdk\.js[^"]*"[^>]*><\/script>/gi, "");
  return injectLavishSdk(own, deckId, version, token);
}

/** The motion setting of a deck's deck.json; one that is missing or does not read has the defaults. */
function motionOf(deckConfig) {
  try {
    return normalizeMotion(deckConfig ? JSON.parse(deckConfig.toString("utf8"))?.motion : undefined, "deck.json");
  } catch {
    return normalizeMotion(undefined, "deck.json");
  }
}

/**
 * The comment threads as the chrome's transcript: one entry per comment, oldest first, each with
 * the thread's replies, its resolution, whose agent has claimed it and where its slide stands now. The revision rises with
 * every comment event and every version, so the page redraws exactly when something changed.
 * @param {{ threads: any[], version: number, records: number, you: string, canResolve: boolean, canManage?: boolean }} view
 */
export function chatState({ threads, version, records, you, canResolve, canManage = false }) {
  const mine = (author) => String(author).toLowerCase() === String(you).toLowerCase();
  const chat = threads.map((thread) => {
    const entry = {
      role: "user",
      kind: thread.element ? "annotation" : "message",
      text: thread.text,
      at: thread.created_at,
      hosted: {
        comment_id: thread.comment_id,
        author: thread.author,
        mine: mine(thread.author),
        status: thread.status,
        version: thread.version,
        slide_id: thread.slide_id,
        slide_number: thread.slide_number,
        flagged: thread.flagged,
        anchor_state: thread.anchor.state,
        replies: thread.replies,
        resolution: thread.resolution,
        claim: thread.claim ? { signed: thread.claim.signed, at: thread.claim.at } : null,
        to_label: thread.to_label,
        // Who may hand a comment on, and who may take one to their own agent, as the store rules
        // (deck-store.js assignComment, giveToMyAgent): the buttons show only what would be accepted.
        can_give:
          canResolve &&
          thread.status !== "resolved" &&
          (!thread.to || (mine(thread.to.person) && thread.to.for === "person")),
        can_hand_on:
          thread.status !== "resolved" &&
          (mine(thread.author) ||
            canManage ||
            Boolean(thread.to && mine(thread.to.person)) ||
            Boolean(thread.claim && mine(thread.claim.by))),
      },
    };
    if (thread.client_id) entry.prompt_id = thread.client_id;
    if (thread.element) entry.anchor = thread.element;
    return entry;
  });
  return { chat, chat_revision: records + version, ack_ids: [], can_resolve: canResolve };
}

/**
 * One queued note from an annotation card, as the comment it becomes. The slide comes from the
 * card's own target (the SDK names the slide it is in) and its version from the page that queued
 * it (`hosted_version`), so a note made before a new version is anchored to what was commented on;
 * a note with no slide, a freeform message
 * or a whiteboard or layout note has nowhere on a deck to stand and is refused.
 * @param {any} prompt
 * @returns {{ slide: string, text: string, element: object | undefined, client_id: string | undefined, version: number | undefined, to: string | undefined, forWhom: string | undefined }}
 */
export function commentFromPrompt(prompt) {
  const refuse = (message) => new AxiError(message, "VALIDATION_ERROR");
  if (!prompt || typeof prompt !== "object") throw refuse("A note must be an object");
  const tag = String(prompt.tag || "");
  if (tag === "message" || tag === "whiteboard" || tag === "layout-warnings") {
    throw refuse("A comment is about an element on a slide: click one and write your note there");
  }
  if (Array.isArray(prompt.attachments) && prompt.attachments.length) {
    throw refuse("A comment on a hosted deck is text only: remove the image and send it again");
  }
  const target = prompt.target && typeof prompt.target === "object" ? prompt.target : {};
  const slide = typeof target.slide_id === "string" ? target.slide_id : "";
  if (!slide) throw refuse("That element is not on a slide, so a comment cannot be anchored to it");
  const entry = chatEntryForPrompt(prompt, new Date(0).toISOString());
  return {
    slide,
    text: String(prompt.prompt ?? ""),
    element: entry?.anchor,
    client_id: entry?.prompt_id,
    version: Number.isSafeInteger(prompt.hosted_version) ? prompt.hosted_version : undefined,
    // Who the comment is for, from the card's To field; the store checks it names someone with access.
    to:
      typeof prompt.hosted_to === "string" && prompt.hosted_to.trim()
        ? prompt.hosted_to.trim().slice(0, 300)
        : undefined,
    forWhom: typeof prompt.hosted_for === "string" ? prompt.hosted_for : undefined,
  };
}

/**
 * The chrome page for a deck. `chat` is the first paint of the Conversation panel; the page then
 * follows the deck through its state route.
 * `exports` shows the Export menu, which the page asks the app for (PDF, PowerPoint and GIF).
 * @param {{ deck: { id: string, title: string }, html: string, version: number, you: string,
 *   access: string, canResolve: boolean, canEdit?: boolean, canQueueFixes?: boolean, history: boolean,
 *   chat: ReturnType<typeof chatState>, people?: string[], exports?: boolean, layout?: any[] }} view
 *   `history` is whether the top bar's History item opens the deck's History page for this person.
 *   `canEdit` is set for a hosted deck whose caller has CAN_EDIT: its page then sends toolbar
 *   changes to the app.
 *   `layout` is the deck's stored layout warnings, which the page's inbox starts from.
 */
export function editPage({
  deck,
  html,
  version,
  you,
  access,
  canResolve,
  canEdit = false,
  canQueueFixes = false,
  history,
  chat,
  people = [],
  exports = false,
  layout = [],
}) {
  const head = extractArtifactHead(html);
  return createChromeHtml(
    {
      key: deck.id,
      file: deck.title,
      status: "active",
      chat: chat.chat,
      chat_revision: chat.chat_revision,
      layout_warnings: layout,
    },
    {
      layoutGateEnabled: false,
      faviconTag: head.faviconTag,
      title: `${deck.title} · ${APP_NAME}`,
      artifactRevision: version,
      artifactLoadToken: artifactTokenFor(version),
      chromeLoadToken: "hosted",
      hosted: {
        deck,
        you,
        access,
        version,
        canResolve,
        history,
        people,
        exports,
        canQueueFixes,
        stateUrl: `/api/${encodeURIComponent(deck.id)}/state`,
        toolbarUrl: canEdit ? `/api/decks/${encodeURIComponent(deck.id)}/toolbar` : "",
      },
    },
  );
}
