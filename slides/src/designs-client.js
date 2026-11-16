/* global document, location, window, ResizeObserver, FontFace */

// The Designs pages: /designs lists every design pack as a card, /designs/<id> shows one pack's
// principles, colours, type scale, templates, logos and icons, with rename, duplicate, export
// and "New deck with this design". Every value from a pack is written with textContent (and
// colours with style.backgroundColor, which accepts only a colour), never as HTML.
const config = JSON.parse(document.getElementById("designs-config")?.textContent || "{}");
const root = document.getElementById("designsRoot");
const barActions = document.getElementById("barActions");
const toastEl = document.getElementById("toast");

const thumbObserver = new ResizeObserver((entries) => {
  for (const entry of entries) {
    const box = /** @type {HTMLElement} */ (entry.target);
    box.style.setProperty("--thumb-scale", String(box.clientWidth / 1280));
  }
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(label, href, className = "deck-action") {
  const node = /** @type {HTMLAnchorElement} */ (el("a", className, label));
  node.href = href;
  return node;
}

function button(label, className, handler) {
  const node = /** @type {HTMLButtonElement} */ (el("button", className, label));
  node.type = "button";
  node.addEventListener("click", handler);
  return node;
}

let toastTimer = null;
function toast(message, { error = false } = {}) {
  toastEl.textContent = message;
  toastEl.classList.toggle("error", error);
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 7000);
}

async function readError(response) {
  const data = await response.json().catch(() => ({}));
  const help = Array.isArray(data.help) && data.help.length ? ` ${data.help.join(". ")}` : "";
  return `${data.error || `Request failed (${response.status})`}.${help}`.replace(/\.\./g, ".");
}

async function postJson(url, body = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json();
}

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(await readError(response));
  return response.json();
}

function displayPath(dir) {
  const home = /^\/(?:Users|home)\/[^/]+/.exec(dir || "");
  return home ? `~${dir.slice(home[0].length)}` : dir || "";
}

const packUrl = (id) => `/designs/${encodeURIComponent(id)}`;
const fileUrl = (id, rel) => `${packUrl(id)}/files/${rel.split("/").map(encodeURIComponent).join("/")}`;
const templateUrl = (id, slug, theme = "") =>
  `${fileUrl(id, `templates/${slug}/index.html`)}?preview${theme ? `&theme=${encodeURIComponent(theme)}` : ""}`;

/** A 16:9 box that shows one template slide, scaled from 1280x720 to the box width. */
function slideThumb(id, template, { lazy = true, theme = "" } = {}) {
  const box = el("div", "deck-thumb");
  const frame = document.createElement("iframe");
  frame.title = `${template.name} template`;
  if (lazy) frame.loading = "lazy";
  frame.tabIndex = -1;
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.src = templateUrl(id, template.slug, theme);
  box.append(frame);
  thumbObserver.observe(box);
  return box;
}

function swatchStrip(swatches) {
  const strip = el("div", "dz-swatches");
  strip.setAttribute("aria-hidden", "true");
  for (const swatch of swatches.slice(0, 10)) {
    const chip = el("span");
    chip.style.backgroundColor = swatch.value;
    chip.title = `${swatch.name} ${swatch.value}`;
    strip.append(chip);
  }
  return strip;
}

function sourceBadge(pack) {
  return el("span", `dz-badge${pack.editable ? " is-yours" : ""}`, pack.editable ? "Yours" : "Built-in");
}

// ---- Dialogs ---------------------------------------------------------------------------------

/**
 * A small form dialog in the share-dialog style. `fields` render inside; `submit` runs on Enter or
 * the primary button and closes the dialog when it resolves.
 */
