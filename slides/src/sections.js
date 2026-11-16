// A deck's structure: its sections and subsections, kept in deck.json whether or not the deck
// shows an agenda or divider slides. Each section and subsection starts at a slide, named by its
// stable data-slide-id, and runs until the next one starts, so moving, adding or deleting slides
// never needs the structure rewritten unless a start slide itself goes.
//
//   "structure": {
//     "sections": [
//       { "title": "Streaming components", "start": "3f9a1c07",
//         "subsections": [{ "title": "Streaming state", "start": "b7d20e11" }] },
//       { "title": "Benchmarks", "start": "c41e9a02", "appendix": true }
//     ],
//     "agenda": "sections",     how an agenda slide lists them: sections, subsections or none
//     "dividers": true          whether each section opens with a divider slide
//   }
//
// The structure is the source of truth for eyebrows (SECTION · SUBSECTION), the agenda and the
// dividers; which of those the deck shows is a display choice. Sections marked `appendix` come
// after the talk: they open with the appendix divider, their eyebrows read APPENDIX · SECTION,
// and the agenda leaves them out.
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { DECK_COMMAND } from "./identity.js";

export const AGENDA_MODES = Object.freeze(["sections", "subsections", "none"]);
const SLIDE_ID = /^[0-9a-f]{8}$/;

function invalid(message, file) {
  return new AxiError(`${file}: ${message}`, "VALIDATION_ERROR", [
    `Fix ${path.basename(file)}; the README's deck structure section describes the fields`,
  ]);
}

function entry(raw, at, file) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`${at} must be an object`, file);
  if (typeof raw.title !== "string" || !raw.title.trim()) throw invalid(`${at}.title must be text`, file);
  if (typeof raw.start !== "string" || !SLIDE_ID.test(raw.start)) {
    throw invalid(`${at}.start must be the 8-hex data-slide-id of the slide it starts at`, file);
  }
  return { title: raw.title.trim(), start: raw.start };
}

/**
 * Validate deck.json's `structure`. Returns null when the deck has none.
 * @param {any} raw
 * @param {string} file
 */
export function normalizeStructure(raw, file) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("structure must be an object", file);
  if (!Array.isArray(raw.sections)) throw invalid("structure.sections must be a list", file);
  const sections = raw.sections.map((section, index) => {
    const at = `structure.sections[${index}]`;
    const subsections = section?.subsections ?? [];
    if (!Array.isArray(subsections)) throw invalid(`${at}.subsections must be a list`, file);
    if (section?.appendix !== undefined && typeof section.appendix !== "boolean") {
      throw invalid(`${at}.appendix must be true or false`, file);
    }
    return {
      ...entry(section, at, file),
      subsections: subsections.map((sub, subIndex) => entry(sub, `${at}.subsections[${subIndex}]`, file)),
      ...(section.appendix ? { appendix: true } : {}),
    };
  });
  const agenda = raw.agenda ?? "sections";
  if (!AGENDA_MODES.includes(agenda)) throw invalid(`structure.agenda must be one of ${AGENDA_MODES.join(", ")}`, file);
  if (raw.dividers !== undefined && typeof raw.dividers !== "boolean") {
    throw invalid("structure.dividers must be true or false", file);
  }
  return { sections, agenda, dividers: raw.dividers ?? true };
}

/**
 * Place every slide in the structure. Slides before the first section belong to none (the cover
 * and the agenda, typically). A start slide that no longer exists, or a section that starts before
 * the one above it, is reported rather than guessed around.
 * @param {ReturnType<typeof normalizeStructure>} structure
 * @param {string[]} slideIds  the deck's slide ids in order
 */
