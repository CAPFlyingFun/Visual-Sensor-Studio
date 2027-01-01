/**
 * FILTERS — the one registry (Rule 5) and the one filter definition (Rule 4).
 *
 * A filter is a GLSL fragment shader plus metadata. The strip, the capability
 * checks and every render target read THIS list; there is no second list in
 * HTML, no switch statement naming the same filters again, and no separate
 * preview/photo implementations — preview and photo are the same shader at
 * different sizes, which makes Rule 4 structural rather than a convention.
 *
 * GPU-first is an adopted V2 decision (see the design spec's addendum): the
 * CPU path on main produced 0.40 MP filtered frames at 6 fps while the camera
 * delivered 12.2 MP. Point-wise work belongs in a fragment shader. There is
 * deliberately NO CPU fallback — that would be exactly the second
 * implementation Rule 4 forbids; where WebGL is missing the page says so.
 */

import { OFF_SCALE, THERMAL_SCALE } from '../vision/thermal-colours.js';
import { ironbowColor } from '../../vision/motion-ironbow.js';
import { LEVELS_MIN_SPAN } from '../vision/exposure.js';
import type { CustomLens } from '../../vision/lens.js';

export type FilterFamily = 'view' | 'motion' | 'time' | 'night' | 'custom';

export interface FilterDefinition {
  id: string;
  name: string;
  family: FilterFamily;
  /** Needs frame history (uPrevious) — in the display pass or the state pass. */
  temporal: boolean;
  supportsPhoto: boolean;
  supportsVideo: boolean;
  /**
   * Also reads uMiddle, the frame HALFWAY back to uPrevious (Blip). Needs at
   * least two frames kept, and lines up with this frame like uPrevious does.
   */
  needsMiddle?: boolean;
  /**
   * Its state is a LEARNED BACKGROUND that a moving hand would smear, so with
   * Steady on the renderer keeps that memory anchored in place and lays each
   * frame onto it. The display pass must read uState through placed().
   */
  learnsBackground?: boolean;
  /**
   * Can show the camera's own picture where it finds movement (see DETAIL), and
   * which channel of its state says how much movement that is.
   */
  detailFrom?: 'r' | 'g';
  /** How far that is turned up for the light: a slow thing is a low number and still worth seeing. */
  detailGain?: number;
  /** Hides the chosen colour, so the renderer hands it vision/hide-colour.ts's settings. */
  hidesColour?: boolean;
  /**
   * Keeps the FIRST picture it is given and never learns another. Its state is
   * that picture, and vision/ghosts.ts says what has been added to it and what
   * is missing. Implies learnsBackground and needsShapes.
   */
  remembers?: boolean;
  /**
   * Asks only how much the brightness changed, through CHANGED, so with Steady
   * on it is handed the older frame as a range rather than as a picture.
   */
  asksChange?: boolean;
  /** Reads uShapes: whole objects found and followed by vision/shapes.ts. */
  needsShapes?: boolean;
  /** Fragment shader; samples uFrame, may read uTexel, uRamp, uPrevious, uState. */
  fragment: string;
  /**
   * Milestone D's history machinery, second stage. An optional STATE pass:
   * a fragment shader run at ANALYSIS resolution before the display pass,
   * reading uFrame, uPrevious and its own previous output (uState), writing
   * the new state. The display `fragment` then samples uState. Motion
   * needs none (it compares two frames); Speed smooths over frames and
   * Trails accumulates, and both keep that memory here — bounded at the
   * analysis size, never at the stream's — so the memory envelope that
   * killed a GPU context on device is never approached.
   */
  state?: string;
  /** A per-filter ramp (256 RGBA texels); absent = the Ironbow ramp. */
  ramp?: Uint8Array;
  /** Changes whenever `ramp` changes, so the renderer re-uploads exactly then. */
  rampKey?: string;
  /** Changes whenever the shader text changes (custom lenses are edited live). */
  revision?: string;
  /** Set when the filter cannot run here — shown, never made to look functional. */
  unavailableReason?: string;
  /** The lens document a custom filter was compiled from. */
  lens?: CustomLens;
  /** Reads the whole frame's colour histogram, so the shell must supply one. */
  needsHistogram?: boolean;
  /**
   * Reads the frame's measured luma range (relief's contrast stretch), so the
   * shell must supply one — the same census that feeds the histogram.
   */
  needsLumaRange?: boolean;
  /**
   * ITS OUTPUT IS THE FRAME'S TONE, so a tone edit measured on the frame
   * describes what is actually on screen and may be applied to it.
   *
   * This gates AUTO-LEVELS, and the gate is the honest part of the feature.
   * The black and white points are measured on the CAMERA's picture; RGB
   * shows that picture, so stretching it by those points is exactly right.
   * Every other filter's output is a mapping — Ironbow's is a palette
   * choice, Edges' is a gradient magnitude, a lens's is its own ramp — and
   * stretching one of those by the FRAME's points would be measuring one
   * picture and correcting another, which is the mistake v0.95.0 was spent
   * removing from the import path. A lens that wants this has its own low
   * and high fields per binding, which do the job on the right numbers.
   */
  toneIsFrame?: boolean;
  /**
   * What this filter does, in one sentence, for the strip's note.
   *
   * It lives HERE rather than in the shell because the shell's copy was a
   * lookup table keyed by id, and a table like that goes stale silently: RGB
   * and Edges shipped with no note at all and nothing said so (Joshua,
   * 2026-09-02). A filter now carries its own sentence, so adding a filter
   * without one is visible in the same file that adds it.
   */
  note?: string;
}

