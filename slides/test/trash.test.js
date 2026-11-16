// The deck trash: Delete moves a deck folder into <state>/trash/, Restore moves it back, Delete
// forever and the 30-day purge remove only entries slidewright made (its own metadata file).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { VERSION } from "../../src/cli.js";
import { serve } from "../../src/server.js";
import { addDeck, listLibrary, readLibrary } from "../src/library.js";
import { runNew } from "../src/scaffold.js";
import {
  deleteForever,
  listTrash,
  purgeTrash,
  restoreDeck,
  TRASH_DAYS,
  TRASH_META,
  trashDeck,
  trashDir,
} from "../src/trash.js";

const CLI = fileURLToPath(new URL("../../bin/slidewright.js", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-10-01T09:00:00Z");

async function scratch(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "deck-trash-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const root = path.join(dir, "decks");
  return { dir, stateDir, root, env: { SLIDEWRIGHT_DECKS_DIR: root } };
}

function makeDeck(dir, title) {
  runNew([dir, "--title", title]);
  writeFileSync(path.join(dir, "notes.txt"), `notes for ${title}`);
  return dir;
}

test("delete moves the deck folder into the trash with its path, title and time, and takes it off the library", async (t) => {
  const { stateDir, root, env } = await scratch(t);
  const deckDir = makeDeck(path.join(root, "alpha"), "Alpha");
  assert.deepEqual(
    listLibrary(stateDir, env).map((deck) => deck.title),
    ["Alpha"],
  );

  const trashed = trashDeck(deckDir, { stateDir, env, now: T0 });
  assert.equal(trashed.dir, deckDir);
  assert.equal(trashed.title, "Alpha");
  assert.equal(trashed.deleted_at, new Date(T0).toISOString());
  assert.equal(trashed.purge_after, new Date(T0 + TRASH_DAYS * DAY).toISOString());
  assert.equal(existsSync(deckDir), false, "the folder left its place");
  const entry = path.join(trashDir(stateDir), trashed.id);
  assert.equal(readFileSync(path.join(entry, "deck", "notes.txt"), "utf8"), "notes for Alpha");
  const meta = JSON.parse(readFileSync(path.join(entry, TRASH_META), "utf8"));
  assert.equal(meta.dir, deckDir);
  assert.equal(meta.title, "Alpha");
  assert.deepEqual(listLibrary(stateDir, env), []);

  const listed = listTrash({ stateDir, now: T0 + 2 * DAY });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, trashed.id);
  assert.equal(listed[0].days_left, TRASH_DAYS - 2);

  assert.throws(() => trashDeck(deckDir, { stateDir, env, now: T0 }), /No deck at/);
});

test("restore moves the deck back to its folder and into the library; a taken path is refused", async (t) => {
  const { dir, stateDir, root, env } = await scratch(t);
  const elsewhere = makeDeck(path.join(dir, "elsewhere"), "Elsewhere");
  addDeck(elsewhere, stateDir);
  const first = trashDeck(elsewhere, { stateDir, env, now: T0 });
  assert.equal(readLibrary(stateDir).decks.includes(elsewhere), false);

  const restored = restoreDeck(first.id, { stateDir });
  assert.equal(restored.dir, elsewhere);
  assert.equal(readFileSync(path.join(elsewhere, "notes.txt"), "utf8"), "notes for Elsewhere");
  assert.ok(readLibrary(stateDir).decks.includes(elsewhere), "restore registers the deck again");
  assert.deepEqual(listTrash({ stateDir, now: T0 }), []);

  // A deck under a library root: restoring into a path that is taken again is refused.
  const rooted = makeDeck(path.join(root, "rooted"), "Rooted");
  const second = trashDeck(rooted, { stateDir, env, now: T0 });
  makeDeck(rooted, "Squatter");
  assert.throws(() => restoreDeck(second.id, { stateDir }), /already exists/);
  assert.equal(listTrash({ stateDir, now: T0 }).length, 1, "a refused restore leaves the entry in the trash");
  await rm(rooted, { recursive: true });
  restoreDeck(second.id, { stateDir });
  assert.ok(listLibrary(stateDir, env).some((deck) => deck.title === "Rooted"));

  assert.throws(() => restoreDeck("../../etc", { stateDir }), /not in the trash/);
  assert.throws(() => restoreDeck("20261001-090000-deadbeef", { stateDir }), /not in the trash/);
});

test("delete forever removes the entry; the purge removes entries 30 days after deletion and nothing else", async (t) => {
  const { dir, stateDir, root, env } = await scratch(t);
  const old = trashDeck(makeDeck(path.join(root, "old"), "Old"), { stateDir, env, now: T0 });
  const recent = trashDeck(makeDeck(path.join(root, "recent"), "Recent"), { stateDir, env, now: T0 + 2 * DAY });
  const gone = trashDeck(makeDeck(path.join(root, "gone"), "Gone"), { stateDir, env, now: T0 });

  deleteForever(gone.id, { stateDir });
  assert.equal(existsSync(path.join(trashDir(stateDir), gone.id)), false);
  assert.throws(() => deleteForever(gone.id, { stateDir }), /not in the trash/);

  // Things in the trash folder slidewright did not make: a folder with no metadata, a foreign
  // metadata file, a stray file, and a symlink to a folder outside it.
  const trash = trashDir(stateDir);
  mkdirSync(path.join(trash, "someone-elses"), { recursive: true });
  const foreign = path.join(trash, "20200101-000000-00000000");
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, TRASH_META), JSON.stringify({ app: "other", deleted_at: "2020-01-01T00:00:00Z" }));
  writeFileSync(path.join(trash, "stray.txt"), "keep");
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, TRASH_META), JSON.stringify({ app: "slidewright", deleted_at: "2020-01-01" }));
  symlinkSync(outside, path.join(trash, "20200101-000000-11111111"));

  assert.deepEqual(purgeTrash({ stateDir, now: T0 + 29 * DAY }), [], "nothing is due at 29 days");
  assert.equal(listTrash({ stateDir, now: T0 + 29 * DAY }).length, 2);

  const purged = purgeTrash({ stateDir, now: T0 + 31 * DAY });
  assert.deepEqual(purged, [old.id], "the deck deleted 31 days ago goes; the one deleted 29 days ago stays");
  assert.deepEqual(
    listTrash({ stateDir, now: T0 + 31 * DAY }).map((entry) => entry.id),
    [recent.id],
  );
  assert.deepEqual(readdirSync(trash).sort(), [
    "20200101-000000-00000000",
    "20200101-000000-11111111",
    recent.id,
    "someone-elses",
    "stray.txt",
  ]);
  assert.ok(existsSync(path.join(outside, TRASH_META)), "a symlink is never followed");
  assert.throws(() => deleteForever("20200101-000000-00000000", { stateDir }), /not in the trash/);
});

