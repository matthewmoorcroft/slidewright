import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

import { AxiError } from "axi-sdk-js";

import { DECK_COMMAND } from "./identity.js";

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

export function mimeForExt(ext) {
  return MIME[ext.toLowerCase()] || "application/octet-stream";
}

/** Build a self-contained <img> tag from raw bytes so a captured diagram travels inside the deck. */
export function dataUriImg(bytes, mime, alt = "diagram") {
  const b64 = Buffer.from(bytes).toString("base64");
  return `<img src="data:${mime};base64,${b64}" alt="${alt}" style="max-width:100%;max-height:100%">`;
}

async function loadBytes(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new AxiError(`embed-image: fetch failed (${res.status}) for ${source}`, "FETCH_ERROR");
    const mime =
      res.headers.get("content-type")?.split(";")[0]?.trim() || mimeForExt(extname(new URL(source).pathname));
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
  }
  const abs = resolve(source);
  return { bytes: readFileSync(abs), mime: mimeForExt(extname(abs)) };
}

export async function runEmbedImage(args) {
  const source = args[0];
  if (!source) {
    throw new AxiError("embed-image needs a URL or file path", "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} embed-image <url|path> [alt]\``,
    ]);
  }
  const alt = args[1] || "diagram";
  const { bytes, mime } = await loadBytes(source);
  process.stderr.write(`embed-image: ${bytes.length} bytes, ${mime}\n`);
  return dataUriImg(bytes, mime, alt);
}
