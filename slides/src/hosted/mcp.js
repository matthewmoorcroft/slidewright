// The hosting app's MCP door: JSON-RPC over stateless streamable HTTP, answered as plain JSON.
// Each POST to /mcp carries one message (or a batch); there is no session and no event stream, so
// any instance can answer and a client that skips the session header still works.
//
// Every tool reads the caller from the request (never from its arguments) and goes through the
// deck store's permission check, so an agent sees only the decks its person may see.
import { COMMENT_LIMITS, COMMENT_STATUSES } from "./comments.js";
import { levelFor } from "./permissions.js";
import { findPublishedSlide } from "./published-deck.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = [
  "Review tools for slide decks hosted for review.",
  "You see only the decks you have been given access to; a deck you cannot see reads as missing.",
  "To review: call list_decks, then list_slides for a deck's slides, then read_slide for one slide's",
  "text and speaker notes (include_html only when you need the markup). Leave your feedback with",
  "add_comment (one slide per comment; it is signed with your name) and answer others with reply.",
  "Comments are never deleted. list_comments shows them with a status of open or resolved; one marked",
  "flagged was made on a slide that has since been deleted or changed, so check it against the slide",
  "as it is now (anchor.state says which, and since_version when).",
  "If you are the deck's owner (CAN_EDIT or better), the loop is: list_comments for the open comments;",
  "apply each one to your local deck with the slidewright commands (deck apply, deck apply-ops,",
  "deck check); run `slidewright deck hosted publish <deck>` to publish the new version; then",
  "resolve_comment each comment you dealt with, with a short note saying what you did.",
  "reopen_comment puts one back if the fix was not right.",
].join(" ");

const DECK_ARG = { type: "string", description: "The deck id from list_decks" };
const COMMENT_ARG = { type: "string", description: "A comment id from list_comments, such as c3" };

