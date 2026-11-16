// The PNG basics the GIF writer and the screenshot pipeline share (slides/src/png.js): an RGB
// image round-trips, Chrome's RGBA screenshots decode through every row filter, and the changed
// region is the smallest rectangle two frames differ in.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as zlib from "node:zlib";

import { changedRegion, decodePng, encodePng } from "../src/png.js";

/** A solid RGB image, `width` by `height`, with one optional different pixel. */
function image(width, height, [r, g, b], dot) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) pixels.set([r, g, b], i * 3);
  if (dot) pixels.set(dot.rgb, (dot.y * width + dot.x) * 3);
  return { width, height, pixels };
}

/** Every chunk of a PNG file as { type, data }, checking each CRC on the way. */
function chunks(png) {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "PNG signature");
  const found = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), zlib.crc32(png.subarray(at + 4, at + 8 + length)), `${type} CRC`);
    found.push({ type, data });
    at += 12 + length;
  }
  return found;
}

test("encodePng and decodePng round-trip an RGB image", () => {
  const original = image(5, 3, [10, 20, 30], { x: 4, y: 2, rgb: [200, 100, 50] });
  const png = encodePng(original);
  assert.deepEqual(
    chunks(png).map((entry) => entry.type),
    ["IHDR", "IDAT", "IEND"],
    "a plain PNG, every CRC right",
  );
  const decoded = decodePng(png);
  assert.equal(decoded.width, 5);
  assert.equal(decoded.height, 3);
  assert.deepEqual(decoded.pixels, original.pixels);
});

test("decodePng reads RGBA screenshots as RGB and undoes every row filter", () => {
  const width = 4;
  const height = 5;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([i * 3, i * 5, i * 7, 255], i * 4);
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    const prev = y ? rgba.subarray((y - 1) * width * 4, y * width * 4) : Buffer.alloc(width * 4);
    const filter = y % 5; // 0 none, 1 sub, 2 up, 3 average, 4 paeth
    const out = Buffer.alloc(row.length);
    for (let x = 0; x < row.length; x++) {
      const a = x >= 4 ? row[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predictor = [0, a, b, Math.floor((a + b) / 2), paeth][filter];
      out[x] = (row[x] - predictor) & 0xff;
    }
    rows.push(Buffer.from([filter]), out);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const decoded = decodePng(png);
  for (let i = 0; i < width * height; i++) {
    assert.deepEqual([...decoded.pixels.subarray(i * 3, i * 3 + 3)], [i * 3, i * 5, i * 7], `pixel ${i}`);
  }
});

test("changedRegion is the smallest rectangle two frames differ in, or null when they match", () => {
  const before = image(6, 4, [255, 255, 255]);
  const after = image(6, 4, [255, 255, 255], { x: 4, y: 1, rgb: [0, 0, 0] });
  assert.equal(changedRegion(before, before), null);
  assert.deepEqual(changedRegion(before, after), { x: 4, y: 1, width: 1, height: 1 });
});
