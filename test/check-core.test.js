// The core-tree check passes on this repository and catches each kind of thing it forbids.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkCore, coreFiles, layerFolders } from "../scripts/check-core.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A temporary tree holding the given files, relative path to content. */
function tree(t, files) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-core-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

const rules = (dir) => checkCore(dir).map((finding) => finding.rule);

test("this repository's core tree is clean", () => {
  const findings = checkCore(repoRoot);
  assert.deepEqual(findings, []);
});

test("an ordinary tree passes", (t) => {
  assert.deepEqual(rules(tree(t, { "README.md": "A deck tool.\n", "src/a.js": "export const a = 1;\n" })), []);
});

test("a brand word, in a file or in a path, is caught", (t) => {
  assert.ok(rules(tree(t, { "README.md": "Built for Databricks.\n" })).includes("brand-name"));
  assert.ok(rules(tree(t, { "docs/databricks-notes.md": "x\n" })).includes("brand-name-in-path"));
  assert.ok(rules(tree(t, { "a.css": "a { color: #FF3621; }\n" })).includes("brand-colour"));
  assert.ok(rules(tree(t, { "a.css": "a { font-family: 'DM Sans'; }\n" })).includes("brand-font"));
  assert.ok(rules(tree(t, { "a.md": "The Lakehouse.\n" })).includes("brand-product"));
});

test("a customer name is caught", (t) => {
  const local = { "designs-local/forbidden-words.txt": "# customers\nAcme Corp\n" };
  assert.ok(rules(tree(t, { ...local, "a.md": "A deck for ACME corp.\n" })).includes("customer-name"));
  assert.deepEqual(rules(tree(t, { "a.md": "A deck for Acme Corp.\n" })), [], "no local file, no customer names");
});

test("an internal link or a personal path is caught", (t) => {
  assert.ok(rules(tree(t, { "a.md": "See go/team-wiki for more.\n" })).includes("go-link"));
  assert.ok(rules(tree(t, { "a.md": "Open https://wiki.corp/page.\n" })).includes("internal-host"));
  assert.ok(rules(tree(t, { "a.md": "https://acme.slack.com/archives/C123\n" })).includes("chat-link"));
  assert.ok(rules(tree(t, { "a.md": "https://acme.atlassian.net/browse/X-1\n" })).includes("tracker-link"));
  assert.ok(rules(tree(t, { "a.md": "Read /Users/jane.doe/notes/file.md\n" })).includes("personal-path"));
  assert.ok(rules(tree(t, { "a.md": "Mail jane@databricks.com\n" })).includes("work-email"));
});

test("property names that end in .internal or .local are not hosts", (t) => {
  assert.deepEqual(rules(tree(t, { "a.js": "if (metadata.internal) use(entry.local);\n" })), []);
});

test("a secret is caught", (t) => {
  assert.ok(rules(tree(t, { "a.pem": "-----BEGIN RSA PRIVATE KEY-----\nabc\n" })).includes("private-key"));
  assert.ok(rules(tree(t, { "a.env": `TOKEN=dapi${"a1".repeat(16)}\n` })).includes("workspace-token"));
  assert.ok(rules(tree(t, { "a.env": `T=ghp_${"A".repeat(40)}\n` })).includes("github-token"));
  assert.ok(rules(tree(t, { "a.js": 'const password = "hunter2hunter2hunter2";\n' })).includes("assigned-secret"));
});

test("a font file in the core is caught, in a test folder it is not", (t) => {
  assert.ok(rules(tree(t, { "designs/x/fonts/body.woff2": "wOF2" })).includes("font-file"));
  assert.deepEqual(rules(tree(t, { "slides/test/fixtures/body.ttf": "x" })), []);
});

test("a brand name inside a binary file is caught", (t) => {
  const dir = tree(t, {});
  writeFileSync(
    path.join(dir, "logo.bin"),
    Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from("Databricks Lockup")]),
  );
  assert.ok(rules(dir).includes("brand-name"));
});

test("layers and local-only folders are not part of the core tree", (t) => {
  const dir = tree(t, {
    "README.md": "A deck tool.\n",
    "brand/layer.json": '{"name":"brand","packs":"designs"}',
    "brand/NOTICE": "Databricks brand assets\n",
    "designs-local/acme/README.md": "Acme\n",
    "examples-local/x/deck.html": "Acme\n",
  });
  assert.deepEqual(layerFolders(dir), ["brand"]);
  assert.deepEqual(coreFiles(dir).sort(), ["README.md"]);
  assert.deepEqual(checkCore(dir), []);
});

test("the check script exits non-zero on a dirty tree and zero on a clean one", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const script = path.join(repoRoot, "scripts", "check-core.js");
  const dirty = spawnSync(process.execPath, [script, tree(t, { "a.md": "Databricks\n" })], { encoding: "utf8" });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /brand-name/);
  const clean = spawnSync(process.execPath, [script, tree(t, { "a.md": "hello\n" })], { encoding: "utf8" });
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /Core tree is clean/);
});
