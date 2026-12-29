/**
 * SHAPES — whole moving things, found and followed, for Keep Shape.
 *
 * Joshua, 2026-12-29, about his brother's cat: "feel like it can track better",
 * and earlier "tracking an object that tries to keep the shape".
 *
 * The shader says, spot by spot, what does not match the room. That is a mask
 * with holes in it and no idea which spots belong together. This closes the
 * holes, works out which spots are one thing, follows each thing from frame to
 * frame with V1's tracker (vision/tracking.ts, Rule 4: one tracker), and hands
 * back a small picture saying which spots are which and how fast they are going.
 *
 * SPEED IS ACROSS THE PICTURE, in picture widths per second. A cat far away
 * and a cat close by at the same walk read differently, and nothing here can
 * know the difference.
 */

import { ObjectTracker, type TrackedObject } from '../../vision/tracking.js';
import { undoMove, type PictureMove } from './picture-match.js';

/** How much of a cell must differ from the room for the cell to count, 0..255. */
const CELL_THRESHOLD = 96;
/** Things smaller than this many cells are left alone: grain, a leaf. */
const LEAST_CELLS = 6;
/** Speed at the bright end of the ramp, in picture widths per second. */
export const FAST = 0.8;
/** Below this, in widths per second, a thing is not going anywhere. */
export const STILL = 0.02;
/** How long it has to be still before it is treated as part of the room. */
export const PARKED_MS = 3000;
/** A cell whose brightness has held this long is quiet. */
const QUIET_MS = 150;
/** Change in a cell's brightness, 0..255, that ends the quiet. */
const QUIET_CHANGE = 9;
/** Cells to a side of the patches a border is judged in. */
const TILE = 6;
/** A ghost's border shows at most this much of the memory's edge in the picture. */
const GHOST_SHARE = 0.45;
/**
 * A ghost stays one this long. Learning it away wears down the very edge that
 * gave it away, so asked again halfway it would be let off, half learned.
 */
const GHOST_MS = 800;
/** Speed is measured over this long, so a ragged outline is not a burst of speed. */
const SPEED_WINDOW_MS = 250;
/** A small thing has to be found this often before it is shown: grain is never in one place for long. */
const SHOWN_CONFIDENCE = 0.4;
/** A thing this many cells big is no grain, and is shown at once. */
const PLAINLY_THERE = 40;
/** More of the picture than this at once is the light changing, not a visitor. */
export const TOO_MUCH = 0.6;

export interface ShapeReading {
  /**
   * One texel per cell. Red: speed, on the ramp. Green: parked or a ghost, learn it.
   * Blue: inside a shown thing, holes filled. Alpha: inside or right beside one.
   */
  texels: Uint8Array;
  /** Things being shown. */
  count: number;
  /** The fastest of them, in picture widths per second. */
  fastest: number;
  /** Share of the picture that does not match the room. */
  share: number;
}

/** Slow things get most of the ramp: the difference between a stroll and a trot matters more than fast and faster. */
export function speedTone(widthsPerSecond: number): number {
  return Math.min(1, Math.sqrt(Math.max(0, widthsPerSecond) / FAST));
}

/** Grow (or, on the inverse, shrink) by one cell in the four directions. */
function spread(from: Uint8Array, into: Uint8Array, width: number, height: number, grow: 0 | 1): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const any = from[i] === grow
        || (x > 0 && from[i - 1] === grow) || (x < width - 1 && from[i + 1] === grow)
        || (y > 0 && from[i - width] === grow) || (y < height - 1 && from[i + width] === grow);
      into[i] = any ? grow : grow === 1 ? 0 : 1;
    }
  }
}

/** Joins what is up to four cells apart, and leaves the outline where it was. */
export function closeGaps(mask: Uint8Array, width: number, height: number): Uint8Array {
  const a = new Uint8Array(mask.length);
  const b = new Uint8Array(mask.length);
  spread(mask, a, width, height, 1);
  spread(a, b, width, height, 1);
  spread(b, a, width, height, 0);
  spread(a, b, width, height, 0);
  return b;
}

