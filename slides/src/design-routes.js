// The Designs pages and their routes, mounted with the library (library-routes.js):
//
//   GET  /designs                        every design pack as a card
//   GET  /designs/:id                    one pack: principles, colours, type, templates, logos, icons
//   GET  /designs.js, /designs.css       their client script and styles
//   GET  /api/designs                    the pack cards
//   GET  /api/designs/:id                one pack in full
//   GET  /api/designs/:id/icons?q=       search the pack's icons
//   GET  /api/designs/:id/export         the pack as one ZIP download
//   GET  /designs/:id/files/<path>       the pack's own files (CSS, fonts, logos, icons, templates),
//                                        realpath-confined to the pack; `?preview` on a template
//                                        pins its slide to a 1280x720 frame for a thumbnail, and
//                                        `&theme=<name>` renders it in one of the pack's colour
//                                        styles
//   POST /api/designs/:id/rename         { name }: a built-in pack is duplicated first
//   POST /api/designs/:id/duplicate      { name? }
//   POST /api/designs/import             a ZIP body, or { folder } JSON
//
// A pack resolves by id only when it is listed (built-in or yours). Every POST requires a
// same-origin browser request. Pack files are served with a script-free sandbox policy, so an
// imported pack's HTML or SVG never runs script on this origin.
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { appBarStartHtml } from "./app-nav.js";
import {
  findTheme,
  listAllPacks,
  packThemes,
  packTokens,
  resolveTokenValue,
  sampleTemplate,
  tokenKind,
  userPacksDir,
  validatePack,
} from "./design-packs.js";
import { listIcons, searchIcons } from "./icons.js";
import { APP_MARK_SVG, APP_NAME, DECK_COMMAND } from "./identity.js";
import { duplicatePack, exportPackZip, importPack, renamePack } from "./pack-store.js";
import { loadPrinciples } from "./principles.js";
import { listTemplates } from "./templates.js";

const designsClientUrl = new URL("./designs-client.js", import.meta.url);
const designsCssUrl = new URL("./designs.css", import.meta.url);
const PACK_FILE_POLICY = "sandbox allow-same-origin; script-src 'none'";
const FILES_ROUTE = /^\/designs\/([a-z0-9][a-z0-9-]*)\/files\/(.+)$/;
const TEMPLATE_ENTRY = /^templates\/[^/]+\/index\.html$/;
// A template preview pins the one slide to the top-left of a 1280x720 viewport; the page scales it.
const PREVIEW_STYLE =
  "<style>html,body{margin:0!important;padding:0!important;width:1280px!important;height:720px!important;overflow:hidden!important;background:transparent!important}.slide{margin:0!important;box-shadow:none!important}</style>";
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
const SWATCH_FALLBACK = [
  "--slide-bg",
  "--surface",
  "--heading",
  "--text",
  "--accent",
  "--chart-2",
  "--chart-3",
  "--chart-4",
];
const ICON_LIMIT = 240;
const TOKEN_NAME = /^--[A-Za-z0-9_-]+$/;

/**
 * A colour style's token overrides as a :root rule for a template preview. A name or value that
 * could leave the declaration (a brace, a semicolon, a tag) is dropped, so an imported pack's
 * manifest can only set its own tokens.
 * @param {Record<string, unknown>} tokens
 */
