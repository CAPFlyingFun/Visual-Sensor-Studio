import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { compileLens } from '../.test-build/v2/filters/lens-shader.js';
import { sanitiseLens, unsupportedFillKeys } from '../.test-build/vision/lens-store.js';
import { buildExposure } from '../.test-build/v2/vision/exposure.js';
import { STARTER_LENSES } from '../.test-build/v2/filters/starter-lenses.js';

/*
 * REGION FILL — the body of a shape rather than a fatter outline.
 *
 * The pixels themselves are measured in a browser (v2-geometry renders the
 * built room and reads the three regions back off the GPU). What is checked
 * here is everything that decides WHAT gets rendered: the document, the
 * compiled shader, the composition, and the backward compatibility that lets
 * every lens written before this still load.
 */

const BLUE_OUTLINE = {
  version: 1,
  id: 'lens-mtsr1u5r-f2ojy1',
  name: 'Blue Outline',
  color: { channel: 'luma', low: 0, high: 255, gamma: 0.8 },
  stops: [
    { at: 0, color: '#03121f' }, { at: 0.5, color: '#2f9fd6' }, { at: 1, color: '#eafaff' }
  ],
  brightness: { channel: 'edges', low: 0, high: 240, gamma: 0.8 },
  base: 'black',
  sceneBlend: 0
};
const FILL = { strength: 0.42, scale: 0.35, sensitivity: 0.72, textureReject: 0.9 };

test('a lens written before the fill existed loads and compiles unchanged', () => {
  // Joshua's own Blue Outline document, verbatim. Backward compatibility is
  // the one thing a schema change can break invisibly.
  const clean = sanitiseLens(BLUE_OUTLINE);
  assert.equal(clean.fill, undefined, 'no fill is invented for a document without one');
  assert.equal(clean.name, 'Blue Outline');
  assert.equal(clean.brightness.channel, 'edges');
  const filter = compileLens(clean);
  assert.equal(filter.unavailableReason, undefined);
  assert.ok(!filter.fragment.includes('regionFill'), 'and no fill code is emitted');
  assert.ok(!filter.needsLumaRange, 'nor is a census demanded it never needed');
});

test('a fill turned down to nothing IS the document without one', () => {
  // Off has to be the absence of the block, or "I turned it off" and "it was
  // never there" would be two different lenses that render identically.
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, fill: { ...FILL, strength: 0 } }).fill, undefined);
  const on = sanitiseLens({ ...BLUE_OUTLINE, fill: FILL });
  assert.deepEqual(on.fill, FILL);
});

test('fill fields this build cannot honour are NAMED, never silently dropped', () => {
  /*
   * The lens that started this: authored elsewhere, imported, and it rendered
   * exactly the same picture as the lens without the block because the parser
   * ignored every field it did not know.
   */
  const invented = {
    ...BLUE_OUTLINE,
    fill: {
      enabled: true, source: 'edges', mode: 'close-and-fill', bridgeGapPx: 6,
      closingRadiusPx: 3, fillStrength: 0.45, boundaryCoverage: 0.62,
      minRegionAreaPx: 120, maxEdgeDensity: 0.42, downsample: 2
    }
  };
  const ignored = unsupportedFillKeys(invented);
  for (const key of ['enabled', 'mode', 'bridgeGapPx', 'fillStrength', 'minRegionAreaPx']) {
    assert.ok(ignored.includes(key), `${key} is reported as ignored`);
  }
  // And nothing this build DOES read is ever reported as ignored.
  assert.deepEqual(unsupportedFillKeys({ ...BLUE_OUTLINE, fill: FILL }), []);
  assert.deepEqual(unsupportedFillKeys(BLUE_OUTLINE), [], 'no fill block, nothing to report');
});

