// Browser-measured layout findings for a hosted deck. The app runs no browser: the Edit page, open
// in an editor's own browser, measures the slides and reports each pass here, and this module keeps
// what the passes found. Agents read it through `check_deck`, beside the deck's lint.
//
// The fold of a pass into warning records is the local page's own (`src/layout-warnings.js`), so a
// finding has the same lifecycle on both pages. What differs is what stands in for the local
// session: the "artifact revision" is the deck's version number, and a pass is fenced by that
// number alone. A page keeps no pass counter the app can compare, because several editors report
// at once and each counts its own passes.
//
// Everything here is pure: the deck store holds the record and does the writing.
import crypto from "node:crypto";

import {
  activeLayoutWarningCount,
  applyDiagnosticPass,
  dismissLayoutWarning,
  isActiveLayoutWarning,
  queueLayoutWarnings,
  serializeLayoutWarning,
  viewportClassFor,
} from "../../../src/layout-warnings.js";

export const LAYOUT_FILE = "layout.json";

/** Where a deck's layout record is kept. */
export const layoutPath = (deckId) => `decks/${deckId}/${LAYOUT_FILE}`;

/** The largest layout report body the app reads; a real pass is a few kilobytes. */
export const LAYOUT_REPORT_MAX_BYTES = 64 * 1024;

/**
 * @typedef {{ version: number, at: string, viewport_width: number, complete: boolean, target_presence_complete: boolean }} LayoutPass
 * @typedef {{ warnings: any[], passes: Record<string, LayoutPass> }} LayoutRecord
 */

/** @returns {LayoutRecord} */
export function emptyLayout() {
  return { warnings: [], passes: {} };
}

/**
 * A layout record read back from its file. A file that cannot be read gives an empty record: the
 * next pass measures again, so a damaged file loses nothing that cannot be had back.
 * @param {Buffer | null | undefined} bytes
 * @returns {LayoutRecord}
 */
export function parseLayout(bytes) {
  if (!bytes) return emptyLayout();
  try {
    const record = JSON.parse(bytes.toString("utf8"));
    /** @type {Record<string, LayoutPass>} */
    const passes = {};
    for (const [viewportClass, pass] of Object.entries(record?.passes ?? {})) {
      if (pass && Number.isInteger(pass.version) && typeof pass.at === "string") passes[viewportClass] = pass;
    }
    return { warnings: Array.isArray(record?.warnings) ? record.warnings : [], passes };
  } catch {
    return emptyLayout();
  }
}

/** The bytes a layout record is stored as. */
export const layoutBytes = (record) => Buffer.from(`${JSON.stringify(record, null, 2)}\n`);