export const SHADER_HEADER = `precision mediump float;
/*
 * HIGHP WHERE THE HARDWARE HAS IT, for the hash below and nothing else.
 *
 * mediump is fp16 on Apple's GPUs, and a value at 20000 has an fp16 ULP of
 * SIXTEEN — every representable neighbour is an exact multiple of it, so
 * fract() of such a number is identically zero. The hash's final term reaches
 * about that, which means it returned a CONSTANT on the one device this app
 * is built for while working perfectly in the desktop Chromium the tests run
 * in. Ink lost its paper grain and Wash lost both its grain and its wobble,
 * silently and only on the phone.
 *
 * Guarded, because highp in a fragment shader is optional in GLSL ES 1.00 and
 * using it unguarded is a compile error where it is absent. Where it is
 * absent the hash degrades as before rather than failing to build.
 */
#ifdef GL_FRAGMENT_PRECISION_HIGH
#define NOISE_P highp
#else
#define NOISE_P mediump
#endif
varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uRamp;
uniform sampler2D uPrevious;
uniform sampler2D uMiddle;
uniform sampler2D uState;
uniform vec2 uTexel;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

/*
 * WHERE A SPOT OF THE PICTURE SITS IN AN ANCHORED MEMORY. With Steady on, a
 * learned background stays where it was learned while the phone drifts, so
 * reading it at the pixel's own position would read the wrong place. All zeros,
 * which is what every other filter gets, is the same spot.
 */
uniform vec4 uPlace;
uniform float uPlaceAspect;
vec2 placed(vec2 uv) {
  vec2 c = uv - 0.5;
  return uv + uPlace.zw + vec2(uPlace.x * c.x - uPlace.y * c.y / max(uPlaceAspect, 0.01),
    uPlace.y * c.x * uPlaceAspect + uPlace.x * c.y);
}
/** 0 where the memory has never seen this spot. */
float known(vec2 uv) {
  vec2 at = placed(uv);
  return step(0.0, at.x) * step(at.x, 1.0) * step(0.0, at.y) * step(at.y, 1.0);
}

/*
 * THE SOBEL, ONCE (Rule 4).
 *
 * This had been written out three times — in the Edges filter, in the focus
 * peaking aid below, and again in the compiled lens channel — and three more
 * copies were about to arrive with Cel, Ink and Wash. Six transcriptions of
 * the same eight taps is six chances for one of them to drift, silently, in
 * a way that shows up as two filters disagreeing about where an edge is.
 *
 * The texel is a PARAMETER rather than uTexel, which is what lets the aid
 * share it: peaking measures at the aid's own resolution and everything else
 * at the render size, and that difference is the only thing that ever
 * separated the copies.
 */
/*
 * VALUE NOISE, ONCE (Rule 4).
 *
 * Ink and Wash each carried an identical private copy, which is the same
 * duplication the Sobel had — and it meant the precision bug above had to be
 * found and fixed twice. "Hash without sine" because sin() at large arguments
 * loses precision at mediump, which on a phone is a visible seam rather than
 * a rounding error.
 */
NOISE_P float hash(vec2 seed) {
  NOISE_P vec3 q = fract(vec3(seed.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

/*
 * A SOBEL STEP MEASURED IN THE FRAME, not in texels.
 *
 * uTexel is one texel of the TARGET, and the same shader runs at a ~1170-wide
 * preview and at a 3024-wide still off the same full-resolution camera
 * texture. A one-texel Sobel therefore reaches ~2.6 source pixels in the
 * preview and ~1 in the still, so a real edge — 2 to 4 pixels wide after
 * optics and demosaic — yields roughly half the gradient in the saved photo.
 * Against a fixed threshold that turns Cel's solid outline into a grey smear
 * and takes the rim off a Wash exactly when the shutter is pressed.
 *
 * This is the same trap Grid's line width and Ink's hatch spacing were both
 * already fixed for: a picture must not change because it was drawn bigger.
 * REFERENCE is the width the thresholds were tuned at; the step is that
 * fraction of the frame, square in pixels via the aspect term.
 *
 * Edges and the peaking aid keep their own texel step deliberately — Edges is
 * a measurement of THIS render at ITS resolution, and the aid measures at the
 * aid's. Only the three painterly filters, whose thresholds are absolute,
 * need the frame-relative one.
 */
vec2 frameStep(float reference) {
  float x = 1.0 / reference;
  return vec2(x, x * (uTexel.y / uTexel.x));
}

/*
 * THE GRADIENT ITSELF, because its DIRECTION is a measurement too.
 *
 * sobelLuma throws away everything but the magnitude, which is all an edge
 * map needs. But the same eight taps also say which way the edge runs, and
 * that is what separates a window frame or a cabinet door from a leaf or a
 * hand: rectilinear things are built from horizontal and vertical edges and
 * organic things are not. Split so there is still ONE Sobel (Rule 4) rather
 * than a second copy that could drift from this one.
 */
vec2 sobelGrad(vec2 uv, vec2 texel) {
  float tl = luma(texture2D(uFrame, uv + texel * vec2(-1.0, -1.0)).rgb);
  float  l = luma(texture2D(uFrame, uv + texel * vec2(-1.0,  0.0)).rgb);
  float bl = luma(texture2D(uFrame, uv + texel * vec2(-1.0,  1.0)).rgb);
  float tr = luma(texture2D(uFrame, uv + texel * vec2( 1.0, -1.0)).rgb);
  float  r = luma(texture2D(uFrame, uv + texel * vec2( 1.0,  0.0)).rgb);
  float br = luma(texture2D(uFrame, uv + texel * vec2( 1.0,  1.0)).rgb);
  float  t = luma(texture2D(uFrame, uv + texel * vec2( 0.0, -1.0)).rgb);
  float  b = luma(texture2D(uFrame, uv + texel * vec2( 0.0,  1.0)).rgb);
  return vec2((tr + 2.0 * r + br) - (tl + 2.0 * l + bl),
              (bl + 2.0 * b + br) - (tl + 2.0 * t + tr));
}

float sobelLuma(vec2 uv, vec2 texel) {
  return length(sobelGrad(uv, texel));
}
// The frame's colour histogram (64 texels, red channel = share of the
// commonest hue) and its prevailing colour as HSV. Both are measurements of
// the WHOLE picture; a filter that ignores them costs nothing for them.
uniform sampler2D uHistogram;
uniform vec3 uDominant;

/*
 * VIEWING AIDS — zebra and focus peaking (see render/overlays.ts).
 *
 * They live in the HEADER, and every filter ends by passing its colour
 * through present(), because an aid that only some filters honour is worse
 * than none: you would learn to trust stripes that quietly stop appearing.
 *
 * NEVER CAPTURED. Both uniforms are 0 unless the caller asks for them, and
 * only the preview asks — the photo and recording paths pass nothing, so
 * stripes cannot be baked into a file. Structural, not a flag to remember.
 *
 * Off costs one uniform comparison per pixel. Peaking's Sobel is eight taps
 * and is paid for only while it is on.
 */
// The frame's luma range, measured by the shell's census — relief is a
// CONTRAST-STRETCHED shading, so it needs to know where this frame's darkest
// and brightest actually sit rather than assuming 0..1.
uniform vec2 uLumaRange;
/*
 * THE FRAME'S PREVAILING LEVEL — the middle of its fullest luma bin, from
 * the same census that measures the range above, so it costs nothing extra.
 *
 * It is the MODE and not the mean on purpose. A bimodal frame — dark walls
 * under a bright popcorn ceiling, which is the room this was built in — has
 * a mean that sits between the two and describes no part of the picture, so
 * the walls read as anomalous as the ceiling. The mode lands on the walls,
 * which is what a background is.
 */
uniform float uBackground;
/*
 * AUTO-LEVELS — the picture's own black and white points, stretched to fill
 * the range. x is black, y is white, and uLevelsAmount 0 is off.
 *
 * These are PERCENTILES, not the extremes in uLumaRange above, and the
 * difference is the whole feature. Relief's note further down measured this
 * room: absolute min 0.0000, absolute max 1.0000, so a stretch between them
 * is an identity and the dark room stays dark. The same room's percentile
 * points are 0.141 and 0.281 — a span of 0.14, which is what the picture
 * actually occupies, and stretching THAT is a sevenfold expansion.
 *
 * An EDIT, not an aid: it reaches the saved file, exactly as clarity does.
 */
uniform vec2 uLevels;
uniform float uLevelsAmount;
/*
 * CLARITY — an unsharp mask, and the honest name for what it does.
 *
 * Joshua, 2026-09-20, on an article about "enhancing blurry photos without
 * AI": he wanted to sharpen a photograph after taking it. This is the part of
 * that article worth having. The part worth leaving is the claim around it —
 * NOTHING HERE UNBLURS ANYTHING. An unsharp mask raises the contrast on
 * either side of edges that SURVIVED; it cannot restore detail the blur
 * destroyed. Recovering that needs deconvolution and a known point-spread
 * function, and for a shaken hand the PSF is an unknown motion path. The
 * readout says "clarity", never "sharper" or "deblurred".
 *
 * WHY IT LIVES HERE rather than in a filter or a lens. It has to reach RGB —
 * sharpening an ordinary photograph is the whole request — and RGB is a
 * built-in filter while the adjustable things are lens fields. One definition
 * in the header reaches every filter, every lens, preview, photo and clip
 * alike (Rule 4).
 *
 * UNLIKE THE AIDS, IT IS CAPTURED. Zebra and peaking are forced to zero on
 * every path but the preview, on purpose, so stripes can never be baked into
 * a file. Clarity is the opposite: it is an edit, so the photo must carry
 * exactly what the viewfinder showed.
 *
 * THE THRESHOLD IS NOT OPTIONAL. In a dim room the strongest high-frequency
 * content in the frame IS the sensor noise, so an unsharp mask with no floor
 * amplifies grain before it touches an edge. Detail below the threshold is
 * left alone entirely.
 *
 * THE RADIUS IS FRAME-RELATIVE, for the reason Grid's line width, Ink's hatch
 * and Cel's ink threshold all are: a fixed texel radius sharpens a 1170-wide
 * preview and a 3024-wide still by different amounts, so the saved picture
 * would not be the one that was framed.
 *
 * AND IT MUST NOT SPEND MORE PICTURE THAN IT HAS. An unsharp mask works by
 * overshooting: it drives the bright side of an edge brighter and the dark
 * side darker. The first version simply clamped whatever came out, which
 * means every overshoot that asked for more than the pixel had left arrived
 * at the wall and stopped there — and a run of pixels all stopped at the same
 * wall is not an edge any more, it is a flat white or flat black rind around
 * one. That rind is the halo.
 *
 * Joshua sent four versions of the same sheet, Off through High, 2026-09-20:
 * "all look good, but feel like as it gets sharper, it needs something else
 * to help balance it". Measured on his Off frame, at High the mask put 14.9%
 * of the picture at or above 250 and 10.1% at or below 5, against 1.3% and
 * 1.4% in the source. A fifth of the frame had been pushed off one end.
 *
 * So the overshoot is now bent into the room that exists instead of being cut
 * off by it. Same frame, same High: 5.9% and 3.2%, while the local contrast
 * on the pixels that were never near a wall keeps 88% of what the clamp got.
 * Most of what the limit takes away was a halo, not detail.
 *
 * AND HEADROOM ALONE WAS NOT ENOUGH. Joshua ran the same sheet again through
 * that version: "a little better, but still need a little work". Measured on
 * his own result, 7.4% of the frame was still sitting at pure white — the
 * rind was narrower and still a rind.
 *
 * The reason is that headroom is the wrong question for a halo. It asks how
 * much brighter this pixel COULD get; what makes a rind is a pixel getting
 * brighter than everything around it. So the push is now also held inside the
 * local band — the darkest and brightest luma of the nine samples the mask
 * already reads — with a small allowance either side for the bite that makes
 * an edge read as sharp. A pixel may become as bright as the brightest thing
 * near it and a little more, and no brighter. Same sheet: 6.6% at a wall
 * against 13.6%, and the rind around the label text is visibly narrower
 * rather than merely dimmer.
 *
 * IT IS MEASURED IN THE FRAME'S OWN SPACE, and that is not a detail. The ring
 * is sampled from uFrame, while the colour has already been through the filter
 * and through auto-levels. With a Full stretch those two are in wildly
 * different ranges — a room measuring 0.14 to 0.28 becomes 0 to 1 — so
 * clamping the stretched colour against the unstretched band would crush the
 * whole picture into the shadows. The target is formed and limited entirely
 * in frame space, and only the RATIO crosses over to the colour, exactly as
 * the multiply always did.
 *
 * THE AMOUNTS WENT UP WITH IT, and had to. The band limit takes strength out
 * of every level, so leaving the old numbers would have quietly made High
 * mean less than it did when Joshua judged it. It also makes them safe to
 * raise: past a point a larger amount only moves more pixels to the local
 * extremes it is already held between — measured at 1.1, 1.8, 2.6 and 3.6 on
 * the same frame, the share at a wall moved 6.61%, 6.69%, 6.73%, 6.76%. The
 * artefact no longer grows with the dial.
 */
uniform float uClarity;
uniform float uClarityFloor;
/*
 * Where the roll-off starts, as a share of the room left. Below it the mask
 * is untouched, which is most of the picture: measured on Joshua's TMB sheet
 * at High, three quarters of the frame never came near a wall and reads the
 * same either way. Above it the overshoot is bent into the space available.
 */
const float CLARITY_KNEE = 0.5;
/*
 * How far past the local band the push may go, as a share of that band.
 *
 * Zero is a mask that can never put a pixel outside the range of its own
 * neighbourhood — no rind at all, and measurably flat: 1.6% of Joshua's sheet
 * at a wall against the source's 0.8%, but it also gives up more than half
 * the local contrast, and an edge with no bite at all reads as soft. 0.15
 * keeps most of the bite and still cuts the pinned share from 13.6% to 6.6%.
 */
const float CLARITY_OVERSHOOT = 0.15;
vec3 withClarity(vec3 color, vec2 uv) {
  if (uClarity <= 0.0) return color;
  vec2 r = frameStep(900.0) * 3.2;
  vec2 d = r * 0.70710678;
  // A small ring is the blur; the difference from it is the local detail.
  // The samples are kept rather than summed away, because their smallest and
  // largest are what the overshoot is held between.
  float here = luma(texture2D(uFrame, uv).rgb);
  float n0 = luma(texture2D(uFrame, uv + vec2( r.x, 0.0)).rgb);
  float n1 = luma(texture2D(uFrame, uv + vec2(-r.x, 0.0)).rgb);
  float n2 = luma(texture2D(uFrame, uv + vec2(0.0,  r.y)).rgb);
  float n3 = luma(texture2D(uFrame, uv + vec2(0.0, -r.y)).rgb);
  float n4 = luma(texture2D(uFrame, uv + vec2( d.x,  d.y)).rgb);
  float n5 = luma(texture2D(uFrame, uv + vec2( d.x, -d.y)).rgb);
  float n6 = luma(texture2D(uFrame, uv + vec2(-d.x,  d.y)).rgb);
  float n7 = luma(texture2D(uFrame, uv + vec2(-d.x, -d.y)).rgb);
  float around = n0 + n1 + n2 + n3 + n4 + n5 + n6 + n7;
  float lo = min(here, min(min(min(n0, n1), min(n2, n3)), min(min(n4, n5), min(n6, n7))));
  float hi = max(here, max(max(max(n0, n1), max(n2, n3)), max(max(n4, n5), max(n6, n7))));
  float detail = here - around * 0.125;
  // Below the floor it is grain, and grain is left where it is.
  float shaped = sign(detail) * max(abs(detail) - uClarityFloor, 0.0);
  // THE TARGET, AND THE BAND IT IS HELD IN, both in the frame's own space.
  // A pixel may become as bright as the brightest thing near it, plus a
  // little for bite, and no brighter — which is the whole of what stops a
  // rind forming along an edge.
  float band = hi - lo;
  float target = clamp(here * (1.0 + uClarity * shaped * 6.0),
    lo - CLARITY_OVERSHOOT * band, hi + CLARITY_OVERSHOOT * band);
  // MULTIPLIED, not added: scaling a colour cannot invent a hue, and an
  // additive boost on three channels puts colour fringes on every edge. Only
  // this ratio crosses out of frame space onto the filter's own colour.
  float boost = here > 0.0005 ? target / here - 1.0 : 0.0;
  // How far the push may still travel before it runs out of picture. Going
  // UP that is the brightest channel's distance from white, because the
  // brightest channel reaches the wall first and pins the colour there.
  // Going DOWN it is the darkest channel, which is the first thing to
  // disappear into black and takes the colour's separation with it.
  float up = step(0.0, boost);
  float bright = max(color.r, max(color.g, color.b));
  float dark = min(color.r, min(color.g, color.b));
  float drive = mix(luma(color), bright, up);
  float room = max(mix(dark, 1.0 - bright, up), 0.0001);
  // Full strength while the push is using less than CLARITY_KNEE of that
  // room; past the knee it approaches the wall and never arrives.
  float want = abs(drive * boost);
  float knee = CLARITY_KNEE * room;
  float tail = max(room - knee, 0.0001);
  float given = want <= knee ? want : knee + tail * (1.0 - exp(-(want - knee) / tail));
  float scale = drive > 0.0005 ? (drive + sign(boost) * given) / drive : 1.0;
  // The clamp is now a safety net rather than the mechanism.
  return clamp(color * scale, 0.0, 1.0);
}
uniform float uZebra;
uniform float uPeak;
uniform vec2 uAidTexel;
/*
 * THE ONE EXIT every filter takes, and it does two different things in a
 * deliberate order.
 *
 * It was called withAids when the aids were all it did. Clarity is an EDIT
 * rather than an overlay — it belongs in the file, where an aid must never —
 * so leaving it under that name would have made the name lie about which of
 * the two reaches a photograph. present() applies the edit, then draws the
 * aids over the top of it, which is also the only order that makes sense:
 * stripes judge the exposure of the picture being saved.
 */
/**
 * The stretch. Scaled, never per-channel.
 *
 * Stretching R, G and B on their own black and white points is the other
 * common auto-levels, and it MOVES COLOUR: a warm room comes back neutral,
 * a blue hour comes back grey. That is a different photograph, not a
 * corrected one. Scaling the whole colour by what the LUMA did keeps hue and
 * saturation and changes only the tone.
 *
 * Known and stated: where the stretch brightens, a channel already near 1.0
 * clamps, and a clamped channel does shift hue at the very top. The
 * alternative is a luma-preserving space this shader cannot afford per pixel.
 */
vec3 withLevels(vec3 color) {
  if (uLevelsAmount <= 0.0) return color;
  float span = uLevels.y - uLevels.x;
  // A flat picture is LEFT ALONE. Stretching a grey card or a fogged frame
  // does not reveal contrast, it invents it, and what comes up is mostly
  // amplified sensor noise wearing the costume of detail.
  if (span < ${LEVELS_MIN_SPAN.toFixed(3)}) return color;
  float y = luma(color);
  float stretched = clamp((y - uLevels.x) / span, 0.0, 1.0);
  vec3 lifted = y > 0.0005 ? color * (stretched / y) : vec3(stretched);
  return mix(color, clamp(lifted, 0.0, 1.0), uLevelsAmount);
}

vec3 present(vec3 color, vec2 uv) {
  // LEVELS FIRST, then clarity: the stretch decides the tone and clarity
  // works the edges of whatever tone that turned out to be.
  color = withLevels(color);
  color = withClarity(color, uv);
  if (uZebra <= 0.0 && uPeak <= 0.0) return color;
  // Judged on the CAMERA's luminance, not on the filter's output: under a
  // false-colour ramp the pixel on screen is a palette choice, and striping
  // by that would report the ramp rather than the exposure.
  vec3 scene = texture2D(uFrame, uv).rgb;
  if (uZebra > 0.0 && luma(scene) >= uZebra) {
    // Diagonal stripes in SCREEN space, so they read as an overlay rather
    // than as texture belonging to the picture.
    float stripe = fract((gl_FragCoord.x + gl_FragCoord.y) / 12.0);
    if (stripe < 0.5) color = mix(color, vec3(1.0, 0.1, 0.1), 0.65);
  }
  if (uPeak > 0.0) {
    // At the AID's resolution, which is why sobelLuma takes its texel.
    if (sobelLuma(uv, uAidTexel) >= uPeak) color = vec3(0.2, 1.0, 0.3);
  }
  return color;
}
`;
const HEADER = SHADER_HEADER;

/**
 * A neighbouring spot, kept inside the picture. Past the border each texture
 * repeats its OWN last pixel, and the camera frame's is a quarter the size of
 * an older frame's, so the two disagreed along the edge of a still picture.
 */
const NEIGHBOUR = `vec2 beside(vec2 offset) {
  return clamp(vUv + offset * uTexel, uTexel * 0.5, 1.0 - uTexel * 0.5);
}
`;

/** The darkest and brightest of a spot and its four neighbours, per channel. */
const RANGE = NEIGHBOUR + `void range(sampler2D frame, out vec3 low, out vec3 high) {
  vec3 c = texture2D(frame, vUv).rgb;
  vec3 l = texture2D(frame, beside(vec2(-1.0, 0.0))).rgb;
  vec3 r = texture2D(frame, beside(vec2(1.0, 0.0))).rgb;
  vec3 u = texture2D(frame, beside(vec2(0.0, -1.0))).rgb;
  vec3 d = texture2D(frame, beside(vec2(0.0, 1.0))).rgb;
  low = min(c, min(min(l, r), min(u, d)));
  high = max(c, max(max(l, r), max(u, d)));
}
`;

/** For passes that have to be right to a fraction of a pixel; the reason is at SOFT. */
const POSITION_PRECISION = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

/**
 * WHAT CHANGED SINCE THE OLDER FRAME, with its sign, for every filter that asks.
 *
 * With Steady on, uPrevious is not the older picture but what RANGE_FRAGMENT
 * made of it: the darkest and brightest this spot could have been, given that
 * the lining up is only good to a fraction of a pixel. Inside that, nothing
 * moved that anybody could vouch for. Beyond it, something did.
 */
const CHANGED = `const float SURE_OF_IT = 0.03;
uniform float uLinedUp;
float changed(vec2 uv) {
  float now = luma(texture2D(uFrame, uv).rgb);
  vec4 older = texture2D(uPrevious, uv);
  if (uLinedUp < 0.5) return now - luma(older.rgb);
  // Not lined up, only cleared of echoes: the plain difference, or nothing.
  if (uLinedUp > 1.5) return (now - older.b) * older.a;
  // The range says WHETHER, the difference says HOW MUCH. The excess alone would
  // read every speed low, by however busy the ground behind it happened to be.
  float beyond = abs(now - clamp(now, older.r, older.g));
  return (now - older.b) * smoothstep(0.0, SURE_OF_IT, beyond);
}
`;

/**
 * DETAIL: the camera's own picture, wherever something moved.
 *
 * Joshua, 2026-12-29: "so it looks sharper and easier to see objects instead of
 * a blur... Good for trails but not details."
 *
 * A motion filter is a map of WHERE, drawn at the size it was measured, and
 * stretched over a phone screen it is a glow. The sharp picture of the thing is
 * already here, in the camera frame. So the map is used as a light: the room is
 * dimmed, and whatever moves is lit up and shown as the camera saw it, with the
 * filter's own colour laid over it so the reading is not lost.
 *
 * The light reaches a little past what moved. Movement is found along a thing's
 * edges, and a light no wider than its edges would show an outline.
 */
const DETAIL = `uniform float uDetail;
uniform sampler2D uLight;
vec3 withDetail(vec3 painted, float here) {
  if (uDetail < 0.5) return painted;
  vec3 scene = texture2D(uFrame, vUv).rgb;
  float shown = smoothstep(0.18, 0.45, texture2D(uLight, vUv).r);
  float colour = smoothstep(0.15, 0.85, here) * 0.4;
  return mix(vec3(luma(scene)) * 0.2, mix(scene, painted, colour), shown);
}
`;

/**
 * THE LIGHT ITSELF, in two passes at a quarter of the measured size.
 *
 * First the BRIGHTEST of each four by four, not the average: one small leaf is
 * a sixteenth of its patch, and averaged in it would be gone. Then each patch
 * lends some of its light to the ones around it, less with distance, which is
 * what makes a soft pool around a thing instead of a jagged cut-out.
 */
export const LIGHT_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform vec2 uTexel;
uniform vec4 uChannel;
void main() {
  float most = 0.0;
  float total = 0.0;
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      vec2 at = (vec2(float(x), float(y)) - 1.5) * 0.25;
      float here = dot(texture2D(uFrame, vUv + at * uTexel), uChannel);
      most = max(most, here);
      total += here;
    }
  }
  // One lit pixel alone is grain. Even the smallest leaf lights two or three.
  gl_FragColor = vec4(vec3(min(most, total * 0.4)), 1.0);
}`;

export const SPREAD_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform vec2 uTexel;
void main() {
  float most = 0.0;
  for (int y = -3; y <= 3; y++) {
    for (int x = -3; x <= 3; x++) {
      vec2 away = vec2(float(x), float(y));
      float share = 1.0 - smoothstep(1.0, 4.2, length(away));
      most = max(most, texture2D(uFrame, vUv + away * uTexel).r * share);
    }
  }
  gl_FragColor = vec4(vec3(most), 1.0);
}`;

/**
 * The Speed state pass, exported so a custom lens bound to the speed channel
 * runs the SAME estimator (Rule 4) rather than a second one.
 */
