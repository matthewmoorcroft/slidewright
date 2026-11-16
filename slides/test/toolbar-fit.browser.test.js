/* global document, getComputedStyle, window, requestAnimationFrame */
// The Edit page's per-slide toolbar stays on one line: with the "Skipped in presenting" tag, a
// version tag, a long title, every motion mode, the step label, a tag added later, and at every
// width the app supports. Opt-in, like the other browser suites:
//   LAVISH_AXI_BROWSER_E2E=1 node --test slides/test/toolbar-fit.browser.test.js
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { launchBrowser } from "../src/browser.js";

const runBrowserE2e = process.env.LAVISH_AXI_BROWSER_E2E === "1";

const STYLE = `<style>.slide{width:1280px;height:120px;position:relative;overflow:hidden;background:#fff}</style>`;
const LONG = "How a cycle runs, end to end, with a title far too long for any toolbar to show in one piece";
const slide = (n, attrs, title, steps = true) =>
  `<div class="slide" id="s${n}" data-slide-id="aaaa000${n}" ${attrs}><h2>${title}</h2>${
    steps ? '<div data-step="1">a</div><div data-step="2">b</div>' : ""
  }</div>`;

// One slide for each way the bar's content differs, by id.
const SLIDES = {
  aaaa0001: slide(1, "", "Plain"),
  aaaa0002: slide(2, "data-skip", "How a cycle runs, end to end"),
  aaaa0003: slide(3, "data-skip", LONG),
  aaaa0004: slide(4, 'data-skip data-variant="g"', "Versions of one slide"),
  aaaa0005: slide(5, 'data-variant="g"', "Versions of one slide"),
  aaaa0006: slide(6, 'data-play="still"', "Motion off for this slide"),
  aaaa0007: slide(7, 'data-play="cycle"', "Cycles by itself"),
  aaaa0008: slide(8, "data-skip", "No motion at all", false),
};
const IDS = Object.keys(SLIDES);
// Every control a bar offers, wherever it currently sits (in the bar or in its More menu).
const OPS = ["edit-text", "move-up", "move-down", "move-after", "duplicate", "skip", "delete"];

