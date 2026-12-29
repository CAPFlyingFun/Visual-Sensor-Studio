/**
 * PICTURE MATCH — how the WHOLE picture moved between two frames, measured
 * from the frames themselves.
 *
 * Joshua, 2026-12-29: "I was holding my phone and one of the cats was walking
 * towards me, but it didn't show... probably because my hand was moving
 * slightly and cancelling out the cats movement as it was walking slowly."
 *
 * He is right. A motion filter subtracts an old frame from the new one, and a
 * hand that drifts three pixels changes EVERY edge in the room, by more than a
 * slow cat changes anything. The cat is still in there, under a picture that
 * is lit up everywhere. So the old frame is laid back over the new one first,
 * and what is left is what moved on its own.
 *
 * WHY NOT THE GYRO (vision/alignment.ts). It needs a motion permission, an
 * assumed focal length, and it cannot see a hand moving SIDEWAYS, only one
 * turning. The picture already contains the answer to all three.
 *
 * WHY NOT estimateShift (vision/burst-capture.ts). It searches every offset in
 * a window, which is right for one burst and far too much work thirty times a
 * second. This starts from last frame's answer, which is nearly right already,
 * and corrects it.
 *
 * WHAT IT SOLVES FOR: sideways, up/down, tilt, and nearer/further, plus an
 * overall brightness change so auto-exposure is not mistaken for movement.
 * Least squares on the brightness slope (Lucas-Kanade), coarse to fine.
 *
 * ROBUST ON PURPOSE. A pixel that disagrees strongly with the rest counts for
 * little, because the thing worth seeing is exactly the thing that does NOT
 * move with the room. Without that a big cat would drag the match with it.
 *
 * WHAT IT CANNOT DO, stated rather than hidden: something filling most of the
 * picture IS the picture, so its movement is taken for the hand's; a blank
 * wall has nothing to match; and near and far things shift by different
 * amounts when the hand moves sideways, which one movement cannot undo.
 */

/**
 * The movement, as "where in the OLD frame to look for this pixel".
 * Measured about the centre, in pixels of the small plane it was matched on:
 *   oldX = x + scale*x - turn*y + dx
 *   oldY = y + turn*x + scale*y + dy
 */
export interface PictureMove {
  scale: number;
  turn: number;
  dx: number;
  dy: number;
}

export const NO_MOVE: PictureMove = { scale: 0, turn: 0, dx: 0, dy: 0 };

export interface PictureMatch {
  move: PictureMove;
  /**
   * The move as measured, before "too small to matter" rounds it to nothing.
   * For adding steps up: sixteen moves too small to matter can be one that does.
   */
  measured: PictureMove;
  /**
   * still    the two frames already line up; nothing was corrected.
   * matched  a movement was found and explains the picture better than none.
   * lost     nothing trustworthy was found, so `move` is no movement at all.
   */
  verdict: 'still' | 'matched' | 'lost';
}

/**
 * The short side the match runs at. Small enough to do every frame, and not
 * smaller: at 96, on a yard of dead leaves with a real hand's shake, the ground
 * was left up to two camera pixels out, which is the width of a leaf's edge. At
 * 192 it is under half of one.
 */
export const MATCH_SHORT_SIDE = 192;

/** A disagreement this large (0..1 brightness) counts for a quarter, more for almost nothing. */
const ROBUST_SCALE = 0.03;
/** Moves smaller than this at a corner, in small-plane pixels, are nothing. */
const STILL_LIMIT = 0.03;
/** Past a quarter of the picture the two frames are of different things. */
const MAX_TRAVEL_SHARE = 0.25;
const MAX_TURN = 0.2;
const MAX_SCALE = 0.15;
/** Least slope, per pixel, for a picture to be worth matching at all. */
const MIN_TEXTURE = 1e-5;
/** What a large move must bring the disagreement down to. */
const MUST_EXPLAIN = 0.75;
/** What any move must bring it down to before it is acted on. */
const WORTH_ACTING = 0.9;
/** The smallest copy a search for an unknown move starts from. */
const SMALLEST = 24;
/** And where one starts that already has a good guess. */
const GUESSED = 48;
/**
 * Pixels stepped over, by how large the copy is. Four thousand well-spread votes
 * settle five numbers as well as sixty thousand do.
 */