test('the fill is a body signal, not a dilated edge', () => {
  const filter = compileLens(sanitiseLens({ ...BLUE_OUTLINE, fill: FILL }));
  const code = filter.fragment;
  assert.ok(code.includes('vec2 regionFill(vec4 k)'), 'the fill is emitted');

  // THE LOAD-BEARING LINE. The body is distance from the frame's prevailing
  // level, which the middle of a slab answers as loudly as its rim. Two
  // earlier versions were rejected by measurement: the broad ring's VARIANCE
  // (true only in a band around each outline — a soft dilation, and it left a
  // door at exactly 0.00) and the broad ring's MEAN (a band-pass, so the bare
  // wall beside a lamp reached 0.90 while the door stayed at 0.00).
  const body = code.slice(code.indexOf('float body ='));
  assert.match(body.slice(0, 120), /abs\(k\.y - uBackground\)/);

  // It must never read the edge map — that is the difference it exists for.
  const fillBody = code.slice(code.indexOf('vec2 regionFill'), code.indexOf('float normColour'));
  assert.ok(!/sobelLuma|ch_edges/.test(fillBody), 'the fill never looks at the edges');

  // Composed UNDER the edge: a per-channel max, so a lit outline keeps all of
  // its brightness and only the dark interior is raised.
  assert.match(code, /c = max\(c, texture2D\(uRamp, vec2\(normColour\(fill\.y \* 255\.0\), 0\.5\)\)\.rgb \* fill\.x\)/);
  assert.ok(code.indexOf('c *= mix(') < code.indexOf('c = max(c,'),
    'the edge term is applied before the body is put under it');

  // THE BODY'S TONE IS ITS OWN AVERAGE, not this pixel's. Painted at the
  // per-pixel ramp position a specular highlight on a jar went white while
  // the shadow beside it dropped to the bottom of the ramp, and the body came
  // out as mottled as the picture it was meant to simplify (Joshua's kitchen,
  // 2026-09-08). A regression to `vec2(t, 0.5)` here would look like nothing
  // in a test that only asked whether a fill was emitted.
  assert.ok(!/regionFill\(vUv\)\)/.test(code.slice(code.indexOf('c = max(c,'))),
    'the fill is read once into a vec2, not called inline for its amount alone');
  assert.match(code, /return vec2\(clamp\(body \* coherent[^;]*, \(k\.x \+ k\.y\) \* 0\.5\);/,
    'and the second component is the mean of the samples already taken');

  // The radii are frame-relative, so a 3024-wide still is the same picture as
  // the preview it was framed in rather than a quarter of the reach.
  assert.match(code, /frameStep\(RING_REFERENCE\)/);
  assert.ok(!/uTexel \* FILL_/.test(code), 'never a radius in texels');
});

test('the fill demands the census it measures against', () => {
  // It compares every patch to the frame's modal luma. Rendered without one,
  // uBackground is 0 and the whole picture reads as far from the background —
  // which is the entire frame filled, in a still, silently.
  assert.equal(compileLens(sanitiseLens({ ...BLUE_OUTLINE, fill: FILL })).needsLumaRange, true);
});

test('fill is offered only where it means something', () => {
  // mask and swap paint the camera's own colours; there is no ramp to lift a
  // body toward, so the block is ignored rather than half-honoured.
  for (const output of ['mask', 'swap']) {
    const filter = compileLens(sanitiseLens({
      ...BLUE_OUTLINE, output, reference: '#c81e28', fill: FILL
    }));
    assert.ok(!filter.fragment.includes('regionFill'), `${output} emits no fill`);
  }
  assert.ok(compileLens(sanitiseLens({ ...BLUE_OUTLINE, output: 'paint', fill: FILL }))
    .fragment.includes('regionFill'));
});

test('the fill changes the lens revision, or a live edit would not redraw', () => {
  const { revision: without } = compileLens(sanitiseLens(BLUE_OUTLINE));
  const { revision: with1 } = compileLens(sanitiseLens({ ...BLUE_OUTLINE, fill: FILL }));
  const { revision: with2 } = compileLens(sanitiseLens({
    ...BLUE_OUTLINE, fill: { ...FILL, sensitivity: 0.9 }
  }));
  assert.notEqual(without, with1);
  assert.notEqual(with1, with2, 'every one of the four numbers is in the shader');
});