export function themeStyleTag(tokens) {
  const declarations = Object.entries(tokens)
    .filter(([name, value]) => TOKEN_NAME.test(name) && typeof value === "string" && !/[{};<>]/.test(value))
    .map(([name, value]) => `${name}:${value}`);
  return declarations.length ? `<style>:root{${declarations.join(";")}}</style>` : "";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safePrinciples(pack) {
  try {
    return { principles: loadPrinciples(pack), error: null };
  } catch (error) {
    return { principles: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function fontFamilies(pack, tokens) {
  const families = new Set();
  for (const font of Array.isArray(pack.manifest.brandFonts) ? pack.manifest.brandFonts : []) {
    if (typeof font?.family === "string") families.add(font.family);
  }
  if (families.size === 0) {
    for (const name of ["--font-sans", "--font-mono"]) {
      const value = tokens.get(name);
      const first = value
        ? resolveTokenValue(value, tokens)
            .split(",")[0]
            .trim()
            .replace(/^["']|["']$/g, "")
        : "";
      if (first) families.add(first);
    }
  }
  return [...families];
}

/** What a pack card shows: name, palette swatches, fonts, templates and the principles summary. */
export function packCard(pack) {
  const tokens = packTokens(pack);
  const { principles } = safePrinciples(pack);
  const value = (token) => (tokens.has(token) ? resolveTokenValue(tokens.get(token), tokens) : null);
  const swatches = (
    principles?.colors.length
      ? principles.colors.map((entry) => ({ token: entry.token, name: entry.name, meaning: entry.meaning }))
      : SWATCH_FALLBACK.map((token) => ({ token, name: token.replace(/^--/, ""), meaning: "" }))
  )
    .map((entry) => ({ ...entry, value: value(entry.token) }))
    .filter((entry) => entry.value);
  const templates = listTemplates(pack).map(({ slug, name, description }) => ({ slug, name, description }));
  const starters = Array.isArray(pack.manifest.deck?.starterTemplates) ? pack.manifest.deck.starterTemplates : [];
  const preview = [...starters, ...templates.map((entry) => entry.slug)].filter(
    (slug, i, all) => all.indexOf(slug) === i && templates.some((entry) => entry.slug === slug),
  );
  return {
    id: pack.name,
    name: pack.title,
    description: pack.description,
    version: pack.version,
    source: pack.source,
    editable: pack.source === "user",
    swatches,
    fonts: fontFamilies(pack, tokens),
    themes: packThemes(pack).map((theme) => theme.name),
    // The colour styles a deck can pick, each shown as the same sample slide.
    styles: packThemes(pack).map(({ name, label, description, default: isDefault }) => ({
      name,
      label,
      description,
      default: isDefault,
    })),
    sample_template: sampleTemplate(pack),
    templates,
    preview_templates: preview.slice(0, 3),
    summary: principles?.summary || pack.description,
    highlights: principles?.highlights ?? [],
    has_principles: Boolean(principles),
    icons: listIcons(pack).length,
  };
}

/** The pack detail page's data: the card plus principles, colours, type scale, logos and checks. */
export function packDetail(pack) {
  const card = packCard(pack);
  const tokens = packTokens(pack);
  const { principles, error } = safePrinciples(pack);
  const resolved = (token) => (tokens.has(token) ? resolveTokenValue(tokens.get(token), tokens) : null);
  // The literal colours the pack defines (its palette ramps); semantic tokens point at these.
  const palette = [...tokens.entries()]
    .filter(([name, raw]) => !/^var\(/.test(raw.trim()) && tokenKind(name, raw) === "color")
    .map(([token, value]) => ({ token, value }));
  const typeEntries = principles?.type.length
    ? principles.type.map((entry) => ({ token: entry.token, role: entry.role }))
    : [...tokens.keys()].filter((name) => name.startsWith("--fs-")).map((token) => ({ token, role: "" }));
  const type = typeEntries
    .map((entry) => ({ ...entry, size: resolved(entry.token) }))
    .filter((entry) => entry.size)
    .sort((a, b) => Number.parseFloat(b.size) - Number.parseFloat(a.size));
  const logos = listFiles(pack, "assets/logos").filter((file) => /\.svg$/i.test(file));
  const { errors, warnings } = validatePack(pack.dir);
  return {
    ...card,
    dir: pack.dir,
    principles: principles
      ? {
          summary: principles.summary,
          highlights: principles.highlights,
          sections: principles.sections,
          colors: principles.colors.map((entry) => ({ ...entry, value: resolved(entry.token) })),
          checks: principles.checks,
        }
      : null,
    principles_error: error,
    palette,
    type,
    font_faces: (Array.isArray(pack.manifest.fonts) ? pack.manifest.fonts : [])
      .filter((font) => typeof font?.family === "string" && Array.isArray(font.files) && font.files[0])
      .map((font) => ({
        family: font.family,
        weight: String(font.weight ?? "400"),
        style: font.style || "normal",
        file: font.files[0],
      })),
    font_stacks: { sans: resolved("--font-sans"), mono: resolved("--font-mono") },
    logos,
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/** The files directly in one of the pack's folders, as pack-relative paths. */
function listFiles(pack, rel) {
  try {
    return readdirSync(path.join(pack.dir, rel), { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => `${rel}/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

function pageHtml({ title, active, config }) {
  const json = JSON.stringify(config).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(title)} · ${escapeHtml(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<link rel="stylesheet" href="/library.css">
<link rel="stylesheet" href="/designs.css">
</head>
<body class="lavish library designs">
<div class="bar">${appBarStartHtml({ active })}<div class="spacer" aria-hidden="true"></div><span id="barActions" class="designs-bar-actions"></span></div>
<main class="library-main designs-main" id="designsRoot"></main>
<div class="library-toast" id="toast" role="status" aria-live="polite" hidden></div>
<script id="designs-config" type="application/json">${json}</script>
<script src="/designs.js"></script>
</body>
</html>`;
}

function sendError(res, error) {
  if (error instanceof AxiError) {
    const status = error.code === "NOT_FOUND" ? 404 : 400;
    res.status(status).json({ error: error.message, help: error.suggestions || [] });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
}

/** Read a request body up to `limit` bytes; past it, drain the rest and report it too large. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * @param {import("express").Express} app
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   isSameOrigin: (req: import("express").Request) => boolean,
 *   resolveAsset: (root: string, assetPath: string) => Promise<string | null>,
 * }} options
 */
export function mountDesigns(app, { env = process.env, isSameOrigin, resolveAsset }) {
  const find = (id) => listAllPacks(env).find((pack) => pack.name === id) ?? null;
  const packFor = (req, res) => {
    const pack = find(String(req.params.id));
    if (!pack) res.status(404).json({ error: "No design pack with that id", help: ["Reload the Designs page"] });
    return pack;
  };
  const sameOrigin = (req, res) => {
    if (isSameOrigin(req)) return true;
    res.status(403).json({ error: "cross-origin request rejected" });
    return false;
  };
  const frameDeny = (res) => {
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
  };

  app.get("/designs", (_req, res) => {
    frameDeny(res);
    res.type("html").send(
      pageHtml({
        title: "Designs",
        active: "designs",
        config: { appName: APP_NAME, deckCommand: DECK_COMMAND, page: "list" },
      }),
    );
  });

  app.get("/designs/:id", (req, res) => {
    const pack = find(String(req.params.id));
    if (!pack) {
      res.redirect(303, "/designs");
      return;
    }
    frameDeny(res);
    res.type("html").send(
      pageHtml({
        title: pack.title,
        active: "designs",
        config: { appName: APP_NAME, deckCommand: DECK_COMMAND, page: "detail", id: pack.name },
      }),
    );
  });

  app.get("/designs.js", async (_req, res, next) => {
    try {
      res
        .type("application/javascript")
        .set("cache-control", "no-cache")
        .send(await readFile(designsClientUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/designs.css", async (_req, res, next) => {
    try {
      res
        .type("text/css")
        .set("cache-control", "no-cache")
        .send(await readFile(designsCssUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/designs", (_req, res) => {
    try {
      res.json({ packs: listAllPacks(env).map(packCard), user_packs: userPacksDir(env) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/designs/:id", (req, res) => {
    const pack = packFor(req, res);
    if (!pack) return;
    try {
      res.json(packDetail(pack));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/designs/:id/icons", (req, res) => {
    const pack = packFor(req, res);
    if (!pack) return;
    const matches = searchIcons(pack, String(req.query.q ?? ""));
    const base = `/designs/${pack.name}/files/assets/icons`;
    res.json({
      total: listIcons(pack).length,
      matches: matches.length,
      icons: matches
        .slice(0, ICON_LIMIT)
        .map(({ name, set }) => ({ name, set, url: `${base}/${set}/${encodeURIComponent(name)}.svg` })),
    });
  });

  app.get("/api/designs/:id/export", (req, res) => {
    const pack = packFor(req, res);
    if (!pack) return;
    try {
      const { zip, filename } = exportPackZip(pack.name, { env });
      res.setHeader("content-disposition", `attachment; filename="${filename}"`);
      res.setHeader("cache-control", "no-store");
      res.type("application/zip").send(zip);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get(FILES_ROUTE, async (req, res, next) => {
    try {
      const [, id, rawRel] = /** @type {RegExpMatchArray} */ (FILES_ROUTE.exec(req.path));
      const pack = find(id);
      const rel = decodeURIComponent(rawRel);
      const file = pack ? await resolveAsset(pack.dir, rel) : null;
      if (!file) {
        res.status(pack ? 403 : 404).send(pack ? "Forbidden" : "Not found");
        return;
      }
      res.setHeader("content-security-policy", PACK_FILE_POLICY);
      res.setHeader("cache-control", "no-cache");
      if (req.query.preview !== undefined && TEMPLATE_ENTRY.test(rel)) {
        const html = await readFile(file, "utf8");
        const theme = req.query.theme ? findTheme(pack, String(req.query.theme)) : null;
        const extra = PREVIEW_STYLE + (theme ? themeStyleTag(theme.tokens) : "");
        res.type("html").send(html.includes("</head>") ? html.replace("</head>", `${extra}</head>`) : extra + html);
        return;
      }
      // resolveAsset already confined the path to the pack; a dot folder above the pack (a
      // checkout under ~/.something) must not turn every file into a 404.
      res.sendFile(file, { dotfiles: "allow" }, (error) => {
        if (error && !res.headersSent) res.status(404).send("Not found");
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/designs/:id/rename", (req, res) => {
    if (!sameOrigin(req, res)) return;
    if (!packFor(req, res)) return;
    try {
      res.json(renamePack(String(req.params.id), String(req.body?.name ?? ""), { env }));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/designs/:id/duplicate", (req, res) => {
    if (!sameOrigin(req, res)) return;
    if (!packFor(req, res)) return;
    try {
      const name = String(req.body?.name ?? "").trim();
      res.json(duplicatePack(String(req.params.id), { ...(name ? { title: name } : {}), env }));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/designs/import", async (req, res) => {
    if (!sameOrigin(req, res)) return;
    try {
      if (req.is("application/json")) {
        const folder = String(req.body?.folder ?? "").trim();
        if (!folder) throw new AxiError("Name the folder to import", "VALIDATION_ERROR");
        res.json(importPack(folder, { env }));
        return;
      }
      const body = await readBody(req, MAX_IMPORT_BYTES);
      if (body === null) {
        res.status(413).json({ error: `A design package upload is at most ${MAX_IMPORT_BYTES / 1024 / 1024} MB` });
        return;
      }
      const filename = String(req.get("x-file-name") ?? "").slice(0, 200);
      res.json(importPack(body, { env, filename: decodeURIComponent(filename) }));
    } catch (error) {
      sendError(res, error);
    }
  });
}