const skipFor = (short: number): number => (short >= 144 ? 8 : short >= 72 ? 4 : 1);
const STAGGER = 3;

interface Level { width: number; height: number; data: Float32Array }

function halve(plane: Level): Level {
  const width = plane.width >> 1;
  const height = plane.height >> 1;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const top = y * 2 * plane.width;
    const bottom = top + plane.width;
    for (let x = 0; x < width; x++) {
      data[y * width + x] = (plane.data[top + x * 2] + plane.data[top + x * 2 + 1]
        + plane.data[bottom + x * 2] + plane.data[bottom + x * 2 + 1]) / 4;
    }
  }
  return { width, height, data };
}

/** Solve five equations in place; false when they do not determine an answer. */
function solve5(m: Float64Array, r: Float64Array): boolean {
  const n = 5;
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(m[k * n + i]) > Math.abs(m[pivot * n + i])) pivot = k;
    }
    const size = m[pivot * n + i];
    if (!(Math.abs(size) > 1e-12)) return false;
    if (pivot !== i) {
      for (let k = 0; k < n; k++) {
        const held = m[i * n + k];
        m[i * n + k] = m[pivot * n + k];
        m[pivot * n + k] = held;
      }
      const held = r[i];
      r[i] = r[pivot];
      r[pivot] = held;
    }
    for (let k = i + 1; k < n; k++) {
      const factor = m[k * n + i] / m[i * n + i];
      if (factor === 0) continue;
      for (let j = i; j < n; j++) m[k * n + j] -= factor * m[i * n + j];
      r[k] -= factor * r[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    let value = r[i];
    for (let j = i + 1; j < n; j++) value -= m[i * n + j] * r[j];
    r[i] = value / m[i * n + i];
  }
  return true;
}

/** How far the furthest corner travels under a move, in that plane's pixels. */
export function cornerTravel(move: PictureMove, width: number, height: number): number {
  const reach = Math.hypot(width, height) / 2;
  return Math.hypot(move.dx, move.dy) + Math.hypot(move.scale, move.turn) * reach;
}

/** One level: refine `p` = [scale, turn, dx, dy] and `gain`, in place. */
function refine(
  now: Level, old: Level, p: Float64Array, gain: { value: number }, passes: number, skip: number
): { ok: boolean; last: number; texture: number } {
  const { width, height } = now;
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const m = new Float64Array(25);
  const r = new Float64Array(5);
  const j = new Float64Array(5);
  let last = Infinity;
  let texture = 0;
  for (let pass = 0; pass < passes; pass++) {
    m.fill(0);
    r.fill(0);
    let count = 0;
    for (let y = 1; y < height - 1; y++) {
      const Y = y - cy;
      // Every `skip`th pixel, staggered row by row so no direction is favoured.
      for (let x = 1 + (y * STAGGER) % skip; x < width - 1; x += skip) {
        const X = x - cx;
        const sx = x + p[0] * X - p[1] * Y + p[2];
        const sy = y + p[1] * X + p[0] * Y + p[3];
        // Skipped, never clamped: past the edge there is no old picture, and a
        // repeated edge row would vote for "nothing moved".
        if (!(sx >= 0 && sy >= 0 && sx < width - 1 && sy < height - 1)) continue;
        const ix = sx | 0;
        const iy = sy | 0;
        const fx = sx - ix;
        const fy = sy - iy;
        const at = iy * width + ix;
        const seen = (old.data[at] * (1 - fx) + old.data[at + 1] * fx) * (1 - fy)
          + (old.data[at + width] * (1 - fx) + old.data[at + width + 1] * fx) * fy;
        const here = y * width + x;
        const gx = (now.data[here + 1] - now.data[here - 1]) / 2;
        const gy = (now.data[here + width] - now.data[here - width]) / 2;
        const error = now.data[here] - seen - gain.value;
        const share = error / ROBUST_SCALE;
        const agree = 1 / (1 + share * share);
        const weight = agree * agree;
        j[0] = gx * X + gy * Y;
        j[1] = gy * X - gx * Y;
        j[2] = gx;
        j[3] = gy;
        j[4] = 1;
        for (let a = 0; a < 5; a++) {
          const wa = weight * j[a];
          r[a] += wa * error;
          for (let b = a; b < 5; b++) m[a * 5 + b] += wa * j[b];
        }
        count++;
      }
    }
    if (count * skip < width * height * 0.3) return { ok: false, last, texture };
    // The weaker of the two directions decides: a set of railings is strongly
    // textured across and says nothing at all about up and down.
    const xx = m[2 * 5 + 2] / count;
    const yy = m[3 * 5 + 3] / count;
    const xy = m[2 * 5 + 3] / count;
    texture = (xx + yy) / 2 - Math.sqrt(((xx - yy) / 2) ** 2 + xy * xy);
    for (let a = 1; a < 5; a++) for (let b = 0; b < a; b++) m[a * 5 + b] = m[b * 5 + a];
    if (!solve5(m, r)) return { ok: false, last, texture };
    for (let a = 0; a < 4; a++) p[a] += r[a];
    gain.value += r[4];
    last = cornerTravel({ scale: r[0], turn: r[1], dx: r[2], dy: r[3] }, width, height);
    if (last < 0.005) break;
  }
  return { ok: true, last, texture };
}