test('Blue Antenna ships, and Blue Outline is not touched', () => {
  // "Do NOT replace Blue Outline. I want to compare them side by side."
  const antenna = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-blue-antenna');
  assert.ok(antenna, 'Blue Antenna is a starter');
  assert.equal(antenna.name, 'Blue Antenna');
  assert.ok(antenna.fill && antenna.fill.strength > 0, 'and it actually fills');
  // Same palette and same channels as the lens it is the filled twin of.
  assert.deepEqual(antenna.stops, BLUE_OUTLINE.stops);
  assert.deepEqual(antenna.color, BLUE_OUTLINE.color);
  assert.deepEqual(antenna.brightness, BLUE_OUTLINE.brightness);
  assert.ok(!STARTER_LENSES.some((lens) => lens.id === BLUE_OUTLINE.id),
    'his own Blue Outline is his, and is not overwritten by a starter');
});

test('a colour per shape is held along the outline, never given to the dark', () => {
  const lens = sanitiseLens({ ...BLUE_OUTLINE, shapeHue: 1 });
  assert.equal(lens.shapeHue, 1);
  // Zero is "one palette", which is what every lens before this meant — so it
  // stores as absent and the two documents stay the same document.
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, shapeHue: 0 }).shapeHue, undefined);

  const code = compileLens(lens).fragment;
  assert.ok(code.includes('vec3 shapeTint('), 'the tint is emitted');
  // NOTHING THE LENS LEFT DARK IS GIVEN A COLOUR. Without this the black
  // background picks up a hue and the whole picture turns to soup.
  assert.match(code, /if \(hsv\.z <= 0\.001\) return c;/);
  // The hue is SET rather than rotated, and saturation is lifted with it: the
  // top of this ramp is #eafaff, which has almost no hue to rotate, so the
  // brightest edges — the ones most worth telling apart — would have stayed
  // white.
  assert.match(code, /mix\(hsv\.x, drawn, SHAPE_HUE\)/);
  assert.match(code, /max\(hsv\.y, 0\.62 \* SHAPE_HUE\)/);
  // Keyed on the NEIGHBOURHOOD, not the pixel: that is what holds one colour
  // along a whole contour instead of shimmering along it.
  assert.match(code, /shapeTint\(c, \(k\.x \+ k\.y\) \* 0\.5, scene\)/);

  // Sixteen taps, taken once, whether or not a fill is also asking.
  const both = compileLens(sanitiseLens({ ...BLUE_OUTLINE, shapeHue: 1, fill: FILL })).fragment;
  assert.equal((both.match(/vec2 ringStats\(/g) ?? []).length, 1, 'one definition of the ring');
  assert.equal((both.match(/vec4 k = ringKey\(vUv\);/g) ?? []).length, 1, 'read once');

  // Paint mode only, like the fill and for the same reason.
  for (const output of ['mask', 'swap']) {
    const other = compileLens(sanitiseLens({ ...BLUE_OUTLINE, output, shapeHue: 1 })).fragment;
    assert.ok(!other.includes('shapeTint'), `${output} is left alone`);
  }
  // And it is in the revision, or a live edit would not redraw.
  assert.notEqual(compileLens(sanitiseLens(BLUE_OUTLINE)).revision, compileLens(lens).revision);
});

test('Prism ships as the shape-colour starter', () => {
  const prism = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-prism');
  assert.ok(prism, 'Prism is a starter');
  assert.equal(prism.shapeHue, 1);
  assert.equal(prism.fill, undefined, 'outlines are what was asked about');
  assert.match(prism.note, /Not object recognition/,
    'and the note states the limit rather than hiding it');
});

