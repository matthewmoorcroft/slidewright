# Sample deck: Cleaner air, sooner

A 17-slide sample deck in the `neutral` pack, about a city that turns street air sensors into public alerts. The city, the sensors and every number are illustrative; there is no customer and no real data. It shows what the pack can do: a cover, an agenda built from the deck's structure, section dividers, one big number, a line chart and a bar chart drawn in SVG, an architecture diagram, a bento grid, a metric strip, a data table, a from-and-to comparison, a timeline, a quote and a closing slide.

The README's animation (`docs/media/how-it-works.gif`) is recorded on this deck, so it keeps two things for the recorded review round:

- **Slide 8's title runs to two lines.** `deck lint` and `deck check` warn about it, and the recorded round asks the agent to shorten it.
- **Slides 10 to 12 are three versions of one results slide** (metric strip, bar chart, table). The review shows **Keep this version** on each.

Open a copy:

```sh
cp -R examples/cleaner-air ~/Documents/decks/cleaner-air
slidewright deck theme ~/Documents/decks/cleaner-air      # writes theme/ from the pack
slidewright deck review ~/Documents/decks/cleaner-air     # builds the review file
slidewright ~/Documents/decks/cleaner-air/deck.review.html
```

Or present it straight away with `slidewright deck present ~/Documents/decks/cleaner-air` after `deck theme`.
