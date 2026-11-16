// The New deck dialog's "From a prompt": a starter deck plus what the agent needs to write its
// first draft. The fields become materials/brief.md, each link a deck.json material, the audience,
// goal and length deck guidelines (through `deck rules add --deck`, so later rounds keep them), and
// deck.json `first_draft` records that the draft is still to be written, with the brief's questions
// the author left blank: the agent asks those once on the board before it writes, so a thin
// prompt still becomes a brief good enough for a rough first deck. The server runs no agent:
// the library queues the first-draft request on the deck's board as the user's own note, the
// user sends it, and `deck poll` hands it to their agent with the steps (poll.js). `deck apply
// --op DRAFT` clears `first_draft` (apply.js).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { DECK_FILE } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { editDeckJson, runRules } from "./rules-commands.js";

export const BRIEF_FILE = "materials/brief.md";
export const FIRST_DRAFT_REQUEST = `Write the first draft from ${BRIEF_FILE}`;
// The dialog's length choices and the slide count each stands for.
export const DECK_LENGTHS = Object.freeze({
  short: { slides: 8, label: "Short" },
  standard: { slides: 15, label: "Standard" },
  long: { slides: 25, label: "Long" },
});
const LIMITS = { about: 600, audience: 300, goal: 300, points: 4000, context: 20_000, notes: 20_000, links: 50 };
// What a rough first draft needs to know beyond the subject, as the agent would ask it. A blank
// field's question goes into the brief's "Still to ask" list and deck.json `first_draft.ask`.
export const BRIEF_QUESTIONS = Object.freeze([
  { field: "audience", ask: "Who will be in the room, and what do they already know?" },
  { field: "goal", ask: "What should they decide or do once the deck is over?" },
  { field: "points", ask: "Which three to five points must it make, and which numbers or results back them?" },
]);

function clean(value, max, name) {
  const text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (text.length > max) throw new AxiError(`${name} is longer than ${max} characters`, "VALIDATION_ERROR");
  return text;
}

/**
 * The prompt fields, checked: what the deck is about (required), audience, goal (what the audience
 * should decide or do), the points to make, length, context, and notes or links (URLs one per
 * line; any other line is a note).
 * @param {Record<string, unknown>} raw
 */
export function readPromptFields(raw) {
  const about = clean(raw.about, LIMITS.about, "What the deck is about");
  if (!about) {
    throw new AxiError("Say what the deck is about", "VALIDATION_ERROR", [
      "One or two lines are enough; the agent reads them as the brief",
    ]);
  }
  const length = String(raw.length ?? "").trim();
  if (length && !Object.hasOwn(DECK_LENGTHS, length)) {
    throw new AxiError(`Length must be one of ${Object.keys(DECK_LENGTHS).join(", ")}`, "VALIDATION_ERROR");
  }
  const links = [];
  const notes = [];
  for (const line of clean(raw.notes, LIMITS.notes, "Notes or links").split("\n")) {
    const trimmed = line.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      try {
        const url = new URL(trimmed);
        if (!links.includes(url.href)) links.push(url.href);
        continue;
      } catch {
        // Not a URL after all: keep it as a note.
      }
    }
    notes.push(line);
  }
  if (links.length > LIMITS.links) throw new AxiError(`At most ${LIMITS.links} links`, "VALIDATION_ERROR");
  return {
    about,
    audience: clean(raw.audience, LIMITS.audience, "Audience"),
    goal: clean(raw.goal, LIMITS.goal, "What they should decide or do"),
    points: clean(raw.points, LIMITS.points, "Points to make"),
    length,
    context: clean(raw.context, LIMITS.context, "Context"),
    notes: notes.join("\n").trim(),
    links,
  };
}

/** The questions the brief leaves open: those whose field the author left blank. */
export function openQuestions(fields) {
  return BRIEF_QUESTIONS.filter(({ field }) => !fields[field]).map(({ ask }) => ask);
}

/** The deck guidelines the audience, goal and length become. */
export function promptGuidelines({ audience, goal, length }) {
  const lines = [];
  if (audience) lines.push(`Write for this audience: ${audience.replace(/\s+/g, " ")}`);
  if (goal) lines.push(`Build toward what the audience should decide or do: ${goal.replace(/\s+/g, " ")}`);
  if (length) {
    const { slides, label } = DECK_LENGTHS[length];
    lines.push(`Aim for about ${slides} slides (${label.toLowerCase()} deck)`);
  }
  return lines;
}

