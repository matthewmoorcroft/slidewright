/* global document, getComputedStyle, Node */
// The browser half of the PowerPoint export. `extractSlide` runs inside the rendered deck (puppeteer
// serializes it with toString, so it closes over nothing) and reads one slide's layout into plain
// records that pptx-build.js turns into PowerPoint objects:
//
//   shape   a filled or outlined box (a card, a rule, a pill, a border side)
//   text    a text box of paragraphs of styled runs, placed where the browser laid the text out
//   image   a PNG, JPEG or GIF whose bytes can be embedded as they are
//   raster  an element to photograph: `whole` (it and everything in it, such as an inline SVG
//           diagram, a chart canvas or a rotated block) or `own` (only its own painting, such as a
//           gradient or a ::before ornament, with its children left to map natively)
//
// Coordinates are CSS pixels from the slide's top-left corner. Every raster element gets a
// `data-sw-shot` token so the Node side can isolate and photograph it after extraction.

/**
 * @param {number} slideNumber 1-based index among the deck's top-level slides
 * @returns {Record<string, any> | null}
 */
export function extractSlide(slideNumber) {
  const slides = Array.from(document.querySelectorAll(".slide")).filter(
    (el) => !(el.parentElement && el.parentElement.closest(".slide")),
  );
  const slide = slides[slideNumber - 1];
  if (!slide) return null;
  const origin = slide.getBoundingClientRect();
  const W = origin.width;
  const H = origin.height;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "LINK", "META", "TITLE"]);
  const WHOLE_TAGS = new Set(["SVG", "CANVAS", "VIDEO", "IFRAME", "OBJECT", "EMBED", "MATH", "AUDIO"]);
  const items = [];
  // The element each item comes from, for its build (`buildOf`).
  const owners = [];
  let owner = slide;
  const emit = (item) => {
    items.push(item);
    owners.push(owner);
  };
  // Builds a slide's parts cannot carry natively: a step inside a line of text, or inside a part
  // photographed whole (an SVG diagram's step groups, say).
  let stepsInText = false;
  let stepsInPicture = "";
  const STEP_MARK = "[data-step], [data-step-out]";
  let shots = 0;
  let editableChars = 0;

  let probe = null;
  // A computed colour is rgb() or rgba(), except that Chrome keeps a color-mix() as color(srgb r g b)
  // in 0-1 channels, and an oklab(), oklch(), lab() or other colour space as written; those are read
  // back in sRGB from a canvas pixel.
  function channels(text) {
    const numbers = (list) =>
      list
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map((part) => (part.endsWith("%") ? parseFloat(part) / 100 : Number(part)));
    const rgb = /rgba?\(([^)]+)\)/.exec(text);
    if (rgb) {
      const [r, g, b, a = 1] = numbers(rgb[1]);
      return [r, g, b, a];
    }
    const srgb = /color\(srgb\s+([^)]+)\)/.exec(text);
    if (srgb) {
      const [r, g, b, a = 1] = numbers(srgb[1]);
      return [r * 255, g * 255, b * 255, a];
    }
    const other = /\b(?:color|oklab|oklch|lab|lch)\([^)]*\)/.exec(text);
    if (!other) return null;
    probe = probe || document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!probe) return null;
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = "rgba(0, 0, 0, 0)";
    probe.fillStyle = other[0];
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  }

  function parseColor(value) {
    const parts = channels(String(value || ""));
    if (!parts) return null;
    const [r, g, b, a] = parts;
    if (![r, g, b, a].every((n) => Number.isFinite(n)) || a <= 0) return null;
    const hex = [r, g, b]
      .map((n) =>
        Math.round(Math.max(0, Math.min(255, n)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
    return { color: hex.toUpperCase(), alpha: a };
  }

  function relRect(rect) {
    const x = Math.max(0, rect.left - origin.left);
    const y = Math.max(0, rect.top - origin.top);
    const right = Math.min(W, rect.right - origin.left);
    const bottom = Math.min(H, rect.bottom - origin.top);
    if (right - x < 0.5 || bottom - y < 0.5) return null;
    return { x, y, w: right - x, h: bottom - y };
  }

  function shotToken(el, mode, reason, rect) {
    const token = `s${slideNumber}-${++shots}`;
    el.setAttribute("data-sw-shot", token);
    emit({ type: "raster", token, mode, reason, ...rect });
  }

  function hasTransformBeyondTranslate(cs) {
    const t = cs.transform;
    if (!t || t === "none") return false;
    const m = /matrix\(([^)]+)\)/.exec(t);
    if (!m) return true;
    const [a, b, c, d] = m[1].split(",").map(Number);
    return Math.abs(a - 1) > 0.001 || Math.abs(b) > 0.001 || Math.abs(c) > 0.001 || Math.abs(d - 1) > 0.001;
  }

  // Why an element cannot be mapped to native objects and must be photographed whole, or "".
  function wholeReason(el, cs) {
    const tag = el.tagName.toUpperCase();
    if (tag === "SVG") return "svg";
    if (tag === "CANVAS") return "chart";
    if (WHOLE_TAGS.has(tag)) return tag.toLowerCase();
    if (hasTransformBeyondTranslate(cs)) return "transform";
    if (cs.filter && cs.filter !== "none") return "filter";
    if (cs.clipPath && cs.clipPath !== "none") return "clip-path";
    const mask = cs.maskImage || cs.webkitMaskImage;
    if (mask && mask !== "none") return "mask";
    if (cs.mixBlendMode && cs.mixBlendMode !== "normal") return "blend";
    const clip = cs.backgroundClip || cs.webkitBackgroundClip;
    if (clip === "text") return "gradient-text";
    if (cs.writingMode && !cs.writingMode.startsWith("horizontal")) return "vertical-text";
    return "";
  }

  function pseudoPaints(el, which) {
    const ps = getComputedStyle(el, which);
    if (!ps || ps.content === "none" || ps.content === "normal" || ps.display === "none") return false;
    if (ps.content !== '""' && ps.content !== "''") return true;
    const bg = parseColor(ps.backgroundColor);
    return (
      Boolean(bg) ||
      ps.backgroundImage !== "none" ||
      parseFloat(ps.borderTopWidth) > 0 ||
      parseFloat(ps.borderLeftWidth) > 0
    );
  }

  // The softest outer shadow of a box, which is the one a reader notices.
  function parseShadow(value) {
    if (!value || value === "none") return null;
    let best = null;
    for (const part of value.split(/,(?![^(]*\))/)) {
      if (/\binset\b/.test(part)) continue;
      const color = parseColor(part);
      const lengths = (part.replace(/rgba?\([^)]*\)/, "").match(/-?[\d.]+px/g) || []).map(parseFloat);
      if (!color || lengths.length < 2) continue;
      const [x, y, blur = 0] = lengths;
      if (!best || blur > best.blur) best = { x, y, blur, color: color.color, alpha: color.alpha };
    }
    return best;
  }

  function side(cs, name) {
    const width = parseFloat(cs[`border${name}Width`]) || 0;
    const style = cs[`border${name}Style`];
    const color = parseColor(cs[`border${name}Color`]);
    if (width <= 0 || style === "none" || style === "hidden" || !color) return null;
    return { width, style, ...color };
  }

  function decorate(el, cs, rect, opacity) {
    // A percentage radius ("50%" for a circle) is a share of the box, not pixels.
    const radii = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((corner) => {
      const value = String(cs[`border${corner}Radius`] || "");
      const n = parseFloat(value) || 0;
      return value.trim().endsWith("%") ? (n / 100) * Math.min(rect.w, rect.h) : n;
    });
    const sides = ["Top", "Right", "Bottom", "Left"].map((name) => side(cs, name));
    const fill = parseColor(cs.backgroundColor);
    const complexBorder = sides.some((s) => s && !["solid", "dashed", "dotted"].includes(s.style));
    const unevenRadius = radii.some((r) => Math.abs(r - radii[0]) > 0.5);
    const pseudo = pseudoPaints(el, "::before") || pseudoPaints(el, "::after");
    if (cs.backgroundImage !== "none" || pseudo || complexBorder || (unevenRadius && (fill || sides.some(Boolean)))) {
      shotToken(el, "own", cs.backgroundImage !== "none" ? "background" : pseudo ? "ornament" : "border", rect);
      return;
    }
    const same =
      sides.every(Boolean) &&
      sides.every((s) => s.width === sides[0].width && s.color === sides[0].color && s.style === sides[0].style);
    const radius = Math.min(radii[0], rect.w / 2, rect.h / 2);
    if (fill || same) {
      emit({
        type: "shape",
        ...rect,
        radius,
        fill: fill ? { color: fill.color, alpha: fill.alpha * opacity } : null,
        line: same
          ? { color: sides[0].color, alpha: sides[0].alpha * opacity, width: sides[0].width, dash: sides[0].style }
          : null,
        shadow: fill ? parseShadow(cs.boxShadow) : null,
      });
    }
    if (same) return;
    // A single accent side, or sides that differ, become thin bars along the box.
    const [top, right, bottom, left] = sides;
    const bars = [
      top && { x: rect.x, y: rect.y, w: rect.w, h: top.width, s: top },
      bottom && { x: rect.x, y: rect.y + rect.h - bottom.width, w: rect.w, h: bottom.width, s: bottom },
      left && { x: rect.x, y: rect.y, w: left.width, h: rect.h, s: left },
      right && { x: rect.x + rect.w - right.width, y: rect.y, w: right.width, h: rect.h, s: right },
    ].filter(Boolean);
    for (const bar of bars) {
      emit({
        type: "shape",
        x: bar.x,
        y: bar.y,
        w: bar.w,
        h: bar.h,
        radius: 0,
        fill: { color: bar.s.color, alpha: bar.s.alpha * opacity },
        line: null,
      });
    }
  }

  const BLOCKISH = /^(block|flex|grid|table|list-item|flow-root|table-.*)$/;
  function isFlowInline(el, cs) {
    if (el.tagName === "BR") return true;
    if (cs.display === "inline" || cs.display === "contents") return !wholeReason(el, cs) && el.tagName !== "IMG";
    if (cs.display.startsWith("inline-")) {
      // A plain inline-block reads as text; one with a box of its own is laid out as its own unit.
      const boxed =
        parseColor(cs.backgroundColor) ||
        cs.backgroundImage !== "none" ||
        parseFloat(cs.borderTopWidth) > 0 ||
        parseFloat(cs.borderLeftWidth) > 0 ||
        parseFloat(cs.paddingLeft) > 2;
      if (boxed || wholeReason(el, cs) || el.tagName === "IMG") return false;
      return Array.from(el.children).every((child) => !BLOCKISH.test(getComputedStyle(child).display));
    }
    return false;
  }

  function transformText(text, cs) {
    if (cs.textTransform === "uppercase") return text.toUpperCase();
    if (cs.textTransform === "lowercase") return text.toLowerCase();
    if (cs.textTransform === "capitalize")
      return text.replace(/(^|\s)(\S)/g, (_, space, ch) => space + ch.toUpperCase());
    return text;
  }

  // A generic CSS family names no font PowerPoint or Google Slides has (Google renders it in
  // Arial), so it becomes the common font of its kind.
  const GENERIC_FONTS = {
    monospace: "Courier New",
    "ui-monospace": "Courier New",
    "sans-serif": "Arial",
    "ui-sans-serif": "Arial",
    "system-ui": "Arial",
    "-apple-system": "Arial",
    serif: "Times New Roman",
    "ui-serif": "Times New Roman",
  };

  function runStyle(el, cs, opacity) {
    const color = parseColor(cs.color) || { color: "000000", alpha: 1 };
    const first = (cs.fontFamily.split(",")[0] || "").replace(/["']/g, "").trim();
    const family = GENERIC_FONTS[first.toLowerCase()] || first;
    const deco = cs.textDecorationLine || cs.textDecoration || "";
    const link = el.closest("a[href]");
    const highlight = cs.display === "inline" ? parseColor(cs.backgroundColor) : null;
    return {
      font: family,
      size: parseFloat(cs.fontSize) || 16,
      color: color.color,
      alpha: color.alpha * opacity,
      bold: (parseInt(cs.fontWeight, 10) || 400) >= 600,
      italic: cs.fontStyle === "italic" || cs.fontStyle.startsWith("oblique"),
      underline: deco.includes("underline"),
      strike: deco.includes("line-through"),
      spacing: cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing) || 0,
      link: link && /^https?:|^mailto:/i.test(link.getAttribute("href") || "") ? link.href : "",
      highlight: highlight && highlight.alpha > 0.2 ? highlight.color : "",
    };
  }

  const consumed = new Set();

  // The runs of `root`'s own inline content, split into segments at every block child, and whether
  // a block child in the flow (rather than an absolute one) did any splitting.
  function collectSegments(root, rootCs, opacity) {
    const segments = [];
    let blockChild = false;
    let current = { runs: [], nodes: [] };
    const flush = () => {
      if (current.runs.some((run) => !run.br && run.text.trim())) segments.push(current);
      current = { runs: [], nodes: [] };
    };
    const visit = (el, cs) => {
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          const pre = cs.whiteSpace.startsWith("pre") || cs.whiteSpace === "break-spaces";
          const raw = node.textContent || "";
          if (!raw) continue;
          const style = runStyle(el, cs, opacity);
          if (pre) {
            raw.split("\n").forEach((line, i) => {
              if (i > 0) current.runs.push({ br: true });
              if (line) current.runs.push({ text: transformText(line, cs), ...style });
            });
          } else current.runs.push({ text: transformText(raw.replace(/\s+/g, " "), cs), ...style });
          current.nodes.push(node);
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const child = /** @type {HTMLElement} */ (node);
          if (SKIP_TAGS.has(child.tagName) || child.classList.contains("speaker-notes")) continue;
          const ccs = getComputedStyle(child);
          if (ccs.display === "none") continue;
          if (child.tagName === "BR") {
            current.runs.push({ br: true });
            consumed.add(child);
          } else if (isFlowInline(child, ccs)) {
            consumed.add(child);
            if (child.matches(STEP_MARK) || child.querySelector(STEP_MARK)) stepsInText = true;
            if (ccs.visibility !== "hidden") {
              // A margin beside an inline element is a gap in the line, which a run can only say
              // as a space; a sliver of margin is spacing, not a gap.
              const gap = (name) => parseFloat(ccs[`margin${name}`]) >= (parseFloat(ccs.fontSize) || 16) * 0.15;
              if (gap("Left")) current.runs.push({ text: " ", ...runStyle(el, cs, opacity) });
              visit(child, ccs);
              if (gap("Right")) current.runs.push({ text: " ", ...runStyle(el, cs, opacity) });
            }
          } else if (BLOCKISH.test(ccs.display) || ccs.position === "absolute" || ccs.position === "fixed") {
            if (ccs.position !== "absolute" && ccs.position !== "fixed") blockChild = true;
            flush();
          }
          // Anything else (an icon, an image, a boxed inline-block) is walked on its own and the
          // text flows around it.
        }
      }
    };
    visit(root, rootCs);
    flush();
    return { segments, blockChild };
  }

  function tidy(runs) {
    // Collapse the spaces between runs the way the browser does, and trim each line's ends.
    const out = [];
    let atLineStart = true;
    for (const run of runs) {
      if (run.br) {
        const last = out[out.length - 1];
        if (last && !last.br) last.text = last.text.replace(/ +$/, "");
        out.push(run);
        atLineStart = true;
        continue;
      }
      let text = run.text;
      if (atLineStart) text = text.replace(/^ +/, "");
      const last = out[out.length - 1];
      if (last && !last.br && / $/.test(last.text)) text = text.replace(/^ +/, "");
      if (!text) continue;
      out.push({ ...run, text });
      atLineStart = false;
    }
    const last = out[out.length - 1];
    if (last && !last.br) last.text = last.text.replace(/ +$/, "");
    while (out.length && (out[out.length - 1].br || !out[out.length - 1].text)) out.pop();
    return out;
  }

  // The box around the text's glyphs, and the tallest glyph box on a line (`glyphs`), which is
  // taller than the line itself when the line-height is tighter than the font's own.
  function unionRect(nodes) {
    let box = null;
    const range = document.createRange();
    for (const node of nodes) {
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width < 0.5 || r.height < 0.5) continue;
        box = box
          ? {
              left: Math.min(box.left, r.left),
              top: Math.min(box.top, r.top),
              right: Math.max(box.right, r.right),
              bottom: Math.max(box.bottom, r.bottom),
              glyphs: Math.max(box.glyphs, r.height),
            }
          : { left: r.left, top: r.top, right: r.right, bottom: r.bottom, glyphs: r.height };
      }
    }
    return box;
  }

  const BLOCK_FLOW = /^(block|list-item|inline-block|flow-root)$/;
  const px = (cs, name) => parseFloat(cs[name]) || 0;

  // Where a text box goes. Text that is all of a block's content starts at its content box, so the
  // box is the element's border box with its padding and border as the insets (and wide enough for
  // text that overflows it), and its width is where the browser wrapped it (`wraps`, with its widest
  // line). Other text, such as a flex item's or text between blocks, is placed from its glyphs,
  // moved out to its line boxes. Either way the box starts at the first line box's top, as exact
  // line spacing (the line-height) expects, not at the glyphs' taller box above it.
  function textPlacement(el, cs, glyphs, whole, lineHeight) {
    const leading = lineHeight > 0 ? (lineHeight - glyphs.glyphs) / 2 : 0;
    const lines = { ...glyphs, top: glyphs.top - leading, bottom: glyphs.bottom + leading };
    if (whole && BLOCK_FLOW.test(cs.display) && px(cs, "textIndent") === 0) {
      const own = el.getBoundingClientRect();
      const inset = {
        l: px(cs, "paddingLeft") + px(cs, "borderLeftWidth"),
        t: px(cs, "paddingTop") + px(cs, "borderTopWidth"),
        r: px(cs, "paddingRight") + px(cs, "borderRightWidth"),
        b: px(cs, "paddingBottom") + px(cs, "borderBottomWidth"),
      };
      const rect = relRect({
        left: Math.min(own.left, lines.left - inset.l),
        top: own.top,
        right: Math.max(own.right, lines.right + inset.r),
        bottom: Math.max(own.bottom, lines.bottom + inset.b),
      });
      const wraps = lines.bottom - lines.top > (lineHeight || glyphs.glyphs) * 1.5;
      return rect && { ...rect, inset, wraps, widest: glyphs.right - glyphs.left };
    }
    const rect = relRect(lines);
    return rect && { ...rect, inset: { l: 0, t: 0, r: 0, b: 0 }, wraps: false };
  }

  function listBullet(el, cs) {
    if (cs.display !== "list-item" || cs.listStyleType === "none") return null;
    const list = el.parentElement;
    const ordered = list && list.tagName === "OL";
    const indent = Math.min(40, Math.max(14, (parseFloat(cs.fontSize) || 16) * 1.25));
    if (!ordered) return { type: "bullet", indent };
    const siblings = Array.from(list.children).filter((child) => child.tagName === "LI");
    const start = Number(list.getAttribute("start")) || 1;
    return { type: "number", start: start + siblings.indexOf(el), indent };
  }

  function emitText(el, cs, opacity) {
    const { segments, blockChild } = collectSegments(el, cs, opacity);
    const lineHeight = cs.lineHeight === "normal" ? 0 : parseFloat(cs.lineHeight) || 0;
    segments.forEach((segment, index) => {
      const runs = tidy(segment.runs);
      if (!runs.length) return;
      const box = unionRect(segment.nodes);
      if (!box) return;
      const rect = textPlacement(el, cs, box, segments.length === 1 && !blockChild, lineHeight);
      if (!rect) return;
      // A list item's marker belongs to its first line only.
      const bullet = index === 0 ? listBullet(el, cs) : null;
      const align = ["center", "right", "end", "justify"].includes(cs.textAlign)
        ? cs.textAlign === "end"
          ? "right"
          : cs.textAlign
        : "left";
      editableChars += runs.reduce((n, run) => n + (run.text ? run.text.length : 0), 0);
      emit({ type: "text", ...rect, align, lineHeight, bullet, runs });
    });
  }

  function simpleImage(el, cs) {
    if (el.tagName !== "IMG") return null;
    const src = el.currentSrc || el.getAttribute("src") || "";
    const raster = /^data:image\/(png|jpe?g|gif);/i.test(src) || /^file:.*\.(png|jpe?g|gif)(\?.*)?$/i.test(src);
    const radius = parseFloat(cs.borderTopLeftRadius) || 0;
    const fit = cs.objectFit;
    if (!raster || radius > 0 || !["fill", "contain", "cover", "none", "scale-down"].includes(fit)) return null;
    // Embedded as is, a picture fills its box, so a letterboxed or cropped one is photographed.
    const box = el.getBoundingClientRect();
    const natural = el.naturalWidth / Math.max(1, el.naturalHeight);
    const shown = box.width / Math.max(1, box.height);
    if (fit !== "fill" && Math.abs(natural - shown) / shown > 0.01) return null;
    return { src };
  }

  function textIn(el) {
    return (el.textContent || "").replace(/\s+/g, "").length;
  }

  let rasterText = 0;
  let rasterArea = 0;

  function walk(el, inheritedOpacity) {
    if (SKIP_TAGS.has(el.tagName) || el.classList.contains("speaker-notes") || el.classList.contains("ls-notes"))
      return;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return;
    const opacity = inheritedOpacity * (parseFloat(cs.opacity) || 0);
    if (opacity <= 0.01) return;
    const visible = cs.visibility !== "hidden" && cs.visibility !== "collapse";
    const rect = relRect(el.getBoundingClientRect());
    owner = el;
    if (el !== slide && !consumed.has(el)) {
      const reason = wholeReason(el, cs);
      const image = !reason ? simpleImage(el, cs) : null;
      if (reason || el.tagName === "IMG") {
        if (rect && visible) {
          if (!stepsInPicture && el.querySelector(STEP_MARK)) stepsInPicture = reason || "image";
          if (image) emit({ type: "image", ...rect, ...image, alpha: opacity });
          else {
            const chars = textIn(el);
            shotToken(el, "whole", reason || "image", rect);
            items[items.length - 1].text = chars;
            rasterText += chars;
            if (chars > 0) rasterArea += rect.w * rect.h;
          }
        }
        return;
      }
      if (rect && visible) decorate(el, cs, rect, opacity);
    }
    if (!consumed.has(el) && visible) emitText(el, cs, opacity);
    for (const child of el.children) walk(/** @type {HTMLElement} */ (child), opacity);
  }

  // The slide's own box is the slide background, unless it paints more than a colour.
  const slideCs = getComputedStyle(slide);
  const background = parseColor(slideCs.backgroundColor);
  let backgroundShot = "";
  if (slideCs.backgroundImage !== "none" || pseudoPaints(slide, "::before") || pseudoPaints(slide, "::after")) {
    backgroundShot = `s${slideNumber}-bg`;
    slide.setAttribute("data-sw-shot", backgroundShot);
  }
  if (wholeReason(slide, slideCs)) {
    return {
      width: W,
      height: H,
      background,
      backgroundShot: "",
      items: [],
      whole: wholeReason(slide, slideCs),
      stats: {},
    };
  }
  walk(slide, 1);

  // Each item's build: the step it arrives at (the latest data-step around it) and with which
  // data-effect, and the step it leaves at (the earliest data-step-out around it). `rank` is its
  // step element's place among the slide's, the order the presenter staggers arrivals in.
  const marks = Array.from(slide.querySelectorAll(STEP_MARK));
  const stepOf = (value) =>
    value === null || value === "" || !Number.isFinite(Number(value)) ? null : Math.floor(Number(value));
  const builds = new Map();
  function buildOf(el) {
    if (builds.has(el)) return builds.get(el);
    let at = 0;
    let out = null;
    let effect = "";
    let outEffect = "";
    let rank = -1;
    for (let node = el; node && node !== slide; node = node.parentElement) {
      const step = stepOf(node.getAttribute("data-step"));
      const leaves = stepOf(node.getAttribute("data-step-out"));
      if (step !== null && step > at) {
        at = step;
        effect = node.getAttribute("data-effect") || "";
        rank = marks.indexOf(node);
      }
      if (leaves !== null && (out === null || leaves < out)) {
        out = leaves;
        outEffect = node.getAttribute("data-effect") || "";
        if (rank < 0) rank = marks.indexOf(node);
      }
    }
    const build = at > 0 || out !== null ? { at, out, effect, outEffect, rank } : null;
    builds.set(el, build);
    return build;
  }
  items.forEach((item, i) => {
    const build = buildOf(owners[i]);
    if (build) item.build = build;
  });

  // Speaker notes: a .speaker-notes inside the slide, or the element right after it.
  const notesEl =
    slide.querySelector(".speaker-notes") ||
    (slide.nextElementSibling && slide.nextElementSibling.classList.contains("speaker-notes")
      ? slide.nextElementSibling
      : null);
  let notes = "";
  if (notesEl) {
    const parts = [];
    const read = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) parts.push((child.textContent || "").replace(/\s+/g, " "));
        else if (child.nodeType === Node.ELEMENT_NODE) {
          const tag = /** @type {Element} */ (child).tagName;
          if (tag === "BR") parts.push("\n");
          else {
            const block = /^(P|DIV|LI|H[1-6]|UL|OL|BLOCKQUOTE|PRE|SECTION)$/.test(tag);
            if (block) parts.push("\n");
            if (tag === "LI") parts.push("• ");
            read(child);
            if (block) parts.push("\n");
          }
        }
      }
    };
    read(notesEl);
    notes = parts
      .join("")
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  return {
    width: W,
    height: H,
    background,
    backgroundShot,
    items,
    notes,
    stepsInText,
    stepsInPicture,
    stats: { editableChars, rasterText, rasterArea, shots },
  };
}

