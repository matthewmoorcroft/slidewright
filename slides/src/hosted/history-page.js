// The History page of a hosted deck, as a document: the versions newest first with who made each
// and when, and one version opened to show its slides before and after, with a button that
// restores it as a new version. Pure: the server reads the store and passes in what to draw.
//
// The page runs no script. A restore is a plain form post and a slide is a frame the app serves
// under the slide document's own sandbox, so the page itself holds nothing a deck could reach.
import { appBarStartHtml } from "../app-nav.js";
import { APP_MARK_SVG, APP_NAME } from "../identity.js";
import { bandVersions } from "./history-bands.js";
import { deckUrl, esc } from "./pages.js";

/** The page's policy: this app's styles, no script, frames and forms only to this app. */
export const HISTORY_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src data:",
  "frame-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Slides shown before and after for one version; a version touching more says how many more. */
export const MAX_COMPARED_SLIDES = 12;

const STYLE = `
body.hosted-history { height: auto; min-height: 100%; overflow: auto; }
body.hosted-history .bar { position: sticky; top: 0; z-index: 10; }
.hh-main { max-width: 1040px; margin: 0 auto; padding: 24px 24px 64px; font-size: 15px; line-height: 1.5; }
.hh-main h1 { font-size: 24px; margin: 0; }
.hh-main h2 { font-size: 18px; margin: 24px 0 4px; }
.hh-main h3 { font-size: 15px; margin: 16px 0 0; }
.hh-main a { color: inherit; }
.hh-main .top { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.hh-main .muted { opacity: .7; }
.hh-main table { width: 100%; border-collapse: collapse; table-layout: fixed; }
.hh-main th, .hh-main td { text-align: left; vertical-align: top; padding: 8px 10px; border-bottom: 1px solid rgba(127,127,127,.3); }
.hh-main th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
.hh-main tr.current td { background: rgba(127,127,127,.1); }
.hh-main time { white-space: nowrap; }
.hh-main .pill { font-size: 12px; padding: 1px 8px; border: 1px solid rgba(127,127,127,.5); border-radius: 999px; white-space: nowrap; }
.hh-main .notice { padding: 10px 12px; margin: 0 0 16px; border: 1px solid rgba(127,127,127,.5); border-radius: 6px; }
.hh-main button { font: inherit; padding: 6px 14px; cursor: pointer; }
.hh-main .pair { display: flex; flex-wrap: wrap; gap: 16px; margin: 12px 0 24px; }
.hh-main .shot { margin: 0; }
.hh-main .shot figcaption { font-size: 13px; margin-bottom: 4px; }
.hh-main .frame { position: relative; width: 480px; height: 270px; overflow: hidden; border: 1px solid rgba(127,127,127,.5); background: #fff; }
.hh-main .frame iframe { position: absolute; top: 0; left: 0; width: 1280px; height: 720px; border: 0; transform-origin: 0 0; transform: scale(.375); }
.hh-main details { margin: 8px 0 0; }
.hh-main summary { cursor: pointer; padding: 6px 0; }
.hh-main .frame.empty { display: flex; align-items: center; justify-content: center; background: transparent; font-size: 13px; opacity: .7; }
`;

// A frame shows a 1280 by 720 slide scaled to 480 by 270 (a factor of 0.375), the scale the
// style above sets, so no script is needed to fit it.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A stored timestamp as `14 Dec 2026, 12:00 UTC`, the same for every reader. */
export function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso ?? "");
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** A History page: the app's top bar (History current) over the page's own content. */
function historyDocument({ id, title, pageTitle, body }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(pageTitle)} · ${esc(APP_NAME)}</title>
<link rel="icon" href="data:image/svg+xml,${APP_MARK_SVG}">
<link rel="stylesheet" href="/chrome.css">
<style>${STYLE}</style>
</head>
<body class="lavish hosted-history">
<div class="bar">${appBarStartHtml({ active: "history", deck: { id, title }, localOnly: ["designs"], presentWindow: false })}<div class="spacer" aria-hidden="true"></div></div>
<main class="hh-main">
${body}
</main>
</body>
</html>
`;
}

const historyUrl = (id, query = "") => `${deckUrl(id)}/history${query}`;

function timeTag(iso) {
  return `<time datetime="${esc(iso)}">${esc(formatTime(iso))}</time>`;
}

function describeAction(version) {
  if (version.action === "restore" && version.restored_from) return `Restored version ${version.restored_from}`;
  const words = {
    publish: "Published",
    adopt: "Put in the app",
    write_slide: "Edited a slide",
    apply_ops: "Edited slides",
  };
  return words[version.action] ?? version.action;
}

/**
 * The slides a version touched, named by title and number in the version that has them (a removed
 * slide in the version before it).
 * @param {{ slide_id: string | null, title?: string }[]} after
 * @param {{ slide_id: string | null, title?: string }[]} before
 * @param {string[]} touched
 */
function touchedNames(after, before, touched) {
  return touched.map((id) => {
    const inAfter = after.findIndex((slide) => slide.slide_id === id);
    if (inAfter !== -1) return `${inAfter + 1}. ${after[inAfter].title || "Untitled"}`;
    const inBefore = before.find((slide) => slide.slide_id === id);
    return `${inBefore?.title || "Untitled"} (removed)`;
  });
}

/**
 * The list of versions, thinned by age (see `bandVersions`). `slideRecords` maps a version number
 * to that version's slide records.
 * @param {{ id: string, title: string, current: number, now: Date,
 *   versions: ReturnType<typeof import("./versions.js").describeVersion>[],
 *   slideRecords: Map<number, { slide_id: string | null, title?: string }[]>,
 *   notice?: string }} view
 */
export function historyListPage({ id, title, current, now, versions, slideRecords, notice }) {
  const row = (version) => {
    const after = slideRecords.get(version.version) ?? [];
    const before = slideRecords.get(version.version - 1) ?? [];
    const names = touchedNames(after, before, version.slides_touched);
    const touched = names.length
      ? `<ul style="margin:0;padding-left:18px">${names
          .slice(0, 4)
          .map((name) => `<li>${esc(name)}</li>`)
          .join("")}${names.length > 4 ? `<li class="muted">and ${names.length - 4} more</li>` : ""}</ul>`
      : `<span class="muted">None</span>`;
    const isCurrent = version.version === current;
    return `<tr${isCurrent ? ' class="current"' : ""}>
