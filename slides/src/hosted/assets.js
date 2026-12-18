// The local app's own page files that the hosting app serves unchanged: the review chrome's script
// and styles, and the library's styles, so a hosted deck looks and behaves like a local one.
//
// A bundled hosting app has no source tree beside it, so each file is looked for in the folder the
// app was told (`assetsDir`), next to the running file (where `dist/` keeps them), and last in the
// source tree. The build step of a bundled app must put the three files in one of the first two.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @type {Record<string, { type: string, source: string }>} */
export const ASSETS = {
  "chrome.css": { type: "text/css; charset=utf-8", source: "../../../src/chrome.css" },
  "chrome-client.js": { type: "text/javascript; charset=utf-8", source: "../../../src/chrome-client.js" },
  "library.css": { type: "text/css; charset=utf-8", source: "../library.css" },
};

const here = path.dirname(fileURLToPath(import.meta.url));

/** @param {{ assetsDir?: string }} [options] */
export function createAssets({ assetsDir } = {}) {
  /** @type {Map<string, Buffer>} */
  const kept = new Map();
  return {
    /** The file's bytes and type, or null when it is not one of the served assets or is nowhere to be found. */
    async read(name) {
      const asset = Object.hasOwn(ASSETS, name) ? ASSETS[name] : null;
      if (!asset) return null;
      if (!kept.has(name)) {
        const places = [
          ...(assetsDir ? [path.join(assetsDir, name)] : []),
          path.join(here, name),
          path.join(here, asset.source),
        ];
        for (const place of places) {
          try {
            kept.set(name, await readFile(place));
            break;
          } catch {
            // Try the next place.
          }
        }
      }
      const bytes = kept.get(name);
      return bytes ? { bytes, type: asset.type } : null;
    },
  };
}
