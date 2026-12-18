// Export in the hosting app: the same exporter as the local Export button, run by the app's server
// with a headless Chrome beside it, so the hosted Edit page's Export menu returns PDF, PowerPoint
// and GIF files the way the local one does. Google Slides export is not offered here: it uploads
// with the person's own Google sign-in, which only their computer holds.
//
// An export is a job. The app answers a request that runs longer than about a minute with an
// error of its own, and a deck of many slides, or a GIF, can take longer, so a request starts a
// job and the page asks for it until it is done. Rules that hold for every job:
//   - A job is the caller's own: only the person who started it can read it or download its file.
//     Starting one needs only the right to read the deck, the same right that reads its files.
//   - Chrome is the heavy part, so the app runs one export at a time, lets a few wait, and lets
//     each person have one running or waiting. A request past that is refused at once.
//   - A job exports the version that was current when it started, written to a folder of its own
//     (the exporter reads a deck from a folder), and that folder goes with the job's file after
//     `keepMs`. Nothing is written back to the deck or its history.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import { AxiError } from "axi-sdk-js";

import { launchBrowser } from "../browser.js";
import { normalizeDeckConfig } from "../deck-config.js";
import { EXPORT_FORMATS, exportDeck } from "../export.js";
import { parseExportRequest } from "../export-routes.js";
import { steppedSlides } from "../motion.js";
import { movingSlides } from "../record.js";
import { displayTime } from "../snapshots.js";
import { assertDeckFilePath } from "./deck-store.js";

/** The formats this app builds. */
export const HOSTED_EXPORT_FORMATS = Object.freeze(["pdf", "pptx", "gif"]);

export const EXPORT_LIMITS = Object.freeze({
  /** Exports Chrome runs at once. */
  running: 1,
  /** Exports allowed to wait behind them, across every person. */
  waiting: 4,
  /** The longest one export may run before it is stopped. */
  runMs: 5 * 60_000,
  /** How long a finished export stays downloadable. */
  keepMs: 10 * 60_000,
  /** Finished exports kept at once, whoever made them. */
  keepJobs: 12,
});

const DECK_JSON = "deck.json";

/**
 * A deck keeps its scripts, and the local exporter loads it from file:// with file access between
 * files switched on (fonts need it). On a person's own computer that is their own deck in their own
 * browser; in the app anyone who can edit a deck could otherwise read the server's files or reach
 * its network from a script and draw what it read onto a slide. So every page a job opens may load
 * only the job's own deck folder, plus data: and blob: for what the page makes itself.
 * @param {string[]} roots folders the page may read, as the server names them and as the disk does
 */
export function allowedExportUrl(url, roots, { navigation = false } = {}) {
  if (/^(?:data|blob|about):/i.test(url)) return true;
  if (!url.startsWith("file:")) return false;
  let file;
  try {
    file = fileURLToPath(url);
  } catch {
    return false;
  }
  if (roots.some((root) => file === root || file.startsWith(root + path.sep))) return true;
  return navigation && isRecordingDocument(file);
}

/**
 * A GIF is recorded from a presenter page the exporter writes beside the deck, in a scratch folder
 * of its own (`record.js`). That page is the one document a job opens from outside the deck's
 * folder, and only as the page itself: a script in the deck can neither write there nor load it
 * as a frame or a resource.
 */
function isRecordingDocument(file) {
  const scratch = path.dirname(file);
  const parents = new Set([os.tmpdir(), realpathSync(os.tmpdir())]);
  return (
    path.basename(file) === "present.html" &&
    /^slidewright-record-/.test(path.basename(scratch)) &&
    parents.has(path.dirname(scratch))
  );
}

/**
 * Flags that cut a job's Chrome off from every network, loopback and address literals included:
 * all of its traffic goes to a proxy address that answers nothing. Request interception cannot do
 * this alone, since WebSocket handshakes (from a page or a worker) never pass through it.
 */
export const NO_NETWORK_ARGS = Object.freeze(["--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>"]);

/**
 * Launch the Chrome a hosted job renders with. A platform that ships its own Chrome passes its
 * `executablePath` and any flags it needs, and the `puppeteer` module that launches it (such as
 * puppeteer-core for @sparticuz/chromium); the no-network flags are always added.
 * @param {{ puppeteer?: any, executablePath?: string, args?: string[] }} [options]
 */
export function launchHostedBrowser({ puppeteer, executablePath, args = [] } = {}) {
  return launchBrowser({ puppeteer, executablePath, args: [...args, ...NO_NETWORK_ARGS] });
}

/** Every spelling of these folders, longest first, so a longer path is cleaned before its parent. */
function folderNames(...dirs) {
  const names = new Set(dirs);
  for (const dir of dirs) {
    try {
      names.add(realpathSync(dir));
    } catch {
      // The folder is already gone; only its given spelling can appear.
    }
  }
  return [...names].sort((a, b) => b.length - a.length);
}

/**
 * Hold every page the exporter opens on `browser` to `allowedExportUrl` before it loads anything,
 * and close any window a deck script opens, which would otherwise be a page nothing holds.
 * @param {any} browser
 * @param {string} deckDir
 */
