import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_MOVE, cornerTravel, matchPictures, moveToUv, thenMove
} from '../.test-build/v2/vision/picture-match.js';
import {
  COMPARE_LEVELS, DEFAULT_COMPARE, MAX_COMPARE_BACK, backForFilter, backForLevel, blipNote, compareNote, gridScale, motionGrid, speedScaleNote
} from '../.test-build/v2/render/motion-compare.js';

/*
 * STEADY, on pictures whose movement is known because it was put there.
 * Joshua, 2026-12-29: a cat walked towards him and did not show, "probably
 * because my hand was moving slightly".
 */
const W = 96;
const H = 128;
let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const grain = () => Math.sqrt(-2 * Math.log(random() + 1e-9)) * Math.cos(6.2832 * random());
const BLOBS = Array.from({ length: 140 }, () =>
  [random() * 140 - 22, random() * 172 - 22, 2 + random() * 9, random() - 0.5]);
const world = (x, y) => {
  let value = 0.5;
  for (const [bx, by, r, k] of BLOBS) {
    const d = ((x - bx) ** 2 + (y - by) ** 2) / (r * r);
    if (d < 9) value += 0.5 * k * Math.exp(-d);
  }
  return value;
};
/** The room as seen after `move`, with an optional thing [x, y, radius] in front and a brightness change. */
function picture(move, thing = null, gain = 0, noise = 0.004) {
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const X = x - (W - 1) / 2;
      const Y = y - (H - 1) / 2;
      let value = world(x + move.scale * X - move.turn * Y + move.dx,
        y + move.turn * X + move.scale * Y + move.dy);
      if (thing && (x - thing[0]) ** 2 + (y - thing[1]) ** 2 < thing[2] ** 2) value = 0.85 - 0.1 * Math.sin(x - thing[0]);
      out[y * W + x] = value + gain + noise * grain();
    }
  }
  return out;
}
const off = (found, real) => cornerTravel({
  scale: found.scale - real.scale, turn: found.turn - real.turn,
  dx: found.dx - real.dx, dy: found.dy - real.dy
}, W, H);
const HAND = { scale: 0.004, turn: 0.006, dx: 2.2, dy: -1.4 };

test('the hand is found, tilt and distance included, and auto-exposure is not mistaken for it', () => {
  const match = matchPictures(picture(HAND, null, 0.03), picture(NO_MOVE), W, H);
  assert.equal(match.verdict, 'matched');
  assert.ok(off(match.move, HAND) < 0.1, `furthest corner off by ${off(match.move, HAND).toFixed(3)} px`);
});

test('something moving in front does not drag the match with it', () => {
  // The cat is in a different place in the two frames; the room is what counts.
  const now = picture(HAND, [44, 74, 16]);
  const before = picture(NO_MOVE, [38, 66, 16]);
  const match = matchPictures(now, before, W, H, NO_MOVE);
  assert.equal(match.verdict, 'matched');
  assert.ok(off(match.move, HAND) < 0.25, `furthest corner off by ${off(match.move, HAND).toFixed(3)} px`);
});

test('a still phone is left alone, even with something moving in view', () => {
  const match = matchPictures(picture(NO_MOVE, [44, 74, 16]), picture(NO_MOVE, [38, 66, 16]), W, H, NO_MOVE);
  assert.ok(cornerTravel(match.move, W, H) < 0.1,
    'or Steady would add movement to a phone on a tripod');
});

test('nothing to match is reported as lost, never as a guess', () => {
  const wall = () => Float32Array.from({ length: W * H }, () => 0.5 + 0.004 * grain());
  assert.equal(matchPictures(wall(), wall(), W, H).verdict, 'lost', 'a blank wall');
  const railings = (shift) => Float32Array.from({ length: W * H },
    (_, i) => 0.5 + 0.3 * Math.sin((i % W + shift) / 3) + 0.004 * grain());
  assert.equal(matchPictures(railings(1), railings(0), W, H).verdict, 'lost',
    'railings say nothing about up and down');
  assert.equal(matchPictures(picture({ ...NO_MOVE, dx: 40 }), picture(NO_MOVE), W, H).verdict, 'lost',
    'a swing past a quarter of the picture');
  assert.deepEqual(matchPictures(wall(), wall(), W, H).move, NO_MOVE, 'and lost moves nothing');
});