export const SPEED_STATE = HEADER + CHANGED + `uniform float uFps;
uniform float uGrid;
void main() {
  float dx = luma(texture2D(uFrame, vUv + uTexel * vec2(1.0, 0.0)).rgb)
           - luma(texture2D(uFrame, vUv - uTexel * vec2(1.0, 0.0)).rgb);
  float dy = luma(texture2D(uFrame, vUv + uTexel * vec2(0.0, 1.0)).rgb)
           - luma(texture2D(uFrame, vUv - uTexel * vec2(0.0, 1.0)).rgb);
  float grad = length(vec2(dx, dy)) * 0.5;
  float dt = abs(changed(vUv));
  float flow = dt * smoothstep(0.01, 0.05, dt) / (grad + 0.02);
  // THE SAME MOVEMENT READS THE SAME AT ANY FRAME RATE. Twice the frames means
  // half the travel between them, so the travel is stated as it would be at
  // 30, and the easing covers the same stretch of time rather than the same
  // number of frames. At 30 both are exactly what they always were.
  float rate = (uFps > 1.0 ? uFps : 30.0) / 30.0;
  // In pixels of a 384 grid whatever the grid is, so a finer one is sharper
  // and not faster.
  float target = clamp(flow * rate / (8.0 * max(uGrid, 0.01)), 0.0, 1.0);
  float s = mix(texture2D(uState, vUv).r, target, 1.0 - pow(0.65, 1.0 / rate));
  gl_FragColor = vec4(s, s, s, 1.0);
}`;

/**
 * The FRAME-AVERAGE pass: this camera frame mixed into the running average of
 * the last few, so every filter measures one steadier picture instead of a
 * fresh roll of sensor noise. Renderer machinery rather than a filter — it
 * produces no product of its own — but it lives HERE because every fragment
 * shader in V2 does, and a shader kept somewhere else is the first half of a
 * second filter path (Rule 4).
 *
 * The renderer runs it with the OFFSCREEN vertex shader. Flipping here would
 * average each frame against a mirror of the one before it — the same trap
 * that turned every temporal filter into a kaleidoscope (2026-09-01).
 */
/**
 * NIGHT RECOVERY — the lift a finished stack has EARNED.
 *
 * A mean of N aligned frames is not brighter than one frame; it is the same
 * brightness with about sqrt(N) less noise. That suppressed noise is exactly
 * what makes lifting affordable: raising a single dark frame raises its grain
 * with it, and raising a fifteen-frame mean does not. So the gain belongs
 * here, AFTER the stack, and nowhere else.
 *
 * Three measured uniforms, all resolved from the stacked frame's own
 * exposure reading (vision/exposure.ts) rather than chosen by taste:
 *
 * - uGain  a straight multiply, never below 1.0. Night may brighten and may
 *          not darken; a daylight frame that already sits at a good mean
 *          gets 1.0 and passes through the multiply untouched.
 * - uGain  a straight multiply, never below 1.0. Night may brighten and may
 *          not darken; a daylight frame already at a good mean gets exactly
 *          1.0, and at 1.0 the whole curve below collapses to an identity.
 * - uLift  a shadow gamma driven by how much of the frame measured CRUSHED.
 *          This is the half that answers daylight: it opens the dark end
 *          without touching white, which is the "HDR" of the ask.
 *
 * The tone curve is Reinhard with its WHITE POINT SET TO THE GAIN, which is
 * what makes the gain safe to be large. Written out, out = c(1 + c/w²)/(1 + c)
 * for c = value × gain and w = gain. Three properties earn it its place:
 *
 *   - An input of 1.0 maps to exactly 1.0 at EVERY gain, so white stays white
 *     and no amount of lift can wash the picture out.
 *   - At gain 1.0 the whole expression reduces to c, an exact identity — a
 *     correctly exposed frame is not quietly re-graded for a lift it never
 *     asked for.
 *   - It is monotonic and asymptotically bounded, so it cannot clip: whatever
 *     the stack preserved at the top stays distinguishable instead of
 *     becoming one flat white.
 *
 * A fixed knee was tried first and rejected on its own numbers: at gain 6 it
 * squashed everything above 0.25 into the 0.92-0.98 band, which is brighter
 * and milky rather than brighter and legible. The white point keeps the
 * midtone separation the stacking was spent earning.
 */
export const NIGHT_RECOVERY_FRAGMENT = `precision mediump float;
varying vec2 vUv;
uniform sampler2D uFrame;
uniform float uGain;
uniform float uLift;
// PER-CHANNEL TRIM, measured from the gained result. (1,1,1) is an identity.
uniform vec3 uBalance;
void main() {
  vec3 c = texture2D(uFrame, vUv).rgb * uGain;
  // Reinhard, white point = the gain. At uGain 1.0 this is exactly c.
  float w = max(uGain, 1.0);
  c = c * (1.0 + c / (w * w)) / (1.0 + c);
  // SHADOWS. A gamma of 1.0 is an identity; above it the dark end opens and
  // white stays where it is.
  c = pow(max(c, 0.0), vec3(1.0 / max(uLift, 0.0001)));
  // COLOUR LAST, and measured at this same stage rather than before the
  // curve — a trim computed from the gained picture has to be applied to the
  // gained picture or it is correcting numbers it never saw. Clamped because
  // a channel pulled UP toward the average can pass 1.0.
  c = clamp(c * uBalance, 0.0, 1.0);
  gl_FragColor = vec4(c, 1.0);
}`;

/*
 * THE GPU PRECISION PROBE'S TWO SHADERS (render/gpu-precision.ts).
 *
 * They live here for the reason AVERAGE_FRAGMENT does: every fragment shader
 * in V2 lives in this file, and one kept elsewhere is the first half of a
 * second filter path (Rule 4). Neither draws a product — they write known
 * fractional values into a candidate accumulator format and read them back
 * amplified, to find out whether this device can hold more than 8 bits.
 *
 * highp on purpose. The whole question is whether small fractions survive, so
 * the probe must not be the thing that rounds them away. Where highp is
 * unavailable in a fragment shader the report says so and the result is read
 * as the device's honest answer.
 */
export const PROBE_VERTEX = `attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

/** Writes one known colour into whatever target is bound. */
export const PROBE_CONSTANT_FRAGMENT = `precision highp float;
uniform vec4 uValue;
void main() { gl_FragColor = uValue; }`;

/**
 * Reads the candidate target and multiplies it back into 8-bit range, so the
 * readback can be an ordinary UNSIGNED_BYTE readPixels that every WebGL1
 * implementation supports.
 */
export const PROBE_AMPLIFY_FRAGMENT = `precision highp float;
varying vec2 vUv;
uniform sampler2D uFrame;
uniform float uAmplify;
void main() { gl_FragColor = vec4(texture2D(uFrame, vUv).rgb * uAmplify, 1.0); }`;

/**
 * STEADY'S TWO PASSES (vision/picture-match.ts does the measuring).
 *
 * SOFT draws the camera frame at analysis size by averaging everything under
 * each pixel. The ordinary history copy takes one sample instead, which is
 * fine while the phone is still: the same grain is picked both times and
 * cancels. Moved by a fraction of a pixel it picks DIFFERENT grain, so grass
 * and gravel would light up however well the frames were lined up.
 *
 * WARP lays the old frame where the new one is. Past its edge there is no old
 * picture, so the new one is used there and that strip reads as no change:
 * the honest answer, since nothing is known about it. ALPHA says which is
 * which, for a learned background that must not learn from the made-up strip.
 *
 * highp, because at mediump a position in the picture is only good to about a
 * fifth of an analysis pixel, which is the size of the thing being corrected.
 */

export const SOFT_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform vec2 uTexel;
void main() {
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      vec2 at = (vec2(float(x), float(y)) - 1.5) * 0.25;
      sum += texture2D(uFrame, vUv + at * uTexel).rgb;
    }
  }
  gl_FragColor = vec4(sum / 16.0, 1.0);
}`;

/**
 * What Keep Shape needs to know about each cell: its colour now, and in alpha
 * how much of it does not match the room. uPrevious is the learned background.
 * The room's own colour is a second read, through SOFT.
 */
export const CELLS_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uPrevious;
uniform vec2 uTexel;
void main() {
  vec4 sum = vec4(0.0);
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      vec2 at = vUv + (vec2(float(x), float(y)) - 1.5) * 0.25 * uTexel;
      sum += vec4(texture2D(uFrame, at).rgb, texture2D(uPrevious, at).a);
    }
  }
  gl_FragColor = sum / 16.0;
}`;

export const WARP_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uPrevious;
// (scale, turn, shift across, shift down) and the picture's width / height.
uniform vec4 uMove;
uniform float uAspect;
void main() {
  vec2 c = vUv - 0.5;
  vec2 src = vUv + uMove.zw + vec2(
    uMove.x * c.x - uMove.y * c.y / uAspect,
    uMove.y * c.x * uAspect + uMove.x * c.y);
  float inside = step(0.0, src.x) * step(src.x, 1.0) * step(0.0, src.y) * step(src.y, 1.0);
  gl_FragColor = vec4(mix(texture2D(uFrame, vUv).rgb, texture2D(uPrevious, src).rgb, inside), inside);
}`;

/**
 * THE OLDER FRAME AS A RANGE, laid where the new one is.
 *
 * Dead leaves are finer than any grid they are measured on, so shifted by half
 * a square every square reads differently though not one leaf has moved. No
 * lining up can undo that; it is in how a grid sees. But how MUCH a spot can
 * change that way is plain from the spot: as much as it differs from the ones
 * beside it, and a little more. A fence board hardly at all, leaf litter a lot.
 *
 * Read from the older frame's own squares, not from between them, because
 * blending neighbours is exactly what hides how far apart they are.
 */
export const RANGE_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uPrevious;
uniform vec4 uMove;
uniform float uAspect;
uniform vec2 uTexel;
uniform float uTolerant;
// ECHOES. See the note above echo().
uniform float uHasEcho;
uniform sampler2D uSince;
uniform vec4 uSinceMove;
uniform sampler2D uEarlier;
uniform vec4 uEarlierMove;
uniform vec4 uEarlierChannel;
const vec4 WEIGHTS = vec4(0.2126, 0.7152, 0.0722, 0.0);
const float SPARE = 0.25;

vec2 follow(vec4 move) {
  vec2 c = vUv - 0.5;
  return vUv + move.zw + vec2(move.x * c.x - move.y * c.y / uAspect,
    move.y * c.x * uAspect + move.x * c.y);
}

float within(vec2 at) {
  return step(0.0, at.x) * step(at.x, 1.0) * step(0.0, at.y) * step(at.y, 1.0);
}

/** The darkest and brightest beside a spot of an older frame, and a little to spare. */
vec2 span(sampler2D frame, vec4 weights, vec2 src) {
  vec2 middle = (floor(src / uTexel) + 0.5) * uTexel;
  float low = 1.0;
  float high = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float near = dot(texture2D(frame, middle + vec2(float(x), float(y)) * uTexel), weights);
      low = min(low, near);
      high = max(high, near);
    }
  }
  float spare = (high - low) * SPARE;
  return vec2(low - spare, high + spare);
}

/** 1 where a brightness could have been in that frame, with a hair for grain. */
float could(float now, vec2 range) {
  return step(range.x - 0.015, now) * step(now, range.y + 0.015);
}

/*
 * NOBODY WALKED BY TWICE.
 *
 * Joshua, 2026-12-29: "at 16 back it showed like my foot past in view 2 times
 * when it was once". Half a second after a foot has gone, the older frame still
 * has it, so now and then differ again, over an empty floor.
 *
 * What gives it away is that the floor looks as it did BEFORE the foot came,
 * twice as far back, and has looked that way since, halfway back. Both, because
 * a hand waved to and fro is also where it was twice as far back, and it was
 * somewhere else in between.
 */
float echo(float now) {
  if (uHasEcho < 0.5) return 0.0;
  vec2 since = follow(uSinceMove);
  vec2 earlier = follow(uEarlierMove);
  return within(since) * within(earlier)
    * could(now, span(uSince, WEIGHTS, since))
    * could(now, span(uEarlier, uEarlierChannel, earlier));
}

void main() {
  vec2 src = follow(uMove);
  float now = dot(texture2D(uFrame, vUv), WEIGHTS);
  float before = dot(texture2D(uPrevious, src), WEIGHTS);
  vec2 range = uTolerant > 0.5 ? span(uPrevious, WEIGHTS, src) : vec2(before);
  float real = within(src) * (1.0 - echo(now));
  gl_FragColor = vec4(mix(vec3(now), vec3(range, before), real), real);
}`;

/** One frame's brightness, for writing into a single channel of a shared texture. */
export const BRIGHTNESS_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
void main() { gl_FragColor = vec4(dot(texture2D(uFrame, vUv).rgb, vec3(0.2126, 0.7152, 0.0722))); }`;

/**
 * A thermal app's colours put back to plain light and dark, before any filter
 * sees the picture. See vision/thermal-colours.ts for what it is and is not.
 *
 * What is not on the scale keeps its own brightness, so the temperatures the
 * app printed over the picture stay readable.
 */