export function confineBrowser(browser, deckDir) {
  const roots = [...new Set([deckDir, realpathSync(deckDir)])];
  const open = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await open(...args);
    await page.evaluateOnNewDocument(() => {
      globalThis.open = () => null;
    });
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const navigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
      if (allowedExportUrl(request.url(), roots, { navigation })) void request.continue().catch(() => {});
      else void request.abort("blockedbyclient").catch(() => {});
    });
    return page;
  };
  browser.on("targetcreated", (target) => {
    if (target.type() === "page" && target.opener()) {
      void target
        .page()
        .then((popup) => popup?.close())
        .catch(() => {});
    }
  });
}

/**
 * @param {{
 *   store: ReturnType<typeof import("./deck-store.js").createDeckStore>,
 *   launch?: () => Promise<any>,
 *   exportImpl?: typeof exportDeck,
 *   limits?: Partial<typeof EXPORT_LIMITS>,
 *   now?: () => number,
 *   tmpRoot?: string,
 * }} options `launch` starts the Chrome a job renders with; the default finds one on the
 *   machine, and a platform that ships its own passes `() => launchHostedBrowser({ executablePath })`,
 *   which keeps the Chrome off the network; a `launch` that does not is a hosted job with network.
 */
export function createHostedExporter({
  store,
  launch = () => launchHostedBrowser(),
  exportImpl = exportDeck,
  limits = {},
  now = Date.now,
  tmpRoot = os.tmpdir(),
}) {
  const cap = { ...EXPORT_LIMITS, ...limits };
  const root = mkdtempSync(path.join(tmpRoot, "slidewright-export-"));
  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {any[]} */
  const waiting = [];
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const sweepers = new Set();
  let running = 0;

  const downloadUrl = (deck, format, slide) =>
    `/api/deck-export/${encodeURIComponent(deck)}/download/${format}${format === "gif" ? `?slide=${slide}` : ""}`;

  function sweep() {
    const t = now();
    const done = [...jobs.values()].filter((job) => job.state === "done" || job.state === "failed");
    // Oldest first, so the newest exports are the ones that survive the cap.
    done.sort((a, b) => a.finishedAt - b.finishedAt);
    const over = Math.max(0, done.length - cap.keepJobs);
    done.forEach((job, i) => {
      if (i < over || t - job.finishedAt >= cap.keepMs) {
        rmSync(job.dir, { recursive: true, force: true });
        jobs.delete(job.id);
      }
    });
  }

  /** Write the deck's current version into `dir`; a version that changes while it is read is read again. */
  async function materialize(caller, id, dir) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const manifest = store.manifest(caller, id);
      for (const file of manifest.files) {
        const clean = assertDeckFilePath(file.path);
        const target = path.join(dir, clean);
        if (path.relative(dir, target).startsWith("..")) throw new AxiError("No such file", "NOT_FOUND");
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, await store.readFile(caller, id, clean));
      }
      if (store.manifest(caller, id).version === manifest.version) return manifest.version;
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
    throw new AxiError("The deck kept changing while it was read; try again", "CONFLICT");
  }

  async function run(job) {
    const deckDir = path.join(job.dir, "deck");
    mkdirSync(deckDir, { recursive: true });
    let browser = null;
    let timer;
    let outcome;
    try {
      job.version = await materialize(job.caller, job.deck, deckDir);
      browser = await launch();
      confineBrowser(browser, deckDir);
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new AxiError("The export took too long and was stopped", "TIMEOUT")),
          cap.runMs,
        );
      });
      const result = await Promise.race([exportImpl(deckDir, { ...job.options, browser }), timeout]);
      const name = path.basename(result.file);
      // The file moves out of the deck's folder so nothing the exporter wrote beside it is served.
      job.file = path.join(job.dir, name);
      await copyFile(result.file, job.file);
      job.name = name;
      job.bytes = statSync(job.file).size;
      const rest = { ...result };
      delete rest.file;
      delete rest.history_note;
      job.result = {
        ...rest,
        name,
        version: job.version,
        download: downloadUrl(job.deck, job.format, job.slide),
      };
      outcome = "done";
    } catch (error) {
      outcome = "failed";
      job.error = {
        message: error instanceof Error ? error.message : String(error),
        help: error instanceof AxiError ? (error.suggestions ?? []) : [],
        code: error instanceof AxiError ? error.code : "SERVER_ERROR",
      };
      // The exporter's own messages name folders on this machine, as given and as the disk spells
      // them (a temp folder can be a link); a person sees only the cause.
      const deckNames = new Set(folderNames(deckDir));
      for (const dir of folderNames(deckDir, job.dir, root)) {
        job.error.message = job.error.message.split(dir).join(deckNames.has(dir) ? "the deck" : "the server");
      }
    } finally {
      clearTimeout(timer);
      // A browser that is still busy after a timeout is closed here, so no Chrome outlives its job.
      await browser?.close().catch(() => {});
      rmSync(deckDir, { recursive: true, force: true });
      // The state changes last: a job is "done" only once Chrome is closed and its time is set,
      // so the sweep never sees a finished job with no finishing time.
      job.finishedAt = now();
      job.state = outcome;
      // A file is gone after `keepMs` even when no one asks for an export again.
      const sweeper = setTimeout(() => {
        sweepers.delete(sweeper);
        sweep();
      }, cap.keepMs + 1000);
      sweeper.unref();
      sweepers.add(sweeper);
    }
  }

  function pump() {
    while (running < cap.running && waiting.length) {
      const job = /** @type {any} */ (waiting.shift());
      job.state = "running";
      running += 1;
      run(job)
        .catch((error) => console.error(`[hosted] export crashed: ${error?.stack ?? error}`))
        .finally(() => {
          running -= 1;
          pump();
        });
    }
  }

  const latest = (caller, deck, format, slide) =>
    [...jobs.values()]
      .filter(
        (job) =>
          job.state === "done" &&
          job.caller.principal === caller.principal &&
          job.deck === deck &&
          job.format === format &&
          (format !== "gif" || slide === undefined || job.slide === slide),
      )
      .sort((a, b) => b.finishedAt - a.finishedAt)[0];

  function ownJob(caller, deck, jobId) {
    const job = jobs.get(String(jobId));
    if (!job || job.deck !== deck || job.caller.principal !== caller.principal) {
      throw new AxiError("No such export", "NOT_FOUND");
    }
    return job;
  }

  return {
    /**
     * What the export panel shows: the deck's title, which slides move, and the caller's own
     * recent files that can still be downloaded.
     */
    async state(caller, id) {
      sweep();
      const view = store.readable(caller, id);
      let play;
      try {
        const raw = JSON.parse((await store.readFile(caller, id, DECK_JSON)).toString("utf8"));
        play = normalizeDeckConfig(raw, DECK_JSON).motion.play;
      } catch {
        // No deck.json, or one that does not read: the deck's own defaults apply.
      }
      const moving = movingSlides(view.html);
      const files = {};
      for (const format of ["pdf", "pptx"]) {
        const job = latest(caller, id, format);
        if (job) {
          files[format] = {
            name: job.name,
            bytes: job.bytes,
            when: displayTime(new Date(job.finishedAt).toISOString()),
            download: downloadUrl(id, format),
          };
        }
      }
      const gifJob = latest(caller, id, "gif");
      return {
        title: view.meta.title,
        files,
        recent: [],
        google: null,
        gif: gifJob
          ? {
              slide: gifJob.slide,
              when: displayTime(new Date(gifJob.finishedAt).toISOString()),
              download: downloadUrl(id, "gif", gifJob.slide),
            }
          : null,
        slides: view.slides.length,
        moving_slides: moving,
        stepped_slides: steppedSlides(view.html, play).length,
      };
    },

    /** Queue an export of the deck's current version; answers at once with the job's id. */
    async start(caller, id, body) {
      sweep();
      store.readable(caller, id);
      const { format, slide, options } = parseExportRequest(body);
      if (!HOSTED_EXPORT_FORMATS.includes(format)) {
        throw new AxiError(
          `${EXPORT_FORMATS[format].label} export stays on your computer: it uploads with your own Google sign-in`,
          "VALIDATION_ERROR",
          [
            "Export a PowerPoint here and upload it to Google Drive, or run `slidewright deck export --gslides` locally",
          ],
        );
      }
      if ([...jobs.values()].some((job) => job.caller.principal === caller.principal && !job.finishedAt)) {
        throw new AxiError("You already have an export running; wait for it to finish", "CONFLICT");
      }
      if (waiting.length >= cap.waiting) {
        throw new AxiError("The app is busy with other exports; try again in a minute", "BUSY");
      }
      const job = {
        id: randomBytes(12).toString("hex"),
        caller: { principal: caller.principal },
        deck: id,
        format,
        slide,
        options,
        state: "queued",
        dir: mkdtempSync(path.join(root, "job-")),
        finishedAt: 0,
      };
      jobs.set(job.id, job);
      waiting.push(job);
      pump();
      return { job: job.id };
    },

    /** The state of the caller's own job. */
    job(caller, id, jobId) {
      store.readable(caller, id);
      const job = ownJob(caller, id, jobId);
      if (job.state === "done") return { state: "done", ...job.result };
      if (job.state === "failed") return { state: "failed", error: job.error.message, help: job.error.help };
      return { state: job.state };
    },

    /** The caller's newest finished file for a format (a GIF's slide), still within its keeping time. */
    download(caller, id, format, slide) {
      sweep();
      store.readable(caller, id);
      const job = latest(caller, id, format, slide);
      if (!job) throw new AxiError(`No ${EXPORT_FORMATS[format]?.label ?? format} export to download`, "NOT_FOUND");
      return {
        name: job.name,
        mime: EXPORT_FORMATS[format].mime,
        bytes: readFileSync(job.file),
      };
    },

    /** Stop accepting work and remove every file; for tests and for a clean shutdown. */
    dispose() {
      waiting.length = 0;
      for (const sweeper of sweepers) clearTimeout(sweeper);
      sweepers.clear();
      rmSync(root, { recursive: true, force: true });
      jobs.clear();
    },

    keepMinutes: Math.round(cap.keepMs / 60_000),
  };
}
