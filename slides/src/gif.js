// A small GIF89a writer with no dependency, for recording a slide's animation (record.js) into a
// GIF that PowerPoint and Google Slides play. Every frame shares one palette of at most 255
// colours (median cut over a 15-bit histogram of every frame), the first frame is whole and each
// later one is only the rectangle that changed, with the pixels inside it that did not change left
// transparent so they compress to almost nothing, and a frame that changes nothing adds its time to
// the frame before. The file loops forever (NETSCAPE2.0). There is no dithering: slides are flat
// colour and text, which dithering would speckle and grow.
//
// decodeGif reads back what encodeGif writes (one global palette, no interlace), for the tests.
import { changedRegion } from "./png.js";

/** @typedef {import("./png.js").RgbImage} RgbImage */

const TRANSPARENT = 255;
const MAX_COLOURS = 255;
const MIN_CODE_SIZE = 8;

/** The 15-bit histogram key of a colour: 5 bits per channel. */
const keyOf = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

/** Counts and colour sums per histogram key, over a region of an image. */
function addToHistogram(histogram, image, region) {
  const { counts, sums } = histogram;
  for (let y = region.y; y < region.y + region.height; y++) {
    let at = (y * image.width + region.x) * 3;
    for (let x = 0; x < region.width; x++, at += 3) {
      const r = image.pixels[at];
      const g = image.pixels[at + 1];
      const b = image.pixels[at + 2];
      const key = keyOf(r, g, b);
      counts[key] += 1;
      sums[key * 3] += r;
      sums[key * 3 + 1] += g;
      sums[key * 3 + 2] += b;
    }
  }
}

/**
 * Median cut: split the histogram's colours into at most `max` boxes, each box's colour the
 * average of the pixels in it.
 * @returns {number[][]} [r, g, b] per palette entry
 */
function medianCut({ counts, sums }, max) {
  const entries = [];
  for (let key = 0; key < counts.length; key++) {
    const n = counts[key];
    if (n) entries.push({ n, rgb: [sums[key * 3] / n, sums[key * 3 + 1] / n, sums[key * 3 + 2] / n] });
  }
  const spread = (box) => {
    let widest = 0;
    let channel = 0;
    for (let c = 0; c < 3; c++) {
      let low = 255;
      let high = 0;
      for (const entry of box) {
        low = Math.min(low, entry.rgb[c]);
        high = Math.max(high, entry.rgb[c]);
      }
      if (high - low > widest) [widest, channel] = [high - low, c];
    }
    return { widest, channel };
  };
  let boxes = [entries];
  while (boxes.length < max) {
    // Split the box whose colours are furthest apart, weighted a little by how much it covers, so
    // the antialiased edges of text get shades as well as the big flat fills.
    let pick = -1;
    let best = 0;
    boxes.forEach((box, i) => {
      if (box.length < 2) return;
      const pixels = box.reduce((sum, entry) => sum + entry.n, 0);
      const score = spread(box).widest * Math.sqrt(pixels);
      if (score > best) [best, pick] = [score, i];
    });
    if (pick < 0) break;
    const box = boxes[pick];
    const { channel } = spread(box);
    box.sort((a, b) => a.rgb[channel] - b.rgb[channel]);
    const half = box.reduce((sum, entry) => sum + entry.n, 0) / 2;
    let seen = 0;
    let cut = 1;
    for (let i = 0; i < box.length - 1; i++) {
      seen += box[i].n;
      cut = i + 1;
      if (seen >= half) break;
    }
    boxes = [...boxes.slice(0, pick), box.slice(0, cut), box.slice(cut), ...boxes.slice(pick + 1)];
  }
  return boxes.map((box) => {
    const n = box.reduce((sum, entry) => sum + entry.n, 0);
    return [0, 1, 2].map((c) => Math.round(box.reduce((sum, entry) => sum + entry.rgb[c] * entry.n, 0) / n));
  });
}

/** Palette index per histogram key, nearest colour first time it is asked for. */
function indexer(palette, { counts, sums }) {
  const cache = new Int16Array(32768).fill(-1);
  return (key) => {
    const known = cache[key];
    if (known >= 0) return known;
    const n = counts[key];
    // A key no frame counted (never asked for in practice) is matched by its bucket's centre.
    const rgb = n
      ? [sums[key * 3] / n, sums[key * 3 + 1] / n, sums[key * 3 + 2] / n]
      : [((key >> 10) << 3) + 4, (((key >> 5) & 31) << 3) + 4, ((key & 31) << 3) + 4];
    let best = 0;
    let nearest = Infinity;
    palette.forEach((colour, i) => {
      const d = (colour[0] - rgb[0]) ** 2 + (colour[1] - rgb[1]) ** 2 + (colour[2] - rgb[2]) ** 2;
      if (d < nearest) [nearest, best] = [d, i];
    });
    cache[key] = best;
    return best;
  };
}