export const THERMAL_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform vec3 uScale[${THERMAL_SCALE.length}];
void main() {
  vec3 color = texture2D(uFrame, vUv).rgb;
  float best = 9.0;
  float heat = 0.0;
  for (int k = 0; k < ${THERMAL_SCALE.length - 1}; k++) {
    vec3 way = uScale[k + 1] - uScale[k];
    vec3 here = color - uScale[k];
    float t = clamp(dot(here, way) / dot(way, way), 0.0, 1.0);
    vec3 rest = here - way * t;
    float gap = dot(rest, rest);
    if (gap < best) { best = gap; heat = (float(k) + t) / ${(THERMAL_SCALE.length - 1).toFixed(1)}; }
  }
  float off = smoothstep(${OFF_SCALE[0]}.0 / 255.0, ${OFF_SCALE[1]}.0 / 255.0, sqrt(best));
  gl_FragColor = vec4(vec3(mix(heat, dot(color, vec3(0.2126, 0.7152, 0.0722)), off)), 1.0);
}`;

export const AVERAGE_FRAGMENT = `precision mediump float;
varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uAverage;
uniform float uWeight;
// ALIGNMENT, in UV. The accumulation stays in the orientation it began at and
// is never itself warped; each arriving frame is sampled at an offset that
// puts the scene back where the accumulation expects it. Zero is exactly the
// unaligned pass, so averaging with no gyro behaves as it always did.
uniform vec2 uAlign;
void main() {
  vec2 src = vUv + uAlign;
  vec3 now = texture2D(uFrame, src).rgb;
  vec3 before = texture2D(uAverage, vUv).rgb;
  // Past the frame's edge there is nothing photographed. The clamp would
  // repeat the edge row and the average would blend in a smear that was never
  // in front of the lens, so the accumulation simply keeps what it had there.
  float inside = step(0.0, src.x) * step(src.x, 1.0)
    * step(0.0, src.y) * step(src.y, 1.0);
  gl_FragColor = vec4(mix(before, now, uWeight * inside), 1.0);
}`;

/**
 * AGE — seconds since this pixel last moved, held in the state texture as a
 * fraction of the six-second window.
 *
 * A pixel that has not moved SINCE THE STATE WAS CLEARED reads as the full
 * window rather than as "never", because a texture cannot hold "no answer".
 * The state clears to zero on a filter change, so everything begins at "just
 * moved" and ages up truthfully over the following six seconds; the reading
 * is honest from then on. Saying so beats inventing a validity channel that
 * would have to be carried through every pass.
 */
export const AGE_STATE = HEADER + `uniform float uFps;
void main() {
  float now = luma(texture2D(uFrame, vUv).rgb);
  float before = luma(texture2D(uPrevious, vUv).rgb);
  // The same noise floor Speed uses, so "moved" means one thing in this app.
  float moved = step(0.02, abs(now - before));
  float dt = 1.0 / max(uFps, 1.0);
  // KEPT IN TWO PARTS, whole steps in red and the fraction in green. A frame
  // is less than one and a half of the 255 steps a channel can hold, so in one
  // channel the fraction was rounded off every frame and time ran at the
  // wrong speed: slow at 30 fps, fast at 60.
  vec4 held = texture2D(uState, vUv);
  float fine = held.g + dt * 255.0 / 6.0;
  float next = min(1.0, held.r + floor(fine) / 255.0);
  gl_FragColor = moved > 0.5 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(next, fract(fine), 0.0, 1.0);
}`;

/**
 * NOVELTY — a slowly learned background, so the display pass can ask how far
 * this pixel departs from what is normally here.
 *
 * SELF-PRIMING. The state clears to black, and a black background would make
 * the whole scene read as maximally novel for the second or two it took to
 * learn. So while the stored background is still black the frame is adopted
 * whole, and only then does it start blending slowly. A genuinely black scene
 * re-primes every frame, which costs nothing: it has no novelty to report.
 */
export const NOVELTY_STATE = HEADER + RANGE + `uniform float uAnchored;
void main() {
  vec4 seen = texture2D(uFrame, vUv);
  vec3 now = seen.rgb;
  vec3 background = texture2D(uState, vUv).rgb;
  float learned = step(0.004, luma(background));
  vec3 next = mix(now, mix(background, now, 0.02), learned);
  // ALPHA CARRIES THE DEPARTURE, measured HERE where it means something.
  //
  // A display pass cannot compute this honestly: the state lives at ANALYSIS
  // resolution and the display runs at preview or photo size, so subtracting
  // one from the other subtracts a sharp image from a bilinear magnification
  // of a coarse one. On a motionless scene that residual is largest exactly
  // at the edges, and Background lit every edge in the room permanently as a
  // result. Both pictures are the same size in here, so a static scene reads
  // as static. The mask is magnified afterwards, which is what a mask can
  // survive; a subtraction is not.
  //
  // ch_novelty reads only .rgb, so this costs the lens channel nothing.
  float departure = clamp(length(now - background) * 2.2, 0.0, 1.0);
  if (uAnchored > 0.5) {
    // LAID ON BY HAND, SO IT IS GOOD TO ABOUT HALF A PIXEL. A sharp edge half a
    // pixel out differs from itself, so what is asked is whether this colour is
    // anywhere among the background's neighbours, not only exactly here.
    vec3 low, high;
    range(uState, low, high);
    departure = clamp(length(now - clamp(now, low, high)) * 2.2, 0.0, 1.0) * learned;
    // Off the edge of the frame nothing was seen, so nothing is learned there.
    next = mix(background, next, seen.a);
    departure *= seen.a;
  }
  gl_FragColor = vec4(next, departure);
}`;

/**
 * AMPLIFY — the temporal band-pass, ported from V1's MotionAmplifier.
 *
 * Two exponential averages of each pixel, one fast and one slow. Their
 * DIFFERENCE is a band-pass in time: changes slower than the slow filter
 * cancel, changes faster than the fast one are never captured, and what
 * survives is movement in between. Multiply that band, add it back, and a
 * wall breathing or a tripod creeping becomes visible.
 *
 * The cheap relative of Eulerian video magnification — the temporal filtering
 * without the spatial pyramid, which is the part that costs.
 *
 * BOTH FILTERS IN ONE TEXTURE. A state pass owns exactly one RGBA target, and
 * this needs two running values, so fast lives in .r and slow in .g. That is
 * why it is luma rather than three colour channels: six values would need two
 * targets, and the band is a brightness question anyway.
 *
 * SEEDED FROM THE FIRST FRAME, AND NOT BY WAY OF ALPHA.
 *
 * This first read `held.a` as a primed flag, on the stated belief that the
 * state "is written 1.0 and clears to 0". It does not: advanceState clears
 * every state texture with gl.clearColor(0, 0, 0, 1) — alpha ONE. So primed
 * was 1 on the very first pass, the seeding branch was unreachable, and both
 * averages started from zero after all. band = 0.44 * luma on frame one,
 * times a gain of 12, is a blown-white viewfinder for about a second, every
 * time Amplify is chosen or the preview is resized. Precisely the transient
 * the seeding was written to prevent.
 *
 * It self-primes off the VALUES now, the same way NOVELTY_STATE does, which
 * needs nothing of the renderer: both averages at exactly zero can only mean
 * a cleared texture. A genuinely black scene re-seeds every frame and costs
 * nothing, having a band of zero either way.
 */
/**
 * FLOW'S ESTIMATE, at ANALYSIS resolution — where `now` and `before` are the
 * same size.
 *
 * This began in the display pass, and that was wrong for a reason worth
 * keeping: uPrevious is the history snapshotted at analysis size, while the
 * display runs at preview or photo size, so on a MOTIONLESS scene
 * `now - before` is not zero — it is a sharp frame minus a bilinear
 * magnification of a coarse one, largest exactly where the gradient is. Flow
 * then DIVIDES by that gradient, so every edge in a still room lit up at full
 * brightness with a confident direction. A filter that reports a velocity for
 * something that is not moving is the fabricated measurement this project
 * refuses.
 *
 * Speed never had the bug because SPEED_STATE runs here, in a state pass,
 * where both frames are point-sampled on the same grid. Flow now does too.
 * The state holds direction in .r (0..1 around the wheel) and speed in .g.
 */
export const FLOW_STATE = HEADER + CHANGED + `uniform float uGrid;
const float NOISE_FLOOR = 0.012;
const float FULL_SPEED = 0.055;

void main() {
  float dx = luma(texture2D(uFrame, vUv + uTexel * vec2(1.0, 0.0)).rgb)
           - luma(texture2D(uFrame, vUv - uTexel * vec2(1.0, 0.0)).rgb);
  float dy = luma(texture2D(uFrame, vUv + uTexel * vec2(0.0, 1.0)).rgb)
           - luma(texture2D(uFrame, vUv - uTexel * vec2(0.0, 1.0)).rgb);

  // SIGNED in time, unlike Speed's magnitude — the sign is the whole of the
  // direction. The gate before the division is Speed's, and it is the second
  // half of why Speed was well behaved: a difference too small to be motion
  // must not be divided by a small gradient and become a large velocity.
  float dt = changed(vUv);
  float gated = dt * smoothstep(0.008, 0.035, abs(dt));
  // On a finer grid a slope is spread over more pixels, so both are put back to
  // what they would be at 384, where the constants were chosen.
  float grid = max(uGrid, 0.01);
  vec2 slope = vec2(dx, dy) * grid;
  vec2 v = -gated * slope / (dot(slope, slope) + 0.0016);

  // THE SPEED IS SMOOTHED OVER FRAMES; THE DIRECTION IS NOT.
  //
  // Per-pixel normal flow is a noisy estimate, and Speed already carries the
  // same easing for the same reason. But an ANGLE cannot be averaged: it
  // wraps, so a pixel flickering between just-under and just-over a turn
  // would smooth to the exact opposite direction. A stale direction is also
  // worse than a noisy one — it would point somewhere nothing is moving. So
  // the magnitude carries the memory and the angle is always this frame's.
  //
  // Cleared state is zero, which reads as no motion — nothing to prime.
  float target = smoothstep(NOISE_FLOOR, FULL_SPEED, length(v));
  float lit = mix(texture2D(uState, vUv).g, target, 0.4);
  float angle = atan(v.y, v.x) / 6.2831853 + 0.5;
  gl_FragColor = vec4(angle, lit, 0.0, 1.0);
}`;

/**
 * MOTION'S MASK, at ANALYSIS resolution — V1's motionMaskToRgba, ported.
 *
 * V1 smoothed the frame difference with a five-tap cross before thresholding
 * it, which is what stops single-pixel sensor noise from being painted as
 * movement. The weights are V1's exactly: the centre twice, its four
 * neighbours once, over six.
 *
 * IT RUNS IN A STATE PASS FOR THE REASON FLOW AND BACKGROUND HAD TO BE MOVED
 * INTO ONE. uPrevious is the history snapshotted at analysis size while a
 * display pass runs at preview or photo size, so differencing there subtracts
 * a sharp frame from a bilinear magnification of a coarse one — and a
 * MOTIONLESS scene comes out with a bright rim on every edge. Here both
 * frames are point-sampled on the same grid, so still is still. The mask is
 * magnified afterwards, which is what a mask survives.
 */
/**
 * CHRONO'S THREE MOMENTS, in one RGBA texture.
 *
 * V1 kept a ring of grey frames and read three taps out of it: red the
 * oldest, green the middle, blue the newest. Anything that has not moved
 * lands identically in all three and comes out grey; anything that moved
 * splits into coloured fringes, and because the channels are ordered in time
 * the ORDER of the colours gives the direction. That is the difference from
 * Speed: which way, not how fast.
 *
 * THE AUDIT CARD SAID THIS COULD NOT BE DONE HERE — "one-uv-per-pixel model
 * can't express a multi-tap composite without new machinery" — and that was
 * wrong twice over. A shader may sample uState at ANY uv, not only vUv; and
 * the state is already a ping-pong pair, which is exactly the arbitrary
 * per-pixel memory a multi-tap composite needs. Joshua, 2026-09-05: "if it
 * can work on the older version, it will work in this version."
 *
 * ALPHA IS A PHASE, NOT A FLAG. The taps must shift every SPACING frames,
 * and a fragment shader has no frame counter — so the counter lives in the
 * texture with them, advancing 1/SPACING each frame and wrapping to trigger
 * the shift. No new uniform, and the register keeps V1's exact frame spacing
 * rather than approximating it with an exponential average.
 *
 * Three taps and a phase is exactly four channels, which is the whole budget
 * and a happy accident rather than a design.
 */
export const CHRONO_STATE = HEADER + `const float SPACING = 4.0;

void main() {
  vec4 held = texture2D(uState, vUv);
  float now = luma(texture2D(uFrame, vUv).rgb);

  float phase = held.a + 1.0 / SPACING;
  float shift = step(1.0, phase);
  vec3 stepped = mix(held.rgb, vec3(held.g, held.b, now), shift);

  // Seeded from the first frame, off the VALUES (the renderer clears state
  // with alpha ONE, so alpha cannot say "fresh"). All three taps start equal,
  // which reads as the grey a motionless scene should be, instead of filling
  // in over twelve frames as blue-then-cyan-then-grey.
  float primed = step(0.0001, held.r + held.g + held.b);
  gl_FragColor = vec4(mix(vec3(now), stepped, primed), fract(phase));
}`;

/**
 * SLIT SCAN — time as a spatial axis.
 *
 * One column of the camera is sampled each frame and written at the right
 * edge; everything already in the strip shifts one texel left. Time therefore
 * runs left to right, which is the direction V1 read its ring out in and the
 * direction a reader expects a history to run.
 *
 * The audit called this "worse than missing... time-as-spatial-axis is less
 * compatible still". It is a one-texel scroll: read uState at vUv + one texel
 * in x, write it here. V1 rotated a cursor to avoid copying the strip, which
 * is the right economy on a CPU and pointless on a GPU, where the whole
 * texture is rewritten every pass anyway.
 *
 * The scroll is EXACT rather than resampled: the offset is precisely one
 * texel and the state pass renders at the state texture's own size, so each
 * fragment centre lands on a texel centre and LINEAR filtering returns that
 * texel unchanged. A history that blurred a little on every frame would turn
 * to fog within a few seconds.
 */
export const SLITSCAN_STATE = HEADER + `const float COLUMN = 0.5;

void main() {
  float newest = step(1.0 - uTexel.x, vUv.x);
  float sampled = luma(texture2D(uFrame, vec2(COLUMN, vUv.y)).rgb);
  float carried = texture2D(uState, vec2(vUv.x + uTexel.x, vUv.y)).r;
  float value = mix(carried, sampled, newest);
  gl_FragColor = vec4(value, value, value, 1.0);
}`;

/**
 * DIFFERENCE, on the measuring grid. It was drawn at the screen's size, against
 * an older frame kept much smaller, so every edge in a still room had a faint
 * rim: a sharp picture less a soft one. Both are the same size here.
 */
export const DIFFERENCE_STATE = HEADER + CHANGED + `void main() {
  float change = clamp(abs(changed(vUv)) * 4.0, 0.0, 1.0);
  gl_FragColor = vec4(change, change, change, 1.0);
}`;

export const MOTION_STATE = HEADER + CHANGED + `float delta(vec2 uv) {
  return abs(luma(texture2D(uFrame, uv).rgb) - luma(texture2D(uPrevious, uv).rgb));
}

void main() {
  float smoothed = (delta(vUv) * 2.0
    + delta(vUv - vec2(uTexel.x, 0.0)) + delta(vUv + vec2(uTexel.x, 0.0))
    + delta(vUv - vec2(0.0, uTexel.y)) + delta(vUv + vec2(0.0, uTexel.y))) / 6.0;
  // Lined up, one spot's answer is clean enough to use as it is, and sharper.
  if (uLinedUp > 0.5) smoothed = abs(changed(vUv));
  gl_FragColor = vec4(smoothed, smoothed, smoothed, 1.0);
}`;

/**
 * MOTION EMBOSS'S FIELD: the change since the older frame, WITH ITS SIGN, at
 * analysis resolution for the reason every frame comparison here is.
 *
 * Half grey is no change, lighter got brighter, darker got darker. Averaged
 * over a small cross and gated, so sensor grain leaves the grey flat instead of
 * covering it in sand.
 */
const MIDDLE_GREY = 'const float MIDDLE_GREY = 128.0 / 255.0;\n';

export const MOTION_EMBOSS_STATE = HEADER + MIDDLE_GREY + NEIGHBOUR + CHANGED + `float change(vec2 uv) {
  return luma(texture2D(uFrame, uv).rgb) - luma(texture2D(uPrevious, uv).rgb);
}

void main() {
  float d = (change(vUv) * 2.0
    + change(beside(vec2(-1.0, 0.0))) + change(beside(vec2(1.0, 0.0)))
    + change(beside(vec2(0.0, -1.0))) + change(beside(vec2(0.0, 1.0)))) / 6.0;
  if (uLinedUp > 0.5) d = changed(vUv);
  d *= smoothstep(0.006, 0.024, abs(d));
  // Centred on 128/255, a value the channel can hold exactly: a plain half
  // rounds to one side, and the "flat" grey would then lean that way.
  float field = clamp(MIDDLE_GREY + d * 0.5, 0.0, 1.0);
  gl_FragColor = vec4(field, field, field, 1.0);
}`;

/**
 * BLIP: something that was there only for a moment.
 *
 * Joshua, 2026-12-29: "an object is moving really fast and is in maybe 2-3
 * frames, it can flag it and look for objects that where not there very long".
 *
 * Three frames: the newest, an older one, and the one HALFWAY between. A blip
 * is a spot where the middle frame differs from BOTH ends in the same
 * direction. A wall is the same in all three. Something that arrives and stays
 * matches the newest; something that was there and left matches the oldest; a
 * slow thing is still covering the spot at one end or the other. Only a thing
 * that came AND went stands alone in the middle.
 *
 * WHY THIS IS NOT SPEED. Speed asks how fast an edge moves, and needs to see
 * the edge in two neighbouring places. A thing that crosses the picture in
 * three frames is never in neighbouring places; it is here, then over there.
 *
 * Per colour channel, so a red thing over an equally bright green field counts.
 * The middle is averaged over a small cross: one pixel alone is grain.
 *
 * THE MARK IS HELD FOR TWO SECONDS, by the clock rather than by frames, because
 * a mark that lasts one frame is as easy to miss as the thing itself.
 */
export const BLIP_STATE = HEADER + RANGE + `uniform float uFps;
const float FLOOR = 0.05;
const float SURE = 0.12;
const float HOLD_SECONDS = 2.0;

