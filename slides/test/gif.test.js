// The GIF writer, read back by a small decoder here: the file is a looping GIF89a, every frame
// composites back to the image it came from, unchanged frames fold into the one before, and a
// later frame stores only the rectangle that changed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeGif, encodeGif } from "../src/gif.js";

/** A solid RGB image with optional filled rectangles. */
function image(width, height, background, rects = []) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) pixels.set(background, i * 3);
  for (const { x, y, w, h, rgb } of rects) {
    for (let row = y; row < y + h; row++)
      for (let col = x; col < x + w; col++) pixels.set(rgb, (row * width + col) * 3);
  }
  return { width, height, pixels };
}

const WHITE = [255, 255, 255];
const LAVA = [255, 54, 33];
const NAVY = [27, 49, 57];

test("encodeGif writes a looping GIF89a whose frames composite back to their images", () => {
  const frames = [
    image(40, 30, WHITE),
    image(40, 30, WHITE, [{ x: 4, y: 4, w: 10, h: 8, rgb: LAVA }]),
    image(40, 30, WHITE, [
      { x: 4, y: 4, w: 10, h: 8, rgb: LAVA },
      { x: 20, y: 10, w: 12, h: 12, rgb: NAVY },
    ]),
  ];
  const gif = encodeGif(frames.map((frame) => ({ image: frame, delayMs: 500 })));
  assert.equal(gif.subarray(0, 6).toString("latin1"), "GIF89a");
  const decoded = decodeGif(gif);
  assert.equal(decoded.width, 40);
  assert.equal(decoded.height, 30);
  assert.equal(decoded.loop, 0, "NETSCAPE2.0 loops forever");
  assert.equal(decoded.frames.length, 3);
  assert.deepEqual(
    decoded.frames.map((frame) => frame.delayCs),
    [50, 50, 50],
  );
  decoded.composites.forEach((pixels, i) => assert.ok(pixels.equals(frames[i].pixels), `frame ${i}`));
  assert.equal(gif[gif.length - 1], 0x3b, "the trailer ends the file");
});

test("a frame that changes nothing adds its time to the one before, and a change stores only its rectangle", () => {
  const a = image(32, 32, WHITE);
  const b = image(32, 32, WHITE, [{ x: 30, y: 2, w: 1, h: 1, rgb: NAVY }]);
  const decoded = decodeGif(
    encodeGif([
      { image: a, delayMs: 300 },
      { image: a, delayMs: 200 },
      { image: b, delayMs: 100 },
    ]),
  );
  assert.equal(decoded.frames.length, 2);
  assert.equal(decoded.frames[0].delayCs, 50);
  assert.deepEqual([decoded.frames[1].x, decoded.frames[1].y, decoded.frames[1].w, decoded.frames[1].h], [30, 2, 1, 1]);
  assert.ok(decoded.composites[1].equals(b.pixels));
});

test("delays are centiseconds that add up to the frames' own time, with no drift", () => {
  const frames = [0, 1, 2, 3, 4, 5].map((i) => ({
    image: image(8, 8, WHITE, [{ x: i, y: 0, w: 1, h: 1, rgb: NAVY }]),
    delayMs: 1000 / 30,
  }));
  const delays = decodeGif(encodeGif(frames)).frames.map((frame) => frame.delayCs);
  assert.equal(
    delays.reduce((sum, cs) => sum + cs, 0),
    20,
    "six frames at 30 fps are 200 ms",
  );
  assert.ok(
    delays.every((cs) => cs === 3 || cs === 4),
    delays.join(","),
  );
});

test("a picture with thousands of colours shares one palette of at most 256, close to every colour", () => {
  const width = 64;
  const height = 64;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.set([x * 4, y * 4, (x + y) * 2], (y * width + x) * 3);
  }
  const decoded = decodeGif(encodeGif([{ image: { width, height, pixels }, delayMs: 100 }]));
  assert.ok(decoded.palette.length <= 256);
  let worst = 0;
  for (let i = 0; i < pixels.length; i++) worst = Math.max(worst, Math.abs(pixels[i] - decoded.composites[0][i]));
  assert.ok(worst <= 24, `the farthest channel is ${worst} away`);
});

test("a busy frame fills the code table many times over and still decodes exactly", () => {
  const width = 300;
  const height = 300;
  const colours = Array.from({ length: 200 }, (_, i) => [(i % 8) * 32, ((i >> 3) % 8) * 32, (i >> 6) * 32]);
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 7;
  for (let i = 0; i < width * height; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    pixels.set(colours[seed % colours.length], i * 3);
  }
  const decoded = decodeGif(encodeGif([{ image: { width, height, pixels }, delayMs: 100 }]));
  assert.ok(decoded.composites[0].equals(pixels));
});
