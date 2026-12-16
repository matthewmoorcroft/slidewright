// The hosting app's HTTP surface, separate from the local app: it serves the MCP door, the list of
// decks a caller can see, the publish route, and a deck's slide frames, files and presentation
// (the pieces a viewer is built from), and nothing else. It never opens a file path it is given;
// every deck it serves was published into its own store.
//
// Trust: the caller is named by the hosting platform's proxy in request headers (which ones is
// the platform adapter's choice). The server must listen only where that proxy is the one way in
// (loopback behind it), because whoever can reach it directly could write those headers.
//
// Groups: the platform adapter's `groupsFor` hook names the groups of the person a request is from,
// and the server asks it on every request, so a person taken out of a group (or a deck taken away
// from one) is refused on their next request. The hook may cache for itself; this module never does.
import http from "node:http";

import { AxiError } from "axi-sdk-js";

import { isOpaqueOriginFontLoad } from "../font-cors.js";
import { createMcpHandler } from "./mcp.js";
import {
  PAGE_CONTENT_SECURITY_POLICY,
  PRESENT_CONTENT_SECURITY_POLICY,
  SLIDE_CONTENT_SECURITY_POLICY,
  SLIDE_FRAME_POLICY,
  messagePage,
  presentDocument,
  slideDocument,
} from "./pages.js";
import { levelFor, parseAccessChange, principalKey } from "./permissions.js";
import { PUBLISH_LIMITS, assertDeckFilePath, notFound } from "./deck-store.js";

// Base64 grows a body by a third; leave room for the JSON around the files.
export const MAX_BODY_BYTES = Math.ceil(PUBLISH_LIMITS.maxBytes * 1.4) + 64 * 1024;

const MAX_GROUPS = 1000;

const FILE_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8",
};

const STATUS = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  VALIDATION_ERROR: 400,
  AUTH_ERROR: 401,
  TOO_LARGE: 413,
  CONFLICT: 409,
};

// The longest a request may wait for a comment: a platform proxy answers a request that takes
// longer than about a minute with an error of its own.
const MAX_WAIT_SECONDS = 25;

/**
 * The caller named by the first of `principalHeaders` that is present, e.g. an e-mail header
 * before a user-id header. Returns null when none is.
 * @param {Record<string, string | string[] | undefined>} headers lower-case names
 * @param {string[]} principalHeaders
 */
export function callerFromHeaders(headers, principalHeaders) {
  for (const name of principalHeaders) {
    const raw = headers[name.toLowerCase()];
    const value = principalKey(Array.isArray(raw) ? raw[0] : raw);
    if (value) return { principal: value };
  }
  return null;
}

/** A caller's groups from the adapter's hook, as comparable names; a hook that fails names none. */
async function groupsOf(groupsFor, caller, headers) {
  if (!groupsFor) return [];
  try {
    const named = await groupsFor(caller, headers);
    if (!Array.isArray(named)) return [];
    const names = named.filter((name) => typeof name === "string").map(principalKey);
    return [...new Set(names.filter(Boolean))].slice(0, MAX_GROUPS);
  } catch (error) {
    // Fail closed: no group grant applies, while what the person holds directly still does.
    console.error(`[hosted] group lookup failed: ${error?.message ?? error}`);
    return [];
  }
}

function json(status, value, extra = {}) {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
    body: Buffer.from(JSON.stringify(value)),
  };
}

/** A page. Never cached, never sniffed; `policy` is the document's own Content-Security-Policy. */
function page(status, html, policy = PAGE_CONTENT_SECURITY_POLICY, extra = {}) {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": policy,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      ...extra,
    },
    body: Buffer.from(html),
  };
}

/** What a person sees when a page request fails; an unexpected failure shows no details. */
function pageFailure(error) {
  const status = error instanceof AxiError ? (STATUS[error.code] ?? 400) : 500;
  const known = error instanceof AxiError;
  const titles = {
    404: "Not found",
    403: "Not allowed",
    401: "Not signed in",
    413: "Too large",
    500: "Something went wrong",
  };
  return page(
    status,
    messagePage({
      title: titles[status] ?? "That did not work",
      message: status === 500 || !known ? "The hosting app could not answer." : error.message,
    }),
  );
}

function failure(error) {
  const status = error instanceof AxiError ? (STATUS[error.code] ?? 400) : 500;
  const message = status === 500 ? "The hosting app could not answer" : error.message;
  return json(status, { error: message, code: error instanceof AxiError ? error.code : "SERVER_ERROR" });
}

function parseJson(body) {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new AxiError("The request body is not JSON", "VALIDATION_ERROR");
  }
}

