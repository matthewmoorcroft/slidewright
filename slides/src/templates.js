import { readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";
import * as cheerio from "cheerio";

import { THEME_DIR } from "./deck-config.js";
import { templateSampleTexts } from "./principles.js";

const URL_ATTRIBUTES = ["src", "href", "poster"];

/** The pack's templates, keyed by their folder slug. */
export function listTemplates(pack) {
  return (Array.isArray(pack.manifest.templates) ? pack.manifest.templates : [])
    .filter((entry) => typeof entry?.entryPath === "string")
    .map((entry) => ({
      slug: path.posix.basename(path.posix.dirname(entry.entryPath)),
      name: entry.name,
      description: entry.description || "",
      entryPath: entry.entryPath,
    }));
}

/**
 * One template's slide markup (and any chart scripts), with relative asset references rewritten
 * from the template folder to the deck's generated theme folder.
 * @param {any} pack
 * @param {string} slug
 */
export function templateSlideHtml(pack, slug) {
  const template = listTemplates(pack).find((entry) => entry.slug === slug);
  if (!template) {
    throw new AxiError(`The ${pack.name} pack has no template named ${slug}`, "VALIDATION_ERROR", [
      `Templates in ${pack.name}: ${listTemplates(pack)
        .map((entry) => entry.slug)
        .join(", ")}`,
    ]);
  }
  const $ = cheerio.load(readFileSync(path.join(pack.dir, template.entryPath), "utf8"));
  const templateDir = path.posix.dirname(template.entryPath);
  $("body *").each((_, element) => {
    for (const attribute of URL_ATTRIBUTES) {
      const value = $(element).attr(attribute);
      if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(value)) continue;
      const packRelative = path.posix.normalize(path.posix.join(templateDir, value));
      if (packRelative.startsWith("..")) continue;
      $(element).attr(attribute, `${THEME_DIR}/${packRelative}`);
    }
  });
  return $("body > .slide, body > script[data-slide-scripts]")
    .toArray()
    .map((element) => $.html(element))
    .join("\n");
}

const samplesByPack = new Map();

/**
 * The pack's template sample text (`templateSampleTexts`), read from its templates once per pack
 * folder and template list. A template that cannot be read adds nothing.
 * @param {any} pack
 */
export function templateSamples(pack) {
  const templates = listTemplates(pack);
  const key = `${pack.dir}\n${templates.map((entry) => entry.entryPath).join("\n")}`;
  if (!samplesByPack.has(key)) {
    const html = [];
    for (const template of templates) {
      try {
        html.push(readFileSync(path.join(pack.dir, template.entryPath), "utf8"));
      } catch {
        // A missing template is the pack check's to report.
      }
    }
    samplesByPack.set(key, templateSampleTexts(html));
  }
  return samplesByPack.get(key);
}
