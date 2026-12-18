// The hosting app's MCP door: JSON-RPC over stateless streamable HTTP, answered as plain JSON.
// Each POST to /mcp carries one message (or a batch); there is no session and no event stream, so
// any instance can answer and a client that skips the session header still works.
//
// Every tool reads the caller from the request (never from its arguments) and goes through the
// deck store's permission check, so an agent sees only the decks its person may see.
import { COMMENT_LIMITS, COMMENT_STATUSES } from "./comments.js";
import { applyOpsProducer, lintHostedDeck, parseItems, touchedBy, writeSlideProducer } from "./edits.js";
import { levelFor, parseAccessChange } from "./permissions.js";
import { heldFields } from "./deck-store.js";
import { findPublishedSlide } from "./published-deck.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = [
  "Tools for slide decks held in the app: read them, comment on them, and (with edit access) change them.",
  "You see only the decks you have been given access to; a deck you cannot see reads as missing.",
  "To review: call list_decks, then list_slides for a deck's slides, then read_slide for one slide's",
  "text and speaker notes (include_html only when you need the markup). Leave your feedback with",
  "add_comment (one slide per comment; it is signed with your name) and answer others with reply.",
  "Every comment is for someone (its to): a person to read it, or that person's agent to act on it, or nobody.",
  "Name them with to (@name or an address) and for (agent, the default, or person); with no to, a comment is for your own",
  "agent, or the owner's when you cannot edit. list_comments and the poll show only the comments for you unless you pass all.",
  "Only the addressed person's agent may claim a comment; assign_comment hands one to someone else,",
  "and give_to_my_agent takes one meant for you, or for nobody, to your own agent.",
  "Comments are never deleted while the deck exists. list_comments shows them with a status of open, claimed (an agent is working on it, signed in claim) or resolved; one marked",
  "flagged was made on a slide that has since been deleted or changed, so check it against the slide",
  "as it is now (anchor.state says which, and since_version when).",
  "A deck is either local (not in the app) or in the app; a deck in the app has source hosted. An older deck marked source review-copy (with a notice) can be read and commented on but not changed until its owner runs `deck hosted publish`.",
  "If you can edit the deck (CAN_EDIT or better) and its source is hosted, the loop",
  "is: list_comments for the open comments; claim_comment the one you take up, so it shows as being",
  "worked on and signed as your agent; read_deck for the slides and their hashes; change them with",
  "apply_ops (move, delete, duplicate, skip, play, text edits, the motion switch) or write_slide (a",
  "slide's new markup), passing in base the hash you read for every slide you touch; then",
  "resolve_comment, with a short note saying what you did (it links the version your change made). A change is refused only when a slide it",
  "touches changed since you read it, so read that slide again and repeat the change if it still",
  "applies; edits to other slides never collide. Every change is a new version with your name, the",
  "time, the slides touched and a note (list_versions); restore_version goes back, as a new version.",
  "check_deck runs the deck's lint and returns the layout findings an editor's browser last measured",
  "on the deck's Edit page (the app runs no browser itself). release_comment gives a claim up; reopen_comment puts a resolved",
  "comment back if the fix was not right (the person who wrote the comment may reopen it too).",
  "If you manage the deck (CAN_MANAGE), who_has_access lists who holds what and share_deck gives, changes",
  "or takes away access for people and groups, or opens the deck to everyone who can open the app;",
  "a change applies from the very next request.",
].join(" ");

const DECK_ARG = { type: "string", description: "The deck id from list_decks" };
const COMMENT_ARG = { type: "string", description: "A comment id from list_comments, such as c3" };