/**
 * How badly the picture disagrees with the old one under a move: the MEDIAN,
 * over the pixels that have an edge in them.
 *
 * The median, because a hand held up to the lens can be nearly half of the
 * picture and disagrees whatever the move is; an average would be about the
 * hand. Edges only, because a plain wall agrees with itself anywhere and would
 * vote for every answer at once.
 */
function disagreement(now: Level, old: Level, p: Float64Array, gain: number): number {
  const { width, height } = now;
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const bins = new Float64Array(64);
  const stride = Math.max(1, Math.round(Math.min(width, height) / 48));
  let total = 0;
  for (let y = 1; y < height - 1; y += stride) {
    for (let x = 1; x < width - 1; x += stride) {
      const X = x - cx;
      const Y = y - cy;
      const sx = x + p[0] * X - p[1] * Y + p[2];
      const sy = y + p[1] * X + p[0] * Y + p[3];
      if (!(sx >= 0 && sy >= 0 && sx < width - 1 && sy < height - 1)) continue;
      const ix = sx | 0;
      const iy = sy | 0;
      const fx = sx - ix;
      const fy = sy - iy;
      const at = iy * width + ix;
      const seen = (old.data[at] * (1 - fx) + old.data[at + 1] * fx) * (1 - fy)
        + (old.data[at + width] * (1 - fx) + old.data[at + width + 1] * fx) * fy;
      const here = y * width + x;
      const edge = Math.abs(now.data[here + 1] - now.data[here - 1])
        + Math.abs(now.data[here + width] - now.data[here - width]);
      const error = Math.abs(now.data[here] - seen - gain);
      bins[Math.min(63, (error * 400) | 0)] += edge;
      total += edge;
    }
  }
  if (!(total > 0)) return Infinity;
  let run = 0;
  for (let i = 0; i < 64; i++) {
    if (run + bins[i] >= total / 2) return (i + (total / 2 - run) / bins[i]) / 400;
    run += bins[i];
  }
  return Infinity;
}

/**
 * Where the old frame sits under the new one.
 *
 * `guess` is where it is already expected to be. See MoveChain, which builds it
 * out of the small steps between neighbouring frames.
 */