function openDialog({ kicker, title, fields, action, submit }) {
  const overlay = el("div", "share-overlay");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  const form = /** @type {HTMLFormElement} */ (el("form", "share-card"));
  const head = el("div", "share-head");
  const heading = el("div");
  heading.append(el("div", "share-kicker", kicker), el("h2", "", title));
  const close = button("×", "share-close", () => overlay.remove());
  close.setAttribute("aria-label", "Close");
  head.append(heading, close);
  const grid = el("div", "share-grid");
  grid.append(...fields);
  const status = el("div", "share-status");
  status.setAttribute("role", "status");
  const actions = el("div", "share-actions");
  const cancel = button("Cancel", "share-cancel", () => overlay.remove());
  const primary = /** @type {HTMLButtonElement} */ (el("button", "button", action));
  primary.type = "submit";
  actions.append(cancel, primary);
  form.append(head, grid, status, actions);
  overlay.append(form);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) overlay.remove();
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") overlay.remove();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    primary.disabled = true;
    status.classList.remove("error");
    status.textContent = "Working…";
    try {
      await submit();
      overlay.remove();
    } catch (error) {
      status.classList.add("error");
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      primary.disabled = false;
    }
  });
  document.body.append(overlay);
  /** @type {HTMLElement | null} */ (grid.querySelector("input"))?.focus();
  return overlay;
}

function labelled(label, input) {
  const wrap = el("label", "", label);
  wrap.append(input);
  return wrap;
}

function textInput(value = "", placeholder = "") {
  const input = /** @type {HTMLInputElement} */ (el("input"));
  input.value = value;
  input.placeholder = placeholder;
  input.maxLength = 200;
  input.autocomplete = "off";
  return input;
}

function duplicateDialog(pack) {
  const name = textInput(`${pack.name} copy`);
  openDialog({
    kicker: pack.editable ? "Your design pack" : "Built-in design pack",
    title: `Duplicate ${pack.name}`,
    fields: [labelled("Name of the copy", name)],
    action: "Duplicate",
    submit: async () => {
      // Left as suggested, the server picks the name ("… copy 2" when that one is taken).
      const typed = name.value.trim() === `${pack.name} copy` ? "" : name.value;
      const copy = await postJson(`/api/designs/${encodeURIComponent(pack.id)}/duplicate`, { name: typed });
      location.href = `${packUrl(copy.id)}?made=duplicate`;
    },
  });
}

function importDialog() {
  const file = /** @type {HTMLInputElement} */ (el("input"));
  file.type = "file";
  file.accept = ".zip,application/zip";
  const folder = textInput("", "or a folder path, such as ~/Downloads/brand");
  openDialog({
    kicker: "Claude Design / tellr bundle",
    title: "Import package",
    fields: [labelled("Package (.zip)", file), labelled("Folder", folder)],
    action: "Import",
    submit: async () => {
      let response;
      if (file.files?.[0]) {
        response = await fetch("/api/designs/import", {
          method: "POST",
          headers: { "content-type": "application/zip", "x-file-name": encodeURIComponent(file.files[0].name) },
          body: file.files[0],
        });
      } else if (folder.value.trim()) {
        response = await fetch("/api/designs/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ folder: folder.value.trim() }),
        });
      } else {
        throw new Error("Choose a .zip, or type a folder path");
      }
      if (!response.ok) throw new Error(await readError(response));
      const imported = await response.json();
      location.href = `${packUrl(imported.id)}?made=import`;
    },
  });
}

// ---- The list page ---------------------------------------------------------------------------

function packCard(pack) {
  const card = el("article", "deck-card dz-card");
  card.dataset.packId = pack.id;
  const thumbs = el("a", "dz-thumbs");
  /** @type {HTMLAnchorElement} */ (thumbs).href = packUrl(pack.id);
  thumbs.setAttribute("aria-label", `Open ${pack.name}`);
  const previews = pack.preview_templates
    .map((slug) => pack.templates.find((entry) => entry.slug === slug))
    .filter(Boolean);
  for (const template of previews) thumbs.append(slideThumb(pack.id, template));
  if (previews.length === 0) thumbs.append(el("div", "deck-thumb"));
  card.append(thumbs);

  const body = el("div", "deck-body");
  const title = el("h2", "deck-title");
  const name = link(pack.name, packUrl(pack.id), "deck-link");
  name.style.color = "inherit";
  name.style.textDecoration = "none";
  title.append(name, document.createTextNode(" "), sourceBadge(pack));
  body.append(title, swatchStrip(pack.swatches));
  const meta = el("p", "deck-meta");
  meta.append(
    el("span", "", pack.fonts.join(", ") || "System fonts"),
    el("span", "", `${pack.templates.length} templates`),
    ...(pack.icons ? [el("span", "", `${pack.icons.toLocaleString()} icons`)] : []),
  );
  body.append(meta, el("p", "dz-summary", pack.summary));
  if (pack.highlights.length) {
    const list = el("ul", "dz-highlights");
    for (const line of pack.highlights.slice(0, 3)) list.append(el("li", "", line));
    body.append(list);
  }
  const actions = el("div", "deck-actions");
  const open = link("Open", packUrl(pack.id), "button");
  actions.append(
    open,
    link("New deck with this design", `/?new=${encodeURIComponent(pack.id)}`),
    button("Duplicate", "deck-action", () => duplicateDialog(pack)),
  );
  body.append(actions);
  card.append(body);
  return card;
}

