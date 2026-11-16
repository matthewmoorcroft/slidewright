// PNG basics with no dependency beyond node:zlib: decode Chrome's screenshots (8-bit RGB or RGBA)
// to RGB pixels, encode RGB pixels as a PNG, and find the rectangle two frames differ in, which
// the GIF writer (gif.js) stores frame by frame.
import * as zlib from "node:zlib";

export const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/**
 * @typedef {{ width: number, height: number, pixels: Buffer }} RgbImage 8-bit RGB, row-major
 */

/** One PNG chunk: length, type, data and CRC. */
export function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** The IHDR of an 8-bit RGB image. */
export function ihdr(width, height) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data.set([8, 2, 0, 0, 0], 8);
  return chunk("IHDR", data);
}

/** Deflated scanlines of an RGB region, each row with filter 1 (sub), which suits screenshots. */
export function deflateRegion(image, x, y, width, height) {
  const stride = width * 3;
  const out = Buffer.alloc(height * (stride + 1));
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * image.width + x) * 3;
    const src = image.pixels.subarray(start, start + stride);
    const at = row * (stride + 1);
    out[at] = 1;
    for (let i = 0; i < stride; i++) out[at + 1 + i] = (src[i] - (i >= 3 ? src[i - 3] : 0)) & 0xff;
  }
  return zlib.deflateSync(out, { level: 9 });
}

/**
 * Encode an RGB image as a plain PNG.
 * @param {RgbImage} image
 * @returns {Buffer}
 */
export function encodePng(image) {
  return Buffer.concat([
    SIGNATURE,
    ihdr(image.width, image.height),
    chunk("IDAT", deflateRegion(image, 0, 0, image.width, image.height)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Decode an 8-bit, non-interlaced RGB or RGBA PNG to RGB pixels (alpha is dropped).
 * @param {Buffer} png
 * @returns {RgbImage}
 */
export function decodePng(png) {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, colour, , , interlace] = data.subarray(8, 13);
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) {
        throw new Error(`unsupported PNG: bit depth ${depth}, colour type ${colour}, interlace ${interlace}`);
      }
      channels = colour === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const current = Buffer.alloc(stride);
  const previous = Buffer.alloc(stride);
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at];
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? current[i - channels] : 0;
      const b = previous[i];
      const c = i >= channels ? previous[i - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      current[i] = (raw[at + 1 + i] + predictor) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      pixels.set(current.subarray(x * channels, x * channels + 3), (y * width + x) * 3);
    }
    current.copy(previous);
  }
  return { width, height, pixels };
}

/** The smallest rectangle where two same-size images differ, or null when they are identical. */
export function changedRegion(before, after) {
  const { width, height } = after;
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 3;
    for (let x = 0; x < width; x++) {
      const i = row + x * 3;
      if (
        before.pixels[i] !== after.pixels[i] ||
        before.pixels[i + 1] !== after.pixels[i + 1] ||
        before.pixels[i + 2] !== after.pixels[i + 2]
      ) {
        if (top < 0) top = y;
        bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  if (top < 0) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}