void main() {
  vec3 middle = (texture2D(uMiddle, vUv).rgb * 2.0
    + texture2D(uMiddle, beside(vec2(-1.0, 0.0))).rgb + texture2D(uMiddle, beside(vec2(1.0, 0.0))).rgb
    + texture2D(uMiddle, beside(vec2(0.0, -1.0))).rgb + texture2D(uMiddle, beside(vec2(0.0, 1.0))).rgb) / 6.0;
  // DIFFERENT FROM EVERYTHING BESIDE IT, not just from the same spot. Frames
  // lined up to within half a pixel still disagree along every sharp edge, and
  // that is a disagreement with the neighbour, not a visitor.
  vec3 lowNow, highNow, lowOld, highOld;
  range(uFrame, lowNow, highNow);
  range(uPrevious, lowOld, highOld);
  vec3 brighter = middle - max(highNow, highOld);
  vec3 darker = min(lowNow, lowOld) - middle;
  vec3 both = max(brighter, darker);
  float found = max(both.r, max(both.g, both.b));
  float mark = smoothstep(FLOOR, SURE, found);
  float fade = 1.0 / (HOLD_SECONDS * (uFps > 1.0 ? uFps : 30.0));
  float held = max(mark, texture2D(uState, vUv).r - fade);
  gl_FragColor = vec4(held, held, held, 1.0);
}`;

/**
 * KEEP SHAPE'S BACKGROUND, learned so that a moving thing stays out of it.
 *
 * Joshua, 2026-12-29: "tracking an object that tries to keep the shape".
 *
 * Every frame comparison sees a moving thing's EDGES, because the middle of a
 * black cat looks the same as the middle of a black cat did a moment ago. The
 * whole cat can only be told from the ROOM, so the room has to be known.
 *
 * THREE SPEEDS OF LEARNING. What matches is refreshed quickly, so the light can
 * change. What differs is learned very slowly, or a slow cat would sink into the
 * floor it is crossing. What vision/shapes.ts reports as having stopped is
 * learned fast: a parked thing is furniture, and so is the patch of floor that
 * was hidden under something when the learning began.
 *
 * ROUNDED WITH DICE. One slow step is far less than one of the 255 levels a
 * channel holds, and ordinary rounding throws it away every single time, so the
 * background would never move at all. Rounding up as often as the lost fraction
 * says makes the average come out right.
 */
export const SHAPE_STATE = HEADER + RANGE + `uniform sampler2D uShapes;
uniform float uFps;
uniform float uTick;
void main() {
  vec4 seen = texture2D(uFrame, vUv);
  vec3 now = seen.rgb;
  vec3 background = texture2D(uState, vUv).rgb;
  float learned = step(0.004, luma(background));
  vec3 low, high;
  range(uState, low, high);
  vec3 away = abs(now - clamp(now, low, high));
  float departs = smoothstep(0.045, 0.11, max(away.r, max(away.g, away.b)));
  float stopped = texture2D(uShapes, vUv).g;
  float rate = mix(mix(0.04, 0.002, departs), 0.2, stopped);
  rate = min(1.0, rate * 30.0 / (uFps > 1.0 ? uFps : 30.0));
  vec3 next = mix(background, now, rate) * 255.0;
  next = floor(next + hash(vUv / uTexel + vec2(uTick * 7.13, uTick * 3.71))) / 255.0;
  next = mix(background, mix(now, next, learned), seen.a);
  gl_FragColor = vec4(next, departs * learned * seen.a);
}`;

/**
 * GHOST'S MEMORY: one picture, kept exactly, and how the scene differs from it.
 *
 * Joshua, 2026-12-29: "maybe thinking of 'Ghost' where it like keeps adding so
 * you can see added or missing".
 *
 * Never updated, unlike every other background here, because the point is to
 * compare with THEN. So light has to be allowed for instead of learned: uBalance
 * is how much brighter or redder the whole scene is now, measured each frame
 * from the parts that have not changed.
 *
 * Nothing is stored as pure black, because black is how this memory says it has
 * seen nothing yet, and a dark corner would then forget itself every frame.
 */
export const GHOST_STATE = HEADER + RANGE + `uniform vec3 uBalance;
void main() {
  vec4 seen = texture2D(uFrame, vUv);
  vec3 now = seen.rgb;
  vec3 memory = texture2D(uState, vUv).rgb;
  float learned = step(0.004, luma(memory));
  vec3 low, high;
  range(uState, low, high);
  // From what it was to what it would be in today's light, not only the latter:
  // a white sky is already as white as a camera goes, and does not follow.
  low = min(low, low * uBalance);
  high = max(high, high * uBalance);
  vec3 spare = (high - low) * 0.25 + 0.02;
  vec3 away = max(now - high - spare, low - spare - now);
  float departs = smoothstep(0.015, 0.075, max(away.r, max(away.g, away.b)));
  vec3 kept = mix(mix(memory, max(now, vec3(0.012)), seen.a), memory, learned);
  gl_FragColor = vec4(kept, departs * learned * seen.a);
}`;

/**
 * KEEP ADDING: one more picture of a passing thing, left where it was.
 *
 * uStamp says which cells belong to the things being stamped this frame. The
 * newest goes on top, as it would if they were cut out and laid down in turn.
 */
export const STAMP_FRAGMENT = POSITION_PRECISION + `varying vec2 vUv;
uniform sampler2D uFrame;
uniform sampler2D uState;
uniform sampler2D uStamp;
uniform sampler2D uPile;
uniform float uWhole;
void main() {
  vec4 cell = texture2D(uStamp, vUv);
  float fine = smoothstep(0.35, 0.65, texture2D(uState, vUv).a) * smoothstep(0.4, 0.6, cell.a);
  float here = max(fine, smoothstep(0.5, 0.65, cell.b) * uWhole);
  gl_FragColor = mix(texture2D(uPile, vUv), vec4(texture2D(uFrame, vUv).rgb, 1.0), here);
}`;

export const AMPLIFY_STATE = HEADER + `const float FAST = 0.5;
const float SLOW = 0.06;

void main() {
  float now = luma(texture2D(uFrame, vUv).rgb);
  vec4 held = texture2D(uState, vUv);
  float primed = step(0.0001, held.r + held.g);
  float fast = mix(now, held.r + (now - held.r) * FAST, primed);
  float slow = mix(now, held.g + (now - held.g) * SLOW, primed);
  gl_FragColor = vec4(fast, slow, 0.0, 1.0);
}`;

export const FILTERS: readonly FilterDefinition[] = [
  {
    id: 'rgb',
    note: 'The camera\'s own picture, unfiltered — the reference every other filter is a departure from.',
    name: 'RGB',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    // The only filter whose output IS the frame, so the only one auto-levels
    // can honestly correct (see toneIsFrame).
    toneIsFrame: true,
    fragment: HEADER + `void main() {
  gl_FragColor = vec4(present(texture2D(uFrame, vUv).rgb, vUv), 1.0);
}`
  },
  {
    id: 'ironbow',
    note: 'False colour: visible-light brightness through the Ironbow ramp — not thermal.',
    name: 'Ironbow',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    // Brightness through the ramp LUT. FALSE colour: this maps visible-light
    // luminance, not temperature — the honesty rule from the legacy app rides
    // along with the ramp itself.
    fragment: HEADER + `void main() {
  float y = luma(texture2D(uFrame, vUv).rgb);
  gl_FragColor = vec4(present(texture2D(uRamp, vec2(y, 0.5)).rgb, vUv), 1.0);
}`
  },
  {
    id: 'difference',
    note: 'Change between frames through the ramp — every pixel that moved, coloured by how much. History is held at ANALYSIS resolution, so a still is the frame you were shown with a trail measured coarser than it. This is V1\'s DIFFERENCE; the filter beside it named Motion is V1\'s Motion.',
    // RENAMED FROM "Motion" (audit, 2026-09-03: "V1's DIFFERENCE wearing V1's
    // MOTION's name - verified in source"). The id was always 'difference'
    // and the label was always wrong; it only became worth fixing now that
    // V1's actual Motion exists beside it and the two would otherwise be
    // indistinguishable in the strip.
    name: 'Difference',
    family: 'motion',
    temporal: true,
    // A still is saved like every other filter's, at the full sensor. The
    // trail itself lives at ANALYSIS resolution, so a photo of it is that
    // memory enlarged rather than new detail — but refusing the shutter was
    // the worse answer, and it is the same picture you were looking at
    // (Joshua, 2026-09-02).
    supportsPhoto: true,
    supportsVideo: true,
    // Change between THIS frame and the PREVIOUS one, through the ramp.
    // uPrevious is the renderer's history texture — bounded at analysis
    // resolution, stated in the UI. The 4x gain is a display choice
    // (tuning, not measurement): small real motion reads as visible warmth.
    state: DIFFERENCE_STATE,
    asksChange: true,
    detailFrom: 'r',
    fragment: HEADER + DETAIL + `void main() {
  float change = texture2D(uState, vUv).r;
  gl_FragColor = vec4(present(withDetail(texture2D(uRamp, vec2(change, 0.5)).rgb, change), vUv), 1.0);
}`
  },
  {
    id: 'motion',
    note: 'V1\'s Motion, restored: the scene dimmed to a third, and everything that moved painted over it in warm light — brighter and yellower the more it moved. The dim backdrop is what makes it readable; a bare mask tells you something moved but not where in the room.',
    name: 'Motion',
    family: 'motion',
    temporal: true,
    supportsPhoto: true,
    supportsVideo: true,
    state: MOTION_STATE,
    asksChange: true,
    /*
     * THE GAP THE V1 AUDIT CALLED "Motion-C: V1's real Motion (dimmed scene +
     * threshold mask) has NO V2 equivalent."
     *
     * Every constant here is V1's, converted from 0-255 to 0-1 rather than
     * re-tuned: threshold 18, heat span 60, backdrop 0.34, and the two colour
     * ramps. A port that re-picks its numbers is a new filter wearing an old
     * name, and the whole point of restoring this one is that it is the thing
     * that was there before.
     *
     * WHY A DIMMED SCENE RATHER THAN A BARE MASK. Difference (beside this in
     * the strip) already answers "what changed" as pure colour. This answers
     * "what moved, and WHERE" — the third-brightness backdrop keeps the room
     * legible under the mask, which is the entire difference between the two
     * filters and the reason V1 shipped both.
     */
    fragment: HEADER + `const float THRESHOLD = 0.0706;
const float HEAT_SPAN = 0.2353;
const float BACKDROP = 0.34;

void main() {
  float base = luma(texture2D(uFrame, vUv).rgb) * BACKDROP;
  float smoothed = texture2D(uState, vUv).r;
  float heat = clamp((smoothed - THRESHOLD) / HEAT_SPAN, 0.0, 1.0);

  // V1's two ramps, in 0-1: moving pixels run warm and brighten with the
  // amount of movement; still ones keep a faint cool cast so the backdrop
  // does not read as pure grey.
  vec3 moving = vec3(base + 0.157 + 0.588 * heat,
                     base + 0.588 + 0.412 * heat,
                     base + 0.471 + 0.235 * (1.0 - heat));
  vec3 still = vec3(base, base + 0.0157, base + 0.039);
  gl_FragColor = vec4(present(
    clamp(mix(still, moving, step(THRESHOLD, smoothed)), 0.0, 1.0), vUv), 1.0);
}`
  },
  {
    id: 'speed',
    note: 'How fast each edge is moving across the picture, brighter for faster. It reads edges, not whole objects, at ANALYSIS resolution, and it is speed across the PICTURE: something far away looks slower.',
    name: 'Speed',
    family: 'motion',
    temporal: true,
    supportsPhoto: true,
    supportsVideo: true,
    // NORMAL FLOW: motion along the brightness gradient, from the optical
    // flow constraint |dI/dt| / |∇I| — texels per frame at ANALYSIS
    // resolution. That is the component of motion a single pixel can see;
    // it is not full optical flow and not a velocity in metres. A noise
    // floor on the temporal difference keeps flat, static regions dark, and
    // an exponential average over frames (0.35 per frame) steadies it.
    // Full scale = 8 texels between the two compared frames, at 30 fps — display
    // tuning, not a measurement. Corrected for the delivered rate, so 60 fps
    // reads the same; reaching further back lowers it (render/motion-compare.ts).
    state: SPEED_STATE,
    asksChange: true,
    detailFrom: 'r',
    detailGain: 5,
    fragment: HEADER + DETAIL + `void main() {
  float s = texture2D(uState, vUv).r;
  gl_FragColor = vec4(present(withDetail(texture2D(uRamp, vec2(s, 0.5)).rgb, s), vUv), 1.0);
}`
  },
  {
    id: 'trails',
    note: 'Motion that fades over about half a second — the trail lives at ANALYSIS resolution, so a still enlarges that memory rather than adding detail.',
    name: 'Trails',
    family: 'motion',
    temporal: true,
    supportsPhoto: true,
    supportsVideo: true,
    // Motion that FADES: each frame's change (the same measure Motion shows)
    // is kept as the maximum of "now" and the previous trail decayed by
    // 0.94 — about half a second to half brightness at 30 fps. The trail
    // itself lives in the state texture at ANALYSIS resolution; the
    // legacy app's constant-memory trail buffer, made a shader.
    asksChange: true,
    state: HEADER + CHANGED + `void main() {
  float change = clamp(abs(changed(vUv)) * 4.0, 0.0, 1.0);
  float t = max(change, texture2D(uState, vUv).r * 0.94);
  gl_FragColor = vec4(t, t, t, 1.0);
}`,
    detailFrom: 'r',
    fragment: HEADER + DETAIL + `void main() {
  float t = texture2D(uState, vUv).r;
  gl_FragColor = vec4(present(withDetail(texture2D(uRamp, vec2(t, 0.5)).rgb, t), vUv), 1.0);
}`
  },
  {
    id: 'motionemboss',
    note: 'Anything still turns flat grey, and only what moves looks raised out of it. The bright side is where it got lighter, the dark side where it got darker. Set how far back it compares below, and turn on Steady if the phone is in your hand.',
    name: 'Motion Emboss',
    family: 'motion',
    temporal: true,
    supportsPhoto: true,
    supportsVideo: true,
    // An emboss is a picture minus a shifted copy of itself. Here the MOVEMENT
    // does the shifting, so a still thing cancels to grey and a moving one is
    // carved by exactly as far as it went. Same easing as Emboss, for the same
    // reason: faint things keep their gain.
    state: MOTION_EMBOSS_STATE,
    asksChange: true,
    fragment: HEADER + MIDDLE_GREY + `void main() {
  float slope = (texture2D(uState, vUv).r - MIDDLE_GREY) * 10.0;
  float lit = 0.5 + 0.5 * slope / (1.0 + abs(slope));
  gl_FragColor = vec4(present(vec3(lit), vUv), 1.0);
}`
  },
  {
    id: 'blip',
    note: 'Marks anything that was there only for a moment: a bird, a bug, something crossing in two or three frames. Something slow, or that stays, is not marked. New marks are white and fade through yellow to red over two seconds. It cannot see something so fast that no frame caught it.',
    name: 'Blip',
    family: 'motion',
    temporal: true,
    needsMiddle: true,
    supportsPhoto: true,
    supportsVideo: true,
    // The scene dimmed under the marks, as Motion does it, so a mark says WHERE.
    state: BLIP_STATE,
    fragment: HEADER + `void main() {
  float base = luma(texture2D(uFrame, vUv).rgb) * 0.4;
  float held = texture2D(uState, vUv).r;
  vec3 hot = mix(vec3(0.85, 0.10, 0.05), vec3(1.0, 0.75, 0.10), smoothstep(0.1, 0.6, held));
  hot = mix(hot, vec3(1.0), smoothstep(0.7, 1.0, held));
  gl_FragColor = vec4(present(mix(vec3(base), hot, smoothstep(0.02, 0.25, held)), vUv), 1.0);
}`
  },
  {
    id: 'keepshape',
    note: 'Whole moving things in one colour each, by how fast they cross the picture: purple is slow, yellow is fast. It learns the room first, so start with the room, not the thing, in view. Something that stops for about three seconds fades back into the room.',
    name: 'Keep Shape',
    family: 'motion',
    // NOT temporal: it never reads the frame before. It compares with a room it
    // has learned, which is what lets it see the middle of a thing.
    temporal: false,
    learnsBackground: true,
    needsShapes: true,
    supportsPhoto: true,
    supportsVideo: true,
    state: SHAPE_STATE,
    /*
     * TWO MASKS, because each is right where the other is wrong. The fine one is
     * what differs from the room, sharp but full of holes wherever the thing
     * happens to match what is behind it. The coarse one is the tracker's, with
     * its holes filled, and has no sharp edges to offer. The colour comes from
     * the tracker, so all of one thing is one colour.
     */
    fragment: HEADER + `uniform sampler2D uShapes;
