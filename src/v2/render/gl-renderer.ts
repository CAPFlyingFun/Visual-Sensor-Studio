/**
 * The one renderer — the shared render contract of Rule 4.
 *
 * One WebGL context, one texture upload per camera frame, one program per
 * filter, and every product (preview now; photo on demand; record in
 * Milestone C) is the SAME program drawn at a different target size. The
 * renderer owns no sizes: every draw is told its geometry by the caller, which
 * gets it from the geometry authority.
 *
 * WebGL1 on purpose: every iPhone that runs this app has it, and nothing in
 * Milestone B needs WebGL2. Where even WebGL1 is unavailable the failure is
 * REPORTED — there is no CPU fallback, because a second implementation of the
 * same filters is exactly what Rule 4 exists to prevent.
 */

import { DEFAULT_HIDE, hideStrengths, type HideColour } from '../vision/hide-colour.js';
import { THERMAL_SCALE } from '../vision/thermal-colours.js';
import {
  AVERAGE_FRAGMENT, FILTERS, NIGHT_RECOVERY_FRAGMENT, SMOOTH_FRAGMENT, SHARP_FRAGMENT,
  BRIGHTNESS_FRAGMENT, CELLS_FRAGMENT, LIGHT_FRAGMENT, RANGE_FRAGMENT, SOFT_FRAGMENT, STAMP_FRAGMENT, SPREAD_FRAGMENT, THERMAL_FRAGMENT, WARP_FRAGMENT, filterById, ironbowLut,
  readsOlderPicture, type FilterDefinition
} from '../filters/registry.js';
import { frameAverageWeight as emaWeight } from './frame-average.js';
import { MAX_COMPARE_BACK, gridScale } from './motion-compare.js';
import { normaliseEnhancement, type Enhancement } from './enhancement.js';
import {
  MATCH_SHORT_SIDE, NO_MOVE, cornerTravel, matchPictures, moveToUv, thenMove, undoMove,
  type PictureMove
} from '../vision/picture-match.js';
import { ShapeKeeper, TOO_MUCH, type ShapeReading } from '../vision/shapes.js';
import { GhostKeeper, type GhostReading } from '../vision/ghosts.js';

const VERTEX = `attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  // Flip Y: video frames arrive top-down, GL draws bottom-up.
  vUv = vec2(aPosition.x * 0.5 + 0.5, 0.5 - aPosition.y * 0.5);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

/**
 * OFFSCREEN passes must NOT flip. The frame history and the filter state
 * are textures that the display pass samples with the SAME coordinates as
 * the frame, so they must be stored in the frame's own layout. Writing them
 * through the flipping shader stored them upside-down — and a temporal
 * filter then compared every frame against its own vertical mirror, which
 * reads as a kaleidoscope (Joshua, 2026-09-01: "Motion, Speed and Trails
 * all look the same, like a kaleidoscope"). Same-layout in, same-layout out.
 */
const VERTEX_OFFSCREEN = `attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

/** What the recovery pass was told to do — every number measured, none assumed. */
export interface NightRecovery {
  gain: number;
  lift: number;
  /**
   * Per-channel trim, applied after the curve. Optional so a caller that has
   * not measured one is not forced to invent it; absent means (1,1,1), which
   * the shader treats as an identity.
   */
  balance?: [number, number, number];
}

/**
 * The EMA weight that removes as much noise as a true average of N frames.
 *
 * An EMA's variance is alpha / (2 - alpha) of its input's, so alpha =
 * 2 / (N + 1) is the value at which the two match. The obvious guess, 1/N,
 * would quietly do about twice the smoothing the label on the chip promises.
 * That weight lives in render/frame-average.ts, which owns the ladder; this
 * module imports it rather than restating the arithmetic.
 */


export interface RenderTargetSize {
  width: number;
  height: number;
}

/** One kept frame, and what Steady measured of it while it was the new one. */
interface HistoryFrame {
  texture: WebGLTexture;
  /** Its brightness, small, for matching against later frames. Null: not measured. */
  luma: Float32Array | null;
  /** Where the frame BEFORE it sits under it. Null: unknown, so the chain stops here. */
  step: PictureMove | null;
  /** Where the frame it was itself compared with sits under it, and how far back that was. */
  reach: { back: number; move: PictureMove } | null;
}

/**
 * A frame from before the ones still kept whole: its brightness only, in one
 * channel of a texture shared by four. A quarter of the memory, and brightness
 * is all that "did it look like this before" needs.
 */
interface EarlierFrame { slot: number }

/** Shortest reach at which a thing's echo is far enough behind it to be a second one. */
const ECHO_FROM = 4;

/** What Steady did to the frame just drawn, for the readout. */
export interface SteadyReading {
  /**
   * waiting  no older frame to line up with yet.
   * still    the frames already lined up.
   * matched  the hand's movement was found and cancelled.
   * lost     it could not be found, so the frames are compared as they came.
   */
  verdict: 'waiting' | 'still' | 'matched' | 'lost';
  /** How far the old frame was moved at its furthest corner, in analysis pixels. */
  travel: number;
  /** Time spent measuring, smoothed, in milliseconds. */
  milliseconds: number;
}

/** Where a learned background is anchored, and how to get there from this frame. */
interface Anchor {
  /** The anchored room's brightness, small: what each frame is matched against. */
  luma: Float32Array;
  /** The frame before this one, for the small step between neighbours. */
  last: Float32Array;
  /** Where the room is for the frame just drawn: a spot of it, looked up in the memory. */
  move: PictureMove;
  /** Frames in a row that could not be placed. */
  misses: number;
  /** Frames since `luma` was last read back from what has been learned. */
  age: number;
}

/** Drift past this share of the picture and the memory is moved to where the phone is now. */
const REANCHOR_SHARE = 0.1;
/** Frames in a row that may go unplaced before the room is given up and learned again. */
const MISSES_ALLOWED = 12;
/** The grid Keep Shape labels things on, by its short side. */
const LABEL_SHORT_SIDE = 96;
/** How often the anchor is refreshed from the learned room, in frames. */
const ANCHOR_REFRESH = 10;

