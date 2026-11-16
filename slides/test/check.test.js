import { test } from "node:test";
import assert from "node:assert/strict";
import { findOverflow } from "../src/check.js";

test("findOverflow returns only the slide whose content exceeds maxHeight by more than 4px", () => {
  const measurements = [
    { id: "slide-1", index: 1, scrollHeight: 720, clientHeight: 720 }, // exactly at limit, no overflow
    { id: "slide-2", index: 2, scrollHeight: 843, clientHeight: 720 }, // overflows by 123px
  ];

  const offenders = findOverflow(measurements, 720);

  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].id, "slide-2");
  assert.equal(offenders[0].index, 2);
  assert.equal(offenders[0].overBy, 123);
});

test("findOverflow does not flag a slide overflowing by exactly 4px or less (boundary)", () => {
  const measurements = [
    { id: "slide-1", index: 1, scrollHeight: 724, clientHeight: 720 }, // overBy = 4, should NOT be flagged
    { id: "slide-2", index: 2, scrollHeight: 725, clientHeight: 720 }, // overBy = 5, should be flagged
    { id: "slide-3", index: 3, scrollHeight: 719, clientHeight: 720 }, // negative overBy, should NOT be flagged
  ];

  const offenders = findOverflow(measurements, 720);

  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].id, "slide-2");
  assert.equal(offenders[0].overBy, 5);
});

test("findOverflow uses default maxHeight of 720 when not provided", () => {
  const measurements = [{ id: "slide-1", index: 1, scrollHeight: 730, clientHeight: 730 }];

  const offenders = findOverflow(measurements);

  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].overBy, 10);
});

test("findOverflow returns an empty array when no slides overflow", () => {
  const measurements = [
    { id: "slide-1", index: 1, scrollHeight: 600, clientHeight: 720 },
    { id: "slide-2", index: 2, scrollHeight: 720, clientHeight: 720 },
  ];

  const offenders = findOverflow(measurements, 720);

  assert.deepEqual(offenders, []);
});

test("findOverflow respects a custom maxHeight", () => {
  const measurements = [
    { id: "slide-1", index: 1, scrollHeight: 610, clientHeight: 600 }, // overBy = 10 vs maxHeight 600
    { id: "slide-2", index: 2, scrollHeight: 604, clientHeight: 600 }, // overBy = 4, not flagged
  ];

  const offenders = findOverflow(measurements, 600);

  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].id, "slide-1");
  assert.equal(offenders[0].overBy, 10);
});