void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  float y = luma(scene);
  vec2 at = placed(vUv);
  vec4 cell = texture2D(uShapes, at);
  float fine = smoothstep(0.35, 0.65, texture2D(uState, at).a) * smoothstep(0.4, 0.6, cell.a);
  float whole = smoothstep(0.5, 0.65, cell.b);
  float lit = max(fine, whole) * (1.0 - cell.g) * known(vUv);
  vec3 tint = texture2D(uRamp, vec2(mix(0.34, 0.94, cell.r), 0.5)).rgb;
  gl_FragColor = vec4(present(mix(vec3(y * 0.32), tint * (0.55 + 0.6 * y), lit), vUv), 1.0);
}`
  },
  {
    id: 'ghost',
    note: 'Remembers the scene as it is, then shows what has changed since. Green is something added. Red is something missing, seen through as it used to be. Yellow changed, but it cannot tell which. Tap Remember to start again from now.',
    name: 'Ghost',
    family: 'time',
    temporal: false,
    learnsBackground: true,
    needsShapes: true,
    remembers: true,
    supportsPhoto: true,
    supportsVideo: true,
    state: GHOST_STATE,
    /*
     * WHAT IS MISSING CAN BE SHOWN, which is the best thing about remembering a
     * picture rather than a measurement: the memory still has it. So a missing
     * thing is not a red patch but the thing itself, faint, over the empty place.
     */
    /*
     * EACH SPOT DECIDES WHETHER IT SHOWS, AND THE SHAPE ONLY WHICH COLOUR.
     * Joshua, 2026-12-29: "looks weird, maybe because it's by shape not pixels?"
     * One spot cannot tell added from missing, both are just different, so that
     * is still asked of the shape. uBlock is how many motion-grid squares wide a
     * spot is; 0 fills whole shapes, as 0.117.0 always did.
     */
    fragment: HEADER + `uniform sampler2D uShapes;
uniform sampler2D uPile;
uniform float uPiled;
uniform float uBlock;
uniform vec2 uSquares;
uniform vec3 uBalance;
void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  float y = luma(scene);
  vec2 at = placed(vUv);
  float there = known(vUv);
  vec3 memory = texture2D(uState, at).rgb;
  vec2 where = at;
  float lit = 0.0;
  if (uBlock > 0.5) {
    vec2 block = uBlock / uSquares;
    vec2 corner = floor(at / block) * block;
    where = corner + block * 0.5;
    float changed = 0.0;
    float gap = 0.0;
    for (int j = 0; j < 4; j++) {
      for (int i = 0; i < 4; i++) {
        vec2 spot = corner + (vec2(float(i), float(j)) + 0.5) * 0.25 * block;
        vec4 then = texture2D(uState, spot);
        vec3 far = abs(texture2D(uFrame, vUv + spot - at).rgb - then.rgb * uBalance);
        changed += then.a;
        gap += max(far.r, max(far.g, far.b)) * then.a;
      }
    }
    // A big change is strong and a small one faint.
    lit = smoothstep(0.2, 0.6, changed / 16.0)
      * mix(0.35, 1.0, smoothstep(0.04, 0.3, gap / max(changed, 0.01)));
  } else {
    vec4 cell = texture2D(uShapes, at);
    float fine = smoothstep(0.3, 0.6, texture2D(uState, at).a) * smoothstep(0.4, 0.6, cell.a);
    lit = max(fine, smoothstep(0.5, 0.65, cell.b));
  }
  lit *= there;
  vec4 cell = texture2D(uShapes, where);

  vec3 color = vec3(y) * 0.36;
  if (uPiled > 0.5) {
    vec4 pile = texture2D(uPile, at);
    vec3 pale = mix(pile.rgb / max(pile.a, 0.01), vec3(0.35, 1.0, 0.6) * (0.2 + luma(pile.rgb)), 0.35);
    color = mix(color, pale, pile.a * there * 0.6);
  }
  // Its own colours show through, but muted: left whole, a red shirt that came
  // would look missing, and a green cup that went would look added.
  float was = luma(memory);
  vec3 added = mix(mix(scene, vec3(y), 0.6), vec3(0.25, 1.0, 0.45) * (0.3 + y), 0.45);
  vec3 red = vec3(1.0, 0.2, 0.18) * (0.16 + 0.95 * smoothstep(0.05, 0.95, was));
  vec3 missing = mix(vec3(y) * 0.36, mix(mix(memory, vec3(was), 0.6), red, 0.6), 0.8);
  // Both marks at once is the shape saying it cannot tell. No mark is a change
  // too small or too brief to be a thing.
  vec3 unsure = mix(scene, vec3(1.0, 0.82, 0.2) * (0.25 + y), 0.4);
  float sure = smoothstep(0.05, 0.35, abs(cell.r - cell.g));
  vec3 kind = mix(unsure, cell.r >= cell.g ? added : missing, sure);
  color = mix(color, kind, lit * mix(uBlock > 0.5 ? 0.45 : 0.0, 1.0, smoothstep(0.2, 0.6, max(cell.r, cell.g))));
  gl_FragColor = vec4(present(color, vUv), 1.0);
}`
  },
  {
    id: 'chrono',
    note: 'Three moments at once: red is the oldest, green the middle, blue the newest. Anything that has not moved lands identically in all three and comes out grey, so a still room looks like itself — and anything that moved splits into coloured fringes whose ORDER gives the direction it travelled. Red leading means it came from there; blue leading means it is heading there.',
    name: 'Chrono',
    family: 'time',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    state: CHRONO_STATE,
    // The taps are already composed in the state's RGB — this pass only shows
    // them. See CHRONO_STATE for why three taps and a phase counter fit one
    // RGBA texture, and why the audit's "needs new machinery" was wrong.
    fragment: HEADER + `void main() {
  gl_FragColor = vec4(present(texture2D(uState, vUv).rgb, vUv), 1.0);
}`
  },
  {
    id: 'slitscan',
    note: 'A single column of the camera, recorded over time: the newest slice enters at the right and the history scrolls left, so the picture is one line of the room with time as its horizontal axis. Stand still and it draws straight bands; move across the line and it draws what moved, stretched by how long it took.',
    name: 'Slit Scan',
    family: 'time',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    state: SLITSCAN_STATE,
    // The strip IS the state; this pass only reads it out. The history is
    // held at ANALYSIS resolution, so its width is how many moments it can
    // hold — roughly 384 of them, about thirteen seconds at 30 fps.
    fragment: HEADER + `void main() {
  float value = texture2D(uState, vUv).r;
  gl_FragColor = vec4(present(vec3(value), vUv), 1.0);
}`
  },
  {
    id: 'edges',
    note: 'Brightness boundaries (Sobel on luma), as grey. It finds a light thing against a dark one; two different colours of the same lightness have no brightness edge and it will not see them — Colour Edges will.',
    name: 'Edges',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    // Sobel on luma. uTexel is one texel at the RENDER size, supplied by the
    // renderer from the target geometry — the shader owns no resolution.
    fragment: HEADER + `void main() {
  float g = clamp(sobelLuma(vUv, uTexel), 0.0, 1.0);
  gl_FragColor = vec4(present(vec3(g), vUv), 1.0);
}`
  },
  {
    id: 'emboss',
    note: 'The picture as if pressed into grey clay and lit from the top left. It shows where brightness CHANGES, so faint things in a flat area stand up. Bright looks raised, but that is shading, not measured height.',
    name: 'Emboss',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * THE SLOPE TOWARDS THE LIGHT, at two sizes. The fine one is the crisp
     * chiselled edge; the broad one is what lets a soft-edged thing, which has
     * no crisp edge anywhere, rise out of the background at all.
     *
     * s / (1 + |s|) rather than a clamp: a faint slope keeps nearly all of its
     * gain while a hard edge eases towards white, so turning the gain up for
     * the faint things does not turn every window frame into a solid bar.
     *
     * The steps are fractions of the frame (see frameStep), so the photograph
     * is carved exactly like the preview.
     */
    fragment: HEADER + `const vec2 LIGHT = vec2(0.7071, 0.7071);

void main() {
  float fine = dot(sobelGrad(vUv, frameStep(1000.0)), LIGHT);
  float broad = dot(sobelGrad(vUv, frameStep(260.0)), LIGHT);
  float slope = fine * 1.6 + broad * 0.7;
  float lit = 0.5 + 0.5 * slope / (1.0 + abs(slope));
  gl_FragColor = vec4(present(vec3(lit), vUv), 1.0);
}`
  },
  {
    id: 'hidecolor',
    note: 'Darkens every shade of one color and lifts all the others, so what is not that color stands out. It starts on green. It goes by color alone: a green bug on a green leaf is hidden with the leaf.',
    name: 'Hide Color',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    hidesColour: true,
    // Asked at five places and averaged: a camera's colour is coarser than its
    // brightness, and one pixel's hue flickers along every leaf edge.
    fragment: HEADER + `uniform vec3 uHide;
uniform float uHideReach;
uniform float uHideKeep;
vec3 hueOf(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 0.0001)), d / (q.x + 0.0001), q.x);
}
float like(vec2 uv) {
  vec3 here = hueOf(texture2D(uFrame, uv).rgb);
  vec3 hide = hueOf(uHide);
  float turn = abs(here.x - hide.x);
  turn = min(turn, 1.0 - turn);
  float byHue = (1.0 - smoothstep(uHideReach, uHideReach + 0.05, turn)) * smoothstep(0.1, 0.22, here.y);
  float byLight = (1.0 - smoothstep(0.12, 0.25, here.y))
    * (1.0 - smoothstep(uHideReach, uHideReach + 0.1, abs(here.z - hide.z)));
  return mix(byLight, byHue, step(0.15, hide.y));
}
void main() {
  vec2 near = frameStep(700.0);
  float hidden = like(vUv) * 0.36
    + (like(vUv + near) + like(vUv - near)
      + like(vUv + vec2(near.x, -near.y)) + like(vUv + vec2(-near.x, near.y))) * 0.16;
  vec3 color = texture2D(uFrame, vUv).rgb;
  float y = luma(color);
  vec3 lifted = clamp(vec3(y) + (color - vec3(y)) * 1.7, 0.0, 1.0);
  gl_FragColor = vec4(present(mix(lifted, vec3(y * uHideKeep), hidden), vUv), 1.0);
}`
  },
  {
    id: 'grid',
    note: 'A ruled grid draped over the picture as if brightness were height. Bright things push the mesh toward you and the lines bend around them; the colour is the same height through the ramp. It is a SHADING read, not a depth sensor — a white wall reads as near.',
    name: 'Grid',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    // The stretch needs the frame's measured luma range, the same census
    // relief uses — without it a dim room is a flat sheet.
    needsLumaRange: true,
    /*
     * HOW A FLAT GRID COMES TO HAVE A SHAPE.
     *
     * Joshua, 2026-09-04: "a grid style filter that purposefully draws grids,
     * but will warp based on what it sees".
     *
     * The grid itself is nothing — fract() of a scaled coordinate. All of the
     * effect is in WHERE it is sampled, and that offset is PARALLAX MAPPING,
     * the standard bump-map trick: a point standing at height h on a surface
     * viewed from a direction d appears displaced across the surface by h*d.
     * Feed it the picture's brightness as h and the mesh climbs over whatever
     * is lit, both axes moving, because d is a diagonal.
     *
     * It is deliberately the honest version of the metaphor and not a fake
     * three-dimensional one: there is no depth sensor on a web page, and
     * `relief` already says in this codebase why bright standing for near is
     * a shading estimate rather than a measurement. A white wall will read as
     * near. That is a property of the light, and it is stated in the note
     * rather than hidden behind a convincing render.
     *
     * SQUARE CELLS AT ANY SHAPE OF FRAME. uTexel is one texel at the render
     * size, so uTexel.x / uTexel.y is height/width — the factor that turns a
     * count of columns into the matching count of rows. The shader still owns
     * no resolution of its own, and the grid looks the same in the preview
     * and in a twelve-megapixel still.
     *
     * LINE WIDTH IS A FRACTION OF A CELL, NOT A COUNT OF PIXELS. Those are
     * the same thing on the preview and very different things on a
     * twelve-megapixel still, which is viewed scaled to fit: pixel-width
     * lines would come back as a hairline mesh that looked nothing like the
     * frame the shutter was pressed on. A cell-relative width makes the
     * saved picture the one that was shown, at any size. The pixel term
     * survives only as a MINIMUM, so a small preview cannot be given
     * sub-pixel lines that shimmer.
     *
     * No derivatives anywhere: OES_standard_derivatives is an extension this
     * build does not require, so fwidth() is not available to lean on.
     */
    fragment: HEADER + `const float COLUMNS = 34.0;
const float RELIEF = 0.055;
const vec2 VIEW_LEAN = vec2(0.55, 0.835);
const float SCENE_UNDER = 0.40;
const float HEIGHT_GAMMA = 0.5;
const float LINE_HALF_WIDTH = 0.035;
const float INK_FLOOR = 0.18;
const float LINE_LUMA = 0.62;