async function openReview(t, { deckMotion = true } = {}) {
  const { buildReviewHtml } = await import("../src/review.js");
  const dir = mkdtempSync(path.join(tmpdir(), "toolbar-fit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, "deck.json"),
    JSON.stringify({ title: "Bar", design: { pack: "neutral" }, motion: { enabled: deckMotion } }),
  );
  const html = `<!DOCTYPE html><html><head><title>Bar</title>${STYLE}</head><body class="deck">${Object.values(SLIDES).join("")}</body></html>`;
  const file = path.join(dir, "deck.review.html");
  writeFileSync(file, buildReviewHtml(html, { deckDir: dir }));
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.evaluateOnNewDocument(() => {
    const edits = [];
    /** @type {any} */ (window).__edits = edits;
    /** @type {any} */ (window).lavish = {
      queuePrompt: () => {},
      deckEdit: async (request) => {
        if (request.op === "last") return { last: null };
        edits.push(request);
        return { status: "applied", summary: "the change" };
      },
    };
  });
  await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

/** What one bar looks like right now: its box, whether it spills, and where each control is. */
const measure = (page, id) =>
  page.evaluate((slideId) => {
    const bar = /** @type {HTMLElement} */ (document.querySelector(`.ls-slide-tools[data-for="${slideId}"]`));
    const box = bar.getBoundingClientRect();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const title = /** @type {HTMLElement} */ (bar.querySelector(".ls-tools-title"));
    const ops = [...bar.querySelectorAll("[data-ls-op]")].map((el) => ({
      op: el.getAttribute("data-ls-op") || "",
      inMenu: !!el.closest(".ls-tools-menu"),
      visible: visible(el),
      pickerPart: !!el.closest(".ls-tools-move"),
    }));
    // One row: every control shown in the bar lies inside its box, none dropped below it.
    const outside = [...bar.children].filter((el) => {
      if (el.matches(".ls-tools-move") || !visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.top < box.top - 1 || r.bottom > box.bottom + 1 || r.right > box.right + 1;
    }).length;
    const menu = /** @type {HTMLElement | null} */ (bar.querySelector(".ls-tools-menu"));
    const more = bar.querySelector(".ls-tools-more");
    return {
      height: Math.round(box.height),
      width: Math.round(box.width),
      spills: bar.scrollWidth > bar.clientWidth + 1,
      outside,
      titleWidth: Math.round(title.getBoundingClientRect().width),
      titleFull: title.getAttribute("title"),
      more: !!more && visible(more),
      menuOpen: !!menu && menu.hidden === false,
      ops,
    };
  }, id);

const resize = async (page, frame) => {
  // The bar is as wide as the page allows, up to the deck's 1280px; the body keeps an 8px margin.
  await page.setViewport({ width: frame + 16, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
};

// 1280 is the deck's own width; the rest go down to a phone-sized frame.
const FRAMES = [1280, 1100, 900, 760, 600, 480, 360, 320];

test(
  "every slide toolbar stays on one line at every width, with every control still reachable",
  { skip: !runBrowserE2e, timeout: 180_000 },
  async (t) => {
    const page = await openReview(t);
    let single = 0;
    for (const frame of FRAMES) {
      await resize(page, frame);
      for (const id of IDS) {
        const bar = await measure(page, id);
        const where = `slide ${id} at ${frame}px`;
        if (!single) single = bar.height;
        assert.equal(bar.height, single, `${where}: the bar is one row high (${bar.height}px)`);
        assert.equal(bar.outside, 0, `${where}: everything in the bar sits inside its one row`);
        assert.equal(bar.spills, false, `${where}: nothing spills out of the bar`);
        assert.ok(bar.titleWidth >= 100, `${where}: the title keeps room (${bar.titleWidth}px)`);
        const ops = bar.ops.filter((o) => !o.pickerPart);
        for (const op of OPS) {
          const found = ops.filter((o) => o.op === op);
          assert.equal(found.length, 1, `${where}: ${op} is in the bar or its menu, once`);
          assert.ok(found[0].inMenu ? !bar.menuOpen || found[0].visible : found[0].visible, `${where}: ${op} is shown`);
          if (found[0].inMenu) assert.ok(bar.more, `${where}: ${op} sits in the menu, so More shows`);
        }
        if (bar.ops.some((o) => o.inMenu)) assert.ok(bar.more, `${where}: a menu with controls has its button`);
        else assert.equal(bar.more, false, `${where}: no More button when nothing is in the menu`);
      }
    }
  },
);

test(
  "a wide bar keeps every control in the row, and the skipped tag costs only the room it needs",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t);
    await resize(page, 1500);
    const plain = await measure(page, "aaaa0001");
    assert.equal(plain.more, false, "a plain slide at the deck's width needs no menu");
    assert.equal(plain.ops.filter((o) => o.inMenu).length, 0);
    const skipped = await measure(page, "aaaa0002");
    assert.equal(skipped.height, plain.height, "the skipped tag does not add a row");
    const tag = await page.evaluate(() => document.querySelector('[data-for="aaaa0002"] .ls-tools-badge')?.textContent);
    assert.match(tag ?? "", /Skipped in presenting|Skipped/);
  },
);

test(
  "a long title ends in an ellipsis and keeps its full text for hover",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t);
    await resize(page, 900);
    const bar = await measure(page, "aaaa0003");
    // The title is cut to 80 characters when the bar is built; the bar's tooltip carries what is left.
    assert.equal(bar.titleFull, `${LONG.slice(0, 79)}…`);
    const clipped = await page.evaluate(() => {
      const title = /** @type {HTMLElement} */ (document.querySelector('[data-for="aaaa0003"] .ls-tools-title'));
      return { clipped: title.scrollWidth > title.clientWidth, overflow: getComputedStyle(title).textOverflow };
    });
    assert.deepEqual(clipped, { clipped: true, overflow: "ellipsis" });
  },
);

test(
  "a tag added to the bar later folds in without a second row, and the bar recovers when it goes",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t);
    for (const frame of [1280, 760, 360]) {
      await resize(page, frame);
      const before = await measure(page, "aaaa0001");
      await page.evaluate(() => {
        const tags = document.querySelector('[data-for="aaaa0001"] .ls-tools-tags');
        const tag = document.createElement("span");
        tag.className = "ls-tools-badge ls-test-tag";
        tag.textContent = "Needs review by the whole team before it goes anywhere";
        tags?.append(tag);
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const during = await measure(page, "aaaa0001");
      assert.equal(during.height, before.height, `at ${frame}px a new tag adds no row`);
      assert.equal(during.spills, false, `at ${frame}px a new tag spills nothing`);
      await page.evaluate(() => document.querySelector(".ls-test-tag")?.remove());
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const after = await measure(page, "aaaa0001");
      assert.deepEqual(
        after.ops.map((o) => o.inMenu),
        before.ops.map((o) => o.inMenu),
        `at ${frame}px the controls return when the tag goes`,
      );
    }
  },
);

test(
  "controls in the More menu work as they did in the bar, in the same order when the bar widens again",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t);
    const order = async () => (await measure(page, "aaaa0002")).ops.map((o) => o.op);
    await resize(page, 1500);
    const wide = await order();
    await resize(page, 480);
    const narrow = await measure(page, "aaaa0002");
    assert.ok(
      narrow.ops.some((o) => o.inMenu && o.op === "duplicate"),
      "Duplicate moved into the menu",
    );
    assert.equal(narrow.menuOpen, false, "the menu starts closed");
    // Open the menu, press Duplicate in it: the same edit as from the bar, and the menu closes.
    await page.click('[data-for="aaaa0002"] [data-ls-more]');
    assert.equal((await measure(page, "aaaa0002")).menuOpen, true);
    await page.click('[data-for="aaaa0002"] .ls-tools-menu [data-ls-op="duplicate"]');
    const edits = await page.evaluate(() => /** @type {any} */ (window).__edits);
    assert.equal(edits.length, 1);
    assert.match(JSON.stringify(edits[0]), /duplicate/);
    assert.equal((await measure(page, "aaaa0002")).menuOpen, false, "choosing something closes the menu");
    // Escape closes an open menu and gives focus back to its button.
    await page.click('[data-for="aaaa0002"] [data-ls-more]');
    await page.keyboard.press("Escape");
    assert.equal((await measure(page, "aaaa0002")).menuOpen, false);
    assert.equal(
      await page.evaluate(() => document.activeElement?.hasAttribute("data-ls-more")),
      true,
      "focus returns to More",
    );
    await resize(page, 1500);
    assert.deepEqual(await order(), wide, "the controls are back in their first order");
  },
);

