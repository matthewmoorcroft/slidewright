// The Designs pages: the pack cards, a pack's detail, its confined files and template previews,
// rename and duplicate (built-ins stay read-only), export and import over HTTP, the shared bar's
// Designs item and the deck's pack beside its title.
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { VERSION } from "../../src/cli.js";
import { createChromeHtml, serve } from "../../src/server.js";
import { appBarStartHtml, deckDesignFor } from "../src/app-nav.js";
import { builtInPacksDir, defaultPackName } from "../src/design-packs.js";
import { themeStyleTag } from "../src/design-routes.js";
import { runNew } from "../src/scaffold.js";
import { readZip } from "../src/zip.js";

async function startServer(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "design-routes-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "decks");
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    stateFile: path.join(dir, "state", "state.json"),
    version: VERSION,
    env: { ...process.env, SLIDEWRIGHT_DECKS_DIR: root, SLIDEWRIGHT_DESIGNS_DIR: "" },
    detectTailscale: null,
    openPath: async () => {},
  });
  t.after(() => server.close());
  return { dir, root, userPacks: path.join(root, "_designs"), base: `http://127.0.0.1:${server.port}` };
}

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("the Designs page lists every pack with swatches, fonts, templates and its principles summary", async (t) => {
  const { base, userPacks } = await startServer(t);
  const page = await fetch(`${base}/designs`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  const html = await page.text();
  assert.match(html, /<title>Designs · slidewright<\/title>/);
  assert.match(html, /data-app-nav="designs" href="\/designs" aria-current="page"/);
  assert.doesNotMatch(html, /Lavish/);
  // The page's terminal hints use the deck command, as `slidewright deck --help` does.
  assert.match(html, /"deckCommand":"slidewright deck"/);
  assert.equal((await fetch(`${base}/designs.js`)).status, 200);
  assert.equal((await fetch(`${base}/designs.css`)).status, 200);

  const { packs, user_packs } = await fetch(`${base}/api/designs`).then((response) => response.json());
  assert.equal(user_packs, userPacks);
  const neutral = packs.find((pack) => pack.id === "neutral");
  assert.equal(neutral.name, "Neutral");
  assert.equal(neutral.source, "built-in");
  assert.equal(neutral.editable, false);
  assert.deepEqual(neutral.fonts, ["system-ui", "ui-monospace"]);
  assert.ok(neutral.swatches.some((swatch) => swatch.token === "--heading"));
  assert.ok(neutral.templates.some((template) => template.slug === "card-grid"));
  assert.equal(neutral.preview_templates.length, 3);
  assert.match(neutral.summary, /short items that fill the frame/);
  assert.ok(neutral.highlights.length > 0);
  assert.equal(neutral.icons, 0);

  const library = await fetch(`${base}/api/library`).then((response) => response.json());
  assert.equal(library.default_pack, defaultPackName());
  const option = library.packs.find((pack) => pack.name === "neutral");
  assert.equal(option.label, "Neutral");
  assert.match(option.summary, /short items that fill the frame/);
  assert.ok(option.swatches.length > 0 && option.themes.includes("dark"));
  assert.deepEqual(
    option.styles.map((style) => style.label),
    ["Light", "Dark"],
  );
  assert.equal(option.sample_template, "content");
});

test("a template preview renders in the colour style it names, and only with the pack's own tokens", async (t) => {
  const { base } = await startServer(t);
  const url = `${base}/designs/neutral/files/templates/card-grid/index.html?preview`;
  const plain = await fetch(url).then((response) => response.text());
  assert.doesNotMatch(plain, /--slide-bg:var\(--gray-900\)/);
  const dark = await fetch(`${url}&theme=dark`).then((response) => response.text());
  assert.match(dark, /<style>:root\{[^<]*--slide-bg:var\(--gray-900\)/);
  const unknown = await fetch(`${url}&theme=sepia`).then((response) => response.text());
  assert.equal(unknown, plain);
  assert.equal(
    themeStyleTag({ "--a": "red", "--b": "x}</style><script>", "bad name": "1" }),
    "<style>:root{--a:red}</style>",
  );
});

test("a pack's detail has its principles, colour meanings, type scale, logos and icons", async (t) => {
  const { base } = await startServer(t);
  const page = await fetch(`${base}/designs/neutral`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Neutral · slidewright<\/title>/);
  const missing = await fetch(`${base}/designs/no-such-pack`, { redirect: "manual" });
  assert.equal(missing.status, 303);
  assert.equal(missing.headers.get("location"), "/designs");

  const pack = await fetch(`${base}/api/designs/neutral`).then((response) => response.json());
  assert.equal(pack.valid, true);
  assert.ok(pack.principles.sections.some((section) => section.id === "colour"));
  assert.ok(!pack.principles.sections.some((section) => section.id === "status"), "status badges are the author's");
  assert.deepEqual(
    pack.styles.map((style) => style.name),
    ["light", "dark"],
  );
  const heading = pack.principles.colors.find((entry) => entry.token === "--heading");
  assert.match(heading.meaning, /Titles and emphasis/);
  assert.deepEqual(pack.type[0], { token: "--fs-display", role: "Cover title", size: "64px" });
  assert.deepEqual(pack.logos, []);
  assert.deepEqual(pack.font_faces, []);

  const icons = await fetch(`${base}/api/designs/neutral/icons?q=stream`).then((response) => response.json());
  assert.equal(icons.matches, 0, "the neutral pack has no icon library");
  assert.equal((await fetch(`${base}/api/designs/nope`)).status, 404);
});

test("pack files are confined to the pack, script-free, and template previews pin one slide", async (t) => {
  const { base } = await startServer(t);
  const css = await fetch(`${base}/designs/neutral/files/colors_and_type.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-security-policy"), /sandbox allow-same-origin; script-src 'none'/);
  const preview = await fetch(`${base}/designs/neutral/files/templates/card-grid/index.html?preview`);
  assert.equal(preview.status, 200);
  const html = await preview.text();
  assert.match(html, /width:1280px!important;height:720px!important/);
  assert.match(html, /class="track-card track-1"/);
  const raw = await fetch(`${base}/designs/neutral/files/templates/card-grid/index.html`).then((r) => r.text());
  assert.equal(raw, readFileSync(path.join(builtInPacksDir(), "neutral", "templates/card-grid/index.html"), "utf8"));
  assert.equal((await fetch(`${base}/designs/neutral/files/..%2F..%2Fpackage.json`)).status, 403);
  assert.equal((await fetch(`${base}/designs/neutral/files/nope.css`)).status, 404);
  assert.equal((await fetch(`${base}/designs/nope/files/colors_and_type.css`)).status, 404);
});

test("rename and duplicate are same-origin only; a built-in is copied, never changed", async (t) => {
  const { base, userPacks } = await startServer(t);
  const manifest = path.join(builtInPacksDir(), "neutral", "_ds_manifest.json");
  const before = readFileSync(manifest, "utf8");
  assert.equal((await post(`${base}/api/designs/neutral/rename`, { name: "Mine" })).status, 403);
  assert.equal(
    (await post(`${base}/api/designs/neutral/rename`, { name: "Mine" }, { origin: "http://evil.test" })).status,
    403,
  );
  assert.equal((await post(`${base}/api/designs/neutral/duplicate`, {})).status, 403);

  const copy = await post(`${base}/api/designs/neutral/rename`, { name: "House style" }, { origin: base }).then((r) =>
    r.json(),
  );
  assert.deepEqual(
    [copy.id, copy.name, copy.duplicated, copy.dir],
    ["house-style", "House style", true, path.join(userPacks, "house-style")],
  );
  assert.equal(readFileSync(manifest, "utf8"), before);
  const renamed = await post(
    `${base}/api/designs/house-style/rename`,
    { name: "House style 2" },
    { origin: base },
  ).then((r) => r.json());
  assert.deepEqual([renamed.id, renamed.name, renamed.duplicated], ["house-style", "House style 2", false]);
  const listed = await fetch(`${base}/api/designs`).then((r) => r.json());
  assert.ok(listed.packs.some((pack) => pack.id === "house-style" && pack.editable && pack.name === "House style 2"));

  const dup = await post(`${base}/api/designs/neutral/duplicate`, {}, { origin: base }).then((r) => r.json());
  assert.deepEqual([dup.id, dup.name], ["neutral-copy", "Neutral copy"]);
  const bad = await post(`${base}/api/designs/house-style/rename`, { name: "" }, { origin: base });
  assert.equal(bad.status, 400);
  assert.equal((await post(`${base}/api/designs/nope/rename`, { name: "x" }, { origin: base })).status, 404);
});

test("export downloads one ZIP; import takes it back, and refuses a broken package", async (t) => {
  const { base, dir, userPacks } = await startServer(t);
  const exported = await fetch(`${base}/api/designs/neutral/export`);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("content-type"), "application/zip");
  assert.match(exported.headers.get("content-disposition"), /attachment; filename="neutral\.zip"/);
  const zip = Buffer.from(await exported.arrayBuffer());
  assert.ok(readZip(zip).some((file) => file.name === "_ds_manifest.json"));

  const upload = (body, headers = {}) =>
    fetch(`${base}/api/designs/import`, {
      method: "POST",
      headers: { "content-type": "application/zip", ...headers },
      body,
    });
  assert.equal((await upload(zip)).status, 403, "a header-less request cannot import");
  const imported = await upload(zip, { origin: base, "x-file-name": "neutral.zip" }).then((r) => r.json());
  assert.equal(imported.id, "neutral-2");
  assert.ok(existsSync(path.join(userPacks, "neutral-2", "_ds_manifest.json")));

  const broken = await upload(Buffer.from("not a zip"), { origin: base });
  assert.equal(broken.status, 400);
  assert.match((await broken.json()).error, /Not a usable ZIP/);
  const folder = await post(
    `${base}/api/designs/import`,
    { folder: path.join(builtInPacksDir(), "neutral") },
    { origin: base },
  );
  assert.equal((await folder.json()).id, "neutral-3");
  const nowhere = await post(`${base}/api/designs/import`, { folder: path.join(dir, "nope") }, { origin: base });
  assert.equal(nowhere.status, 404);
});

test("the shared bar has Designs, and a deck page names the deck's pack with a link to its principles", async (t) => {
  const { dir } = await startServer(t);
  const home = appBarStartHtml({ active: "library" });
  assert.match(home, /data-app-nav="designs" href="\/designs"/);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Branded", "--design", "neutral"]);
  assert.deepEqual(deckDesignFor(deckDir), {
    id: "neutral",
    title: "Neutral",
    href: "/designs/neutral#principles",
  });
  const chrome = createChromeHtml({ key: "0123456789abcdef", file: path.join(deckDir, "deck.review.html"), chat: [] });
  assert.match(
    chrome,
    /<a class="app-deck-design" href="\/designs\/neutral#principles" title="Design: Neutral\. Open its principles">/,
  );
  const bar = appBarStartHtml({
    active: "edit",
    deck: { id: "0123456789abcdef", title: "T", design: { id: "x", title: "Own <pack>", href: "" } },
  });
  assert.match(bar, /<span class="app-deck-design" title="Design: Own &lt;pack&gt;, a pack in the deck's own folder">/);
});

// The hosting app's top bar has no Designs or History: those pages are in the local app.
test("the top bar can render pages disabled as local-only, and leave out the Present-on-another-screen script", () => {
  const deck = { id: "abc", title: "T" };
  const html = appBarStartHtml({ active: "edit", deck, localOnly: ["designs", "history"], presentWindow: false });
  assert.match(html, /<span class="app-nav-item" data-app-nav="designs" aria-disabled="true"/);
  assert.match(html, /<span class="app-nav-item" data-app-nav="history" aria-disabled="true"/);
  assert.match(html, /<a class="app-nav-item" data-app-nav="present" href="\/deck\/abc\/present"/);
  assert.doesNotMatch(html, /data-present-window/);
  assert.match(appBarStartHtml({ active: "edit", deck }), /data-present-window/, "the local bar keeps it");
});
