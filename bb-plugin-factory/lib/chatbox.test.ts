import { test } from "node:test";
import assert from "node:assert/strict";
import { clampBox, defaultBox, MIN_H, MIN_W, parseBox } from "./chatbox.ts";

test("box stays inside the window and within min and max size", () => {
  assert.deepEqual(clampBox({ x: 5000, y: -50, w: 400, h: 500 }, 1600, 900), { x: 1192, y: 8, w: 400, h: 500 });
  assert.deepEqual(clampBox({ x: 0, y: 0, w: 10, h: 10 }, 1600, 900), { x: 8, y: 8, w: MIN_W, h: MIN_H });
  assert.deepEqual(clampBox({ x: 0, y: 0, w: 9999, h: 9999 }, 1600, 900), { x: 8, y: 8, w: 1584, h: 884 });
  assert.deepEqual(clampBox({ x: 100, y: 100, w: 500, h: 500 }, 300, 200), { x: 8, y: 8, w: MIN_W, h: MIN_H });
});

test("default box sits bottom right; bad saved values are ignored", () => {
  assert.deepEqual(defaultBox(1600, 900), { x: 1144, y: 284, w: 440, h: 600 });
  assert.equal(parseBox(null), null);
  assert.equal(parseBox("{bad"), null);
  assert.equal(parseBox('{"x":1,"y":2,"w":"3","h":4}'), null);
  assert.deepEqual(parseBox('{"x":1,"y":2,"w":3,"h":4}'), { x: 1, y: 2, w: 3, h: 4 });
});