test(
  "Move after… opens as a panel under the bar, not as a second row, and E still edits text",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t);
    for (const frame of [1280, 480]) {
      await resize(page, frame);
      const before = await measure(page, "aaaa0002");
      const inMenu = before.ops.find((o) => o.op === "move-after")?.inMenu;
      if (inMenu) await page.click('[data-for="aaaa0002"] [data-ls-more]');
      await page.click('[data-for="aaaa0002"] [data-ls-op="move-after"]');
      const open = await measure(page, "aaaa0002");
      assert.equal(open.height, before.height, `at ${frame}px the move picker adds no row`);
      const picker = await page.evaluate(() => {
        const el = /** @type {HTMLElement} */ (document.querySelector('[data-for="aaaa0002"] .ls-tools-move'));
        const bar = /** @type {HTMLElement} */ (el.closest(".ls-slide-tools"));
        const a = el.getBoundingClientRect();
        const b = bar.getBoundingClientRect();
        return { shown: !el.hidden, below: a.top >= b.bottom, within: a.right <= b.right + 1 && a.left >= b.left - 1 };
      });
      assert.deepEqual(picker, { shown: true, below: true, within: true }, `at ${frame}px the picker is a panel`);
      await page.click('[data-for="aaaa0002"] [data-ls-op="move-cancel"]');
    }
    // Picking a place moves the slide at once: one edit, no Move button to press, the panel closes.
    await resize(page, 480);
    await page.click('[data-for="aaaa0002"] [data-ls-more]');
    await page.click('[data-for="aaaa0002"] [data-ls-op="move-after"]');
    const places = await page.evaluate(() =>
      [...document.querySelectorAll('[data-for="aaaa0002"] [data-ls-op="move-to"]')].map((el) => ({
        text: el.textContent,
        disabled: /** @type {HTMLButtonElement} */ (el).disabled,
      })),
    );
    assert.equal(places[0].text, "To the start");
    assert.ok(places.find((p) => p.disabled)?.text?.startsWith("After 1"), "the slide's current place is not offered");
    await page.click('[data-for="aaaa0002"] [data-ls-op="move-to"][data-after="aaaa0004"]');
    const edits = await page.evaluate(() => /** @type {any} */ (window).__edits);
    assert.equal(edits.length, 1, "one edit, sent as soon as the place is picked");
    assert.match(JSON.stringify(edits[0]), /"op":"move".*"after":"aaaa0004"|"after":"aaaa0004".*"op":"move"/);
    assert.equal(
      await page.evaluate(
        () => /** @type {HTMLElement} */ (document.querySelector('[data-for="aaaa0002"] .ls-tools-move')).hidden,
      ),
      true,
      "the panel closes",
    );
    await page.keyboard.press("e");
    assert.equal(
      await page.evaluate(() => document.querySelector('[data-ls-op="edit-text"]')?.getAttribute("aria-pressed")),
      "true",
    );
  },
);