test("on another volume the deck is copied, checked and only then removed from its old place", async (t) => {
  const { stateDir, root, env } = await scratch(t);
  const deckDir = makeDeck(path.join(root, "far"), "Far");
  mkdirSync(path.join(deckDir, "assets", "deep"), { recursive: true });
  writeFileSync(path.join(deckDir, "assets", "deep", "a.bin"), Buffer.alloc(4096, 7));
  symlinkSync("notes.txt", path.join(deckDir, "link.txt"));
  const crossDevice = () => {
    throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  };

  const trashed = trashDeck(deckDir, { stateDir, env, now: T0, rename: crossDevice });
  assert.equal(existsSync(deckDir), false);
  const moved = path.join(trashDir(stateDir), trashed.id, "deck");
  assert.equal(readFileSync(path.join(moved, "assets", "deep", "a.bin")).length, 4096);
  assert.equal(readFileSync(path.join(moved, "link.txt"), "utf8"), "notes for Far", "symlinks stay links");

  restoreDeck(trashed.id, { stateDir, rename: crossDevice });
  assert.equal(readFileSync(path.join(deckDir, "notes.txt"), "utf8"), "notes for Far");

  // A copy that does not match is undone and the deck stays where it was.
  const failing = trashDeck.bind(null, deckDir, {
    stateDir,
    env,
    now: T0,
    rename: crossDevice,
    copy: (from, to) => mkdirSync(to, { recursive: true }),
  });
  assert.throws(failing, /did not match/);
  assert.ok(existsSync(path.join(deckDir, "notes.txt")));
  assert.deepEqual(listTrash({ stateDir, now: T0 }), []);
});

test("delete refuses a library root and the folder holding the state directory", async (t) => {
  const { dir, stateDir, root, env } = await scratch(t);
  makeDeck(root, "Root deck");
  assert.throws(() => trashDeck(root, { stateDir, env, now: T0 }), /library root/);
  writeFileSync(path.join(dir, "deck.html"), '<div class="slide"></div>');
  assert.throws(() => trashDeck(dir, { stateDir, env, now: T0 }), /state folder/);
});

