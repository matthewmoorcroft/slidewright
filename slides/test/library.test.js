// The deck library: the registry in the state folder, root scanning, card summaries, the home
// page routes, and the library page's live socket keeping the server up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { decode } from "@toon-format/toon";
import { WebSocket } from "ws";

import { shouldOpenLibraryAsHome, VERSION } from "../../src/cli.js";
import { createChromeHtml, serve } from "../../src/server.js";
import { appBarStartHtml, DECK_PAGES } from "../src/app-nav.js";
import { defaultPackName } from "../src/design-packs.js";
import { createDeckStore, memoryFiles } from "../src/hosted/deck-store.js";
import { createHostedServer } from "../src/hosted/server.js";
import {
  addDeck,
  addRoot,
  deckFolderName,
  deckId,
  discoverDecks,
  listLibrary,
  readLibrary,
  registerDeckForFile,
  removeDeck,
  summarizeDeck,
  thumbnailHtml,
} from "../src/library.js";
import { runNew } from "../src/scaffold.js";

const CLI = fileURLToPath(new URL("../../bin/slidewright.js", import.meta.url));

async function scratch(t) {
  // Canonical, because the library records real paths (macOS tmp is a /private symlink).
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-library-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const root = path.join(dir, "decks");
  return { dir, stateDir, root, env: { SLIDEWRIGHT_DECKS_DIR: root } };
}

function stampEdited(deckDir, iso) {
  const at = new Date(iso);
  utimesSync(path.join(deckDir, "deck.html"), at, at);
  if (existsSync(path.join(deckDir, "deck.json"))) utimesSync(path.join(deckDir, "deck.json"), at, at);
}

test("the default root is created, scanned two levels deep, and removed decks under it stay hidden", async (t) => {
  const { dir, stateDir, root, env } = await scratch(t);
  assert.deepEqual(discoverDecks(stateDir, env), []);
  assert.ok(existsSync(root), "listing creates the default root");

  runNew([path.join(root, "alpha"), "--title", "Alpha"]);
  runNew([path.join(root, "customers", "beta"), "--title", "Beta"]);
  runNew([path.join(root, "a", "b", "too-deep"), "--title", "Too deep"]);
  mkdirSync(path.join(root, ".hidden-deck"), { recursive: true });
  writeFileSync(path.join(root, ".hidden-deck", "deck.html"), "<div class=slide></div>");
  const elsewhere = path.join(dir, "elsewhere");
  runNew([elsewhere, "--title", "Elsewhere"]);

  const titles = () =>
    listLibrary(stateDir, env)
      .map((deck) => deck.title)
      .sort();
  assert.deepEqual(titles(), ["Alpha", "Beta"]);

  addDeck(elsewhere, stateDir);
  assert.deepEqual(titles(), ["Alpha", "Beta", "Elsewhere"]);

  const removed = removeDeck(path.join(root, "alpha"), stateDir, env);
  assert.equal(removed.hidden, true, "a deck under a root is hidden, since the scan would find it again");
  removeDeck(elsewhere, stateDir, env);
  assert.deepEqual(titles(), ["Beta"]);
  assert.ok(existsSync(path.join(root, "alpha", "deck.html")), "remove never touches the folder");

  addDeck(path.join(root, "alpha", "deck.html"), stateDir);
  assert.deepEqual(titles(), ["Alpha", "Beta"], "add brings a hidden deck back");
  assert.throws(() => removeDeck(path.join(dir, "never-added"), stateDir, env), /not in the library/);
  assert.throws(() => addDeck(path.join(dir, "no-deck"), stateDir), /No deck at/);
});

test("configured roots replace the default root", async (t) => {
  const { dir, stateDir, env } = await scratch(t);
  const other = path.join(dir, "other");
  runNew([path.join(other, "gamma"), "--title", "Gamma"]);
  addRoot(other, stateDir, env);
  assert.deepEqual(readLibrary(stateDir).roots, [path.resolve(env.SLIDEWRIGHT_DECKS_DIR), other]);
  assert.deepEqual(
    listLibrary(stateDir, env).map((deck) => deck.title),
    ["Gamma"],
  );
});

