# Sample deck: Streaming, step by step

A 5-slide deck in the `neutral` pack that shows the motion vocabulary on Spark Structured Streaming explainers. The README's "Slides that move" paragraph describes each attribute.

- **Slide 1, a step build.** The reference architecture arrives lane by lane (`data-step`, with `data-effect="draw"` on the connectors).
- **Slide 2, a scene that changes per step.** Watermarks and the state store: the watermark moves with `data-before` in the slide's own CSS, rows enter and leave the state store, and when a window closes its rows travel to the table sink (`data-step-transition="morph"`, the same `data-morph` name in both tables).
- **Slides 3 and 4, a morph between two slides.** Micro-batch becomes Real-Time Mode: the title, the panel and each task glide to their new places (`data-transition="morph"` on slide 4, `data-morph` names on both).
- **Slide 5, a cycle.** One trigger moves one micro-batch from Kafka offsets to a table commit, then starts again (`data-play="cycle"`, `data-play-every="1300"`, with `data-hold<N>` on the steps that need longer).

In Present, → and ← walk the steps, **M** turns motion off or on, and **A** switches the current slide between steps and a cycle (try it on slide 5). A viewer who asks for reduced motion gets fades, and slide 5 then waits for → instead of cycling. Every export, the Edit page and `deck check` see each slide finished.

The README's animation (`docs/media/how-it-works.gif`) presents slides 1 to 5 of this deck, with its cycle sped up to fit. `deck check` warns about small diagram labels; it measures every step of slides 1, 2, 3 and 5 and finds no defect at any of them.

Present it:

```sh
cp -R examples/streaming-motion ~/Documents/decks/streaming-motion
slidewright deck theme ~/Documents/decks/streaming-motion      # writes theme/ from the pack
slidewright deck present ~/Documents/decks/streaming-motion    # writes deck.present.html
open ~/Documents/decks/streaming-motion/deck.present.html
```
