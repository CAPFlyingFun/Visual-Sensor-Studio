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
 * AND THE OUTLINE IS NOT ENOUGH. A foot moved half its width leaves a strip in
 * front and a strip behind, each with floor on one side and unchanged foot on
 * the other: each other's mirror image, with an edge in both pictures. So the
 * colours are asked as well. Of the two a spot has had, now and then, the one
 * more of the unchanged picture round about looks like is what things stand ON,
 * and the other is the thing.
 *
 * AND ONE PATCH CAN BE BOTH, that foot's two strips touching or a cat walking
 * across the spot it left. Going from floor to foot is the exact opposite change
 * of going from foot to floor, so patches are cut where the change turns round.
 * Then neighbouring pieces are held to each other. An edge between them in only
 * ONE picture means they are the same kind: a cat in front of both floor and
 * table leg, or a white shirt and black trousers on one lawn. An edge in BOTH
 * means one is here and the other is gone.
 */

import { ObjectTracker } from '../../vision/tracking.js';
import { closeGaps, solidify } from './shapes.js';

/** How much of a cell must differ from the memory for the cell to count, 0..255. */
const CELL_THRESHOLD = 96;
const LEAST_CELLS = 5;
const SHOWN_CONFIDENCE = 0.4;
/** A thing this many cells big is shown at once. */
const PLAINLY_THERE = 40;
/** The whole scene may be this much brighter or dimmer and still be the same scene. */
const MOST_BALANCE = 2.2;

export interface GhostReading {
  /** Per cell. Red: added. Green: missing. Both: one or the other. Blue: inside one, holes filled. Alpha: in or beside. */
  texels: Uint8Array;
  /** The same for things to be added to the pile this frame, or null when there are none. */
  stamp: Uint8Array | null;
  added: number;
  missing: number;
  /** How much brighter each colour of the whole scene is than it was remembered. */
  balance: [number, number, number];
  /** Share of the picture that does not match the memory. */
  share: number;
  /** So much differs that this cannot be the scene that was remembered. */
  elsewhere: boolean;
}

/** Leaning less than this either way, a cell is marked as both: it cannot tell. */
const UNSURE = 0.5;
/** With this much of the picture different it is some other scene, and nothing can be said. */
const ANOTHER_SCENE = 0.65;
/** A thing smaller than this is not counted, or left on the pile. */
const LEAST_TO_LEAVE = 12;
/** And one that has gone less far than this, in cells, has not gone anywhere. */
const LEAST_TRAVEL = 5;
/** Something set down and not moved for this long is left on the pile too, in milliseconds. */
const SET_DOWN = 900;

interface Followed {
  /** Where it was first seen, and where it has been lying still since when. */
  firstX: number;
  firstY: number;
  /** Where it was, and how many cells, a frame ago. */
  lastX: number;
  lastY: number;
  area: number;
  stillX: number;
  stillY: number;
  stillSince: number;
  /** Where it was last left on the pile. */
  stampedX: number;
  stampedY: number;
  stamped: boolean;
}

/** A change at least this big has a direction worth trusting, 0..255. */
const A_CHANGE = 24;
/** Two changes go the same way when the cosine of the angle between them is over this. */
const SAME_WAY = 0;
/** Red, green and blue together have to change this much across a step for an edge. */
const AN_EDGE = 60;
/** How many cells' worth of say each cell of shared border has. */
const NEIGHBOURS_SAY = 6;
/** How much the outline counts beside the colours. */
const OUTLINE_SAYS = 0.6;

const STEPS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/** Where to look round about a cell: five rings, each with as many places to look. */
const ROUND_ABOUT: ReadonlyArray<readonly [number, number]> = [5, 9, 15, 23, 33].flatMap((radius, ring) =>
  Array.from({ length: 16 }, (_, k): readonly [number, number] => {
    const angle = (k + (ring % 2) / 2) * Math.PI / 8;
    return [Math.round(Math.cos(angle) * radius), Math.round(Math.sin(angle) * radius)];
  }));

function away(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number): number {
  return Math.abs(a[i * 4] - b[j * 4]) + Math.abs(a[i * 4 + 1] - b[j * 4 + 1]) + Math.abs(a[i * 4 + 2] - b[j * 4 + 2]);
}

/**
 * For every cell that differs, which it is: towards 1 for something added,
 * towards -1 for something missing. Zero where nothing differs. `changed` is
 * what differs as found, `patches` the same with its small gaps closed.
 */