test(
  "with the deck's motion off the bar still holds on one line",
  { skip: !runBrowserE2e, timeout: 120_000 },
  async (t) => {
    const page = await openReview(t, { deckMotion: false });
    for (const frame of [1280, 760, 360]) {
      await resize(page, frame);
      for (const id of IDS) {
        const bar = await measure(page, id);
        assert.equal(bar.outside, 0, `slide ${id} at ${frame}px`);
        assert.equal(bar.spills, false, `slide ${id} at ${frame}px`);
      }
    }
  },
);

test("a deck of many slides fits all its bars quickly", { skip: !runBrowserE2e, timeout: 120_000 }, async (t) => {
  const many = Array.from({ length: 80 }, (_, i) => slide(i + 1, i % 3 ? "data-skip" : "", `Slide ${i + 1}`)).join("");
  const { buildReviewHtml } = await import("../src/review.js");
  const dir = mkdtempSync(path.join(tmpdir(), "toolbar-fit-many-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "deck.json"), JSON.stringify({ title: "Many", design: { pack: "neutral" } }));
  const file = path.join(dir, "deck.review.html");
  writeFileSync(
    file,
    buildReviewHtml(
      `<!DOCTYPE html><html><head><title>M</title>${STYLE}</head><body class="deck">${many}</body></html>`,
      {
        deckDir: dir,
      },
    ),
  );
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 700, height: 900 });
  await page.evaluateOnNewDocument(() => {
    /** @type {any} */ (window).lavish = { queuePrompt() {}, deckEdit: async () => ({ last: null }) };
  });
  await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
  const ms = await page.evaluate(async () => {
    const start = performance.now();
    window.dispatchEvent(new Event("resize"));
    document.body.style.width = "640px";
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.now() - start;
  });
  assert.ok(ms < 1500, `refitting 80 bars took ${Math.round(ms)}ms`);
  const bad = await page.evaluate(
    () =>
      [...document.querySelectorAll(".ls-slide-tools[data-for]")].filter((b) => b.scrollWidth > b.clientWidth + 1)
        .length,
  );
  assert.equal(bad, 0);
});