test("a card summary reads the title, slide count, pack, theme and last edit; newest first", async (t) => {
  const { dir, stateDir, root, env } = await scratch(t);
  runNew([path.join(root, "old"), "--title", "Old deck", "--design", "neutral", "--theme", "dark"]);
  runNew([path.join(root, "new"), "--title", "New deck"]);
  const bare = path.join(dir, "bare");
  mkdirSync(bare);
  writeFileSync(
    path.join(bare, "deck.html"),
    '<html><head><title>Bare deck</title></head><body><div class="slide"></div><div class="slide"></div></body></html>',
  );
  addDeck(bare, stateDir);
  stampEdited(path.join(root, "old"), "2026-01-01T00:00:00Z");
  stampEdited(bare, "2026-02-01T00:00:00Z");
  stampEdited(path.join(root, "new"), "2026-03-01T00:00:00Z");

  const decks = listLibrary(stateDir, env);
  assert.deepEqual(
    decks.map((deck) => deck.title),
    ["New deck", "Bare deck", "Old deck"],
  );
  const old = decks[2];
  assert.equal(old.pack, "neutral");
  assert.equal(old.theme, "dark", "deck.json records the style's own name, not the earlier one typed");
  assert.ok(old.slides > 0);
  assert.equal(old.edited, "2026-01-01T00:00:00.000Z");
  assert.equal(old.id, deckId(path.join(root, "old")));
  const bareCard = decks[1];
  assert.equal(bareCard.slides, 2);
  assert.equal(bareCard.pack, defaultPackName(), "no deck.json means the default pack");

  writeFileSync(path.join(bare, "deck.json"), "{ not json");
  const broken = summarizeDeck(bare);
  assert.equal(broken.title, "Bare deck");
  assert.match(broken.error, /not valid JSON/);
});

test("opening a file registers its deck only when the file sits in a deck folder", async (t) => {
  const { dir, stateDir } = await scratch(t);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Deck"]);
  const loose = path.join(dir, "loose.html");
  writeFileSync(loose, "<p>hi</p>");
  assert.equal(registerDeckForFile(loose, stateDir), null);
  assert.equal(readLibrary(stateDir).decks.length, 0);
  assert.ok(registerDeckForFile(path.join(deckDir, "deck.review.html"), stateDir));
  assert.equal(readLibrary(stateDir).decks.length, 1);
});

test("deck names become folder names and unsafe names are refused", () => {
  assert.equal(deckFolderName("Acme QBR"), "acme-qbr");
  assert.equal(deckFolderName("  Q3  review_v2 "), "q3-review_v2");
  for (const bad of ["", "../escape", "a/b", ".hidden", "x".repeat(81)]) {
    assert.throws(() => deckFolderName(bad), /A deck name/, bad);
  }
});

test("the thumbnail is slide 1 alone, script-free, with URLs resolving under the deck's file route", async (t) => {
  const { dir } = await scratch(t);
  const deckDir = path.join(dir, "deck");
  mkdirSync(deckDir);
  writeFileSync(
    path.join(deckDir, "deck.html"),
    '<html><head><link rel="stylesheet" href="theme/theme.css"><script>alert(1)</script></head><body class="deck"><div class="slide" id="slide-1">First</div><div class="slide" id="slide-2">Second</div></body></html>',
  );
  const html = thumbnailHtml(deckDir, "/library/files/abc/");
  assert.match(html, /<base href="\/library\/files\/abc\/">/);
  assert.match(html, /First/);
  assert.doesNotMatch(html, /Second/);
  assert.doesNotMatch(html, /<script/);
});

