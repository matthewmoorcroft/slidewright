import { test } from "node:test";
import assert from "node:assert/strict";
import { mimeForExt, dataUriImg } from "../src/embed-image.js";

test("mimeForExt maps common image extensions", () => {
  assert.equal(mimeForExt(".png"), "image/png");
  assert.equal(mimeForExt(".SVG"), "image/svg+xml");
  assert.equal(mimeForExt(".jpg"), "image/jpeg");
  assert.equal(mimeForExt(".xyz"), "application/octet-stream");
});

test("dataUriImg builds a self-contained base64 <img>", () => {
  const img = dataUriImg(Buffer.from("hello"), "image/png", "arch");
  assert.match(img, /^<img src="data:image\/png;base64,aGVsbG8=" alt="arch"/);
  assert.match(img, /max-width:100%/);
});
