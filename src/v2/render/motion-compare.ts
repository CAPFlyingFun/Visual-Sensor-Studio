/**
 * COMPARE WITH — how far back a motion filter looks for the frame it compares
 * against. One registry (Rule 5), one owner (Rule 1).
 *
 * Joshua, 2026-12-29: "you should be able to adjust like how after it updates
 * per second or compares like every other frame".
 *
 * Every motion filter subtracts an older frame from this one. The older frame
 * was always the last one, and in a thirtieth of a second a slow thing barely
 * moves: a cat walking towards the phone changes less than the sensor's own
 * flicker, so there is nothing there to find however good the filter is.
 * Reaching further back lets the movement add up first.
 *
 * THE PICTURE STILL UPDATES ON EVERY CAMERA FRAME. This is how far apart the
 * two compared frames are, not how often the screen refreshes; slowing the
 * refresh would lose the fast things and gain nothing for the slow ones.
 *
 * WHAT IT COSTS. Something fast is in two different places in the two frames,
 * so it shows twice: where it was and where it is.
 */

import { NOMINAL_FPS } from './frame-average.js';

export interface CompareLevel {
  id: string;
  /** For the chip. */
  label: string;
  /** Frames between the two that are compared. */
  back: number;
  note: string;
}

export const COMPARE_LEVELS: readonly CompareLevel[] = [
  { id: '1', label: 'Last frame', back: 1, note: 'Best for fast things.' },
  { id: '2', label: '2 back', back: 2, note: 'Every other frame.' },
  { id: '4', label: '4 back', back: 4, note: 'Good for walking pace.' },
  { id: '8', label: '8 back', back: 8, note: 'Brings out slow things. Fast ones start to show twice.' },
  { id: '16', label: '16 back', back: 16, note: 'For very slow things. Fast ones show twice.' }
];

export const DEFAULT_COMPARE = '1';

/** The most frames the renderer is ever asked to keep. */
export const MAX_COMPARE_BACK = Math.max(...COMPARE_LEVELS.map((level) => level.back));

export function compareById(id: string): CompareLevel | undefined {
  return COMPARE_LEVELS.find((level) => level.id === id);
}

export function backForLevel(id: string): number {
  return compareById(id)?.back ?? 1;
}

/** The gap in time, from the rate the camera is measured to deliver. */
export function compareNote(id: string, deliveredFps: number): string {
  const level = compareById(id);
  if (!level) return '';
  const measured = deliveredFps > 1;
  const seconds = level.back / (measured ? deliveredFps : NOMINAL_FPS);
  return `Compares with ${seconds.toFixed(2)} s ago${measured ? '' : ' (at 30 fps, until measured)'}. ${level.note}`;
}

/** The grid motion was first measured on, and the one speeds are stated in. */
export const BASE_GRID = 384;

/**
 * HOW FINE A GRID MOTION IS MEASURED ON, by its short side.
 *
 * 384 stretched over a phone screen is three screen pixels to a measurement,
 * which is most of why a motion filter looked like a blur. Twice that shows
 * things half the size. What it costs is memory: every kept frame is four times
 * bigger, so the longest reach, which keeps sixteen, gets a grid in between.
 * Either way the kept frames stay under about 30 MB.
 */
export function motionGrid(back: number): number {
  return back > 8 ? 576 : 768;
}

/** How much finer than the base grid a size is. */
export function gridScale(size: { width: number; height: number }): number {
  const short = Math.min(size.width, size.height);
  return short > 0 ? short / BASE_GRID : 1;
}

/**
 * How far back THIS filter looks. Blip needs a frame between the two ends, so
 * "last frame" means two back for it: the shortest visit there is.
 */
export function backForFilter(id: string, needsMiddle: boolean): number {
  return needsMiddle ? Math.max(2, backForLevel(id)) : backForLevel(id);
}

/** Compare with, as it reads for Blip: how short a visit counts, and the delay. */
export function blipNote(id: string, deliveredFps: number): string {
  const back = backForFilter(id, true);
  const fps = deliveredFps > 1 ? deliveredFps : NOMINAL_FPS;
  const assumed = deliveredFps > 1 ? '' : ' (at 30 fps, until measured)';
  return `Marks what came and went within ${back} frames, ${(back / fps).toFixed(2)} s${assumed}. `
    + 'Further back also catches slower visits.';
}

/** What Speed calls full brightness: this many analysis pixels between the two frames, at 30 fps. */
export const SPEED_FULL_SCALE = 8;

/**
 * Speed's brightest colour in words: how long something that fast would take
 * to cross the picture. Reaching further back lowers it, which is how a slow
 * thing gets a colour at all, so the scale has to be said out loud.
 */
export function speedScaleNote(back: number, analysis: { width: number; height: number }): string {
  if (!(back > 0) || !(analysis.width > 0)) return '';
  const pixelsPerSecond = SPEED_FULL_SCALE * NOMINAL_FPS / back;
  const seconds = analysis.width / gridScale(analysis) / pixelsPerSecond;
  return `Brightest colour: crossing the picture in ${seconds < 10 ? seconds.toFixed(1) : seconds.toFixed(0)} s or faster.`;
}