test('small steps add up to the long reach', () => {
  // Followed by hand through a point: near first, then far.
  const near = { scale: 0.01, turn: 0.02, dx: 1.5, dy: -2 };
  const far = { scale: -0.02, turn: 0.01, dx: -0.5, dy: 3 };
  const go = (m, [x, y]) => [x + m.scale * x - m.turn * y + m.dx, y + m.turn * x + m.scale * y + m.dy];
  for (const point of [[0, 0], [30, -20], [-48, 64]]) {
    const direct = go(thenMove(near, far), point);
    const walked = go(far, go(near, point));
    assert.ok(Math.hypot(direct[0] - walked[0], direct[1] - walked[1]) < 1e-9);
  }
  // A step too small to act on is still handed over to be added up.
  const tiny = { ...NO_MOVE, dx: 0.02 };
  const match = matchPictures(picture(tiny, null, 0, 0), picture(NO_MOVE, null, 0, 0), W, H, NO_MOVE);
  assert.equal(match.verdict, 'still');
  assert.deepEqual(match.move, NO_MOVE);
  assert.ok(Math.abs(match.measured.dx - 0.02) < 0.005, `measured ${match.measured.dx}`);
  assert.deepEqual(moveToUv({ scale: 0, turn: 0, dx: 24, dy: 32 }, W, H), [0, 0, 0.25, 0.25]);
});

test('Compare with: the last frame unless asked, and the note says how long ago that is', () => {
  assert.deepEqual(COMPARE_LEVELS.map((level) => level.back), [1, 2, 4, 8, 16]);
  assert.equal(backForLevel(DEFAULT_COMPARE), 1, 'nothing changes until it is chosen');
  assert.equal(backForLevel('nonsense'), 1);
  assert.equal(MAX_COMPARE_BACK, 16);
  assert.match(compareNote('8', 30), /0\.27 s ago\./);
  assert.match(compareNote('8', 60), /0\.13 s ago\./, 'the MEASURED rate, not an assumed one');
  assert.match(compareNote('8', 0), /until measured/);
  assert.match(speedScaleNote(1, { width: 384, height: 512 }), /in 1\.6 s or faster/);
  assert.match(speedScaleNote(16, { width: 576, height: 768 }), /in 26 s or faster/);
});

test('Blip needs a frame between the two ends, so its shortest reach is two', () => {
  assert.equal(backForFilter('1', true), 2);
  assert.equal(backForFilter('1', false), 1);
  assert.equal(backForFilter('16', true), 16);
  assert.match(blipNote('1', 60), /within 2 frames, 0\.03 s\./);
  assert.match(blipNote('8', 0), /at 30 fps, until measured/);
});

test('motion is measured on a finer grid, and the kept frames stay inside the memory they are allowed', () => {
  for (const level of COMPARE_LEVELS) {
    const short = motionGrid(level.back);
    assert.ok(short >= 576, `${level.label}: finer than the 384 that looked like a blur`);
    // Four bytes a pixel, on the tallest picture a phone gives.
    const megabytes = short * short * 16 / 9 * 4 * level.back / 1e6;
    assert.ok(megabytes < 40, `${level.label}: ${megabytes.toFixed(0)} MB of kept frames`);
  }
  assert.equal(gridScale({ width: 768, height: 1366 }), 2);
  // The same speed is the same sentence whatever it was measured on.
  assert.equal(speedScaleNote(4, { width: 768, height: 1024 }), speedScaleNote(4, { width: 384, height: 512 }));
});