export function placeSlides(structure, slideIds) {
  /** @type {Map<string, { section: string, subsection: string | null, appendix: boolean }>} */
  const bySlide = new Map();
  const problems = [];
  if (!structure) return { bySlide, problems, outline: [] };
  const index = new Map(slideIds.map((id, i) => [id, i]));
  const starts = [];
  let last = -1;
  for (const section of structure.sections) {
    const at = index.get(section.start);
    if (at === undefined) {
      problems.push(`section "${section.title}" starts at slide ${section.start}, which is not in the deck`);
      continue;
    }
    if (at < last) problems.push(`section "${section.title}" starts before the section above it`);
    last = Math.max(last, at);
    const subs = [];
    for (const sub of section.subsections) {
      const subAt = index.get(sub.start);
      if (subAt === undefined) {
        problems.push(`subsection "${sub.title}" starts at slide ${sub.start}, which is not in the deck`);
      } else if (subAt < at) {
        problems.push(`subsection "${sub.title}" starts before its section "${section.title}"`);
      } else subs.push({ title: sub.title, at: subAt });
    }
    starts.push({
      title: section.title,
      at,
      appendix: section.appendix === true,
      subs: subs.sort((a, b) => a.at - b.at),
    });
  }
  starts.sort((a, b) => a.at - b.at);
  // The appendix comes after the talk: a talk section after an appendix one is reported.
  const firstAppendix = starts.findIndex((section) => section.appendix);
  if (firstAppendix !== -1) {
    for (const section of starts.slice(firstAppendix)) {
      if (!section.appendix) {
        problems.push(`section "${section.title}" comes after the appendix "${starts[firstAppendix].title}"`);
      }
    }
  }
  // A subsection belongs to its section's range: one that starts at or after the next section's
  // start is reported and left out, never stretched across sections.
  for (const [i, section] of starts.entries()) {
    const next = starts[i + 1]?.at ?? Infinity;
    section.subs = section.subs.filter((sub) => {
      if (sub.at < next) return true;
      problems.push(`subsection "${sub.title}" starts after the next section "${starts[i + 1].title}" begins`);
      return false;
    });
  }
  const outline = starts.map((section, i) => {
    const end = (starts[i + 1]?.at ?? slideIds.length) - 1;
    return {
      title: section.title,
      ...(section.appendix ? { appendix: true } : {}),
      slides: [section.at + 1, end + 1],
      subsections: section.subs.map((sub, j) => ({
        title: sub.title,
        slides: [sub.at + 1, Math.min(end, (section.subs[j + 1]?.at ?? end + 1) - 1) + 1],
      })),
    };
  });
  for (const [i, id] of slideIds.entries()) {
    const section = [...starts].reverse().find((candidate) => candidate.at <= i);
    if (!section) continue;
    const sub = [...section.subs].reverse().find((candidate) => candidate.at <= i);
    bySlide.set(id, { section: section.title, subsection: sub?.title ?? null, appendix: section.appendix });
  }
  return { bySlide, problems, outline };
}

/** The structure as prompt lines for the authoring agent. */
export function describeStructure(structure, placed) {
  if (!structure) {
    return [
      `This deck has no recorded structure yet. Before the deck grows past a handful of slides, agree its sections and subsections with the author and record them with \`${DECK_COMMAND} structure <deck> --from <file>\`.`,
    ];
  }
  const lines = placed.outline.map((section) => {
    const subs = section.subsections.length
      ? `; subsections: ${section.subsections.map((sub) => `${sub.title} (slides ${sub.slides[0]}-${sub.slides[1]})`).join(", ")}`
      : "";
    return `- ${section.title} (slides ${section.slides[0]}-${section.slides[1]}${section.appendix ? ", appendix" : ""})${subs}`;
  });
  lines.push(
    `Eyebrows read SECTION · SUBSECTION from this structure, and APPENDIX · SECTION in an appendix section. Agenda: ${structure.agenda === "none" ? "the deck shows none" : `lists the ${structure.agenda}`}. Divider slides: ${structure.dividers ? "a section divider opens each section, a subsection divider (naming its section) each subsection, and the appendix divider the appendix" : "none"}.`,
  );
  const agenda = agendaOf(structure);
  if (agenda) {
    const items = agenda.items.map((item) =>
      structure.agenda === "subsections" && item.subsections.length
        ? `${item.title} (${item.subsections.join(", ")})`
        : item.title,
    );
    lines.push(
      `The agenda slide is built from this structure: one .agenda-item per section, in order, its .agenda-title the section title${structure.agenda === "subsections" ? " and its .agenda-subs the subsection titles" : ""}: ${items.join("; ")}. It leaves the appendix out.`,
    );
  }
  for (const problem of placed.problems)
    lines.push(`Problem: ${problem}; fix it with \`${DECK_COMMAND} structure <deck> --from <file>\`.`);
  return lines;
}

/**
 * What the deck's agenda slide lists, from the structure: the talk's sections (never the
 * appendix) with their subsection titles. Null when the structure shows no agenda.
 * @param {ReturnType<typeof normalizeStructure>} structure
 */
export function agendaOf(structure) {
  if (!structure || structure.agenda === "none") return null;
  return {
    mode: structure.agenda,
    items: structure.sections
      .filter((section) => !section.appendix)
      .map((section) => ({ title: section.title, subsections: section.subsections.map((sub) => sub.title) })),
  };
}