/** Close small gaps, then fill whatever is fenced in on every side. */
export function solidify(mask: Uint8Array, width: number, height: number): Uint8Array {
  const b = closeGaps(mask, width, height);
  // Walk in from the border over empty cells. What is empty and cannot be
  // reached is a hole, and a hole in a cat is cat.
  const outside = new Uint8Array(mask.length);
  const stack: number[] = [];
  const visit = (i: number): void => {
    if (b[i] === 0 && outside[i] === 0) { outside[i] = 1; stack.push(i); }
  };
  for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { visit(y * width); visit(y * width + width - 1); }
  while (stack.length > 0) {
    const i = stack.pop()!;
    const x = i % width;
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < width * (height - 1)) visit(i + width);
  }
  for (let i = 0; i < b.length; i++) b[i] = outside[i] === 0 ? 1 : 0;
  return b;
}

/**
 * GHOSTS: patches that do not match the room because the ROOM was learned wrong.
 *
 * Something in view when the learning began is learned as part of the room.
 * When it leaves, the floor it was standing on does not match, and shows up as a
 * thing of the same shape that never moves.
 *
 * Both a real thing and its ghost have an outline. The difference is whose
 * outline it is: a real thing's is in the picture NOW, and a ghost's is only in
 * the memory. So walk the border between a quiet patch and the room around it,
 * and ask which of the two pictures changes across it.
 *
 * Only quiet patches are asked, and only where they touch the room, which leaves
 * the plain middle of a slow cat alone: it is quiet too, but it touches cat.
 */
export function findGhosts(
  differs: Uint8Array, quiet: Uint8Array, now: Uint8Array, room: Uint8Array,
  width: number, height: number
): Uint8Array {
  const ghosts = new Uint8Array(differs.length);
  walkBorders(differs, quiet, now, room, width, height, (patch, acrossNow, acrossRoom) => {
    if (acrossNow < acrossRoom * GHOST_SHARE) for (const i of patch) ghosts[i] = 1;
  });
  return ghosts;
}

/**
 * Every patch of `differs` (of the cells `eligible` allows), and how much each
 * of the two pictures changes across its border with what does not differ.
 */
export function walkBorders(
  differs: Uint8Array, eligible: Uint8Array, now: Uint8Array, room: ArrayLike<number>,
  width: number, height: number,
  visit: (patch: readonly number[], acrossNow: number, acrossRoom: number) => void
): void {
  const seen = new Uint8Array(differs.length);
  const patch: number[] = [];
  const steps: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const across = Math.ceil(width / TILE);
  for (let start = 0; start < differs.length; start++) {
    if (seen[start] || !differs[start] || !eligible[start]) continue;
    patch.length = 0;
    patch.push(start);
    seen[start] = 1;
    // ADDED UP IN SMALL TILES, SIGNS KEPT. Across a border inside a bush every
    // pair of cells differs, but this way and that, and it adds up to nothing. A
    // hand against the bush differs the same way all along. By tiles, because
    // round the whole hand the other side goes from bush to window frame.
    const tiles = new Map<number, Float64Array>();
    let touches = 0;
    for (let k = 0; k < patch.length; k++) {
      const i = patch[k];
      const x = i % width;
      const y = (i / width) | 0;
      for (const [dx, dy] of steps) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const n = ny * width + nx;
        if (differs[n]) {
          if (eligible[n] && !seen[n]) { seen[n] = 1; patch.push(n); }
          continue;
        }
        // One cell further on each side, because the border runs through the
        // middle of the two cells beside it.
        const ox = nx + dx;
        const oy = ny + dy;
        const far = ox >= 0 && oy >= 0 && ox < width && oy < height && !differs[oy * width + ox]
          ? oy * width + ox : n;
        const ix = x - dx;
        const iy = y - dy;
        const deep = ix >= 0 && iy >= 0 && ix < width && iy < height && differs[iy * width + ix]
          ? iy * width + ix : i;
        const key = ((y / TILE) | 0) * across + ((x / TILE) | 0);
        let sum = tiles.get(key);
        if (!sum) tiles.set(key, sum = new Float64Array(6));
        for (let c = 0; c < 3; c++) {
          sum[c] += now[deep * 4 + c] - now[far * 4 + c];
          sum[3 + c] += room[deep * 4 + c] - room[far * 4 + c];
        }
        touches++;
      }
    }
    if (touches < 3) continue;
    let acrossNow = 0;
    let acrossRoom = 0;
    for (const sum of tiles.values()) {
      acrossNow += Math.hypot(sum[0], sum[1], sum[2]);
      acrossRoom += Math.hypot(sum[3], sum[4], sum[5]);
    }
    visit(patch, acrossNow, acrossRoom);
  }
}