void main() {
  // Height, stretched into the frame's measured range and then GAMMA'D.
  //
  // The stretch alone is not enough and it is worth saying exactly why,
  // because it looks like it should be. uLumaRange is an absolute min and
  // max (see vision/exposure.ts), so a single bright thing in an otherwise
  // dark room — a television, a lamp — pins the top at 1.0 and the bottom is
  // almost always 0.0. Measured on Joshua's own room: min 0.0000, max
  // 1.0000, which makes the stretch an identity and leaves 29% of the frame
  // in the bottom fifth of the ramp, where the mesh is a deep violet nobody
  // can read. That is the whole of "it did it, but it's dark".
  //
  // The range stays as it is — it is the honest reading, and the exposure
  // instrument and relief both depend on it. The curve belongs here instead:
  // a square root is the ordinary way to spend more of a display's range on
  // the dark end, and it moves that room's median height from 0.30 to 0.58
  // without touching what the census reports.
  float span = max(0.004, uLumaRange.y - uLumaRange.x);
  float stretched = clamp((luma(texture2D(uFrame, vUv).rgb) - uLumaRange.x) / span, 0.0, 1.0);
  float h = pow(stretched, HEIGHT_GAMMA);

  // The parallax offset. Both axes move, so the mesh bends rather than only
  // rippling in rows.
  vec2 p = vUv + h * RELIEF * VIEW_LEAN;

  vec2 cells = vec2(COLUMNS, COLUMNS * (uTexel.x / uTexel.y));
  vec2 g = p * cells;
  // Distance to the nearest line of each family, in cell units.
  vec2 d = abs(fract(g) - 0.5);
  // Half-width of a line in cell units — a fixed share of a cell, with one
  // device pixel as the floor so the preview never draws sub-pixel lines.
  vec2 w = max(vec2(LINE_HALF_WIDTH), uTexel * cells);
  vec2 lit = vec2(1.0) - smoothstep(vec2(0.0), max(w, vec2(1e-5)), d);
  float line = max(lit.x, lit.y);

  // The line's colour is the height it stands at, so the mesh is a contour
  // map as well as a shape — but LIFTED OFF THE BOTTOM OF THE RAMP. Ironbow
  // begins at black by design, and a black line is not a line: colouring
  // strictly by height made the mesh vanish over everything dark, which in a
  // dim room is most of the frame. The lookup stays monotonic in height, so
  // the reading is unchanged; it simply never lands where it cannot be seen.
  vec3 ink = texture2D(uRamp, vec2(INK_FLOOR + (1.0 - INK_FLOOR) * h, 0.5)).rgb;

  // HUE CARRIES THE HEIGHT; BRIGHTNESS CARRIES "THIS IS A LINE". Lifting the
  // lookup off black was not enough on a real dark room (Joshua, 2026-09-04:
  // "It did it, but it's dark") because the ramp's low end is dim by nature —
  // a deep violet line is still a line nobody can read. Every line is now
  // raised to the same luminance, so the mesh is legible from end to end
  // while its colour still says how high it stands.
  //
  // Only ever a LIFT, and never past the point where a channel would clip:
  // scaling a bright line down would flatten the ramp's top, and clipping
  // would bend its hue. Both would make the colour lie about the height.
  float inkLuma = max(luma(ink), 0.001);
  float brightest = max(max(ink.r, ink.g), max(ink.b, 0.001));
  ink *= min(max(LINE_LUMA / inkLuma, 1.0), 1.0 / brightest);

  // The scene underneath gets the SAME curve before it is dimmed. Dividing
  // by the measured maximum was the obvious move and it is worthless for the
  // same reason the stretch was: that maximum is pinned at 1.0 by whatever
  // is brightest, so it lifts nothing. A gamma does not care what else is in
  // the frame.
  vec3 scene = texture2D(uFrame, vUv).rgb;
  vec3 under = pow(scene, vec3(HEIGHT_GAMMA)) * SCENE_UNDER;
  gl_FragColor = vec4(present(mix(under, ink, line), vUv), 1.0);
}`
  },
  {
    id: 'poly',
    note: 'The picture rebuilt as flat-filled triangles. Each cell is cut along the edge running through it, so facets line up with real boundaries instead of with the grid, and each triangle takes the average colour inside it. The colours are the camera\'s own — nothing here brightens or invents.',
    name: 'Poly',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * LOW-POLY WITHOUT A TRIANGULATION.
     *
     * Joshua, 2026-09-04: "basically it tries to do a lot of polygons and
     * fills."
     *
     * Real low-poly art triangulates: it finds feature points and connects
     * them, which a fragment shader cannot do — it has no memory of other
     * pixels and no way to build a mesh. What it CAN do is decide, for the
     * one pixel it is holding, which triangle that pixel belongs to. So the
     * frame is cut into cells, each cell is split by a diagonal, and every
     * pixel fills with the average colour of its own half.
     *
     * WHICH DIAGONAL IS THE TRICK, AND ITS LIMIT IS WORTH KNOWING. Cutting
     * every cell the same way gives a herringbone that sits on top of the
     * picture and ignores it, so the cut follows the local edge instead: a
     * four-tap gradient at the cell centre gives the edge direction, and the
     * diagonal more nearly parallel to it wins. Facets then meet along real
     * boundaries rather than along the grid.
     *
     * Measured on a real room, it is worth 4% less error against the source
     * in the cells where edges are strong, and nothing at all elsewhere —
     * which is the honest figure and smaller than it sounds like it should
     * be. The reason is structural: for a PURELY VERTICAL OR HORIZONTAL edge
     * the two diagonals score identically, because neither of them aligns
     * with it. A room full of cabinets and doorframes is mostly such edges.
     * The gain is real on diagonal features, which are exactly the ones a
     * fixed cut renders as a zigzag, and it costs four texture reads. It is
     * not a triangulation and does not pretend to be one.
     *
     * THE FILL IS AN AVERAGE, NOT A SAMPLE. One texel deciding a whole facet
     * makes sensor noise into visible flicker, and in a dark room that is
     * most of what would be showing. Four taps inside the triangle cost four
     * reads and settle it.
     *
     * NOTHING IS BRIGHTENED. Grid needed a curve because its subject was a
     * measured height that the ramp rendered invisible; Poly's subject is the
     * camera's own colour, and lifting it would be inventing an exposure the
     * sensor did not report. If a dark room comes out dark, that is the room.
     */
    fragment: HEADER + `const float POLY_COLUMNS = 26.0;
const float FILL_SPREAD = 0.19;

void main() {
  vec2 cells = vec2(POLY_COLUMNS, POLY_COLUMNS * (uTexel.x / uTexel.y));
  vec2 g = vUv * cells;
  vec2 cell = floor(g);
  vec2 f = g - cell;

  // The local edge direction, from four taps half a cell out. Sampling the
  // CELL rather than the pixel is deliberate: every pixel in a cell must
  // reach the same verdict or the diagonal would tear down its own length.
  // (halfCell, not 'half' — that word is RESERVED in GLSL ES 1.00 and the
  // shader would simply have failed to compile on the device.)
  vec2 halfCell = 0.5 / cells;
  vec2 c = (cell + 0.5) / cells;
  float gx = luma(texture2D(uFrame, clamp(c + vec2(halfCell.x, 0.0), 0.0, 1.0)).rgb)
           - luma(texture2D(uFrame, clamp(c - vec2(halfCell.x, 0.0), 0.0, 1.0)).rgb);
  float gy = luma(texture2D(uFrame, clamp(c + vec2(0.0, halfCell.y), 0.0, 1.0)).rgb)
           - luma(texture2D(uFrame, clamp(c - vec2(0.0, halfCell.y), 0.0, 1.0)).rgb);

  // An edge runs perpendicular to its gradient, so the edge direction is
  // (-gy, gx). Score both diagonals against it and cut along the better fit.
  float fitBack = abs(gx - gy);
  float fitFwd = abs(gx + gy);
  float back = step(fitFwd, fitBack);

  // The centroid of whichever half this pixel is in. Back is the '\\'
  // diagonal, split by f.y > f.x; forward is '/', split by f.x + f.y > 1.
  vec2 upperBack = vec2(1.0 / 3.0, 2.0 / 3.0);
  vec2 lowerBack = vec2(2.0 / 3.0, 1.0 / 3.0);
  vec2 upperFwd = vec2(2.0 / 3.0, 2.0 / 3.0);
  vec2 lowerFwd = vec2(1.0 / 3.0, 1.0 / 3.0);
  vec2 centroid = mix(
    mix(lowerFwd, upperFwd, step(1.0, f.x + f.y)),
    mix(lowerBack, upperBack, step(f.x, f.y)),
    back);

  // Four taps inside the triangle, averaged, so one noisy texel cannot
  // decide a facet.
  vec2 at = (cell + centroid) / cells;
  vec2 spread = FILL_SPREAD / cells;
  vec3 facet = texture2D(uFrame, clamp(at + vec2(spread.x, 0.0), 0.0, 1.0)).rgb
             + texture2D(uFrame, clamp(at - vec2(spread.x, 0.0), 0.0, 1.0)).rgb
             + texture2D(uFrame, clamp(at + vec2(0.0, spread.y), 0.0, 1.0)).rgb
             + texture2D(uFrame, clamp(at - vec2(0.0, spread.y), 0.0, 1.0)).rgb;
  gl_FragColor = vec4(present(facet * 0.25, vUv), 1.0);
}`
  },
  {
    id: 'cel',
    note: 'Anime cel shading: the picture flattened into a few bands of tone with its colour kept, and dark ink laid along the edges. The banding runs on a curved value so a dim room lands in more than one band — a stylisation, and the only thing here that is not the camera\'s own reading.',
    name: 'Cel',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * FLAT TONE PLUS INK, which is what cel animation actually is: paint
     * mixed in a few discrete values, and a line drawn over it.
     *
     * BANDING THE VALUE, NOT THE COLOUR. Quantising r, g and b separately is
     * the obvious way and it wrecks hue — a wall drifts from beige to pink as
     * two channels cross a step at different moments. Banding LUMA and then
     * rescaling the original colour to sit on that band keeps the hue exactly
     * and moves only the brightness, which is what a painter mixing four
     * values does.
     *
     * THE CURVE IS A STYLISATION AND IS SAID TO BE. Poly shows the camera's
     * own colour untouched because its subject is that colour. Cel's subject
     * is a painting, and a dark room quantised on raw luma lands entirely in
     * the bottom band — one flat shape, no picture. The curve spends the
     * bands where the room actually is. It is not a measurement and the note
     * does not present it as one.
     */
    fragment: HEADER + `const float BANDS = 5.0;
const float VALUE_GAMMA = 0.7;
const float SATURATION = 1.25;
const float INK_FULL = 0.30;
const float EDGE_REFERENCE = 1200.0;
const vec3 INK = vec3(0.04, 0.03, 0.05);

void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  float y = luma(scene);
  float curved = pow(clamp(y, 0.0, 1.0), VALUE_GAMMA);
  float band = floor(curved * BANDS + 0.5) / BANDS;

  // Rescale the ORIGINAL colour onto the band: hue and saturation survive,
  // only the value moves. The guard is for near-black, where the ratio has
  // no meaning and would otherwise multiply noise up into the top band.
  vec3 painted = scene * (band / max(y, 0.02));
  painted = clamp(painted, 0.0, 1.0);
  painted = clamp(mix(vec3(luma(painted)), painted, SATURATION), 0.0, 1.0);

  // Ink where the picture has a boundary, softened over the approach so the
  // line has a drawn edge rather than a staircase.
  float ink = smoothstep(INK_FULL * 0.35, INK_FULL, sobelLuma(vUv, frameStep(EDGE_REFERENCE)));
  gl_FragColor = vec4(present(mix(painted, INK, ink), vUv), 1.0);
}`
  },
  {
    id: 'ink',
    note: 'The room drawn on paper: graphite strokes along every edge, and cross-hatching that thickens as the light falls. Four hatch layers at different angles, each cutting in at its own darkness, the way a pen builds up shade.',
    name: 'Ink',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * A PEN HAS ONE COLOUR AND ONLY DENSITY TO SPEND.
     *
     * That is the whole idea, and it is why hatching is the right instrument
     * rather than a grey wash: a drawing gets darker by putting more lines
     * down, so four layers at four angles cut in at four thresholds, and the
     * darker a region is the more of them are drawn over it.
     *
     * THE HATCH IS MEASURED IN THE FRAME, NOT IN PIXELS. Spacing in device
     * pixels would give the preview a coarse weave and a twelve-megapixel
     * still a fine grey mist — the same mistake Grid's line width made — so
     * the pattern is scaled by the frame and the drawing survives being
     * saved. The aspect term keeps the strokes at 45 degrees instead of
     * shearing with the frame's shape.
     *
     * The paper is not flat white: a little grain keeps it from reading as a
     * screen, and it is cheap because it comes from the same hash the strokes
     * already need.
     */
    fragment: HEADER + `const float HATCH_SCALE = 210.0;
const float STROKE = 0.34;
const vec3 PAPER = vec3(0.96, 0.94, 0.88);
const vec3 GRAPHITE = vec3(0.13, 0.12, 0.15);
const float EDGE_FULL = 0.26;
const float EDGE_REFERENCE = 1200.0;

// One family of parallel strokes, at an angle, in FRAME coordinates.
float hatch(vec2 p, float c, float sn, float width) {
  float v = p.x * c + p.y * sn;
  return 1.0 - smoothstep(0.0, width, abs(fract(v) - 0.5));
}

void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  float y = pow(clamp(luma(scene), 0.0, 1.0), 0.7);

  // Square the coordinate system before hatching, or the strokes shear.
  vec2 p = vec2(vUv.x, vUv.y * (uTexel.x / uTexel.y)) * HATCH_SCALE;

  // Four layers, each arriving as the light falls further.
  float shade = 0.0;
  shade = max(shade, hatch(p, 0.707, 0.707, STROKE) * step(y, 0.80));
  shade = max(shade, hatch(p, 0.707, -0.707, STROKE) * step(y, 0.55));
  shade = max(shade, hatch(p * 1.7, 1.0, 0.0, STROKE) * step(y, 0.34));
  shade = max(shade, hatch(p * 1.7, 0.0, 1.0, STROKE) * step(y, 0.16));

  // The outline, drawn over everything the hatching has built up.
  float stroke = smoothstep(EDGE_FULL * 0.3, EDGE_FULL, sobelLuma(vUv, frameStep(EDGE_REFERENCE)));

  float grain = hash(floor(vUv / max(uTexel, vec2(1e-6)) * 0.5)) * 0.05;
  vec3 paper = PAPER - grain;
  vec3 drawn = mix(paper, GRAPHITE, max(shade * 0.85, stroke));
  gl_FragColor = vec4(present(drawn, vUv), 1.0);
}`
  },
  {
    id: 'wash',
    note: 'Watercolour: colour bled sideways into soft pools, pigment gathering darker along every boundary the way a real wash dries, and the grain of the paper showing through. The heaviest filter here — thirteen taps a pixel.',
    name: 'Wash',
    family: 'view',
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * WHAT MAKES A WASH LOOK LIKE A WASH, in the order it matters.
     *
     * 1. THE EDGE IS DARKER THAN THE MIDDLE. Pigment migrates to the rim of a
     *    drying pool and settles there. This is the one effect that reads as
     *    watercolour and nothing else, and it is why the boundary is
     *    DARKENED rather than outlined in ink — a line would be a drawing.
     * 2. COLOUR SPREADS PAST ITS SUBJECT. Eight taps around a small disc, so
     *    a red mug bleeds a little into the table beside it.
     * 3. THE SPREAD IS UNEVEN. A perfectly circular blur reads as a lens
     *    defect; wet paper wanders. A hash-driven offset, constant per small
     *    patch, wobbles where each pixel reaches for its colour. The bleed
     *    stops at 6 texels for a reason that was measured rather than
     *    guessed: at 9 the patches stop reading as wet paper and start
     *    reading as rectangles, because the offset is constant across each
     *    one and a wide enough reach makes that constancy visible.
     * 4. THE PAPER SHOWS. Grain multiplies the result, strongest where the
     *    wash is pale, exactly as it does when the pigment is thin.
     *
     * Thirteen taps a pixel makes this the most expensive filter in the
     * registry, which is a fact worth stating rather than discovering: it is
     * a still-and-preview effect, and a twelve-megapixel save will take
     * noticeably longer than RGB's.
     */
    fragment: HEADER + `const float BLEED = 6.0;
const float WOBBLE = 1.6;
const float RIM = 1.2;
const float EDGE_REFERENCE = 1200.0;
const float POOL_BANDS = 8.0;
const float PAPER_GRAIN = 0.13;
const float LIFT = 1.06;

