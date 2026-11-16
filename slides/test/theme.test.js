import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { listPacks } from "../src/design-packs.js";

test("a pack's slide frame is 1280x720 and its component library has the slide types", () => {
  for (const pack of listPacks()) {
    const c = readFileSync(path.join(pack.dir, "slides.css"), "utf8");
    assert.match(c, /\.slide\s*{[^}]*width:\s*1280px[^}]*height:\s*720px/s, pack.name);
    assert.match(c, /\.slide-cover\b/, pack.name);
    assert.match(c, /\.slide-section\b/, pack.name);
    assert.match(c, /\.slide-content\b/, pack.name);
    assert.match(c, /\.eyebrow\s*{/, pack.name);
    assert.match(c, /\.card\s*{[^}]*var\(--shadow-md\)/s, pack.name);
    assert.match(c, /\.code-block \.kw\s*{[^}]*var\(--code-keyword\)/s, pack.name);
  }
});

test("the pack's reset stays scoped to slides, with no universal box-sizing rule", () => {
  for (const { name, dir } of listPacks()) {
    const css = readFileSync(path.join(dir, "slides.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(css, /(^|[},])\s*\*/, `${name} has a selector that starts with *`);
    assert.match(css, /:where\(\.slide, \.slide \*/);
  }
});