export const MCP_TOOLS = [
  {
    name: "list_decks",
    description:
      "List the hosted decks you can see: id, title, your access level, version, slide count and open comments.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_slides",
    description: "List one deck's slides in order: number, slide id, title and how many open comments each has.",
    inputSchema: { type: "object", properties: { deck: DECK_ARG }, required: ["deck"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_slide",
    description:
      'Read one slide by slide id or 1-based number: its title, text and speaker notes, its open-comment count and its HTML (a 1280x720 <div class="slide"> frame) when include_html is true.',
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        slide: { type: "string", description: "A slide id from list_slides, or a 1-based slide number" },
        include_html: { type: "boolean", description: "Also return the slide's HTML", default: false },
      },
      required: ["deck", "slide"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_comment",
    description:
      "Comment on one slide (needs CAN_VIEW). The comment is signed with your name and anchored to the slide as it is in the version you read; pass version only if the deck may have been published again since you read the slide.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        slide: { type: "string", description: "A slide id from list_slides, or a 1-based slide number" },
        text: { type: "string", description: `Your comment, up to ${COMMENT_LIMITS.maxTextChars} characters` },
        version: { type: "integer", description: "The deck version you read (default: the newest)" },
      },
      required: ["deck", "slide", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "reply",
    description: "Reply to a comment (needs CAN_VIEW). The reply is signed with your name.",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG, text: { type: "string" } },
      required: ["deck", "comment_id", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "list_comments",
    description:
      "List a deck's comments, oldest first, with their replies. Filter by status (open by default, resolved or all), slide (id or number) and author. A comment with flagged true was made on a slide that has since been deleted or changed; anchor says which.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        status: { type: "string", enum: COMMENT_STATUSES, description: "open (default), resolved or all" },
        slide: { type: "string", description: "Only comments on this slide id or number" },
        author: { type: "string", description: "Only comments written by this person's e-mail address" },
        limit: { type: "integer", description: `At most this many (default ${COMMENT_LIMITS.listDefault})` },
      },
      required: ["deck"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "resolve_comment",
    description:
      "Mark an open comment resolved, with an optional short note saying what was done (needs CAN_EDIT, the deck owner's side). The comment is kept.",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG, note: { type: "string" } },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "reopen_comment",
    description: "Open a resolved comment again, with an optional note (needs CAN_EDIT).",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG, note: { type: "string" } },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
];

/** @param {ReturnType<typeof import("./deck-store.js").createDeckStore>} store */
function toolHandlers(store) {
  return {
    list_decks(caller) {
      return {
        decks: store.visibleDecks(caller).map((meta) => ({
          id: meta.id,
          title: meta.title,
          access: levelFor(caller, meta),
          owner: meta.owner,
          version: meta.versions.at(-1).version,
          published_at: meta.versions.at(-1).published_at,
          slides: meta.versions.at(-1).slides.length,
          open_comments: store.commentCounts(caller, meta.id).open,
        })),
      };
    },
    list_slides(caller, args) {
      const deck = store.readable(caller, args.deck);
      const counts = store.commentCounts(caller, args.deck);
      return {
        deck: deck.meta.id,
        title: deck.meta.title,
        version: deck.meta.versions.at(-1).version,
        slides: deck.slides.map((slide) => ({
          number: slide.number,
          slide_id: slide.slide_id,
          title: slide.title,
          open_comments: (slide.slide_id && counts.by_slide[slide.slide_id]) || 0,
        })),
      };
    },
    read_slide(caller, args) {
      const deck = store.readable(caller, args.deck);
      const slide = findPublishedSlide(deck.slides, args.slide);
      if (!slide) throw new Error(`No slide "${args.slide}" in this deck. Call list_slides for the ids.`);
      const result = {
        deck: deck.meta.id,
        version: deck.meta.versions.at(-1).version,
        number: slide.number,
        slide_id: slide.slide_id,
        title: slide.title,
        text: slide.text,
        notes: slide.notes,
        open_comments: (slide.slide_id && store.commentCounts(caller, args.deck).by_slide[slide.slide_id]) || 0,
      };
      if (args.include_html === true) result.html = slide.html;
      return result;
    },
    add_comment: (caller, args) =>
      store.addComment({ caller, deck: args.deck, slide: args.slide, text: args.text, version: args.version }),
    reply: (caller, args) => store.reply({ caller, deck: args.deck, comment_id: args.comment_id, text: args.text }),
    list_comments: (caller, args) =>
      store.listComments(caller, {
        deck: args.deck,
        status: args.status,
        slide: args.slide,
        author: args.author,
        limit: args.limit,
      }),
    resolve_comment: (caller, args) =>
      store.resolveComment({ caller, deck: args.deck, comment_id: args.comment_id, note: args.note }),
    reopen_comment: (caller, args) =>
      store.reopenComment({ caller, deck: args.deck, comment_id: args.comment_id, note: args.note }),
  };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/**
 * Answer MCP JSON-RPC messages for one caller.
 * @param {{ store: ReturnType<typeof import("./deck-store.js").createDeckStore>, serverInfo: { name: string, version: string } }} deps
 */
export function createMcpHandler({ store, serverInfo }) {
  const handlers = toolHandlers(store);

  async function one(message, caller) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(message?.id, -32600, "Invalid request");
    }
    const isNotification = message.id === undefined || message.id === null;
    if (isNotification) return null;
    const { id, method, params = {} } = message;
    if (method === "initialize") {
      const asked = params.protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: INSTRUCTIONS,
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    if (method === "tools/call") {
      const handler = Object.hasOwn(handlers, params.name) ? handlers[params.name] : null;
      if (!handler) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const value = await handler(caller, params.arguments ?? {});
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true },
        };
      }
    }
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  /**
   * @param {unknown} body the parsed request body
   * @param {{ principal: string }} caller
   * @returns {Promise<object | object[] | null>} null when nothing needs an answer (notifications)
   */
  return async function handle(body, caller) {
    if (Array.isArray(body)) {
      const answers = (await Promise.all(body.map((message) => one(message, caller)))).filter(Boolean);
      return answers.length ? answers : null;
    }
    return one(body, caller);
  };
}
