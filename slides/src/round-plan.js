// Round planning for fan-out. `deck round plan` groups a saved review round's comments by slide
// into disjoint work groups of neighbouring slides and writes one prompt pack per group, so a lead
// agent can hand the groups to sub-agents that edit their own slide files in parallel. `deck round
// check` is the scope guard afterwards: only planned slides changed, and nothing else did.
//
//   .rounds/NNNN.plan/plan.json     the groups, each slide's base hash, every slide's hash then
//   .rounds/NNNN.plan/group-G.md    the pack for group G
//
// The plan only reads the deck. It needs a split deck, because only slide files can be edited by
// several agents at once, and it runs after `deck apply-ops`, because structural edits (moves,
// deletes, duplicates) change which slides exist.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxiError } from "axi-sdk-js";

import { directEditsIn, isDirectEdit, roundFileFor } from "./apply-ops.js";
import { parseArgs } from "./args.js";
import { deckDirFor, resolveDeckDesign } from "./deck-config.js";
import { DECK_COMMAND } from "./identity.js";
import { buildGroupPrompt } from "./prompt-modules.js";
import {
  assembleSplitDeck,
  deckHtmlEditedSinceBuild,
  isSplitDeck,
  readSplitSource,
  slideFileTable,
} from "./slide-files.js";

export const DEFAULT_GROUPS = 4;

function planDirFor(roundFile) {
  return roundFile.replace(/\.json$/, ".plan");
}

/**
 * Which slide each remaining item of a round is about, by id. Numbers resolve against the order
 * the reviewer saw (`slide_ids` on the round), falling back to the deck's current order.
 * @param {any} record
 * @param {string[]} order the deck's slide ids now
 */
export function roundItems(record, order) {
  const seen = Array.isArray(record?.slide_ids) ? record.slide_ids : null;
  const byNumber = (n) => (Number.isInteger(n) && n >= 1 ? ((seen ?? order)[n - 1] ?? null) : null);
  const skipped = new Set((record?.direct_edits_applied?.skipped ?? []).map((entry) => entry.n));
  const applied = Boolean(record?.direct_edits_applied);
  const prompts = Array.isArray(record?.prompts) ? record.prompts : [];
  return prompts
    .map((prompt, i) => ({ n: i + 1, prompt }))
    .filter(({ n, prompt }) => !isDirectEdit(prompt) || (applied && skipped.has(n)))
    .map(({ n, prompt }) => {
      const slide = prompt.slide ?? {};
      let slideId = prompt.target?.slide_id ?? slide.slide_id ?? null;
      let kind = isDirectEdit(prompt) ? "direct-edit" : slide.notes ? "notes" : "comment";
      if (!slideId && Number.isInteger(slide.addAfter)) {
        kind = "add-after";
        slideId = slide.addAfter === 0 ? (order[0] ?? null) : byNumber(slide.addAfter);
      }
      if (!slideId) slideId = byNumber(slide.index);
      const lost = slideId && !order.includes(slideId);
      return {
        n,
        kind: lost ? "lead" : slideId ? kind : "lead",
        slide_id: lost ? null : slideId,
        ...(lost ? { note: `its slide ${slideId} is no longer in the deck` } : {}),
        ...(slide.addAfter === 0 ? { add_at_start: true } : {}),
        prompt: prompt.prompt ?? "",
        text: prompt.text ?? "",
        selector: prompt.selector ?? "",
        ...(prompt.target ? { target: prompt.target } : {}),
        ...(prompt.attachments ? { attachments: prompt.attachments.map((a) => a.local_path ?? a.path) } : {}),
      };
    });
}

/**
 * Split the touched slides, in deck order, into at most `groups` contiguous runs with about the
 * same number of comments each. Neighbouring slides often share a thread ("as on the previous
 * slide"), so keeping runs together keeps related comments with one agent.
 * @param {Array<{ id: string, weight: number }>} slides touched slides in deck order
 * @param {number} groups
 */
export function partitionSlides(slides, groups) {
  const count = Math.max(1, Math.min(groups, slides.length));
  const out = [];
  let remaining = slides.reduce((sum, slide) => sum + slide.weight, 0);
  let current = [];
  let load = 0;
  for (let i = 0; i < slides.length; i++) {
    const left = count - out.length;
    const target = remaining / left;
    const slide = slides[i];
    const slidesLeft = slides.length - i;
    if (current.length && left > 1 && (load + slide.weight / 2 > target || slidesLeft < left)) {
      out.push(current);
      remaining -= load;
      current = [];
      load = 0;
    }
    current.push(slide);
    load += slide.weight;
  }
  if (current.length) out.push(current);
  return out;
}