test('the modal luma is the background, and the mean is not', () => {
  /*
   * A bimodal frame — dark walls under a bright popcorn ceiling, which is the
   * room this was built in. The mean lands between the two and describes no
   * part of the picture; the mode lands on the walls, which is what a
   * background is. Getting this wrong makes the WALLS read as anomalous as
   * the ceiling, and the fill then lights the background.
   */
  const pixels = [];
  const push = (y, n) => { for (let i = 0; i < n; i++) pixels.push(y, y, y, 255); };
  push(18, 7000);   // walls, most of the frame
  push(210, 3000);  // a bright ceiling
  const reading = buildExposure(pixels);
  assert.ok(Math.abs(reading.mode - 18 / 255) < 0.02,
    `mode ${reading.mode.toFixed(3)} sits on the walls`);
  assert.ok(reading.mean > 0.2, `mean ${reading.mean.toFixed(3)} sits on neither`);
});

test('kinds colour by what an edge IS, and push the big things back', () => {
  const lens = sanitiseLens({ ...BLUE_OUTLINE, kinds: { strength: 0.9, depth: 0.5 } });
  assert.deepEqual(lens.kinds, { strength: 0.9, depth: 0.5 });
  // Strength zero is off, and off is the absence of the block.
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, kinds: { strength: 0, depth: 1 } }).kinds, undefined);

  const code = compileLens(lens).fragment;
  assert.ok(code.includes('vec3 kindTint('), 'the kinds are emitted');

  // ONE SOBEL, split so its DIRECTION is available (Rule 4) — a second copy
  // of the eight taps could drift from the one the edge map uses.
  assert.match(code, /sobelGrad\(uv, frameStep\(KIND_REFERENCE\)\)/);

  // MEASURED COARSELY. At the edge map's own scale the gradient direction
  // wobbles pixel to pixel along one contour and the picture came back as
  // rainbow speckle; a wider step lets a long straight edge hold one
  // direction, and organic gradients disagree at that distance and cancel.
  assert.match(code, /const float KIND_REFERENCE = 220\.0;/);

  // SNAPPED, not blended: a continuous mix of hues is a gradient wearing the
  // word "categories".
  assert.match(code, /mix\(HUE_GROWN, HUE_BUILT, step\(0\.5, built\)\)/);

  // TWO KINDS, and the third was cut rather than faked. A "text" colour that
  // cannot tell a label from a tea towel is decoration, and four measured
  // attempts is when to stop.
  assert.ok(!code.includes('HUE_DETAIL'), 'no third kind is emitted');

  // DEPTH IS SPENT ON VALUE ALONE. Moving a large shape's hue would say it
  // changed kind, which it did not.
  assert.match(code, /hsv\.z \* depth/);
  assert.match(code, /float big = 1\.0 - smoothstep\([^)]*abs\(rings\.x - rings\.y\)\)/);

  // Sixteen taps, taken once, shared by every feature that asks.
  const both = compileLens(sanitiseLens({ ...BLUE_OUTLINE, kinds: lens.kinds, fill: FILL })).fragment;
  assert.equal((both.match(/vec4 ringKey\(/g) ?? []).length, 1);
  assert.match(both, /vec4 k = ringKey\(vUv\);/);
  assert.match(both, /regionFill\(k\)/);
  assert.match(both, /kindTint\(c, vUv, k\)/);

  // Kinds and a random hue answer the same question, so the kinds win and the
  // random one is not even emitted.
  const clash = compileLens(sanitiseLens({ ...BLUE_OUTLINE, shapeHue: 1, kinds: lens.kinds })).fragment;
  assert.ok(clash.includes('kindTint') && !clash.includes('shapeTint'));

  // Paint mode only, and in the revision so a live edit redraws.
  assert.ok(!compileLens(sanitiseLens({ ...BLUE_OUTLINE, output: 'mask', kinds: lens.kinds }))
    .fragment.includes('kindTint'));
  assert.notEqual(compileLens(sanitiseLens(BLUE_OUTLINE)).revision, compileLens(lens).revision);
});