async function renderList() {
  document.title = `Designs · ${config.appName}`;
  const head = el("div", "dz-page-head");
  const text = el("div", "dz-page-head-text");
  text.append(
    el("div", "dz-kicker", "Design packs"),
    el("h1", "dz-page-title", "Designs"),
    el(
      "p",
      "dz-lede",
      "A design pack is the look of a deck and the principles it follows: colours with a meaning, type, icons, logos, templates and the rules the lint checks. Built-in packs are read-only; duplicate one to make it yours.",
    ),
  );
  const actions = el("div", "dz-actions");
  actions.append(button("Import package", "button", importDialog));
  head.append(text, actions);
  const grid = el("div", "dz-grid");
  const where = el("p", "library-roots");
  root.replaceChildren(head, grid, where);
  try {
    const data = await getJson("/api/designs");
    grid.replaceChildren(...data.packs.map(packCard));
    where.textContent = `Your packs live in ${displayPath(data.user_packs)}. From a terminal: \`${config.deckCommand} design export <pack>\` and \`${config.deckCommand} design import <file.zip>\`.`;
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { error: true });
  }
}

// ---- The detail page -------------------------------------------------------------------------

const SECTIONS = [
  ["principles", "Principles"],
  ["colours", "Colours"],
  ["type", "Type"],
  ["templates", "Templates"],
  ["logos", "Logos"],
  ["icons", "Icons"],
];

function section(id, title, lede) {
  const node = el("section", "dz-section");
  node.id = id;
  node.append(el("h2", "dz-section-title", title));
  if (lede) node.append(el("p", "dz-section-lede", lede));
  return node;
}

function bullets(items, className = "dz-rules") {
  const list = el("ul", className);
  for (const item of items) list.append(el("li", "", item));
  return list;
}

function describeChecks(checks) {
  const lines = [];
  for (const entry of checks.characters) lines.push(`No ${entry.name} (${entry.char}) in slide text`);
  if (checks.statusLabels.disallowed.length) {
    const allowed = checks.statusLabels.allowed;
    lines.push(
      `Status labels: ${allowed.length ? `only ${allowed.join(" and ")}` : "none"}; never ${checks.statusLabels.disallowed.join(", ")}`,
    );
  }
  if (checks.sourceTags.length) lines.push(`No source tags: ${checks.sourceTags.join("  ")}`);
  for (const entry of checks.terms) lines.push(`"${entry.use}", not "${entry.avoid}"`);
  if (checks.emoji) lines.push("No emoji");
  const d = checks.density;
  if (d.wordsPerSlide) lines.push(`At most ${d.wordsPerSlide} words per slide`);
  if (d.wordsPerBlock) lines.push(`No text block over ${d.wordsPerBlock} words`);
  if (d.bulletsPerList)
    lines.push(`At most ${d.bulletsPerList} items in a list, ${d.wordsPerBullet || "a few"} words each`);
  const layout = checks.layout || {};
  if (layout.minContrast) lines.push(`Text contrast at least ${layout.minContrast}:1 (large text 3:1)`);
  if (layout.mixedMidTones) lines.push("No mid-tone of one hue on a mid-tone of another");
  return lines;
}