/**
 * The page's @font-face rules that load a local TrueType or OpenType file, for embedding fonts in
 * the .pptx (pptx-fonts.js). Serialized into the page like `extractSlide`. A stylesheet another
 * origin serves cannot be read and is skipped.
 * @returns {Array<{ family: string, weight: number, italic: boolean, url: string }>}
 */
export function fontFaces() {
  const out = [];
  const visit = (rules, base) => {
    for (const rule of Array.from(rules)) {
      const any = /** @type {any} */ (rule);
      if (any.styleSheet) {
        try {
          visit(any.styleSheet.cssRules, any.styleSheet.href || base);
        } catch {
          // Another origin's stylesheet.
        }
      } else if (any.cssRules) visit(any.cssRules, base);
      if (rule.constructor.name !== "CSSFontFaceRule") continue;
      const style = any.style;
      const family = String(style.getPropertyValue("font-family") || "")
        .replace(/["']/g, "")
        .trim();
      const weightText = String(style.getPropertyValue("font-weight") || "400").trim();
      const weight =
        weightText === "bold" ? 700 : weightText === "normal" ? 400 : parseInt(weightText.split(/\s+/)[0], 10) || 400;
      const italic = /italic|oblique/.test(String(style.getPropertyValue("font-style") || ""));
      const src = String(style.getPropertyValue("src") || "");
      for (const match of src.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)) {
        let url;
        try {
          url = new URL(match[2], base).href;
        } catch {
          continue;
        }
        if (/^file:.*\.(ttf|otf)$/i.test(url.replace(/[?#].*$/, ""))) {
          out.push({ family, weight, italic, url });
          break;
        }
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      visit(sheet.cssRules, sheet.href || document.baseURI);
    } catch {
      // Another origin's stylesheet.
    }
  }
  return out;
}
