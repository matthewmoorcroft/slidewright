// Google Slides export without the network: the Drive upload against a fake fetch, the login it
// reads, the derived-copy labels, the deck version a copy names, and the parts of the .pptx that
// differ for Google (line spacing) or for PowerPoint (embedded fonts, the theme font).
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  copyLabels,
  exportGoogleSlidesAsPptx,
  googleCredentials,
  GOOGLE_READ_LOGIN_COMMAND,
  GOOGLE_SLIDES_MIME,
  googleSlidesFileId,
  uploadAsGoogleSlides,
} from "../src/google-slides.js";
import { GOOGLE_QUOTA_PROJECT_ENV, GOOGLE_TOKEN_ENV } from "../src/identity.js";
import { addNativeSlide, countFonts, createPresentation, setThemeFont, writePresentation } from "../src/pptx-build.js";
import { embedFonts, embeddingAllowed, fontSlot, pickFaces, readFontInfo, toEot } from "../src/pptx-fonts.js";
import { runNew } from "../src/scaffold.js";
import { deckSource, takeSnapshot } from "../src/snapshots.js";
import { readZip } from "../src/zip.js";
import { syntheticTtf } from "./fixtures/fixture-pack.js";

const SANS = syntheticTtf();
const SANS_BOLD = syntheticTtf({ style: "Bold", weight: 700 });

async function tempDir(t) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "google-slides-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDrive(responses) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: next.headers ?? {},
    });
  };
  return { calls, fetchImpl: /** @type {typeof fetch} */ (fetchImpl) };
}

function zipFiles(bytes) {
  return new Map(readZip(bytes).map((entry) => [entry.name, entry.data]));
}

test("an upload creates a new Google Slides file in the user's Drive and never updates one", async () => {
  const { calls, fetchImpl } = fakeDrive([
    { headers: { location: "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc" } },
    {
      body: {
        id: "file123",
        name: "Deck (copy)",
        webViewLink: "https://docs.google.com/presentation/d/file123/edit",
        createdTime: "2026-10-06T12:00:00.000Z",
      },
    },
  ]);
  const bytes = Buffer.from("PK fake pptx");
  const file = await uploadAsGoogleSlides(bytes, {
    name: "Deck (copy)",
    description: "Derived copy",
    credentials: { token: "tok", quotaProject: "proj" },
    fetchImpl,
  });
  assert.deepEqual(file, {
    id: "file123",
    name: "Deck (copy)",
    url: "https://docs.google.com/presentation/d/file123/edit",
    created_at: "2026-10-06T12:00:00.000Z",
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST", "files.create, never files.update");
  assert.match(calls[0].url, /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?uploadType=resumable/);
  const meta = JSON.parse(String(calls[0].body));
  assert.deepEqual(meta, { name: "Deck (copy)", description: "Derived copy", mimeType: GOOGLE_SLIDES_MIME });
  assert.ok(!("parents" in meta) && !("permissions" in meta), "no folder, nothing shared");
  assert.equal(calls[0].headers.authorization, "Bearer tok");
  assert.equal(calls[0].headers["x-goog-user-project"], "proj");
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[1].url, "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc");
  assert.deepEqual(Buffer.from(/** @type {Uint8Array} */ (calls[1].body)), bytes);
  for (const call of calls) assert.ok(!/\/permissions|PATCH|DELETE/.test(`${call.method} ${call.url}`));
});

test("a refused upload says how to sign in, and how to upload by hand", async () => {
  const { fetchImpl } = fakeDrive([
    { status: 403, body: { error: { message: "Request had insufficient authentication scopes." } } },
  ]);
  await assert.rejects(
    uploadAsGoogleSlides(Buffer.from("x"), {
      name: "n",
      description: "d",
      credentials: { token: "t", quotaProject: "" },
      fetchImpl,
    }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, "AUTH_REQUIRED");
      assert.match(String(/** @type {Error} */ (error).message), /insufficient authentication scopes/);
      const help = /** @type {any} */ (error).suggestions.join("\n");
      assert.match(help, /gcloud auth application-default login --scopes=.*drive\.file/);
      assert.match(help, /Open with Google Slides/);
      return true;
    },
  );
});