test('Survey ships, and Blueprint is the one that is actually blue', () => {
  // It shipped as "Blueprint" and had no blue in it — cyan and amber. The
  // name went to the lens that earns it and this one says what it does.
  const survey = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-survey');
  assert.ok(survey, 'Survey is a starter');
  assert.equal(survey.name, 'Survey');
  assert.ok(survey.kinds.strength > 0 && survey.kinds.depth > 0);
  assert.match(survey.note, /text and closed contours need to be traced, not measured/,
    'the missing kind is named rather than quietly absent');

  const blueprint = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-blueprint');
  assert.ok(blueprint.grid && blueprint.grid.strength > 0, 'Blueprint is the ruled one');
  assert.equal(blueprint.kinds, undefined, 'and it is not also the kinds lens');
  assert.ok(blueprint.stops.every((stop) =>
    parseInt(stop.color.slice(5, 7), 16) > parseInt(stop.color.slice(1, 3), 16)),
  'every stop is bluer than it is red — the name is now true');
  assert.match(blueprint.note, /measure nothing absolute/,
    'a ruled grid still measures nothing without a known distance');
});

test('no compiled lens uses a GLSL reserved word — every optional feature on', () => {
  /*
   * THE SCAN EXISTED AND DID NOT COVER THIS PATH.
   *
   * v2-pipeline checks every built-in FILTER for reserved words, because a
   * shader is a string to TypeScript: one builds, tests, deploys, and dies on
   * the device with a blank preview. 'half' reached a review that way once
   * (Poly, 2026-09-04) — and then reached one AGAIN here, in the grid's line
   * width, because compiled lenses were never scanned. Most of the shader
   * text this app runs is now generated by compileLens rather than written in
   * the registry, so the check has to follow it.
   *
   * Every optional block is turned on at once, or a word hiding in one that
   * the starters happen not to use would still get through.
   */
  const RESERVED = ['half', 'flat', 'long', 'short', 'double', 'union', 'input',
    'output', 'this', 'class', 'template', 'namespace', 'sizeof', 'cast'];
  const everything = sanitiseLens({
    ...BLUE_OUTLINE,
    fill: FILL,
    shapeHue: 1,
    kinds: { strength: 0.9, depth: 0.5 },
    grid: { cells: 12, strength: 0.6 }
  });
  const lenses = [everything, ...STARTER_LENSES];
  for (const lens of lenses) {
    const filter = compileLens(lens);
    // Comments only ever mention reserved words; the compiler does not read them.
    const code = filter.fragment
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ');
    for (const reserved of RESERVED) {
      assert.ok(!new RegExp(`\\b${reserved}\\b`).test(code),
        `${lens.name}: '${reserved}' is reserved in GLSL ES 1.00`);
    }
  }
});

test('the grid rules SQUARE cells, counted on the short side', () => {
  const lens = sanitiseLens({ ...BLUE_OUTLINE, grid: { cells: 5, strength: 0.6 } });
  assert.deepEqual(lens.grid, { cells: 5, strength: 0.6 });
  // Whole cells only, and inside the offered range.
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, grid: { cells: 12.7, strength: 1 } }).grid.cells, 13);
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, grid: { cells: 99, strength: 1 } }).grid.cells, 30);
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, grid: { cells: 1, strength: 1 } }).grid.cells, 5);
  assert.equal(sanitiseLens({ ...BLUE_OUTLINE, grid: { cells: 12, strength: 0 } }).grid, undefined);

  const code = compileLens(lens).fragment;
  /*
   * THE COUNT IS ON THE SHORT SIDE, and that is what keeps the cells square.
   * Joshua worked it out himself: 4:3 at five across is 6.667 down, so the
   * long side takes SIX whole cells and the remaining two thirds becomes an
   * equal margin at each end. A grid stretched to fit both sides would put a
   * different distance in a horizontal cell than a vertical one, and
   * comparing across the picture — the only thing it is good for — would lie.
   */
  assert.match(code, /float cell = min\(size\.x, size\.y\) \/ GRID_CELLS;/);
  assert.match(code, /vec2 count = floor\(size \/ cell/);
  assert.match(code, /vec2 margin = \(size - count \* cell\) \* 0\.5;/);

  // Frame-relative width, or a 3024-wide still would be ruled with hairlines
  // where the preview was ruled boldly.
  assert.match(code, /min\(size\.x, size\.y\) \* 0\.0009/);

  // ADDED OVER the finished picture, never blended into it: a ruling must not
  // take anything away from what it is ruling over.
  assert.match(code, /c = max\(c, texture2D\(uRamp, vec2\(1\.0, 0\.5\)\)\.rgb \* gridRule\(vUv\) \* GRID_STRENGTH\)/);

  // Unlike the fill and the kinds, a ruling makes sense over any output mode.
  for (const output of ['mask', 'swap']) {
    assert.ok(compileLens(sanitiseLens({ ...BLUE_OUTLINE, output, grid: lens.grid }))
      .fragment.includes('gridRule'), `${output} can still be ruled`);
  }
  assert.notEqual(compileLens(sanitiseLens(BLUE_OUTLINE)).revision, compileLens(lens).revision);
});

