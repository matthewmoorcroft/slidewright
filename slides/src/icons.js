import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { DECK_COMMAND } from "./identity.js";

const ICON_SETS = ["ui", "brand"];
// A pack may name its product icons and the words people search for that no icon file is named
// after ("model serving", "MLflow"), in icon-aliases.json at the pack root. The pack checks
// (validatePack) hold every icon it names to the pack's own icons.
export const ICON_ALIASES_FILE = "icon-aliases.json";
export const ICON_ALIASES_VERSION = 1;

function aliasError(message) {
  return new AxiError(`${ICON_ALIASES_FILE}: ${message}`, "VALIDATION_ERROR", [
    "designs/README.md describes the icon-aliases.json fields",
  ]);
}

const searchWords = (text) =>
  String(text ?? "")
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);

/**
 * Check a parsed icon-aliases.json against the pack's icons and return it normalised: `products`
 * (`{ product, icon }`, listed when a search finds nothing) and `aliases` (`{ terms, icons, note }`).
 * @param {any} raw
 * @param {Array<{ name: string }>} icons  the pack's icons (listIcons)
 */
export function normalizeIconAliases(raw, icons) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw aliasError("must be a JSON object");
  if (raw.version !== ICON_ALIASES_VERSION) throw aliasError(`version must be ${ICON_ALIASES_VERSION}`);
  const names = new Set(icons.map((icon) => icon.name));
  const known = (name, at) => {
    if (typeof name !== "string" || !names.has(name)) {
      throw aliasError(`${at} names ${String(name)}, which the pack does not have`);
    }
    return name;
  };
  const text = (value) => typeof value === "string" && value.trim() !== "";
  const products = raw.products ?? [];
  if (!Array.isArray(products)) throw aliasError("products must be a list");
  const aliases = raw.aliases ?? [];
  if (!Array.isArray(aliases)) throw aliasError("aliases must be a list");
  return {
    products: products.map((entry, i) => {
      if (!text(entry?.product)) throw aliasError(`products[${i}].product must be the product's name`);
      return { product: entry.product.trim(), icon: known(entry.icon, `products[${i}]`) };
    }),
    aliases: aliases.map((entry, i) => {
      const at = `aliases[${i}]`;
      if (!Array.isArray(entry?.terms) || entry.terms.length === 0 || !entry.terms.every(text)) {
        throw aliasError(`${at}.terms must be a list of search words`);
      }
      if (!Array.isArray(entry.icons) || entry.icons.length === 0) throw aliasError(`${at}.icons must be a list`);
      if (entry.note !== undefined && !text(entry.note)) throw aliasError(`${at}.note must be text`);
      return {
        terms: entry.terms.map((term) => searchWords(term).join(" ")),
        icons: entry.icons.map((name, j) => known(name, `${at}.icons[${j}]`)),
        note: entry.note?.trim() ?? "",
      };
    }),
  };
}

/** The pack's icon aliases, or empty lists when it has none. A malformed file is an error. */
export function loadIconAliases(pack) {
  const file = path.join(pack.dir, ICON_ALIASES_FILE);
  if (!existsSync(file)) return { products: [], aliases: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw aliasError(`is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return normalizeIconAliases(raw, listIcons(pack));
}

/** Every icon in the pack's `assets/icons/<set>/` folders, UI glyphs first. */
export function listIcons(pack) {
  const out = [];
  for (const set of ICON_SETS) {
    const dir = path.join(pack.dir, "assets", "icons", set);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (file.endsWith(".svg")) out.push({ name: file.slice(0, -4), set, file: path.join(dir, file) });
    }
  }
  return out;
}

/**
 * Icons for a query: first those of every alias whose words the query names (or that names every
 * word of the query: "serving" finds "model serving"), each with the alias's note, then the icons
 * whose name contains every word of the query, case-insensitively. Each icon appears once.
 * @param {any} pack
 * @param {string} [query]
 * @returns {Array<{ name: string, set: string, file: string, alias?: string, note?: string }>}
 */
export function searchIcons(pack, query = "") {
  const words = searchWords(query);
  const icons = listIcons(pack);
  const byName = new Map(icons.map((icon) => [icon.name, icon]));
  const out = new Map();
  if (words.length) {
    for (const alias of loadIconAliases(pack).aliases) {
      const term = alias.terms.find((candidate) => {
        const termWords = candidate.split(" ");
        return words.every((word) => termWords.includes(word)) || termWords.every((word) => words.includes(word));
      });
      if (!term) continue;
      for (const name of alias.icons) {
        if (out.has(name)) continue;
        out.set(name, { ...byName.get(name), alias: term, ...(alias.note ? { note: alias.note } : {}) });
      }
    }
  }
  for (const icon of icons) {
    const name = icon.name.toLowerCase();
    if (!out.has(icon.name) && words.every((word) => name.includes(word))) out.set(icon.name, icon);
  }
  return [...out.values()];
}

/**
 * The icon as inline SVG ready to paste into a slide: `class="icon"` so it sizes at 1em, and
 * `aria-hidden` because an icon always sits beside a text label.
 */
export function iconSnippet(pack, name) {
  const icon = listIcons(pack).find((entry) => entry.name === name || entry.name.toLowerCase() === name.toLowerCase());
  if (!icon) {
    throw new AxiError(`The ${pack.name} pack has no icon named ${name}`, "NOT_FOUND", [
      `Run \`${DECK_COMMAND} icons <words>\` to search the pack's icons`,
    ]);
  }
  const svg = readFileSync(icon.file, "utf8").trim();
  return svg.replace(/<svg\b([^>]*)>/i, (tag, attributes) => {
    const withoutClass = attributes.replace(/\sclass="[^"]*"/i, "");
    return `<svg class="icon"${withoutClass} aria-hidden="true">`;
  });
}