function describeItem(item, numberOf) {
  const where =
    item.kind === "add-after"
      ? item.add_at_start
        ? "new slide at the start of the deck"
        : `new slide after slide ${numberOf(item.slide_id)} (${item.slide_id})`
      : `slide ${numberOf(item.slide_id)} (${item.slide_id})${item.kind === "notes" ? ", its speaker notes" : ""}`;
  const lines = [`[n=${item.n}] ${where}`];
  if (item.kind === "direct-edit") {
    lines.push(`  a direct edit apply-ops could not apply: ${JSON.stringify(item.target)}`);
  }
  if (item.text) lines.push(`  on the text: "${item.text.replace(/\s+/g, " ").trim()}"`);
  if (item.selector) lines.push(`  element: ${item.selector}`);
  if (item.prompt) lines.push(`  comment: ${item.prompt.trim().replace(/\n/g, "\n    ")}`);
  if (item.attachments?.length) lines.push(`  attachments: ${item.attachments.join(", ")}`);
  return lines.join("\n");
}

/**
 * Plan a round for parallel sub-agents. Returns the plan; `write` also writes plan.json and the
 * group packs under `.rounds/NNNN.plan/`.
 * @param {string} deckDir
 * @param {string} round
 * @param {{ groups?: number, write?: boolean }} [options]
 */
