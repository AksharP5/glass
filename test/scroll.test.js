import assert from "node:assert/strict";
import { test } from "node:test";
import { createScrollPadding } from "@aksharp5/glass/scroll";

test("keeps moving rows aligned through irregular scrolls and direction changes", () => {
  const padding = createScrollPadding();
  const width = 100;
  const height = 250;
  const data = new Uint8ClampedArray(width * height * 4);
  function capture(scroll) {
    // Reuse a single pixel buffer. Leave a stationary header above the content.
    for (let y = 40; y < height; y++) {
      const start = 4 * y * width;
      data.fill((y + scroll) % 256, start, start + width * 4);
    }
    return padding({ width, height, data });
  }
  assert.equal(capture(0), 0);
  assert.equal(capture(37), 5);
  assert.equal(capture(56), 8);
  assert.equal(capture(11), 11);
  data.fill(0);
  assert.equal(padding({ width, height, data }), 11);
  assert.equal(padding({ width: height, height: width, data }), 0);
  assert.throws(() => padding({ width, height: height + 1, data }), RangeError);
});