test('the cloud lenses sort by colourlessness, and admit where that fails', () => {
  const sort = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-cloud-sort');
  const storm = STARTER_LENSES.find((lens) => lens.id === 'lens-v2-cloud-storm');
  assert.ok(sort && storm, 'both cloud lenses ship');

  /*
   * NOT A LUMA RAMP, which is the whole point. Every cloud lens Joshua had
   * been given was one, and brightness cannot tell a white cloud from bright
   * sky — both are simply high. A cloud is white by being COLOURLESS.
   */
  for (const lens of [sort, storm]) {
    assert.equal(lens.color.channel, 'colourDistance');
    assert.equal(lens.reference, '#ffffff');
    // Range inverted — NEAR white is the top of the ramp, not the bottom.
    assert.ok(lens.color.low > lens.color.high, 'near white reads high');
    assert.equal(lens.stops[lens.stops.length - 1].color, '#ffffff', 'cloud is full white');
    // "green darker": the bottom of the ramp is greener than it is blue.
    const bottom = lens.stops[0].color;
    assert.ok(parseInt(bottom.slice(3, 5), 16) >= parseInt(bottom.slice(5, 7), 16),
      `${lens.name}: the darkest stop is a green, not a blue`);
  }
  assert.ok(storm.color.gamma > sort.color.gamma, 'Storm is the steeper curve');

  // THE LIMIT IS IN THE NOTE. colourGap weights hue by the saturation of BOTH
  // colours and white has none, so a white reference reads only saturation
  // and brightness. Measured: at golden hour the cloud moves from 25 to 67
  // while the sky sits at 96, and the lens flattens.
  assert.match(sort.note, /golden hour/,
    'the sunset case is stated rather than left to be discovered');
  assert.match(sort.note, /Pick colour/, 'and the one-tap fix is named');
  // Storm is a look, not a reading, and says so.
  assert.match(storm.note, /A look rather than a reading/);
});