const TO_ARGS = {
  to: {
    type: "string",
    description:
      "Who the comment is for: @name (the part before the @ of someone the deck names), an e-mail address, or nobody. Default: your own agent, or the owner's when you cannot edit",
  },
  for: {
    type: "string",
    enum: ["agent", "person"],
    description: "With to: their agent, to act on it (default), or the person themselves, to read it",
  },
};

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
        ...TO_ARGS,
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
      "List the comments for you on a deck (to read, or for your agent), oldest first, with their replies and who each is for; all true lists every comment. Filter by status (open, meaning nobody has taken it up, by default; claimed; resolved; or all), slide (id or number) and author. A comment with flagged true was made on a slide that has since been deleted or changed; anchor says which.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        status: { type: "string", enum: COMMENT_STATUSES, description: "open (default), resolved or all" },
        slide: { type: "string", description: "Only comments on this slide id or number" },
        author: { type: "string", description: "Only comments written by this person's e-mail address" },
        all: { type: "boolean", description: "Every comment, not only those for you" },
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
      "Mark an open comment resolved, with an optional short note saying what was done, and the version the fix made (needs CAN_EDIT). The comment is kept; its writer can reopen it.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        comment_id: COMMENT_ARG,
        note: { type: "string" },
        version: {
          type: "integer",
          description: "The version your fix made (default: the newest you published since taking the comment up)",
        },
      },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "reopen_comment",
    description:
      "Open a resolved comment again, with an optional note (needs CAN_EDIT, or being the person who wrote the comment).",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG, note: { type: "string" } },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "read_deck",
    description:
      "Read a hosted deck to edit it (needs CAN_EDIT; the app must hold the deck's source): each slide's number, slide id, hash, title and HTML. Pass the hash back in base for every slide you change. Name slides to read only those.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        slides: { type: "array", items: { type: "string" }, description: "Only these slide ids or numbers" },
        include_html: { type: "boolean", description: "Include each slide's HTML (default true)", default: true },
      },
      required: ["deck"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "apply_ops",
    description:
      "Change a hosted deck with edit items, all or none (needs CAN_EDIT): the same items `slidewright deck apply-ops` takes. An item is { target }, where target is { type: 'slide-op', op: 'delete'|'duplicate'|'move'|'skip'|'play'|'keep-variant', slide_id, ... } (move takes direction up|down, or after: <slide id>, or neither for the start; skip takes skip: true|false; play takes play: still|steps|cycle), { type: 'slide-text-edit', slide_id, node, before, after } or { type: 'deck-op', op: 'motion', enabled }. base maps each slide id you touch to the hash you read; a slide that changed since is refused. The change becomes a new version signed with your name.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        items: { type: "array", items: { type: "object" }, description: "The edit items, in order" },
        base: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Slide id to the hash you read it at, for every slide the items touch",
        },
        note: { type: "string", description: "A one-line note for the version" },
      },
      required: ["deck", "items", "base"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "write_slide",
    description:
      "Replace one slide's markup, or add a slide (needs CAN_EDIT). html is one <div class=\"slide\"> with the <style> blocks before it and the <script data-slide-scripts> after it that it owns. With slide (a slide id) it replaces that slide, keeping its id, and base must be the hash you read; without slide it adds a new slide after the slide id given in after (or 'start', default the end). The change becomes a new version signed with your name.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        slide: { type: "string", description: "The slide id to replace; leave out to add a slide" },
        base: { type: "string", description: "The hash of that slide as you read it (needed with slide)" },
        after: { type: "string", description: "To add: the slide id to add it after, or 'start'" },
        html: { type: "string", description: "The slide's markup" },
        note: { type: "string", description: "A one-line note for the version" },
      },
      required: ["deck", "html"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "check_deck",
    description:
      "Lint a hosted deck against its design pack's rules, its own rules and its structure (needs CAN_EDIT). It also returns the layout findings the deck's Edit page last measured in an editor's browser; the app runs no browser itself, so layout_checked is true only when that measurement is of the deck's current version and the note says what to do otherwise.",
    inputSchema: { type: "object", properties: { deck: DECK_ARG }, required: ["deck"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_versions",
    description:
      "List a hosted deck's versions, newest first: who made each, when, what it did, the slide ids it touched and its note (needs CAN_EDIT).",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, limit: { type: "integer", description: "At most this many (default 50)" } },
      required: ["deck"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "restore_version",
    description:
      "Put a hosted deck back as an earlier version had it, as a new version signed with your name (needs CAN_EDIT). Nothing is deleted. base_version, when given, must still be the newest version.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        version: { type: "integer", description: "The version to go back to" },
        base_version: { type: "integer", description: "The newest version you saw; refused if the deck moved on" },
        note: { type: "string" },
      },
      required: ["deck", "version"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "claim_comment",
    description:
      "Take an open comment up before you work on it (needs CAN_EDIT): it shows as being worked on, signed with whose agent took it. Refused unless the comment is for your agent, and while another person's agent holds it. resolve_comment finishes it, release_comment gives it up.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        comment_id: COMMENT_ARG,
        agent: { type: "string", description: "Your own name, such as Claude Code (optional)" },
      },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "assign_comment",
    description:
      "Hand an open or claimed comment to someone else: to is @name or an address (or nobody), for is their agent (default) or the person. The comment starts again as open for them. Its writer, its addressee, the agent holding it and a manager may do this.",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG, to: TO_ARGS.to, for: TO_ARGS.for },
      required: ["deck", "comment_id", "to"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "give_to_my_agent",
    description:
      "Make a comment meant for you, or for nobody, one for your own agent, which can then claim it (needs CAN_EDIT).",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "release_comment",
    description:
      "Give up a claim, so the comment is open again for the agent it is addressed to (needs CAN_EDIT; the agent that holds it, or a manager).",
    inputSchema: {
      type: "object",
      properties: { deck: DECK_ARG, comment_id: COMMENT_ARG },
      required: ["deck", "comment_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "who_has_access",
    description:
      "List who can open a deck and at what level: the owner, each person or group granted access, and whether it is open to everyone who can open the app (needs CAN_MANAGE).",
    inputSchema: { type: "object", properties: { deck: DECK_ARG }, required: ["deck"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "share_deck",
    description:
      "Change who has access to a deck (needs CAN_MANAGE). grants gives a person or a group a level (view, edit or manage), replacing the level they had; level none takes their access away. open_to_app opens the deck to everyone who can open the app at view or edit, or none to close it again. The owner's access never changes. The change applies from the next request, and the answer lists who now has access.",
    inputSchema: {
      type: "object",
      properties: {
        deck: DECK_ARG,
        grants: {
          type: "array",
          description: "The people and groups to change",
          items: {
            type: "object",
            properties: {
              principal: { type: "string", description: "A person's e-mail address, or a group's name" },
              kind: { type: "string", enum: ["user", "group"], description: "user (default) or group" },
              level: { type: "string", enum: ["view", "edit", "manage", "none"] },
            },
            required: ["principal", "level"],
            additionalProperties: false,
          },
        },
        open_to_app: {
          type: "string",
          enum: ["none", "view", "edit"],
          description: "Open the deck to everyone who can open the app, at this level (none closes it)",
        },
      },
      required: ["deck"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

/** @param {ReturnType<typeof import("./deck-store.js").createDeckStore>} store */
function toolHandlers(store) {
  /** A change's answer: what it did, and every slide's hash now, so the next change needs no read. */
  function changed(caller, deck, result) {
    const now = store.workingCopy(caller, deck);
    return {
      deck: now.meta.id,
      version: result.version,
      unchanged: result.unchanged,
      slides_touched: result.touched,
      ...(result.restored_from ? { restored_from: result.restored_from } : {}),
      ...(result.report ? { report: result.report } : {}),
      slides: now.slides.map((slide) => ({ number: slide.number, slide_id: slide.slide_id, hash: slide.hash })),
    };
  }

  return {
    list_decks(caller) {
      return {
        decks: store.visibleDecks(caller).map((meta) => ({
          id: meta.id,
          title: meta.title,
          access: levelFor(caller, meta),
          owner: meta.owner,
          ...heldFields(meta),
          version: meta.versions.at(-1).version,
          published_at: meta.versions.at(-1).published_at,
          slides: meta.versions.at(-1).slides.length,
          open_comments: store.commentCounts(caller, meta.id).open,
          claimed_comments: store.commentCounts(caller, meta.id).claimed,
        })),
      };
    },
    list_slides(caller, args) {
      const deck = store.readable(caller, args.deck);
      const counts = store.commentCounts(caller, args.deck);
      return {
        deck: deck.meta.id,
        title: deck.meta.title,
        ...heldFields(deck.meta),
        version: deck.meta.versions.at(-1).version,
        slides: deck.slides.map((slide) => ({
          number: slide.number,
          slide_id: slide.slide_id,
          hash: slide.hash,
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
        hash: slide.hash,
        title: slide.title,
        text: slide.text,
        notes: slide.notes,
        open_comments: (slide.slide_id && store.commentCounts(caller, args.deck).by_slide[slide.slide_id]) || 0,
      };
      if (args.include_html === true) result.html = slide.html;
      return result;
    },
    read_deck(caller, args) {
      const deck = store.workingCopy(caller, args.deck);
      const wanted = Array.isArray(args.slides) && args.slides.length ? args.slides.map(String) : null;
      const chosen = wanted
        ? wanted.map((key) => {
            const slide = findPublishedSlide(deck.slides, key);
            if (!slide) throw new Error(`No slide "${key}" in this deck. Call read_deck without slides for the ids.`);
            return slide;
          })
        : deck.slides;
      return {
        deck: deck.meta.id,
        title: deck.meta.title,
        version: deck.meta.versions.at(-1).version,
        slides: chosen.map((slide) => ({
          number: slide.number,
          slide_id: slide.slide_id,
          hash: slide.hash,
          title: slide.title,
          ...(args.include_html === false ? { text: slide.text, notes: slide.notes } : { html: slide.html }),
        })),
      };
    },
    async apply_ops(caller, args) {
      const items = parseItems(args.items);
      const result = await store.change({
        caller,
        deck: args.deck,
        action: "apply_ops",
        touches: touchedBy(items),
        base: args.base,
        note: args.note,
        produce: applyOpsProducer(items),
      });
      return changed(caller, args.deck, result);
    },
    async write_slide(caller, args) {
      if (typeof args.html !== "string" || !args.html.trim()) throw new Error("html needs the slide's markup");
      const slide = args.slide ? String(args.slide) : undefined;
      const result = await store.change({
        caller,
        deck: args.deck,
        action: "write_slide",
        touches: slide ? [slide] : [],
        base: slide ? { [slide]: args.base } : {},
        note: args.note,
        produce: writeSlideProducer({ slide, html: args.html, after: args.after }),
      });
      return changed(caller, args.deck, result);
    },
    check_deck: async (caller, args) => lintHostedDeck(store.workingCopy(caller, args.deck)),
    list_versions: (caller, args) => store.listVersions(caller, args.deck, { limit: args.limit }),
    async restore_version(caller, args) {
      const result = await store.restoreVersion({
        caller,
        deck: args.deck,
        version: args.version,
        baseVersion: args.base_version,
        note: args.note,
      });
      return changed(caller, args.deck, result);
    },
    claim_comment: (caller, args) =>
      store.claimComment({ caller, deck: args.deck, comment_id: args.comment_id, agent: args.agent }),
    release_comment: (caller, args) => store.releaseComment({ caller, deck: args.deck, comment_id: args.comment_id }),
    who_has_access: (caller, args) => store.access(caller, args.deck),
    share_deck(caller, args) {
      const { grants, revoke, open } = parseAccessChange({ grants: args.grants, open_to_app: args.open_to_app });
      if (!grants.length && !revoke.length && open === undefined) {
        throw new Error("Name a person or group in grants, or set open_to_app");
      }
      return store.changeAccess({ caller, deck: args.deck, grants, revoke, open });
    },
    add_comment: (caller, args) =>
      store.addComment({
        caller,
        deck: args.deck,
        slide: args.slide,
        text: args.text,
        version: args.version,
        to: args.to,
        forWhom: args.for,
      }),
    assign_comment: (caller, args) =>
      store.assignComment({ caller, deck: args.deck, comment_id: args.comment_id, to: args.to, forWhom: args.for }),
    give_to_my_agent: (caller, args) => store.giveToMyAgent({ caller, deck: args.deck, comment_id: args.comment_id }),
    reply: (caller, args) => store.reply({ caller, deck: args.deck, comment_id: args.comment_id, text: args.text }),
    list_comments: (caller, args) =>
      store.listComments(caller, {
        deck: args.deck,
        status: args.status,
        slide: args.slide,
        author: args.author,
        limit: args.limit,
        all: args.all === true,
      }),
    resolve_comment: (caller, args) =>
      store.resolveComment({
        caller,
        deck: args.deck,
        comment_id: args.comment_id,
        note: args.note,
        version: args.version,
      }),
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