function principlesSection(pack) {
  const node = section(
    "principles",
    "Principles",
    pack.principles
      ? pack.principles.summary
      : "This pack has no principles.json, so decks that use it follow only its README and SKILL rules.",
  );
  if (pack.principles_error) node.append(el("p", "dz-errors", pack.principles_error));
  if (!pack.principles) return node;
  const grid = el("div", "dz-principles");
  for (const entry of pack.principles.sections) {
    const panel = el("article", "dz-panel");
    panel.id = `principle-${entry.id}`;
    panel.append(el("h3", "", entry.title), bullets(entry.rules));
    if (entry.do.length || entry.dont.length) {
      const pair = el("div", "dz-dodont");
      if (entry.do.length) {
        const good = el("div", "dz-do");
        good.append(el("strong", "", "Do"), bullets(entry.do, ""));
        pair.append(good);
      }
      if (entry.dont.length) {
        const bad = el("div", "dz-dont");
        bad.append(el("strong", "", "Don't"), bullets(entry.dont, ""));
        pair.append(bad);
      }
      panel.append(pair);
    }
    grid.append(panel);
  }
  const checks = describeChecks(pack.principles.checks);
  if (checks.length) {
    const panel = el("article", "dz-panel dz-checks");
    panel.append(el("h3", "", "Checked for you"), bullets(checks));
    panel.append(
      el(
        "p",
        "dz-note",
        `${config.deckCommand} lint <deck> reports these; deck check and each review build run it too.`,
      ),
    );
    grid.append(panel);
  }
  node.append(grid);
  return node;
}

function coloursSection(pack) {
  const node = section(
    "colours",
    "Colours",
    pack.principles ? "Each colour has one meaning, kept for the whole deck." : "The pack's key colours.",
  );
  // The colour styles a deck can pick, each shown as the same sample slide.
  const sample = pack.templates.find((entry) => entry.slug === pack.sample_template);
  if (pack.styles.length && sample) {
    const styles = el("div", "dz-styles");
    for (const style of pack.styles) {
      const card = el("figure", "dz-style");
      card.append(
        slideThumb(pack.id, { ...sample, name: `${sample.name} in ${style.label}` }, { theme: style.name }),
        el("figcaption", "np-style-name", `${style.label}${style.default ? " (default)" : ""}`),
      );
      if (style.description) card.append(el("span", "np-style-desc", style.description));
      styles.append(card);
    }
    node.append(el("h3", "dz-subhead", "Colour styles"), styles);
  }
  const grid = el("div", "dz-colors");
  const entries = pack.principles?.colors?.length ? pack.principles.colors : pack.swatches;
  for (const entry of entries) {
    if (!entry.value) continue;
    const row = el("div", "dz-color");
    const chip = el("div", "dz-chip");
    chip.style.backgroundColor = entry.value;
    const text = el("div");
    text.append(el("p", "dz-color-name", entry.name), el("p", "dz-color-token", `${entry.token}  ${entry.value}`));
    if (entry.meaning) text.append(el("p", "dz-color-meaning", entry.meaning));
    row.append(chip, text);
    grid.append(row);
  }
  node.append(grid);
  if (pack.palette.length) {
    const palette = el("div", "dz-palette");
    for (const entry of pack.palette) {
      const chip = el("span");
      chip.style.backgroundColor = entry.value;
      chip.title = `${entry.token} ${entry.value}`;
      palette.append(chip);
    }
    node.append(
      el("p", "dz-note", `The full palette: ${pack.palette.length} colours. Hover a chip for its token.`),
      palette,
    );
  }
  return node;
}

function loadFonts(pack) {
  for (const face of pack.font_faces) {
    try {
      const font = new FontFace(face.family, `url("${fileUrl(pack.id, face.file)}")`, {
        weight: face.weight,
        style: face.style,
      });
      document.fonts.add(font);
      font.load().catch(() => {});
    } catch {
      // A font that cannot load leaves the sample in the fallback face.
    }
  }
}

function typeSection(pack) {
  const node = section(
    "type",
    "Type",
    `${pack.fonts.join(" and ") || "System fonts"}. Every size is a token; slides never use ad hoc sizes.`,
  );
  const panel = el("div", "dz-panel");
  for (const entry of pack.type) {
    const row = el("div", "dz-type-row");
    const label = el("div", "dz-type-label");
    label.append(el("b", "", `${entry.token} ${entry.size}`), document.createTextNode(entry.role));
    const sample = el("div", "dz-type-sample", entry.role || "Use the full slide, with short labelled items");
    sample.style.fontSize = entry.size;
    if (pack.font_stacks.sans) sample.style.fontFamily = pack.font_stacks.sans;
    if (/badge|kicker|caption|footer|code/i.test(entry.role) && pack.font_stacks.mono)
      sample.style.fontFamily = pack.font_stacks.mono;
    row.append(label, sample);
    panel.append(row);
  }
  node.append(panel);
  return node;
}