test("the Google login comes from the token variable or gcloud, the quota project from the credentials file", async (t) => {
  const dir = await tempDir(t);
  const adc = path.join(dir, "adc.json");
  writeFileSync(adc, JSON.stringify({ type: "authorized_user", quota_project_id: "my-quota" }));
  assert.deepEqual(
    await googleCredentials({
      env: { [GOOGLE_TOKEN_ENV]: "env-token", GOOGLE_APPLICATION_CREDENTIALS: adc },
      mintToken: async () => assert.fail("the variable wins"),
    }),
    { token: "env-token", quotaProject: "my-quota" },
  );
  assert.deepEqual(
    await googleCredentials({
      env: { [GOOGLE_QUOTA_PROJECT_ENV]: "override", GOOGLE_APPLICATION_CREDENTIALS: adc },
      mintToken: async () => "minted",
    }),
    { token: "minted", quotaProject: "override" },
  );
  await assert.rejects(
    googleCredentials({
      env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "none.json") },
      mintToken: async () => {
        throw new Error("gcloud: command not found");
      },
    }),
    /No Google login for the upload \(gcloud: command not found\)/,
  );
});

test("a Google copy's name and description mark it as derived from a stated version of the deck", () => {
  const { name, description } = copyLabels({
    title: "Streaming",
    deckName: "streaming-deck",
    source: "snapshot 20261001-120000-round-0003",
    at: new Date(2026, 9, 6, 15, 4, 0),
  });
  assert.equal(name, "Streaming (slidewright copy, 2026-10-06 15:04, snapshot 20261001-120000-round-0003)");
  assert.match(description, /^Derived copy, exported by slidewright on /);
  assert.match(description, /the deck "Streaming" \(folder streaming-deck\), snapshot 20261001-120000-round-0003/);
  assert.match(description, /The HTML deck is the source of truth: edits made here in Google Slides do not flow back/);
  assert.match(description, /the next export makes a new copy rather than updating this one/);
  assert.doesNotMatch(description, /\//, "no local path goes to Google, only the folder's name");
});

test("deckSource names the newest snapshot when the deck still matches it, else the deck's hash", async (t) => {
  const dir = await tempDir(t);
  const deckDir = path.join(dir, "deck");
  runNew([deckDir, "--title", "Source deck"]);
  const none = deckSource(deckDir);
  assert.equal(none.snapshot, null);
  assert.match(none.label, /^deck [0-9a-f]{12}, no snapshot yet$/);
  const snap = takeSnapshot(deckDir, { trigger: "manual", summary: "test" });
  const same = deckSource(deckDir);
  assert.equal(same.snapshot, snap.id);
  assert.equal(same.matches_snapshot, true);
  assert.equal(same.label, `snapshot ${snap.id}`);
  assert.equal(same.content_hash, none.content_hash, "the hash is of the deck files, not the history");
  writeFileSync(
    path.join(deckDir, "deck.html"),
    `${readFileSync(path.join(deckDir, "deck.html"), "utf8")}\n<!-- edit -->`,
  );
  const changed = deckSource(deckDir);
  assert.equal(changed.matches_snapshot, false);
  assert.notEqual(changed.content_hash, same.content_hash);
  assert.equal(changed.label, `deck ${changed.content_hash}, changed since snapshot ${snap.id}`);
});

const TEXT_RECORD = {
  width: 1280,
  height: 720,
  background: { color: "FFFFFF", alpha: 1 },
  backgroundShot: "",
  stats: {},
  notes: "",
  items: [
    {
      type: "text",
      x: 100,
      y: 100,
      w: 400,
      h: 60,
      align: "left",
      lineHeight: 21,
      bullet: null,
      runs: [
        {
          text: "Applications, devices and services",
          font: "Fixture Sans",
          size: 15,
          color: "222222",
          alpha: 1,
          bold: false,
          italic: false,
        },
      ],
    },
  ],
};

test("line spacing is exact points for PowerPoint and a multiple of 1.2em for Google Slides", async () => {
  for (const [target, pattern] of [
    // 21px is exactly 15.75pt.
    ["powerpoint", /<a:lnSpc><a:spcPts val="1575"\/><\/a:lnSpc>/],
    // 21px over 15px x 1.2 is 116.67%, which Google Slides draws as the deck's 21px line.
    ["google", /<a:lnSpc><a:spcPct val="117000"\/><\/a:lnSpc>/],
  ]) {
    const pptx = createPresentation({ title: "t" });
    addNativeSlide(pptx, TEXT_RECORD, new Map(), { target: /** @type {any} */ (target) });
    const xml =
      zipFiles(await writePresentation(pptx))
        .get("ppt/slides/slide1.xml")
        ?.toString("utf8") ?? "";
    assert.match(xml, /** @type {RegExp} */ (pattern), String(target));
  }
});

test("the theme font is the deck's main font, so new and empty text is not Calibri", async () => {
  const pptx = createPresentation({ title: "t" });
  const usage = countFonts(TEXT_RECORD, new Map([["Fixture Mono", 3]]));
  assert.equal(setThemeFont(pptx, usage), "Fixture Sans");
  addNativeSlide(pptx, TEXT_RECORD, new Map());
  const theme =
    zipFiles(await writePresentation(pptx))
      .get("ppt/theme/theme1.xml")
      ?.toString("utf8") ?? "";
  assert.match(theme, /<a:majorFont><a:latin typeface="Fixture Sans"/);
  assert.match(theme, /<a:minorFont><a:latin typeface="Fixture Sans"/);
});

test("a TrueType font becomes an Embedded OpenType with its names and licence bits", () => {
  const info = readFontInfo(SANS);
  assert.ok(info);
  assert.equal(info.family, "Fixture Sans");
  assert.equal(info.style, "Regular");
  assert.equal(info.weight, 400);
  assert.equal(info.italic, false);
  assert.equal(readFontInfo(Buffer.from("wOF2 not a ttf")), null);
  const eot = toEot(SANS, info);
  assert.equal(eot.readUInt32LE(0), eot.length, "EOTSize");
  assert.equal(eot.readUInt32LE(4), SANS.length, "FontDataSize");
  assert.equal(eot.readUInt32LE(8), 0x00020001, "version");
  assert.equal(eot.readUInt32LE(28), 400, "weight");
  assert.equal(eot.readUInt16LE(34), 0x504c, "magic");
  const familySize = eot.readUInt16LE(82);
  assert.equal(eot.subarray(84, 84 + familySize).toString("utf16le"), "Fixture Sans");
  assert.deepEqual(eot.subarray(eot.length - SANS.length), SANS, "the font follows the header unchanged");
  assert.equal(embeddingAllowed(0), true, "installable");
  assert.equal(embeddingAllowed(8), true, "editable");
  assert.equal(embeddingAllowed(2), false, "restricted");
  assert.equal(embeddingAllowed(0x0200), false, "bitmap only");
});

test("only the faces the slides use are picked, each from its best matching @font-face", () => {
  const faces = [
    { family: "Fixture Sans", weight: 400, italic: false, url: "file:///r.ttf" },
    { family: "Fixture Sans", weight: 500, italic: false, url: "file:///m.ttf" },
    { family: "Fixture Sans", weight: 700, italic: false, url: "file:///b.ttf" },
    { family: "Fixture Sans", weight: 400, italic: true, url: "file:///i.ttf" },
  ];
  const used = new Map([
    ["Fixture Sans", new Set([fontSlot(false, false), fontSlot(true, false), fontSlot(true, true)])],
    ["Courier New", new Set(["regular"])],
  ]);
  assert.deepEqual(pickFaces(used, faces), [
    { typeface: "Fixture Sans", slot: "regular", url: "file:///r.ttf" },
    { typeface: "Fixture Sans", slot: "bold", url: "file:///b.ttf" },
  ]);
});

test("embedded fonts land in the .pptx where PowerPoint looks for them", async () => {
  const pptx = createPresentation({ title: "t" });
  addNativeSlide(pptx, TEXT_RECORD, new Map());
  const before = await writePresentation(pptx);
  const restricted = Buffer.from(SANS);
  // fsType sits 8 bytes into OS/2; mark this copy "restricted licence".
  const tables = new Map();
  for (let i = 0; i < restricted.readUInt16BE(4); i++) {
    const at = 12 + i * 16;
    tables.set(restricted.toString("latin1", at, at + 4), restricted.readUInt32BE(at + 8));
  }
  restricted.writeUInt16BE(2, tables.get("OS/2") + 8);
  const { bytes, embedded, skipped } = embedFonts(before, [
    { typeface: "Fixture Sans", slot: "regular", data: SANS },
    { typeface: "Fixture Sans", slot: "bold", data: SANS_BOLD },
    { typeface: "Locked", slot: "regular", data: restricted },
    { typeface: "Web", slot: "regular", data: Buffer.from("wOF2....") },
  ]);
  assert.deepEqual(embedded, [
    { typeface: "Fixture Sans", slot: "regular" },
    { typeface: "Fixture Sans", slot: "bold" },
  ]);
  assert.deepEqual(
    skipped.map((entry) => `${entry.typeface}: ${entry.reason}`),
    ["Locked: its licence does not allow embedding", "Web: not a TrueType font"],
  );
  const files = zipFiles(bytes);
  const presentation = files.get("ppt/presentation.xml")?.toString("utf8") ?? "";
  assert.match(presentation, /<p:presentation\b[^>]*embedTrueTypeFonts="1"/);
  assert.match(
    presentation,
    /<p:notesSz\b[^>]*\/><p:embeddedFontLst><p:embeddedFont><p:font typeface="Fixture Sans"\/><p:regular r:id="rIdSwFont1"\/><p:bold r:id="rIdSwFont2"\/><\/p:embeddedFont><\/p:embeddedFontLst>/,
  );
  const rels = files.get("ppt/_rels/presentation.xml.rels")?.toString("utf8") ?? "";
  assert.match(
    rels,
    /Id="rIdSwFont1" Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/font" Target="fonts\/font1\.fntdata"/,
  );
  assert.match(
    files.get("[Content_Types].xml")?.toString("utf8") ?? "",
    /<Default Extension="fntdata" ContentType="application\/x-fontdata"\/>/,
  );
  const font1 = files.get("ppt/fonts/font1.fntdata");
  assert.ok(font1);
  assert.equal(font1.readUInt32LE(8), 0x00020001);
  assert.equal(readZip(bytes)[0].name, "[Content_Types].xml", "the package keeps its part order");
  // Every slide and other part survives byte for byte.
  for (const [name, data] of zipFiles(before)) {
    if (["ppt/presentation.xml", "ppt/_rels/presentation.xml.rels", "[Content_Types].xml"].includes(name)) continue;
    assert.deepEqual(files.get(name), data, name);
  }
  // Nothing to embed leaves the file as it was.
  assert.equal(embedFonts(before, []).bytes, before);
});

test("googleSlidesFileId reads the file id from Slides, Drive and open links, and nothing else", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
  assert.equal(googleSlidesFileId(`https://docs.google.com/presentation/d/${id}/edit#slide=id.p`), id);
  assert.equal(googleSlidesFileId(`https://docs.google.com/presentation/u/1/d/${id}/edit`), id);
  assert.equal(googleSlidesFileId(`https://drive.google.com/file/d/${id}/view`), id);
  assert.equal(googleSlidesFileId(`https://drive.google.com/open?id=${id}`), id);
  assert.equal(googleSlidesFileId(`http://docs.google.com/presentation/d/${id}/edit`), null, "https only");
  assert.equal(googleSlidesFileId(`https://docs.google.com.evil.test/presentation/d/${id}/edit`), null);
  assert.equal(googleSlidesFileId("/Users/me/deck.pptx"), null);
  assert.equal(googleSlidesFileId(""), null);
});