export class ShapeKeeper {
  private readonly tracker = new ObjectTracker({
    // Five picture widths a second, before the tracker calls it another thing.
    // Its default is for things a long way off; a hand near the lens is fast.
    threshold: 1, minBlobArea: LEAST_CELLS, maxMatchDistance: 480, maxMissedFrames: 8,
    trailLength: 40, maxObjects: 16
  });
  /** When each thing was last seen going somewhere, by track id. */
  private lastMoving = new Map<number, number>();
  /** Each thing's speed, eased, so one thing is one colour from frame to frame. */
  private eased = new Map<number, number>();
  /** Each cell's colour when it last changed, and when that was. */
  private settled: Uint8Array | null = null;
  private since: Float64Array | null = null;
  /** Until when each cell is known to be a ghost. */
  private ghostUntil: Float64Array | null = null;
  /** The last reading, for what a thing was painted before it came apart. */
  private painted: Uint8Array | null = null;

  reset(): void {
    this.tracker.reset();
    this.lastMoving.clear();
    this.eased.clear();
    this.settled = null;
    this.since = null;
    this.painted = null;
  }

  /** The room's anchor moved: put what is being followed where it is now. */
  reanchor(move: PictureMove, width: number, height: number): void {
    // Every cell now looks at another spot, so none of them has been quiet.
    this.settled = null;
    this.painted = null;
    const back = undoMove(move);
    const cx = (width - 1) / 2;
    const cy = (height - 1) / 2;
    const put = (x: number, y: number): [number, number] => {
      const X = x - cx;
      const Y = y - cy;
      return [x + back.scale * X - back.turn * Y + back.dx, y + back.turn * X + back.scale * Y + back.dy];
    };
    for (const track of this.tracker.objects) {
      [track.centerX, track.centerY] = put(track.centerX, track.centerY);
      for (const point of track.trail) [point.x, point.y] = put(point.x, point.y);
    }
  }