function templatesSection(pack) {
  const node = section("templates", "Templates", "Every layout the pack offers, rendered with its own stylesheets.");
  const grid = el("div", "dz-templates");
  for (const template of pack.templates) {
    const figure = el("figure", "dz-template");
    const caption = el("figcaption");
    caption.append(el("b", "", template.name), document.createTextNode(template.description));
    figure.append(slideThumb(pack.id, template), caption);
    grid.append(figure);
  }
  node.append(grid);
  return node;
}

function logosSection(pack) {
  const node = section(
    "logos",
    "Logos",
    pack.logos.length ? "Use the files as supplied: never recolour or stretch a lockup." : "This pack has no logos.",
  );
  const grid = el("div", "dz-logos");
  for (const rel of pack.logos) {
    const item = el("div");
    const dark = /white|light/i.test(rel.split("/").pop());
    const tile = el("div", `dz-logo${dark ? " is-dark" : ""}`);
    const img = /** @type {HTMLImageElement} */ (el("img"));
    img.loading = "lazy";
    img.alt = rel.split("/").pop();
    img.src = fileUrl(pack.id, rel);
    tile.append(img);
    item.append(tile, el("p", "dz-logo-name", rel.split("/").pop()));
    grid.append(item);
  }
  node.append(grid);
  return node;
}

function iconsSection(pack) {
  const node = section(
    "icons",
    "Icons",
    pack.icons
      ? "Monochrome UI icons take the text colour; product icons are full colour. Search by name."
      : "This pack has no icons.",
  );
  if (!pack.icons) return node;
  const tools = el("div", "dz-icon-tools");
  const search = /** @type {HTMLInputElement} */ (el("input", "library-search"));
  search.type = "search";
  search.placeholder = "Search icons, such as stream or chart";
  search.setAttribute("aria-label", "Search icons");
  const count = el("span", "library-count");
  count.setAttribute("role", "status");
  tools.append(search, count);
  const grid = el("div", "dz-icons");
  node.append(tools, grid);
  let pending = 0;
  const run = async () => {
    const ticket = ++pending;
    try {
      const data = await getJson(
        `/api/designs/${encodeURIComponent(pack.id)}/icons?q=${encodeURIComponent(search.value)}`,
      );
      if (ticket !== pending) return;
      count.textContent =
        data.matches > data.icons.length
          ? `Showing ${data.icons.length} of ${data.matches.toLocaleString()} matches`
          : `${data.matches.toLocaleString()} of ${data.total.toLocaleString()} icons`;
      grid.replaceChildren(
        ...data.icons.map((icon) => {
          // A white or light variant only shows on a dark tile.
          const item = el("div", `dz-icon${/white|light/i.test(icon.name) ? " is-dark" : ""}`);
          item.title = `${icon.name} (${icon.set})`;
          const img = /** @type {HTMLImageElement} */ (el("img"));
          img.loading = "lazy";
          img.alt = "";
          img.src = icon.url;
          item.append(img, el("span", "", icon.name));
          return item;
        }),
      );
    } catch (error) {
      count.textContent = error instanceof Error ? error.message : String(error);
    }
  };
  let timer = null;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 150);
  });
  run();
  return node;
}

function renameControls(pack, titleRow) {
  const start = () => {
    const form = /** @type {HTMLFormElement} */ (el("form", "dz-rename"));
    const input = textInput(pack.name);
    input.setAttribute("aria-label", "Pack name");
    const save = /** @type {HTMLButtonElement} */ (el("button", "button", pack.editable ? "Save" : "Save as my copy"));
    save.type = "submit";
    const cancel = button("Cancel", "deck-action", () => form.replaceWith(titleRow));
    form.append(input, save, cancel);
    form.append(
      el(
        "p",
        "dz-rename-note",
        pack.editable
          ? `The id ${pack.id} stays, so decks that use this pack keep working.`
          : "Built-in packs are read-only. Saving makes your own copy with this name; decks that use the built-in keep it.",
      ),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        const renamed = await postJson(`/api/designs/${encodeURIComponent(pack.id)}/rename`, { name: input.value });
        location.href = `${packUrl(renamed.id)}${renamed.duplicated ? "?made=rename" : ""}`;
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), { error: true });
        save.disabled = false;
      }
    });
    titleRow.replaceWith(form);
    input.focus();
    input.select();
  };
  return button("Rename", "deck-action", start);
}