async function startServer(t, extra = {}) {
  const ctx = await scratch(t);
  const opened = [];
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(ctx.stateDir, "state.json"),
    version: VERSION,
    detectTailscale: null,
    openPath: async (target) => void opened.push(target),
    ...extra,
    env: { ...process.env, ...ctx.env, ...extra.env },
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  return { ...ctx, server, base, opened };
}

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("the home page lists decks, creates one, builds review and present, and confines deck files", async (t) => {
  const { base, root, stateDir, opened } = await startServer(t);
  const home = await fetch(`${base}/`).then((response) => response.text());
  assert.match(home, /<title>Library · slidewright<\/title>/);
  assert.match(home, /src="\/library\.js"/);
  assert.doesNotMatch(home, /Lavish/);
  assert.equal((await fetch(`${base}/library.js`)).status, 200);
  assert.equal((await fetch(`${base}/library.css`)).status, 200);

  const empty = await fetch(`${base}/api/library`).then((response) => response.json());
  assert.deepEqual(empty.decks, []);
  assert.deepEqual(empty.pages, { ...DECK_PAGES }, "cards link only to deck pages that exist");
  assert.equal(empty.new_deck_root, root);
  assert.ok(empty.packs.some((pack) => pack.name === "neutral" && pack.themes.length > 0));

  const body = { name: "Acme QBR", title: "Acme quarterly review", pack: "neutral", theme: "dark" };
  assert.equal((await post(`${base}/api/library/new`, body)).status, 403, "a header-less request cannot create");
  assert.equal((await post(`${base}/api/library/new`, body, { origin: "http://evil.test" })).status, 403);
  const created = await post(`${base}/api/library/new`, body, { origin: base }).then((response) => response.json());
  assert.equal(created.dir, path.join(root, "acme-qbr"));
  assert.equal(created.design.theme, "dark");
  const again = await post(`${base}/api/library/new`, body, { origin: base });
  assert.equal(again.status, 400);
  assert.match((await again.json()).error, /already exists/);
  assert.equal((await post(`${base}/api/library/new`, { name: "../x" }, { origin: base })).status, 400);

  const listed = await fetch(`${base}/api/library`).then((response) => response.json());
  assert.equal(listed.decks.length, 1);
  const [deck] = listed.decks;
  assert.equal(deck.title, "Acme quarterly review");
  assert.equal(deck.id, created.id);
  assert.ok(readLibrary(stateDir).decks.includes(created.dir), "New deck registers the deck");

  const thumb = await fetch(`${base}/library/thumb/${deck.id}`);
  assert.equal(thumb.status, 200);
  assert.match(thumb.headers.get("content-security-policy"), /sandbox allow-same-origin; script-src 'none'/);
  assert.match(await thumb.text(), new RegExp(`<base href="/library/files/${deck.id}/">`));
  const css = await fetch(`${base}/library/files/${deck.id}/theme/theme.css`);
  assert.equal(css.status, 200);
  assert.equal((await fetch(`${base}/library/files/${deck.id}/..%2F..%2Fstate%2Flibrary.json`)).status, 403);
  assert.equal((await fetch(`${base}/library/files/0000000000000000/deck.html`)).status, 404);
  assert.equal((await fetch(`${base}/library/thumb/nope`)).status, 404);

  const cross = await fetch(`${base}/deck/${deck.id}/edit`, {
    redirect: "manual",
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(cross.status, 403, "another site cannot open (or reopen) a review session");
  assert.equal(existsSync(path.join(created.dir, "deck.review.html")), false);
  const unknown = await fetch(`${base}/deck/0000000000000000/edit`, { redirect: "manual" });
  assert.equal(unknown.status, 303);
  assert.equal(unknown.headers.get("location"), "/");
  const edit = await fetch(`${base}/deck/${deck.id}/edit`, {
    redirect: "manual",
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(edit.status, 303);
  const sessionPath = edit.headers.get("location");
  assert.match(sessionPath, /^\/session\/[0-9a-f]{16}$/, "a relative redirect keeps the browser's own host");
  assert.match(readFileSync(path.join(created.dir, "deck.review.html"), "utf8"), /\+ Add a slide here/);
  const chrome = await fetch(`${base}${sessionPath}`).then((response) => response.text());
  assert.match(chrome, /<nav class="app-nav"/);
  assert.match(chrome, /data-app-nav="library" href="\/"/);
  assert.match(chrome, new RegExp(`data-app-nav="edit" href="/deck/${deck.id}/edit" aria-current="page"`));
  assert.match(chrome, /class="app-deck-title" title="Acme quarterly review"/);

  const presented = await post(`${base}/api/library/${deck.id}/present`, {}, { origin: base }).then((r) => r.json());
  assert.equal(presented.present, path.join(created.dir, "deck.present.html"));
  assert.ok(existsSync(presented.present));
  await post(`${base}/api/library/${deck.id}/reveal`, {}, { origin: base });
  assert.deepEqual(opened, [presented.present, created.dir]);
  assert.equal((await post(`${base}/api/library/0000000000000000/reveal`, {}, { origin: base })).status, 404);
});

test("the library page's socket holds the server up past the idle timeout; closing it lets it stop", async (t) => {
  const { base, server } = await startServer(t, { idleTimeoutMs: 300 });
  const socket = new WebSocket(`${base.replace("http", "ws")}/events/library`, { origin: base });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal((await fetch(`${base}/health`)).status, 200, "still up while the library is open");
  socket.close();
  const stopped = await Promise.race([
    server.done.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  assert.equal(stopped, true, "idles out once no browser is connected");
});

test("the shared bar: Library always links home, deck pages need a deck, unbuilt pages are disabled", () => {
  const home = appBarStartHtml({ active: "library" });
  assert.match(home, /data-app-nav="library" href="\/" aria-current="page"/);
  for (const page of ["edit", "present", "history"]) {
    assert.match(home, new RegExp(`<span class="app-nav-item" data-app-nav="${page}" aria-disabled="true"`));
  }
  assert.doesNotMatch(home, /app-deck-title/);

  const deck = { id: "0123456789abcdef", title: "Q4 <review>" };
  const edit = appBarStartHtml({ active: "edit", deck });
  assert.match(edit, /data-app-nav="library" href="\/"/);
  assert.match(edit, /data-app-nav="edit" href="\/deck\/0123456789abcdef\/edit" aria-current="page"/);
  for (const [page, built] of Object.entries(DECK_PAGES)) {
    if (page === "edit") continue;
    assert.match(
      edit,
      built
        ? new RegExp(`data-app-nav="${page}" href="/deck/0123456789abcdef/${page}"`)
        : new RegExp(`data-app-nav="${page}" aria-disabled="true"`),
    );
  }
  assert.match(edit, /class="app-deck-title" title="Q4 &lt;review&gt;">Q4 &lt;review&gt;</);
});

test("the review chrome uses the shared bar, with the deck title when the file is in a deck", async (t) => {
  const { dir } = await scratch(t);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Chrome deck"]);
  const inDeck = createChromeHtml({ key: "0123456789abcdef", file: path.join(deckDir, "deck.review.html"), chat: [] });
  assert.match(inDeck, new RegExp(`data-app-nav="edit" href="/deck/${deckId(deckDir)}/edit" aria-current="page"`));
  assert.match(inDeck, /class="app-deck-title" title="Chrome deck"/);
  const loose = createChromeHtml({ key: "0123456789abcdef", file: path.join(dir, "loose.html"), chat: [] });
  assert.match(loose, /<nav class="app-nav"/);
  assert.doesNotMatch(loose, /app-deck-title/);
});

test("the bare command opens the library only for a person at a terminal", () => {
  assert.equal(shouldOpenLibraryAsHome({ isTTY: true }, {}), true);
  assert.equal(shouldOpenLibraryAsHome({ isTTY: false }, {}), false, "agents and session-start hooks");
  assert.equal(shouldOpenLibraryAsHome({ isTTY: true }, { LAVISH_AXI_NO_OPEN: "1" }), false);
});

test("deck add, list, remove and roots from the CLI", async (t) => {
  const { dir, stateDir, root } = await scratch(t);
  const env = {
    ...process.env,
    SLIDEWRIGHT_STATE_DIR: stateDir,
    SLIDEWRIGHT_DECKS_DIR: root,
    LAVISH_AXI_TELEMETRY: "0",
  };
  const run = (...args) => spawnSync(process.execPath, [CLI, "deck", ...args], { env, encoding: "utf8" });
  const deckDir = path.join(dir, "mine");
  const made = run("new", deckDir, "--title", "Mine");
  assert.equal(made.status, 0, made.stderr);
  assert.ok(readLibrary(stateDir).decks.includes(deckDir), "deck new registers the deck");

  const listed = run("list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Mine/);
  assert.deepEqual(/** @type {any} */ (decode(listed.stdout)).roots, [root]);

  const removed = run("remove", deckDir);
  assert.equal(removed.status, 0, removed.stderr);
  assert.doesNotMatch(run("list").stdout, /Mine/);
  assert.equal(run("add", deckDir).status, 0);
  assert.match(run("list").stdout, /Mine/);

  const other = path.join(dir, "other-root");
  mkdirSync(other);
  const rooted = run("roots", "add", other);
  assert.equal(rooted.status, 0, rooted.stderr);
  assert.match(run("roots").stdout, /other-root/);
  assert.notEqual(run("roots", "sideways", other).status, 0);
});

test("install-cli writes a PATH shim for this checkout and never replaces a foreign slidewright", async (t) => {
  const { installShim, SHIM_MARKER } = await import("../../scripts/install-cli.js");
  const { dir } = await scratch(t);
  const binDir = path.join(dir, "bin");
  const entry = path.join(dir, "cli.mjs");
  writeFileSync(entry, "");
  const installed = installShim({ binDir, entry });
  const shim = readFileSync(installed.installed, "utf8");
  assert.match(shim, /^#!\/bin\/sh\n/);
  assert.ok(shim.includes(SHIM_MARKER));
  assert.ok(shim.includes(`'${entry}' "$@"`));
  installShim({ binDir, entry }); // re-running replaces its own shim
  assert.deepEqual(installShim({ binDir, entry, uninstall: true }).removed, true);
  writeFileSync(path.join(binDir, "slidewright"), "#!/bin/sh\necho someone else\n");
  assert.throws(() => installShim({ binDir, entry }), /not written by this script/);
  assert.throws(() => installShim({ binDir, entry, uninstall: true }), /not written by this script/);
});

// The hosted decks the person can see are listed beside the decks on disk. Intent: the task's
// words ("the library lists hosted decks beside local ones"), read the way `deck hosted decks` reads them.
async function hostedApp(t, decks) {
  const store = createDeckStore(memoryFiles(), { now: () => new Date("2026-12-14T09:00:00Z") });
  const sample = readFileSync(fileURLToPath(new URL("../../examples/cleaner-air/deck.html", import.meta.url)), "utf8");
  for (const [id, title] of decks) {
    await store.publish({
      caller: { principal: "owner@example.com" },
      id,
      title,
      files: [{ path: "deck.html", bytes: Buffer.from(sample) }],
      grants: [{ principal: "me@example.com", level: "CAN_EDIT" }],
    });
  }
  const app = createHostedServer({
    store,
    // The token command prints "tok-me"; the hosting app maps that bearer to a person.
    identify: (headers) => (headers.authorization === "Bearer tok-me" ? { principal: "me@example.com" } : null),
    serverInfo: { name: "test", version: "0" },
  });
  const listener = await app.listen({ port: 0 });
  t.after(() => listener.close());
  return `http://127.0.0.1:${listener.address().port}`;
}

/** A token command that runs the same under sh and cmd. */
const printToken = (token) => `node -e "process.stdout.write('${token}')"`;

/** The library as the page reads it, once the server has an answer from the hosting app. */
async function libraryWithHosted(base) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const library = await fetch(`${base}/api/library`).then((response) => response.json());
    if (!library.hosted?.loading) return library;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the hosting app was never answered for");
}

test("the library lists hosted decks beside local ones, each opening on the hosting app", async (t) => {
  const url = await hostedApp(t, [["quarterly-12345678", "Quarterly review"]]);
  const { base, root } = await startServer(t, {
    env: {
      SLIDEWRIGHT_HOSTED_URL: url,
      SLIDEWRIGHT_HOSTED_TOKEN_COMMAND: printToken("tok-me"),
    },
  });
  runNew([path.join(root, "alpha"), "--title", "Alpha"]);
  const library = await libraryWithHosted(base);
  assert.equal(library.decks.length, 1, "the local deck is still listed");
  assert.equal(library.hosted.configured, true);
  assert.equal(library.hosted.url, url);
  assert.equal(library.hosted.error, null);
  assert.deepEqual(
    library.hosted.decks.map(({ id, title, access, owner, slides }) => ({ id, title, access, owner, slides })),
    [
      {
        id: "quarterly-12345678",
        title: "Quarterly review",
        access: "CAN_EDIT",
        owner: "owner@example.com",
        slides: 17,
      },
    ],
  );
  const page = await fetch(`${base}/`).then((response) => response.text());
  assert.match(page, /id="hostedSection"/);
});

test("a library with no hosting app set up, or one that cannot be reached, lists its local decks all the same", async (t) => {
  const none = await startServer(t);
  const unconfigured = await fetch(`${none.base}/api/library`).then((response) => response.json());
  assert.deepEqual(unconfigured.hosted, { configured: false });

  const url = await hostedApp(t, []);
  const failing = await startServer(t, {
    env: {
      SLIDEWRIGHT_HOSTED_URL: url,
      SLIDEWRIGHT_HOSTED_TOKEN_COMMAND: `node -e "process.stderr.write('super-secret');process.exit(3)"`,
    },
  });
  const refused = await libraryWithHosted(failing.base);
  assert.equal(refused.hosted.configured, true);
  assert.deepEqual(refused.hosted.decks, []);
  assert.equal(refused.hosted.error, "The hosting app could not be reached");
  assert.doesNotMatch(
    JSON.stringify(refused.hosted),
    /super-secret/,
    "a token command's output never reaches the page",
  );

  const wrong = await startServer(t, {
    env: { SLIDEWRIGHT_HOSTED_URL: url, SLIDEWRIGHT_HOSTED_TOKEN_COMMAND: printToken("tok-other") },
  });
  const unsigned = await libraryWithHosted(wrong.base);
  assert.match(unsigned.hosted.error, /answered 401/);
});

test("the local decks never wait for a slow hosting app: the first answer says the hosted decks are loading", async (t) => {
  const url = await hostedApp(t, [["quarterly-12345678", "Quarterly review"]]);
  const { base, root } = await startServer(t, {
    env: {
      SLIDEWRIGHT_HOSTED_URL: url,
      SLIDEWRIGHT_HOSTED_TOKEN_COMMAND: `node -e "setTimeout(() => process.stdout.write('tok-me'), 2000)"`,
    },
  });
  runNew([path.join(root, "alpha"), "--title", "Alpha"]);
  const started = Date.now();
  const first = await fetch(`${base}/api/library`).then((response) => response.json());
  assert.ok(Date.now() - started < 1500, "the library answered before the token command finished");
  assert.equal(first.decks.length, 1);
  assert.equal(first.hosted.loading, true);
  assert.deepEqual(first.hosted.decks, []);
  assert.equal((await libraryWithHosted(base)).hosted.decks.length, 1, "the hosted decks follow");
});
