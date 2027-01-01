/**
 * HIDE COLOUR — everything close to one colour goes dark, the rest stands out.
 *
 * Joshua, 2027-01-01, with a photo of a bush full of dead leaves: "remove all
 * similar green colors and make it darker, and allow the other colors to pop
 * out".
 *
 * IT GOES BY HUE, and that is the difference from Colour Hide. A bush is one
 * hue in a hundred lightnesses, sunlit to nearly black, and a distance that
 * counts lightness would hide the middle of it and leave both ends. A colour
 * with no hue to speak of, a grey or a white, is matched by its lightness
 * instead, because there is nothing else to go by.
 */

export interface HideColour {
  /** The colour to hide, #rrggbb. */
  colour: string;
  /** How wide a range of shades goes with it, 0..1. */
  width: number;
  /** How dark they are made, 0..1. 1 is black. */
  dark: number;
}

/** Measured on his bush: this hue, this wide, takes the leaves and leaves the rest. */
export const DEFAULT_HIDE: HideColour = { colour: '#4f9a3a', width: 0.5, dark: 0.6 };

/** What the sliders mean to the shader: half the hue range in turns, and the light left. */
export function hideStrengths(hide: HideColour): { reach: number; keep: number } {
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  return { reach: 0.02 + 0.23 * clamp(hide.width), keep: 0.55 * (1 - clamp(hide.dark)) };
}

export function parseHide(text: string | null): HideColour {
  try {
    const saved = JSON.parse(text ?? 'null') as Partial<HideColour> | null;
    const unit = (v: unknown, other: number): number =>
      (typeof v === 'number' && v >= 0 && v <= 1 ? v : other);
    return {
      colour: /^#[0-9a-f]{6}$/i.test(String(saved?.colour)) ? String(saved?.colour) : DEFAULT_HIDE.colour,
      width: unit(saved?.width, DEFAULT_HIDE.width),
      dark: unit(saved?.dark, DEFAULT_HIDE.dark)
    };
  } catch {
    return { ...DEFAULT_HIDE };
  }
}