function tabs() {
  const nav = el("nav", "dz-tabs");
  nav.setAttribute("aria-label", "Sections");
  for (const [id, label] of SECTIONS) nav.append(link(label, `#${id}`, ""));
  const sections = [];
  // The current section is the last one whose top has passed 40% of the window; at the bottom of
  // the page, the last section (a short final section never reaches that line).
  const update = () => {
    const line = window.innerHeight * 0.4;
    const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    let current = atBottom ? sections.at(-1) : null;
    if (!current) for (const node of sections) if (node.getBoundingClientRect().top <= line) current = node;
    current ??= sections[0];
    for (const anchor of nav.querySelectorAll("a")) {
      anchor.classList.toggle("is-current", Boolean(current) && anchor.getAttribute("href") === `#${current.id}`);
    }
  };
  let queued = false;
  window.addEventListener(
    "scroll",
    () => {
      if (queued) return;
      queued = true;
      window.requestAnimationFrame(() => {
        queued = false;
        update();
      });
    },
    { passive: true },
  );
  window.addEventListener("resize", update);
  const observe = (node) => {
    sections.push(node);
    update();
  };
  return { nav, observe };
}

async function renderDetail() {
  let pack;
  try {
    pack = await getJson(`/api/designs/${encodeURIComponent(config.id)}`);
  } catch (error) {
    root.replaceChildren(el("div", "library-empty", error instanceof Error ? error.message : String(error)));
    return;
  }
  document.title = `${pack.name} · Designs · ${config.appName}`;
  loadFonts(pack);

  const head = el("div", "dz-page-head");
  const text = el("div", "dz-page-head-text");
  text.append(el("div", "dz-kicker", pack.editable ? "Your design pack" : "Built-in design pack · read-only"));
  const titleRow = el("div", "dz-title-row");
  titleRow.append(el("h1", "dz-page-title", pack.name), sourceBadge(pack), renameControls(pack, titleRow));
  text.append(titleRow, el("p", "dz-lede", pack.summary));
  const meta = el("p", "dz-meta");
  meta.append(
    el("span", "", pack.fonts.join(", ") || "System fonts"),
    el("span", "", `${pack.templates.length} templates`),
    ...(pack.icons ? [el("span", "", `${pack.icons.toLocaleString()} icons`)] : []),
    ...(pack.styles.length
      ? [el("span", "", `Colour styles: ${pack.styles.map((style) => style.label).join(", ")}`)]
      : []),
    el("span", "dz-mono", `id ${pack.id}`),
  );
  text.append(meta);
  const actions = el("div", "dz-actions");
  const exportLink = link("Export package", `/api/designs/${encodeURIComponent(pack.id)}/export`);
  exportLink.setAttribute("download", `${pack.id}.zip`);
  exportLink.title = "One .zip in the Claude Design / tellr bundle layout";
  actions.append(
    link("New deck with this design", `/?new=${encodeURIComponent(pack.id)}`, "button"),
    button("Duplicate", "deck-action", () => duplicateDialog(pack)),
    exportLink,
  );
  head.append(text, actions);

  const { nav, observe } = tabs();
  const sections = [
    principlesSection(pack),
    coloursSection(pack),
    typeSection(pack),
    templatesSection(pack),
    logosSection(pack),
    iconsSection(pack),
  ];
  const problems = pack.errors.length
    ? [el("div", "dz-errors", `This pack does not pass the pack rules: ${pack.errors.join("; ")}`)]
    : [];
  root.replaceChildren(head, ...problems, nav, ...sections);
  sections.forEach(observe);
  const where = el("p", "library-roots", `Files: ${displayPath(pack.dir)}`);
  root.append(where);

  const made = new URLSearchParams(location.search).get("made");
  if (made) {
    toast(
      made === "import"
        ? `Imported ${pack.name}. Pick it in New deck, or set design.pack to ${pack.id}.`
        : `${pack.name} is your own copy (id ${pack.id}). Change its files in ${displayPath(pack.dir)}.`,
    );
    window.history.replaceState(null, "", `${location.pathname}${location.hash}`);
  }
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}

if (barActions && config.page === "detail") barActions.append(link("All designs", "/designs"));
if (config.page === "detail") renderDetail();
else renderList();