export function tellApart(
  changed: Uint8Array, patches: Uint8Array, now: Uint8Array, then: ArrayLike<number>,
  width: number, height: number
): Float32Array {
  const count = patches.length;
  const at = (x: number, y: number): number =>
    (x >= 0 && y >= 0 && x < width && y < height ? y * width + x : -1);

  /** What the unchanged picture round about says of one cell, -1..1. */
  const asked = (i: number): number => {
    const x = i % width;
    const y = (i / width) | 0;
    let on = 0;
    let looked = 0;
    for (const [dx, dy] of ROUND_ABOUT) {
      const n = at(x + dx, y + dy);
      if (n < 0 || patches[n]) continue;
      const likeNow = away(now, i, now, n);
      const likeThen = away(then, i, now, n);
      looked++;
      on += (likeNow - likeThen) / Math.max(1, likeNow + likeThen);
    }
    return looked > 0 ? on / looked : 0;
  };

  /** How big the change is here, and which way each colour went. */
  const change = (i: number, c: number): number => now[i * 4 + c] - then[i * 4 + c];
  const size = new Float32Array(count);
  for (let i = 0; i < count; i++) if (patches[i]) size[i] = Math.hypot(change(i, 0), change(i, 1), change(i, 2));

  const piece = new Int32Array(count).fill(-1);
  const pieces: Array<{
    cells: number[]; lean: number;
    /** By neighbour: cells of shared border, and how much each picture changes over it. */
    beside: Map<number, [number, number, number]>;
  }> = [];
  // First the cells with a plain change, each joined to neighbours that changed
  // the same way as the piece has so far. Only these: where one kind meets the
  // other there is a row of cells that hardly changed, being half of each, and
  // walking over those would join the two.
  for (let start = 0; start < count; start++) {
    if (size[start] < A_CHANGE || piece[start] >= 0) continue;
    const cells = [start];
    const way = [change(start, 0), change(start, 1), change(start, 2)];
    piece[start] = pieces.length;
    for (let k = 0; k < cells.length; k++) {
      const x = cells[k] % width;
      const y = (cells[k] / width) | 0;
      for (const [dx, dy] of STEPS) {
        const n = at(x + dx, y + dy);
        if (n < 0 || piece[n] >= 0 || size[n] < A_CHANGE) continue;
        const dot = change(n, 0) * way[0] + change(n, 1) * way[1] + change(n, 2) * way[2];
        if (dot < SAME_WAY * size[n] * Math.hypot(way[0], way[1], way[2])) continue;
        for (let c = 0; c < 3; c++) way[c] += change(n, c);
        piece[n] = pieces.length;
        cells.push(n);
      }
    }
    pieces.push({ cells, lean: 0, beside: new Map() });
  }
  // Then the rest, each to the piece that reaches it first.
  const queue: number[] = [];
  for (let i = 0; i < count; i++) if (piece[i] >= 0) queue.push(i);
  for (let next = 0, k = 0; ; k++) {
    if (k === queue.length) {
      while (next < count && (!patches[next] || piece[next] >= 0)) next++;
      if (next === count) break;
      piece[next] = pieces.length;
      pieces.push({ cells: [next], lean: 0, beside: new Map() });
      queue.push(next);
    }
    const i = queue[k];
    for (const [dx, dy] of STEPS) {
      const n = at((i % width) + dx, ((i / width) | 0) + dy);
      if (n < 0 || !patches[n] || piece[n] >= 0) continue;
      piece[n] = piece[i];
      pieces[piece[i]].cells.push(n);
      queue.push(n);
    }
  }

  /** One further on if that is on the same side of the outline, else the cell itself. */
  const deeper = (x: number, y: number, dx: number, dy: number, inside: boolean): number => {
    const next = at(x + dx, y + dy);
    return next >= 0 && (patches[next] === 1) === inside ? next : y * width + x;
  };
  for (let id = 0; id < pieces.length; id++) {
    const { cells, beside } = pieces[id];
    // Signs kept and added up by direction, as walkBorders does it and for the
    // same reason: across texture the differences cancel, across an outline not.
    const sums = new Map<number, Float64Array>();
    let said = 0;
    let weight = 0;
    for (const i of cells) {
      const x = i % width;
      const y = (i / width) | 0;
      if (changed[i]) {
        said += asked(i) * size[i];
        weight += size[i];
      }
      for (const [dx, dy] of STEPS) {
        const n = at(x + dx, y + dy);
        if (n < 0 || piece[n] === id) continue;
        if (patches[n]) {
          // Two cells apart on each side: the one in the middle is half of each.
          const mine = at(x - dx, y - dy);
          const theirs = at(x + 2 * dx, y + 2 * dy);
          const from = mine >= 0 && piece[mine] === id ? mine : i;
          const to = theirs >= 0 && piece[theirs] === piece[n] ? theirs : n;
          const shared = beside.get(piece[n]) ?? [0, 0, 0];
          shared[0]++;
          shared[1] += away(now, from, now, to);
          shared[2] += away(then, from, then, to);
          beside.set(piece[n], shared);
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
      }
    }
    let acrossNow = 0;
    let acrossThen = 0;
    for (const sum of sums.values()) {
      acrossNow += Math.hypot(sum[0], sum[1], sum[2]);
      acrossThen += Math.hypot(sum[3], sum[4], sum[5]);
    }
    pieces[id].lean = (weight > 0 ? said / weight : 0)
      + OUTLINE_SAYS * (acrossNow - acrossThen) / Math.max(1, acrossNow + acrossThen);
  }

  // Settled together, the ones with most to say first.
  const order = pieces.map((_, id) => id)
    .sort((a, b) => Math.abs(pieces[b].lean) * pieces[b].cells.length - Math.abs(pieces[a].lean) * pieces[a].cells.length);
  const kind = new Int8Array(pieces.length);
  /** How much was said for the kind it came to, neighbours included, a cell. */
  const surety = new Float32Array(pieces.length);
  for (let round = 0; round < 6; round++) {
    let settled = true;
    for (const id of order) {
      const { cells, lean, beside } = pieces[id];
      let says = lean * cells.length;
      for (const [other, [shared, inNow, inThen]] of beside) {
        const less = Math.min(inNow, inThen) / shared;
        const more = Math.max(inNow, inThen) / shared;
        const alike = more < AN_EDGE || less < more * 0.4 ? 1 : less > AN_EDGE && less > more * 0.6 ? -1 : 0;
        says += alike * kind[other] * shared * NEIGHBOURS_SAY;
      }
      surety[id] = Math.abs(says) / cells.length;
      const is = says >= 0 ? 1 : -1;
      if (is !== kind[id]) { kind[id] = is; settled = false; }
    }
    if (settled) break;
  }
  const out = new Float32Array(count);
  for (let id = 0; id < pieces.length; id++) {
    const says = kind[id] * (0.3 + Math.min(0.7, surety[id]));
    for (const i of pieces[id].cells) out[i] = says;
  }
  return out;
}

/** The middle ratio of now to then, from the cells that have not changed. */
export function measureBalance(
  cells: Uint8Array, memory: Uint8Array, differs: Uint8Array
): [number, number, number] {
  const out: [number, number, number] = [1, 1, 1];
  // Counted into narrow bins rather than sorted: this runs on every frame.
  const bins = 512;
  const counts = new Uint32Array(bins);
  for (let c = 0; c < 3; c++) {
    counts.fill(0);
    let total = 0;
    for (let i = 0; i < differs.length; i++) {
      // Too dark or blown out, and the ratio is mostly rounding.
      const then = memory[i * 4 + c];
      const now = cells[i * 4 + c];
      if (differs[i] || then < 24 || then > 235 || now > 250) continue;
      counts[Math.min(bins - 1, (now / then) * (bins / 4) | 0)]++;
      total++;
    }
    if (total < differs.length * 0.05) continue;
    let bin = 0;
    let before = 0;
    while (before + counts[bin] < total / 2) before += counts[bin++];
    // How far into its bin the middle one falls.
    const ratio = (bin + (total / 2 - before) / counts[bin]) * 4 / bins;
    out[c] = Math.min(MOST_BALANCE, Math.max(1 / MOST_BALANCE, ratio));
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
    if (differs > count * ANOTHER_SCENE) {
      // Pointed at something else, or covered. Colouring all of it in would say
      // everything is new and everything is missing, which is no answer.
      this.arrivals.reset();
      this.departures.reset();
      this.stamps.clear();
      this.leaning = null;
      return {
        texels: new Uint8Array(count * 4), stamp: null, added: 0, missing: 0,
        balance: [this.balance[0], this.balance[1], this.balance[2]], share: differs / count, elsewhere: true
      };
    }
    const measured = measureBalance(cells, memory, raw);
    for (let c = 0; c < 3; c++) this.balance[c] += (measured[c] - this.balance[c]) * 0.25;

    // The memory as it would look in today's light, or a cloud would put an
    // edge round everything that only one of the two pictures has.
    const lit = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) lit[i * 4 + c] = memory[i * 4 + c] * this.balance[c];

    // Small gaps are closed before it is judged and holes filled after, each
    // kind by itself. Filled first, the unchanged middle of a foot that moved a
    // little would join the place it left to the place it went.
    const patches = closeGaps(raw, width, height);
    const leans = tellApart(raw, patches, cells, lit, width, height);
    if (!this.leaning || this.leaning.length !== count) this.leaning = new Float32Array(count);
    const isHere = new Uint8Array(count);
    const isGone = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      if (!patches[i]) { this.leaning[i] = 0; continue; }
      this.leaning[i] = this.leaning[i] === 0 ? leans[i] : this.leaning[i] + (leans[i] - this.leaning[i]) * 0.35;
      if (this.leaning[i] >= 0) isHere[i] = 1; else isGone[i] = 1;
    }
    const here = solidify(isHere, width, height);
    const gone = solidify(isGone, width, height);
    for (let i = 0; i < count; i++) {
      if (isGone[i]) here[i] = 0;
      if (here[i]) gone[i] = 0;
    }

    const texels = new Uint8Array(count * 4);
    /** Cells in each thing of the kind last marked. */
    const sizes = new Map<number, number>();
    const mark = (
      tracker: ObjectTracker, mask: Uint8Array, channel: 0 | 1
    ): ReadonlySet<number> => {
      const tracks = tracker.update(mask, width, height, now);
      const labels = tracker.labels!;
      sizes.clear();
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
        if (patches[i] && Math.abs(this.leaning![i]) < UNSURE) texels[i * 4 + 1 - channel] = 255;
        texels[i * 4 + 2] = 255;
        texels[i * 4 + 3] = 255;
      }
      return shown;
    };
    /** Of those, the ones big enough to be worth counting out loud. */
    const worthCounting = (shown: ReadonlySet<number>): number =>
      [...shown].filter((label) => (sizes.get(label) ?? 0) >= LEAST_TO_LEAVE).length;
    const missing = worthCounting(mark(this.departures, gone, 1));
    const added = mark(this.arrivals, here, 0);

    let stamp: Uint8Array | null = null;
    if (piling) {
      const alive = new Set<number>();
      const wanted = new Set<number>();
      for (const track of this.arrivals.objects) {
        alive.add(track.id);
        if (!added.has(track.label) || (sizes.get(track.label) ?? 0) < LEAST_TO_LEAVE) continue;
        let known = this.stamps.get(track.id);
        if (!known) {
          this.stamps.set(track.id, known = {
            firstX: track.centerX, firstY: track.centerY, lastX: track.centerX, lastY: track.centerY,
            area: sizes.get(track.label)!, stillX: track.centerX, stillY: track.centerY,
            stillSince: now, stampedX: 0, stampedY: 0, stamped: false
          });
        }
        // Half gone, twice the size or somewhere else altogether since the last
        // frame: another leaf, taken for the same one. Nothing has travelled.
        const area = sizes.get(track.label)!;
        const step = Math.hypot(track.centerX - known.lastX, track.centerY - known.lastY);
        if (step > Math.max(3, (track.width + track.height) / 6)
          || area > known.area * 1.6 || area < known.area / 1.6) {
          known.firstX = track.centerX;
          known.firstY = track.centerY;
          known.stillSince = now;
        }
        known.lastX = track.centerX;
        known.lastY = track.centerY;
        known.area = area;
        if (Math.hypot(track.centerX - known.stillX, track.centerY - known.stillY) > 1) {
          known.stillX = track.centerX;
          known.stillY = track.centerY;
          known.stillSince = now;
        }
        if (!this.readyToStamp(known, track, width, height, now)) continue;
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
      added: worthCounting(added), missing,
      balance: [this.balance[0], this.balance[1], this.balance[2]],
      share: differs / count,
      elsewhere: false
    };
  }

  /**
   * A ROW OF CATS, NOT A SMEAR OF CAT. A thing is laid down once it is wholly in
   * view, and again each time it has gone its own length, so each one is beside
   * the last instead of on top of it.
   *
   * And it has to have come from somewhere, or been put down and left. A branch
   * in the wind differs from the memory all day long and does neither.
   */
  private readyToStamp(
    known: Followed, track: { centerX: number; centerY: number; width: number; height: number;
      confidence: number }, width: number, height: number, now: number
  ): boolean {
    if (track.confidence < SHOWN_CONFIDENCE) return false;
    const left = track.centerX - track.width / 2;
    const top = track.centerY - track.height / 2;
    if (left < 1 || top < 1 || left + track.width > width - 1 || top + track.height > height - 1) return false;
    if (!known.stamped) {
      return Math.hypot(track.centerX - known.firstX, track.centerY - known.firstY)
          >= Math.max(LEAST_TRAVEL, (track.width + track.height) * 0.15)
        || now - known.stillSince >= SET_DOWN;
    }
    const dx = Math.abs(track.centerX - known.stampedX);
    const dy = Math.abs(track.centerY - known.stampedY);
    return dx >= track.width * 1.02 || dy >= track.height * 1.02;
  }
}
