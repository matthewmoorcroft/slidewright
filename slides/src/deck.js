import * as cheerio from "cheerio";

export function enumerateSlides(html) {
  const $ = cheerio.load(html);
  const out = [];
  $(".slide").each((i, el) => {
    out.push({ index: i + 1, id: $(el).attr("id") ?? null });
  });
  return out;
}
