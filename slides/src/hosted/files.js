// The file stores the hosted deck store writes to. The store never touches a platform directly: it
// is handed an object with these methods, so the platform's adapter (a cloud volume) lives
// outside the core and the core is tested against the two stores here.
//
// Beyond plain read, write, list and remove, a store offers a conditional write. A path has a tag
// that changes whenever its bytes do (a hash of them where the storage offers no ETag), `readTagged` returns it, and
// `writeIf(path, bytes, expected)` writes only while the path still has that tag, or does not
// exist when `expected` is null. A write that finds something else throws a PreconditionFailed:
// on storage with a real compare-and-set that is how a second instance running this code is
// refused instead of overwriting a deck. A cloud volume's Files API ignores If-Match and only
// creates a missing file atomically, so its adapter can promise that for new files alone; there
// the app runs as one instance, and a second copy or an older build (which writes the record
// unconditionally) must stop before the new one writes.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * @typedef {{
 *   read(path: string): Promise<Buffer | null>,
 *   write(path: string, bytes: Buffer): Promise<void>,
 *   list(path: string): Promise<string[]>,
 *   remove(path: string): Promise<void>,
 *   readTagged(path: string): Promise<{ bytes: Buffer, tag: string } | null>,
 *   writeIf(path: string, bytes: Buffer, expected: string | null): Promise<string>,
 * }} HostedFiles
 * A file store: `list` names the entries directly inside a folder (none when it is missing),
 * `remove` deletes a file, or a folder with everything in it (nothing happens when it is
 * missing), and `writeIf` returns the new tag.
 */

/** A conditional write found the path in another state than the writer expected. */
export class PreconditionFailed extends Error {
  /** @param {string} file */
  constructor(file) {
    super(`${file} is not in the state this write expected`);
    this.name = "PreconditionFailed";
    this.file = file;
  }
}

/** The methods a store must have; a store without the conditional pair is refused up front. */
export function assertHostedFiles(files) {
  const missing = ["read", "write", "list", "remove", "readTagged", "writeIf"].filter(
    (name) => typeof files?.[name] !== "function",
  );
  if (missing.length) {
    throw new TypeError(
      `The file store has no ${missing.join(", ")}; a conditional commit needs readTagged and writeIf`,
    );
  }
  return files;
}

const tagOf = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/** In-memory files, for tests and for a server with nothing to keep. */
export function memoryFiles() {
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {Map<string, number>} */
  const versions = new Map();
  let counter = 0;
  const put = (key, bytes) => {
    files.set(key, Buffer.from(bytes));
    versions.set(key, ++counter);
    return String(counter);
  };
  return {
    files,
    async read(path) {
      return files.has(path) ? Buffer.from(files.get(path)) : null;
    },
    async write(path, bytes) {
      put(path, bytes);
    },
    async readTagged(path) {
      return files.has(path) ? { bytes: Buffer.from(files.get(path)), tag: String(versions.get(path)) } : null;
    },
    async writeIf(path, bytes, expected) {
      const current = files.has(path) ? String(versions.get(path)) : null;
      if (current !== expected) throw new PreconditionFailed(path);
      return put(path, bytes);
    },
    async list(path) {
      const prefix = `${path.replace(/\/$/, "")}/`;
      const names = new Set();
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0]);
      }
      return [...names];
    },
    async remove(path) {
      for (const key of [...files.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) {
          files.delete(key);
          versions.delete(key);
        }
      }
    },
  };
}

/**
 * Files in a folder on this computer. A path's tag is a hash of its bytes. A conditional write
 * compares and replaces inside one process, one at a time, so it refuses a stale writer in the
 * same process; two processes on one folder are not protected, which takes the storage's own
 * conditional write, where it has one.
 * @param {string} root
 */
export function folderFiles(root) {
  const full = (file) => path.join(root, ...file.split("/"));
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  const exclusive = (work) => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };
  // A folder reads as no file, as in a store with only keys: the store walks folders by trying a read.
  const readBytes = (file) =>
    existsSync(full(file)) && statSync(full(file)).isFile() ? readFileSync(full(file)) : null;
  const writeBytes = (file, bytes) => {
    mkdirSync(path.dirname(full(file)), { recursive: true });
    const temp = `${full(file)}.tmp-${process.pid}`;
    writeFileSync(temp, bytes);
    renameSync(temp, full(file));
  };
  return {
    async read(file) {
      return readBytes(file);
    },
    write: async (file, bytes) => {
      await exclusive(async () => writeBytes(file, bytes));
    },
    async readTagged(file) {
      const bytes = readBytes(file);
      return bytes ? { bytes, tag: tagOf(bytes) } : null;
    },
    writeIf: (file, bytes, expected) =>
      exclusive(async () => {
        const current = readBytes(file);
        if ((current ? tagOf(current) : null) !== expected) throw new PreconditionFailed(file);
        writeBytes(file, bytes);
        return tagOf(bytes);
      }),
    async list(file) {
      return existsSync(full(file)) ? readdirSync(full(file)).filter((name) => !name.includes(".tmp-")) : [];
    },
    remove: async (file) => {
      await exclusive(async () => rmSync(full(file), { recursive: true, force: true }));
    },
  };
}
