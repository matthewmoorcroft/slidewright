// The hosting app's MCP door: JSON-RPC over stateless streamable HTTP, answered as plain JSON.
// Each POST to /mcp carries one message (or a batch); there is no session and no event stream, so
// any instance can answer and a client that skips the session header still works.
//
// Every tool reads the caller from the request (never from its arguments) and goes through the
// deck store's permission check, so an agent sees only the decks its person may see.
import { levelFor } from "./permissions.js";
import { findPublishedSlide } from "./published-deck.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = [
  "Review tools for slide decks hosted for review.",
  "Call list_decks first, then list_slides for a deck's slides, then read_slide for one slide's",
  "text and speaker notes (include_html only when you need the markup).",
  "You see only the decks you have been given access to; a deck you cannot see reads as missing.",
].join(" ");

const DECK_ARG = { type: "string", description: "The deck id from list_decks" };

export const MCP_TOOLS = [
  {
    name: "list_decks",
    description: "List the hosted decks you can see: id, title, your access level, version and slide count.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_slides",
    description: "List one deck's slides in order: number, slide id and title.",
    inputSchema: { type: "object", properties: { deck: DECK_ARG }, required: ["deck"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_slide",
    description:
      'Read one slide by slide id or 1-based number: its title, text and speaker notes, and its HTML (a 1280x720 <div class="slide"> frame) when include_html is true.',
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
        })),
      };
    },
    list_slides(caller, args) {
      const deck = store.readable(caller, args.deck);
      return {
        deck: deck.meta.id,
        title: deck.meta.title,
        version: deck.meta.versions.at(-1).version,
        slides: deck.slides.map((slide) => ({ number: slide.number, slide_id: slide.slide_id, title: slide.title })),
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
      };
      if (args.include_html === true) result.html = slide.html;
      return result;
    },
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
