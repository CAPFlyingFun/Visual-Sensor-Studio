/**
 * GHOSTS — what has been added to a remembered scene, and what is missing.
 *
 * Joshua, 2026-12-29: "'Ghost' where it like keeps adding so you can see added
 * or missing lol."
 *
 * A spot that differs from the memory is one of two things. Something is there
 * now that was not, or something was there that is not now, and the spot itself
 * cannot say which: both are just different. Its OUTLINE can. A thing that is
 * here has an edge in the picture now; a thing that has gone has one only in the
 * memory. That is the same question Keep Shape asks to find its own mistakes
 * (vision/shapes.ts, walkBorders), and it is asked with the same code.
 *
 * Something swapped for something else has an edge in both, and is called added:
 * it is there, whatever was there before.
 *
 * AND ONE PATCH CAN BE BOTH. A foot moved half its width leaves the place it was
 * touching the place it is, and a cat walks across the empty spot. Where two
 * such meet, BOTH pictures change at once: now goes from floor to foot exactly
 * where the memory goes from foot to floor. Inside one thing only one of them
 * ever does. So patches are cut along that line first and judged in pieces.
 *
 * AND SOMETIMES THE OUTLINE CANNOT SAY. A thing that moved less than its own
 * width leaves a strip in front and a strip behind, each with floor on one side
 * and unchanged foot on the other, and the two strips are each other's mirror
 * image. Then the smaller of the two colours is taken for the thing and the
 * larger for what it is on, which is what an eye does.
 */

import { ObjectTracker } from '../../vision/tracking.js';
import { solidify } from './shapes.js';

/** How much of a cell must differ from the memory for the cell to count, 0..255. */
const CELL_THRESHOLD = 96;
const LEAST_CELLS = 5;
const SHOWN_CONFIDENCE = 0.4;
/** A thing this many cells big is shown at once. */
const PLAINLY_THERE = 40;
/** The whole scene may be this much brighter or dimmer and still be the same scene. */
const MOST_BALANCE = 2.2;

export interface GhostReading {
  /** Per cell. Red: added. Green: missing. Blue: inside one, holes filled. Alpha: in or beside. */
  texels: Uint8Array;
  /** The same for things to be added to the pile this frame, or null when there are none. */
  stamp: Uint8Array | null;
  added: number;
  missing: number;
  /** How much brighter each colour of the whole scene is than it was remembered. */
  balance: [number, number, number];
  /** Share of the picture that does not match the memory. */
  share: number;
}

interface Followed {
  /** Where it was last left on the pile. */
  stampedX: number;
  stampedY: number;
  stamped: boolean;
}

/** How much a picture has to change across a step for the step to be an edge in it, 0..255. */
const AN_EDGE = 26;
/** How alike two neighbouring cells must be to be the same surface, 0..255. */
const SAME_SURFACE = 14;
/** And how alike to where the walk over that surface began. */
const SAME_OVERALL = 48;
/** An outline this undecided, of 1, is no answer. */
const UNDECIDED = 0.45;
/** Cells of border a piece needs before it can be judged on its own. */
const LEAST_BORDER = 4;

const STEPS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

function apart(picture: ArrayLike<number>, a: number, b: number): number {
  return Math.max(Math.abs(picture[a * 4] - picture[b * 4]),
    Math.abs(picture[a * 4 + 1] - picture[b * 4 + 1]), Math.abs(picture[a * 4 + 2] - picture[b * 4 + 2]));
}

/** How many cells of one surface can be walked to from here in a picture, up to a limit. */
function surface(picture: ArrayLike<number>, start: number, width: number, count: number, limit: number): number {
  const seen = new Uint8Array(count);
  const queue = [start];
  seen[start] = 1;
  for (let k = 0; k < queue.length && queue.length < limit; k++) {
    const i = queue[k];
    const x = i % width;
    for (const n of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
      if (n < 0 || n >= count || seen[n]) continue;
      if (apart(picture, n, i) > SAME_SURFACE || apart(picture, n, start) > SAME_OVERALL) continue;
      seen[n] = 1;
      queue.push(n);
    }
  }
  return queue.length;
}

