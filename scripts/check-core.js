#!/usr/bin/env node
// Fails when the core tree carries what only a layer or a local-only folder may hold: brand
// assets and brand words, customer names, internal links, personal paths or secrets.
//
//   node scripts/check-core.js [root]
//
// "The core tree" is every file the repository would publish: tracked files plus untracked,
// non-ignored ones, minus each layer (a top-level folder holding a layer.json) and the local-only
// designs-local/ and examples-local/ folders. Without git (a copied tree) it walks the folder.
//
// The rules below name the very things they forbid, so this file and its test are on the
// allowlist; every other exception is listed in ALLOWLIST with the reason it is safe.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOCAL_ONLY = ["designs-local", "examples-local"];
const SKIP_WALK = new Set([".git", "node_modules", "dist", ".test-state", ".lavish", ".lavish-axi", ".demo"]);
const FONT_FILE = /\.(?:ttf|otf|woff2?|eot)$/i;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|ico|svg)$/i;

/** Brand and customer words. Matched case-insensitively, as whole words or as a part of a path. */
export const FORBIDDEN_WORDS = [
  { id: "brand-name", pattern: /databricks/i, why: "the brand's name belongs to its layer" },
  { id: "brand-product", pattern: /lakeflow|lakehouse|unity[ -]catalog|delta[ -]live/i, why: "a brand's product name" },
  { id: "brand-font", pattern: /\bdm[ -](?:sans|mono)\b/i, why: "the brand's typeface" },
  { id: "brand-colour", pattern: /#ff3621\b|\blava[ -]600\b/i, why: "the brand's colour" },
];

/**
 * Words only this machine knows to forbid, such as a customer's name: one per line in the
 * local-only designs-local/forbidden-words.txt (blank lines and # comments are ignored). The file
 * is never committed, so the repository itself names no customer.
 * @param {string} root
 */
export function localForbiddenWords(root) {
  const file = path.join(root, "designs-local", "forbidden-words.txt");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((word) => ({
      id: "customer-name",
      pattern: new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
      why: "a customer's name belongs in local-only material",
    }));
}

/** Links and paths that only mean something inside one company or on one machine. */
export const INTERNAL_PATTERNS = [
  { id: "go-link", pattern: /(?<![\w./:-])go\/[a-z][\w-]{2,}/i, why: "an internal go/ short link" },
  {
    id: "internal-host",
    pattern: /(?:\/\/|@)[\w-]+(?:\.[\w-]+)*\.(?:corp|internal|intranet|local)\b(?!\.\w)/i,
    why: "an internal host name",
  },
  {
    id: "chat-link",
    pattern: /\b[\w-]+\.slack\.com\/archives|\bslack:\/\/|app\.slack\.com\/client/i,
    why: "a Slack link",
  },
  {
    id: "tracker-link",
    pattern: /\b[\w-]+\.atlassian\.net\b|\bjira\.[\w-]+\.\w+\/browse/i,
    why: "a Jira or Confluence link",
  },
  {
    id: "personal-path",
    pattern: /\/Users\/(?!kun\/|name\/|you\/|me\/)[A-Za-z][\w.-]+\/|C:\\Users\\[A-Za-z][\w.-]+\\/,
    why: "a personal absolute path",
  },
  { id: "work-email", pattern: /[\w.+-]+@databricks\.com/i, why: "a work e-mail address" },
];

/** Shapes of credentials. A match is a failure; there is no allowlist for a real secret. */
export const SECRET_PATTERNS = [
  { id: "private-key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { id: "workspace-token", pattern: /\bdapi[0-9a-f]{32}\b/ },
  { id: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { id: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "api-key", pattern: /\bsk-[A-Za-z0-9]{32,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "bearer-token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{40,}={0,2}/ },
  { id: "json-web-token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    id: "assigned-secret",
    pattern: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["'][A-Za-z0-9/+=_-]{12,}["']/i,
  },
];

/**
 * Where a rule may match and why that is safe. A `path` ends the file's path and `rules` lists the
 * rule ids it is excused from.
 * @type {Array<{ path: string, rules: string[], why: string }>}
 */
export const ALLOWLIST = [
  {
    path: "scripts/check-core.js",
    rules: ["*"],
    why: "defines the forbidden words, so it must contain them",
  },
  {
    path: "test/check-core.test.js",
    rules: ["*"],
    why: "plants each forbidden thing in a temporary tree to prove the check finds it",
  },
  {
    path: "src/server.js",
    rules: ["internal-host"],
    why: "upstream's placeholder base for parsing a request path with URL; nothing connects to it",
  },
  {
    path: "slides/test/fixtures/tellr-export/index.html",
    rules: ["internal-host"],
    why: "a tellr export as tellr writes it; its markup is compared byte for byte",
  },
];

/** Strings that look like secrets or paths but are the documented fake values of upstream tests. */
const FAKE_SECRET = /harness-chrome-refresh|\/Users\/kun\/secret\.png|xk4t-9rmb-2wqz/;

/**
 * @param {string} root
 * @returns {string[]} layer folders: top-level folders holding a layer.json
 */
export function layerFolders(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "layer.json")))
    .map((entry) => entry.name);
}

function walk(root, dir, out) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (SKIP_WALK.has(entry.name)) continue;
    if (entry.isDirectory()) walk(root, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
}

/**
 * The core tree's files, relative to `root`, with forward slashes.
 * @param {string} root
 * @returns {string[]}
 */
export function coreFiles(root) {
  const skip = new Set([...layerFolders(root), ...LOCAL_ONLY]);
  /** @type {string[]} */
  let files = [];
  const listed = existsSync(path.join(root, ".git"))
    ? spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      })
    : null;
  if (listed && listed.status === 0) files = listed.stdout.split("\0").filter(Boolean);
  else walk(root, "", files);
  return files.filter((file) => !skip.has(file.split("/")[0]) && existsSync(path.join(root, file)));
}

function allowed(file, rule) {
  return ALLOWLIST.some(
    (entry) => file.endsWith(entry.path) && (entry.rules.includes("*") || entry.rules.includes(rule)),
  );
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/**
 * @typedef {{ file: string, line: number | null, rule: string, why: string, excerpt: string }} Finding
 */

/**
 * @param {string} root
 * @param {string[]} [files] defaults to coreFiles(root)
 * @returns {Finding[]}
 */
export function checkCore(root, files = coreFiles(root)) {
  /** @type {Finding[]} */
  const findings = [];
  const forbiddenWords = [...FORBIDDEN_WORDS, ...localForbiddenWords(root)];
  const add = (file, line, rule, why, excerpt) => {
    if (!allowed(file, rule)) findings.push({ file, line, rule, why, excerpt: String(excerpt).slice(0, 120) });
  };
  for (const file of files) {
    for (const { id, pattern, why } of forbiddenWords) {
      const hit = file.match(pattern);
      if (hit) add(file, null, `${id}-in-path`, `${why} (in the file's path)`, file);
    }
    const full = path.join(root, file);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (FONT_FILE.test(file) && !file.startsWith("test/") && !file.includes("/test/")) {
      add(file, null, "font-file", "the core ships no font files; a pack's fonts belong to its layer", file);
    }
    const data = readFileSync(full);
    const binary = data.subarray(0, 8000).includes(0);
    // A binary file is searched as Latin-1 and as UTF-16, where font and image metadata keep names.
    const views = binary
      ? [data.toString("latin1"), data.toString("utf16le"), data.subarray(1).toString("utf16le")]
      : [data.toString("utf8")];
    if (binary && IMAGE_FILE.test(file)) {
      // Only names inside the file are checked; a picture's pixels cannot be.
    }
    for (const text of views) {
      for (const { id, pattern, why } of [...forbiddenWords, ...INTERNAL_PATTERNS]) {
        const hit = pattern.exec(text);
        if (hit) add(file, binary ? null : lineOf(text, hit.index), id, why, hit[0]);
      }
      if (binary) continue;
      for (const { id, pattern } of SECRET_PATTERNS) {
        const hit = pattern.exec(text);
        if (hit && !FAKE_SECRET.test(hit[0]))
          add(file, lineOf(text, hit.index), id, "looks like a credential", `${id} at ${file}`);
      }
    }
  }
  return findings;
}

export function formatFindings(findings) {
  return findings
    .map(
      (finding) =>
        `  ${finding.file}${finding.line ? `:${finding.line}` : ""}  [${finding.rule}] ${finding.why}: ${finding.excerpt}`,
    )
    .join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const findings = checkCore(root);
  if (findings.length > 0) {
    process.stderr.write(
      `The core tree holds ${findings.length} thing${findings.length === 1 ? "" : "s"} that belong in a layer or in local-only material:\n${formatFindings(findings)}\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(`Core tree is clean (${coreFiles(root).length} files checked).\n`);
  }
}