export class GlRenderer {
  private gl: WebGLRenderingContext | null = null;
  private programs = new Map<string, WebGLProgram>();
  private frameTexture: WebGLTexture | null = null;
  private rampTexture: WebGLTexture | null = null;
  /**
   * THE FRAMES A MOTION FILTER CAN COMPARE AGAINST, newest first, so entry
   * N-1 is the frame N back. As many are kept as are asked for and no more:
   * one is what it always was, sixteen at analysis size is about 12 MB.
   */
  private history: HistoryFrame[] = [];
  /** Textures from forgotten frames, kept to be written into again. */
  private spareHistory: WebGLTexture[] = [];
  private compareBack = 1;
  private steady = false;
  private detail = false;
  /** Where Detail lights the picture up: [measured, spread], a quarter of the grid. */
  private lightTextures: [WebGLTexture, WebGLTexture] | null = null;
  private lightSize = { width: 0, height: 0 };
  private lightFramebuffer: WebGLFramebuffer | null = null;
  private lightProgram: WebGLProgram | null = null;
  private spreadProgram: WebGLProgram | null = null;
  /** This frame drawn soft at analysis size: Steady's "now", and next frame's history. */
  private softTexture: WebGLTexture | null = null;
  private alignedTexture: WebGLTexture | null = null;
  /** The same for the frame halfway back, which only Blip reads. */
  private alignedMiddle: WebGLTexture | null = null;
  private matchTexture: WebGLTexture | null = null;
  private labelTexture: WebGLTexture | null = null;
  private steadyFramebuffer: WebGLFramebuffer | null = null;
  private anchor: Anchor | null = null;
  /** This frame laid where the learned background is. */
  private anchoredTexture: WebGLTexture | null = null;
  private cellsProgram: WebGLProgram | null = null;
  private readonly shapeKeeper = new ShapeKeeper();
  private shapeTexture: WebGLTexture | null = null;
  private shapes: ShapeReading | null = null;
  /** Frames in a row in which most of the picture did not match the room. */
  private swamped = 0;
  private tick = 0;
  private softProgram: WebGLProgram | null = null;
  private warpProgram: WebGLProgram | null = null;
  private rangeProgram: WebGLProgram | null = null;
  private rangeTexture: WebGLTexture | null = null;
  private steadySize = { width: 0, height: 0 };
  /** What Steady measured of the frame being drawn; null when it did not run for it. */
  private measured: Omit<HistoryFrame, 'texture'> & { luma: Float32Array } | null = null;
  /** Older than `history`, newest first, as many again. See EarlierFrame. */
  private earlier: EarlierFrame[] = [];
  private earlierTextures: WebGLTexture[] = [];
  private earlierSize = { width: 0, height: 0 };
  private earlierSlot = 0;
  private wantsEarlier = false;
  private brightnessProgram: WebGLProgram | null = null;
  private readonly ghostKeeper = new GhostKeeper();
  private ghosts: GhostReading | null = null;
  private piling = false;
  /** Ghost: how many motion-grid squares wide a spot is. 0 for whole shapes. */
  private ghostBlock = 1;
  private hide: HideColour = DEFAULT_HIDE;
  /** Things left where they passed: [shown, spare], and whether there are any. */
  private pileTextures: [WebGLTexture, WebGLTexture] | null = null;
  private stampTexture: WebGLTexture | null = null;
  private stampProgram: WebGLProgram | null = null;
  private piled = false;
  private pileSize = { width: 0, height: 0 };
  private reading: SteadyReading = { verdict: 'waiting', travel: 0, milliseconds: 0 };
  private historyFramebuffer: WebGLFramebuffer | null = null;
  private historySize = { width: 0, height: 0 };
  /**
   * Filter STATE — the accumulation a Speed or Trails filter carries between
   * frames. Two textures ping-pong (read one, write the other) at the bounded
   * analysis size; a filter change clears both, so no filter inherits
   * another's memory.
   */
  private stateTextures: [WebGLTexture, WebGLTexture] | null = null;
  private stateFramebuffer: WebGLFramebuffer | null = null;
  private stateSize = { width: 0, height: 0 };
  private stateRead = 0;
  private stateOwner = '';
  /** Per-filter ramp textures (custom lenses), keyed by filter id; re-uploaded when rampKey changes. */
  private rampTextures = new Map<string, { key: string; texture: WebGLTexture }>();
  /** The frame's hue histogram, uploaded when the shell measures a new one. */
  private histogramTexture: WebGLTexture | null = null;
  private histogramVersion = -1;
  private dominant: [number, number, number] = [0, 0, 0];
  /**
   * FRAME AVERAGING — a running average of the camera's own frames, so every
   * pass sees one steadier picture instead of a fresh roll of sensor noise.
   * Two textures ping-pong (read one, write the other) at the render size.
   * `averaging` is set per render: a still, which asks for none, must sample
   * the camera's real frame rather than the preview's accumulation.
   */
  private averageTextures: [WebGLTexture, WebGLTexture] | null = null;
  private averageFramebuffer: WebGLFramebuffer | null = null;
  private averageProgram: WebGLProgram | null = null;
  private nightRecoveryProgram: WebGLProgram | null = null;
  private averageSize = { width: 0, height: 0 };
  private averageRead = 0;
  private averaging = false;
  private averagePrimed = false;
  /**
   * NIGHT'S OWN ACCUMULATOR — Milestone 1, deliberately separate from the
   * live one above rather than sharing it.
   *
   * The two have incompatible update rhythms: the live accumulator advances
   * on every DISPLAYED frame at a weight that keeps forgetting old content
   * (frame-average.ts's fixed EMA); Night advances per delivered frame at a
   * weight that CONVERGES (vision/night-stack.ts's 1/n). If they shared one
   * pair of textures, whichever one last wrote to it would silently corrupt
   * the other's in-progress picture. Same compiled shader program either
   * way (AVERAGE_FRAGMENT, already verified for live alignment) — two
   * accumulators, not two mechanisms.
   */
  private nightTextures: [WebGLTexture, WebGLTexture] | null = null;
  private nightFramebuffer: WebGLFramebuffer | null = null;
  private nightSize = { width: 0, height: 0 };
  private nightRead = 0;
  private nightPrimed = false;
  /** What the pair was actually allocated as — see allocateNightStack. */
  private nightFormat: 'RGBA8' | 'RGBA16F' = 'RGBA8';
  /** The camera frame's own size, so the aids measure at sensor scale. */
  private frameSize = { width: 0, height: 0 };
  /** Which program key each filter id currently owns, so an edited lens frees its old program. */
  private programKeys = new Map<string, string>();
  private failure = '';
  private smoothProgram: WebGLProgram | null = null;
  private sharpProgram: WebGLProgram | null = null;
  /** Undo thermal colours: the pass, and the texture it swaps the upload with. */
  private thermalProgram: WebGLProgram | null = null;
  private plainTexture: WebGLTexture | null = null;
  private plainFramebuffer: WebGLFramebuffer | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    // A GPU context CAN be taken away — measured on device: a 12 MP filtered
    // recording (render + H.264 encode of 47k macroblocks per frame) put
    // enough memory pressure on WebKit that the context was lost and the
    // viewfinder went permanently black, while the camera itself kept
    // delivering. preventDefault() on the lost event is what makes the
    // browser willing to restore; the restored event rebuilds everything.
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.failure = 'The GPU context was lost — usually memory pressure at very large '
        + 'render sizes. Recovering…';
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.initialize();
    });
    this.initialize();
  }

  /** First-time setup AND post-loss recovery: one path, so they cannot drift. */
  private initialize(): void {
    this.programs.clear();
    this.smoothProgram = null;
    this.sharpProgram = null;
    this.thermalProgram = null;
    this.plainTexture = null;
    this.plainFramebuffer = null;
    const gl = this.canvas.getContext('webgl', {
      // The preview canvas is also read back for photo/record products, and a
      // cleared buffer reads as black without this.
      preserveDrawingBuffer: true,
      antialias: false,
      alpha: false
    });
    if (!gl || gl.isContextLost()) {
      this.gl = null;
      this.failure = 'WebGL is unavailable in this browser, so filters cannot render. '
        + 'The legacy app still works.';
      return;
    }
    this.gl = gl;

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    this.frameTexture = this.makeTexture(gl);
    this.rampTexture = this.makeTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.rampTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, ironbowLut());
    // History and state belong to the old context; forget them so restore
    // reallocates.
    this.history = [];
    this.spareHistory = [];
    this.softTexture = null;
    this.alignedTexture = null;
    this.alignedMiddle = null;
    this.matchTexture = null;
    this.labelTexture = null;
    this.steadyFramebuffer = null;
    this.anchor = null;
    this.anchoredTexture = null;
    this.lightTextures = null;
    this.lightSize = { width: 0, height: 0 };
    this.lightFramebuffer = null;
    this.lightProgram = null;
    this.spreadProgram = null;
    this.cellsProgram = null;
    this.shapeTexture = null;
    this.shapes = null;
    this.shapeKeeper.reset();
    this.softProgram = null;
    this.warpProgram = null;
    this.rangeProgram = null;
    this.rangeTexture = null;
    this.earlier = [];
    this.earlierTextures = [];
    this.earlierSize = { width: 0, height: 0 };
    this.brightnessProgram = null;
    this.pileTextures = null;
    this.stampTexture = null;
    this.stampProgram = null;
    this.piled = false;
    this.ghosts = null;
    this.ghostKeeper.reset();
    this.steadySize = { width: 0, height: 0 };
    this.measured = null;
    this.historyFramebuffer = null;
    this.historySize = { width: 0, height: 0 };
    this.stateTextures = null;
    this.stateFramebuffer = null;
    this.stateSize = { width: 0, height: 0 };
    this.stateOwner = '';
    // A lost context invalidates every GL object, Night's accumulator
    // included — forgotten here so the next capture reallocates rather than
    // reusing texture handles that belonged to a context that no longer
    // exists.
    this.nightTextures = null;
    this.nightFramebuffer = null;
    this.nightSize = { width: 0, height: 0 };
    this.nightPrimed = false;
    // The format is a property of textures that no longer exist. The next
    // capture re-measures it rather than inheriting a claim about a dead
    // context — which, on a device that lost the context to memory pressure,
    // is exactly the claim most likely to be wrong.
    this.nightFormat = 'RGBA8';
    this.rampTextures.clear();
    this.programKeys.clear();
    this.histogramTexture = null;
    this.histogramVersion = -1;
    this.failure = '';
  }

  /** Empty when the renderer works; the honest sentence when it cannot. */
  get unavailableReason(): string {
    return this.failure;
  }

  /**
   * The canvas every product is drawn into. One WebGL context means one
   * canvas: a photo renders here at photo size and is copied out, and the next
   * preview frame simply resizes it back.
   */
  get targetCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /**
   * THE LARGEST EDGE THIS GPU WILL CARRY, measured from the context.
   *
   * A texture wider or taller than MAX_TEXTURE_SIZE is not an error anyone
   * notices: texImage2D does not throw for it, it raises GL_INVALID_VALUE and
   * leaves the texture undefined. So an upload that had already failed used to
   * report success, and everything downstream rendered against nothing —
   * which is not a picture, but is also not a message.
   *
   * Reported here so the shell can keep a picture inside it rather than find
   * out afterwards. 0 means there is no context to ask.
   */
  get maxEdge(): number {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return 0;
    const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    return Number.isFinite(limit) && limit > 0 ? limit : 0;
  }

  /**
   * The frame every pass reads: the camera's, or the running average of the
   * last few. ONE accessor, so the display pass, the state pass and the
   * history copy can never disagree about which picture this frame is —
   * comparing an averaged present against a raw past would read as motion
   * everywhere.
   */
  private get sourceTexture(): WebGLTexture | null {
    return this.averaging && this.averageTextures
      ? this.averageTextures[this.averageRead]
      : this.frameTexture;
  }

  private makeTexture(gl: WebGLRenderingContext): WebGLTexture {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (!texture) throw new Error('could not allocate a texture');
    return texture;
  }

  /**
   * display  the filter's fragment, drawn to the canvas (Y flipped).
   * state    the filter's state pass, drawn to the state texture (no flip).
   * copy     the filter's fragment drawn to a texture (no flip) — used with
   *          RGB to store the frame history in the frame's own layout.
   */
  private program(filter: FilterDefinition, pass: 'display' | 'state' | 'copy' = 'display'): WebGLProgram | null {
    const gl = this.gl;
    if (!gl) return null;
    const base = pass === 'display' ? filter.id : `${filter.id}:${pass}`;
    // A custom lens edited live changes its shader: the revision is part of
    // the key, and the previous revision's program is released.
    const key = filter.revision ? `${base}@${filter.revision}` : base;
    const cached = this.programs.get(key);
    if (cached) return cached;
    const previous = this.programKeys.get(base);
    if (previous && previous !== key) {
      const stale = this.programs.get(previous);
      if (stale) gl.deleteProgram(stale);
      this.programs.delete(previous);
    }
    this.programKeys.set(base, key);
    const source = pass === 'state' ? filter.state : filter.fragment;
    if (!source) return null;

    const compile = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        this.failure = `The ${filter.name} shader failed to compile: `
          + (gl.getShaderInfoLog(shader) ?? 'no reason given');
        return null;
      }
      return shader;
    };

    const vertex = compile(gl.VERTEX_SHADER, pass === 'display' ? VERTEX : VERTEX_OFFSCREEN);
    const fragment = compile(gl.FRAGMENT_SHADER, source);
    if (!vertex || !fragment) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.failure = `The ${filter.name} shader failed to link: `
        + (gl.getProgramInfoLog(program) ?? 'no reason given');
      return null;
    }
    this.programs.set(key, program);
    return program;
  }

  /**
   * Advance a filter's STATE by one frame at the bounded analysis size:
   * read the previous state, the current frame and the previous frame,
   * write the new state. Returns the texture the display pass should
   * sample as uState. A different filter than last time starts from zero.
   */
  private advanceState(
    filter: FilterDefinition, size: RenderTargetSize,
    previous: WebGLTexture | null, middle: WebGLTexture | null, fps: number,
    anchored = false, linedUp = 0
  ): WebGLTexture | null {
    const gl = this.gl;
    if (!gl || !filter.state || size.width <= 0 || size.height <= 0) return null;
    const program = this.program(filter, 'state');
    if (!program) return null;

    if (!this.stateTextures) this.stateTextures = [this.makeTexture(gl), this.makeTexture(gl)];
    if (!this.stateFramebuffer) this.stateFramebuffer = gl.createFramebuffer();
    const resized = this.stateSize.width !== size.width || this.stateSize.height !== size.height;
    if (resized) {
      this.stateSize = { width: size.width, height: size.height };
      for (const texture of this.stateTextures) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size.width, size.height, 0,
          gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.stateFramebuffer);
    if (resized || this.stateOwner !== filter.id) {
      // Fresh memory for a new filter (or a new size): both buffers to zero.
      this.stateOwner = filter.id;
      this.forgetThings();
      for (const texture of this.stateTextures) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
    const read = this.stateTextures[this.stateRead];
    const write = this.stateTextures[1 - this.stateRead];
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, write, 0);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    // Steadied, "now" is the soft copy, because the old frame it is subtracted
    // from is one too: two frames sampled two ways differ where nothing moved.
    gl.bindTexture(gl.TEXTURE_2D, anchored ? this.anchoredTexture
      : this.measured ? this.softTexture : this.sourceTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);
    gl.uniform1f(gl.getUniformLocation(program, 'uAnchored'), anchored ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(program, 'uLinedUp'), linedUp);
    if (filter.remembers) {
      gl.uniform3fv(gl.getUniformLocation(program, 'uBalance'), this.ghosts?.balance ?? [1, 1, 1]);
    }
    gl.uniform1f(gl.getUniformLocation(program, 'uGrid'), gridScale(size));
    this.tick = (this.tick + 1) % 512;
    gl.uniform1f(gl.getUniformLocation(program, 'uTick'), this.tick);
    if (filter.needsShapes) this.bindShapes(program);
    this.bindOlder(program, 'uPrevious', 2, previous);
    if (filter.needsMiddle) this.bindOlder(program, 'uMiddle', 6, middle);
    gl.uniform1f(gl.getUniformLocation(program, 'uFps'), fps);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, read);
    gl.uniform1i(gl.getUniformLocation(program, 'uState'), 3);
    gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / size.width, 1 / size.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.stateRead = 1 - this.stateRead;
    return write;
  }

  /**
   * Advance the running frame average by one camera frame.
   *
   * new = mix(previous average, this frame, weight). One texture's worth of
   * memory holds an average of many frames, which is the whole reason it is
   * an exponential average and not a stack of the last N — a ten-frame stack
   * at record size is ten full-resolution buffers, and this device has
   * already lost a GPU context to memory once.
   *
   * PRIMED, NEVER FADED IN. On the first frame, a resize, or the control
   * being switched on, both buffers are filled with the current frame at full
   * weight. Starting from black would fade the picture up over a third of a
   * second and look like a fault.
   */
  private advanceAverage(
    size: RenderTargetSize, frames: number, align?: [number, number]
  ): void {
    const gl = this.gl;
    this.averaging = false;
    if (!gl || !(frames > 1) || size.width <= 0 || size.height <= 0) return;

    this.averageProgram ??= this.buildProgram(VERTEX_OFFSCREEN, AVERAGE_FRAGMENT);
    const program = this.averageProgram;
    if (!program) return;
    if (!this.averageTextures) this.averageTextures = [this.makeTexture(gl), this.makeTexture(gl)];
    if (!this.averageFramebuffer) this.averageFramebuffer = gl.createFramebuffer();

    // A size change makes the stored average meaningless — it is a picture of
    // a different rectangle — so it is rebuilt from this frame rather than
    // stretched.
    const resized = this.averageSize.width !== size.width
      || this.averageSize.height !== size.height;
    if (resized) {
      this.averageSize = { width: size.width, height: size.height };
      for (const texture of this.averageTextures) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size.width, size.height, 0,
          gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.averageFramebuffer);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);

    // Weight 1 ignores whatever is in the buffer, so priming is the same
    // pass run into both textures rather than a second code path.
    const priming = resized || !this.averagePrimed;
    const passes: Array<{ read: WebGLTexture; write: WebGLTexture; weight: number }> = priming
      ? [
        { read: this.averageTextures[0], write: this.averageTextures[1], weight: 1 },
        { read: this.averageTextures[1], write: this.averageTextures[0], weight: 1 }
      ]
      : [{
        read: this.averageTextures[this.averageRead],
        write: this.averageTextures[1 - this.averageRead],
        weight: emaWeight(frames)
      }];

    for (const pass of passes) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pass.write, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, pass.read);
      gl.uniform1i(gl.getUniformLocation(program, 'uAverage'), 1);
      gl.uniform1f(gl.getUniformLocation(program, 'uWeight'), pass.weight);
      // Priming adopts the frame whole, so it defines the reference the later
      // passes align TO — it must not be offset itself.
      const offset = pass.weight >= 1 ? [0, 0] : align ?? [0, 0];
      gl.uniform2f(gl.getUniformLocation(program, 'uAlign'), offset[0], offset[1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.averageRead = pass.write === this.averageTextures[0] ? 0 : 1;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.averagePrimed = true;
    this.averaging = true;
  }

  /**
   * Fold one candidate frame into Night's OWN accumulator, at an explicit
   * caller-supplied weight — vision/night-stack.ts's 1/n, not the live
   * ladder's fixed EMA. Reads `this.frameTexture`, exactly what the ordinary
   * per-frame preview loop already uploaded a moment earlier — Night does
   * not upload a second time, it just reads what is already current.
   *
   * `restart` re-primes (adopts this frame whole, into both textures) —
   * used for the very first frame of a fresh capture, and again whenever
   * vision/alignment.ts's StackAligner reports the drift left the
   * accumulation behind. Mirrors advanceAverage's own priming branch
   * exactly, because it is the same situation: starting from black would
   * fade the picture in and look like a fault.
   *
   * Returns whether the accumulator now holds something displayable.
   */
  advanceNightStack(
    size: RenderTargetSize, weight: number, align: [number, number], restart: boolean
  ): boolean {
    const gl = this.gl;
    if (!gl || size.width <= 0 || size.height <= 0) return false;

    this.averageProgram ??= this.buildProgram(VERTEX_OFFSCREEN, AVERAGE_FRAGMENT);
    const program = this.averageProgram;
    if (!program) return false;
    if (!this.nightTextures) {
      this.nightTextures = [this.makeTexture(gl), this.makeTexture(gl)];
      // NEAREST, unlike every other texture here, for two reasons that agree.
      // The accumulator is only ever sampled at vUv — exact texel centres, at
      // 1:1 — so LINEAR and NEAREST return the identical value and nothing is
      // given up. (The sub-texel alignment offset is applied to the ARRIVING
      // FRAME, uFrame, which keeps its LINEAR sampling; see AVERAGE_FRAGMENT.)
      // And a half-float texture filtered LINEAR is INCOMPLETE wherever
      // OES_texture_half_float_linear is missing — it samples as pure black,
      // which would look like a broken capture rather than a missing
      // extension. NEAREST removes that dependency entirely.
      for (const texture of this.nightTextures) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      }
    }
    if (!this.nightFramebuffer) this.nightFramebuffer = gl.createFramebuffer();

    // A size change makes the stored stack meaningless — it is a picture of
    // a different rectangle — so it starts over rather than stretching.
    const resized = this.nightSize.width !== size.width || this.nightSize.height !== size.height;
    if (resized) {
      this.nightSize = { width: size.width, height: size.height };
      this.allocateNightStack(gl, size);
      this.nightPrimed = false;
    }
    if (restart) this.nightPrimed = false;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.nightFramebuffer);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);

    const priming = !this.nightPrimed;
    const passes: Array<{ read: WebGLTexture; write: WebGLTexture; weight: number }> = priming
      ? [
        { read: this.nightTextures[0], write: this.nightTextures[1], weight: 1 },
        { read: this.nightTextures[1], write: this.nightTextures[0], weight: 1 }
      ]
      : [{
        read: this.nightTextures[this.nightRead],
        write: this.nightTextures[1 - this.nightRead],
        weight
      }];

    for (const pass of passes) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pass.write, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, pass.read);
      gl.uniform1i(gl.getUniformLocation(program, 'uAverage'), 1);
      gl.uniform1f(gl.getUniformLocation(program, 'uWeight'), pass.weight);
      // Priming defines the reference everything after it aligns TO, so it
      // must not be offset itself — same reasoning as advanceAverage.
      const offset = pass.weight >= 1 ? [0, 0] : align;
      gl.uniform2f(gl.getUniformLocation(program, 'uAlign'), offset[0], offset[1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.nightRead = pass.write === this.nightTextures[0] ? 0 : 1;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.nightPrimed = true;
    return true;
  }

  /**
   * Allocate Night's ping-pong pair at the most precision this device will
   * actually RENDER TO, and fall back to RGBA8 when it will not.
   *
   * WHY THIS IS NOT A DETAIL. An 8-bit accumulator stores 256 values per
   * channel, and every blend rounds to the nearest one. Since the blend
   * weight is 1/n (night-stack.ts), the stored value only moves at all when
   * the arriving frame differs from the accumulation by more than n × 0.5/255
   * — at 15 frames, by more than seven 8-bit steps. In a near-black room the
   * whole scene sits at two or three steps and consecutive frames differ by
   * about one, so from the THIRD frame onward the blend rounds to the value
   * already stored and the rest of the capture writes back what it held. The
   * mean such a scene converges to lies BETWEEN two 8-bit steps — which is
   * precisely the information stacking exists to recover, and precisely what
   * this storage cannot represent. A storage problem, not an algorithm one;
   * the arithmetic is pinned in tests/v2-night-stack.test.mjs. Half-float's precision is RELATIVE, so it keeps roughly
   * a thousandth of the value wherever the value happens to sit — which is
   * exactly what a dark stack needs, since its whole signal lives near zero.
   *
   * VERIFIED, NOT ASSUMED. The extension strings are necessary but not
   * sufficient: an implementation may expose OES_texture_half_float and still
   * refuse to render to it. So the pair is allocated, attached, and the
   * framebuffer's completeness is CHECKED — and the GL error queue is drained
   * first and read after, because a full-size pair is a large request and
   * OUT_OF_MEMORY is reported there rather than thrown. Anything short of a
   * complete framebuffer falls back to the RGBA8 the accumulator has always
   * used: worse, but working, and the readout says which one it got.
   */
  private allocateNightStack(gl: WebGLRenderingContext, size: RenderTargetSize): void {
    const textures = this.nightTextures;
    const framebuffer = this.nightFramebuffer;
    if (!textures || !framebuffer) return;

    const attempt = (type: number): boolean => {
      // Drain first: an error left by earlier work is not evidence about THIS
      // allocation, and reading a stale one would reject a format that works.
      while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
      for (const texture of textures) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size.width, size.height, 0, gl.RGBA, type, null);
      }
      if (gl.getError() !== gl.NO_ERROR) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, textures[0], 0);
      const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return complete;
    };

    const half = gl.getExtension('OES_texture_half_float') as { HALF_FLOAT_OES: number } | null;
    const renderable = gl.getExtension('EXT_color_buffer_half_float');
    if (half && renderable && attempt(half.HALF_FLOAT_OES)) {
      this.nightFormat = 'RGBA16F';
      return;
    }
    attempt(gl.UNSIGNED_BYTE);
    this.nightFormat = 'RGBA8';
  }

  /**
   * Which format Night's accumulator actually GOT — measured at allocation,
   * never predicted from an extension string. Empty until one is allocated.
   */
  nightAccumulatorFormat(): string {
    return this.nightTextures ? this.nightFormat : '';
  }

  /**
   * Show the current Night accumulator in the viewer — "keep the result in
   * the viewer after completion so I can inspect it" (Joshua, 2026-09-03).
   *
   * Deliberately the plain RGB filter's own compiled program, run once
   * against Night's texture instead of the camera's: no lens, no brightness
   * curve, nothing this milestone was told not to apply yet — RGB's whole
   * fragment body is one texture read, so reusing it here is the identity
   * draw, not a filter choice. uZebra/uPeak are forced to 0 explicitly:
   * that program object is the SAME one the live preview already uses, so
   * without this a zebra or peaking aid left on from a moment ago would
   * still be sitting in this program's uniform state and bake itself into
   * what is supposed to be an unfiltered diagnostic view.
   */
  renderNightResult(target: RenderTargetSize, recovery?: NightRecovery): boolean {
    const gl = this.gl;
    if (!gl || gl.isContextLost() || !this.nightPrimed || !this.nightTextures) return false;
    // WITH a recovery, the stack goes through the lift it measured for
    // itself; WITHOUT one, through plain RGB — which is how the raw stack is
    // drawn in order to be measured in the first place. Same texture, same
    // target size; only the program differs.
    let program: WebGLProgram | null;
    if (recovery) {
      this.nightRecoveryProgram ??= this.buildProgram(VERTEX, NIGHT_RECOVERY_FRAGMENT);
      program = this.nightRecoveryProgram;
    } else {
      const rgb = filterById('rgb');
      if (!rgb) return false;
      program = this.program(rgb);
    }
    if (!program) return false;

    if (this.canvas.width !== target.width) this.canvas.width = target.width;
    if (this.canvas.height !== target.height) this.canvas.height = target.height;
    gl.viewport(0, 0, target.width, target.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.nightTextures[this.nightRead]);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);
    if (recovery) {
      gl.uniform1f(gl.getUniformLocation(program, 'uGain'), recovery.gain);
      gl.uniform1f(gl.getUniformLocation(program, 'uLift'), recovery.lift);
      // ALWAYS SET, never left to whatever the last draw put there. This
      // program object outlives a capture, so an unset uniform would carry a
      // previous stack's colour trim into this one — the same trap uZebra
      // and uPeak are forced to zero for a few lines below.
      const balance = recovery.balance ?? [1, 1, 1];
      gl.uniform3f(gl.getUniformLocation(program, 'uBalance'),
        balance[0], balance[1], balance[2]);
    } else {
      gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / target.width, 1 / target.height);
      // The aids are forced off: a zebra stripe or a peaking edge is a
      // VIEWING aid and must never reach a measurement or a file.
      gl.uniform1f(gl.getUniformLocation(program, 'uZebra'), 0);
      gl.uniform1f(gl.getUniformLocation(program, 'uPeak'), 0);
      // Night's own passes are an accumulation, not a picture yet; sharpening
      // a partial stack would sharpen its noise and then average the result.
      gl.uniform1f(gl.getUniformLocation(program, 'uClarity'), 0);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  }

  /** Compile and link one offscreen program; renderer machinery, not a filter. */
  private buildProgram(vertexSource: string, fragmentSource: string): WebGLProgram | null {
    const gl = this.gl;
    if (!gl) return null;
    const compile = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        this.failure = 'The render-pass shader failed to compile: '
          + (gl.getShaderInfoLog(shader) ?? 'no reason given');
        return null;
      }
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
    if (!vertex || !fragment) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.failure = 'The render-pass shader failed to link: '
        + (gl.getProgramInfoLog(program) ?? 'no reason given');
      return null;
    }
    return program;
  }

  /** One upload per camera frame; every product of that frame reuses it. */
  /**
   * The same upload, for a STILL that came from a file rather than the camera.
   *
   * A separate entry point rather than a widened uploadFrame, because the two
   * have different emptiness tests — a video reports videoWidth 0 until it has
   * decoded something, an image reports naturalWidth 0 until it has loaded —
   * and conflating them would let one's "not ready yet" pass as the other's.
   * Everything downstream is identical: the same texture, so the same one
   * program per filter draws it (Rule 4). There is no import-only filter path.
   */
  uploadStill(image: HTMLImageElement | HTMLCanvasElement, undoThermal = false): boolean {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return false;
    const width = image instanceof HTMLCanvasElement ? image.width : image.naturalWidth;
    const height = image instanceof HTMLCanvasElement ? image.height : image.naturalHeight;
    if (width === 0 || height === 0) return false;
    // REFUSED RATHER THAN REPORTED AS DONE. Past MAX_TEXTURE_SIZE the upload
    // silently does nothing, so saying so is the whole difference between a
    // picture that cannot be shown and a picture that is shown as black.
    const limit = this.maxEdge;
    if (limit > 0 && (width > limit || height > limit)) return false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.frameSize = { width, height };
    } catch {
      return false;
    }
    return !undoThermal || this.undoThermalColours();
  }

  /**
   * The same upload, for a frame HELD from the camera — the negative the
   * review step keeps after the shutter so the shot can be looked at, and
   * changed, without asking the camera for it again.
   *
   * A third entry point for the same reason the second one exists: the
   * emptiness tests differ. An ImageBitmap reports width 0 only once it has
   * been closed, and closing it is exactly what the review does when the
   * shot is let go — so this is the one source that can go empty UNDER the
   * caller rather than before it.
   */
  /**
   * A frame the shell is holding: the bitmap a shutter kept, or — for an
   * import — the opened picture itself, which it already has and which there
   * is no reason to duplicate. All three are texImage2D sources.
   */
  uploadHeld(frame: ImageBitmap | HTMLImageElement | HTMLCanvasElement): boolean {
    const gl = this.gl;
    const width = frame instanceof HTMLImageElement ? frame.naturalWidth : frame.width;
    const height = frame instanceof HTMLImageElement ? frame.naturalHeight : frame.height;
    if (!gl || gl.isContextLost() || width === 0) return false;
    const limit = this.maxEdge;
    if (limit > 0 && (width > limit || height > limit)) return false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      this.frameSize = { width, height };
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Put the picture just uploaded back from a thermal app's colours to plain
   * light and dark. Done to the UPLOAD, not in a filter, so that every filter,
   * the history and the saved file all start from the same plain picture.
   */
  private undoThermalColours(): boolean {
    const gl = this.gl;
    if (!gl || !this.frameTexture) return false;
    this.thermalProgram ??= this.buildProgram(VERTEX_OFFSCREEN, THERMAL_FRAGMENT);
    const program = this.thermalProgram;
    if (!program) return false;
    const { width, height } = this.frameSize;
    this.plainTexture ??= this.makeTexture(gl);
    this.plainFramebuffer ??= gl.createFramebuffer();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.plainTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.plainFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.plainTexture, 0);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);
    gl.uniform3fv(gl.getUniformLocation(program, 'uScale'), THERMAL_SCALE.flat().map((v) => v / 255));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    [this.frameTexture, this.plainTexture] = [this.plainTexture, this.frameTexture];
    return true;
  }

  uploadFrame(video: HTMLVideoElement, undoThermal = false): boolean {
    const gl = this.gl;
    if (!gl || gl.isContextLost() || video.videoWidth === 0) return false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      this.frameSize = { width: video.videoWidth, height: video.videoHeight };
    } catch {
      // A mid-switch video element can briefly refuse; the next frame recovers.
      return false;
    }
    return !undoThermal || this.undoThermalColours();
  }

  /**
   * Draw one filter at one explicit size. The size comes from the geometry
   * authority via the caller — passing it here is what keeps the renderer
   * from owning a resolution opinion of its own.
   */
  render(
    filterId: string,
    target: RenderTargetSize,
    stateSize?: RenderTargetSize,
    extras: {
      fps?: number;
      /** When this frame was, in milliseconds, for measuring speed. Defaults to now. */
      time?: number;
      histogram?: { bins: Uint8Array; dominant: [number, number, number]; version: number };
      /** The frame's measured [min, max] luma, 0..1 — relief's stretch. */
      lumaRange?: [number, number];
      /** The frame's modal luma, 0..1 — see uBackground in SHADER_HEADER. */
      background?: number;
      /**
       * AUTO-LEVELS: the frame's measured black and white points, and how
       * far to go towards filling the range with them. An EDIT, so every
       * path passes it and a photograph carries what the viewfinder showed.
       *
       * Honoured ONLY for a filter whose output is the frame's tone. The
       * points describe the CAMERA's picture; applying them to a palette
       * mapping would be correcting one picture by another's numbers.
       */
      levels?: { black: number; white: number; amount: number };
      /**
       * CLARITY — an unsharp mask, 0..1, with the noise floor it ignores
       * below. Unlike the aids this is an EDIT and every path passes it, so a
       * photograph carries exactly what the viewfinder showed.
       */
      clarity?: { amount: number; floor: number };
      /** Optional still edit on the completed filter output. */
      enhancement?: Enhancement;
      /** Frames to average together — see render/frame-average.ts. 1 = none. */
      frames?: number;
      /**
       * Where the scene has drifted to since the accumulation began, in UV.
       * Each arriving frame is sampled at this offset so it lands back on the
       * accumulation instead of smearing across it.
       */
      align?: [number, number];
      /** Throw the accumulation away and start again from this frame. */
      restartAverage?: boolean;
      /**
       * VIEWING AIDS, thresholds from render/overlays.ts. 0 is off, and off
       * is what the photo and recording paths pass: an aid must never reach a
       * file. Only the preview asks for them.
       */
      aids?: { zebra?: number; peaking?: number };
    } = {}
  ): boolean {
    const gl = this.gl;
    const filter = filterById(filterId);
    if (!gl || gl.isContextLost() || !filter || filter.unavailableReason) return false;
    const program = this.program(filter);
    if (!program) return false;
    // The average advances BEFORE the state pass, because a filter's memory
    // must be built from the same picture its live frame is.
    if (extras.restartAverage) this.averagePrimed = false;
    this.advanceAverage(target, extras.frames ?? 1, extras.align);
    // A stateful filter advances its memory first, at the ANALYSIS size the
    // caller resolves — the display pass then reads it, whatever its own size.
    const { previous, middle, range: older, ranged } = this.prepareComparison(filter, stateSize ?? this.historySize);
    const anchored = this.steady && filter.learnsBackground && stateSize
      ? this.holdStill(filter, stateSize) : 'free';
    // A frame that could not be placed is shown, and teaches the memory nothing.
    const state = filter.state && stateSize && anchored !== 'unplaced'
      ? this.advanceState(filter, stateSize, older ?? previous, middle, extras.fps ?? 0,
        anchored === 'held', older ? ranged : 0)
      : filter.state && stateSize && this.stateTextures ? this.stateTextures[this.stateRead] : null;
    if (this.detail && filter.detailFrom && state && stateSize) {
      this.spreadLight(state, filter.detailFrom, filter.detailGain ?? 1, stateSize);
    }
    if (filter.learnsBackground && stateSize && !(filter.remembers && anchored === 'unplaced')) {
      this.afterLearning(filter, stateSize, extras.time ?? performance.now(), anchored === 'held');
    }

    if (this.canvas.width !== target.width) this.canvas.width = target.width;
    if (this.canvas.height !== target.height) this.canvas.height = target.height;
    gl.viewport(0, 0, target.width, target.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.rampFor(filter));
    gl.uniform1i(gl.getUniformLocation(program, 'uRamp'), 1);
    if (filter.needsShapes) this.bindShapes(program);
    if (filter.hidesColour) {
      const { reach, keep } = hideStrengths(this.hide);
      const part = (from: number): number => parseInt(this.hide.colour.slice(from, from + 2), 16) / 255;
      gl.uniform3f(gl.getUniformLocation(program, 'uHide'), part(1), part(3), part(5));
      gl.uniform1f(gl.getUniformLocation(program, 'uHideReach'), reach);
      gl.uniform1f(gl.getUniformLocation(program, 'uHideKeep'), keep);
    }
    if (filter.remembers) {
      const pile = this.piled && this.ghosts && !this.ghosts.elsewhere && this.pileTextures ? this.pileTextures[0] : null;
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, pile ?? this.sourceTexture);
      gl.uniform1i(gl.getUniformLocation(program, 'uPile'), 6);
      gl.uniform1f(gl.getUniformLocation(program, 'uPiled'), pile ? 1 : 0);
      gl.uniform1f(gl.getUniformLocation(program, 'uBlock'), this.ghostBlock);
      gl.uniform2f(gl.getUniformLocation(program, 'uSquares'), Math.max(1, stateSize?.width ?? 1), Math.max(1, stateSize?.height ?? 1));
      gl.uniform3fv(gl.getUniformLocation(program, 'uBalance'), this.ghosts?.balance ?? [1, 1, 1]);
    }
    // Where the learned room is under this frame; the same spot for everyone else.
    const held = filter.learnsBackground && this.steady && this.anchor ? this.anchor.move : NO_MOVE;
    const small = this.matchSize(stateSize ?? this.steadySize);
    const [scale, turn, across, down] = moveToUv(held, small.width, small.height);
    gl.uniform4f(gl.getUniformLocation(program, 'uPlace'), scale, turn, across, down);
    gl.uniform1f(gl.getUniformLocation(program, 'uPlaceAspect'), small.width / small.height);
    this.bindOlder(program, 'uPrevious', 2, previous);
    gl.uniform1f(gl.getUniformLocation(program, 'uBack'), this.framesCompared);
    if (state) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, state);
      gl.uniform1i(gl.getUniformLocation(program, 'uState'), 3);
    }
    gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / target.width, 1 / target.height);
    // The aids sample the CAMERA frame, so their texel is the frame's, not
    // the target's: peaking must find the same edges whatever size this is
    // being drawn at, or the preview and a still would disagree about focus.
    const frame = this.frameSize.width > 0 ? this.frameSize : target;
    gl.uniform2f(gl.getUniformLocation(program, 'uAidTexel'),
      1 / frame.width, 1 / frame.height);
    gl.uniform1f(gl.getUniformLocation(program, 'uBackground'), extras.background ?? 0);
    // THE GATE, and it lives here so no shader has to remember it. A filter
    // that does not pass the frame's tone through gets an amount of zero,
    // whatever the caller asked for.
    const levels = filter.toneIsFrame ? extras.levels : undefined;
    gl.uniform2f(gl.getUniformLocation(program, 'uLevels'),
      levels?.black ?? 0, levels?.white ?? 1);
    gl.uniform1f(gl.getUniformLocation(program, 'uLevelsAmount'), levels?.amount ?? 0);
    gl.uniform1f(gl.getUniformLocation(program, 'uClarity'), extras.enhancement ? 0 : extras.clarity?.amount ?? 0);
    gl.uniform1f(gl.getUniformLocation(program, 'uClarityFloor'), extras.clarity?.floor ?? 0);
    const range = extras.lumaRange ?? [0, 1];
    gl.uniform2f(gl.getUniformLocation(program, 'uLumaRange'), range[0], range[1]);
    gl.uniform1f(gl.getUniformLocation(program, 'uZebra'), extras.aids?.zebra ?? 0);
    gl.uniform1f(gl.getUniformLocation(program, 'uPeak'), extras.aids?.peaking ?? 0);
    // Unit conversions a lens may need: a missing location is simply ignored.
    gl.uniform1f(gl.getUniformLocation(program, 'uFps'), extras.fps ?? 0);
    // In pixels of the grid speeds are stated on, whatever grid was measured on.
    gl.uniform1f(gl.getUniformLocation(program, 'uAnalysisWidth'),
      stateSize ? stateSize.width / gridScale(stateSize) : 0);
    const lit = this.detail && filter.detailFrom && this.lightTextures;
    gl.uniform1f(gl.getUniformLocation(program, 'uDetail'), lit ? 1 : 0);
    if (lit) {
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, lit[1]);
      gl.uniform1i(gl.getUniformLocation(program, 'uLight'), 7);
    }
    // The frame's colour census. Always bound, so a photo taken between
    // measurements uses the last real one rather than an empty texture.
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.histogramFor(extras.histogram));
    gl.uniform1i(gl.getUniformLocation(program, 'uHistogram'), 4);
    gl.uniform3f(gl.getUniformLocation(program, 'uDominant'),
      this.dominant[0], this.dominant[1], this.dominant[2]);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return extras.enhancement ? this.enhanceOutput(extras.enhancement, target) : true;
  }

  /** One temporary RGB texture, reused by both passes and released immediately.
   * copyTexImage reads the current framebuffer, so edits follow ANY filter.
   * Off creates neither a texture nor a GPU pass. Programs survive between edits.
   */
  private enhanceOutput(value: Enhancement, target: RenderTargetSize): boolean {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return false;
    const edit = normaliseEnhancement(value);
    const smoothing = edit.smoothing > 0 && edit.detail < 1;
    if (!smoothing && edit.sharpness <= 0) return true;
    if (smoothing) this.smoothProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SMOOTH_FRAGMENT);
    if (edit.sharpness > 0) this.sharpProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SHARP_FRAGMENT);
    if ((smoothing && !this.smoothProgram) || (edit.sharpness > 0 && !this.sharpProgram)) return false;
    gl.activeTexture(gl.TEXTURE0);
    let texture: WebGLTexture | null = null;
    try {
      texture = this.makeTexture(gl);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      let copied = false;
      const pass = (program: WebGLProgram, amount: number, reference: number): boolean => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (!copied) {
          gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, 0, 0, target.width, target.height, 0);
          copied = true;
        } else {
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, target.width, target.height);
        }
        if (gl.getError() !== gl.NO_ERROR) {
          this.failure = 'Photo enhancement could not allocate its full-size GPU texture. Try Off.';
          return false;
        }
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'uImage'), 0);
        const frame = this.frameSize.width > 0 ? this.frameSize : target;
        const radius = Math.max(1, frame.width / reference);
        gl.uniform2f(gl.getUniformLocation(program, 'uStep'), radius / frame.width, radius / frame.height);
        gl.uniform1f(gl.getUniformLocation(program, 'uAmount'), amount);
        gl.uniform1f(gl.getUniformLocation(program, 'uDetail'), edit.detail);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return !gl.isContextLost();
      };
      if (smoothing && !pass(this.smoothProgram!, edit.smoothing, 1800)) return false;
      if (edit.sharpness > 0 && !pass(this.sharpProgram!, edit.sharpness, 2400)) return false;
      return true;
    } catch {
      this.failure = 'Photo enhancement could not allocate its full-size GPU texture. Try Off.';
      return false;
    } finally {
      if (texture) gl.deleteTexture(texture);
    }
  }

  /**
   * The histogram texture, uploaded only when the shell reports a NEW
   * measurement. Until one arrives every hue reads equally common, so a
   * rarity lens says "nothing unusual" while it waits instead of declaring
   * the whole picture rare.
   */
  private histogramFor(
    measurement?: { bins: Uint8Array; dominant: [number, number, number]; version: number }
  ): WebGLTexture | null {
    const gl = this.gl;
    if (!gl) return null;
    if (!this.histogramTexture) {
      this.histogramTexture = this.makeTexture(gl);
      const blank = new Uint8Array(64 * 4).fill(255);
      gl.bindTexture(gl.TEXTURE_2D, this.histogramTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, blank);
    }
    if (measurement && measurement.version !== this.histogramVersion) {
      this.histogramVersion = measurement.version;
      this.dominant = measurement.dominant;
      const texels = new Uint8Array(measurement.bins.length * 4);
      for (let i = 0; i < measurement.bins.length; i++) {
        texels[i * 4] = measurement.bins[i];
        texels[i * 4 + 3] = 255;
      }
      gl.bindTexture(gl.TEXTURE_2D, this.histogramTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, measurement.bins.length, 1, 0,
        gl.RGBA, gl.UNSIGNED_BYTE, texels);
    }
    return this.histogramTexture;
  }

  /** The filter's own ramp texture, uploaded when its rampKey changes; else the Ironbow ramp. */
  private rampFor(filter: FilterDefinition): WebGLTexture | null {
    const gl = this.gl;
    if (!gl || !filter.ramp) return this.rampTexture;
    const key = filter.rampKey ?? '';
    const held = this.rampTextures.get(filter.id);
    if (held && held.key === key) return held.texture;
    const texture = held?.texture ?? this.makeTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, filter.ramp);
    this.rampTextures.set(filter.id, { key, texture });
    return texture;
  }

  /**
   * How far back motion filters compare, and whether the old frame is lined up
   * with the new one first. Set before render(); render/motion-compare.ts owns
   * the choices and vision/picture-match.ts the lining up.
   */
  setComparison(back: number, steady: boolean): void {
    const wanted = Math.min(MAX_COMPARE_BACK, Math.max(1, Math.round(back)));
    // Soft and plain copies of a frame are not comparable with each other, so
    // the frames kept one way are no use the other way.
    if (steady !== this.steady) this.startOver();
    if (wanted !== this.compareBack) this.earlier = [];
    this.compareBack = wanted;
    this.steady = steady;
    const gl = this.gl;
    while (this.history.length > wanted) this.spareHistory.push(this.history.pop()!.texture);
    while (gl && this.history.length + this.spareHistory.length > wanted) {
      const extra = this.spareHistory.pop();
      if (!extra) break;
      gl.deleteTexture(extra);
    }
  }

  /** Turn a motion filter's map into the light Detail shows the picture by. */
  private spreadLight(
    state: WebGLTexture, channel: 'r' | 'g', gain: number, size: RenderTargetSize
  ): void {
    const gl = this.gl;
    if (!gl) return;
    this.lightProgram ??= this.buildProgram(VERTEX_OFFSCREEN, LIGHT_FRAGMENT);
    this.spreadProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SPREAD_FRAGMENT);
    if (!this.lightProgram || !this.spreadProgram) return;
    const width = Math.max(1, Math.round(size.width / 4));
    const height = Math.max(1, Math.round(size.height / 4));
    gl.activeTexture(gl.TEXTURE5);
    this.lightFramebuffer ??= gl.createFramebuffer();
    if (!this.lightTextures || this.lightSize.width !== width || this.lightSize.height !== height) {
      for (const texture of this.lightTextures ?? []) gl.deleteTexture(texture);
      this.lightTextures = [this.emptyTexture(gl, width, height), this.emptyTexture(gl, width, height)];
      this.lightSize = { width, height };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.lightFramebuffer);
    gl.viewport(0, 0, width, height);
    const draw = (program: WebGLProgram, from: WebGLTexture, to: WebGLTexture): void => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, to, 0);
      gl.useProgram(program);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 5);
      gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / width, 1 / height);
      gl.uniform4f(gl.getUniformLocation(program, 'uChannel'),
        channel === 'r' ? gain : 0, channel === 'g' ? gain : 0, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    draw(this.lightProgram, state, this.lightTextures[0]);
    draw(this.spreadProgram, this.lightTextures[0], this.lightTextures[1]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Show the camera's own picture where a motion filter finds movement. */
  setDetail(on: boolean): void { this.detail = on; }

  /**
   * Drop the kept frames: the next one is not a continuation of them. With one
   * frame kept a stale one was a single wrong flash; with sixteen it would be
   * half a second of comparing against a different camera.
   */
  forgetHistory(): void {
    for (const frame of this.history) this.spareHistory.push(frame.texture);
    this.history = [];
    this.earlier = [];
    this.measured = null;
    this.reading = { verdict: 'waiting', travel: 0, milliseconds: this.reading.milliseconds };
  }

  /**
   * Forget everything a filter remembers, not only the kept frames: another
   * camera, or a clip, is another room.
   */
  startOver(): void {
    this.forgetHistory();
    this.stateOwner = '';
    this.anchor = null;
  }

  /** Forget what is being followed, and the pile: they belong to a memory that is gone. */
  private forgetThings(): void {
    this.shapes = null;
    this.shapeKeeper.reset();
    this.ghosts = null;
    this.ghostKeeper.reset();
    this.piled = false;
  }

  /** Ghost: take the scene as it is now for the one to compare with. */
  remember(): void {
    this.stateOwner = '';
    this.anchor = null;
  }

  /** Ghost: leave each passing thing where it was. Off clears the ones left. */
  setPiling(on: boolean): void {
    if (!on) this.piled = false;
    this.piling = on;
  }

  /** Ghost: how big a spot has to be judged at once. 0 fills whole shapes. */
  /** Hide Color: which colour, how wide and how dark. */
  setHide(hide: HideColour): void { this.hide = hide; }

  setGhostBlock(squares: number): void { this.ghostBlock = squares; }

  /** What Ghost has found, or null when it is not running or has lost its place. */
  get ghostReading(): GhostReading | null { return this.ghosts; }

  /** What Keep Shape is following, or null when it is not running. */
  get shapeReading(): ShapeReading | null { return this.shapes; }

  /** Frames back the last comparison really reached: fewer than asked while they fill up. */
  get framesCompared(): number {
    return Math.max(1, Math.min(this.compareBack, this.history.length));
  }

  get steadyReading(): SteadyReading { return this.reading; }

  /**
   * An older frame for this draw. With nothing to compare against it is this
   * frame itself, which reads as "nothing changed": an unbound texture reads
   * black, and black is "everything changed".
   */
  private bindOlder(
    program: WebGLProgram, name: 'uPrevious' | 'uMiddle', unit: number, older: WebGLTexture | null
  ): void {
    const gl = this.gl;
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, older
      ?? (this.measured ? this.softTexture : this.sourceTexture));
    gl.uniform1i(gl.getUniformLocation(program, name), unit);
  }

  /** The older frames this one is compared against, lined up with it when Steady is on. */
  private prepareComparison(
    filter: FilterDefinition, size: RenderTargetSize
  ): {
    previous: WebGLTexture | null; middle: WebGLTexture | null;
    /** The older frame as RANGE_FRAGMENT made of it, for a state pass that asks how much changed. */
    range: WebGLTexture | null;
    /** What uLinedUp should say of it: 1 lined up, 2 only cleared of echoes. */
    ranged: 0 | 1 | 2;
  } {
    this.measured = null;
    this.wantsEarlier = false;
    if (!filter.temporal) return { previous: null, middle: null, range: null, ranged: 0 };
    const reach = Math.min(this.compareBack, this.history.length);
    const old = this.history[reach - 1];
    const echoes = filter.asksChange === true && this.compareBack >= ECHO_FROM;
    this.wantsEarlier = echoes;
    // Halfway, and never the same frame as either end: until there are two to
    // choose from there is no middle, and nothing to say about one.
    const halfway = (filter.needsMiddle || echoes) && reach >= 2
      ? this.history[(reach >> 1) - 1] : undefined;
    // Twice as far back, and only once that is really how far back it is.
    const twice = echoes && reach === this.compareBack ? this.earlier[this.compareBack - 1] : undefined;
    const asKept = {
      previous: old?.texture ?? null, middle: halfway?.texture ?? null, range: null, ranged: 0 as const
    };
    if (size.width <= 0 || size.height <= 0) return asKept;
    if (!this.steady) {
      if (!old || !halfway || !twice || !this.gl) return asKept;
      this.steadyTextures(this.gl, size);
      const range = this.makeRange(old.texture, NO_MOVE, size, false,
        { since: halfway.texture, sinceMove: NO_MOVE, earlier: twice, earlierMove: NO_MOVE });
      return { ...asKept, range, ranged: range ? 2 : 0 };
    }

    const started = performance.now();
    const small = this.measureFrame(size);
    if (!small) return asKept;
    const { luma, width, height } = small;
    // ONE SMALL STEP, then the long reach. Between neighbouring frames a hand
    // hardly moves, so the step is easy to measure; the steps added up say
    // where the frame sixteen back should be, and that is the starting point
    // for measuring it properly.
    const newest = this.history[0];
    const stepMatch = newest?.luma ? matchPictures(luma, newest.luma, width, height, NO_MOVE) : null;
    const step = stepMatch && stepMatch.verdict !== 'lost' ? stepMatch.measured : null;
    const locate = (back: number): { verdict: SteadyReading['verdict']; move: PictureMove } => {
      const target = this.history[back - 1];
      if (!target) return { verdict: 'waiting', move: NO_MOVE };
      let chain: PictureMove | null = step;
      for (let i = 0; chain && i < back - 1; i++) {
        const next = this.history[i].step;
        chain = next ? thenMove(chain, next) : null;
      }
      const match = back === 1 ? stepMatch
        : target.luma ? matchPictures(luma, target.luma, width, height, chain ?? undefined) : null;
      if (match && match.verdict !== 'lost') return { verdict: match.verdict, move: match.move };
      // The long reach found nothing it could vouch for, but every small step
      // was measured, so where they lead is still an answer.
      return chain ? { verdict: 'matched', move: chain } : { verdict: 'lost', move: NO_MOVE };
    };
    const { verdict, move } = locate(reach);
    const midway = halfway && (filter.needsMiddle || twice) ? locate(reach >> 1) : null;
    // Remembered with the frame, because when it is itself the older one this
    // says where the frame twice as far back is, without measuring again.
    this.measured = {
      luma, step, reach: old && verdict !== 'lost' ? { back: reach, move } : null
    };
    const placed = (
      frame: HistoryFrame | undefined, at: PictureMove, found: string, into: WebGLTexture | null
    ): WebGLTexture | null => {
      if (!frame) return null;
      return found === 'matched'
        ? this.lineUp(frame.texture, at, width, height, size, into) ?? frame.texture : frame.texture;
    };
    if (filter.needsMiddle && midway && !this.alignedMiddle) {
      this.alignedMiddle = this.emptyTexture(this.gl!, size.width, size.height);
    }
    let range: WebGLTexture | null = null;
    if (filter.asksChange && old) {
      const onward = old.reach && old.reach.back === this.compareBack ? old.reach.move : null;
      range = this.makeRange(old.texture, move, size, true,
        twice && halfway && midway && midway.verdict !== 'lost' && verdict !== 'lost' && onward
          ? {
            since: halfway.texture, sinceMove: midway.move,
            earlier: twice, earlierMove: thenMove(move, onward)
          } : null);
    }
    // A lens can ask how much changed in one pass and look at the older picture
    // in the other, so the picture is made too, but only for one that looks.
    const looks = !filter.asksChange || readsOlderPicture(filter);
    const out = {
      previous: looks ? placed(old, move, verdict, this.alignedTexture) : old?.texture ?? null,
      middle: filter.needsMiddle && midway
        ? placed(halfway, midway.move, midway.verdict, this.alignedMiddle) : null,
      range, ranged: range ? 1 as const : 0 as const
    };
    const spent = performance.now() - started;
    const held = this.reading.milliseconds;
    this.reading = {
      verdict,
      travel: cornerTravel(move, width, height) * size.width / width,
      milliseconds: held > 0 ? held + (spent - held) * 0.1 : spent
    };
    return out;
  }

  /** The older frame as a range of what each spot could have been, with echoes taken out. */
  private makeRange(
    old: WebGLTexture, move: PictureMove, size: RenderTargetSize, tolerant: boolean,
    echo: {
      since: WebGLTexture; sinceMove: PictureMove; earlier: EarlierFrame; earlierMove: PictureMove;
    } | null
  ): WebGLTexture | null {
    const gl = this.gl;
    this.rangeProgram ??= this.buildProgram(VERTEX_OFFSCREEN, RANGE_FRAGMENT);
    const program = this.rangeProgram;
    if (!gl || !program || !this.steadyFramebuffer) return null;
    gl.activeTexture(gl.TEXTURE5);
    this.rangeTexture ??= this.emptyTexture(gl, size.width, size.height);
    const small = this.matchSize(size);
    const uniform = (name: string): WebGLUniformLocation | null => gl.getUniformLocation(program, name);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.rangeTexture, 0);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const place = (name: string, at: PictureMove): void => {
      const [scale, turn, across, down] = moveToUv(at, small.width, small.height);
      gl.uniform4f(uniform(name), scale, turn, across, down);
    };
    const bind = (name: string, unit: number, texture: WebGLTexture | null): void => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(uniform(name), unit);
    };
    bind('uFrame', 5, tolerant ? this.softTexture : this.sourceTexture);
    bind('uPrevious', 6, old);
    place('uMove', move);
    gl.uniform2f(uniform('uTexel'), 1 / size.width, 1 / size.height);
    gl.uniform1f(uniform('uAspect'), size.width / size.height);
    gl.uniform1f(uniform('uTolerant'), tolerant ? 1 : 0);
    gl.uniform1f(uniform('uHasEcho'), echo ? 1 : 0);
    // Bound to something either way: a sampler left on the texture being drawn
    // into is an error even when nothing reads it.
    bind('uSince', 1, echo ? echo.since : old);
    bind('uEarlier', 7, echo ? this.earlierTextures[echo.earlier.slot >> 2] : old);
    if (echo) {
      place('uSinceMove', echo.sinceMove);
      place('uEarlierMove', echo.earlierMove);
      const channel = echo.earlier.slot & 3;
      gl.uniform4f(uniform('uEarlierChannel'),
        channel === 0 ? 1 : 0, channel === 1 ? 1 : 0, channel === 2 ? 1 : 0, channel === 3 ? 1 : 0);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.rangeTexture;
  }

  /** Keep the brightness of a frame that is about to be let go. */
  private keepEarlier(gl: WebGLRenderingContext, texture: WebGLTexture, size: RenderTargetSize): void {
    this.brightnessProgram ??= this.buildProgram(VERTEX_OFFSCREEN, BRIGHTNESS_FRAGMENT);
    const program = this.brightnessProgram;
    if (!program) return;
    const wanted = Math.ceil(this.compareBack / 4);
    if (this.earlierSize.width !== size.width || this.earlierSize.height !== size.height
      || this.earlierTextures.length !== wanted) {
      for (const shared of this.earlierTextures) gl.deleteTexture(shared);
      gl.activeTexture(gl.TEXTURE5);
      this.earlierTextures = Array.from({ length: wanted },
        () => this.emptyTexture(gl, size.width, size.height));
      this.earlierSize = { width: size.width, height: size.height };
      this.earlier = [];
      this.earlierSlot = 0;
    }
    const slot = this.earlierSlot % (wanted * 4);
    this.earlierSlot = slot + 1;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.historyFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D,
      this.earlierTextures[slot >> 2], 0);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 5);
    const channel = slot & 3;
    gl.colorMask(channel === 0, channel === 1, channel === 2, channel === 3);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.colorMask(true, true, true, true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.earlier.unshift({ slot });
    if (this.earlier.length > this.compareBack) this.earlier.length = this.compareBack;
  }

  /** Draw this frame soft at analysis size, and read its brightness back small. */
  private measureFrame(
    size: RenderTargetSize
  ): { luma: Float32Array; width: number; height: number } | null {
    const gl = this.gl;
    if (!gl) return null;
    this.softProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SOFT_FRAGMENT);
    const program = this.softProgram;
    if (!program) return null;
    const { width, height } = this.matchSize(size);
    this.steadyTextures(gl, size);
    this.softTexture ??= this.emptyTexture(gl, size.width, size.height);
    const draw = (from: WebGLTexture | null, to: WebGLTexture, w: number, h: number): void => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, to, 0);
      gl.viewport(0, 0, w, h);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / w, 1 / h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFramebuffer);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 5);
    draw(this.sourceTexture, this.softTexture, size.width, size.height);
    draw(this.softTexture, this.matchTexture!, width, height);
    const luma = this.readLuma(gl, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { luma, width, height };
  }

  /** The size pictures are matched at. */
  private matchSize(size: RenderTargetSize): RenderTargetSize {
    return this.shortSideOf(size, MATCH_SHORT_SIDE);
  }

  /** The size things are labelled at: coarser, because it has to be walked cell by cell. */
  private labelSize(size: RenderTargetSize): RenderTargetSize {
    return this.shortSideOf(size, LABEL_SHORT_SIDE);
  }

  private shortSideOf(size: RenderTargetSize, wanted: number): RenderTargetSize {
    const short = Math.min(size.width, size.height);
    const share = short > 0 ? Math.min(1, wanted / short) : 1;
    return {
      width: Math.max(1, Math.round(size.width * share)),
      height: Math.max(1, Math.round(size.height * share))
    };
  }

  /** Everything Steady and Keep Shape draw into, at this size. */
  private steadyTextures(gl: WebGLRenderingContext, size: RenderTargetSize): void {
    gl.activeTexture(gl.TEXTURE5);
    this.steadyFramebuffer ??= gl.createFramebuffer();
    if (this.steadySize.width === size.width && this.steadySize.height === size.height) return;
    this.steadySize = { width: size.width, height: size.height };
    for (const texture of [this.matchTexture, this.labelTexture, this.softTexture, this.alignedTexture,
      this.alignedMiddle, this.anchoredTexture, this.rangeTexture]) {
      if (texture) gl.deleteTexture(texture);
    }
    this.alignedMiddle = null;
    this.anchoredTexture = null;
    this.rangeTexture = null;
    this.anchor = null;
    const small = this.matchSize(size);
    this.matchTexture = this.emptyTexture(gl, small.width, small.height);
    const label = this.labelSize(size);
    this.labelTexture = this.emptyTexture(gl, label.width, label.height);
    this.softTexture = this.emptyTexture(gl, size.width, size.height);
    this.alignedTexture = this.emptyTexture(gl, size.width, size.height);
  }

  /** The bound framebuffer's brightness, 0..1. */
  private readLuma(gl: WebGLRenderingContext, width: number, height: number): Float32Array {
    const bytes = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    const luma = new Float32Array(width * height);
    for (let i = 0; i < luma.length; i++) {
      luma[i] = (bytes[i * 4] * 0.2126 + bytes[i * 4 + 1] * 0.7152 + bytes[i * 4 + 2] * 0.0722) / 255;
    }
    return luma;
  }

  /** Draw a texture into the small one with a box average, leaving it bound to be read. */
  private shrink(
    gl: WebGLRenderingContext, program: WebGLProgram, from: WebGLTexture,
    into: WebGLTexture | null, small: RenderTargetSize
  ): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, into, 0);
    gl.viewport(0, 0, small.width, small.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, from);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 5);
    gl.uniform2f(gl.getUniformLocation(program, 'uTexel'), 1 / small.width, 1 / small.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * STEADY FOR A LEARNED BACKGROUND.
   *
   * The memory is never moved to follow the hand: shifted a fraction of a pixel
   * thirty times a second it would blur itself away within a second or two. It
   * stays put and each new frame is laid onto it, once. Only when the phone has
   * drifted a tenth of the picture is the memory itself moved, a single time.
   *
   * held      this frame is placed; `anchoredTexture` holds it.
   * unplaced  it could not be, so it must not be learned from.
   */
  private holdStill(filter: FilterDefinition, size: RenderTargetSize): 'held' | 'unplaced' | 'free' {
    const gl = this.gl;
    if (!gl) return 'free';
    const started = performance.now();
    const small = this.measured
      ? { luma: this.measured.luma, ...this.matchSize(size) } : this.measureFrame(size);
    if (!small || !this.softTexture) return 'free';
    const { luma, width, height } = small;
    this.anchoredTexture ??= this.emptyTexture(gl, size.width, size.height);
    const fresh = !this.anchor || this.stateOwner !== filter.id
      || this.stateSize.width !== size.width || this.stateSize.height !== size.height;
    let verdict: SteadyReading['verdict'] = 'still';
    let answer: 'held' | 'unplaced' = 'held';
    if (fresh || !this.anchor) {
      this.anchor = { luma, last: luma, move: NO_MOVE, misses: 0, age: 0 };
    } else {
      const anchor = this.anchor;
      const step = matchPictures(luma, anchor.last, width, height, NO_MOVE);
      // Once a remembered scene has been out of sight for a while, where it was
      // last says nothing: look for it afresh.
      const strayed = filter.remembers && anchor.misses > MISSES_ALLOWED;
      const guess = strayed || step.verdict === 'lost' ? null : thenMove(step.measured, anchor.move);
      const match = matchPictures(luma, anchor.luma, width, height, guess ?? undefined);
      anchor.last = luma;
      if (match.verdict !== 'lost') {
        anchor.move = match.move;
        anchor.misses = 0;
        verdict = match.verdict;
      } else if (guess) {
        // Steps alone, but only for so long: each is a little off, and nothing
        // is checking the total.
        anchor.move = guess;
        anchor.misses += 0.5;
        verdict = 'matched';
      } else {
        anchor.misses++;
        verdict = 'lost';
        answer = 'unplaced';
      }
      if (filter.remembers) {
        // THE MEMORY IS THE POINT, so it is never thrown away or moved. Out of
        // sight it waits, and is found again when the phone comes back to it.
        if (anchor.misses > MISSES_ALLOWED) { answer = 'unplaced'; verdict = 'lost'; this.ghosts = null; }
      } else if (anchor.misses > MISSES_ALLOWED) {
        this.stateOwner = '';
        this.anchor = { luma, last: luma, move: NO_MOVE, misses: 0, age: 0 };
        answer = 'held';
      } else if (answer === 'held'
        && cornerTravel(anchor.move, width, height) > REANCHOR_SHARE * Math.min(width, height)) {
        const next = 1 - this.stateRead;
        const read = this.stateTextures?.[this.stateRead];
        if (read && this.lineUp(read, anchor.move, width, height, size, this.stateTextures![next])) {
          this.stateRead = next;
          // The same move, in the coarser cells things are labelled in.
          const cells = this.labelSize(size);
          this.shapeKeeper.reanchor({
            ...anchor.move,
            dx: anchor.move.dx * cells.width / width, dy: anchor.move.dy * cells.height / height
          }, cells.width, cells.height);
          this.anchor = { luma, last: luma, move: NO_MOVE, misses: 0, age: 0 };
        }
      }
    }
    const { move } = this.anchor;
    if (answer === 'held') {
      this.lineUp(this.softTexture, undoMove(move), width, height, size, this.anchoredTexture);
    }
    const spent = performance.now() - started;
    const before = this.reading.milliseconds;
    this.reading = {
      verdict,
      travel: cornerTravel(move, width, height) * size.width / width,
      milliseconds: before > 0 ? before + (spent - before) * 0.1 : spent
    };
    return answer;
  }

  /** What has to be read back from a background once it has learned this frame. */
  private afterLearning(
    filter: FilterDefinition, size: RenderTargetSize, time: number, held: boolean
  ): void {
    const gl = this.gl;
    const learned = this.stateTextures?.[this.stateRead];
    if (!gl || !learned) return;
    if (held && this.anchor && ++this.anchor.age >= ANCHOR_REFRESH) {
      // MATCH AGAINST THE ROOM, NOT AGAINST ONE FRAME OF IT. The first frame
      // had whatever was passing in it, and the light has changed since.
      this.softProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SOFT_FRAGMENT);
      if (this.softProgram) {
        const match = this.matchSize(size);
        this.shrink(gl, this.softProgram, learned, this.matchTexture, match);
        this.anchor.luma = this.readLuma(gl, match.width, match.height);
        this.anchor.age = 0;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }
    if (!filter.needsShapes) return;
    this.cellsProgram ??= this.buildProgram(VERTEX_OFFSCREEN, CELLS_FRAGMENT);
    if (!this.cellsProgram) return;
    this.steadyTextures(gl, size);
    const small = this.labelSize(size);
    const frame = held ? this.anchoredTexture : this.sourceTexture;
    if (!frame) return;
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, learned);
    gl.useProgram(this.cellsProgram);
    gl.uniform1i(gl.getUniformLocation(this.cellsProgram, 'uPrevious'), 6);
    this.shrink(gl, this.cellsProgram, frame, this.labelTexture, small);
    const cells = new Uint8Array(small.width * small.height * 4);
    gl.readPixels(0, 0, small.width, small.height, gl.RGBA, gl.UNSIGNED_BYTE, cells);
    this.softProgram ??= this.buildProgram(VERTEX_OFFSCREEN, SOFT_FRAGMENT);
    if (!this.softProgram) return;
    this.shrink(gl, this.softProgram, learned, this.labelTexture, small);
    const room = new Uint8Array(small.width * small.height * 4);
    gl.readPixels(0, 0, small.width, small.height, gl.RGBA, gl.UNSIGNED_BYTE, room);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let texels: Uint8Array;
    if (filter.remembers) {
      this.ghosts = this.ghostKeeper.update(cells, room, small.width, small.height, time, this.piling);
      texels = this.ghosts.texels;
      if (this.ghosts.stamp) this.addToPile(gl, frame, learned, this.ghosts.stamp, small, size);
    } else {
      const reading = this.shapeKeeper.update(cells, room, small.width, small.height, time);
      // Most of the picture at once is a lamp, or the phone set down somewhere
      // else. Neither is a thing crossing the room: it is a new room.
      this.swamped = reading.share > TOO_MUCH ? this.swamped + 1 : 0;
      if (this.swamped > 8) {
        this.swamped = 0;
        this.stateOwner = '';
      }
      this.shapes = reading;
      texels = reading.texels;
    }
    gl.activeTexture(gl.TEXTURE5);
    this.shapeTexture ??= this.makeTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.shapeTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, small.width, small.height, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, texels);
  }

  /** Cut the things marked in `stamp` out of this frame and lay them on the pile. */
  private addToPile(
    gl: WebGLRenderingContext, frame: WebGLTexture, state: WebGLTexture, stamp: Uint8Array,
    small: RenderTargetSize, size: RenderTargetSize
  ): void {
    this.stampProgram ??= this.buildProgram(VERTEX_OFFSCREEN, STAMP_FRAGMENT);
    const program = this.stampProgram;
    if (!program) return;
    gl.activeTexture(gl.TEXTURE5);
    if (this.pileTextures && (this.pileSize.width !== size.width || this.pileSize.height !== size.height)) {
      for (const texture of this.pileTextures) gl.deleteTexture(texture);
      this.pileTextures = null;
    }
    this.pileTextures ??= [
      this.emptyTexture(gl, size.width, size.height), this.emptyTexture(gl, size.width, size.height)
    ];
    this.pileSize = { width: size.width, height: size.height };
    const [shown, spare] = this.pileTextures;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFramebuffer);
    gl.viewport(0, 0, size.width, size.height);
    if (!this.piled) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, shown, 0);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.stampTexture ??= this.makeTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.stampTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, small.width, small.height, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, stamp);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, spare, 0);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const bind = (name: string, unit: number, texture: WebGLTexture): void => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
    };
    bind('uFrame', 5, frame);
    bind('uState', 6, state);
    bind('uStamp', 7, this.stampTexture);
    bind('uPile', 1, shown);
    gl.uniform1f(gl.getUniformLocation(program, 'uWhole'), this.ghostBlock === 0 ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.pileTextures = [spare, shown];
    this.piled = true;
  }

  /** The labelled things. Before there are any, one empty texel: nothing found. */
  private bindShapes(program: WebGLProgram): void {
    const gl = this.gl;
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE7);
    this.shapeTexture ??= this.makeTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.shapeTexture);
    if (!this.shapes && !this.ghosts) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    }
    gl.uniform1i(gl.getUniformLocation(program, 'uShapes'), 7);
  }

  /** The old frame redrawn where the new one is. */
  private lineUp(
    old: WebGLTexture, move: PictureMove, width: number, height: number, size: RenderTargetSize,
    into: WebGLTexture | null
  ): WebGLTexture | null {
    const gl = this.gl;
    if (!gl || !into || !this.softTexture || !this.steadyFramebuffer) return null;
    this.warpProgram ??= this.buildProgram(VERTEX_OFFSCREEN, WARP_FRAGMENT);
    const program = this.warpProgram;
    if (!program) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, into, 0);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, this.softTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 5);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, old);
    gl.uniform1i(gl.getUniformLocation(program, 'uPrevious'), 6);
    const [scale, turn, across, down] = moveToUv(move, width, height);
    gl.uniform4f(gl.getUniformLocation(program, 'uMove'), scale, turn, across, down);
    gl.uniform1f(gl.getUniformLocation(program, 'uAspect'), size.width / size.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return into;
  }

  private emptyTexture(gl: WebGLRenderingContext, width: number, height: number): WebGLTexture {
    const texture = this.makeTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return texture;
  }

  /**
   * A texture to keep the newest frame in: a spare one, else the oldest kept
   * when the list is full, else a new one.
   */
  private historySlot(gl: WebGLRenderingContext, size: RenderTargetSize): WebGLTexture {
    while (this.history.length >= this.compareBack) {
      const { texture } = this.history.pop()!;
      if (this.wantsEarlier && this.history.length === this.compareBack - 1) this.keepEarlier(gl, texture, size);
      this.spareHistory.push(texture);
    }
    return this.spareHistory.pop() ?? this.emptyTexture(gl, size.width, size.height);
  }

  /**
   * Store the CURRENT uploaded frame as the next frame's uPrevious, at the
   * BOUNDED size the caller resolves (the ANALYSIS geometry) — never at the
   * stream's own size: a 12 MP history texture is exactly the memory
   * pressure that killed the context on device, and docs/camera_rule.md
   * requires temporal history to state its resolution rather than pretend.
   * Call AFTER render(), so temporal filters always compare against the
   * previous frame, not the current one.
   */
  snapshotHistory(size: RenderTargetSize): boolean {
    const gl = this.gl;
    if (!gl || gl.isContextLost() || size.width <= 0 || size.height <= 0) return false;
    const rgb = FILTERS.find((f) => f.id === 'rgb');
    if (!rgb) return false;
    // The COPY variant: same fragment, no Y flip, so the history lands in the
    // frame's own layout and samples true against it.
    const program = this.program(rgb, 'copy');
    if (!program) return false;

    if (!this.historyFramebuffer) this.historyFramebuffer = gl.createFramebuffer();
    if (this.historySize.width !== size.width || this.historySize.height !== size.height) {
      this.historySize = { width: size.width, height: size.height };
      // Frames of another size are frames of another shape of picture.
      this.history = this.history.filter((frame) => { gl.deleteTexture(frame.texture); return false; });
      for (const texture of this.spareHistory) gl.deleteTexture(texture);
      this.spareHistory = [];
      this.earlier = [];
    }
    gl.activeTexture(gl.TEXTURE5);
    const kept = this.historySlot(gl, size);
    if (this.measured && this.softTexture
      && this.steadySize.width === size.width && this.steadySize.height === size.height) {
      // Steady already drew this frame at this size, so that copy IS the
      // history, and the slot becomes the next frame's soft copy.
      this.history.unshift({ texture: this.softTexture, ...this.measured });
      this.softTexture = kept;
      this.measured = null;
      return true;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.historyFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, kept, 0);
    gl.viewport(0, 0, size.width, size.height);
    gl.useProgram(program);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrame'), 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.history.unshift({ texture: kept, luma: null, step: null, reach: null });
    return true;
  }
}