/**
 * For every cell that differs, which it is: towards 1 for something added,
 * towards -1 for something missing. Zero where nothing differs.
 */
export function tellApart(
  differs: Uint8Array, now: Uint8Array, then: ArrayLike<number>, width: number, height: number
): Float32Array {
  const piece = new Int32Array(differs.length).fill(-1);
  const pieces: Array<{ cells: number[]; now: number; then: number; border: number; beside: Map<number, number> }> = [];
  const at = (x: number, y: number): number =>
    (x >= 0 && y >= 0 && x < width && y < height ? y * width + x : -1);
  /** One further on in a direction if that is still inside the patch, else the cell itself. */
  const deeper = (x: number, y: number, dx: number, dy: number, inside: boolean): number => {
    const next = at(x + dx, y + dy);
    return next >= 0 && (differs[next] === 1) === inside ? next : y * width + x;
  };
  for (let start = 0; start < differs.length; start++) {
    if (!differs[start] || piece[start] >= 0) continue;
    const id = pieces.length;
    const cells = [start];
    const beside = new Map<number, number>();
    // Signs kept and added up by direction, as walkBorders does it and for the
    // same reason: across texture the differences cancel, across an outline not.
    const sums = new Map<number, Float64Array>();
    let border = 0;
    piece[start] = id;
    for (let k = 0; k < cells.length; k++) {
      const i = cells[k];
      const x = i % width;
      const y = (i / width) | 0;
      for (const [dx, dy] of STEPS) {
        const n = at(x + dx, y + dy);
        if (n < 0) continue;
        if (differs[n]) {
          if (piece[n] === id) continue;
          // Measured a cell further out on each side: the edge runs through the
          // two in the middle, which are half of each.
          const near = deeper(x, y, -dx, -dy, true);
          const far = deeper(x + dx, y + dy, dx, dy, true);
          const cut = apart(now, near, far) > AN_EDGE && apart(then, near, far) > AN_EDGE;
          if (cut) {
            if (piece[n] >= 0) beside.set(piece[n], (beside.get(piece[n]) ?? 0) + 1);
          } else if (piece[n] < 0) {
            piece[n] = id;
            cells.push(n);
          }
          continue;
        }
        const near = deeper(x, y, -dx, -dy, true);
        const far = deeper(x + dx, y + dy, dx, dy, false);
        const key = ((y / 6) | 0) * width + ((x / 6) | 0);
        let sum = sums.get(key);
        if (!sum) sums.set(key, sum = new Float64Array(6));
        for (let c = 0; c < 3; c++) {
          sum[c] += now[near * 4 + c] - now[far * 4 + c];
          sum[3 + c] += then[near * 4 + c] - then[far * 4 + c];
        }
        border++;
      }
    }
    let acrossNow = 0;
    let acrossThen = 0;
    for (const sum of sums.values()) {
      acrossNow += Math.hypot(sum[0], sum[1], sum[2]);
      acrossThen += Math.hypot(sum[3], sum[4], sum[5]);
    }
    pieces.push({ cells, now: acrossNow, then: acrossThen, border, beside });
  }
  const leans = pieces.map(({ cells, now: a, then: b, border }) => {
    if (border < LEAST_BORDER) return 0;
    const outline = (a - b) / Math.max(1, a + b);
    if (Math.abs(outline) >= UNDECIDED || cells.length < LEAST_CELLS) return outline;
    // From three places in it, because any one cell may be half of an edge.
    let nowSize = 0;
    let thenSize = 0;
    for (const share of [0.25, 0.5, 0.75]) {
      const from = cells[(cells.length * share) | 0];
      nowSize += surface(now, from, width, differs.length, differs.length / 4);
      thenSize += surface(then, from, width, differs.length, differs.length / 4);
    }
    return outline * 0.4 + (thenSize - nowSize) / (thenSize + nowSize);
  });
  const out = new Float32Array(differs.length);
  for (let id = 0; id < pieces.length; id++) {
    let lean = leans[id];
    if (pieces[id].border < LEAST_BORDER) {
      // Shut in by other pieces, it cannot be judged by its own outline. But it
      // was cut from them because it is the OTHER kind.
      let most = 0;
      for (const [other, shared] of pieces[id].beside) {
        if (shared > most && leans[other] !== 0) { most = shared; lean = -leans[other]; }
      }
      if (lean === 0) lean = 0.01;
    }
    for (const i of pieces[id].cells) out[i] = lean;
  }
  return out;
}

