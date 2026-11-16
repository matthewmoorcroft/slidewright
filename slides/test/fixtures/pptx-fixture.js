// A small generated .pptx with one of each thing the PowerPoint import maps or reports, built
// with pptxgenjs (the library the export uses) and patched where pptxgenjs cannot go.
import pptxgen from "pptxgenjs";

import { createZip, readZip } from "../../src/zip.js";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const GIF_1PX = "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";

/** A small deck with one of each thing the import maps or reports. */
export async function fixturePptx() {
  // pptxgenjs's types declare the module, not the class its default export is.
  const PptxGen = /** @type {any} */ (pptxgen);
  const pptx = new PptxGen();
  pptx.layout = "LAYOUT_16x9";
  pptx.title = "Platform roadmap";
  pptx.defineSlideMaster({
    title: "TITLE_BODY",
    objects: [
      { placeholder: { options: { name: "title", type: "title", x: 0.5, y: 0.3, w: 9, h: 1 }, text: "" } },
      { placeholder: { options: { name: "body", type: "body", x: 0.5, y: 1.5, w: 9, h: 3.5 }, text: "" } },
    ],
  });
  pptx.defineSlideMaster({
    title: "TWO_BODIES",
    objects: [
      { placeholder: { options: { name: "title", type: "title", x: 0.5, y: 0.3, w: 9, h: 1 }, text: "" } },
      { placeholder: { options: { name: "left", type: "body", x: 0.5, y: 1.5, w: 4.3, h: 3.5 }, text: "" } },
      { placeholder: { options: { name: "right", type: "body", x: 5.2, y: 1.5, w: 4.3, h: 3.5 }, text: "" } },
    ],
  });
  pptx.defineSlideMaster({
    title: "TITLE_ONLY",
    objects: [{ placeholder: { options: { name: "title", type: "title", x: 0.5, y: 2, w: 9, h: 1 }, text: "" } }],
  });

  const cover = pptx.addSlide({ masterName: "TITLE_BODY" });
  cover.addText("Platform roadmap", { placeholder: "title" });
  cover.addText("Where we are going in 2027", { placeholder: "body" });

  const content = pptx.addSlide({ masterName: "TITLE_BODY" });
  content.addText("Why now", { placeholder: "title" });
  content.addText(
    [
      { text: "Costs doubled <fast>", options: { bullet: true, breakLine: true } },
      { text: "Mostly storage", options: { bullet: true, indentLevel: 1, bold: true, breakLine: true } },
      { text: "Read the plan", options: { bullet: true, hyperlink: { url: "https://example.com/plan" } } },
    ],
    { placeholder: "body" },
  );
  content.addNotes("Pause after the first point.");

  const columns = pptx.addSlide({ masterName: "TWO_BODIES" });
  columns.addText("Before and after", { placeholder: "title" });
  columns.addText([{ text: "Manual runs", options: { bullet: true } }], { placeholder: "left" });
  columns.addText([{ text: "Scheduled runs", options: { bullet: true } }], { placeholder: "right" });

  const table = pptx.addSlide({ masterName: "TITLE_ONLY" });
  table.addText("Options", { placeholder: "title" });
  table.addTable(
    [
      [{ text: "Option" }, { text: "Cost" }],
      [{ text: "Build" }, { text: "High" }],
    ],
    { x: 1, y: 2.5, w: 8 },
  );

  const chart = pptx.addSlide({ masterName: "TITLE_ONLY" });
  chart.addText("Growth", { placeholder: "title" });
  chart.addChart(pptx.ChartType.bar, [{ name: "Users", labels: ["Q1", "Q2"], values: [10, 20] }], {
    x: 1,
    y: 2,
    w: 6,
    h: 3,
  });

  const picture = pptx.addSlide();
  picture.addText("The new console", { x: 0.5, y: 0.2, w: 9, h: 0.6 });
  picture.addImage({ data: `image/png;base64,${PNG_1PX}`, x: 1, y: 1, w: 8, h: 4.4, altText: "Console screenshot" });

  const section = pptx.addSlide({ masterName: "TITLE_ONLY" });
  section.addText("Appendix", { placeholder: "title" });

  const shapes = pptx.addSlide({ masterName: "TITLE_ONLY" });
  shapes.addText("How it flows", { placeholder: "title" });
  shapes.addShape(pptx.ShapeType.roundRect, { x: 1, y: 2, w: 2, h: 1 });
  shapes.addText("Ingest", { shape: pptx.ShapeType.roundRect, x: 1, y: 2, w: 2, h: 1 });
  shapes.addImage({ data: `image/gif;base64,${GIF_1PX}`, x: 6, y: 2, w: 1, h: 1 });

  const bytes = /** @type {Buffer} */ (await pptx.write({ outputType: "nodebuffer" }));
  // pptxgenjs cannot hide a slide or add an animation; set both in the XML, as PowerPoint writes them.
  const files = readZip(bytes).map((entry) => {
    if (entry.name === "ppt/slides/slide7.xml") {
      const xml = entry.data.toString("utf8").replace("<p:sld ", '<p:sld show="0" ');
      return { name: entry.name, data: Buffer.from(xml) };
    }
    if (entry.name === "ppt/slides/slide2.xml") {
      const xml = entry.data.toString("utf8").replace("</p:sld>", "<p:timing><p:tnLst/></p:timing></p:sld>");
      return { name: entry.name, data: Buffer.from(xml) };
    }
    return entry;
  });
  return createZip(files);
}
