import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAST, PARKED_MS, ShapeKeeper, findGhosts, solidify, speedTone
} from '../.test-build/v2/vision/shapes.js';
import { cornerTravel, thenMove, undoMove } from '../.test-build/v2/vision/picture-match.js';

const W = 40;
const H = 60;
const FLOOR = [150, 90, 60];
const THING = [30, 30, 34];
/** Cells and room for a thing at `now`, over a room that may remember one at `was`. */
function scene(now, was = null) {
  const cells = new Uint8Array(W * H * 4);
  const room = new Uint8Array(W * H * 4);
  const inside = (box, x, y) => box && x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const here = inside(now, x, y) ? THING : FLOOR;
      const learned = inside(was, x, y) ? THING : FLOOR;
      for (let c = 0; c < 3; c++) { cells[i + c] = here[c]; room[i + c] = learned[c]; }
      cells[i + 3] = here === learned ? 0 : 255;
    }
  }
  return [cells, room];
}
const at = (reading, x, y) => [...reading.texels.slice((y * W + x) * 4, (y * W + x) * 4 + 4)];

test('holes inside a thing are filled, and the space around it is not', () => {
  const mask = new Uint8Array(W * H);
  for (let y = 10; y < 30; y++) for (let x = 8; x < 28; x++) {
    if (x < 10 || x > 25 || y < 12 || y > 27) mask[y * W + x] = 1;
  }
  mask[20 * W + 8] = 0;
  const solid = solidify(mask, W, H);
  assert.equal(solid[20 * W + 18], 1, 'the middle of a ring, even one with a nick in it');
  assert.equal(solid[20 * W + 34], 0);
  assert.equal(solid[0], 0);
});

test('one thing is one colour, by its speed', () => {
  const keeper = new ShapeKeeper();
  let reading;
  for (let i = 0; i < 30; i++) {
    reading = keeper.update(...scene([4 + (i >> 1), 20, 10, 8]), W, H, 1000 + i * 1000 / 30);
  }
  // Half a cell a frame, 40 cells across, 30 frames a second.
  assert.equal(reading.count, 1);
  assert.ok(Math.abs(reading.fastest - 0.375) < 0.06, `got ${reading.fastest.toFixed(3)} widths a second`);
  const reds = new Set();
  for (let y = 20; y < 28; y++) for (let x = 18; x < 28; x++) reds.add(at(reading, x, y)[0]);
  assert.equal(reds.size, 1, 'every cell of it');
  assert.ok(Math.abs([...reds][0] - speedTone(reading.fastest) * 255) <= 1);
  assert.deepEqual(at(reading, 2, 50), [0, 0, 0, 0], 'and the room is left alone');
  assert.equal(speedTone(FAST), 1);
  assert.ok(speedTone(FAST / 4) > 0.45, 'slow things are given room on the ramp');
});

test('a thing that stops is handed to the background, and not before three seconds', () => {
  const keeper = new ShapeKeeper();
  let reading;
  let parkedAt = 0;
  for (let i = 0; i < 180; i++) {
    const t = i * 1000 / 30;
    reading = keeper.update(...scene([Math.min(16, 4 + i), 20, 10, 8]), W, H, t);
    if (!parkedAt && at(reading, 20, 24)[1] === 255) parkedAt = t;
  }
  assert.ok(parkedAt > PARKED_MS && parkedAt < PARKED_MS + 1500, `parked after ${Math.round(parkedAt)} ms`);
  assert.equal(reading.count, 0, 'and it no longer counts as moving');
});

test('a ghost is learned away, and the thing that left it is kept', () => {
  const keeper = new ShapeKeeper();
  const start = [4, 20, 10, 8];
  let reading;
  // It was in the room from the start; now it has gone across the floor.
  for (let i = 0; i < 20; i++) {
    reading = keeper.update(...scene([22 + (i >> 2), 20, 10, 8], start), W, H, i * 1000 / 30);
  }
  const ghost = at(reading, 8, 24);
  assert.equal(ghost[1], 255, 'the empty floor is to be learned');
  assert.equal(ghost[2], 0, 'and not shown');
  const thing = at(reading, 30, 24);
  assert.equal(thing[1], 0);
  assert.equal(thing[2], 255, 'the thing itself is shown');
});

test('a real thing standing still is not a ghost', () => {
  const [cells, room] = scene([14, 20, 10, 8]);
  const differs = new Uint8Array(W * H);
  for (let i = 0; i < differs.length; i++) differs[i] = cells[i * 4 + 3] ? 1 : 0;
  const quiet = new Uint8Array(W * H).fill(1);
  assert.equal(findGhosts(differs, quiet, cells, room, W, H).some((v) => v), false,
    'its outline is in the picture now');
  assert.equal(findGhosts(differs, quiet, room, cells, W, H).some((v) => v), true,
    'and the other way round, it is only in the memory');
});

test('a move undone is no move', () => {
  const move = { scale: 0.03, turn: -0.05, dx: 7, dy: -4 };
  assert.ok(cornerTravel(thenMove(move, undoMove(move)), 96, 128) < 1e-9);
  assert.ok(cornerTravel(thenMove(undoMove(move), move), 96, 128) < 1e-9);
});