<td><a href="${esc(historyUrl(id, `?version=${version.version}`))}">Version ${version.version}</a>${isCurrent ? ' <span class="pill">Current</span>' : ""}</td>
<td>${esc(version.author)}</td>
<td>${timeTag(version.at)}</td>
<td>${esc(describeAction(version))}${version.note ? `<br><span class="muted">${esc(version.note)}</span>` : ""}</td>
<td>${touched}</td>
</tr>`;
  };
  const table = (rows, head) =>
    `<table><colgroup><col style="width:17%"><col style="width:21%"><col style="width:20%"><col style="width:20%"><col style="width:22%"></colgroup>${head ? "<thead><tr><th>Version</th><th>Author</th><th>When</th><th>What</th><th>Slides touched</th></tr></thead>" : ""}<tbody>
${rows.map(row).join("\n")}
</tbody></table>`;
  const bands = bandVersions(versions, now)
    .map(
      (band) => `<section data-band="${band.id}">
<h2>${esc(band.label)}</h2>
${table(band.shown, true)}
${
  band.folded.length
    ? `<details><summary>Show the ${band.folded.length} other ${band.folded.length === 1 ? "version" : "versions"} in this period</summary>
${table(band.folded, false)}
</details>`
    : ""
}
</section>`,
    )
    .join("\n");
  return historyDocument({
    id,
    title,
    pageTitle: `History · ${title}`,
    body: `<div class="top"><h1>History</h1><span class="muted">${esc(title)}</span></div>
${notice ? `<p class="notice" role="status">${esc(notice)}</p>` : ""}
${bands}`,
  });
}

function frame({ id, version, number, label }) {
  return `<figure class="shot"><figcaption>${esc(label)}</figcaption><div class="frame"><iframe loading="lazy" title="${esc(label)}" sandbox="allow-scripts" src="${esc(
    `${deckUrl(id)}/history/v/${version}/slides/${number}`,
  )}"></iframe></div></figure>`;
}

const none = (label) =>
  `<figure class="shot"><figcaption>${esc(label)}</figcaption><div class="frame empty">Not in this version</div></figure>`;

/**
 * One version opened: its record, each touched slide before and after, and the restore button.
 * @param {{ id: string, title: string, current: number,
 *   version: ReturnType<typeof import("./versions.js").describeVersion>,
 *   before: { slide_id: string | null, hash: string, title?: string }[] | null,
 *   after: { slide_id: string | null, hash: string, title?: string }[] }} view
 */
export function historyVersionPage({ id, title, current, version, before, after }) {
  const number = version.version;
  const pairs = version.slides_touched.slice(0, MAX_COMPARED_SLIDES).map((slideId) => {
    const nowAt = after.findIndex((slide) => slide.slide_id === slideId);
    const wasAt = before ? before.findIndex((slide) => slide.slide_id === slideId) : -1;
    const name = (nowAt !== -1 ? after[nowAt] : before?.[wasAt])?.title || "Untitled";
    const kind =
      nowAt === -1
        ? "Removed"
        : wasAt === -1
          ? "Added"
          : after[nowAt].hash === before?.[wasAt].hash
            ? "Moved"
            : "Changed";
    const beforeLabel = before ? `Before, version ${number - 1}` : "Before";
    const left =
      wasAt === -1 ? none(beforeLabel) : frame({ id, version: number - 1, number: wasAt + 1, label: beforeLabel });
    const right =
      nowAt === -1
        ? none(`After, version ${number}`)
        : frame({ id, version: number, number: nowAt + 1, label: `After, version ${number}` });
    return `<section><h3>${esc(name)} <span class="pill">${kind}</span></h3><div class="pair">${left}${right}</div></section>`;
  });
  const hidden = version.slides_touched.length - pairs.length;
  const restore =
    number === current
      ? `<p class="muted">This is the current version.</p>`
      : `<form method="post" action="${esc(historyUrl(id, "/restore"))}">
<input type="hidden" name="version" value="${number}">
<input type="hidden" name="base" value="${current}">
<p>Restoring makes version ${number}'s deck the new version ${current + 1}, for everyone who opens the deck. Nothing is deleted, so a restore can be undone by restoring the version before it.</p>
<button class="button" type="submit">Restore version ${number} as a new version</button>
</form>`;
  return historyDocument({
    id,
    title,
    pageTitle: `Version ${number} · ${title}`,
    body: `<p><a href="${esc(historyUrl(id))}">&larr; All versions</a></p>
<div class="top"><h1>Version ${number}</h1><span class="muted">${esc(title)}</span></div>
<p>${esc(describeAction(version))} by ${esc(version.author)}, ${timeTag(version.at)}${version.note ? `<br><span class="muted">${esc(version.note)}</span>` : ""}</p>
${restore}
<h2>Slides touched</h2>
${pairs.length ? pairs.join("\n") : `<p class="muted">This version touched no slides.</p>`}
${hidden > 0 ? `<p class="muted">${hidden} more slides were touched.</p>` : ""}
${before === null ? `<p class="muted">This is the first version, so there is nothing before it.</p>` : ""}`,
  });
}