export function planRound(deckDir, round, { groups = DEFAULT_GROUPS, write = true } = {}) {
  if (!isSplitDeck(deckDir)) {
    throw new AxiError(`${deckDir} is one deck.html, so only one agent can edit it at a time`, "VALIDATION_ERROR", [
      `Run \`${DECK_COMMAND} split ${deckDir}\` to give each slide its own file, then plan the round`,
    ]);
  }
  const roundFile = roundFileFor(deckDir, round);
  if (!existsSync(roundFile)) throw new AxiError(`No saved round at ${roundFile}`, "NOT_FOUND");
  const record = JSON.parse(readFileSync(roundFile, "utf8"));
  const direct = directEditsIn(record);
  if (direct.length && !record.direct_edits_applied) {
    throw new AxiError(
      `Round ${record.round} has ${direct.length} direct edit(s) not applied yet; they move, add and delete slides`,
      "VALIDATION_ERROR",
      [`Run \`${DECK_COMMAND} apply-ops ${deckDir} ${record.round}\` first, then plan the round`],
    );
  }
  const source = readSplitSource(deckDir);
  const table = slideFileTable(deckDir);
  const rowById = new Map(table.map((row) => [row.id, row]));
  const numberOf = (id) => rowById.get(id)?.n ?? "?";
  const items = roundItems(record, source.order);
  const lead = items.filter((item) => item.kind === "lead");
  const anchored = items.filter((item) => item.kind !== "lead");
  const weights = new Map();
  for (const item of anchored) weights.set(item.slide_id, (weights.get(item.slide_id) ?? 0) + 1);
  const touched = source.order.filter((id) => weights.has(id)).map((id) => ({ id, weight: weights.get(id) }));
  const runs = partitionSlides(touched, Math.max(1, Math.floor(groups)));
  const deckHtml = assembleSplitDeck(source);
  const design = resolveDeckDesign(deckDir);
  const planDir = planDirFor(roundFile);

  const groupList = runs.map((run, g) => {
    const ids = new Set(run.map((slide) => slide.id));
    const rows = run.map((slide) => /** @type {any} */ (rowById.get(slide.id)));
    const mine = anchored.filter((item) => ids.has(item.slide_id));
    const numbers = rows.map((row) => row.n);
    const label = numbers.length === 1 ? `slide ${numbers[0]}` : `slides ${numbers[0]}-${numbers.at(-1)}`;
    const pack = buildGroupPrompt(design, {
      deckDir,
      deckHtml,
      round: record.round,
      group: g + 1,
      groups: runs.length,
      label,
      slides: rows.map((row) => ({
        ...row,
        unit: source.units.get(row.id),
        css: source.css.get(row.id),
        notes: source.notes.get(row.id),
      })),
      items: mine.map((item) => describeItem(item, numberOf)).join("\n\n"),
    });
    return {
      group: g + 1,
      label,
      slides: rows.map((row) => ({ n: row.n, id: row.id, file: row.file, base: row.base, title: row.title })),
      items: mine.map((item) => item.n),
      pack: path.join(planDir, `group-${g + 1}.md`),
      pack_text: pack,
    };
  });

  const plan = {
    round: record.round,
    deck: deckDir,
    planned_at: new Date().toISOString(),
    groups: groupList.map(({ pack_text: _text, ...group }) => group),
    lead: lead.map((item) => ({ n: item.n, ...(item.note ? { note: item.note } : {}) })),
    slides: table.map((row) => ({ id: row.id, base: row.base })),
  };
  if (write) {
    mkdirSync(planDir, { recursive: true });
    for (const group of groupList) writeFileSync(group.pack, `${group.pack_text}\n`);
    writeFileSync(path.join(planDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  }
  return { plan, planDir, lead, groupList };
}

/**
 * The scope guard after the fan-out: which planned slides changed, which slides were added, and
 * any slide outside every group that changed or disappeared (a violation).
 * @param {string} deckDir
 * @param {string} round
 */
export function checkRound(deckDir, round) {
  const planFile = path.join(planDirFor(roundFileFor(deckDir, round)), "plan.json");
  if (!existsSync(planFile)) {
    throw new AxiError(`Round ${round} has no plan`, "NOT_FOUND", [
      `Run \`${DECK_COMMAND} round plan ${deckDir} ${round}\` first`,
    ]);
  }
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const now = new Map(slideFileTable(deckDir).map((row) => [row.id, row]));
  const before = new Map(plan.slides.map((slide) => [slide.id, slide.base]));
  const owner = new Map();
  for (const group of plan.groups) for (const slide of group.slides) owner.set(slide.id, group.group);
  const violations = [];
  for (const [id, base] of before) {
    const row = now.get(id);
    if (owner.has(id)) continue;
    if (!row) violations.push({ slide_id: id, problem: "removed, but no group owned it" });
    else if (row.base !== base)
      violations.push({ slide_id: id, slide: row.n, problem: "changed, but no group owned it" });
  }
  const order = [...now.keys()];
  const added = order.filter((id) => !before.has(id));
  const groups = plan.groups.map((group) => {
    const ids = group.slides.map((slide) => slide.id);
    const nearMine = (id) => {
      for (let i = order.indexOf(id) - 1; i >= 0; i--) if (before.has(order[i])) return ids.includes(order[i]);
      return false;
    };
    return {
      group: group.group,
      label: group.label,
      changed: ids.filter((id) => now.has(id) && now.get(id).base !== before.get(id)),
      unchanged: ids.filter((id) => now.has(id) && now.get(id).base === before.get(id)),
      removed: ids.filter((id) => !now.has(id)),
      added: added.filter(nearMine),
    };
  });
  const edited = deckHtmlEditedSinceBuild(deckDir);
  return {
    round: plan.round,
    ok: violations.length === 0 && !edited,
    groups,
    ...(violations.length ? { violations } : {}),
    ...(edited ? { deck_html_edited: "deck.html was edited directly; those edits are not in the slide files" } : {}),
    next_step: violations.length
      ? "A slide outside every group changed: find out which agent changed it and why before building; restore it from the round's snapshot if the change was not asked for."
      : `Run \`${DECK_COMMAND} build ${deckDir}\`, then \`${DECK_COMMAND} check ${deckDir}\` for overflow, then reply with \`${DECK_COMMAND} poll ${deckDir} --agent-reply-file <reply>\`.`,
  };
}

/** `deck round plan|check <deck> <round>` */
export function runRound(args) {
  const [mode, ...rest] = args;
  const usage = [
    `Run \`${DECK_COMMAND} round plan <deck> <round> [--groups ${DEFAULT_GROUPS}]\``,
    `Run \`${DECK_COMMAND} round check <deck> <round>\``,
  ];
  if (mode === "plan") {
    const { positional, flags } = parseArgs(rest, { values: ["groups"] });
    const [deckArg, round] = positional;
    if (!deckArg || !round) throw new AxiError("round plan needs a deck and a round", "VALIDATION_ERROR", usage);
    const groups = flags.groups === undefined ? DEFAULT_GROUPS : Number(flags.groups);
    if (!Number.isInteger(groups) || groups < 1)
      throw new AxiError("--groups must be a whole number >= 1", "VALIDATION_ERROR");
    const deckDir = deckDirFor(deckArg);
    const { plan, planDir, lead } = planRound(deckDir, round, { groups });
    return {
      round: plan.round,
      plan: path.join(planDir, "plan.json"),
      groups: plan.groups.map((group) => ({
        group: group.group,
        slides: group.label,
        comments: group.items.length,
        files: group.slides.map((slide) => slide.file).join(" "),
        pack: group.pack,
      })),
      ...(lead.length ? { lead: lead.map((item) => item.n) } : {}),
      next_step: [
        plan.groups.length > 1
          ? `Hand each group's pack to its own sub-agent, all at once. Claude Code: one Agent (Task) call per group in a single message, each told to read its pack and follow it. Codex: run one \`codex exec "$(cat <pack>)"\` per group in parallel shells (or work the groups one after another).`
          : "One group: apply it yourself from its pack.",
        "The sub-agents edit only their own slide files and do not build.",
        lead.length
          ? `Handle the lead items yourself afterwards (n ${lead.map((item) => item.n).join(", ")}): they name no slide or a slide that is gone, or change the whole deck.`
          : "",
        `When every group is done, run \`${DECK_COMMAND} round check ${deckDir} ${plan.round}\`, then one \`${DECK_COMMAND} build ${deckDir}\`, one \`${DECK_COMMAND} check ${deckDir}\` and one reply on the board.`,
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (mode === "check") {
    const { positional } = parseArgs(rest);
    const [deckArg, round] = positional;
    if (!deckArg || !round) throw new AxiError("round check needs a deck and a round", "VALIDATION_ERROR", usage);
    const result = checkRound(deckDirFor(deckArg), round);
    if (!result.ok) process.exitCode = 4;
    return result;
  }
  throw new AxiError("round needs plan or check", "VALIDATION_ERROR", usage);
}