void main() {
  // Where this pixel reaches for its colour, nudged by a value that is
  // constant across a small patch — wet paper does not wander per pixel.
  vec2 patch = floor(vUv / max(uTexel, vec2(1e-6)) / 14.0);
  vec2 drift = vec2(hash(patch) - 0.5, hash(patch + 7.31) - 0.5) * WOBBLE;
  vec2 at = vUv + drift * uTexel * BLEED;

  vec2 r = uTexel * BLEED;
  vec3 pool = texture2D(uFrame, at).rgb * 2.0;
  pool += texture2D(uFrame, at + vec2( r.x, 0.0)).rgb;
  pool += texture2D(uFrame, at + vec2(-r.x, 0.0)).rgb;
  pool += texture2D(uFrame, at + vec2(0.0,  r.y)).rgb;
  pool += texture2D(uFrame, at + vec2(0.0, -r.y)).rgb;
  pool += texture2D(uFrame, at + r * 0.7).rgb;
  pool += texture2D(uFrame, at - r * 0.7).rgb;
  pool += texture2D(uFrame, at + vec2(r.x, -r.y) * 0.7).rgb;
  pool += texture2D(uFrame, at + vec2(-r.x, r.y) * 0.7).rgb;
  pool = clamp(pool / 10.0 * LIFT, 0.0, 1.0);

  // A WASH DRIES FLAT. Blur alone gave a slightly soft photograph and not a
  // painting — measured, the rim contrast was +0.068, which is nothing. The
  // pools are banded like Cel's tone, by VALUE so the hue is untouched, and
  // that plus a stronger rim brings it to +0.211: pigment pooling you can
  // actually see. Banding after the blur rather than before is what keeps
  // the steps as soft-edged shapes instead of posterised noise.
  float pooled = max(luma(pool), 0.02);
  float flatten = floor(pow(clamp(pooled, 0.0, 1.0), 0.75) * POOL_BANDS + 0.5) / POOL_BANDS;
  pool = clamp(pool * (flatten / pooled), 0.0, 1.0);

  // Pigment gathering at the rim of the pool.
  float rim = clamp(sobelLuma(vUv, frameStep(EDGE_REFERENCE)) * RIM, 0.0, 0.75);
  vec3 washed = pool * (1.0 - rim);

  // Paper, strongest where the wash is thin.
  float grain = hash(floor(vUv / max(uTexel, vec2(1e-6)) * 0.6));
  float thin = 1.0 - clamp(luma(washed), 0.0, 1.0);
  washed *= 1.0 - PAPER_GRAIN * grain * (0.35 + 0.65 * thin);
  gl_FragColor = vec4(present(clamp(washed, 0.0, 1.0), vUv), 1.0);
}`
  },
  {
    id: 'amplify',
    note: 'Movement too small to see, multiplied. Two exponential averages of each pixel — one fast, one slow — and their difference is a band-pass in time; what survives is motion in between, added back twelve times over. It amplifies NOISE as readily as motion, because both live in that band, and it magnifies intensity change, so a flat wall that moves shows nothing while its edge shows a lot.',
    name: 'Amplify',
    family: 'motion',
    // NOT temporal in this codebase's sense, which is precise and worth
    // keeping precise: `temporal` means the shader reads uPrevious, the frame
    // before. Amplify never looks at the previous frame — it looks at its own
    // two running averages, which is what `state` expresses. The registry
    // test compares this flag against what the shader actually samples, and
    // it caught the claim before the device did.
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    state: AMPLIFY_STATE,
    /*
     * THREE LIMITS, carried over from V1 because they show up immediately if
     * ignored and are the reason this is honest rather than magic:
     *  - Noise is amplified as readily as motion; both live in the band.
     *  - It magnifies INTENSITY change, which corresponds to movement only
     *    where there is a gradient for movement to change.
     *  - Large motion breaks the linear assumption and produces ghosting
     *    rather than a bigger version of the truth.
     *
     * THE BAND IS AT ANALYSIS RESOLUTION, like every state pass here, while
     * the scene under it is full size. That is the same trade Speed and
     * Trails make and it is invisible at the gain this uses.
     *
     * V1 rendered grey; this keeps the picture's colour and adds the band to
     * all three channels, which changes nothing about what is measured.
     */
    fragment: HEADER + `const float GAIN = 12.0;

void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  vec4 held = texture2D(uState, vUv);
  float band = held.r - held.g;
  gl_FragColor = vec4(present(clamp(scene + band * GAIN, 0.0, 1.0), vUv), 1.0);
}`
  },
  {
    id: 'flow',
    note: 'Which way things are moving: hue is the direction, brightness is the speed. This is NORMAL FLOW — the component of motion along the local gradient — so an edge sliding along its own length reads as still. That is the aperture problem, not a bug, and it is why a moving blank wall shows nothing. Measured at analysis resolution, like Speed.',
    name: 'Flow',
    family: 'motion',
    temporal: true,
    supportsPhoto: true,
    supportsVideo: true,
    /*
     * DIRECTION, WHICH SPEED DOES NOT HAVE. Speed measures how fast; this
     * measures which way, from the gradient constraint
     * v = -It * (Ix, Iy) / (Ix^2 + Iy^2).
     *
     * THE ESTIMATE IS IN A STATE PASS (FLOW_STATE), not here, and that is the
     * whole correctness of it — see the comment there. This pass only turns
     * the stored angle and speed into a colour.
     *
     * WHAT IT CANNOT SEE, said in the note because it looks like a fault:
     * only the component along the gradient is recoverable from one pixel, so
     * a long edge sliding along itself reads as still — the aperture problem,
     * a property of the measurement rather than of this implementation. V1
     * solved it by block matching over a neighbourhood, which a per-pixel
     * fragment shader cannot do.
     */
    state: FLOW_STATE,
    asksChange: true,
    detailFrom: 'g',
    fragment: HEADER + DETAIL + `vec3 hueWheel(float h) {
  vec3 p = abs(fract(vec3(h) + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return clamp(p - 1.0, 0.0, 1.0);
}

void main() {
  vec2 field = texture2D(uState, vUv).rg;
  gl_FragColor = vec4(present(withDetail(hueWheel(field.r) * field.g, field.g), vUv), 1.0);
}`
  },
  {
    id: 'background',
    note: 'What does not belong in this scene. A background is learned over the first couple of seconds and everything close to it is dimmed away, so only what arrived stays lit — including something moving too slowly for frame difference to catch. Stand still long enough and you are absorbed into the background, which is the honest cost of a model that also adapts to changing light.',
    name: 'Background',
    family: 'time',
    // Same distinction as Amplify: the learned background is state, not the
    // previous frame. Not reading uPrevious is the entire point — comparing
    // adjacent frames is what Motion does, and what this exists to avoid.
    temporal: false,
    supportsPhoto: true,
    supportsVideo: true,
    // THE SAME LEARNED BACKGROUND THE novelty LENS CHANNEL USES (Rule 4).
    // A second background model would be a second answer to "what is normally
    // here", and two filters disagreeing about that is exactly the kind of
    // drift the Sobel consolidation was about. NOVELTY_STATE self-primes: it
    // adopts the frame whole while its store is still black, so a genuinely
    // black scene re-primes every frame and costs nothing, having no novelty
    // to report.
    state: NOVELTY_STATE,
    learnsBackground: true,
    /*
     * WHY THIS IS NOT FRAME DIFFERENCE. Motion compares ADJACENT frames, so
     * anything moving slowly almost vanishes — a person creeping, a shadow
     * travelling. Comparing against a learned background makes "not normally
     * here" visible however slowly it arrived.
     *
     * The honest trade, in the note: a slow enough mover is eventually
     * absorbed. A model that never absorbed anything could not follow the
     * light changing either.
     */
    fragment: HEADER + `const float BELONGS = 0.16;

void main() {
  vec3 scene = texture2D(uFrame, vUv).rgb;
  // THE DEPARTURE COMES FROM THE STATE PASS, measured there against a
  // background of the same size. Subtracting the two here looked equivalent
  // and was not: the state lives at analysis resolution and this runs at
  // preview or photo size, so a motionless scene produced a sharp-minus-blur
  // residual — largest at every edge — and the room stayed permanently lit.
  // Distance in colour, not just brightness, because a thing can arrive at
  // the same lightness as the wall behind it and still not belong.
  float lit = smoothstep(0.10, 0.38, texture2D(uState, placed(vUv)).a) * known(vUv);
  gl_FragColor = vec4(present(mix(scene * BELONGS, scene, lit), vUv), 1.0);
}`
  }
];

/**
 * Custom lenses join the SAME registry as data-driven entries (Rule 5): the
 * strip, the capability checks and the renderer read one list. The shell
 * replaces this set whenever the saved lenses or the lens being edited change.
 */
let customFilters: readonly FilterDefinition[] = [];

/**
 * Whether Compare with means anything to a filter: it does only when one of its
 * passes reads the older frame. Asked of the shader rather than of a list, so a
 * lens answers for whatever it was built from.
 */
export function readsOlderFrame(filter: FilterDefinition | null | undefined): boolean {
  if (!filter) return false;
  return [filter.fragment, filter.state ?? '']
    .some((source) => source.slice(SHADER_HEADER.length).includes('uPrevious'));
}

/** Whether what is DRAWN looks at the older picture, and not only its memory. */
export function readsOlderPicture(filter: FilterDefinition): boolean {
  return filter.fragment.slice(SHADER_HEADER.length).includes('uPrevious');
}

export function setCustomFilters(filters: readonly FilterDefinition[]): void {
  customFilters = filters;
}

/**
 * REVERSED RAMPS — a session-only flip, held here and nowhere else.
 *
 * Joshua's ask, after making an inverted rainbow by hand and finding it read
 * better than the forward one: "have an edit to copy or invert colors as a tap
 * that will reverse for that one time use but won't save it."
 *
 * So it lives in memory. It is NOT written to the lens document, not written
 * to localStorage, and not carried across a reload — a saved lens means what
 * its author saved, and a look you are trying out is not an edit you made.
 * "Save as new" is still how a flip becomes permanent.
 *
 * It lives in the REGISTRY rather than in the shell because the strip, the
 * renderer and the capability checks all read this one list (Rule 5). A flip
 * applied anywhere else would be a second opinion about what a filter is.
 */
let reversedIds: ReadonlySet<string> = new Set();

export function setReversedFilters(ids: Iterable<string>): void {
  reversedIds = new Set(ids);
}

export function isReversed(id: string): boolean {
  return reversedIds.has(id);
}

/**
 * Reversing means reading the RAMP the other way, so it is offered only where
 * a ramp is actually read. RGB and Edges paint no ramp at all, and a lens in
 * mask or swap mode keeps the camera's own colours — flipping their stops
 * would change nothing, and a control that does nothing is worse than none.
 */
export function canReverse(filter: FilterDefinition | null): boolean {
  if (!filter || filter.unavailableReason) return false;
  // THE BODY, not the whole shader. SHADER_HEADER declares uRamp for every
  // filter whether it reads one or not, so testing the full text offered a
  // chip on RGB, Edges and every mask lens — all of which would have flipped
  // a ramp nothing samples.
  const body = filter.fragment.slice(filter.fragment.indexOf('void main'));
  return body.includes('uRamp');
}

/** The same 256 texels read back to front; colours untouched, order mirrored. */
function reverseRamp(ramp: Uint8Array): Uint8Array {
  const out = new Uint8Array(ramp.length);
  const texels = ramp.length / 4;
  for (let i = 0; i < texels; i++) {
    const from = (texels - 1 - i) * 4;
    out[i * 4] = ramp[from];
    out[i * 4 + 1] = ramp[from + 1];
    out[i * 4 + 2] = ramp[from + 2];
    out[i * 4 + 3] = ramp[from + 3];
  }
  return out;
}

/**
 * Reversed copies are MEMOISED, keyed by what they were built from.
 *
 * allFilters() runs on every render — filterById goes through it — so without
 * this a 256-texel ramp would be rebuilt for every reversed filter sixty
 * times a second, and thrown away each time. The cache is invalidated by the
 * source's own rampKey, which already moves whenever the ramp changes.
 */
const reversedCache = new Map<string, { from: string; filter: FilterDefinition }>();

function reversedFilter(filter: FilterDefinition): FilterDefinition {
  const from = `${filter.rampKey ?? 'ironbow'}|${filter.revision ?? ''}`;
  const held = reversedCache.get(filter.id);
  if (held && held.from === from) return held.filter;
  const built = buildReversed(filter);
  reversedCache.set(filter.id, { from, filter: built });
  return built;
}

function buildReversed(filter: FilterDefinition): FilterDefinition {
  // A built-in with no ramp of its own is drawn through the Ironbow LUT, so
  // that is the ramp being reversed for it.
  const ramp = reverseRamp(filter.ramp ?? ironbowLut());
  return {
    ...filter,
    ramp,
    // The rampKey is what makes the renderer re-upload; the SHADER is
    // untouched, so the revision (its program cache key) must not move.
    rampKey: `${filter.rampKey ?? 'ironbow'}::reversed`
  };
}

export function allFilters(): readonly FilterDefinition[] {
  const base = [...FILTERS, ...customFilters];
  if (reversedIds.size === 0) return base;
  return base.map((filter) =>
    reversedIds.has(filter.id) && canReverse(filter) ? reversedFilter(filter) : filter);
}

export function filterById(id: string): FilterDefinition | null {
  return allFilters().find((filter) => filter.id === id) ?? null;
}

/**
 * The Ironbow ramp as LUT pixels — built FROM the legacy ramp function, not
 * re-derived (Rule 6). One row of 256 RGBA texels; the shader samples it by
 * luminance.
 */
export function ironbowLut(): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = ironbowColor(i / 255);
    lut[i * 4] = r;
    lut[i * 4 + 1] = g;
    lut[i * 4 + 2] = b;
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

/** Photo output edits, owned here alongside every other fragment shader. */
const ENHANCEMENT_HEADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;
uniform sampler2D uImage;
uniform vec2 uStep;
uniform float uAmount;
uniform float uDetail;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;
/** Small bilateral kernel: RGB distance preserves even equal-brightness color edges. */
export const SMOOTH_FRAGMENT = ENHANCEMENT_HEADER + `
void main() {
  vec3 here = texture2D(uImage, vUv).rgb;
  float sigma = 0.012 + uAmount * 0.08;
  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 offset = vec2(float(x), float(y));
      vec3 neighbour = texture2D(uImage, vUv + uStep * offset).rgb;
      vec3 delta = neighbour - here;
      float weight = exp(-dot(offset, offset) / 3.0 - dot(delta, delta) / (2.0 * sigma * sigma));
      sum += neighbour * weight;
      weights += weight;
    }
  }
  vec3 cleaned = sum / max(weights, 0.0001);
  gl_FragColor = vec4(mix(here, cleaned, uAmount * (1.0 - uDetail)), 1.0);
}`;
/** Fine Gaussian unsharp mask, constrained to the local luminance range.
 * Runs AFTER smoothing and samples its result, never the unfiltered source.
 */
export const SHARP_FRAGMENT = ENHANCEMENT_HEADER + `
void main() {
  vec3 color = texture2D(uImage, vUv).rgb;
  float here = luma(color);
  float sum = 0.0;
  float lo = here, hi = here;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float value = luma(texture2D(uImage, vUv + uStep * vec2(float(x), float(y))).rgb);
      float weight = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0);
      sum += value * weight;
      lo = min(lo, value); hi = max(hi, value);
    }
  }
  float detail = here - sum / 16.0;
  float push = sign(detail) * max(abs(detail) - 0.004, 0.0) * uAmount;
  float target = clamp(here + push, lo, hi);
  float scale = here > 0.0001 ? target / here : 1.0;
  float bright = max(color.r, max(color.g, color.b));
  scale = min(scale, 1.0 / max(bright, 0.0001));
  gl_FragColor = vec4(clamp(color * scale, 0.0, 1.0), 1.0);
}`;