export function matchPictures(
  now: Float32Array, old: Float32Array, width: number, height: number,
  guess?: PictureMove
): PictureMatch {
  const lost: PictureMatch = { move: NO_MOVE, measured: NO_MOVE, verdict: 'lost' };
  if (width < 32 || height < 32
    || now.length < width * height || old.length < width * height) return lost;
  const nows: Level[] = [{ width, height, data: now }];
  const olds: Level[] = [{ width, height, data: old }];
  // WITH A GUESS, START AT 48. The smallest picture is there to find a large
  // unknown move, and at that size a big moving thing is most of the detail
  // there is, so it pulls a good guess away.
  const start = guess ? GUESSED : SMALLEST;
  while (Math.min(nows[nows.length - 1].width, nows[nows.length - 1].height) >= start * 2) {
    nows.push(halve(nows[nows.length - 1]));
    olds.push(halve(olds[olds.length - 1]));
  }
  const top = nows.length - 1;
  const from = guess ?? NO_MOVE;
  const shrink = 2 ** top;
  const p = new Float64Array([from.scale, from.turn, from.dx / shrink, from.dy / shrink]);
  const gain = { value: 0 };
  let end = { ok: false, last: Infinity, texture: 0 };
  for (let level = top; level >= 0; level--) {
    const short = Math.min(nows[level].width, nows[level].height);
    end = refine(nows[level], olds[level], p, gain, level === top ? 8 : 5, skipFor(short));
    if (!end.ok) return lost;
    if (level > 0) { p[2] *= 2; p[3] *= 2; }
  }
  const move: PictureMove = { scale: p[0], turn: p[1], dx: p[2], dy: p[3] };
  if (!p.every(Number.isFinite) || end.texture < MIN_TEXTURE || end.last > 0.25
    || Math.hypot(move.dx, move.dy) > Math.min(width, height) * MAX_TRAVEL_SHARE
    || Math.abs(move.turn) > MAX_TURN || Math.abs(move.scale) > MAX_SCALE) return lost;
  if (cornerTravel(move, width, height) < STILL_LIMIT) {
    return { move: NO_MOVE, measured: move, verdict: 'still' };
  }
  const without = disagreement(nows[0], olds[0], new Float64Array(4), gain.value);
  const withMove = disagreement(nows[0], olds[0], p, gain.value);
  // A LARGE move, a hundredth of the picture or more, has to explain the picture much better, not slightly. Laying
  // any busy picture somewhere else over itself improves it a little by luck;
  // the right place improves it a lot.
  if (cornerTravel(move, width, height) > Math.min(width, height) / 96) {
    return withMove > without * MUST_EXPLAIN ? lost : { move, measured: move, verdict: 'matched' };
  }
  // A SMALL one has to be clearly better than doing nothing. On a tripod the
  // best fit is never exactly zero: grain and whatever is moving pull it a hair
  // one way, and acting on that would light up a room that was dark. It is
  // still handed on as `measured`, because a slow drift is made of steps that
  // each look like that, unless it made things worse outright.
  if (withMove > without * WORTH_ACTING) {
    return { move: NO_MOVE, measured: withMove > without ? NO_MOVE : move, verdict: 'still' };
  }
  return { move, measured: move, verdict: 'matched' };
}

/**
 * The same move as a shader wants it: in fractions of the picture, so one
 * answer serves a texture of any size.
 *   oldU = u + scale*(u-.5) - turn*(v-.5)/aspect + shiftU
 *   oldV = v + turn*(u-.5)*aspect + scale*(v-.5) + shiftV
 */
export function moveToUv(
  move: PictureMove, width: number, height: number
): [number, number, number, number] {
  return [move.scale, move.turn, move.dx / width, move.dy / height];
}

/** One move after another, as a single move: first `near`, then `far` from there. */
export function thenMove(near: PictureMove, far: PictureMove): PictureMove {
  // Written as a turn-and-scale about the centre, z -> k*z + t, with k and t
  // two-part numbers; following one with the other multiplies the k's.
  const kr = 1 + near.scale;
  const ki = near.turn;
  const fr = 1 + far.scale;
  const fi = far.turn;
  return {
    scale: fr * kr - fi * ki - 1,
    turn: fr * ki + fi * kr,
    dx: fr * near.dx - fi * near.dy + far.dx,
    dy: fr * near.dy + fi * near.dx + far.dy
  };
}

/** The same move the other way: from a spot in the old picture to the new one. */
export function undoMove(move: PictureMove): PictureMove {
  const kr = 1 + move.scale;
  const ki = move.turn;
  const size = kr * kr + ki * ki;
  const ir = kr / size;
  const ii = -ki / size;
  return {
    scale: ir - 1,
    turn: ii,
    dx: -(ir * move.dx - ii * move.dy),
    dy: -(ir * move.dy + ii * move.dx)
  };
}
