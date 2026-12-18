// The hosting app's HTTP surface, separate from the local app: it serves the MCP door, the
// library of decks a caller can see, each deck's Edit page (the local app's own chrome and review
// build, review-page.js) with the routes that page calls, the presentation and the publish route.
// It never opens a file path it is given; every deck it serves was published into its own store.
// The Edit page views, comments and presents and changes no deck. A deck changes only through
// publish, the MCP tools (write_slide, apply_ops, restore_version), the access routes and
// DELETE /api/decks/<id>, each behind the store's permission check.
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

import { DERIVED_COPY_NOTE } from "../export.js";
import { deckExportClient } from "../export-routes.js";
import { isOpaqueOriginFontLoad } from "../font-cors.js";
import { createSdkJs } from "../../../src/server.js";
import { HOSTED_EXPORT_FORMATS } from "./export.js";
import { createAssets } from "./assets.js";
import { COMMENT_LIMITS } from "./comments.js";
import { HISTORY_CONTENT_SECURITY_POLICY, historyListPage, historyVersionPage } from "./history-page.js";
import { createMcpHandler } from "./mcp.js";
import {
  LIBRARY_CONTENT_SECURITY_POLICY,
  LIBRARY_SCRIPT,
  PAGE_CONTENT_SECURITY_POLICY,
  PRESENT_CONTENT_SECURITY_POLICY,
  SLIDE_CONTENT_SECURITY_POLICY,
  SLIDE_FRAME_POLICY,
  deckUrl,
  libraryPage,
  messagePage,
  presentDocument,
  slideDocument,
} from "./pages.js";
import { can, levelFor, parseAccessChange, principalKey } from "./permissions.js";
import {
  MAX_NOTES_PER_SEND,
  artifactTokenFor,
  chatState,
  commentFromPrompt,
  editPage,
  reviewDocument,
} from "./review-page.js";
import { applyToolbarEdits, toolbarState, undoToolbarEdit } from "./toolbar.js";
import { PUBLISH_LIMITS, assertDeckFilePath, heldFields, notFound } from "./deck-store.js";
import { LAYOUT_REPORT_MAX_BYTES } from "./layout.js";

// Base64 grows a body by a third; leave room for the JSON around the files.
export const MAX_BODY_BYTES = Math.ceil(PUBLISH_LIMITS.maxBytes * 1.4) + 64 * 1024;

const MAX_GROUPS = 1000;

// The Edit page sends a few notes, a reply or a resolve: JSON of a few thousand characters each.
const MAX_NOTE_BODY_BYTES = COMMENT_LIMITS.maxTextChars * 8 * MAX_NOTES_PER_SEND + 4096;

/** The review document's policy: the same sandbox the Edit page's frame has, and only that page may frame it. */
const REVIEW_FRAME_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'self'";

/** The Edit page itself is a top-level page: nothing may frame it. */
const EDIT_PAGE_POLICY = "frame-ancestors 'none'";

const TOKEN_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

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
  BUSY: 429,
  TIMEOUT: 504,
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

const safeDecode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

function redirect(location) {
  return {
    status: 303,
    headers: { location, "cache-control": "no-store", "content-security-policy": PAGE_CONTENT_SECURITY_POLICY },
    body: Buffer.alloc(0),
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
 *   assetsDir?: string,
 *   now?: () => Date,
 *   exporter?: ReturnType<typeof import("./export.js").createHostedExporter>,
 * }} options `assetsDir` is where a bundled app keeps chrome.css, chrome-client.js and library.css;
 *   `now` is the clock the History page counts a version's age from. `exporter` builds PDF,
 *   PowerPoint and GIF files with a Chrome beside the app; without one the export routes answer
 *   that export is not available here.
 */
