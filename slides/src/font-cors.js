// Deck fonts in a sandboxed page. The review frame (`/artifact/*`) and the in-app presentation
// (`/present/*`) are sandboxed without allow-same-origin, so their documents have an opaque
// origin: @font-face loads arrive in CORS mode with `Origin: null` and fall back to the next font
// in the stack without an allow header. Only a browser font load of a font file from an opaque
// origin is allowed; every other origin, fetch mode and file type stays without CORS.
import path from "node:path";

const FONT_EXTENSIONS = new Set([".woff2", ".woff", ".ttf", ".otf"]);

/**
 * @param {import("express").Request} req
 * @param {string} file the resolved file the request serves
 */
export function isOpaqueOriginFontLoad(req, file) {
  return (
    req.headers.origin === "null" &&
    req.headers["sec-fetch-dest"] === "font" &&
    FONT_EXTENSIONS.has(path.extname(file).toLowerCase())
  );
}

/**
 * Sets the font-load CORS header when the request earns it. The answer depends on the Origin, so
 * the response varies on it either way.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {string} file
 */
export function allowOpaqueOriginFontLoad(req, res, file) {
  res.vary("Origin");
  if (isOpaqueOriginFontLoad(req, file)) res.setHeader("access-control-allow-origin", "null");
}