/** The middle ratio of now to then, from the cells that have not changed. */
export function measureBalance(
  cells: Uint8Array, memory: Uint8Array, differs: Uint8Array
): [number, number, number] {
  const out: [number, number, number] = [1, 1, 1];
  for (let c = 0; c < 3; c++) {
    const ratios: number[] = [];
    for (let i = 0; i < differs.length; i++) {
      // Too dark or blown out, and the ratio is mostly rounding.
      const then = memory[i * 4 + c];
      const now = cells[i * 4 + c];
      if (differs[i] || then < 24 || then > 235 || now > 250) continue;
      ratios.push(now / then);
    }
    if (ratios.length < differs.length * 0.05) continue;
    ratios.sort((a, b) => a - b);
    out[c] = Math.min(MOST_BALANCE, Math.max(1 / MOST_BALANCE, ratios[ratios.length >> 1]));
  }
  return out;
}

/** Two cells of "beside" around what is marked, so a finer mask has a colour to use at its edge. */
export function haloed(texels: Uint8Array, width: number, height: number): Uint8Array {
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
  return texels;
}

const following = (): ObjectTracker => new ObjectTracker({
  threshold: 1, minBlobArea: LEAST_CELLS, maxMatchDistance: 480, maxMissedFrames: 8,
  trailLength: 4, maxObjects: 24
});

export class GhostKeeper {
  /** One for each kind, so that a cat crossing an empty spot stays one cat. */
  private readonly arrivals = following();
  private readonly departures = following();
  private stamps = new Map<number, Followed>();
  private balance: [number, number, number] = [1, 1, 1];
  /** Which kind each cell has been, eased, so an outline that shivers does not flicker it. */
  private leaning: Float32Array | null = null;

  reset(): void {
    this.arrivals.reset();
    this.departures.reset();
    this.stamps.clear();
    this.balance = [1, 1, 1];
    this.leaning = null;
  }

  /**
   * `cells` is a cell's colour now and how much of it differs; `memory` the
   * colour remembered there. `piling` asks which things to add to the pile.
   */
  update(
    cells: Uint8Array, memory: Uint8Array, width: number, height: number,
    now: number, piling: boolean
  ): GhostReading {
    const count = width * height;
    const raw = new Uint8Array(count);
    let differs = 0;
    for (let i = 0; i < count; i++) if (cells[i * 4 + 3] >= CELL_THRESHOLD) { raw[i] = 1; differs++; }
    const measured = measureBalance(cells, memory, raw);
    for (let c = 0; c < 3; c++) this.balance[c] += (measured[c] - this.balance[c]) * 0.25;

    // The memory as it would look in today's light, or a cloud would put an
    // edge round everything that only one of the two pictures has.
    const lit = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) lit[i * 4 + c] = memory[i * 4 + c] * this.balance[c];