export function createHostedServer({
  store,
  identify,
  groupsFor,
  allowedOrigins = [],
  serverInfo,
  assetsDir,
  now = () => new Date(),
  exporter = null,
}) {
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

  /**
   * The toolbar's routes change the deck a person is looking at, so they take only a request the
   * app's own page made: a browser's Origin names this app, and Sec-Fetch-Site, when sent, says
   * same-origin. Unlike the general guard, a request that names no origin at all is refused too;
   * agents change a deck through MCP, which asks for no page.
   */
  function isOwnPage(headers) {
    if (!headers.origin || !isAllowedOrigin(headers.origin)) return false;
    return !headers["sec-fetch-site"] || headers["sec-fetch-site"] === "same-origin";
  }

  const assets = createAssets({ assetsDir });

  /** Whether the Edit page shows this person the slide toolbar: they can edit a deck the app holds. */
  const canEditToolbar = (caller, meta) => meta.source === "hosted" && can(caller, meta, "publish");

  /** The deck as the Edit page needs it: the store's readable view, the threads and the page's state. */
  function reviewState(caller, id) {
    const view = store.readable(caller, id);
    const version = view.meta.versions.at(-1).version;
    const listed = store.listComments(caller, {
      deck: id,
      status: "all",
      all: true,
      limit: COMMENT_LIMITS.listMax,
      newest: true,
    });
    const canResolve = can(caller, view.meta, "resolve");
    const canManage = can(caller, view.meta, "manage");
    return {
      view,
      version,
      access: levelFor(caller, view.meta),
      canResolve,
      state: chatState({
        threads: listed.comments,
        version,
        records: store.commentRevision(caller, id),
        you: caller.principal,
        canResolve,
        canManage,
      }),
    };
  }

  function jsonBody(body) {
    if (body.length > MAX_NOTE_BODY_BYTES) throw new AxiError("That request is too large", "TOO_LARGE");
    return body.length ? parseJson(body) : {};
  }

  /**
   * The routes the Edit page calls, under /api/<deck id>/. Each starts at the store's readable
   * check (or a comment call that makes it), so a deck the caller cannot see answers the same
   * "No such deck" as one that does not exist.
   */
  async function handleDeckApi({ method, id, route, body, caller }) {
    if (method === "GET" && route === "state") {
      const { version, state } = reviewState(caller, id);
      return json(200, { version, ...state, layout_stamp: store.layoutRecords(caller, id).stamp });
    }
    const comment = /^comments\/([^/]+)\/(replies|resolve|reopen|assign|give-to-my-agent)$/.exec(route);
    if (method === "POST" && comment) {
      const request = jsonBody(body);
      const commentId = safeDecode(comment[1]);
      if (comment[2] === "replies") await store.reply({ caller, deck: id, comment_id: commentId, text: request.text });
      else if (comment[2] === "resolve") {
        await store.resolveComment({ caller, deck: id, comment_id: commentId, note: request.note });
      } else if (comment[2] === "assign") {
        await store.assignComment({ caller, deck: id, comment_id: commentId, to: request.to, forWhom: request.for });
      } else if (comment[2] === "give-to-my-agent") {
        await store.giveToMyAgent({ caller, deck: id, comment_id: commentId });
      } else await store.reopenComment({ caller, deck: id, comment_id: commentId, note: request.note });
      const { version, state } = reviewState(caller, id);
      return json(200, { version, ...state });
    }
    if (method === "POST" && route === "prompts") {
      const request = jsonBody(body);
      if (!Array.isArray(request.prompts) || request.prompts.length === 0) {
        throw new AxiError("Send at least one note", "VALIDATION_ERROR");
      }
      if (request.prompts.length > MAX_NOTES_PER_SEND) {
        throw new AxiError(`Send at most ${MAX_NOTES_PER_SEND} notes at a time`, "VALIDATION_ERROR");
      }
      // The store checks every note (text, version, slide) before it writes the first, so a
      // refused batch leaves nothing half sent. A note carries the version it was made on; one
      // queued before that was recorded takes the version the page showed when it was sent.
      const notes = request.prompts
        .map(commentFromPrompt)
        .map((note) => ({ ...note, version: note.version ?? request.version }));
      await store.addComments({ caller, deck: id, notes });
      const acknowledged = notes.flatMap((note) => (note.client_id ? [note.client_id] : []));
      const { version, state } = reviewState(caller, id);
      return json(200, { version, ...state, ack_ids: acknowledged });
    }
    // The layout inbox. Every route starts at the store's own check: reading needs the deck to be
    // visible, and reporting, dismissing and queueing need CAN_EDIT. A report names the version the
    // page measured, so a pass that arrives after a new version is answered `stale`.
    if (method === "GET" && route === "layout-warnings") {
      return json(200, store.layoutWarnings(caller, id));
    }
    if (method === "POST" && route === "layout-diagnostics") {
      if (body.length > LAYOUT_REPORT_MAX_BYTES) throw new AxiError("That request is too large", "TOO_LARGE");
      const result = await store.recordLayout({ caller, id, report: body.length ? parseJson(body) : {} });
      return json(200, {
        status: result.status,
        active_count: result.warnings.filter((warning) => warning.active).length,
        warnings: result.warnings,
      });
    }
    if (method === "POST" && route === "layout-warnings/dismiss") {
      const request = jsonBody(body);
      return json(200, await store.dismissLayoutWarning({ caller, id, warning: request.id }));
    }
    if (method === "POST" && route === "layout-warnings/queue") {
      const request = jsonBody(body);
      return json(200, await store.queueLayoutWarnings({ caller, id, warnings: request.ids }));
    }
    // The page's load handshake: the app keeps no per-tab state, so every answer names the
    // newest version and a token that tells one load of it from the next.
    if (method === "POST" && (route === "chrome-loads/begin" || route === "artifact-loads/begin")) {
      const request = jsonBody(body);
      const { version } = reviewState(caller, id);
      const sequence =
        Number.isSafeInteger(request.request_sequence) && request.request_sequence >= 0 ? request.request_sequence : 0;
      return json(200, {
        chrome_load_token: "hosted",
        artifact_revision: version,
        artifact_load_token: artifactTokenFor(version, sequence),
        artifact_load_sequence: sequence,
      });
    }
    store.readable(caller, id);
    throw new AxiError("Not found", "NOT_FOUND");
  }

  /** Every page, frame and asset: each starts at the deck store's readable check. */
  async function handlePage({ method, pathname, search, headers, caller, body }) {
    if (method === "GET" && pathname === "/") {
      const decks = store.visibleDecks(caller).map((meta) => ({
        id: meta.id,
        title: meta.title,
        owner: meta.owner,
        access: levelFor(caller, meta),
        slides: meta.versions.at(-1).slides.length,
        version: meta.versions.at(-1).version,
        published_at: meta.versions.at(-1).published_at,
        open_comments: store.commentCounts(caller, meta.id).open,
      }));
      return page(200, libraryPage({ you: caller.principal, decks }), LIBRARY_CONTENT_SECURITY_POLICY);
    }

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
    const base = deckUrl(id);

    // The deck's own address is its Edit page.
    if (method === "GET" && rest === "") {
      store.readable(caller, id);
      return redirect(`${base}/edit`);
    }

    if (method === "GET" && (rest === "edit" || rest === "edit/")) {
      const { view, version, access, canResolve, state } = reviewState(caller, id);
      return page(
        200,
        editPage({
          deck: { id: view.meta.id, title: view.meta.title },
          html: view.html,
          version,
          you: caller.principal,
          access,
          canResolve,
          history: can(caller, view.meta, "publish") && view.meta.source === "hosted",
          canEdit: canEditToolbar(caller, view.meta),
          // A fix request is read only by check_deck, which works on decks the app holds the source of.
          canQueueFixes: canResolve && view.meta.source === "hosted",
          chat: state,
          people: store.people(caller, id),
          exports: Boolean(exporter),
          layout: store.layoutRecords(caller, id).records,
        }),
        EDIT_PAGE_POLICY,
        { "x-frame-options": "DENY" },
      );
    }

    if (method === "GET" && rest === "artifact/index.html") {
      const view = store.readable(caller, id);
      const version = view.meta.versions.at(-1).version;
      // The page names the load it is making; the SDK repeats that name so the page can tell
      // this load's messages from an earlier one's.
      const token = TOKEN_PATTERN.test(search.get("artifact_load_token") ?? "")
        ? /** @type {string} */ (search.get("artifact_load_token"))
        : artifactTokenFor(version);
      const asked = search.has("artifact_revision") ? Number(search.get("artifact_revision")) : Number.NaN;
      const revision = Number.isSafeInteger(asked) && asked >= 0 ? asked : version;
      const editable = canEditToolbar(caller, view.meta);
      const deckConfig = editable ? await store.readFile(caller, id, "deck.json").catch(() => null) : null;
      return page(
        200,
        reviewDocument(view.html, id, revision, token, { editable, deckConfig, slides: view.slides }),
        REVIEW_FRAME_POLICY,
      );
    }

    const slide = /^slides\/(\d{1,5})$/.exec(rest);
    if (method === "GET" && slide) {
      const view = store.readable(caller, id);
      const html = slideDocument(view.html, Number(slide[1]), id);
      if (html === null) throw new AxiError("No such slide", "NOT_FOUND");
      return page(200, html, SLIDE_FRAME_POLICY);
    }

    if (method === "GET" && (rest === "present" || rest === "present/")) {
      const html = presentDocument(store.readable(caller, id).html, id);
      if (html === null) throw new AxiError("This deck has no slides to present", "NOT_FOUND");
      return page(200, html, PRESENT_CONTENT_SECURITY_POLICY);
    }

    if (rest === "history" || rest === "history/" || rest.startsWith("history/")) {
      const inner = rest.slice("history".length).replace(/^\//, "");
      return handleHistory({ method, id, rest: inner, search, headers, caller, body });
    }

    // A deck's files are served under the review's and the frame's base address and beside the presentation.
    const file = /^(?:files|present|artifact)\/(.+)$/.exec(rest);
    if (method === "GET" && file) {
      let path;
      try {
        path = decodeURIComponent(file[1]);
      } catch {
        throw new AxiError("No such file", "NOT_FOUND");
      }
      return fileAnswer(await store.readFile(caller, id, path), path, headers);
    }

    // Reading the deck first keeps a stranger's answer the same for every unknown address.
    store.readable(caller, id);
    throw new AxiError("Not found", "NOT_FOUND");
  }

  /** A deck file as a response: sandboxed like a slide, with CORS only for the slide's own font loads. */
  function fileAnswer(bytes, path, headers) {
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

  /**
   * The History page and what it needs, all under `/deck/<id>/history`. Every route needs the
   * level that lists the deck's versions (CAN_EDIT on a hosted deck), and goes through the same
   * store methods as the `list_versions` and `restore_version` tools.
   */
  async function handleHistory({ method, id, rest, search, headers, caller, body }) {
    if (method === "GET" && rest === "") {
      const requested = search.get("version");
      const listed = store.listVersions(caller, id, { all: true });
      const base = { id, title: store.readable(caller, id).meta.title, current: listed.version };
      if (requested !== null) {
        const number = Number(requested);
        const version = listed.versions.find((entry) => entry.version === number);
        if (!Number.isInteger(number) || !version) throw new AxiError("No such version", "NOT_FOUND");
        const records = store.versionSlideRecords(caller, id, [number - 1, number]);
        return page(
          200,
          historyVersionPage({
            ...base,
            version,
            before: records.get(number - 1) ?? null,
            after: records.get(number) ?? [],
          }),
          HISTORY_CONTENT_SECURITY_POLICY,
        );
      }
      const numbers = listed.versions.flatMap((entry) => [entry.version, entry.version - 1]);
      const restored = search.get("restored");
      const notice =
        restored === "unchanged"
          ? "That is already the current version, so nothing changed."
          : /^\d{1,9}$/.test(restored ?? "")
            ? `Restored as version ${restored}.`
            : undefined;
      return page(
        200,
        historyListPage({
          ...base,
          now: now(),
          versions: listed.versions,
          slideRecords: store.versionSlideRecords(caller, id, numbers),
          notice,
        }),
        HISTORY_CONTENT_SECURITY_POLICY,
      );
    }

    const frame = /^v\/(\d{1,9})\/slides\/(\d{1,5})$/.exec(rest);
    if (method === "GET" && frame) {
      const view = await store.readVersion(caller, id, Number(frame[1]));
      const html = slideDocument(view.html, Number(frame[2]), id, `${deckUrl(id)}/history/v/${view.version}/files/`);
      if (html === null) throw new AxiError("No such slide", "NOT_FOUND");
      return page(200, html, SLIDE_FRAME_POLICY);
    }

    const versionFile = /^v\/(\d{1,9})\/files\/(.+)$/.exec(rest);
    if (method === "GET" && versionFile) {
      let path;
      try {
        path = decodeURIComponent(versionFile[2]);
      } catch {
        throw new AxiError("No such file", "NOT_FOUND");
      }
      return fileAnswer(await store.readVersionFile(caller, id, Number(versionFile[1]), path), path, headers);
    }

    if (method === "POST" && rest === "restore") {
      // A form post: the same-origin check in `handle` has already refused another site's page.
      const form = new URLSearchParams(body.toString("utf8"));
      const result = await store.restoreVersion({
        caller,
        deck: id,
        version: form.get("version") ?? undefined,
        baseVersion: form.get("base") ?? undefined,
      });
      const where = result.unchanged ? "unchanged" : String(result.version);
      return redirect(`${deckUrl(id)}/history?restored=${where}`);
    }

    // Reading the versions first keeps a stranger's answer the same for every unknown address.
    store.listVersions(caller, id, { limit: 1 });
    throw new AxiError("Not found", "NOT_FOUND");
  }

  /** The page files the Edit page and the library load: the local app's own, and the library's script. */
  async function handleStatic(pathname, search, caller) {
    if (pathname === "/hosted-library.js") {
      return {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: Buffer.from(LIBRARY_SCRIPT),
      };
    }
    if (pathname === "/sdk.js") {
      // The annotation script for one review load; it names the deck it comments on.
      const id = search.get("key") ?? "";
      const { meta } = store.readable(caller, id);
      const token = search.get("artifact_load_token") ?? "";
      const asked = Number(search.get("artifact_revision"));
      if (!TOKEN_PATTERN.test(token) || !Number.isSafeInteger(asked) || asked < 0) {
        throw new AxiError("Bad script request", "VALIDATION_ERROR");
      }
      return {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: Buffer.from(
          createSdkJs(id, asked, token, {
            noAttachments: true,
            saveOnPress: true,
            people: store.people(caller, id),
            // Says who a blank To field goes to: the writer's own agent, or the owner's for a viewer.
            canEdit: can(caller, meta, "resolve"),
          }),
        ),
      };
    }
    const asset = await assets.read(pathname.slice(1));
    if (!asset) return null;
    return {
      status: 200,
      headers: { "content-type": asset.type, "cache-control": "no-store", "x-content-type-options": "nosniff" },
      body: asset.bytes,
    };
  }

  // The export panel is the local one, told it is in the app: no Google Slides, jobs it asks for
  // until they finish, and files that are kept for a few minutes.
  const exportScript = exporter
    ? `(${deckExportClient.toString()})(${JSON.stringify({ derivedCopy: DERIVED_COPY_NOTE, hosted: { keepMinutes: exporter.keepMinutes } }).replaceAll("<", "\\u003c")});\n`
    : "";

  /** The export routes: the panel's script, a deck's export state, starting a job, asking for it, and its file. */
  async function handleExport({ method, pathname, search, headers, body, caller }) {
    if (!exporter) throw new AxiError("Export is not available in this app", "NOT_FOUND");
    if (pathname === "/deck-export.js" && method === "GET") {
      return {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
        },
        body: Buffer.from(exportScript),
      };
    }
    const route = /^\/api\/deck-export\/([^/]+)(?:\/(jobs|download)\/([^/]+))?$/.exec(pathname);
    if (!route) throw new AxiError("Not found", "NOT_FOUND");
    const id = decodeURIComponent(route[1]);
    if (!route[2] && method === "GET") return json(200, await exporter.state(caller, id));
    if (!route[2] && method === "POST") return json(202, await exporter.start(caller, id, parseJson(body)));
    if (route[2] === "jobs" && method === "GET")
      return json(200, exporter.job(caller, id, decodeURIComponent(route[3])));
    if (route[2] === "download" && method === "GET") {
      // Another site may not start a download of the caller's file, as for the local app.
      const site = headers["sec-fetch-site"];
      if (site === "cross-site" || site === "same-site") throw new AxiError("Cross-site request refused", "FORBIDDEN");
      const format = decodeURIComponent(route[3]);
      const slide = Number(search.get("slide"));
      if (!HOSTED_EXPORT_FORMATS.includes(format) || (format === "gif" && !Number.isInteger(slide))) {
        throw new AxiError("No such export", "NOT_FOUND");
      }
      const file = exporter.download(caller, id, format, slide);
      return {
        status: 200,
        headers: {
          "content-type": file.mime,
          "content-disposition": `attachment; filename="${file.name.replace(/[^\w .-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "content-security-policy": SLIDE_CONTENT_SECURITY_POLICY,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: file.bytes,
      };
    }
    throw new AxiError("Not found", "NOT_FOUND");
  }

  /**
   * Answer one request. Pure apart from the store, so tests call it without opening a port.
   * @param {{ method: string, url: string, headers: Record<string, any>, body?: Buffer }} request
   */
  async function handle({ method, url, headers, body = Buffer.alloc(0) }) {
    const { pathname, searchParams: search } = new URL(url, "http://hosted.invalid");
    // A browser gets a page for every answer on the page routes, errors included.
    const pageRequest =
      pathname.startsWith("/deck/") ||
      (pathname === "/" && method === "GET" && String(headers.accept ?? "").includes("text/html"));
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

      if (pathname === "/deck-export.js" || pathname.startsWith("/api/deck-export/")) {
        return await handleExport({ method, pathname, search, headers, body, caller });
      }

      if (pageRequest) {
        return await handlePage({ method, pathname, search, headers, caller, body });
      }

      if (method === "GET") {
        const served = await handleStatic(pathname, search, caller);
        if (served) return served;
      }

      const deckApi =
        /^\/api\/([^/]+)\/(state|prompts|layout-warnings(?:\/dismiss|\/queue)?|layout-diagnostics|chrome-loads\/begin|artifact-loads\/begin|comments\/[^/]+\/(?:replies|resolve|reopen|assign|give-to-my-agent))$/.exec(
          pathname,
        );
      if (deckApi) {
        return await handleDeckApi({
          method,
          id: safeDecode(deckApi[1]),
          route: deckApi[2],
          body,
          caller,
        });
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
            owner: meta.owner,
            access: levelFor(caller, meta),
            ...heldFields(meta),
            slides: meta.versions.at(-1).slides.length,
            version: meta.versions.at(-1).version,
            published_at: meta.versions.at(-1).published_at,
          })),
        });
      }

      const publish = /^\/api\/decks\/([^/]+)\/versions$/.exec(pathname);
      if (publish && method === "POST") {
        const request = parseJson(body);
        // Every publish puts the deck in the app, and only a client that writes deck.json's `hosted` pointer
        // sends `adopt: true`. An older client would leave a folder that looks local while the app holds the deck.
        if (request.adopt !== true) {
          throw new AxiError(
            "This slidewright is too old to publish into the app: update slidewright, then run `deck hosted publish` again",
            "VALIDATION_ERROR",
          );
        }
        const { grants, revoke } = parseAccessChange({ grants: request.grants });
        if (revoke.length)
          throw new AxiError("A publish only adds grants; use the access route to remove one", "VALIDATION_ERROR");
        const result = await store.publish({
          caller,
          id: decodeURIComponent(publish[1]),
          files: decodeFiles(request.files),
          grants,
          title: typeof request.title === "string" ? request.title : undefined,
          note: typeof request.note === "string" ? request.note : undefined,
        });
        return json(result.created ? 201 : 200, {
          deck: result.meta.id,
          title: result.meta.title,
          source: "hosted",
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
        const wait = Math.min(Math.max(Number(search.get("wait") ?? 0) || 0, 0), MAX_WAIT_SECONDS);
        const status = search.get("status") ?? "open";
        const all = search.get("all") === "1";
        if (status === "open" && wait > 0) {
          return json(200, await store.waitForOpenComments(caller, { deck: deckId, timeoutMs: wait * 1000, all }));
        }
        return json(200, store.listComments(caller, { deck: deckId, status, all }));
      }

      const toolbar = /^\/api\/decks\/([^/]+)\/toolbar(?:\/(edits|undo))?$/.exec(pathname);
      if (toolbar) {
        const deckId = decodeURIComponent(toolbar[1]);
        if (!toolbar[2] && method === "GET") return json(200, toolbarState(store, caller, deckId));
        if (toolbar[2] && method === "POST") {
          if (!isOwnPage(headers)) throw new AxiError("The toolbar answers only the app's own page", "FORBIDDEN");
          const request = parseJson(body);
          return json(
            200,
            toolbar[2] === "edits"
              ? await applyToolbarEdits(store, caller, deckId, request)
              : await undoToolbarEdit(store, caller, deckId, request),
          );
        }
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