/** GIF's LZW (variable code size from 9 to 12 bits, a clear code when the table is full). */
function lzw(indices) {
  const clear = 1 << MIN_CODE_SIZE;
  const end = clear + 1;
  const codes = new Int16Array(4096 * 256);
  const stamps = new Int32Array(4096 * 256);
  let generation = 1;
  let size = MIN_CODE_SIZE + 1;
  let next = end + 1;
  const out = [];
  let bits = 0;
  let count = 0;
  const emit = (code) => {
    bits |= code << count;
    count += size;
    while (count >= 8) {
      out.push(bits & 0xff);
      bits >>>= 8;
      count -= 8;
    }
  };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const slot = (prefix << 8) | k;
    if (stamps[slot] === generation) {
      prefix = codes[slot];
      continue;
    }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      generation += 1;
      size = MIN_CODE_SIZE + 1;
      next = end + 1;
    } else {
      if (next >= 1 << size) size += 1;
      codes[slot] = next++;
      stamps[slot] = generation;
    }
    prefix = k;
  }
  emit(prefix);
  emit(end);
  if (count > 0) out.push(bits & 0xff);
  return Buffer.from(out);
}

/** Data in GIF sub-blocks of at most 255 bytes, ended by an empty block. */
function subBlocks(data) {
  const parts = [];
  for (let at = 0; at < data.length; at += 255) {
    const piece = data.subarray(at, at + 255);
    parts.push(Buffer.from([piece.length]), piece);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

const u16 = (value) => Buffer.from([value & 0xff, (value >> 8) & 0xff]);

/**
 * Encode RGB frames, all the same size, as one looping GIF.
 * @param {Array<{ image: RgbImage, delayMs: number }>} frames shown in order, each for its delayMs
 * @returns {Buffer}
 */
export function encodeGif(frames) {
  if (frames.length === 0) throw new Error("no frames");
  const { width, height } = frames[0].image;
  if (frames.some(({ image }) => image.width !== width || image.height !== height)) {
    throw new Error("every frame must be the same size");
  }

  // What changed from frame to frame, and the histogram of everything ever shown.
  const histogram = { counts: new Uint32Array(32768), sums: new Float64Array(32768 * 3) };
  const whole = { x: 0, y: 0, width, height };
  /** @type {Array<{ image: RgbImage, region: { x: number, y: number, width: number, height: number } | null, delayMs: number }>} */
  const changes = [];
  let shown = frames[0].image;
  frames.forEach(({ image, delayMs }, i) => {
    const region = i === 0 ? whole : changedRegion(shown, image);
    if (region) {
      addToHistogram(histogram, image, region);
      shown = image;
    }
    changes.push({ image, region, delayMs });
  });
  const palette = medianCut(histogram, MAX_COLOURS);
  const indexOf = indexer(palette, histogram);

  // Each change as palette indices, unchanged pixels transparent; a change that maps to the same
  // indices as what is already shown adds its time to the frame before.
  const canvas = new Uint8Array(width * height);
  /** @type {Array<{ x: number, y: number, w: number, h: number, indices: Uint8Array, startMs: number, endMs: number }>} */
  const kept = [];
  let clock = 0;
  for (const { image, region, delayMs } of changes) {
    const startMs = clock;
    clock += delayMs;
    if (!region) {
      kept[kept.length - 1].endMs = clock;
      continue;
    }
    const indices = new Uint8Array(region.width * region.height);
    let any = kept.length === 0;
    for (let y = 0; y < region.height; y++) {
      for (let x = 0; x < region.width; x++) {
        const at = (region.y + y) * width + region.x + x;
        const p = at * 3;
        const index = indexOf(keyOf(image.pixels[p], image.pixels[p + 1], image.pixels[p + 2]));
        if (kept.length && index === canvas[at]) indices[y * region.width + x] = TRANSPARENT;
        else {
          indices[y * region.width + x] = index;
          canvas[at] = index;
          any = true;
        }
      }
    }
    if (!any) {
      kept[kept.length - 1].endMs = clock;
      continue;
    }
    kept.push({ x: region.x, y: region.y, w: region.width, h: region.height, indices, startMs, endMs: clock });
  }

  const table = Buffer.alloc(256 * 3);
  palette.forEach((colour, i) => table.set(colour, i * 3));
  const parts = [
    Buffer.from("GIF89a", "latin1"),
    u16(width),
    u16(height),
    Buffer.from([0xf7, 0, 0]), // a global table of 256 colours, 8 bits per channel
    table,
    Buffer.from([0x21, 0xff, 0x0b]),
    Buffer.from("NETSCAPE2.0", "latin1"),
    Buffer.from([3, 1, 0, 0, 0]), // loop forever
  ];
  kept.forEach((frame, i) => {
    // Delays are centiseconds; rounding the running time keeps the total true.
    const delay = Math.max(0, Math.round(frame.endMs / 10) - Math.round(frame.startMs / 10));
    const transparent = i > 0 ? 1 : 0;
    // Dispose 1 (leave it): the next frame draws over this one.
    parts.push(Buffer.from([0x21, 0xf9, 4, (1 << 2) | transparent]), u16(delay), Buffer.from([TRANSPARENT, 0]));
    parts.push(Buffer.from([0x2c]), u16(frame.x), u16(frame.y), u16(frame.w), u16(frame.h), Buffer.from([0]));
    parts.push(Buffer.from([MIN_CODE_SIZE]), subBlocks(lzw(frame.indices)));
  });
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** LZW-decode one frame's data to `length` palette indices. */
function unlzw(data, minCodeSize, length) {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const prefix = new Int16Array(4096);
  const suffix = new Uint8Array(4096);
  const first = new Uint8Array(4096);
  for (let i = 0; i < clear; i++) suffix[i] = first[i] = i;
  const out = new Uint8Array(length);
  const stack = new Uint8Array(4096);
  let size = minCodeSize + 1;
  let next = end + 1;
  let previous = -1;
  let written = 0;
  let bits = 0;
  let count = 0;
  let at = 0;
  while (written < length) {
    while (count < size && at < data.length) {
      bits |= data[at++] << count;
      count += 8;
    }
    if (count < size) break;
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    count -= size;
    if (code === clear) {
      size = minCodeSize + 1;
      next = end + 1;
      previous = -1;
      continue;
    }
    if (code === end) break;
    let walk = code;
    let depth = 0;
    if (code >= next) {
      // The code being defined right now: the previous string plus its own first index.
      stack[depth++] = first[previous];
      walk = previous;
    }
    while (walk >= clear) {
      stack[depth++] = suffix[walk];
      walk = prefix[walk];
    }
    stack[depth++] = walk;
    while (depth > 0 && written < length) out[written++] = stack[--depth];
    if (previous >= 0 && next < 4096) {
      prefix[next] = previous;
      suffix[next] = code >= next ? first[previous] : first[code];
      first[next] = first[previous];
      next += 1;
      if (next >= 1 << size && size < 12) size += 1;
    }
    previous = code;
  }
  return out;
}

/**
 * Read a GIF written by encodeGif: its size, loop count, palette, frames and what the screen shows
 * after each frame (RGB).
 * @param {Buffer} gif
 */
export function decodeGif(gif) {
  if (gif.toString("latin1", 0, 6) !== "GIF89a") throw new Error("not a GIF89a");
  const width = gif.readUInt16LE(6);
  const height = gif.readUInt16LE(8);
  const packed = gif[10];
  let at = 13;
  /** @type {number[][]} */
  const palette = [];
  if (packed & 0x80) {
    const entries = 1 << ((packed & 7) + 1);
    for (let i = 0; i < entries; i++) palette.push([gif[at + i * 3], gif[at + i * 3 + 1], gif[at + i * 3 + 2]]);
    at += entries * 3;
  }
  const readBlocks = () => {
    const parts = [];
    while (gif[at] !== 0) {
      parts.push(gif.subarray(at + 1, at + 1 + gif[at]));
      at += 1 + gif[at];
    }
    at += 1;
    return Buffer.concat(parts);
  };
  let loop = null;
  let control = { delayCs: 0, transparent: -1, disposal: 0 };
  const frames = [];
  const composites = [];
  const screen = Buffer.alloc(width * height * 3);
  while (at < gif.length) {
    const kind = gif[at++];
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = gif[at++];
      const body = readBlocks();
      if (label === 0xf9) {
        control = {
          disposal: (body[0] >> 2) & 7,
          delayCs: body.readUInt16LE(1),
          transparent: body[0] & 1 ? body[3] : -1,
        };
      } else if (label === 0xff && body.toString("latin1", 0, 11) === "NETSCAPE2.0") {
        loop = body.readUInt16LE(12);
      }
      continue;
    }
    if (kind !== 0x2c) throw new Error(`unexpected block 0x${kind.toString(16)}`);
    const x = gif.readUInt16LE(at);
    const y = gif.readUInt16LE(at + 2);
    const w = gif.readUInt16LE(at + 4);
    const h = gif.readUInt16LE(at + 6);
    at += 9;
    const minCodeSize = gif[at++];
    const indices = unlzw(readBlocks(), minCodeSize, w * h);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const index = indices[row * w + col];
        if (index === control.transparent) continue;
        screen.set(palette[index], ((y + row) * width + x + col) * 3);
      }
    }
    frames.push({ x, y, w, h, ...control });
    composites.push(Buffer.from(screen));
    control = { delayCs: 0, transparent: -1, disposal: 0 };
  }
  return { width, height, loop, palette, frames, composites };
}
