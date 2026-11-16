// The lint result for a deck: every rules layer that applies (rules.js), the deck's structure
// (sections.js) and the structural checks, shaped for CLI output. `deck lint`, `deck check` and
// `deck review` all report through here, so they always agree.
import path from "node:path";

import * as cheerio from "cheerio";

import { chartJsMissing } from "./charts.js";
import { DECK_COMMAND } from "./identity.js";
import { lintDeck, PRINCIPLES_MD, summarizeFindings } from "./principles.js";
import { resolveRules } from "./rules.js";
import { agendaOf, placeSlides } from "./sections.js";
import { templateSamples } from "./templates.js";
import { readDeckValues, valueFindings } from "./values.js";

/** The deck's slide ids in order, for placing them in its structure. */
function slideIdsOf(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .filter((element) => $(element).parents(".slide").length === 0)
    .map((element) => String($(element).attr("data-slide-id") ?? ""));
}

/** The deck's bound values, or the reason they could not be read (a lint error, never a throw). */
function deckValuesOrError(deckDir) {
  try {
    return readDeckValues(deckDir);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * @param {any} design  resolveDeckDesign() output
 * @param {string} html  the deck's slides (deck.html, or a split deck's assembled source)
 * @param {{ setExitCode?: boolean }} [options]
 */
export function lintReport(design, html, { setExitCode = false } = {}) {
  const rules = resolveRules(design);
  const structure = design.config.structure ?? null;
  const placed = structure ? placeSlides(structure, slideIdsOf(html)) : null;
  const findings = lintDeck(html, rules.principles, {
    checks: rules.checks,
    titles: rules.titles,
    samples: templateSamples(design.pack),
    sections: placed?.bySlide ?? null,
    ...(structure ? { agenda: agendaOf(structure) } : {}),
  });
  findings.push(...valueFindings(html, deckValuesOrError(design.dir)));
  if (chartJsMissing(html)) {
    findings.push({
      slide: null,
      slide_id: null,
      check: "charts",
      severity: "warning",
      message: `a slide draws a chart but the deck loads no Chart.js; \`${DECK_COMMAND} review ${design.dir}\` adds it`,
      excerpt: "",
    });
  }
  const { errors, warnings } = summarizeFindings(findings);
  if (setExitCode && errors > 0) process.exitCode = 4;
  return {
    pack: design.pack.name,
    checked: true,
    ...(rules.profile ? { profile: rules.profile } : {}),
    errors,
    warnings,
    findings: findings.map(({ slide, check, severity, message, excerpt }) => ({
      slide,
      check,
      severity,
      message,
      excerpt,
    })),
    ...(placed?.problems.length ? { structure_problems: placed.problems } : {}),
    ...(findings.length
      ? {
          help: [
            rules.principles
              ? `The pack's rules are in ${path.join(design.pack.dir, PRINCIPLES_MD)}; \`${DECK_COMMAND} rules ${design.dir}\` shows every layer`
              : `\`${DECK_COMMAND} rules ${design.dir}\` shows every layer that applies`,
          ],
        }
      : {}),
  };
}
