import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OFF_SCALE, THERMAL_SCALE, alongScale, looksThermal } from '../.test-build/v2/vision/thermal-colours.js';
import { THERMAL_FRAGMENT } from '../.test-build/v2/filters/registry.js';

/* UNDO THERMAL COLOURS — see src/v2/vision/thermal-colours.ts. */

const between = (heat) => {
  const at = heat * (THERMAL_SCALE.length - 1);
  const k = Math.min(THERMAL_SCALE.length - 2, Math.floor(at));
  return THERMAL_SCALE[k].map((v, c) => v + (THERMAL_SCALE[k + 1][c] - v) * (at - k));
};
const picture = (colour) => Uint8ClampedArray.from({ length: 48 * 48 * 4 },
  (_, i) => (i % 4 === 3 ? 255 : colour((i >> 2) % 48, Math.floor((i >> 2) / 48))[i % 4]));

test('every colour on the scale gives its own heat back, in order', () => {
  let last = -1;
  for (let step = 0; step <= 200; step++) {
    const { heat, off } = alongScale(...between(step / 200));
    assert.ok(Math.abs(heat - step / 200) < 0.01, `at ${step / 200} got ${heat}`);
    assert.ok(off < 0.5);
    assert.ok(heat >= last - 1e-9, 'hotter is never darker');
    last = heat;
  }
});

test('what is not on the scale is known not to be', () => {
  for (const colour of [[128, 128, 128], [150, 90, 60], [120, 0, 160]]) {
    assert.ok(alongScale(...colour).off > OFF_SCALE[0], `${colour} is not a thermal colour`);
  }
});

test('a thermal picture is recognised, and an ordinary one is not', () => {
  assert.equal(looksThermal(picture((x) => between(x / 47))), true);
  assert.equal(looksThermal(picture((x) => [x * 5, x * 5, x * 5])), false, 'grey');
  assert.equal(looksThermal(picture(() => [250, 228, 220])), false, 'a white wall');
  assert.equal(looksThermal(picture((x) => between(0.58 + x / 47 * 0.1))), false, 'a sunset');
});

test('the shader walks the same scale, and a still and a clip both go through it', () => {
  assert.match(THERMAL_FRAGMENT, new RegExp(`uniform vec3 uScale\\[${THERMAL_SCALE.length}\\]`));
  assert.match(THERMAL_FRAGMENT, new RegExp(`k < ${THERMAL_SCALE.length - 1};`));
  const app = readFileSync(new URL('../src/v2/app.ts', import.meta.url), 'utf8');
  assert.match(app, /renderer\.uploadFrame\(clip, importThermal\)/);
  assert.match(app, /renderer\.uploadStill\(image, true\)/);
  assert.match(app, /renderer\.uploadFrame\(video\)/, 'and the live camera never does');
  assert.doesNotMatch(app, /uploadFrame\(video, /);
});
