import test from 'node:test';
import assert from 'node:assert/strict';
import { GhostKeeper, measureBalance } from '../.test-build/v2/vision/ghosts.js';

/*
 * GHOST — added or missing.
 *
 * A spot that differs from the memory looks the same either way: different. What
 * is checked here is that the two are told apart, on the cases that got it wrong
 * while it was being built from Joshua's own clips: a foot moved less than its
 * width, a cat crossing the spot it left, and a tail in front of a table leg.
 */

const W = 60;
const H = 90;
const FLOOR = [150, 90, 60];
const THING = [30, 30, 34];
const POST = [70, 72, 80];

const inside = (box, x, y) => box && x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3];
/** Cells and memory for things at `now`, over a scene that remembers things at `was`. */
function scene(now, was, { post = null, thing = THING, light = 1 } = {}) {
  const cells = new Uint8Array(W * H * 4);
  const memory = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const ground = inside(post, x, y) ? POST : FLOOR;
      const here = now.some((box) => inside(box, x, y)) ? thing : ground;
      const then = was.some((box) => inside(box, x, y)) ? thing : ground;
      for (let c = 0; c < 3; c++) { cells[i + c] = here[c] * light; memory[i + c] = then[c]; }
      cells[i + 3] = here === then ? 0 : 255;
    }
  }
  return [cells, memory];
}
const run = (keeper, frames, make, piling = false, from = 0) => {
  let reading;
  const stamps = [];
  for (let i = from; i < from + frames; i++) {
    reading = keeper.update(...make(i), W, H, 1000 + i * 1000 / 30, piling);
    if (reading.stamp) stamps.push(i);
  }
  return { reading, stamps };
};
/** 'added', 'missing' or '' at a cell. */
const at = ({ texels }, x, y) => {
  const i = (y * W + x) * 4;
  return texels[i + 2] === 0 ? '' : texels[i] ? 'added' : texels[i + 1] ? 'missing' : '?';
};

test('a thing that came is added, and a thing that went is missing', () => {
  const came = run(new GhostKeeper(), 12, () => scene([[20, 30, 14, 12]], [])).reading;
  assert.deepEqual([came.added, came.missing], [1, 0]);
  assert.equal(at(came, 26, 36), 'added');
  const went = run(new GhostKeeper(), 12, () => scene([], [[20, 30, 14, 12]])).reading;
  assert.deepEqual([went.added, went.missing], [0, 1]);
  assert.equal(at(went, 26, 36), 'missing');
  assert.equal(at(went, 5, 5), '', 'and the rest is left alone');
});

test('a thing moved less than its own width is added in front and missing behind', () => {
  const { reading } = run(new GhostKeeper(), 12, () => scene([[16, 30, 18, 24]], [[24, 30, 18, 24]]));
  assert.equal(at(reading, 19, 42), 'added', 'where it is now');
  assert.equal(at(reading, 38, 42), 'missing', 'where it was');
  assert.equal(at(reading, 29, 42), '', 'and the middle, which looks the same, says nothing');
});

test('a thing standing clear of where it was is one of each', () => {
  const { reading } = run(new GhostKeeper(), 12, () => scene([[8, 30, 14, 12]], [[36, 30, 14, 12]]));
  assert.deepEqual([reading.added, reading.missing], [1, 1]);
  assert.equal(at(reading, 14, 36), 'added');
  assert.equal(at(reading, 42, 36), 'missing');
});

test('a thing in front of two backgrounds is still one thing', () => {
  // A quarter of it is over a dark post, which on its own looks like the thing
  // there and the floor colours round about would call it the other way.
  const post = [22, 0, 5, H];
  for (const [now, was, kind] of [[[[20, 30, 24, 14]], [], 'added'], [[], [[20, 30, 24, 14]], 'missing']]) {
    const { reading } = run(new GhostKeeper(), 12, () => scene(now, was, { post, thing: [190, 180, 170] }));
    assert.equal(at(reading, 24, 36), kind, `over the post: ${kind}`);
    assert.equal(at(reading, 38, 36), kind, `over the floor: ${kind}`);
    assert.equal(reading.added + reading.missing, 1);
  }
});

test('the light is measured from what has not changed', () => {
  const [cells, memory] = scene([[10, 20, 30, 40]], [], { light: 0.8 });
  const differs = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) differs[i] = cells[i * 4 + 3] ? 1 : 0;
  for (const ratio of measureBalance(cells, memory, differs)) {
    assert.ok(Math.abs(ratio - 0.8) < 0.02, `got ${ratio.toFixed(3)}`);
  }
  const { reading } = run(new GhostKeeper(), 30, () => scene([[20, 30, 14, 12]], [], { light: 0.8 }));
  assert.equal(at(reading, 26, 36), 'added', 'and a dimmer room does not turn things round');
});

test('another scene altogether is said to be one, not coloured in', () => {
  const { reading } = run(new GhostKeeper(), 5, () => scene([[0, 0, W, 80]], []));
  assert.equal(reading.elsewhere, true);
  assert.deepEqual([reading.added, reading.missing], [0, 0]);
  assert.ok(reading.texels.every((v) => v === 0));
});

test('Keep adding leaves a row, not a smear', () => {
  const walk = (i) => scene([[-12 + i, 30, 12, 8]], []);
  const { stamps } = run(new GhostKeeper(), 60, walk, true);
  assert.ok(stamps.length >= 3 && stamps.length <= 5, `got ${stamps}`);
  assert.ok(stamps[0] >= 12, 'not before it is wholly in view');
  for (let k = 1; k < stamps.length; k++) {
    assert.ok(stamps[k] - stamps[k - 1] >= 12, `each its own length from the last, got ${stamps}`);
  }
  assert.equal(run(new GhostKeeper(), 60, walk, false).stamps.length, 0, 'and nothing with the switch off');
});

test('Keep adding takes what is put down, and not what sways', () => {
  const put = run(new GhostKeeper(), 90, () => scene([[20, 30, 12, 8]], []), true);
  assert.equal(put.stamps.length, 1, 'once, after it has been left there');
  assert.ok(put.stamps[0] >= 25, `got frame ${put.stamps[0]}`);
  const branch = run(new GhostKeeper(), 150, (i) => scene([[Math.round(20 + 2.4 * Math.sin(i / 3)), 30, 12, 8]], []), true);
  assert.equal(branch.stamps.length, 0, 'a branch in the wind goes nowhere');
});