test('the app remembers the last lens, and can be told not to open on it', () => {
  const appTs = readFileSync(new URL('../src/v2/app.ts', import.meta.url), 'utf8');

  // Written from the SUBSCRIBER, not from each place that sets the filter:
  // the strip, the viewer's wheel, an import, the picker's shortcut and a
  // lens being deleted are five paths, and a sixth would have been added
  // without one of them noticing.
  const sub = appTs.slice(appTs.indexOf('subscribe(() => {'));
  assert.match(sub.slice(0, 500), /remember\(FILTER_STORE_KEY, active\)/);

  // READ DEFENSIVELY. A deleted lens, an id from another version, or one
  // whose channel this build cannot compute must not leave the app opening
  // on something that is not there — and an unavailable filter never looks
  // functional, so opening ON one is exactly that.
  const stored = appTs.slice(appTs.indexOf('function storedActiveFilter'));
  assert.match(stored.slice(0, 700), /allFilters\(\)\.find\(\(f\) => f\.id === saved\)/);
  assert.match(stored.slice(0, 700), /filter && !filter\.unavailableReason \? saved : 'rgb'/);

  /*
   * THE BOOT MUST NOT EAT THE MEMORY, and priming alone did not stop it.
   *
   * subscribe() invokes its listener SYNCHRONOUSLY when registered, at module
   * load, long before the boot lines run — so the listener wrote 'rgb' over
   * the remembered lens and the boot read back what it had just destroyed.
   * Every reload came up on RGB while THIS TEST PASSED; a browser found it.
   * The gate is what actually fixes it, so the gate is what is pinned.
   */
  assert.match(sub.slice(0, 500), /if \(filterMemoryReady && active !== rememberedFilter\)/,
    'nothing is saved until the boot has read what was saved');
  const boot = appTs.indexOf('rememberedFilter = storedActiveFilter();');
  assert.ok(boot > 0, 'the tracker is primed at boot');
  assert.ok(boot < appTs.indexOf('updateState({ activeFilter: rememberedFilter })'),
    'and primed BEFORE the state moves');
  assert.ok(appTs.indexOf('filterMemoryReady = true;') > boot,
    'and the gate opens only after the remembered choice has been applied');

  // Applied after the lenses exist, or every remembered lens would fail its
  // own lookup and fall back to RGB.
  assert.ok(appTs.indexOf('syncCustomFilters();\nrebuildLensEntries();') < boot,
    'the lenses are loaded before the remembered one is looked up');

  // 'last' is the default: no stored answer means nobody has chosen yet.
  assert.match(appTs, /localStorage\.getItem\(FILTER_START_KEY\) !== 'rgb'/);
});

