import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_HIDE, hideStrengths, parseHide } from '../.test-build/v2/vision/hide-colour.js';

/* HIDE COLOUR — see src/v2/vision/hide-colour.ts. The shader itself is checked
 * in a real browser, in v2-geometry.test.mjs. */

test('the sliders do what they say', () => {
  const at = (width, dark) => hideStrengths({ ...DEFAULT_HIDE, width, dark });
  assert.ok(at(1, 0.5).reach > at(0.5, 0.5).reach && at(0.5, 0.5).reach > at(0, 0.5).reach);
  assert.ok(at(1, 0.5).reach <= 0.25, 'never more than half the hues there are');
  assert.equal(at(0.5, 1).keep, 0, 'all the way is black');
  assert.ok(at(0.5, 0).keep > 0.5);
  assert.deepEqual(at(9, 9), at(1, 1));
});

test('what was saved is used, and nonsense is not', () => {
  const saved = { colour: '#be876a', width: 0.3, dark: 0.9 };
  assert.deepEqual(parseHide(JSON.stringify(saved)), saved);
  for (const bad of [null, '', '{', '5', '{"colour":"red","width":7,"dark":"x"}']) {
    assert.deepEqual(parseHide(bad), { ...DEFAULT_HIDE }, `${bad}`);
  }
});