async function startServer(t) {
  const ctx = await scratch(t);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(ctx.stateDir, "state.json"),
    version: VERSION,
    env: { ...process.env, ...ctx.env },
    detectTailscale: null,
    openPath: async () => {},
  });
  t.after(() => server.close());
  return { ...ctx, base: `http://127.0.0.1:${server.port}` };
}

const post = (url, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });

test("the library deletes, lists, restores and forgets trashed decks, same-origin only", async (t) => {
  const { base, root, stateDir, env } = await startServer(t);
  makeDeck(path.join(root, "web"), "Web deck");
  const [deck] = (await fetch(`${base}/api/library`).then((r) => r.json())).decks;

  assert.equal((await post(`${base}/api/library/${deck.id}/delete`)).status, 403, "header-less is refused");
  assert.equal((await post(`${base}/api/library/${deck.id}/delete`, { origin: "http://evil.test" })).status, 403);
  const deleted = await post(`${base}/api/library/${deck.id}/delete`, { origin: base }).then((r) => r.json());
  assert.equal(deleted.title, "Web deck");
  const library = await fetch(`${base}/api/library`).then((r) => r.json());
  assert.deepEqual(library.decks, []);
  assert.equal(library.trash, 1);

  const page = await fetch(`${base}/trash`).then((r) => r.text());
  assert.match(page, /<title>Trash · slidewright<\/title>/);
  assert.match(page, /src="\/trash\.js"/);
  assert.doesNotMatch(page, /Lavish/);
  assert.equal((await fetch(`${base}/trash.js`)).status, 200);
  const trash = await fetch(`${base}/api/trash`).then((r) => r.json());
  assert.equal(trash.days, TRASH_DAYS);
  assert.equal(trash.entries.length, 1);
  assert.equal(trash.entries[0].days_left, TRASH_DAYS);

  const { id } = trash.entries[0];
  assert.equal((await post(`${base}/api/trash/${id}/restore`)).status, 403);
  assert.equal((await post(`${base}/api/trash/${id}/delete`)).status, 403);
  assert.equal((await post(`${base}/api/trash/nope/restore`, { origin: base })).status, 404);
  const restored = await post(`${base}/api/trash/${id}/restore`, { origin: base }).then((r) => r.json());
  assert.equal(restored.dir, path.join(root, "web"));
  assert.equal((await fetch(`${base}/api/library`).then((r) => r.json())).decks.length, 1);

  const again = trashDeck(path.join(root, "web"), { stateDir, env, now: Date.now() });
  makeDeck(path.join(root, "web"), "Squatter");
  const conflict = await post(`${base}/api/trash/${again.id}/restore`, { origin: base });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /already exists/);
  assert.equal((await post(`${base}/api/trash/${again.id}/delete`, { origin: base })).status, 200);
  assert.deepEqual((await fetch(`${base}/api/trash`).then((r) => r.json())).entries, []);

  // Listing purges what is past its 30 days.
  trashDeck(path.join(root, "web"), { stateDir, env, now: Date.now() - 31 * DAY });
  assert.equal((await fetch(`${base}/api/library`).then((r) => r.json())).trash, 0);
});

test("deck delete and deck trash from the CLI; deck remove still leaves the folder", async (t) => {
  const { dir, stateDir, root } = await scratch(t);
  const env = {
    ...process.env,
    SLIDEWRIGHT_STATE_DIR: stateDir,
    SLIDEWRIGHT_DECKS_DIR: root,
    LAVISH_AXI_TELEMETRY: "0",
  };
  const run = (...args) => spawnSync(process.execPath, [CLI, "deck", ...args], { env, encoding: "utf8" });
  const deckDir = path.join(dir, "mine");
  assert.equal(run("new", deckDir, "--title", "Mine").status, 0);

  assert.equal(run("remove", deckDir).status, 0);
  assert.ok(existsSync(deckDir), "remove leaves the folder");
  assert.equal(run("add", deckDir).status, 0);

  const deleted = run("delete", deckDir);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.match(deleted.stdout, /trash restore/);
  assert.equal(existsSync(deckDir), false);
  const listed = run("trash");
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Mine/);
  const [entry] = listTrash({ stateDir });
  assert.equal(run("trash", "restore", entry.id).status, 0);
  assert.ok(existsSync(path.join(deckDir, "deck.html")));
  assert.equal(run("delete", deckDir).status, 0);
  const [again] = listTrash({ stateDir });
  assert.equal(run("trash", "delete", again.id).status, 0);
  assert.deepEqual(listTrash({ stateDir }), []);
  assert.notEqual(run("trash", "sideways", again.id).status, 0);
  assert.match(run("--help").stdout, /delete <dir>/);
});