/** materials/brief.md: the fields in the user's own words, under plain headings. */
export function briefMarkdown(title, fields) {
  const lines = [`# Brief: ${title}`, "", "## What the deck is about", "", fields.about, ""];
  if (fields.audience) lines.push("## Audience", "", fields.audience, "");
  if (fields.goal) lines.push("## What they should decide or do", "", fields.goal, "");
  if (fields.points) lines.push("## Points to make", "", fields.points, "");
  if (fields.length) {
    const { slides, label } = DECK_LENGTHS[fields.length];
    lines.push("## Length", "", `${label}: about ${slides} slides.`, "");
  }
  if (fields.context) lines.push("## Context", "", fields.context, "");
  if (fields.notes) lines.push("## Notes", "", fields.notes, "");
  if (fields.links.length) {
    lines.push("## Links", "", ...fields.links.map((url) => `- ${url}`), "");
    lines.push("The links are also in deck.json materials.", "");
  }
  const open = openQuestions(fields);
  if (open.length) lines.push("## Still to ask", "", ...open.map((question) => `- ${question}`), "");
  lines.push("## For the agent", "");
  if (open.length) {
    lines.push(
      `Before you write, ask the author the questions under "Still to ask" once, together, in one short and friendly reply on the deck's board (\`${DECK_COMMAND} poll <deck> --agent-reply "…"\`), as you would ask a colleague. Add their answers to this brief. When they answer, or say to go ahead without them, write the draft; never invent a number, leave a placeholder and say so in your reply.`,
      "",
    );
  }
  lines.push(
    `Run \`${DECK_COMMAND} prompt generate <deck> --brief ${BRIEF_FILE}\` for the first-draft brief (rules, pack, templates and materials), write the slides, then \`${DECK_COMMAND} apply <deck> --op DRAFT --from <file>\`.`,
    "",
  );
  return lines.join("\n");
}

/**
 * Turn a just-created starter deck into a deck waiting for its first draft from a prompt.
 * @param {string} dir the deck folder `runNew` made
 * @param {string} title
 * @param {Record<string, unknown>} raw the dialog's fields
 * @param {{ now?: () => Date }} [options]
 */
export function startFromPrompt(dir, title, raw, { now = () => new Date() } = {}) {
  const fields = readPromptFields(raw);
  const brief = path.join(dir, BRIEF_FILE);
  mkdirSync(path.dirname(brief), { recursive: true });
  writeFileSync(brief, briefMarkdown(title, fields));
  editDeckJson(dir, (config) => {
    const materials = Array.isArray(config.materials) ? config.materials : [];
    materials.push({ path: BRIEF_FILE, kind: "doc", note: "The brief from the New deck dialog" });
    for (const url of fields.links) materials.push({ url, kind: "link", note: "" });
    config.materials = materials;
    const ask = openQuestions(fields);
    config.first_draft = { brief: BRIEF_FILE, requested_at: now().toISOString(), ...(ask.length ? { ask } : {}) };
    return { write: true };
  });
  const guidelines = promptGuidelines(fields);
  for (const line of guidelines) runRules(["add", dir, "--deck", "--guideline", line]);
  return { brief, links: fields.links, guidelines, request: FIRST_DRAFT_REQUEST };
}

/**
 * The next step for a deck still waiting for its first draft, or "" (deck.json `first_draft`).
 * @param {string} deckDir
 * @param {any} config the deck.json object
 */
export function firstDraftStep(deckDir, config) {
  const pending = config?.first_draft;
  if (!pending || typeof pending !== "object") return "";
  const brief = typeof pending.brief === "string" && pending.brief ? pending.brief : BRIEF_FILE;
  const ask = Array.isArray(pending.ask) ? pending.ask.filter((question) => typeof question === "string") : [];
  const first = ask.length
    ? `The brief leaves ${ask.length === 1 ? "one question" : `${ask.length} questions`} open (${ask.join(" ")}). Unless the author has already answered, ask ${ask.length === 1 ? "it" : "them"} once, conversationally, in one short reply on the board (\`${DECK_COMMAND} poll ${deckDir} --agent-reply "…"\`) and write the draft when they answer or say to go ahead, adding the answers to the brief. `
    : "";
  return `${first}This deck is waiting for its first draft: run \`${DECK_COMMAND} prompt generate ${deckDir} --brief ${path.join(deckDir, brief)}\`, write the whole deck to a file, then \`${DECK_COMMAND} apply ${deckDir} --op DRAFT --from <file>\` (it replaces the starter slides).`;
}

/**
 * Record that the first draft has landed: drop deck.json `first_draft`. Returns whether it was set.
 * @param {string} deckDir
 */
export function clearFirstDraft(deckDir) {
  if (!existsSync(path.join(deckDir, DECK_FILE))) return false;
  return editDeckJson(deckDir, (config) => {
    if (!Object.hasOwn(config, "first_draft")) return { write: false, cleared: false };
    delete config.first_draft;
    return { write: true, cleared: true };
  }).cleared;
}

/**
 * Hand an imported deck's loss notes (deck.json `import_followup`, written by import-pptx.js) to
 * the first review round: returns them and removes them from deck.json, so only that round
 * carries them. Null when there are none.
 * @param {string} deckDir
 * @returns {{ report: string, lost: string[] } | null}
 */
export function takeImportFollowup(deckDir) {
  if (!existsSync(path.join(deckDir, DECK_FILE))) return null;
  return editDeckJson(deckDir, (config) => {
    const followup = config.import_followup;
    if (followup === undefined) return { write: false, followup: null };
    delete config.import_followup;
    const lost = Array.isArray(followup?.lost) ? followup.lost.filter((line) => typeof line === "string") : [];
    const report = typeof followup?.report === "string" ? followup.report : "";
    return { write: true, followup: lost.length ? { report, lost } : null };
  }).followup;
}

/** The words a round's next step leads with when it carries an import's loss notes. */
export function importFollowupStep(deckDir, followup) {
  if (!followup?.lost?.length) return "";
  const report = followup.report ? ` (${path.join(deckDir, followup.report)})` : "";
  return `This deck was imported from PowerPoint and some content did not carry over${report}: ${followup.lost.join("; ")}. Rebuild or replace it in this round.`;
}
