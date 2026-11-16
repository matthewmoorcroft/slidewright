# Design principles

<!-- Generated from principles.json by pnpm run build:designs. Edit principles.json, not this file. -->

Plain, readable slides: one point per slide, short items that fill the frame, and a single accent colour used sparingly.

- One point per slide: a short title, the point in the lead line
- Short items that fill the frame, never shrunk text
- One accent colour, used sparingly

## Layout and use of space

- Use the full 1280x720 frame between the margins. When content is short, give it a bigger layout rather than leaving a small block in the middle.
- Three or more related items are a grid of cards or a diagram, not a list.
- Parallel topics get the same layout, in the same order.

## Choosing a layout

- Let the shape of the content suggest a layout. The pairings below are starting points to take inspiration from, not a map every slide must follow: combine, adapt or leave them when the content asks for something else. `deck templates` lists every layout the pack has.
- One number that carries the point: `hero-metric`. Two to four numbers of equal weight: `metric-strip`. One result with the parts that made it: `bento`.
- Parallel ideas of equal weight: `card-grid`. Options placed on two dimensions: `matrix`. Options weighed on the same criteria: `comparison`, `pros-cons` or `decision-table`. Rows of figures with no option to recommend: `data-table`.
- Before and after: `before-after` for two cards with the same rows, or `from-to` when each aspect reads across on a row of its own.
- Things in order: `timeline` for dated milestones, `steps` for a procedure that needs a line per step, `flow` for what moves between a few parts, `flow-loop` when something comes back to an earlier part (a retry, a feedback loop), and `architecture` for a reference architecture in lanes from sources to consumers.
- Someone else's words: `quote`. One claim with its support: `content`.
- The layout rule still holds: parallel topics get the same design, whatever shape each one's content has.

Do:

- Picking a layout for what the slide has to show, then adjusting it to fit
- A lighter layout (a quote, one number) after a run of dense slides

Don't:

- Giving every slide about a topic the same layout because that topic usually gets it
- Bending content into a layout that does not fit it, such as five numbers in a hero-metric

## Density and readability

- One point per slide: the title names the topic in a few words and the lead line states the point.
- Short items: a name and one line each. Over the budget, split the slide instead of shrinking the text.
- Say each point once.

## Colour

- Neutral grounds and dark text carry the slide; the accent marks at most two elements per slide.
- A colour keeps one meaning across the deck.

## Wording

- Sentence-case titles with no closing period.
- No emoji: use the pack's icons beside a text label, when the pack has icons.

## What each colour means
| Colour | Token | Meaning |
| --- | --- | --- |
| Heading | `--heading` | Titles and emphasis |
| Muted text | `--text-muted` | Copy and secondary lines |
| Ground | `--slide-bg` | The slide ground |
| Accent | `--accent` | The one thing the slide is about, at most two elements |

## What each type size is for
| Token | Used for |
| --- | --- |
| `--fs-display` | Cover title |
| `--fs-heading` | Slide title |
| `--fs-body` | Copy and bullets (the floor) |
| `--fs-caption` | Captions and footers |

## Checked by `slidewright deck lint`

- No emoji.
- At most 90 words of copy per slide.
- No paragraph or text block over 35 words.
- At most 6 items in a list.
- At most 20 words in a list item.
- At most 15 words in a table cell.
- At most 3 clauses joined by semicolons in one line; one fact per line.
- At most 6 steps in a slide's build.
- Text keeps at least 4.5:1 contrast with what it sits on (large text 3:1); `slidewright deck check` measures it.