/** The publish body's files, decoded and path-checked. */
function decodeFiles(files) {
  if (!Array.isArray(files)) throw new AxiError("files must be a list", "VALIDATION_ERROR");
  return files.map((file) => {
    if (typeof file?.base64 !== "string") throw new AxiError("Each file needs base64 content", "VALIDATION_ERROR");
    return { path: assertDeckFilePath(file.path), bytes: Buffer.from(file.base64, "base64") };
  });
}

/**
 * @param {{
 *   store: ReturnType<typeof import("./deck-store.js").createDeckStore>,
 *   identify: (headers: Record<string, any>) => { principal: string } | null,
 *   groupsFor?: (caller: { principal: string }, headers: Record<string, any>) => string[] | Promise<string[]>,
 *   allowedOrigins?: string[],
 *   serverInfo: { name: string, version: string },
 * }} options
 */
export function createHostedServer({ store, identify, groupsFor, allowedOrigins = [], serverInfo }) {
  const mcp = createMcpHandler({ store, serverInfo });
  const origins = new Set(allowedOrigins.map((origin) => origin.replace(/\/$/, "").toLowerCase()));
  const isAllowedOrigin = (value) => origins.has(String(value).replace(/\/$/, "").toLowerCase());

  /**
   * Whether a state-changing request comes from this app's own pages or from a client that is not
   * a browser. A browser always says where a request came from (Origin, Sec-Fetch-Site, or at
   * least Referer), and any of those naming another site refuses it.
   */
  function isSameOrigin(headers) {
    if (headers.origin && !isAllowedOrigin(headers.origin)) return false;
    const site = headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") return false;
    if (!headers.origin && headers.referer) {
      try {
        if (!isAllowedOrigin(new URL(String(headers.referer)).origin)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Every slide frame, presentation and file: each starts at the deck store's readable check. */
  async function handlePage({ method, pathname, headers, caller }) {
    const route = /^\/deck\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (!route) throw new AxiError("Not found", "NOT_FOUND");
    let id;
    let rest;
    try {
      id = decodeURIComponent(route[1]);
      rest = route[2] ?? "";
    } catch {
      throw notFound();
    }

    const slide = /^slides\/(\d{1,5})$/.exec(rest);
    if (method === "GET" && slide) {
      const view = store.readable(caller, id);
      const html = slideDocument(view.html, Number(slide[1]), id);
      if (html === null) throw new AxiError("No such slide", "NOT_FOUND");
      return page(200, html, SLIDE_FRAME_POLICY);
    }

    if (method === "GET" && (rest === "present" || rest === "present/")) {
      const html = presentDocument(store.readable(caller, id).html);
      if (html === null) throw new AxiError("This deck has no slides to present", "NOT_FOUND");
      return page(200, html, PRESENT_CONTENT_SECURITY_POLICY);
    }

    // A deck's files are served under the frame's base address and beside the presentation.
    const file = /^(?:files|present)\/(.+)$/.exec(rest);
    if (method === "GET" && file) {
      let path;
      try {
        path = decodeURIComponent(file[1]);
      } catch {
        throw new AxiError("No such file", "NOT_FOUND");
      }
      const bytes = await store.readFile(caller, id, path);
      const type = FILE_TYPES[path.slice(path.lastIndexOf(".")).toLowerCase()] ?? "application/octet-stream";
      return {
        status: 200,
        headers: {
          "content-type": type,
          "content-security-policy": SLIDE_CONTENT_SECURITY_POLICY,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          vary: "Origin",
          // The sandboxed slide has an opaque origin, so only its own font loads need CORS.
          ...(isOpaqueOriginFontLoad({ headers }, path) ? { "access-control-allow-origin": "null" } : {}),
        },
        body: bytes,
      };
    }

    // Reading the deck first keeps a stranger's answer the same for every unknown address.
    store.readable(caller, id);
    throw new AxiError("Not found", "NOT_FOUND");
  }

  /**
   * Answer one request. Pure apart from the store, so tests call it without opening a port.
   * @param {{ method: string, url: string, headers: Record<string, any>, body?: Buffer }} request
   */
  async function handle({ method, url, headers, body = Buffer.alloc(0) }) {
    const { pathname, searchParams } = new URL(url, "http://hosted.invalid");
    // A browser gets a page for every answer on the deck routes, errors included.
    const pageRequest = pathname.startsWith("/deck/");
    try {
      if (pathname === "/health" && method === "GET") return json(200, { app: serverInfo.name, ok: true });

      const identified = identify(headers);
      if (!identified) throw new AxiError("No signed-in caller on this request", "AUTH_ERROR");
      // Groups come only from the adapter's hook, never from the identity `identify` returns.
      const caller = { principal: identified.principal, groups: await groupsOf(groupsFor, identified, headers) };

      // A browser page on another site must not drive these routes with the caller's sign-in.
      // Clients that send no Origin (agents, the CLI) are not browsers and pass.
      if (method !== "GET" && !isSameOrigin(headers)) throw new AxiError("Cross-site request refused", "FORBIDDEN");

      if (pathname === "/mcp") {
        if (method !== "POST") return json(405, { error: "Use POST for MCP" }, { allow: "POST" });
        const answer = await mcp(parseJson(body), caller);
        return answer === null
          ? { status: 202, headers: { "cache-control": "no-store" }, body: Buffer.alloc(0) }
          : json(200, answer);
      }

      if (pageRequest) {
        return await handlePage({ method, pathname, headers, caller });
      }

      if (pathname === "/" && method === "GET") {
        return json(200, {
          app: serverInfo.name,
          mcp: "/mcp",
          you: caller.principal,
          decks: store.visibleDecks(caller).length,
        });
      }

      if (pathname === "/api/decks" && method === "GET") {
        return json(200, {
          decks: store.visibleDecks(caller).map((meta) => ({
            id: meta.id,
            title: meta.title,
            access: levelFor(caller, meta),
            source: meta.source ?? "local",
            version: meta.versions.at(-1).version,
            published_at: meta.versions.at(-1).published_at,
          })),
        });
      }

      const publish = /^\/api\/decks\/([^/]+)\/versions$/.exec(pathname);
      if (publish && method === "POST") {
        const request = parseJson(body);
        const { grants, revoke } = parseAccessChange({ grants: request.grants });
        if (revoke.length)
          throw new AxiError("A publish only adds grants; use the access route to remove one", "VALIDATION_ERROR");
        const result = await store.publish({
          caller,
          id: decodeURIComponent(publish[1]),
          files: decodeFiles(request.files),
          grants,
          title: typeof request.title === "string" ? request.title : undefined,
          adopt: request.adopt === true,
          note: typeof request.note === "string" ? request.note : undefined,
        });
        return json(result.created ? 201 : 200, {
          deck: result.meta.id,
          title: result.meta.title,
          source: result.meta.source ?? "local",
          version: result.version,
          slides: result.slides.length,
          owner: result.meta.owner,
          grants: result.meta.grants,
        });
      }

      const manifest = /^\/api\/decks\/([^/]+)\/manifest$/.exec(pathname);
      if (manifest && method === "GET") return json(200, store.manifest(caller, decodeURIComponent(manifest[1])));

      const fileRoute = /^\/api\/decks\/([^/]+)\/files\/(.+)$/.exec(pathname);
      if (fileRoute && method === "GET") {
        const path = decodeURIComponent(fileRoute[2]);
        const bytes = await store.readFile(caller, decodeURIComponent(fileRoute[1]), path);
        return json(200, { path, base64: bytes.toString("base64") });
      }

      const commentsRoute = /^\/api\/decks\/([^/]+)\/comments$/.exec(pathname);
      if (commentsRoute && method === "GET") {
        const deckId = decodeURIComponent(commentsRoute[1]);
        const wait = Math.min(Math.max(Number(searchParams.get("wait") ?? 0) || 0, 0), MAX_WAIT_SECONDS);
        const status = searchParams.get("status") ?? "open";
        if (status === "open" && wait > 0) {
          return json(200, await store.waitForOpenComments(caller, { deck: deckId, timeoutMs: wait * 1000 }));
        }
        return json(200, store.listComments(caller, { deck: deckId, status }));
      }

      const access = /^\/api\/decks\/([^/]+)\/access$/.exec(pathname);
      if (access && method === "GET") return json(200, store.access(caller, decodeURIComponent(access[1])));
      if (access && method === "POST") {
        const { grants, revoke, open } = parseAccessChange(parseJson(body));
        if (!grants.length && !revoke.length && open === undefined) {
          throw new AxiError("Name a grant to give or take away, or open_to_app", "VALIDATION_ERROR");
        }
        return json(
          200,
          await store.changeAccess({ caller, deck: decodeURIComponent(access[1]), grants, revoke, open }),
        );
      }

      const deck = /^\/api\/decks\/([^/]+)$/.exec(pathname);
      if (deck && method === "DELETE") {
        return json(200, await store.removeDeck({ caller, deck: decodeURIComponent(deck[1]) }));
      }

      throw new AxiError("Not found", "NOT_FOUND");
    } catch (error) {
      return pageRequest ? pageFailure(error) : failure(error);
    }
  }

  /** Serve over node:http. The body is drained before a 413, so the client reads the answer. */
  function listen({ port, host = "127.0.0.1" }) {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) tooLarge = true;
        else chunks.push(chunk);
      }
      const answer = tooLarge
        ? json(413, { error: `A request is at most ${MAX_BODY_BYTES} bytes`, code: "TOO_LARGE" })
        : await handle({
            method: req.method ?? "GET",
            url: req.url ?? "/",
            headers: req.headers,
            body: Buffer.concat(chunks),
          });
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
    server.on("error", (error) => console.error(`[hosted] listener error: ${error.message}`));
    return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
  }

  return { handle, listen };
}