    // Judged as found and filled in afterwards, each kind by itself. Filled
    // first, the unchanged middle of a foot that moved a little would join the
    // place it left to the place it went.
    const leans = tellApart(raw, cells, lit, width, height);
    if (!this.leaning || this.leaning.length !== count) this.leaning = new Float32Array(count);
    let here = new Uint8Array(count);
    let gone = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      if (!raw[i]) { this.leaning[i] = 0; continue; }
      this.leaning[i] = this.leaning[i] === 0 ? leans[i] : this.leaning[i] + (leans[i] - this.leaning[i]) * 0.35;
      if (this.leaning[i] >= -0.05) here[i] = 1; else gone[i] = 1;
    }
    const [wasHere, wasGone] = [here, gone];
    here = solidify(here, width, height) as Uint8Array<ArrayBuffer>;
    gone = solidify(gone, width, height) as Uint8Array<ArrayBuffer>;
    for (let i = 0; i < count; i++) {
      if (wasGone[i]) here[i] = 0;
      if (wasHere[i] || here[i]) gone[i] = 0;
    }

    const texels = new Uint8Array(count * 4);
    const mark = (
      tracker: ObjectTracker, mask: Uint8Array, channel: 0 | 1
    ): ReadonlySet<number> => {
      const tracks = tracker.update(mask, width, height, now);
      const labels = tracker.labels!;
      const sizes = new Map<number, number>();
      for (let i = 0; i < count; i++) if (labels[i]) sizes.set(labels[i], (sizes.get(labels[i]) ?? 0) + 1);
      const shown = new Set<number>();
      for (const track of tracks) {
        if (track.label !== 0
          && (track.confidence >= SHOWN_CONFIDENCE || (sizes.get(track.label) ?? 0) >= PLAINLY_THERE)) {
          shown.add(track.label);
        }
      }
      for (let i = 0; i < count; i++) {
        if (!shown.has(labels[i])) continue;
        texels[i * 4 + channel] = 255;
        texels[i * 4 + 2] = 255;
        texels[i * 4 + 3] = 255;
      }
      return shown;
    };
    const added = mark(this.arrivals, here, 0);
    const missing = mark(this.departures, gone, 1);

    let stamp: Uint8Array | null = null;
    if (piling) {
      const alive = new Set<number>();
      const wanted = new Set<number>();
      for (const track of this.arrivals.objects) {
        alive.add(track.id);
        if (!added.has(track.label)) continue;
        let known = this.stamps.get(track.id);
        if (!known) this.stamps.set(track.id, known = { stampedX: 0, stampedY: 0, stamped: false });
        if (!this.readyToStamp(known, track, width, height)) continue;
        wanted.add(track.label);
        known.stamped = true;
        known.stampedX = track.centerX;
        known.stampedY = track.centerY;
      }
      for (const id of this.stamps.keys()) if (!alive.has(id)) this.stamps.delete(id);
      if (wanted.size > 0) {
        const labels = this.arrivals.labels!;
        stamp = new Uint8Array(count * 4);
        for (let i = 0; i < count; i++) {
          if (!wanted.has(labels[i])) continue;
          stamp[i * 4] = 255;
          stamp[i * 4 + 2] = 255;
          stamp[i * 4 + 3] = 255;
        }
        haloed(stamp, width, height);
      }
    }
    return {
      texels: haloed(texels, width, height), stamp,
      added: added.size, missing: missing.size,
      balance: [this.balance[0], this.balance[1], this.balance[2]],
      share: differs / count
    };
  }

  /**
   * A ROW OF CATS, NOT A SMEAR OF CAT. A thing is laid down once it is wholly in
   * view, and again each time it has gone its own length, so each one is beside
   * the last instead of on top of it.
   */
  private readyToStamp(
    known: Followed, track: { centerX: number; centerY: number; width: number; height: number;
      confidence: number }, width: number, height: number
  ): boolean {
    if (track.confidence < SHOWN_CONFIDENCE) return false;
    const left = track.centerX - track.width / 2;
    const top = track.centerY - track.height / 2;
    if (left < 1 || top < 1 || left + track.width > width - 1 || top + track.height > height - 1) return false;
    if (!known.stamped) return true;
    const dx = Math.abs(track.centerX - known.stampedX);
    const dy = Math.abs(track.centerY - known.stampedY);
    return dx >= track.width * 1.02 || dy >= track.height * 1.02;
  }
}
