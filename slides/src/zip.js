// A small ZIP writer and reader for design-pack export and import, so a pack travels as one file
// with no extra dependency. It covers what a pack needs: stored and deflated entries, no
// encryption, no ZIP64 (a pack stays far below 4 GB and 65,535 entries).
//
// The reader treats the archive as untrusted: it refuses unsafe names, symlinks, encrypted or
// ZIP64 entries and unknown compression, and it bounds every entry and the total by the sizes it
// is given, checking the inflated bytes rather than trusting the sizes the archive declares.
import * as zlib from "node:zlib";

import { AxiError } from "axi-sdk-js";

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const STORED = 0;
const DEFLATED = 8;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as ZIP uses it; zlib's own when this Node has it (22.2 and later). */
export function crc32(buffer) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buffer) >>> 0;
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * A ZIP archive of `entries`, in the order given. Text and markup compress; entries that do not
 * shrink are stored.
 * @param {{ name: string, data: Buffer, mtime?: Date }[]} entries
 */
export function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const method = deflated.length < data.length ? DEFLATED : STORED;
    const body = method === DEFLATED ? deflated : data;
    const crc = crc32(data);
    const { time, date } = dosTime(entry.mtime ?? new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_HEADER, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below is meaningful
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function bad(message) {
  return new AxiError(`Not a usable ZIP archive: ${message}`, "VALIDATION_ERROR");
}

function unsafeName(name) {
  if (name.includes("\\")) return "backslash separator";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return "control character";
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return "absolute path";
  const segments = name.replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return "path escape";
  return null;
}

/**
 * The files in a ZIP archive, as `{ name, data }`. Folders are skipped.
 * @param {Buffer} buffer
 * @param {{ maxEntryBytes?: number, maxTotalBytes?: number, maxEntries?: number }} [limits]
 */
export function readZip(
  buffer,
  { maxEntryBytes = 100 * 1024 * 1024, maxTotalBytes = 500 * 1024 * 1024, maxEntries = 20000 } = {},
) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw bad("too short");
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at--) {
    if (buffer.readUInt32LE(at) === END_OF_CENTRAL) {
      end = at;
      break;
    }
  }
  if (end === -1) throw bad("no end of central directory");
  const count = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralOffset = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || centralOffset === 0xffffffff) throw bad("ZIP64 archives are not supported");
  if (count > maxEntries) throw bad(`more than ${maxEntries} entries`);
  if (centralOffset + centralSize > end) throw bad("central directory out of range");

  const files = [];
  const names = new Set();
  let total = 0;
  let at = centralOffset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || buffer.readUInt32LE(at) !== CENTRAL_HEADER) throw bad("broken central directory");
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const madeBy = buffer.readUInt16LE(at + 4) >> 8;
    const mode = buffer.readUInt32LE(at + 38) >>> 16;
    const localOffset = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/")) continue;
    const reason = unsafeName(name);
    if (reason) throw bad(`${JSON.stringify(name)}: ${reason}`);
    if (flags & ENCRYPTED_FLAG) throw bad(`${name} is encrypted`);
    if (madeBy === 3 && (mode & S_IFMT) === S_IFLNK) throw bad(`${name} is a symlink`);
    if (method !== STORED && method !== DEFLATED) throw bad(`${name} uses an unsupported compression method`);
    if (size === 0xffffffff || compressedSize === 0xffffffff) throw bad("ZIP64 entries are not supported");
    if (size > maxEntryBytes) throw bad(`${name} is larger than the ${maxEntryBytes} byte entry limit`);
    if (names.has(name)) throw bad(`${name} appears twice`);
    names.add(name);

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_HEADER) {
      throw bad(`${name} has no local header`);
    }
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (dataStart + compressedSize > buffer.length) throw bad(`${name} runs past the end of the archive`);
    const body = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    try {
      data = method === STORED ? Buffer.from(body) : zlib.inflateRawSync(body, { maxOutputLength: maxEntryBytes });
    } catch (error) {
      throw bad(`${name} does not inflate (${error instanceof Error ? error.message : String(error)})`);
    }
    if (data.length !== size || crc32(data) !== crc) throw bad(`${name} is corrupt`);
    total += data.length;
    if (total > maxTotalBytes) throw bad(`larger than the ${maxTotalBytes} byte limit once unpacked`);
    files.push({ name, data });
  }
  return files;
}