test("exportGoogleSlidesAsPptx makes one read-only GET and names the read scope when Drive refuses", async () => {
  const credentials = { token: "tok", quotaProject: "proj" };
  const calls = [];
  const bytes = await exportGoogleSlidesAsPptx("1AbCdEfGhIjKlMnOpQrStUv", {
    credentials,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { status: 200 });
    },
  });
  assert.deepEqual([...bytes], [0x50, 0x4b, 3, 4]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["x-goog-user-project"], "proj");
  assert.match(calls[0].url, /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/1AbCdEfGhIjKlMnOpQrStUv\/export\?/);

  const refuse = (status, message) => async () =>
    new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });
  for (const status of [403, 404]) {
    await assert.rejects(
      exportGoogleSlidesAsPptx("1AbCdEfGhIjKlMnOpQrStUv", { credentials, fetchImpl: refuse(status, "File not found") }),
      (/** @type {any} */ error) => {
        assert.equal(error.code, "AUTH_REQUIRED");
        assert.ok(error.suggestions.some((line) => line.includes(GOOGLE_READ_LOGIN_COMMAND)));
        assert.match(GOOGLE_READ_LOGIN_COMMAND, /drive\.readonly/);
        return true;
      },
    );
  }
  await assert.rejects(
    exportGoogleSlidesAsPptx("1AbCdEfGhIjKlMnOpQrStUv", {
      credentials,
      fetchImpl: refuse(403, "This file is too large to be exported."),
    }),
    /will not export a deck this large/,
  );
  await assert.rejects(
    exportGoogleSlidesAsPptx("1AbCdEfGhIjKlMnOpQrStUv", { credentials, fetchImpl: refuse(401, "Invalid Credentials") }),
    (/** @type {any} */ error) => error.code === "AUTH_REQUIRED",
  );
});