/** The version a page names, as a positive whole number, or null. */
function reportedVersion(report) {
  const value = Number(report?.artifact_revision ?? report?.artifactRevision);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/**
 * Fold one pass a page reported into the record. A pass for a version other than the deck's
 * current one describes slides that have since changed, so it is `stale` and changes nothing.
 * @param {LayoutRecord} layout
 * @param {any} report the body the Edit page posts: `complete`, `target_presence_complete`,
 *   `artifact_revision`, `viewport_width` and `findings`
 * @param {{ version: number, at: string }} deck the deck's current version, and the time of the pass
 * @returns {{ layout: LayoutRecord, changed: boolean, stale: boolean }}
 */
export function foldLayoutReport(layout, report, { version, at }) {
  if (reportedVersion(report) !== version) return { layout, changed: false, stale: true };
  const viewportWidth = Math.round(Number(report?.viewport_width ?? report?.viewportWidth) || 0);
  const complete = report?.complete !== false;
  const targetPresenceComplete = report?.target_presence_complete === true || report?.targetPresenceComplete === true;
  const pass = applyDiagnosticPass(layout.warnings, {
    complete,
    targetPresenceComplete,
    viewportWidth,
    findings: report?.findings,
    revision: version,
    at,
  });
  const viewportClass = viewportClassFor(viewportWidth);
  const previousPass = layout.passes[viewportClass];
  // Only a pass that finished says the page was measured; a failed one leaves the warnings
  // `unverified` and the earlier pass standing.
  const measured = complete
    ? { version, at, viewport_width: viewportWidth, complete, target_presence_complete: targetPresenceComplete }
    : null;
  const sameAsBefore =
    !measured ||
    (previousPass?.version === version &&
      previousPass.viewport_width === viewportWidth &&
      previousPass.target_presence_complete === targetPresenceComplete);
  // A repeat of a pass that found the same thing at the same width rewrites nothing, so several
  // editors with the page open do not rewrite the file on every timer.
  if (!pass.changed && sameAsBefore) return { layout, changed: false, stale: false };
  return {
    layout: {
      warnings: pass.warnings,
      passes: measured ? { ...layout.passes, [viewportClass]: measured } : layout.passes,
    },
    changed: true,
    stale: false,
  };
}

/**
 * Dismiss one warning: someone looked at it and it needs no fix. It comes back if a later pass
 * finds it on a newer version.
 * @param {LayoutRecord} layout
 * @param {string} id
 * @param {number} version the deck's current version
 */
export function dismissLayout(layout, id, version) {
  const result = dismissLayoutWarning(layout.warnings, id, { revision: version });
  if (!result.changed) return { layout, changed: false };
  return { layout: { ...layout, warnings: result.warnings }, changed: true };
}

/**
 * Ask for warnings to be fixed. On the local page this builds a prompt for the person's own agent;
 * a hosted deck has no such channel, so the request is the warning's own `queued` status, which
 * `check_deck` reports as `repair_requested` to whichever agent next works on the deck.
 * @param {LayoutRecord} layout
 * @param {unknown} ids
 * @param {{ version: number, at: string }} deck
 */
export function queueLayout(layout, ids, { version, at }) {
  const result = queueLayoutWarnings(layout.warnings, ids, { revision: version, at });
  if (!result.changed) return { layout, changed: false };
  return { layout: { ...layout, warnings: result.warnings }, changed: true };
}

/**
 * What the Edit page's warning inbox reads: the warnings with their display strings, and a
 * `stamp` that changes whenever the record does, so a page asking for the deck's state every few
 * seconds fetches the warnings only when something moved.
 */
export function layoutForPage(layout) {
  const warnings = layout.warnings.map(serializeLayoutWarning);
  return {
    warnings,
    revision: Math.max(0, ...Object.values(layout.passes).map((pass) => pass.version)),
    stamp: layoutStamp(layout),
  };
}

/** @type {WeakMap<object, string>} */
const stamps = new WeakMap();

/** A short name for this state of the record. A record is replaced, never edited, so it caches by identity. */
export function layoutStamp(layout) {
  let stamp = stamps.get(layout);
  if (!stamp) {
    stamp = crypto.createHash("sha1").update(layoutBytes(layout)).digest("hex").slice(0, 12);
    stamps.set(layout, stamp);
  }
  return stamp;
}

/**
 * What `check_deck` says about layout: the warnings that still stand and which versions and
 * widths were measured. `layout_checked` is true only when a finished pass measured the deck's
 * current version, so a deck changed since its last pass is never reported as checked.
 * @param {LayoutRecord} layout
 * @param {number} version the deck's current version
 */
export function layoutForCheck(layout, version) {
  const passes = Object.entries(layout.passes)
    .map(([viewportClass, pass]) => ({
      viewport_class: viewportClass,
      viewport_width: pass.viewport_width,
      version: pass.version,
      measured_at: pass.at,
    }))
    .sort((a, b) => a.viewport_class.localeCompare(b.viewport_class));
  const current = passes.filter((pass) => pass.version === version);
  const active = layout.warnings.filter(isActiveLayoutWarning).map(serializeLayoutWarning);
  // `queued_at` stays set until the warning resolves, unlike the local page's outstanding test: a hosted
  // deck has no prompt to the agent, so this flag is the only record that an editor asked for the fix.
  const requested = new Set(
    layout.warnings
      .filter((warning) => isActiveLayoutWarning(warning) && warning.queued_at)
      .map((warning) => warning.id),
  );
  const behind = active.filter((warning) => warning.last_seen_revision !== version);
  const note = !passes.length
    ? "No browser has measured this deck yet: open its Edit page in a browser as an editor, then call check_deck again"
    : !current.length
      ? `The newest measurement is of version ${Math.max(...passes.map((pass) => pass.version))}, and the deck is at version ${version}: open its Edit page in a browser to measure it again`
      : undefined;
  return {
    layout_checked: current.length > 0,
    layout: {
      version,
      measured: passes,
      active_count: activeLayoutWarningCount(active),
      warnings: active.map((warning) => ({
        id: warning.id,
        status: warning.status,
        rule: warning.rule,
        title: warning.title,
        explanation: warning.explanation,
        selector: warning.selector,
        viewport: warning.viewport_class,
        last_seen_version: warning.last_seen_revision,
        ...(requested.has(warning.id) ? { repair_requested: true } : {}),
        ...(warning.last_seen_revision === version ? {} : { measured_before_this_version: true }),
      })),
      ...(behind.length ? { behind_count: behind.length } : {}),
    },
    ...(note ? { layout_note: note } : {}),
  };
}
