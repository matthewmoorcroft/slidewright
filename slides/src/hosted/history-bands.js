// How the History page thins a long list of versions. An agent can save hundreds of versions in a
// day, so the page shows the day it is working in whole and, the further back it goes, only the
// newest version of each hour, day, week and month. A version left out of the short list stays
// reachable (each band opens to list all of its versions), and nothing is deleted from storage.
// Pure: no store, no clock; the caller passes the time it counts age from.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Each band: how old its versions are in whole UTC days, and how to name the slot of which only
 * the newest version is shown. A band with no `slot` shows every version.
 */
const BANDS = [
  { id: "today", label: "Today", from: 0 },
  { id: "yesterday", label: "Yesterday: the newest of each hour", from: 1, slot: (t) => Math.floor(t / HOUR) },
  { id: "week", label: "The past week: the newest of each day", from: 2, slot: (t) => Math.floor(t / DAY) },
  // Epoch day 0 was a Thursday, so adding 3 starts each week on Monday.
  {
    id: "month",
    label: "The past month: the newest of each week",
    from: 8,
    slot: (t) => Math.floor((Math.floor(t / DAY) + 3) / 7),
  },
  {
    id: "older",
    label: "Older: the newest of each month",
    from: 31,
    slot: (t) => {
      const date = new Date(t);
      return date.getUTCFullYear() * 12 + date.getUTCMonth();
    },
  },
];

/**
 * @template {{ version: number, at: string }} V
 * @param {V[]} versions newest first
 * @param {Date} now
 * @returns {{ id: string, label: string, shown: V[], folded: V[] }[]} the bands that hold a
 *   version, newest band first; `shown` is the short list and `folded` the versions it leaves out
 */
export function bandVersions(versions, now) {
  const today = Math.floor(now.getTime() / DAY);
  const bands = BANDS.map((band) => ({ ...band, shown: [], folded: [], seen: new Set() }));
  for (const version of versions) {
    const time = Date.parse(version.at);
    // A version with no readable time sorts with the oldest, one slot of its own, so it is never
    // folded away; one dated after now counts as today.
    const age = Number.isNaN(time) ? Infinity : Math.max(0, today - Math.floor(time / DAY));
    const band = bands.findLast((candidate) => age >= candidate.from);
    const slot = Number.isNaN(time) || !band.slot ? `v${version.version}` : band.slot(time);
    if (band.seen.has(slot)) band.folded.push(version);
    else {
      band.seen.add(slot);
      band.shown.push(version);
    }
  }
  return bands
    .filter((band) => band.shown.length)
    .map(({ id, label, shown, folded }) => ({ id, label, shown, folded }));
}
