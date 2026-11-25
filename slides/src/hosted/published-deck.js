// Read a published deck's slides: the same `.slide` frames `deck hash` reads, each with its stable
// `data-slide-id`, a title, its visible text and its speaker notes. Results stay small so an agent
// reading through the hosting app pays for text, and gets a slide's HTML only when it asks.
import * as cheerio from "cheerio";

import { slideContentHash } from "../slide-hash.js";

const TEXT_LIMIT = 4000;

function squash(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Text of an element with a space between nodes, so `<h1>A</h1><p>B</p>` reads "A B". */
function textOf($, element) {
  const parts = [];
  const walk = (node) => {
    if (node.type === "text") parts.push(node.data);
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of $(element).toArray()) walk(node);
  return squash(parts.join(" "));
}

/**
 * Every slide of a deck.html, in order.
 * @param {string} html
 * @returns {{ number: number, slide_id: string | null, title: string, text: string, notes: string, hash: string, html: string }[]}
 */
export function readPublishedSlides(html) {
  const $ = cheerio.load(html);
  return $(".slide")
    .toArray()
    .map((element, i) => {
      const slide = $(element);
      const outer = $.html(element);
      const id = slide.attr("data-slide-id") ?? null;
      // Notes are emitted after their slide (`.speaker-notes[data-slide-notes]`) or inside it.
      const notes = [
        ...slide.find(".speaker-notes").toArray(),
        ...(id ? $(`.speaker-notes[data-slide-notes="${id.replace(/"/g, "")}"]`).toArray() : []),
      ];
      const notesText = squash([...new Set(notes)].map((node) => textOf($, node)).join(" "));
      const visible = slide.clone();
      visible.find(".speaker-notes, script, style, template").remove();
      const text = textOf($, visible);
      const heading = textOf($, visible.find("h1, h2").first());
      return {
        number: i + 1,
        slide_id: id,
        title: heading || text.slice(0, 80),
        text: text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text,
        notes: notesText,
        hash: slideContentHash(outer),
        html: outer,
      };
    });
}

/** The deck's title: its `<title>`, else the first slide's title. */
export function publishedDeckTitle(html, slides = readPublishedSlides(html)) {
  const $ = cheerio.load(html);
  return squash($("title").first().text()) || slides[0]?.title || "Untitled deck";
}

/**
 * One slide by its `data-slide-id` or its 1-based number.
 * @param {ReturnType<typeof readPublishedSlides>} slides
 * @param {string | number} key
 */
export function findPublishedSlide(slides, key) {
  const wanted = String(key ?? "").trim();
  return slides.find((slide) => slide.slide_id === wanted) ?? slides.find((slide) => String(slide.number) === wanted);
}
