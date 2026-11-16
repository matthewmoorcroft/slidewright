import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { enumerateSlides } from "../src/deck.js";
import { defaultPackName } from "../src/design-packs.js";
import { runNew } from "../src/scaffold.js";
import { writeFixturePack } from "./fixtures/fixture-pack.js";

function fixturePack() {
  return writeFixturePack(mkdtempSync(join(tmpdir(), "fixture-")));
}

function freshDir() {
  return join(mkdtempSync(join(tmpdir(), "ls-")), "deck");
}

function runNewDir(args) {
  const dir = freshDir();
  runNew([dir, ...args]);
  return dir;
}

test("new scaffolds a deck on the default pack when no design is named", () => {
  const config = JSON.parse(readFileSync(join(runNewDir([]), "deck.json"), "utf8"));
  assert.deepEqual(config, { title: "Untitled deck", design: { pack: defaultPackName() }, materials: [] });
});

test("new --design neutral scaffolds an unbranded deck", () => {
  const dir = freshDir();
  runNew([dir, "--title", "Quarterly Review", "--design", "neutral"]);
  const config = JSON.parse(readFileSync(join(dir, "deck.json"), "utf8"));
  assert.deepEqual(config, { title: "Quarterly Review", design: { pack: "neutral" }, materials: [] });
  const html = readFileSync(join(dir, "deck.html"), "utf8");
  assert.match(html, /<title>Quarterly Review<\/title>/);
  assert.match(html, /<link rel="stylesheet" href="theme\/theme\.css">/);
  assert.match(html, /<body class="deck">/);
  assert.match(html, /class="slide slide-cover"/);
  assert.doesNotMatch(html, /db-logo|primary-lockup/);
  assert.deepEqual(
    enumerateSlides(html).map((slide) => slide.id),
    ["slide-1", "slide-2"],
  );
  assert.ok(existsSync(join(dir, "theme", "theme.css")));
  assert.equal(JSON.parse(readFileSync(join(dir, "theme", "theme.json"), "utf8")).pack, "neutral");
});

test("new --design <pack folder> scaffolds a branded deck with its logo and fonts in the deck folder", () => {
  const dir = freshDir();
  runNew([dir, "--title", "Streaming on Fixture", "--design", fixturePack()]);
  const html = readFileSync(join(dir, "deck.html"), "utf8");
  assert.match(html, /<h1>Streaming on Fixture<\/h1>/);
  assert.match(html, /src="theme\/assets\/logos\/primary-lockup\.svg"/);
  assert.ok(existsSync(join(dir, "theme", "assets", "logos", "primary-lockup.svg")));
  assert.ok(existsSync(join(dir, "theme", "fonts", "fixture-sans-regular.ttf")));
  assert.match(readFileSync(join(dir, "theme", "theme.css"), "utf8"), /--accent:/);
  assert.match(html, /id="slide-1"[^>]*data-slide-index="1"/);
});

test("new --theme records the pack theme in deck.json, by its own name", () => {
  for (const typed of ["dark", "Dark"]) {
    const config = JSON.parse(readFileSync(join(runNewDir(["--theme", typed]), "deck.json"), "utf8"));
    assert.deepEqual(config.design, { pack: defaultPackName(), theme: "dark" }, typed);
  }
  const pack = fixturePack();
  const aliased = JSON.parse(readFileSync(join(runNewDir(["--design", pack, "--theme", "navy"]), "deck.json"), "utf8"));
  assert.deepEqual(aliased.design, { pack, theme: "dark" }, "an alias the pack declares names its theme");
  const dir = freshDir();
  runNew([dir, "--design", "neutral", "--theme", "dark"]);
  assert.match(readFileSync(join(dir, "theme", "theme.css"), "utf8"), /--slide-bg: var\(--gray-900\);/);
});

test("new escapes the title it writes into the deck", () => {
  const dir = freshDir();
  runNew([dir, "--title", "<b>R&D</b>"]);
  const html = readFileSync(join(dir, "deck.html"), "utf8");
  assert.match(html, /<title>&lt;b&gt;R&amp;D&lt;\/b&gt;<\/title>/);
  assert.doesNotMatch(html, /<b>R&D<\/b>/);
});

test("new never overwrites an existing deck", () => {
  const dir = freshDir();
  runNew([dir]);
  writeFileSync(join(dir, "deck.html"), "my slides");
  assert.throws(() => runNew([dir]), /already has a deck/);
  assert.equal(readFileSync(join(dir, "deck.html"), "utf8"), "my slides");
});

test("new writes a .gitignore that keeps history, rounds, locks, builds and exports out of git", () => {
  const dir = runNewDir([]);
  const ignore = readFileSync(join(dir, ".gitignore"), "utf8");
  const lines = ignore.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(lines, ["snapshots/", ".rounds/", ".locks/", "deck.review.html", "deck.present.html", "exports/"]);
  for (const kept of ["deck.json", "deck.html", "theme/", "slides/", "materials/", "references.json"]) {
    assert.ok(!lines.includes(kept), `${kept} is the deck's source and stays in git`);
  }
});

test("new never changes a .gitignore that is already in the folder", () => {
  const dir = freshDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "mine\n");
  runNew([dir]);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "mine\n");
});

test("a new deck copies only the logo its starter slides use, and apply, review and build top the theme up", async (t) => {
  const saved = process.env.SLIDEWRIGHT_STATE_DIR;
  process.env.SLIDEWRIGHT_STATE_DIR = mkdtempSync(join(tmpdir(), "ls-state-"));
  t.after(() => {
    if (saved === undefined) delete process.env.SLIDEWRIGHT_STATE_DIR;
    else process.env.SLIDEWRIGHT_STATE_DIR = saved;
  });
  const { runApply } = await import("../src/apply.js");
  const { runReview } = await import("../src/review.js");
  const { runBuild, runSplit } = await import("../src/split-commands.js");
  const dir = runNewDir(["--design", fixturePack()]);
  const logos = () => readdirSync(join(dir, "theme", "assets", "logos")).sort();
  assert.deepEqual(logos(), ["primary-lockup.svg"]);

  const slide = (logo) =>
    `<div class="slide slide-content"><img class="deck-logo" src="theme/assets/logos/${logo}" alt="Fixture"><h2>One</h2></div>`;
  const draft = join(dir, "..", "draft.html");
  writeFileSync(draft, slide("symbol.svg"));
  const applied = await runApply([dir, "--op", "DRAFT", "--from", draft]);
  assert.deepEqual(applied.theme_added, ["theme/assets/logos/symbol.svg"]);

  const deckPath = join(dir, "deck.html");
  writeFileSync(deckPath, readFileSync(deckPath, "utf8").replace("symbol.svg", "extra-lockup-1.svg"));
  const reviewed = await runReview([dir]);
  assert.deepEqual(reviewed.theme_added, ["theme/assets/logos/extra-lockup-1.svg"]);

  runSplit([dir]);
  const [file] = readdirSync(join(dir, "slides")).filter((name) => /^[0-9a-f]{8}\.html$/.test(name));
  const unit = join(dir, "slides", file);
  writeFileSync(unit, readFileSync(unit, "utf8").replace("extra-lockup-1.svg", "extra-lockup-2.svg"));
  const built = await runBuild([dir]);
  assert.deepEqual(built.theme_added, ["theme/assets/logos/extra-lockup-2.svg"]);
  assert.equal(logos().length, 4, "nothing the slides never used was copied");
});