  /**
   * `cells` is four bytes a cell: its colour now, and how much of it differs
   * from the room. `room` is the room's colour there. `now` is a clock in
   * milliseconds.
   */
  update(
    cells: Uint8Array, room: Uint8Array, width: number, height: number, now: number
  ): ShapeReading {
    const count = width * height;
    const raw = new Uint8Array(count);
    const quiet = new Uint8Array(count);
    if (!this.settled || !this.since || this.settled.length !== cells.length
      || (this.painted && this.painted.length !== cells.length)) {
      this.painted = null;
      this.settled = cells.slice();
      this.since = new Float64Array(count).fill(now);
      this.ghostUntil = new Float64Array(count);
    }
    let differs = 0;
    for (let i = 0; i < count; i++) {
      const at = i * 4;
      if (cells[at + 3] >= CELL_THRESHOLD) { raw[i] = 1; differs++; }
      if (Math.abs(cells[at] - this.settled[at]) > QUIET_CHANGE
        || Math.abs(cells[at + 1] - this.settled[at + 1]) > QUIET_CHANGE
        || Math.abs(cells[at + 2] - this.settled[at + 2]) > QUIET_CHANGE) {
        for (let c = 0; c < 3; c++) this.settled[at + c] = cells[at + c];
        this.since[i] = now;
        // Something is in front of it now, whatever it was.
        this.ghostUntil![i] = 0;
      } else if (now - this.since[i] >= QUIET_MS) {
        quiet[i] = 1;
      }
    }
    const ghosts = findGhosts(raw, quiet, cells, room, width, height);
    for (let i = 0; i < count; i++) {
      if (ghosts[i]) this.ghostUntil![i] = now + GHOST_MS;
      else if (raw[i] && now < this.ghostUntil![i]) ghosts[i] = 1;
      if (ghosts[i]) raw[i] = 0;
    }
    const share = differs / count;
    const solid = solidify(raw, width, height);
    const tracks = this.tracker.update(solid, width, height, now);
    const short = Math.min(width, height);

    const labels = this.tracker.labels;
    const sizes = new Map<number, number>();
    const inherited = new Map<number, { red: number; cells: number }>();
    if (labels) {
      for (let i = 0; i < count; i++) {
        const label = labels[i];
        if (label === 0) continue;
        sizes.set(label, (sizes.get(label) ?? 0) + 1);
        if (!this.painted || this.painted[i * 4 + 2] === 0) continue;
        let was = inherited.get(label);
        if (!was) inherited.set(label, was = { red: 0, cells: 0 });
        was.red += this.painted[i * 4];
        was.cells++;
      }
    }

    const tone = new Map<number, { red: number; green: number }>();
    let shown = 0;
    let fastest = 0;
    const alive = new Set<number>();
    for (const track of tracks) {
      alive.add(track.id);
      const measured = travelled(track, now) / short;
      const known = this.eased.get(track.id);
      const speed = known === undefined || track.ageSec * 1000 < SPEED_WINDOW_MS
        ? measured : known + (measured - known) * 0.15;
      this.eased.set(track.id, speed);
      if (speed >= STILL || !this.lastMoving.has(track.id)) this.lastMoving.set(track.id, now);
      const parked = now - (this.lastMoving.get(track.id) ?? now) > PARKED_MS;
      if (track.label === 0) continue;
      const size = sizes.get(track.label) ?? 0;
      if (track.confidence < SHOWN_CONFIDENCE && size < PLAINLY_THERE) continue;
      // A NEW THING HAS NO SPEED YET, and is usually half of an old one that
      // came apart. So until it has one of its own it keeps the old colour.
      const before = inherited.get(track.label);
      const red = track.ageSec * 1000 < SPEED_WINDOW_MS && before && before.cells > 0
        ? before.red / before.cells : speedTone(speed) * 255;
      tone.set(track.label, { red: Math.round(red), green: parked ? 255 : 0 });
      if (!parked) { shown++; fastest = Math.max(fastest, speed); }
    }
    for (const id of this.lastMoving.keys()) {
      if (!alive.has(id)) { this.lastMoving.delete(id); this.eased.delete(id); }
    }

    const texels = new Uint8Array(count * 4);
    if (labels) {
      for (let i = 0; i < count; i++) {
        const paint = tone.get(labels[i]);
        if (!paint) continue;
        texels[i * 4] = paint.red;
        texels[i * 4 + 1] = paint.green;
        texels[i * 4 + 2] = 255;
        texels[i * 4 + 3] = 255;
      }
      // TWO CELLS PAST THE EDGE, in colour and "beside" only: the sharp mask is
      // finer than a cell and reaches a little outside, and it needs a colour
      // there. Blue is left alone, or every shape would be two cells too fat.
      for (let ring = 0; ring < 2; ring++) {
        const before = texels.slice();
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (before[i * 4 + 3] !== 0) continue;
            const from = x > 0 && before[(i - 1) * 4 + 3] ? i - 1
              : x < width - 1 && before[(i + 1) * 4 + 3] ? i + 1
                : y > 0 && before[(i - width) * 4 + 3] ? i - width
                  : y < height - 1 && before[(i + width) * 4 + 3] ? i + width : -1;
            if (from < 0) continue;
            texels[i * 4] = before[from * 4];
            texels[i * 4 + 1] = before[from * 4 + 1];
            texels[i * 4 + 3] = 255;
          }
        }
      }
    }
    // Last, over whatever else was said of them: these are for learning, not for
    // showing. Only the ghost itself: beside it may be the real thing.
    for (let i = 0; i < count; i++) if (ghosts[i]) { texels[i * 4 + 1] = 255; texels[i * 4 + 2] = 0; }
    this.painted = texels;
    return { texels, count: shown, fastest, share };
  }
}

/**
 * Cells per second over the last quarter second: the middle value of its steps,
 * across and down separately. When two things touch, or one comes apart, the
 * centre leaps in a single step, and one leap cannot move a middle value. Signs
 * kept, so an outline that shivers in place adds up to standing still.
 */
function travelled(track: TrackedObject, now: number): number {
  const across: number[] = [];
  const down: number[] = [];
  for (let i = track.trail.length - 1; i > 0; i--) {
    const to = track.trail[i];
    const from = track.trail[i - 1];
    const seconds = (to.t - from.t) / 1000;
    if (seconds <= 0) continue;
    across.push((to.x - from.x) / seconds);
    down.push((to.y - from.y) / seconds);
    if (now - from.t >= SPEED_WINDOW_MS) break;
  }
  return Math.hypot(middle(across), middle(down));
}

function middle(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const half = values.length >> 1;
  return values.length % 2 ? values[half] : (values[half - 1] + values[half]) / 2;
}
