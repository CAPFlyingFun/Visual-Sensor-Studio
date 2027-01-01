/**
 * UNDO THERMAL COLOURS — a picture a thermal app coloured in, put back to
 * plain light and dark.
 *
 * Joshua, 2027-01-01, with a photo and a clip from THG Start: "would be
 * interesting to convert back to normal view".
 *
 * A thermal app takes one number a pixel, how warm, and looks it up on a colour
 * scale. So every colour in the picture is a place along one line through colour
 * space, and the nearest place on that line gives the number back: cold dark,
 * hot light.
 *
 * WHAT IT IS NOT. Not the colours the eye would see: those were never recorded.
 * And not degrees: the app stretches its scale afresh over whatever is in view,
 * so in his clip 46.8°F is green in one frame and 46.2°F yellow in another.
 */

/**
 * THG Start's rainbow scale, coldest first, evenly spaced along its length.
 * Measured from his own photo and clip, 2027-01-01, not taken from the app.
 * The shader is handed these same numbers, so the two cannot disagree.
 */
export const THERMAL_SCALE: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 70], [2, 23, 111], [4, 50, 150], [6, 75, 190], [10, 113, 215], [12, 146, 188],
  [17, 165, 145], [33, 179, 104], [60, 193, 67], [92, 207, 35], [131, 223, 16], [177, 234, 10],
  [224, 235, 9], [242, 196, 14], [244, 150, 21], [242, 103, 29], [239, 56, 36], [238, 25, 56],
  [241, 50, 91], [244, 92, 113], [247, 132, 138], [250, 173, 162], [252, 211, 190], [255, 235, 230]
];

/** Further from the scale than this, 0..255, a colour begins not to be on it, and by the second is not. */
export const OFF_SCALE: readonly [number, number] = [45, 80];

/** Where a colour is along the scale, 0 cold to 1 hot, and how far off it. */
export function alongScale(r: number, g: number, b: number): { heat: number; off: number } {
  let best = Infinity;
  let heat = 0;
  for (let k = 0; k < THERMAL_SCALE.length - 1; k++) {
    const from = THERMAL_SCALE[k];
    const to = THERMAL_SCALE[k + 1];
    const way = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const here = [r - from[0], g - from[1], b - from[2]];
    const t = Math.min(1, Math.max(0, (here[0] * way[0] + here[1] * way[1] + here[2] * way[2])
      / (way[0] ** 2 + way[1] ** 2 + way[2] ** 2)));
    const gap = (here[0] - way[0] * t) ** 2 + (here[1] - way[1] * t) ** 2 + (here[2] - way[2] * t) ** 2;
    if (gap < best) { best = gap; heat = (k + t) / (THERMAL_SCALE.length - 1); }
  }
  return { heat, off: Math.sqrt(best) };
}

/**
 * Whether a picture is coloured with this scale at all: nearly all of it on the
 * scale, plainly coloured, and spread along it. A white wall sits on the hot end
 * by itself and a sunset in the middle.
 */
export function looksThermal(rgba: ArrayLike<number>): boolean {
  let on = 0;
  let coloured = 0;
  const heats: number[] = [];
  const count = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
    const { heat, off } = alongScale(r, g, b);
    if (off <= OFF_SCALE[0]) on++;
    heats.push(heat);
    const most = Math.max(r, g, b);
    if (most > 50 && (most - Math.min(r, g, b)) / most > 0.55) coloured++;
  }
  if (count === 0) return false;
  heats.sort((a, b) => a - b);
  const spread = heats[Math.floor(count * 0.95)] - heats[Math.floor(count * 0.05)];
  return spread > 0.3 && on / count > 0.85 && coloured / count > 0.6;
}
