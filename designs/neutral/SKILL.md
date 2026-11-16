---
name: neutral-slides
description: Use this design pack to author unbranded 1280x720 slides. It is the starting point for building a new brand pack.
---

Read `README.md` for the palette, type and voice, then compose slides from `colors_and_type.css`, `slides.css` and the templates in `templates/`.

## Slide scaffolds

Every slide is `<div class="slide …">`, fixed at 1280x720. Pick one scaffold per slide:

- **`slide-cover`**: the opening slide. The `h1` is the deck title with one accent word wrapped in `<span>`; `.subtitle` holds a one-line promise.
- **`slide-section`**: a dark divider with a centred `h2` and `<div class="accent-bar">` along the base. Add **`subsection`** for a lighter subsection divider with a `divider-kicker` naming its section, and **`appendix`** for the appendix divider.
- **`slide-content`**: the workhorse. `<div class="eyebrow">` names the section and subsection (`SECTION · SUBSECTION`, from the deck's structure), the `h2` names the topic in three to six words, and a `lead` line under it states the point.
- Add **`dark`** to a cover or content slide for a high-impact dark slide.

This pack has no logo. If a deck needs one, list the image under `materials` in `deck.json` and place it as `<img class="deck-logo">` (top-right) on content slides.

`lavish-axi deck template <name>` prints any template's slide with its asset paths already pointing at the deck's `theme/` folder.

## Components

Full-slide layouts: `card-grid` of `track-card`s (`track-1`, `track-2`, `track-3`, `track-caution`, `track-emphasis`) with a `kicker`, an `h3` and a `ul` or `cap-list`; `applies` chip rows; `mark-list` pros and cons; `table.decision` with a `recommended` column; `metric-strip`; `code-callout`; `agenda` built from the deck's structure; `card-grid tiles` with a `card-num` and ruled rows; `hero-metric`, `bento`, `quote`, `matrix`, `from-to`, `timeline` (`milestone`s, `now` for the current one) and `steps`; `lanes` of `lane`s joined by `lane-link`s (each labelled with what moves), with `lane-bands` under them, for a reference architecture (the `architecture` template builds lane by lane in Present with `data-step`; keep the build or take the attributes out); and `fill` for the layout under the title. The templates show each one, and every template passes `deck check`.

Classic components: `bullet-list` (accent dots; `li.indent` for a second level), `two-col` with `col` children, `card` (with `h3` and `p`), `tag`, `code-block` (use `<pre class="code-block">` with `kw`, `str`, `fn` and `cm` spans), `check-mark` and `x-mark`, `diagram-box` (variants `inverse`, `accent`, `positive`, `muted`, `outline`) with `arrow-right`, tables (`table.data` for plain figures with `.num` on the figure columns, `table.decision` for options with one recommended column), `chart-container`, `slide-footer` and `footer-num`.

## Colour and icons

- Use semantic tokens (`var(--accent)`, `var(--heading)`, `var(--text-muted)`, `var(--surface)`, `var(--line)`) in bespoke CSS. Raw hex belongs only inside inline SVG diagrams.
- This pack ships no icon library. Draw simple inline SVG icons with `class="icon"` and `fill="currentColor"`, tinted with `icon-accent`, `icon-muted`, `icon-positive` or `icon-negative`, and always beside a text label.
- No emoji anywhere on a slide.