test('clarity is an edit, not an aid — it reaches the file', () => {
  const header = readFileSync(new URL('../src/v2/filters/registry.ts', import.meta.url), 'utf8');
  const photoTs = readFileSync(new URL('../src/v2/capture/photo.ts', import.meta.url), 'utf8');
  const appTs = readFileSync(new URL('../src/v2/app.ts', import.meta.url), 'utf8');
  const renderer = readFileSync(new URL('../src/v2/render/gl-renderer.ts', import.meta.url), 'utf8');

  /*
   * THE DISTINCTION THIS TEST EXISTS FOR. Zebra and peaking are forced to
   * zero on every path but the preview, deliberately, so stripes can never be
   * baked into a file. Clarity is the opposite kind of thing — an edit — so a
   * still saved without it would come out softer than the preview the shutter
   * was pressed on. Both go through the same exit, in that order.
   */
  const exit = header.slice(header.indexOf('vec3 present(vec3 color, vec2 uv)'));
  const body = exit.slice(0, exit.indexOf('\n}\n'));
  assert.match(body, /color = withClarity\(color, uv\);/);
  assert.ok(body.indexOf('withClarity') < body.indexOf('uZebra'),
    'the EDITS are applied, then the aids are drawn over them');
  // Auto-levels is the other edit through this exit, and it goes FIRST: the
  // stretch decides the tone, clarity works the edges of whatever tone that
  // turned out to be. Asserted as an ORDER rather than as clarity being the
  // first line, which is what this test used to check and what adding levels
  // above it broke — a position in the function, not the invariant.
  assert.ok(body.indexOf('withLevels') < body.indexOf('withClarity'),
    'levels stretches the tone before clarity sharpens it');
  assert.ok(body.indexOf('withLevels') < body.indexOf('uZebra'),
    'and it, too, lands before the aids');
  assert.match(photoTs, /clarity\?: \{ amount: number; floor: number \}/);
  assert.match(photoTs, /clarity: options\.clarity/, 'the still path carries it');
  assert.match(appTs, /clarity: clarityExtras\(\)/, 'and the shutter supplies it');

  // Night accumulates rather than showing a picture; sharpening a partial
  // stack would sharpen its noise and then average the result.
  const night = renderer.slice(renderer.indexOf("uniform1f(gl.getUniformLocation(program, 'uZebra'), 0)"));
  assert.match(night.slice(0, 400), /'uClarity'\), 0\)/);

  // FRAME-RELATIVE RADIUS. A radius in texels sharpens a 1170-wide preview
  // and a 3024-wide still by different amounts, so the saved picture would
  // not be the one that was framed — the trap Grid's line width, Ink's hatch
  // and Cel's ink threshold were each fixed for.
  const clarity = header.slice(header.indexOf('vec3 withClarity'));
  assert.match(clarity.slice(0, 400), /frameStep\(900\.0\)/);
  assert.ok(!/uTexel \*/.test(clarity.slice(0, 900)), 'never a radius in texels');

  // A NOISE FLOOR, because in a dim room the strongest fine detail in the
  // frame IS the sensor noise, and a mask without one finds the grain first.
  assert.match(clarity, /max\(abs\(detail\) - uClarityFloor, 0\.0\)/);

  // MULTIPLIED, not added: scaling a colour cannot invent a hue, where an
  // additive boost on three channels puts colour fringes on every edge. The
  // scale is the only thing that ever reaches the colour.
  assert.match(clarity, /uClarity \* shaped \* 6\.0/);
  assert.match(clarity, /return clamp\(color \* scale, 0\.0, 1\.0\);/);

  // THE PUSH IS HELD INSIDE THE LOCAL BAND, which is what stops a rind: a
  // pixel may become as bright as the brightest thing near it and a little
  // more, and no brighter. The band comes from the nine samples the mask is
  // already reading, so it costs no extra fetch.
  assert.match(clarity, /float lo = min\(here, /);
  assert.match(clarity, /float hi = max\(here, /);
  assert.match(clarity,
    /clamp\(here \* \(1\.0 \+ uClarity \* shaped \* 6\.0\),\s*\n?\s*lo - CLARITY_OVERSHOOT \* band, hi \+ CLARITY_OVERSHOOT \* band\)/,
    'the target is formed and limited in one place');

  // AND IT IS DONE IN THE FRAME'S OWN SPACE. The ring is sampled from uFrame
  // while the colour has been through the filter and through auto-levels — a
  // Full stretch puts those two in different ranges entirely, so clamping the
  // stretched colour against the unstretched band would crush the picture.
  // Only the RATIO crosses over.
  assert.match(clarity, /float boost = here > 0\.0005 \? target \/ here - 1\.0 : 0\.0;/,
    'the band limit never touches the colour directly');

  // AND THE OVERSHOOT IS BENT INTO THE ROOM LEFT rather than cut off by it.
  // A clamped unsharp mask stops every overshoot that asked for more than the
  // pixel had at the same wall, and a run of pixels stopped at one wall is a
  // white rind, not an edge. The room is read from the channel that reaches
  // the wall first: brightest going up, darkest going down.
  assert.match(clarity, /max\(color\.r, max\(color\.g, color\.b\)\)/);
  assert.match(clarity, /min\(color\.r, min\(color\.g, color\.b\)\)/);
  assert.match(clarity, /1\.0 - exp\(-\(want - knee\) \/ tail\)/);

  // Costs one uniform comparison when it is off.
  assert.match(clarity.slice(0, 200), /if \(uClarity <= 0\.0\) return color;/);

  // AND IT NEVER CLAIMS TO UNBLUR. An unsharp mask raises the contrast either
  // side of edges that SURVIVED; recovering what the blur destroyed needs a
  // known point-spread function, and for a shaken hand that is an unknown
  // motion path. The readout says so rather than selling the technique.
  const note = appTs.slice(appTs.indexOf('function renderClarity'));
  assert.match(note.slice(0, 1200), /does NOT undo blur/);
  assert.ok(!/\bdeblur|\bsharper\b/i.test(note.slice(0, 1200)),
    'and it is never called sharper or deblurred');
});

test('a lens on image speed is handed what Speed is handed', () => {
  // In 0.116.0 it was not: with Steady on, the pass that measures speed read
  // the older PICTURE where it expected the range that picture could cover.
  const speedy = compileLens(sanitiseLens({ ...BLUE_OUTLINE, id: 'lens-speedy1-aaaaaa', brightness: { channel: 'speed', low: 0, high: 255, gamma: 1 } }));
  assert.equal(speedy.asksChange, true);
  assert.notEqual(compileLens(sanitiseLens(BLUE_OUTLINE)).asksChange, true);
});
