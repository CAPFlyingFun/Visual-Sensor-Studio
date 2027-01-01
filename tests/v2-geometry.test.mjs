import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STREAM_TIER, tierById
} from '../.test-build/v2/camera/stream-tiers.js';

/*
 * THE BOOT TIER'S OWN LABEL, read from the registry rather than written here.
 * These assertions used to spell out "responsive live stream", which was the
 * 720 tier's wording — so changing DEFAULT_STREAM_TIER broke three browser
 * tests that were really only asking "does the SOURCE row name the policy it
 * booted under?". Derived, that question survives any default.
 */
const BOOT_TIER_LABEL = tierById(DEFAULT_STREAM_TIER)?.streamLabel ?? '';
const bootLabelRe = new RegExp(BOOT_TIER_LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

/*
 * V2 Milestones A–B, measured in a real browser: routing, the single sticky
 * viewfinder, and — with Chromium's fake camera — the actual camera lifecycle,
 * negotiated source size and measured delivered FPS flowing through the V2
 * state into the HUD; then the GPU pipeline itself, on SwiftShader: shaders
 * compile and draw, the canvas carries exactly the PREVIEW geometry, filters
 * change the pixels in the way each shader promises, and a photo comes out at
 * exactly the SOURCE size. Skips loudly where no browser is available.
 *
 * Real-iPhone acceptance still applies on top of this; Chromium's fake device
 * cannot verify WebKit behaviour, PWA lifecycle or MP4 output.
 */

const CHROME = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const ROOT = fileURLToPath(new URL('../public', import.meta.url));
const TYPES = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.map': 'application/json'
};

let chromium = null;
try { ({ chromium } = await import('playwright')); } catch { /* not installed */ }
const runnable = chromium !== null && existsSync(CHROME);

async function withBrowser(body, extraArgs = []) {
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    const file = join(ROOT, url === '/' ? 'index.html' : url);
    if (!existsSync(file) || !file.startsWith(ROOT)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...extraArgs] });
  try {
    return await body(browser, `http://127.0.0.1:${port}`);
  } finally {
    await browser.close();
    server.close();
  }
}

test('the bare URL is the app, and Version 1 is kept beside it (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });

      // THE PROMOTION, asserted: no query parameter, no redirect, no /v2/
      // path. What someone typing the address gets, and what an installed
      // home-screen icon opens, is this app.
      await page.goto(`${base}/`);
      await page.waitForTimeout(400);
      assert.equal(await page.isVisible('#v2Viewfinder'), true, 'the root serves the camera app');
      assert.ok(!page.url().includes('v2.html'), 'and it does not bounce anywhere');

      // Version 1 is reachable on purpose, not by default — a reference while
      // its features are rebuilt here.
      await page.goto(`${base}/legacy.html`);
      await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2Viewfinder') === null), true, 'legacy.html is still V1');
      assert.ok(!page.url().includes('index.html'), 'and V1 no longer redirects anywhere');
      // Reachable by address only — and never a dead end when it is reached.
      assert.match(await page.textContent('a[href="./"]'), /Back to Visual Sensor Studio/);

      await page.close();
    });
  });

for (const [label, width, height] of [['430x932', 430, 932], ['320x568', 320, 568]]) {
  test(`V2 keeps the viewfinder pinned and the page honest at ${label}`,
    { skip: runnable ? false : 'no browser available' }, async () => {
      await withBrowser(async (browser, base) => {
        const page = await browser.newPage({ viewport: { width, height } });
        await page.goto(`${base}/index.html`);
        await page.waitForTimeout(400);

        const seen = await page.evaluate(() => {
          const sticky = [...document.querySelectorAll('*')]
            .filter((el) => getComputedStyle(el).position === 'sticky')
            .map((el) => el.className || el.tagName);
          const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
          return {
            sticky,
            docWidth: document.documentElement.scrollWidth,
            duplicateIds: ids.filter((id, i) => ids.indexOf(id) !== i),
            dockButtons: [...document.querySelectorAll('#v2Dock [data-route]')]
              .map((b) => b.dataset.route)
          };
        });
        assert.deepEqual(seen.sticky, ['viewfinder-wrap'],
          `only the viewfinder may be sticky, found: ${seen.sticky.join(', ')}`);
        assert.equal(seen.docWidth, width, 'no horizontal overflow');
        assert.deepEqual(seen.duplicateIds, []);
        assert.deepEqual(seen.dockButtons, ['camera', 'sensors', 'world', 'data', 'more'],
          'the dock is generated from NAV_ROUTES, in order');

        const before = await page.evaluate(() => ({
          top: Math.round(document.getElementById('v2Viewfinder').getBoundingClientRect().top),
          scrollable: document.documentElement.scrollHeight - innerHeight
        }));
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.waitForTimeout(150);
        const after = await page.evaluate(() => {
          const vf = document.getElementById('v2Viewfinder').getBoundingClientRect();
          const dock = document.getElementById('v2Dock').getBoundingClientRect();
          return { top: Math.round(vf.top), visible: vf.bottom > 0 && vf.top < innerHeight,
            dockTop: Math.round(dock.top), overlap: vf.bottom > dock.top + 1 };
        });
        assert.ok(after.visible, 'the viewfinder left the screen');
        // The main screen is deliberately lean now, so the page may not scroll
        // far: the viewfinder must ride up by whatever scroll exists and then
        // PIN — never leave, never drift below where the scroll would put it.
        const expectedTop = Math.max(0, before.top - Math.max(0, before.scrollable));
        assert.ok(after.top <= expectedTop + 1,
          `the viewfinder should be pinned: top ${after.top}, expected ≤ ${expectedTop} (scrollable ${before.scrollable})`);

        // The unimplemented routes are honest placeholders, not fake features.
        await page.click('[data-route="world"]');
        await page.waitForTimeout(100);
        assert.equal(await page.isHidden('#v2CameraRoute'), true);
        // A placeholder offers nothing to OPEN: it used to hand you Version 1,
        // which has no way back, so the button was a trap not a feature.
        assert.match(await page.textContent('#v2PlaceholderPlan'), /rebuilt here/);
        assert.equal(await page.$('#v2LegacyLink'), null, 'no one-way door out of the app');
        // More is where the instruments live: the truth table and the probe
        // are off the main screen, never gone.
        await page.click('[data-route="more"]');
        await page.waitForTimeout(100);
        assert.equal(await page.isHidden('#v2CameraRoute'), true);
        assert.equal(await page.isHidden('#v2RoutePlaceholder'), true, 'More is real, not a placeholder');
        assert.equal(await page.isVisible('#v2DiagSource'), true, 'the truth table lives under More');
        assert.equal(await page.isVisible('#v2EncoderProbe'), true, 'the probe lives under More');
        await page.click('[data-route="camera"]');
        await page.waitForTimeout(100);
        assert.equal(await page.isHidden('#v2MoreRoute'), true);
        assert.equal(await page.isVisible('#v2StreamTiers'), true);
        const mainScreen = await page.evaluate(() =>
          document.getElementById('v2CameraRoute').contains(document.getElementById('v2DiagSource')));
        assert.equal(mainScreen, false, 'no truth table on the main screen');
        await page.close();
      });
    });
}

test('the hidden attribute really hides — no author display rule may defeat it',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // The bug this exists for: #v2Reticle carried `display: grid`, which
    // outranks the UA stylesheet's [hidden] rule, so the box stayed on screen
    // with the attribute faithfully set. Every hideable element is checked
    // here rather than one at a time.
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(300);
      const showing = await page.evaluate(() =>
        [...document.querySelectorAll('[hidden]')]
          .filter((el) => getComputedStyle(el).display !== 'none')
          .map((el) => el.id || el.className || el.tagName));
      assert.deepEqual(showing, [], `these are hidden in name only: ${showing.join(', ')}`);
      await page.close();
    });
  });

test('the camera goes live and the HUD carries measured truth (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      await page.click('#v2EnableCamera');
      // The fake device negotiates quickly; a real one can take seconds.
      await page.waitForFunction(() =>
        document.getElementById('v2HudState')?.textContent === 'LIVE', null, { timeout: 8000 });

      // Let the frame-rate meter accumulate presented frames.
      await page.waitForTimeout(2500);
      const hud = await page.evaluate(() => ({
        state: document.getElementById('v2HudState').textContent,
        source: document.getElementById('v2HudSource').textContent,
        fps: document.getElementById('v2HudFps').textContent,
        diag: document.getElementById('v2DiagSource').textContent,
        capability: document.getElementById('v2DiagCapability').textContent,
        enableHidden: document.getElementById('v2EnableCamera').hidden,
        switchEnabled: !document.getElementById('v2SwitchCamera').disabled
      }));
      assert.equal(hud.state, 'LIVE');
      assert.match(hud.source, /^\d+×\d+$/, `the negotiated size should be numbers, got "${hud.source}"`);
      assert.match(hud.fps, /^\d+(\.\d+)? fps$/, `delivered fps should be measured, got "${hud.fps}"`);
      assert.match(hud.diag, /^\d+×\d+ · \d+(\.\d+)? delivered fps/,
        'the SOURCE row carries size and measured rate together');
      assert.match(hud.diag, bootLabelRe,
        'the live-source policy names itself — a SOURCE below CAPABILITY is healthy, not flagged');
      // CAPABILITY is a fact of its own: numbers where the browser exposes
      // them, an honest "not exposed" where it does not — never a dash once
      // the camera is live.
      assert.match(hud.capability, /advertised maximum|measured maximum|measuring|not exposed/,
        `the CAPABILITY row must commit, got "${hud.capability}"`);
      assert.equal(hud.enableHidden, true, 'the enable overlay hides once live');
      assert.equal(hud.switchEnabled, true);
      await page.close();
      await context.close();
    });
  }, );

test('Milestone B: the GPU pipeline renders truthfully (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    const { ironbowColor } = await import('../.test-build/vision/motion-ironbow.js');
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      page.on('download', () => { /* the photo triggers a real download; discard it */ });
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      // The strip exists before the camera does — it is built from FILTERS at
      // boot, and the photo control is honestly disabled until frames exist.
      const boot = await page.evaluate(() => ({
        filters: [...document.querySelectorAll('#v2FilterStrip [data-filter]')]
          .map((b) => b.dataset.filter),
        active: [...document.querySelectorAll('#v2FilterStrip .active')]
          .map((b) => b.dataset.filter),
        photoDisabled: document.getElementById('v2PhotoButton').disabled,
        canvasHidden: document.getElementById('v2PreviewCanvas').hidden,
        stage: document.getElementById('v2Stage').textContent
      }));
      // Built-ins first, then the starter lens a fresh device seeds, then Custom +.
      assert.deepEqual(boot.filters.slice(0, 23),
        ['rgb', 'ironbow', 'difference', 'motion', 'speed', 'trails', 'motionemboss', 'blip', 'keepshape', 'ghost', 'chrono',
          'slitscan', 'edges', 'emboss', 'hidecolor', 'grid', 'poly', 'cel', 'ink', 'wash', 'amplify',
          'flow', 'background'],
        'the strip mirrors the FILTERS registry, in order');
      assert.deepEqual(boot.active, ['rgb'], 'RGB is the default filter');
      assert.equal(boot.photoDisabled, true, 'no photo before the camera is live');
      assert.equal(boot.canvasHidden, true, 'no canvas over the video until a real render');
      assert.ok(!/WebGL is unavailable/.test(boot.stage),
        `WebGL must initialise in this browser, stage says: "${boot.stage}"`);

      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        document.getElementById('v2HudState')?.textContent === 'LIVE', null, { timeout: 8000 });
      // A rendered-fps number in the PREVIEW row is the proof frames are drawing.
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      const sampleCanvas = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const pixels = [];
        let maxChroma = 0;
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const d = ctx.getImageData(
              Math.floor((x + 0.5) * copy.width / 8),
              Math.floor((y + 0.5) * copy.height / 8), 1, 1).data;
            pixels.push([d[0], d[1], d[2]]);
            maxChroma = Math.max(maxChroma,
              Math.abs(d[0] - d[1]), Math.abs(d[1] - d[2]), Math.abs(d[0] - d[2]));
          }
        }
        return { pixels, maxChroma, hidden: canvas.hidden, width: canvas.width, height: canvas.height };
      });

      // RGB: the canvas is visible and carries the fake device's colours.
      const rgb = await sampleCanvas();
      assert.equal(rgb.hidden, false, 'the canvas unhides once frames render');
      assert.ok(rgb.maxChroma > 20,
        `RGB preserves colour — the fake pattern is not grey (chroma ${rgb.maxChroma})`);

      // One owner, observable end to end: the canvas draws at EXACTLY the
      // PREVIEW row's size, PREVIEW never exceeds SOURCE, PHOTO equals SOURCE.
      const rows = await page.evaluate(() => ({
        source: document.getElementById('v2DiagSource').textContent,
        preview: document.getElementById('v2DiagPreview').textContent,
        policy: document.getElementById('v2DiagPhotoPolicy').textContent,
        viewfinder: document.getElementById('v2DiagViewfinder').textContent
      }));
      const dims = (text) => text.match(/^(\d+)×(\d+)/).slice(1, 3).map(Number);
      const [sw, sh] = dims(rows.source);
      const [pw, ph] = dims(rows.preview);
      assert.equal(rgb.width, pw, 'the canvas width is the PREVIEW geometry, no private size');
      assert.equal(rgb.height, ph);
      assert.ok(pw <= sw && ph <= sh, `preview ${pw}×${ph} never exceeds the stream ${sw}×${sh}`);
      assert.equal(rows.policy, 'maximum available stream on shutter',
        'PHOTO POLICY is a policy, not a size — the live SOURCE owes it nothing');
      assert.match(rows.viewfinder, /^\d+×\d+ device px/,
        'the VIEWFINDER row is display geometry, stated as such');

      // Edges: the Sobel shader writes vec3(g) — every pixel exactly grey.
      await page.click('#v2FilterStrip [data-filter="edges"]');
      await page.waitForTimeout(600);
      const edges = await sampleCanvas();
      assert.ok(edges.maxChroma <= 2,
        `Sobel output is grey by construction, worst chroma ${edges.maxChroma}`);

      // Ironbow: every pixel must lie ON the legacy ramp — the LUT uploaded to
      // the GPU is ironbowColor itself, and no arbitrary colour (the fake
      // device's green, say) is anywhere near that ramp.
      await page.click('#v2FilterStrip [data-filter="ironbow"]');
      await page.waitForTimeout(600);
      const ironbow = await sampleCanvas();
      assert.ok(ironbow.maxChroma > 20, 'the ramp is colour, not grey');
      const ramp = [];
      for (let i = 0; i < 256; i++) ramp.push(ironbowColor(i / 255));
      const offRamp = ironbow.pixels.filter(([r, g, b]) => {
        let best = Infinity;
        for (const [rr, rg, rb] of ramp) {
          best = Math.min(best, Math.hypot(r - rr, g - rg, b - rb));
        }
        return best > 20;
      });
      assert.equal(offRamp.length, 0,
        `every ironbow pixel sits on the legacy ramp, off-ramp: ${JSON.stringify(offRamp.slice(0, 3))}`);

      // Photo: the shutter's temporary maximum-stream window. The saved size
      // is whatever the camera actually granted — never less than the live
      // stream had, never a request taken on faith — and the whole timeline
      // is measured.
      await page.click('#v2PhotoButton');
      // A GENEROUS BUDGET, and the reason is the renderer rather than the app.
      // The quality search awaits a toBlob and a createImageBitmap per probe,
      // and every await yields to the preview loop — which in SwiftShader
      // draws a 3840×2160 frame in well over a second. Measured: the search's
      // own work is 15 ms in isolation, and 17 SECONDS here, all of it other
      // people's frames. On hardware those yields are a frame each.
      await page.waitForFunction(() =>
        (document.getElementById('v2PhotoResult')?.textContent ?? '').startsWith('Saved'),
        null, { timeout: 60000 });
      const line = await page.textContent('#v2PhotoResult');
      const [savedW, savedH] = dims(line.replace(/^Saved /, ''));
      assert.ok(
        Math.min(savedW, savedH) >= Math.min(sw, sh) && Math.max(savedW, savedH) >= Math.max(sw, sh),
        `the shutter never saves less than the live stream had, got "${line}" against ${sw}×${sh}`);
      assert.match(line,
        /the (largest stream the camera granted for this shot|camera kept its current mode|camera declined a larger mode)/,
        `the escalation outcome is reported honestly, got "${line}"`);
      const timing = await page.textContent('#v2PhotoTiming');
      assert.match(timing, /Max frame ready \+\d+ ms/, 'the shutter timeline is instrumented');
      assert.match(timing, /Total \d+ ms/);

      // THE SHOT IS HELD WHERE IT CAN BE LOOKED AT. The default shutter no
      // longer leaves the photo only on the Captures card: the file goes on
      // screen first, and the card says so instead of offering a Share button
      // for a picture the review is still able to change.
      await page.waitForSelector('#v2Review:not([hidden])', { timeout: 5000 });
      // Maximum-quality export can finish before the asynchronous review decode.
      await page.waitForFunction(() =>
        document.getElementById('v2ReviewNote')?.textContent.startsWith('Held — '),
        null, { timeout: 30000 });
      // HEADLESS CHROMIUM CANNOT SHARE AT ALL, so the Save button is hidden
      // here and a sentence takes its place. That is the honest branch, not a
      // broken one — iOS, where the app is used, always has a share sheet —
      // so what is asserted is that the two agree with each other.
      const canShare = await page.evaluate(() =>
        typeof navigator.share === 'function');
      const review = await page.evaluate(() => ({
        note: document.getElementById('v2ReviewNote')?.textContent ?? '',
        width: document.getElementById('v2ReviewCanvas').width,
        height: document.getElementById('v2ReviewCanvas').height,
        mainShareHidden: document.getElementById('v2SharePhoto').hidden,
        saveHidden: document.getElementById('v2ReviewSave').hidden
      }));
      assert.match(line, / · held for review$/,
        `the Captures card says where the photo actually is, got "${line}"`);
      assert.equal(review.mainShareHidden, true,
        'one photo, one Share button — the card does not offer a second one');
      // THE REVIEW SHOWS THIS FILE, at the size a screen can use. It used to
      // be sized to the file itself, which on a 36 MP frame is 128 MB of
      // canvas for a 430-point screen — and enough of those at once is what
      // killed the web process on the device. What has to hold is that it is
      // still THIS picture: capped on its longest edge, and the same shape.
      const cap = 2048;
      const longest = Math.max(savedW, savedH);
      const expected = longest <= cap
        ? [savedW, savedH]
        : [Math.round(savedW * cap / longest), Math.round(savedH * cap / longest)];
      assert.deepEqual([review.width, review.height], expected,
        `the review canvas is this file, fitted to a screen, got ${review.width}×${review.height}`);
      assert.ok(Math.abs(review.width / review.height - savedW / savedH) < 0.01,
        'and the same shape as it, so it is not some other crop of the frame');
      assert.ok(Math.max(review.width, review.height) <= cap,
        'never larger than a screen can use, whatever the camera produced');
      assert.match(review.note, /^Held — /,
        `the review never says "Saved" for a file nothing has written, got "${review.note}"`);
      assert.match(review.note, /nothing has been written yet/);
      assert.equal(review.saveHidden, !canShare,
        'the held shot is shareable exactly where the platform can share it');
      if (!canShare) {
        assert.match(review.note, /cannot be shared here/,
          'and where it cannot, the review says so rather than going quiet');
      }

      // A CHANGED SETTING RE-RUNS THE CAPTURE. What this measures is the
      // geometry: the re-run must use the size the shutter HELD, not re-resolve
      // from the live stream that has since been restored to something smaller.
      await page.click('.legacy-edits summary');
      await page.click('#v2ReviewClarity [data-clarity="high"]');
      // 'busy' is the re-capture's own signal, and the only one that works on
      // a platform where the Save button never appears.
      await page.waitForFunction(() => {
        const note = document.getElementById('v2ReviewNote')?.textContent ?? '';
        return note.startsWith('Held — ')
          && !document.getElementById('v2Review').classList.contains('busy');
      }, null, { timeout: 90000 });
      const reshot = await page.evaluate(() => ({
        note: document.getElementById('v2ReviewNote')?.textContent ?? '',
        width: document.getElementById('v2ReviewCanvas').width,
        height: document.getElementById('v2ReviewCanvas').height,
        settingsActive: document.querySelector('#v2ClarityRow .active')?.dataset.clarity ?? '',
        reviewActive: document.querySelector('#v2ReviewClarity .active')?.dataset.clarity ?? ''
      }));
      // THE GEOMETRY THE SHUTTER HELD, which is what this measures — the
      // re-run must not re-resolve against the live stream that has since
      // been restored to something smaller. The FILE's size is on the line;
      // the canvas is the same screen fit as before.
      assert.match(reshot.note, new RegExp(`^Held — ${savedW}×${savedH} · `),
        `the re-capture keeps the held photo geometry, got "${reshot.note}"`);
      assert.deepEqual([reshot.width, reshot.height], expected,
        'and is shown at the same screen fit');
      assert.equal(reshot.reviewActive, 'high');
      assert.equal(reshot.settingsActive, 'high',
        'two rows of clarity buttons, one idea of which level is on');

      // RETAKE MEANS RETAKE. A discard that left the file shareable on the
      // card behind would not be one.
      await page.click('#v2ReviewRetake');
      // waitForSelector waits for VISIBLE, which a hidden element never is.
      await page.waitForFunction(() =>
        document.getElementById('v2Review').hidden === true, null, { timeout: 3000 });
      const dropped = await page.evaluate(() => ({
        shareHidden: document.getElementById('v2SharePhoto').hidden,
        line: document.getElementById('v2PhotoResult')?.textContent ?? ''
      }));
      assert.equal(dropped.shareHidden, true,
        'a retaken photo leaves no Share button behind it');
      assert.match(dropped.line, /^Retaken — /, `got "${dropped.line}"`);
      // The truth table renders on a throttle, so give the row its beat.
      await page.waitForFunction(([w, h]) =>
        (document.getElementById('v2DiagLastPhoto')?.textContent ?? '').startsWith(`${w}×${h}`),
        [savedW, savedH], { timeout: 3000 });

      // The live stream comes back RESPONSIVE: the engine restores the
      // remembered SHORT SIDE (the exact mode is the browser's choice — the
      // fake device comes back 1280×720 for a 960×720 start, measured), and
      // the stream must have left the capture mode when one was entered.
      const escalated = savedW !== sw || savedH !== sh;
      await page.waitForFunction(([shortSide, wasEscalated, capW, capH, label]) => {
        const text = document.getElementById('v2DiagSource')?.textContent ?? '';
        const m = text.match(/^(\d+)×(\d+)/);
        if (!m) return false;
        const w = Number(m[1]);
        const h = Number(m[2]);
        if (Math.min(w, h) !== shortSide) return false;
        if (wasEscalated && w === capW && h === capH) return false;
        return new RegExp(label).test(text);
      }, [Math.min(sw, sh), escalated, savedW, savedH, BOOT_TIER_LABEL], { timeout: 10000 });

      // And the preview follows the RESTORED stream through the one owner:
      // the canvas matches the PREVIEW row exactly, at the same short side.
      await page.waitForTimeout(600);
      const after = await sampleCanvas();
      const [rpw, rph] = dims(await page.textContent('#v2DiagPreview'));
      assert.equal(after.width, rpw, 'the canvas tracks the PREVIEW geometry after a photo');
      assert.equal(after.height, rph);
      assert.equal(Math.min(after.width, after.height), Math.min(pw, ph),
        'the preview short side comes back with the restored stream');

      await page.close();
      await context.close();
    });
  });

test('Milestone D: Motion renders honest frame change on the GPU (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    const { ironbowColor } = await import('../.test-build/vision/motion-ironbow.js');
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      await page.click('#v2FilterStrip [data-filter="difference"]');
      // Let history warm up past the first-frame artefact and settle.
      await page.waitForTimeout(900);
      const seen = await page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const pixels = [];
        for (let y = 0; y < 6; y++) {
          for (let x = 0; x < 6; x++) {
            const d = ctx.getImageData(
              Math.floor((x + 0.5) * copy.width / 6),
              Math.floor((y + 0.5) * copy.height / 6), 1, 1).data;
            pixels.push([d[0], d[1], d[2]]);
          }
        }
        return {
          pixels,
          photoDisabled: document.getElementById('v2PhotoButton').disabled,
          analysisRow: document.getElementById('v2DiagAnalysis').textContent
        };
      });
      // Every Motion pixel is a point on the ramp: still regions at its dark
      // foot, the fake device's moving pattern lighting up — no colour that
      // is not a measured change.
      const ramp = [];
      for (let i = 0; i < 256; i++) ramp.push(ironbowColor(i / 255));
      const offRamp = seen.pixels.filter(([r, g, b]) => {
        let best = Infinity;
        for (const [rr, rg, rb] of ramp) {
          best = Math.min(best, Math.hypot(r - rr, g - rg, b - rb));
        }
        return best > 22;
      });
      assert.equal(offRamp.length, 0,
        `Motion pixels sit on the ramp, off: ${JSON.stringify(offRamp.slice(0, 3))}`);
      // The shutter is NOT taken away any more. Motion's history lives at
      // ANALYSIS resolution, so a full-sensor still of it enlarges that memory
      // rather than adding detail — the note says so, and the choice is the
      // photographer's (Joshua, 2026-09-02: "still want pictures enabled").
      assert.equal(seen.photoDisabled, false, 'a still can be taken like any other filter');
      assert.match(seen.analysisRow, /holding frame history/,
        'the ANALYSIS row says its buffer is in use');

      // Back to RGB: the photo returns with the capability.
      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.waitForFunction(() =>
        document.getElementById('v2PhotoButton').disabled === false, null, { timeout: 3000 });

      await page.close();
      await context.close();
    });
  });

test('the stream tier renegotiates the LIVE stream and the row measures it (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      const tiers = await page.evaluate(() =>
        [...document.querySelectorAll('#v2StreamTiers [data-stream-tier]')]
          .map((b) => b.dataset.streamTier));
      assert.deepEqual(tiers, ['720', '1080', '2k', '4k', 'maximum'],
        'the tier strip mirrors STREAM_TIERS, in order');
      await page.waitForFunction((label) =>
        new RegExp(label).test(document.getElementById('v2DiagSource')?.textContent ?? ''),
        BOOT_TIER_LABEL, { timeout: 3000 });

      // A class the camera cannot fill shows RED and answers a tap with a
      // 5 s toast instead of applying; no standing text under the strip.
      // Read the CAPABILITY row the app itself reads, so the check holds
      // whether or not this browser exposes capability.
      const availability = await page.evaluate(() => {
        const cap = document.getElementById('v2DiagCapability')?.textContent ?? '';
        const m = cap.match(/^(\d+)×(\d+)/);
        const button = (id) => document.querySelector(`[data-stream-tier="${id}"]`);
        return {
          capShort: m ? Math.min(Number(m[1]), Number(m[2])) : null,
          fourKRed: button('4k')?.classList.contains('unavailable') ?? null,
          fourKDisabled: button('4k')?.disabled ?? null,
          maxRed: button('maximum')?.classList.contains('unavailable') ?? null,
          toastHidden: document.getElementById('v2Toast')?.hidden ?? null
        };
      });
      assert.equal(availability.maxRed, false, 'MAX is always this camera\'s own largest');
      assert.equal(availability.fourKDisabled, false,
        'unavailable tiers stay tappable — the tap explains via toast');
      assert.equal(availability.toastHidden, true, 'no toast until someone taps');
      if (availability.capShort !== null) {
        const expectRed = availability.capShort < 3240;
        assert.equal(availability.fourKRed, expectRed,
          `capability short side ${availability.capShort} vs the 4K class (3240)`);
        if (expectRed) {
          await page.click('[data-stream-tier="4k"]');
          const toast = await page.evaluate(() => ({
            hidden: document.getElementById('v2Toast')?.hidden ?? null,
            text: document.getElementById('v2Toast')?.textContent ?? '',
            active: document.querySelector('#v2StreamTiers .active')?.dataset.streamTier ?? null
          }));
          assert.equal(toast.hidden, false, 'a tap on a red tier answers with the toast');
          assert.match(toast.text, /not available/, 'the toast names the reason');
          // Still on whatever it booted with — the point is that a refused
          // tap changes NOTHING, not that the boot tier is any one value.
          assert.equal(toast.active, DEFAULT_STREAM_TIER,
            'a refused tier is never applied');
        }
      } else {
        assert.equal(availability.fourKRed, false,
          'unknown capability flags nothing — that would state an unmeasured fact');
      }

      // Up to 1080: a deliberate choice, applied to the RUNNING track, and
      // the SOURCE row reports the measured stream — never the request.
      await page.click('[data-stream-tier="1080"]');
      await page.waitForFunction(() => {
        const text = document.getElementById('v2DiagSource')?.textContent ?? '';
        const m = text.match(/^(\d+)×(\d+)/);
        return m !== null
          && Math.min(Number(m[1]), Number(m[2])) === 1080
          && /1080-class live stream/.test(text);
      }, null, { timeout: 8000 });

      // And back down — the boot tier is one tap away, and the preview follows
      // the stream through both changes via the one geometry owner.
      await page.click('[data-stream-tier="720"]');
      await page.waitForFunction(() => {
        const text = document.getElementById('v2DiagSource')?.textContent ?? '';
        const m = text.match(/^(\d+)×(\d+)/);
        return m !== null
          && Math.min(Number(m[1]), Number(m[2])) === 720
          && /responsive live stream/.test(text);
      }, null, { timeout: 8000 });
      await page.waitForTimeout(600);
      const canvas = await page.evaluate(() => document.getElementById('v2PreviewCanvas').width);
      const preview = Number((await page.textContent('#v2DiagPreview')).match(/^(\d+)×/)[1]);
      assert.equal(canvas, preview, 'the preview tracks the geometry through tier changes');

      await page.close();
      await context.close();
    });
  });

test('Milestone D: Speed and Trails carry their memory in a state pass at ANALYSIS size (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    const { ironbowColor } = await import('../.test-build/vision/motion-ironbow.js');
    const ramp = [];
    for (let i = 0; i < 256; i++) ramp.push(ironbowColor(i / 255));
    const onRamp = ([r, g, b]) => ramp.some(([rr, gg, bb]) =>
      Math.abs(rr - r) <= 10 && Math.abs(gg - g) <= 10 && Math.abs(bb - b) <= 10);
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      const sample = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const pixels = [];
        for (let y = 0; y < 6; y++) {
          for (let x = 0; x < 6; x++) {
            const d = ctx.getImageData(
              Math.floor((x + 0.5) * copy.width / 6),
              Math.floor((y + 0.5) * copy.height / 6), 1, 1).data;
            pixels.push([d[0], d[1], d[2]]);
          }
        }
        return {
          pixels,
          drawn: pixels.some(([r, g, b]) => r + g + b > 0),
          photoDisabled: document.getElementById('v2PhotoButton').disabled,
          analysisRow: document.getElementById('v2DiagAnalysis').textContent,
          note: document.getElementById('v2FilterNote').textContent,
          stage: document.getElementById('v2Stage').textContent
        };
      });

      for (const id of ['speed', 'trails']) {
        await page.click(`#v2FilterStrip [data-filter="${id}"]`);
        // Let the state pass run for a while: the fake device's moving
        // pattern feeds real change into the accumulation.
        await page.waitForTimeout(1200);
        const seen = await sample();
        assert.ok(!/shader failed/.test(seen.stage), `${id}: shaders compile and link, got "${seen.stage}"`);
        assert.ok(seen.drawn, `${id}: the state-fed display pass draws pixels`);
        const offRamp = seen.pixels.filter((p) => !onRamp(p));
        assert.equal(offRamp.length, 0,
          `${id}: every pixel is a point on the ramp — nothing but measured state, off-ramp: ${JSON.stringify(offRamp.slice(0, 3))}`);
        assert.equal(seen.photoDisabled, false, `${id} can save a still like any other filter`);
        assert.match(seen.analysisRow, /holding frame history/, `${id} states where its history lives`);
        assert.match(seen.note, /ANALYSIS resolution/, `${id}'s note names its resolution`);
      }

      // (Accumulation itself is proven under controlled frames in the
      // renderer-contract test below; the fake camera's animation timing is
      // not a fair judge of it.)

      // RGB has no state and re-enables the shutter.
      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.getElementById('v2PhotoButton').disabled), false);
      await page.close();
      await context.close();
    });
  });

test('temporal filters compare a frame against the SAME frame, not its mirror (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // A vertical gradient is the sharpest possible mirror detector: compared
    // against itself it is all zero; compared against its flip it is bright
    // at both ends. Measured on device before this test existed: Motion,
    // Speed and Trails all rendered a kaleidoscope — the frame against its
    // own upside-down history.
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(300);
      const result = await page.evaluate(async () => {
        const { GlRenderer } = await import('/app/v2/render/gl-renderer.js');
        const target = document.createElement('canvas');
        const renderer = new GlRenderer(target);
        if (renderer.unavailableReason) return { unavailable: renderer.unavailableReason };
        const source = document.createElement('canvas');
        source.width = 128;
        source.height = 96;
        const ctx = source.getContext('2d');
        const paint = (shift) => {
          const g = ctx.createLinearGradient(0, 0, 0, 96);
          g.addColorStop(0, '#000');
          g.addColorStop(1, '#fff');
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, 128, 96);
          // A bright bar whose position we can move to create REAL change.
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 10 + shift, 128, 6);
        };
        const size = { width: 128, height: 96 };
        const readMean = () => {
          const copy = document.createElement('canvas');
          copy.width = target.width;
          copy.height = target.height;
          const c = copy.getContext('2d');
          c.drawImage(target, 0, 0);
          const d = c.getImageData(0, 0, copy.width, copy.height).data;
          let sum = 0;
          for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
          return sum / (d.length / 4) / 3;
        };
        const out = {};
        for (const id of ['difference', 'speed', 'trails']) {
          // Warm up: identical frames, so history and state hold THIS frame.
          paint(0);
          for (let i = 0; i < 6; i++) {
            renderer.uploadFrame(source);
            renderer.render(id, size, size);
            renderer.snapshotHistory(size);
          }
          const still = readMean();
          // Now real motion: the bar moves 20 px.
          paint(20);
          renderer.uploadFrame(source);
          renderer.render(id, size, size);
          renderer.snapshotHistory(size);
          const moved = readMean();
          // Then the scene holds still again: Motion forgets at once, a
          // trail lingers (decays by 0.94 a frame), Speed's average fades.
          paint(20);
          renderer.uploadFrame(source);
          renderer.render(id, size, size);
          renderer.snapshotHistory(size);
          out[id] = { still, moved, after: readMean() };
        }
        return out;
      });
      assert.equal(result.unavailable, undefined, `renderer must be available, got "${result.unavailable}"`);
      for (const id of ['difference', 'speed', 'trails']) {
        const { still, moved } = result[id];
        // The Ironbow ramp's foot is near-black; a frame against itself must sit there.
        assert.ok(still < 30,
          `${id}: a static frame must read dark, got mean ${still.toFixed(1)} — a mirror comparison lights the gradient's ends`);
        assert.ok(moved > still + 5,
          `${id}: real motion must register, still ${still.toFixed(1)} vs moved ${moved.toFixed(1)}`);
      }
      // Memory is the difference between the three: one still frame after
      // the motion, Motion has forgotten it while Trails still shows it.
      assert.ok(result.difference.after < result.difference.moved,
        'Motion compares two frames only — a still frame after motion reads dark again');
      assert.ok(result.trails.after > result.difference.after + 5,
        `Trails keep the motion the frame pair has forgotten: trails ${result.trails.after.toFixed(1)} vs motion ${result.difference.after.toFixed(1)}`);
      assert.ok(result.trails.after <= result.trails.moved + 1,
        'a trail only ever decays once the motion stops');
      await page.close();
    });
  });

test('Milestone E: the lens workbench edits a live custom lens with exact numbers, saves, imports (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      // A fresh device carries the starter lens and the Custom + entry.
      const STARTERS = ['Survey', 'Cloud Sort', 'Cloud Storm', 'Blueprint', 'Prism', 'Blue Antenna', 'Coloring Book Style', 'Colour Splash', 'Colour Hide',
        'Paper → Pink', 'Hue Map', 'Colour Strength', 'Rare Colour',
        'Background Subtract', 'Rarity Map', 'Inverted Brightness', 'Relief',
        'Camouflage Breaker', 'Colour Edges', 'Red Channel'];
      const strip = await page.evaluate(() => ({
        lenses: [...document.querySelectorAll('#v2FilterStrip [data-filter^="lens:"]')].map((b) => b.textContent),
        custom: Boolean(document.querySelector('#v2FilterStrip [data-lens-new]')),
        stored: JSON.parse(localStorage.getItem('vss.lenses.v1') ?? '[]').map((l) => l.name)
      }));
      assert.deepEqual(strip.lenses, STARTERS, 'the whole starter pack is offered');
      assert.equal(strip.custom, true, 'Custom + is a first-class entry');
      assert.deepEqual(strip.stored, STARTERS, 'stored under the key the legacy app reads');

      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      // The starter lens renders: pixels on ITS ramp (cream to ink), and a
      // photo is allowed because edges recompute at full size.
      await page.click('#v2FilterStrip [data-filter="lens:lens-mtjarl1w-pcpts4"]');
      await page.waitForTimeout(700);
      const book = await page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const d = ctx.getImageData(0, 0, copy.width, copy.height).data;
        let cream = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] > 190 && d[i + 2] > 170) cream++;
        return {
          creamShare: cream / (d.length / 4),
          photoEnabled: !document.getElementById('v2PhotoButton').disabled,
          note: document.getElementById('v2FilterNote').textContent,
          editVisible: !document.getElementById('v2LensEdit').hidden
        };
      });
      assert.ok(book.creamShare > 0.2, `flat regions paint the cream foot of the ramp, got ${book.creamShare.toFixed(2)}`);
      assert.equal(book.photoEnabled, true, 'an edges lens takes stills');
      // The strip leads with the lens's own sentence; the technical reading
      // moved to the workbench, next to the numbers it describes.
      assert.match(book.note, /Ink lines on cream/, 'the strip says what the lens DOES');
      assert.equal(book.editVisible, true);

      // Custom +: a new draft becomes the active filter at once; the number
      // field sets an EXACT value the slider cannot reach.
      await page.click('[data-lens-new]');
      await page.waitForTimeout(200);
      const opened = await page.evaluate(() => ({
        shown: true,
        active: document.querySelector('#v2FilterStrip .active')?.dataset.filter ?? '',
        pairs: document.querySelectorAll('#v2LensWorkbench input[type="range"]').length,
        numbers: document.querySelectorAll('#v2LensWorkbench input[type="number"]').length
      }));
      assert.equal(await page.isVisible('#v2LensWorkbench'), true);
      assert.match(opened.active, /^lens:/, 'the draft previews live as the active filter');
      assert.ok(opened.numbers >= opened.pairs, 'every slider has a paired number field');
      await page.fill('#v2LensName', 'Probe lens');
      await page.fill('#v2LensHighNumber', '255');
      await page.dispatchEvent('#v2LensHighNumber', 'change');
      await page.waitForTimeout(150);
      const exact = await page.evaluate(() => ({
        slider: document.getElementById('v2LensHighRange').value,
        describe: document.getElementById('v2LensDescribe').textContent
      }));
      assert.equal(exact.slider, '255', 'the slider follows the exact number');
      assert.match(exact.describe, /0–255/, 'the lens now reads 255, not 254 or 256');

      await page.click('#v2LensSave');
      await page.waitForTimeout(200);
      const saved = await page.evaluate(() => ({
        names: JSON.parse(localStorage.getItem('vss.lenses.v1') ?? '[]').map((l) => l.name),
        strip: [...document.querySelectorAll('#v2FilterStrip [data-filter^="lens:"]')].map((b) => b.textContent)
      }));
      assert.deepEqual(saved.names, [...STARTERS, 'Probe lens']);
      assert.deepEqual(saved.strip, [...STARTERS, 'Probe lens']);

      // 🔄 Reverse: the same colours, read the other way.
      const before = await page.evaluate(() =>
        [...document.querySelectorAll('#v2LensStops input[type="color"]')].map((i) => i.value));
      await page.click('#v2LensReverse');
      await page.waitForTimeout(150);
      const after = await page.evaluate(() => ({
        colors: [...document.querySelectorAll('#v2LensStops input[type="color"]')].map((i) => i.value),
        positions: [...document.querySelectorAll('#v2LensStops input[type="number"]')].map((i) => Number(i.value))
      }));
      assert.deepEqual(after.colors, [...before].reverse(), 'reverse flips the ramp order');
      assert.deepEqual(after.positions, [0, 1], 'the ends stay the ends');

      // Guides: composition overlays, chosen from the registry row.
      const guideIds = await page.evaluate(() =>
        [...document.querySelectorAll('#v2GuideRow [data-guide]')].map((b) => b.dataset.guide));
      assert.deepEqual(guideIds, ['off', 'center', 'thirds', 'phi', 'diagonals', 'grid4', 'square']);
      assert.equal(await page.evaluate(() =>
        document.querySelectorAll('#v2Guides line').length), 0, 'Off draws nothing at all');
      await page.click('[data-guide="thirds"]');
      await page.waitForTimeout(300);
      const thirds = await page.evaluate(() => ({
        lines: [...document.querySelectorAll('#v2Guides line')].map((l) => l.getAttribute('x1')),
        note: document.getElementById('v2GuideNote').textContent
      }));
      assert.equal(await page.isVisible('#v2Guides'), true);
      assert.equal(thirds.lines.length, 4, 'four lines make the thirds');
      // Back to Off and the lines really leave the picture.
      await page.click('[data-guide="off"]');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() =>
        document.querySelectorAll('#v2Guides line').length), 0, 'Off clears what a guide drew');
      await page.click('[data-guide="thirds"]');
      await page.waitForTimeout(300);
      assert.match(thirds.note, /Rule of thirds/);

      // A guide alone never puts a marker in the middle of the picture.
      await page.click('[data-guide="center"]');
      await page.waitForTimeout(300);
      // Rendered visibility, never the attribute: the attribute was set and
      // ignored once already, and a test that reads it back learns nothing.
      assert.equal(await page.isVisible('#v2Reticle'), false,
        'choosing a guide must not summon the reticle');

      // The reticle is its own toggle, and its ring is the sample patch.
      await page.click('#v2ReticleToggle');
      await page.waitForTimeout(300);
      const centre = await page.evaluate(() => {
        const ring = document.getElementById('v2PatchRing');
        const box = document.getElementById('v2Viewfinder');
        return {
          pressed: document.getElementById('v2ReticleToggle').getAttribute('aria-pressed'),
          ringWidth: ring.getBoundingClientRect().width,
          ringHeight: ring.getBoundingClientRect().height,
          boxW: box.clientWidth,
          boxH: box.clientHeight
        };
      });
      assert.equal(await page.isVisible('#v2Reticle'), true, 'the toggle shows the reticle');
      assert.equal(await page.isVisible('#v2PatchRing'), true, 'ring and all');
      assert.equal(centre.pressed, 'true', 'and says so to a screen reader');
      assert.ok(Math.abs(centre.ringWidth - centre.ringHeight) < 1.5,
        `the ring is square on screen: ${centre.ringWidth} × ${centre.ringHeight}`);
      assert.ok(centre.ringWidth > 0 && centre.ringWidth < centre.boxW / 4,
        'the ring is the small patch it claims to be');

      // Toggled back off it leaves — but an ARMED PICKER still gets its target.
      await page.click('#v2ReticleToggle');
      await page.waitForTimeout(250);
      assert.equal(await page.isVisible('#v2Reticle'), false, 'off means off — on the screen, not just in an attribute');

      // The colour picker reads the CAMERA FRAME through the cover crop.
      await page.click('#v2PickColor');
      await page.waitForTimeout(150);
      const armed = await page.evaluate(() => ({
        picking: document.getElementById('v2Viewfinder').classList.contains('picking'),
        hex: document.getElementById('v2PickerHex').textContent
      }));
      assert.equal(await page.isVisible('#v2PickerCard'), true);
      assert.equal(await page.isVisible('#v2Reticle'), true,
        'arming the picker shows its target, toggle or not');
      assert.equal(armed.picking, true, 'the viewfinder becomes a target');
      assert.equal(armed.hex, '—', 'nothing is claimed before a tap');

      const boxCentre = await page.evaluate(() => {
        const vf = document.getElementById('v2Viewfinder');
        return { w: vf.clientWidth, h: vf.clientHeight };
      });
      await page.mouse.click(boxCentre.w / 2, 300);
      await page.waitForTimeout(200);
      const picked = await page.evaluate(() => ({
        hex: document.getElementById('v2PickerHex').textContent,
        swatch: document.getElementById('v2PickerSwatch').style.background,
        detail: document.getElementById('v2PickerDetail').textContent,
        addEnabled: !document.getElementById('v2PickerAddStop').disabled
      }));
      assert.match(picked.hex, /^#[0-9A-F]{6}$/, `a real reading, got "${picked.hex}"`);
      assert.ok(picked.swatch.length > 0, 'the swatch shows the sampled colour');
      assert.match(picked.detail, /9×9 patch of camera pixels/, 'the reading says what it averaged');
      assert.match(picked.detail, /luma \d+/);
      assert.equal(picked.addEnabled, true, 'a sampled colour can become a ramp stop');

      const stopsBefore = await page.evaluate(() =>
        document.querySelectorAll('#v2LensStops .lens-stop').length);
      await page.click('#v2PickerAddStop');
      await page.waitForTimeout(150);
      const added = await page.evaluate(() => ({
        stops: document.querySelectorAll('#v2LensStops .lens-stop').length,
        colors: [...document.querySelectorAll('#v2LensStops input[type="color"]')].map((i) => i.value)
      }));
      assert.equal(added.stops, stopsBefore + 1, 'the sample joins the ramp');
      assert.ok(added.colors.includes(picked.hex.toLowerCase()), 'with the colour that was read');
      // "Sample centre" reads the middle of the frame — the reticle's spot.
      await page.evaluate(() => {
        document.getElementById('v2PickerHex').textContent = '—';
      });
      await page.click('#v2PickerCentre');
      await page.waitForTimeout(200);
      assert.match(await page.textContent('#v2PickerHex'), /^#[0-9A-F]{6}$/,
        'the centre button samples without a tap');

      await page.click('#v2PickerClose');
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2Viewfinder').classList.contains('picking')), false);
      await page.click('#v2LensSave');
      await page.waitForTimeout(150);

      // Import Joshua's file through the real file input.
      await page.setInputFiles('#v2LensImport',
        fileURLToPath(new URL('../docs/lenses/coloring-book-style.lens.json', import.meta.url)));
      await page.waitForTimeout(300);
      const imported = await page.evaluate(() => ({
        count: JSON.parse(localStorage.getItem('vss.lenses.v1') ?? '[]').length,
        active: document.querySelector('#v2FilterStrip .active')?.dataset.filter ?? ''
      }));
      assert.equal(imported.count, STARTERS.length + 1, 'the same lens id replaces rather than duplicates');
      assert.equal(imported.active, 'lens:lens-mtjarl1w-pcpts4', 'the import becomes the active filter');

      // Lenses survive a reload — the strip is built from storage.
      await page.reload();
      await page.waitForTimeout(400);
      const again = await page.evaluate(() => ({
        lenses: [...document.querySelectorAll('#v2FilterStrip [data-filter^="lens:"]')].map((b) => b.textContent),
        guide: document.querySelector('#v2GuideRow .active')?.dataset.guide ?? '',
        reticle: document.getElementById('v2ReticleToggle').classList.contains('active')
      }));
      assert.deepEqual(again.lenses, [...STARTERS, 'Probe lens']);
      assert.equal(again.guide, 'center', 'the chosen guide is remembered');
      assert.equal(again.reticle, false, 'and so is leaving the reticle off');
      await page.close();
      await context.close();
    });
  });

test('colour lenses: mask keeps the camera\'s colour, swap recolours, both take stills (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      const look = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        copy.getContext('2d').drawImage(canvas, 0, 0);
        const d = copy.getContext('2d').getImageData(0, 0, copy.width, copy.height).data;
        let drawn = 0;
        let coloured = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] + d[i + 1] + d[i + 2] > 0) drawn++;
          // A pixel whose channels differ is carrying colour, not grey.
          if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 12) coloured++;
        }
        return {
          drawn: drawn / (d.length / 4),
          coloured: coloured / (d.length / 4),
          photo: !document.getElementById('v2PhotoButton').disabled,
          note: document.getElementById('v2FilterNote').textContent,
          stage: document.getElementById('v2Stage').textContent
        };
      });

      for (const [id, expect] of [
        ['lens:lens-v2-colour-splash', /Keeps one colour and greys the rest/],
        ['lens:lens-v2-paper-pink', /paper white becomes pink/],
        ['lens:lens-v2-hue-map', /Every hue gets its own colour/],
        ['lens:lens-v2-rare-colour', /little else in view shares.*whole frame’s colours/s],
        ['lens:lens-v2-background-subtract', /prevailing colour.*whole frame’s colours/s]
      ]) {
        await page.click(`#v2FilterStrip [data-filter="${id}"]`);
        await page.waitForTimeout(700);
        const seen = await look();
        assert.ok(!/shader failed/i.test(seen.stage), `${id}: compiles, got "${seen.stage}"`);
        assert.ok(seen.drawn > 0.5, `${id}: draws a picture`);
        assert.equal(seen.photo, true, `${id}: a colour field is per-pixel, so stills are honest`);
        assert.match(seen.note, expect, `${id}: the note describes what the lens does`);
      }

      // A lens that needs a step explains itself, and the box can do the step.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-colour-splash"]');
      await page.waitForTimeout(500);
      const coach = await page.evaluate(() => ({
        shown: !document.getElementById('v2Coach').hidden,
        title: document.getElementById('v2CoachTitle').textContent,
        steps: document.querySelectorAll('#v2CoachSteps li').length,
        action: document.getElementById('v2CoachAction').textContent,
        note: document.getElementById('v2FilterNote').textContent
      }));
      assert.equal(coach.shown, true, 'a lens needing a reference colour coaches the first time');
      assert.match(coach.title, /Colour Splash/);
      assert.ok(coach.steps >= 3, 'with the steps to follow');
      assert.match(coach.action, /Pick a colour/);
      // And the note answers "is this working" with a number.
      assert.match(coach.note, /Matching \d+% of the frame right now/,
        `the live match share is reported, got "${coach.note}"`);

      // The action arms the picker rather than only describing it.
      await page.click('#v2CoachAction');
      await page.waitForTimeout(200);
      assert.equal(await page.isVisible('#v2PickerCard'), true, 'the tip does the thing');
      await page.click('#v2PickerClose');

      // Muted, it stays gone — including after a reload.
      await page.check('#v2CoachMute');
      await page.click('#v2CoachClose');
      await page.waitForTimeout(200);
      assert.equal(await page.isVisible('#v2Coach'), false, '"Got it" closes it');
      await page.reload();
      await page.waitForTimeout(500);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-colour-splash"]');
      await page.waitForTimeout(500);
      assert.equal(await page.isVisible('#v2Coach'), false,
        'don’t show this again means across launches');
      // A different kind of lens still coaches — muting is per tip, not global.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-rare-colour"]');
      await page.waitForTimeout(500);
      assert.equal(await page.isVisible('#v2Coach'), true, 'another tip is still offered');
      await page.click('#v2CoachClose');

      // Colour Splash is the mask mode: mostly grey, with matched colour kept.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-colour-splash"]');
      await page.waitForTimeout(700);
      const splash = await look();
      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.waitForTimeout(500);
      const raw = await look();
      assert.ok(splash.coloured < raw.coloured,
        `mask mutes what does not match: ${splash.coloured.toFixed(3)} vs raw ${raw.coloured.toFixed(3)}`);

      // Each lens describes ITSELF: three of these share a coaching tip, and
      // the note and title must still change with the lens.
      const described = [];
      for (const id of ['lens-v2-rare-colour', 'lens-v2-background-subtract', 'lens-v2-rarity-map']) {
        await page.click(`#v2FilterStrip [data-filter="lens:${id}"]`);
        await page.waitForTimeout(450);
        described.push(await page.evaluate(() =>
          document.getElementById('v2FilterNote').textContent));
      }
      assert.equal(new Set(described).size, 3,
        `each lens has its own description, got ${JSON.stringify(described)}`);

      // "Save as new" leaves the original alone.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-rarity-map"]');
      await page.waitForTimeout(300);
      await page.click('#v2LensEdit');
      await page.waitForTimeout(300);
      assert.equal(await page.isVisible('#v2LensOrigin'), true, 'a starter says it is one');
      await page.fill('#v2LensNote', 'my own words');
      await page.dispatchEvent('#v2LensNote', 'input');
      await page.click('#v2LensSaveAsNew');
      await page.waitForTimeout(500);
      const copied = await page.evaluate(() => {
        const stored = JSON.parse(localStorage.getItem('vss.lenses.v1') ?? '[]');
        return {
          names: stored.map((l) => l.name),
          originalNote: stored.find((l) => l.id === 'lens-v2-rarity-map')?.note ?? '',
          copyNote: stored.find((l) => l.name === 'Rarity Map copy')?.note ?? '',
          editingCopy: document.getElementById('v2LensName').value
        };
      });
      assert.ok(copied.names.includes('Rarity Map copy'), 'the copy is saved');
      assert.ok(copied.names.includes('Rarity Map'), 'and the original is still there');
      assert.match(copied.originalNote, /How unusual each colour is/,
        'with its own note untouched');
      assert.equal(copied.copyNote, 'my own words', 'while the copy carries the edit');
      assert.equal(copied.editingCopy, 'Rarity Map copy', 'and editing continues on the copy');
      await page.click('#v2LensClose');
      await page.waitForTimeout(200);

      // A two-field lens renders, and the workbench can edit both fields.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-camouflage-breaker"]');
      await page.waitForTimeout(800);
      const breaker = await look();
      assert.ok(!/shader failed/i.test(breaker.stage), `two fields compile, got "${breaker.stage}"`);
      // No assertion on how much it lights up: a camouflage breaker that finds
      // nothing unusual in a synthetic scene is CORRECT when it stays dark,
      // and a test demanding pixels would be demanding a false positive.
      await page.click('#v2LensEdit');
      await page.waitForTimeout(300);
      const twoFields = await page.evaluate(() => ({
        bright: document.getElementById('v2LensBrightChannel').value,
        fields: document.querySelectorAll('#v2LensBrightBindings input[type="number"]').length
      }));
      assert.equal(twoFields.bright, 'chromaEdge', 'the second field is shown as what it is');
      // Dim at / Full at / Curve / Never below — the floor is part of the
      // second field, because a field with no floor multiplies to black.
      assert.equal(twoFields.fields, 4, 'with its own exact-number controls');
      // Removing it is one choice, and the lens keeps working.
      await page.selectOption('#v2LensBrightChannel', '');
      await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() =>
        document.querySelectorAll('#v2LensBrightBindings input').length), 0);
      const single = await look();
      assert.ok(!/shader failed/i.test(single.stage), 'and recompiles without it');
      await page.click('#v2LensClose');
      await page.waitForTimeout(200);

      // The workbench shows the rows the lens actually uses, and the picker's
      // sample can become the reference it measures against.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-colour-splash"]');
      await page.waitForTimeout(300);
      await page.click('#v2LensEdit');
      await page.waitForTimeout(300);
      const rows = await page.evaluate(() => ({
        output: document.getElementById('v2LensOutput').value,
        reference: !document.getElementById('v2LensReferenceRow').hidden,
        target: !document.getElementById('v2LensTargetRow').hidden,
        refValue: document.getElementById('v2LensReference').value
      }));
      assert.equal(rows.output, 'mask');
      assert.equal(rows.reference, true, 'a distance lens shows what it measures from');
      assert.equal(rows.target, false, 'and no swap target it does not use');
      assert.equal(rows.refValue, '#c81e28');
      assert.match(await page.textContent('#v2LensDescribe'), /Colour from distance from a colour/i,
        'the technical reading lives in the workbench, beside the numbers');

      await page.click('#v2PickColor');
      await page.waitForTimeout(150);
      await page.mouse.click(215, 300);
      await page.waitForTimeout(250);
      const hex = (await page.textContent('#v2PickerHex')).toLowerCase();
      await page.click('#v2LensUseSample');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2LensReference').value), hex,
        'the sampled colour becomes the reference');
      assert.match(await page.textContent('#v2LensDescribe'), /measured from/);
      await page.close();
      await context.close();
    });
  });

test('the coach names the lens in hand, even when three share one tip (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // Rare Colour, Background Subtract and Rarity Map all raise the same
    // 'lens-histogram' tip. Keying the render on the tip alone left Rare
    // Colour's title above the other two (Joshua, 2026-09-02).
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 430, height: 932 } });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      const titles = [];
      for (const id of ['lens-v2-rare-colour', 'lens-v2-background-subtract', 'lens-v2-rarity-map']) {
        await page.click(`#v2FilterStrip [data-filter="lens:${id}"]`);
        await page.waitForTimeout(400);
        assert.equal(await page.isVisible('#v2Coach'), true, `${id} is coached`);
        titles.push(await page.textContent('#v2CoachTitle'));
      }
      assert.match(titles[0], /^Rare Colour:/);
      assert.match(titles[1], /^Background Subtract:/, 'not the lens before it');
      assert.match(titles[2], /^Rarity Map:/);
      assert.equal(new Set(titles).size, 3);
      await page.close();
      await context.close();
    });
  });

test('the encoder probe records a synthetic canvas through the real recorder and decodes it',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 430, height: 932 } });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(300);
      // Tiny trials: the instrument's mechanics, not the device's envelope —
      // the 12 MP ladder is for the phone.
      const rows = await page.evaluate(async () => {
        const probe = await import('/app/v2/capture/encoder-probe.js');
        const texts = [];
        const rows = await probe.runEncoderProbe(
          [{ width: 320, height: 240, fps: 10, seconds: 1.2, note: 'tiny' },
            { width: 640, height: 480, fps: 10, seconds: 1.2, note: 'small' }],
          (_row, text) => texts.push(text));
        return rows.map((row, i) => ({ ...row, text: texts[i] }));
      });
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.error, null, `trial ran, got "${row.text}"`);
        assert.equal(row.decoded, true, `the file decodes, got "${row.text}"`);
        assert.equal(row.encodedWidth, row.trial.width, 'measured from the file at the trial size');
        assert.equal(row.encodedHeight, row.trial.height);
        assert.equal(row.aboveLevel52, false);
        assert.match(row.text, /DECODED \d+×\d+ · [\d.]+ MB · [\d.]+ Mb\/s · \d+ chunks? · finalised/);
      }
      // Nothing was saved: the probe measures and discards.
      const button = await page.evaluate(() => ({
        exists: Boolean(document.getElementById('v2EncoderProbe')),
        outHidden: document.getElementById('v2EncoderProbeOut')?.hidden ?? null
      }));
      assert.equal(button.exists, true, 'the instrument is reachable from the Recording card');
      assert.equal(button.outHidden, true, 'no output until the button is pressed');
      await page.close();
      await context.close();
    });
  });

test('a stream above the encoder envelope records through the render, held under it, and says why',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      // A remembered probe verdict from "this device": a wall far below the
      // fake camera's stream, so the RGB clip must go through the render.
      //
      // AND THE CEILING IS EXPLICITLY TURNED ON. Recording at MAX regardless
      // of the envelope is the default now, so a test of the CLAMPED path has
      // to ask for the clamp — otherwise it silently stops testing anything.
      await context.addInitScript(() => {
        localStorage.setItem('vss.v2.encoderEnvelope.v1',
          JSON.stringify({ largestDecoded: 1000, smallestFailed: 1200 }));
        localStorage.setItem('vss.v2.forceMaxRecord.v1', 'no');
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      await page.waitForTimeout(600);

      const before = await page.evaluate(() => ({
        encoder: document.getElementById('v2DiagEncoder')?.textContent ?? '',
        recordIn: document.getElementById('v2DiagRecordIn')?.textContent ?? '',
        source: document.getElementById('v2DiagSource')?.textContent ?? ''
      }));
      assert.match(before.encoder, /^1,000 macroblocks max frame · MEASURED/,
        `the ENCODER row carries the stored measurement, got "${before.encoder}"`);
      assert.match(before.recordIn, /macroblock frame limit/, 'RECORD IN names the envelope before recording');
      assert.match(before.recordIn, /RGB render — the stream exceeds the encoder envelope/);
      const dims = (t) => t.match(/^(\d+)×(\d+)/).slice(1, 3).map(Number);
      const [sw, sh] = dims(before.source);
      const [rw, rh] = dims(before.recordIn);
      assert.ok(rw < sw && rh < sh, `RECORD IN ${rw}×${rh} held under SOURCE ${sw}×${sh}`);
      assert.ok(Math.ceil(rw / 16) * Math.ceil(rh / 16) <= 1000, 'inside the envelope');
      assert.match(await page.textContent('#v2FilterNote'), /record at \d+×\d+ — held under the encoder's frame limit/,
        'the note names the ceiling for RGB too — no "RGB keeps the full stream" fiction');
      assert.equal(await page.evaluate(() => document.getElementById('v2RecHud').hidden), true,
        'no recording strip before a clip');

      await page.click('#v2RecordButton');
      await page.waitForTimeout(900);
      const strip = await page.evaluate(() => ({
        hidden: document.getElementById('v2RecHud').hidden,
        text: document.getElementById('v2RecHud').textContent
      }));
      assert.equal(strip.hidden, false, 'the strip shows while the clip runs');
      assert.match(strip.text, new RegExp(`^🔴 Recording in ${rw}×${rh}`),
        `the strip names the size the file receives, got "${strip.text}"`);
      await page.waitForTimeout(900);
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        (document.getElementById('v2RecordResult')?.textContent ?? '').startsWith('Saved'),
        null, { timeout: 10000 });
      const line = await page.textContent('#v2RecordResult');
      const [fw, fh] = dims(line.replace(/^Saved [\d.]+s · /, ''));
      assert.equal(fw, rw, `the file carries RECORD IN, not the stream, got "${line}"`);
      assert.equal(fh, rh);
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.getElementById('v2RecHud').hidden), true,
        'the strip leaves with the clip');
      await page.close();
      await context.close();
    });
  });

test('recording truth: native and filtered clips measured from their files (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      page.on('download', () => { /* clips download like photos; discard */ });
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      const dims = (text) => text.match(/(\d+)×(\d+)/).slice(1, 3).map(Number);

      // With RGB active the idle row promises the native path.
      await page.waitForFunction(() =>
        /camera stream direct on record/.test(document.getElementById('v2DiagRecordIn')?.textContent ?? ''),
        null, { timeout: 3000 });
      const [sw, sh] = dims(await page.textContent('#v2DiagSource'));

      // NATIVE clip: the camera stream borrowed directly.
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        /RECORDING · camera stream direct/.test(document.getElementById('v2DiagRecordIn')?.textContent ?? ''),
        null, { timeout: 3000 });
      const during = await page.evaluate(() => ({
        photoDisabled: document.getElementById('v2PhotoButton').disabled,
        switchDisabled: document.getElementById('v2SwitchCamera').disabled,
        filterDisabled: document.querySelector('#v2FilterStrip [data-filter="ironbow"]').disabled,
        recClass: document.getElementById('v2RecordButton').classList.contains('recording')
      }));
      assert.ok(during.photoDisabled && during.switchDisabled && during.filterDisabled,
        'shutter, switch and filters wait for the clip — a mode change would resize the encoder');
      assert.ok(during.recClass, 'the record button shows its state');
      await page.waitForTimeout(1800);
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        (document.getElementById('v2RecordResult')?.textContent ?? '').startsWith('Saved'),
        null, { timeout: 10000 });
      const native = await page.textContent('#v2RecordResult');
      assert.match(native, /^Saved \d+\.\ds · \d+×\d+ measured in the file/,
        `the clip reports measured truth, got "${native}"`);
      assert.match(native, / · \d+ chunks?/,
        `the delivery pattern is measured, not assumed, got "${native}"`);
      assert.match(native, / · finalised in \d+\.\ds · fed [\d.]+ fps → file /,
        `the fed rate and the file's own rate are both reported, got "${native}"`);
      const summary = await page.textContent('#v2RecordSummary');
      // The RESULT, and — where the platform refuses to share the file — the
      // one sentence saying where it went instead. That is an outcome, not an
      // instrument: it is the answer to "why is this not in my album?", and
      // headless Chromium takes that branch because it cannot share at all.
      assert.match(summary,
        /^Saved \d+\.\ds · \d+×\d+( · \d+ fps)? · [\d.]+ MB( · cannot be shared here \([^)]*\) — this browser has no share sheet, so the file is held in the page and nothing has been written to disk)?$/,
        `the main screen gets the result, not the instruments, got "${summary}"`);
      // The instruments stay in the More readout, where they belong.
      for (const instrument of ['chunk', 'finalised in', 'fed ', 'Mb/s measured']) {
        assert.ok(!summary.includes(instrument),
          `"${instrument}" belongs in the detail line, not the main screen`);
      }
      if (/video\/mp4/.test(native)) {
        assert.match(native, /file [\d.]+ fps \(\d+ frames\)/,
          `an MP4's frames are counted from its tables, got "${native}"`);
      }
      const [nw, nh] = dims(native.replace(/^Saved [\d.]+s · /, ''));
      assert.equal(nw, sw, 'the native path records the SOURCE, measured in the file');
      assert.equal(nh, sh);
      await page.waitForFunction(([w, h]) =>
        (document.getElementById('v2DiagEncoded')?.textContent ?? '').startsWith(`${w}×${h}`),
        [nw, nh], { timeout: 3000 });

      // FILTERED clip: the same GPU render, frozen at RECORD IN.
      await page.click('#v2FilterStrip [data-filter="ironbow"]');
      await page.waitForTimeout(300);
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        /RECORDING · filtered render/.test(document.getElementById('v2DiagRecordIn')?.textContent ?? ''),
        null, { timeout: 3000 });
      const frozen = await page.evaluate(() => ({
        w: document.getElementById('v2PreviewCanvas').width,
        h: document.getElementById('v2PreviewCanvas').height
      }));
      assert.equal(frozen.w, sw, 'the canvas is frozen at RECORD IN while recording');
      assert.equal(frozen.h, sh);
      await page.waitForTimeout(1800);
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        (document.getElementById('v2RecordResult')?.textContent ?? '').startsWith('Saved'),
        null, { timeout: 10000 });
      const filtered = await page.textContent('#v2RecordResult');
      const [fw, fh] = dims(filtered.replace(/^Saved [\d.]+s · /, ''));
      assert.equal(fw, sw, 'the filtered clip measures at RECORD IN in the file');
      assert.equal(fh, sh);

      // After stop, the preview reclaims its own geometry through the owner.
      await page.waitForTimeout(700);
      const after = await page.evaluate(() => document.getElementById('v2PreviewCanvas').width);
      const [pw] = dims(await page.textContent('#v2DiagPreview'));
      assert.equal(after, pw, 'the preview returns to PREVIEW geometry after the clip');

      await page.close();
      await context.close();
    });
  });

test('a maximum-tier filtered clip records the CHOSEN stream, risk stated up front (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // Joshua's ladder: a tier records what it streams, MAX included — the
    // measured crash risk is announced beside the filter strip before the
    // button, and the file records at the stream the user deliberately chose.
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      page.on('download', () => {});
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      await page.click('[data-stream-tier="maximum"]');
      await page.waitForFunction(() => {
        const m = (document.getElementById('v2DiagSource')?.textContent ?? '').match(/^(\d+)×(\d+)/);
        return m !== null && Math.min(Number(m[1]), Number(m[2])) > 1080;
      }, null, { timeout: 8000 });
      await page.click('#v2FilterStrip [data-filter="ironbow"]');
      await page.waitForTimeout(300);

      // The encoder ceiling announces itself BEFORE the button, beside the
      // filter choice — and where the stream fits the envelope (the fake
      // camera's 3840×2160 = 32,400 macroblocks, inside Level 5.2), RECORD IN
      // holds the full stream with no cap pretending to exist.
      await page.waitForFunction(() =>
        /largest frame this device's H\.264 encoder can write/.test(
          document.getElementById('v2FilterNote')?.textContent ?? ''),
        null, { timeout: 20000 });
      assert.match(await page.textContent('#v2FilterNote'), /Photos always stay at MAX/,
        'the note says stills are exempt');
      assert.ok(!/macroblock|capped/.test(await page.textContent('#v2DiagRecordIn')),
        'inside the envelope, no cap pretends to exist');

      await page.click('#v2RecordButton');
      // 3000 ms was the outlier in a test whose every other wait allows 8000
      // to 20000, and it guards the HEAVIEST step in the file: starting a
      // filtered recording onto a 3840x2160 render target in a software
      // renderer. Measured: reproduces reliably on a loaded machine, at
      // ~18-20s real elapsed against a 3000ms budget — the assertion is
      // untouched, only the time allowed for it to become true.
      await page.waitForFunction(() =>
        /RECORDING · filtered render/.test(document.getElementById('v2DiagRecordIn')?.textContent ?? ''),
        null, { timeout: 25000 });
      const during = await page.evaluate(() => ({
        row: document.getElementById('v2DiagRecordIn').textContent,
        canvasW: document.getElementById('v2PreviewCanvas').width,
        canvasH: document.getElementById('v2PreviewCanvas').height
      }));
      assert.match(during.row, /^3840×2160 ·/,
        `RECORD IN is the chosen stream itself, got "${during.row}"`);
      assert.equal(Math.min(during.canvasW, during.canvasH), 2160,
        'the render target is frozen at the chosen stream — what you see is what records');
      await page.waitForTimeout(1500);
      await page.click('#v2RecordButton');
      await page.waitForFunction(() =>
        (document.getElementById('v2RecordResult')?.textContent ?? '').startsWith('Saved'),
        null, { timeout: 15000 });
      const line = await page.textContent('#v2RecordResult');
      assert.match(line, /3840×2160 measured in the file/,
        `the file carries the chosen size, got "${line}"`);

      await page.close();
      await context.close();
    });
  });

test('a lost GPU context is reported and recovered — never a silent black camera (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // The device measurement this guards: a 12 MP filtered recording put
    // enough memory pressure on WebKit to kill the WebGL context, and the
    // viewfinder went permanently black while the camera kept delivering.
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      await page.evaluate(() => {
        const gl = document.getElementById('v2PreviewCanvas').getContext('webgl');
        window.__lose = gl.getExtension('WEBGL_lose_context');
        window.__lose.loseContext();
      });
      await page.waitForFunction(() =>
        /GPU context was lost/.test(document.getElementById('v2Stage')?.textContent ?? ''),
        null, { timeout: 5000 });

      await page.evaluate(() => window.__lose.restoreContext());
      await page.waitForFunction(() =>
        (document.getElementById('v2Stage')?.textContent ?? '') === '',
        null, { timeout: 8000 });
      await page.waitForTimeout(800);
      const pixel = await page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const d = ctx.getImageData(Math.floor(copy.width / 2), Math.floor(copy.height / 2), 1, 1).data;
        return d[0] + d[1] + d[2];
      });
      assert.ok(pixel > 30, `the restored context draws real frames again (centre sum ${pixel})`);

      // And where no share sheet exists, no dead Share button pretends.
      const share = await page.evaluate(() => ({
        hasShare: typeof navigator.share === 'function',
        photoHidden: document.getElementById('v2SharePhoto').hidden,
        clipHidden: document.getElementById('v2ShareClip').hidden
      }));
      if (!share.hasShare) {
        assert.ok(share.photoHidden && share.clipHidden,
          'an unavailable action must never look functional');
      }

      await page.close();
      await context.close();
    });
  });

test('controls stay alive under the live frame loop (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    // The measured iOS failure this guards against: every state broadcast —
    // twice per camera frame — rebuilt the zoom buttons and rewrote the text
    // panels, so the button under a finger was deleted between touchstart and
    // click and every control went dead once LIVE. The contract now: no
    // interactive element is recreated while the stream runs, and the
    // human-readable panels rewrite a few times a second, not 120.
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      // Pin down the exact elements a finger would rest on, and count how
      // often the diagnostics text actually mutates, across 1.5 s of frames.
      await page.evaluate(() => {
        window.__v2refs = {
          zoom: document.querySelector('#v2ZoomStops [data-zoom-stop]'),
          photo: document.getElementById('v2PhotoButton'),
          filter: document.querySelector('#v2FilterStrip [data-filter="ironbow"]'),
          switcher: document.getElementById('v2SwitchCamera')
        };
        window.__v2mutations = 0;
        const observer = new MutationObserver((records) => {
          window.__v2mutations += records.length;
        });
        observer.observe(document.getElementById('v2DiagSource'),
          { childList: true, characterData: true, subtree: true });
      });
      await page.waitForTimeout(1500);
      const churn = await page.evaluate(() => ({
        zoomAlive: document.contains(window.__v2refs.zoom),
        photoAlive: document.contains(window.__v2refs.photo),
        filterAlive: document.contains(window.__v2refs.filter),
        switcherAlive: document.contains(window.__v2refs.switcher),
        hadZoom: window.__v2refs.zoom !== null,
        mutations: window.__v2mutations
      }));
      assert.ok(churn.hadZoom, 'the fake device offers digital zoom stops to pin');
      assert.ok(churn.zoomAlive, 'a zoom button must never be recreated under a live stream');
      assert.ok(churn.photoAlive && churn.filterAlive && churn.switcherAlive,
        'no interactive element is replaced by the frame loop');
      assert.ok(churn.mutations <= 12,
        `text panels are throttled — ${churn.mutations} mutations in 1.5s is a rewrite storm`);
      assert.ok(churn.mutations >= 2, 'throttled is not frozen — the readouts still update');

      // And a tap mid-stream actually lands: the listener on those stable
      // buttons is the original one, and it still works.
      await page.click('#v2ZoomStops [data-zoom-stop="2"]');
      await page.waitForFunction(() =>
        (document.getElementById('v2HudZoom')?.textContent ?? '').startsWith('2.0×'),
        null, { timeout: 4000 });
      const active = await page.evaluate(() =>
        document.querySelector('#v2ZoomStops [data-zoom-stop="2"]').classList.contains('active'));
      assert.ok(active, 'the tapped stop takes the highlight, in place');

      await page.close();
      await context.close();
    });
  });

test('picking a colour changes the lens from the picker, and the strip names it (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      // "I did pick a colour, but it appeared to look the same" — the sample
      // used to land in the picker and stop there, because the reference
      // lived in the workbench. Here the picker changes the running lens.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-colour-splash"]');
      await page.waitForTimeout(600);
      const before = await page.evaluate(() =>
        document.getElementById('v2FilterNote').textContent);
      // The strip says WHICH colour the lens is hunting, so a picked colour
      // that changed nothing visible is still visibly a different setting.
      assert.match(before, /Looking for #[0-9A-F]{6}/, 'the strip names the reference');

      await page.click('#v2PickColor');
      await page.waitForTimeout(200);
      assert.equal(await page.isVisible('#v2PickerUseInLens'), true,
        'a lens that measures against a colour offers the shortcut');
      assert.match(await page.textContent('#v2PickerUseInLens'), /Colour Splash/,
        'and the button names the lens it will change');
      // Nothing sampled yet: the button is there but honestly disabled.
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2PickerUseInLens').disabled), true);

      await page.click('#v2PickerCentre');
      await page.waitForTimeout(300);
      const hex = await page.textContent('#v2PickerHex');
      assert.match(hex, /^#[0-9A-F]{6}$/, 'the centre sample reads a colour');
      await page.click('#v2PickerUseInLens');
      await page.waitForTimeout(700);

      const after = await page.evaluate(() => ({
        note: document.getElementById('v2FilterNote').textContent,
        stage: document.getElementById('v2Stage').textContent,
        // The change is SAVED, not only rendered — reopening must find it.
        stored: JSON.parse(localStorage.getItem('vss.lenses.v1') ?? '[]')
      }));
      assert.ok(!/shader failed/i.test(after.stage), 'the lens recompiles');
      assert.ok(after.note.includes(`Looking for ${hex}`),
        `the strip names the picked colour, got "${after.note}"`);
      const saved = after.stored.find((l) => l.id === 'lens-v2-colour-splash');
      assert.equal((saved?.reference ?? '').toUpperCase(), hex, 'and the lens document kept it');

      // A lens that reads the picture itself has no colour to be given, and
      // the button does not pretend otherwise.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-hue-map"]');
      await page.waitForTimeout(600);
      assert.equal(await page.isVisible('#v2PickerUseInLens'), false);
      assert.match(await page.textContent('#v2PickerLensNote'), /does not measure against a colour/);

      await page.close();
      await context.close();
    });
  });

test('a starter that shipped wrong is corrected; one the user edited is not (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 430, height: 932 } });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      // Stand in for a device seeded before the fingerprint record existed:
      // the old ids-only record, holding the mistuned Camouflage Breaker and
      // an edited Colour Edges that is the user's own work.
      await page.evaluate(() => {
        const store = JSON.parse(localStorage.getItem('vss.lenses.v1'));
        const ids = store.map((l) => l.id);
        const breaker = store.find((l) => l.id === 'lens-v2-camouflage-breaker');
        breaker.color = { channel: 'rarity', low: 90, high: 255, gamma: 1 };
        breaker.brightness = { channel: 'chromaEdge', low: 10, high: 120, gamma: 1 };
        breaker.note = 'Unusual hue AND a colour boundary at once: what hides by blending in fails both tests.';
        delete breaker.brightnessFloor;
        const edges = store.find((l) => l.id === 'lens-v2-chroma-edge');
        edges.name = 'My edges';
        edges.stops = [{ at: 0, color: '#000000' }, { at: 1, color: '#ff0000' }];
        localStorage.setItem('vss.lenses.v1', JSON.stringify(store));
        localStorage.setItem('vss.v2.lensesSeeded.v2', JSON.stringify(ids));
      });
      await page.reload();
      await page.waitForTimeout(600);

      const state = await page.evaluate(() => {
        const store = JSON.parse(localStorage.getItem('vss.lenses.v1'));
        const find = (id) => store.find((l) => l.id === id);
        return {
          breaker: find('lens-v2-camouflage-breaker'),
          edges: find('lens-v2-chroma-edge'),
          record: JSON.parse(localStorage.getItem('vss.v2.lensesSeeded.v2'))
        };
      });
      assert.equal(state.breaker.brightnessFloor, 0.35, 'the untouched copy took the correction');
      assert.equal(state.breaker.color.low, 60);
      assert.equal(state.edges.name, 'My edges', 'the edited copy is left alone');
      assert.equal(state.edges.stops[1].color, '#ff0000');
      assert.ok(!Array.isArray(state.record), 'and the record now carries fingerprints');

      // Second load: nothing is stale any more, so nothing is rewritten.
      await page.reload();
      await page.waitForTimeout(600);
      const again = await page.evaluate(() => {
        const store = JSON.parse(localStorage.getItem('vss.lenses.v1'));
        return store.find((l) => l.id === 'lens-v2-chroma-edge').name;
      });
      assert.equal(again, 'My edges');

      await page.close();
      await context.close();
    });
  });

test('frame averaging is reachable, compiles, and never fades the picture up (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    /*
     * WHAT THIS TEST DELIBERATELY DOES NOT DO: measure how much noise the
     * averaging removes. The fake camera delivers a clean synthetic pattern
     * that rolls steadily and carries no noise at all, and an EMA passes
     * steady motion through at the same speed — so every frame-to-frame
     * statistic here reports where in the roll the two samples landed, not
     * what the control did. Two attempts at such an assertion each flipped
     * direction between runs before this comment replaced them. How much
     * noise each depth removes is exact arithmetic (an EMA at 2/(N+1) has
     * 1/N of the input's variance) and is pinned in the unit tests.
     *
     * What a browser CAN show is everything below: the control is reachable,
     * every level compiles, the choice survives a reload, and — the real
     * regression guard — switching it on does not darken the picture while
     * the average fills.
     */
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      assert.equal(await page.isVisible('#v2AverageRow'), true, 'a shooting control, not a diagnostic');

      const look = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        copy.getContext('2d').drawImage(canvas, 0, 0);
        const d = copy.getContext('2d').getImageData(0, 0, copy.width, copy.height).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        return {
          lit: sum / (d.length / 4) / 3,
          stage: document.getElementById('v2Stage').textContent
        };
      });

      await page.click('#v2FilterStrip [data-filter="ironbow"]');
      await page.waitForTimeout(500);
      await page.click('[data-average="off"]');
      await page.waitForTimeout(500);
      const off = await look();
      assert.ok(!/shader failed/i.test(off.stage), 'OFF renders');
      assert.match(await page.textContent('#v2AverageNote'), /every one of them/);

      // PRIMED, NOT FADED IN. The average starts from the current frame, so
      // switching it on must not darken the picture while it fills — a black
      // start would look like a fault, and it is the one thing here that is
      // content-independent enough to assert.
      for (const [level, expected] of [
        ['low', /two frames/], ['medium', /three frames/],
        ['high', /four frames/], ['dizzy', /swims/]
      ]) {
        await page.click(`[data-average="${level}"]`);
        // Brightness is read IMMEDIATELY, because the claim is about the
        // moment the average starts filling — a black start would show here
        // and nowhere else.
        await page.waitForTimeout(140);
        const justOn = await look();
        assert.ok(!/shader failed/i.test(justOn.stage), `${level} compiles`);
        assert.ok(justOn.lit > off.lit * 0.75,
          `${level} must not fade the picture up: ${justOn.lit} vs ${off.lit}`);
        // The note is read AFTER the text throttle. Reading it at 140ms got
        // the previous level's sentence and failed intermittently: the human-
        // readable panels are deliberately rewritten at most every 250ms,
        // because nobody can read 120 rewrites a second and the DOM churn
        // left iOS controls dead to touch.
        await page.waitForTimeout(350);
        assert.match(await page.textContent('#v2AverageNote'), expected);
      }
      // A reading level counts frames, so its note prints the DURATION that
      // works out to; an effect holds a duration and prints the frame count.
      await page.click('[data-average="high"]');
      await page.waitForTimeout(300);
      assert.match(await page.textContent('#v2AverageNote'), /about \d+ ms at \d+ fps/);
      await page.click('[data-average="dizzy"]');
      await page.waitForTimeout(300);
      assert.match(await page.textContent('#v2AverageNote'), /about \d+ frames at \d+ fps/);
      assert.equal(await page.evaluate(() =>
        document.querySelector('[data-average="dizzy"]').dataset.effect), 'true');
      assert.equal(await page.evaluate(() =>
        document.querySelectorAll('#v2AverageRow [data-effect]').length), 1,
        'only the effect is marked as one');

      // The choice survives a reload, like the guide and reticle before it.
      await page.click('[data-average="low"]');
      await page.waitForTimeout(300);
      await page.reload();
      await page.waitForTimeout(700);
      assert.equal(await page.evaluate(() =>
        document.querySelector('[data-average="low"]').classList.contains('active')), true);

      await page.close();
      await context.close();
    });
  });

test('zebra and peaking draw on the preview, and clear again (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      /*
       * Each aid is counted by the mark it actually leaves, measured rather
       * than guessed at: peaking REPLACES the pixel with vec3(0.2, 1.0, 0.3),
       * so it is an exact colour; zebra MIXES 65% toward red, so its result
       * depends on what was underneath and only the red shift is reliable.
       * A first attempt counted "greenish" pixels and matched the fake
       * camera's own green scene 15% of the time.
       */
      const marks = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        copy.getContext('2d').drawImage(canvas, 0, 0);
        const d = copy.getContext('2d').getImageData(0, 0, copy.width, copy.height).data;
        let peak = 0;
        let stripe = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (Math.abs(d[i] - 51) < 6 && Math.abs(d[i + 1] - 255) < 6 && Math.abs(d[i + 2] - 77) < 6) peak++;
          if (d[i] - Math.max(d[i + 1], d[i + 2]) > 60) stripe++;
        }
        const n = d.length / 4;
        return {
          peak: peak / n,
          stripe: stripe / n,
          stage: document.getElementById('v2Stage').textContent
        };
      });

      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.click('[data-peaking="off"]');
      await page.click('[data-zebra="off"]');
      await page.waitForTimeout(600);
      const clean = await marks();
      assert.ok(!/shader failed/i.test(clean.stage), 'the aids compile into every shader');
      assert.equal(clean.peak, 0, 'nothing is marked while both are off');
      assert.equal(clean.stripe, 0);

      await page.click('[data-peaking="low"]');
      await page.waitForTimeout(600);
      const peaked = await marks();
      assert.ok(peaked.peak > 0.002, `peaking marks edges: ${peaked.peak}`);
      assert.match(await page.textContent('#v2PeakingNote'), /dim light/);
      // NO ORDERING between thresholds is asserted: the fake camera's pattern
      // rolls, so how much of it is edge changes between two samples by more
      // than the thresholds separate them. What each threshold means is exact
      // arithmetic and is pinned in the unit tests.

      await page.click('[data-peaking="off"]');
      await page.waitForTimeout(600);
      assert.equal((await marks()).peak, 0, 'and turning it off clears it completely');

      // Zebra rides the same hook. COUNTED ON RGB, because the red-shift it
      // leaves can only be told apart from the picture on a scene with no red
      // in it — counting it over Ironbow measured the ramp's own oranges and
      // "cleared" never came true.
      /*
       * AGAINST ITS OWN BASELINE, not against a fixed fraction of the frame.
       * The fake camera's scene MOVES, so the share of it above the zebra
       * threshold changes frame to frame; pinned at 0.005 this measured
       * 0.00415 in a full run and passed twice on its own minutes later.
       * What the test means is "turning it on marks pixels that were not
       * marked before", and that survives a moving picture.
       */
      const beforeZebra = (await marks()).stripe;
      await page.click('[data-zebra="70"]');
      await page.waitForTimeout(600);
      const striped = await marks();
      assert.ok(striped.stripe > beforeZebra + 0.002,
        `zebra stripes the bright areas: ${beforeZebra} -> ${striped.stripe}`);
      assert.match(await page.textContent('#v2ZebraNote'), /skin tones/);
      await page.click('[data-zebra="off"]');
      await page.waitForTimeout(600);
      assert.ok((await marks()).stripe < 0.002, 'and it clears');

      // Under a false-colour ramp only the COMPILE is checked here: that the
      // stripes judge the camera's luminance rather than the palette is a
      // property of the shader text, and is asserted where that can be read.
      await page.click('#v2FilterStrip [data-filter="ironbow"]');
      await page.click('[data-zebra="70"]');
      await page.waitForTimeout(600);
      assert.ok(!/shader failed/i.test((await marks()).stage), 'zebra compiles under a ramp too');
      await page.click('[data-zebra="off"]');
      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.waitForTimeout(400);

      // The histogram is an instrument you OPEN, and it costs nothing closed.
      assert.equal(await page.isVisible('#v2ExposurePanel'), false);
      await page.click('#v2ExposureToggle');
      await page.waitForTimeout(900);
      assert.equal(await page.isVisible('#v2ExposurePanel'), true);
      const note = await page.textContent('#v2ExposureNote');
      assert.match(note, /mean \d+% · .*blown · .*crushed/);
      assert.match(note, /nothing recovers it/);

      /*
       * A MEASUREMENT REALLY HAPPENED — and this is the assertion that was
       * missing when the histogram shipped broken. The census was gated on a
       * LENS being active, so under RGB it never ran and the reading stayed
       * empty. An empty reading still prints "mean 0% · 0% blown · 0%
       * crushed", which has exactly the shape the line above checks, so the
       * test passed while the panel drew a blank graph on Joshua's phone.
       *
       * Shape is not evidence. The scene is a lit camera frame, so its mean
       * cannot be zero and the graph cannot be empty.
       */
      const reading = await page.evaluate(() => {
        const canvas = document.getElementById('v2ExposureGraph');
        const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let drawn = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) drawn++;
        return {
          drawn: drawn / (d.length / 4),
          mean: Number(/mean (\d+)%/.exec(
            document.getElementById('v2ExposureNote').textContent)?.[1] ?? '0')
        };
      });
      assert.ok(reading.mean > 0,
        `a lit frame cannot read mean 0% — the census did not run: ${reading.mean}`);
      // ANY bar is the test, not a share of the canvas: a uniform scene puts
      // nearly every pixel in ONE of 64 bins, which is about 1.2% of the
      // graph and entirely correct. An empty reading draws exactly nothing.
      assert.ok(reading.drawn > 0,
        `the graph must have bars in it, drew ${reading.drawn}`);
      // The choice survives a reload, like every other shooting control.
      await page.click('[data-peaking="medium"]');
      await page.waitForTimeout(300);
      await page.reload();
      await page.waitForTimeout(700);
      assert.equal(await page.evaluate(() =>
        document.querySelector('[data-peaking="medium"]').classList.contains('active')), true);

      await page.close();
      await context.close();
    });
  });

test('camera controls show only what the browser offers, and report what took (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      // Before the camera is live there is nothing to offer, and the section
      // says so rather than showing dead controls.
      assert.match(await page.textContent('#v2ControlNote'), /Start the camera/);
      assert.equal(await page.evaluate(() =>
        document.querySelectorAll('#v2ControlRows [data-control]').length), 0);

      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      await page.waitForTimeout(700);

      const offered = await page.evaluate(() => ({
        ids: [...document.querySelectorAll('#v2ControlRows [data-control]')]
          .map((el) => el.dataset.control),
        note: document.getElementById('v2ControlNote').textContent,
        // What the browser ACTUALLY advertises, read the same way the app does.
        advertised: (() => {
          const report = window.VisualCamera?.capabilityReport;
          if (!report?.available) return null;
          return Object.entries(report.fields)
            .filter(([, f]) => f.state === 'supported').map(([k]) => k);
        })()
      }));

      // THE RULE: every row shown must correspond to something the browser
      // really advertised. Whether this particular browser advertises much is
      // not the app's business — WebKit exposes almost nothing and Chromium
      // exposes more, and both are correct answers to show honestly.
      for (const id of offered.ids) {
        assert.ok(offered.advertised?.includes(id),
          `${id} has a row but was never advertised: ${offered.advertised?.join(',')}`);
      }
      assert.ok(!offered.ids.includes('zoom'), 'zoom has its own control already');

      if (offered.ids.length === 0) {
        // A device that offers nothing must say so WITHOUT blaming the camera:
        // this is a browser boundary, not a hardware limit.
        assert.match(offered.note, /browser/);
        assert.ok(!/camera cannot|not capable/i.test(offered.note));
      } else {
        assert.match(offered.note, /READ BACK/,
          'the section states that every change is verified');
        // Operate the first control and demand a verdict — the whole point is
        // that the app says what HAPPENED, not that it accepted the request.
        const first = offered.ids[0];
        await page.click(`[data-control="${first}"] [data-control-value]`);
        await page.waitForTimeout(900);
        const verdict = await page.textContent('#v2ControlVerdict');
        assert.ok(verdict.length > 0, `${first} must report an outcome`);
        assert.match(verdict, /is now|nothing changed|asked for|refused|cannot be checked/,
          `the verdict must be one of the five outcomes, got: ${verdict}`);
      }

      await page.close();
      await context.close();
    });
  });

test('Reverse flips the picture for the session and restores it (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({
        viewport: { width: 430, height: 932 },
        permissions: ['camera']
      });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });

      const look = () => page.evaluate(() => {
        const canvas = document.getElementById('v2PreviewCanvas');
        const copy = document.createElement('canvas');
        copy.width = canvas.width;
        copy.height = canvas.height;
        copy.getContext('2d').drawImage(canvas, 0, 0);
        const d = copy.getContext('2d').getImageData(0, 0, copy.width, copy.height).data;
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
        const n = d.length / 4;
        return { r: r / n, g: g / n, b: b / n, shown: !document.getElementById('v2ReverseRamp').hidden };
      });
      const apart = (a, c) => Math.abs(a.r - c.r) + Math.abs(a.g - c.g) + Math.abs(a.b - c.b);

      // Hidden where no ramp is read. The header DECLARES uRamp for every
      // filter, so this was offered on RGB, Edges and every mask lens until
      // the check looked at the shader body instead of the whole text.
      for (const id of ['rgb', 'edges', 'lens:lens-v2-colour-splash']) {
        await page.click(`#v2FilterStrip [data-filter="${id}"]`);
        await page.waitForTimeout(600);
        assert.equal((await look()).shown, false, `${id} paints no ramp, so no chip`);
      }

      // Offered where one IS read, and it really changes the picture.
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-hue-map"]');
      await page.waitForTimeout(700);
      const forward = await look();
      assert.equal(forward.shown, true);
      await page.click('#v2ReverseRamp');
      await page.waitForTimeout(700);
      const flipped = await look();
      assert.ok(apart(forward, flipped) > 40,
        `reversing must change the picture: ${apart(forward, flipped)}`);
      assert.match(await page.textContent('#v2ReverseRamp'), /Reversed/);

      // A second tap is exactly where it started.
      await page.click('#v2ReverseRamp');
      await page.waitForTimeout(700);
      const back = await look();
      assert.ok(apart(forward, back) < apart(forward, flipped) / 3,
        `and a second tap restores it: ${apart(forward, back)} vs ${apart(forward, flipped)}`);
      assert.match(await page.textContent('#v2ReverseRamp'), /Reverse$/);

      // NOTHING WAS WRITTEN DOWN. The saved lens means what its author saved.
      await page.click('#v2ReverseRamp');
      await page.waitForTimeout(500);
      const stored = await page.evaluate(() => {
        const lens = JSON.parse(localStorage.getItem('vss.lenses.v1'))
          .find((l) => l.id === 'lens-v2-hue-map');
        return { stops: lens.stops.map((s) => s.color).join(','), keys: Object.keys(localStorage) };
      });
      assert.equal(stored.stops, '#ff2d2d,#ffd93d,#3dff6e,#3dfaff,#3d6eff,#c83dff,#ff2d2d',
        'the lens document is untouched, in its original order');
      assert.ok(!stored.keys.some((k) => /revers/i.test(k)), 'and the flip is not stored anywhere');

      // Nor does it survive a reload — a look being tried out is not an edit.
      await page.reload();
      await page.waitForTimeout(700);
      await page.click('#v2FilterStrip [data-filter="lens:lens-v2-hue-map"]');
      await page.waitForTimeout(600);
      assert.match(await page.textContent('#v2ReverseRamp'), /Reverse$/,
        'a reload starts from the saved lens');

      await page.close();
      await context.close();
    });
  });

/*
 * REGION FILL, measured on the GPU.
 *
 * The room below is the scene every threshold in fillGlsl was read off, so it
 * belongs in the suite rather than in a scratch file: change a constant and
 * this says which of the four things it broke. Four regions, four different
 * answers required:
 *
 *   wall     flat, and the level the background is measured AT — must stay dark
 *   door     a large flat slab, darker than nothing and brighter than the wall
 *   lamp     a bright smooth body
 *   popcorn  dense fine texture, the trap: a naive fill floods it into a slab
 */
test('the region fill fills bodies and refuses texture (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      const measured = await page.evaluate(async () => {
        const { GlRenderer } = await import('./app/v2/render/gl-renderer.js');
        const { compileLens } = await import('./app/v2/filters/lens-shader.js');
        const { setCustomFilters } = await import('./app/v2/filters/registry.js');
        const { STARTER_LENSES } = await import('./app/v2/filters/starter-lenses.js');

        const W = 900, H = 1200;
        const scene = document.createElement('canvas');
        scene.width = W; scene.height = H;
        const g = scene.getContext('2d');
        g.fillStyle = 'rgb(16,16,18)'; g.fillRect(0, 0, W, H);          // wall
        g.save(); g.beginPath(); g.rect(0, 0, W, 420); g.clip();        // popcorn ceiling
        g.fillStyle = 'rgb(84,84,86)'; g.fillRect(0, 0, W, 420);
        // mulberry32, via Math.imul. A plain LCG written in doubles loses its
        // low bits the moment seed * 1103515245 passes 2^53 and degenerates
        // into a pattern — which is not texture, and a texture-rejection test
        // whose texture is a pattern is measuring nothing.
        let seed = 7;
        const rnd = () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        for (let n = 0; n < 26000; n++) {
          const v = 40 + rnd() * 90;
          g.fillStyle = `rgb(${v | 0},${v | 0},${(v + 2) | 0})`;
          g.beginPath(); g.arc(rnd() * W, rnd() * 420, 1.4 + rnd() * 2.2, 0, 6.283); g.fill();
        }
        g.restore();
        g.fillStyle = 'rgb(30,29,32)'; g.fillRect(90, 470, 300, 700);   // door
        g.strokeStyle = 'rgb(64,62,68)'; g.lineWidth = 4;
        g.strokeRect(90, 470, 300, 700);
        g.strokeRect(130, 520, 220, 260); g.strokeRect(130, 830, 220, 290);
        const grad = g.createRadialGradient(640, 900, 10, 640, 900, 150);
        grad.addColorStop(0, 'rgb(210,208,200)'); grad.addColorStop(1, 'rgb(70,68,66)');
        g.fillStyle = grad;                                            // lamp
        g.beginPath(); g.ellipse(640, 900, 150, 120, 0, 0, 6.283); g.fill();

        // The background the shader is given is the frame's MODAL luma, binned
        // exactly as buildExposure bins it.
        const data = g.getImageData(0, 0, W, H).data;
        const counts = new Uint32Array(64);
        for (let i = 0; i < data.length; i += 4) {
          const y = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          counts[Math.min(63, Math.floor(y / 256 * 64))]++;
        }
        let peak = 0, peakBin = 0;
        for (let i = 0; i < 64; i++) if (counts[i] > peak) { peak = counts[i]; peakBin = i; }
        const background = (peakBin + 0.5) / 64;

        const image = new Image();
        image.src = scene.toDataURL();
        await image.decode();

        const out = document.createElement('canvas');
        out.width = W; out.height = H;
        const renderer = new GlRenderer(out);
        if (renderer.unavailableReason) return { skip: renderer.unavailableReason };
        const antenna = STARTER_LENSES.find((l) => l.id === 'lens-v2-blue-antenna');

        const REGIONS = {
          wall: [430, 1060, 300, 110], popcorn: [220, 120, 300, 200],
          door: [160, 570, 160, 160], lamp: [560, 840, 160, 120]
        };
        const read = (lens, id) => {
          const filter = compileLens({ ...lens, id });
          setCustomFilters([filter]);
          renderer.uploadStill(image);
          renderer.render(filter.id, { width: W, height: H }, undefined, { background });
          const copy = document.createElement('canvas');
          copy.width = W; copy.height = H;
          const ctx = copy.getContext('2d');
          ctx.drawImage(out, 0, 0);
          const result = {};
          for (const [name, [x, y, w, h]] of Object.entries(REGIONS)) {
            const px = ctx.getImageData(x, y, w, h).data;
            let sum = 0;
            for (let i = 0; i < px.length; i += 4) {
              sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
            }
            result[name] = sum / (px.length / 4);
          }
          return result;
        };
        // The fine-scale roughness the veto is keyed on, per region, so a
        // failure says which reading moved rather than only that one did.
        const rough = (() => {
          const filter = compileLens({ ...antenna, id: 'probe-rough' });
          const head = filter.fragment.slice(0, filter.fragment.indexOf('void main()'));
          setCustomFilters([{ ...filter, id: 'probe-rough', revision: 'rough',
            fragment: head + 'void main() { gl_FragColor = vec4(vec3('
              + 'sqrt(ringStats(vUv, frameStep(FILL_REFERENCE) * FILL_FINE).y) * 4.0), 1.0); }' }]);
          renderer.uploadStill(image);
          renderer.render('probe-rough', { width: W, height: H }, undefined, { background });
          const copy = document.createElement('canvas');
          copy.width = W; copy.height = H;
          const ctx = copy.getContext('2d');
          ctx.drawImage(out, 0, 0);
          const result = {};
          for (const [name, [x, y, w, h]] of Object.entries(REGIONS)) {
            const px = ctx.getImageData(x, y, w, h).data;
            let sum = 0;
            for (let i = 0; i < px.length; i += 4) sum += px[i];
            result[name] = +(sum / (px.length / 4) / 255 / 4).toFixed(4);
          }
          return result;
        })();
        return {
          background,
          rough,
          outline: read({ ...antenna, fill: undefined }, 'probe-outline'),
          antenna: read(antenna, 'probe-antenna'),
          unvetoed: read({ ...antenna, fill: { ...antenna.fill, textureReject: 0 } }, 'probe-flood')
        };
      });

      assert.deepEqual(errors, [], 'the fill shader compiles and runs');
      if (measured.skip) {
        await page.close(); await context.close();
        return; // no GPU here; the shader text is covered in lens-fill.test.mjs
      }

      // The background is measured ON the wall, so the wall is the one region
      // that must be as dark filled as unfilled. This is the check that failed
      // for the two rejected designs: both lit the bare wall.
      assert.ok(measured.antenna.wall < measured.outline.wall + 2,
        `the wall stays dark (${measured.antenna.wall.toFixed(1)} vs ${measured.outline.wall.toFixed(1)})`);

      // A bright smooth body gains a body — this is the whole feature.
      assert.ok(measured.antenna.lamp > measured.outline.lamp * 3,
        `the lamp fills (${measured.outline.lamp.toFixed(1)} → ${measured.antenna.lamp.toFixed(1)})`);

      // THE TRAP. Dense fine texture must not flood into a bright slab, and
      // without the veto it does — which is what the third reading proves.
      assert.ok(measured.unvetoed.popcorn > measured.antenna.popcorn + 5,
        `the veto is doing work (${measured.unvetoed.popcorn.toFixed(1)} unvetoed`
        + ` vs ${measured.antenna.popcorn.toFixed(1)})`);
      assert.ok(measured.antenna.popcorn < measured.outline.popcorn * 1.35,
        `the ceiling stays texture (${measured.outline.popcorn.toFixed(1)} →`
        + ` ${measured.antenna.popcorn.toFixed(1)}; roughness `
        + JSON.stringify(measured.rough) + ')');

      await page.close();
      await context.close();
    });
  });

/*
 * CLARITY AT TWO RENDER SIZES — the guarantee, measured.
 *
 * A fixed TEXEL radius sharpens a 1170-wide preview and a 3024-wide still by
 * different amounts, so the saved photograph would not be the one that was
 * framed. Grid's line width, Ink's hatch spacing and Cel's ink threshold were
 * each fixed for exactly this, which is three times too many to take it on
 * trust a fourth. The ratio of sharpened acutance to unsharpened acutance is
 * the scale-free form of "how much did it sharpen", and it must be the same
 * at both sizes.
 */
test('clarity sharpens by the same amount at preview and photo size (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      const measured = await page.evaluate(async () => {
        const { GlRenderer } = await import('./app/v2/render/gl-renderer.js');
        // A scene with detail at several scales, drawn once and rendered at
        // two sizes off the SAME source texture.
        const scene = document.createElement('canvas');
        scene.width = 1200; scene.height = 900;
        const g = scene.getContext('2d');
        g.fillStyle = '#20242c'; g.fillRect(0, 0, 1200, 900);
        for (let i = 0; i < 26; i++) {
          g.fillStyle = i % 2 ? '#c9d2dd' : '#2c3644';
          g.fillRect(i * 46, 80, 23, 360);
        }
        g.strokeStyle = '#e8eef6'; g.lineWidth = 6;
        for (let i = 0; i < 9; i++) { g.beginPath(); g.arc(140 + i * 130, 660, 54, 0, 6.283); g.stroke(); }
        const image = new Image();
        image.src = scene.toDataURL();
        await image.decode();

        const out = document.createElement('canvas');
        const renderer = new GlRenderer(out);
        if (renderer.unavailableReason) return { skip: renderer.unavailableReason };
        const acutance = (w, h) => {
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const x = c.getContext('2d');
          x.drawImage(out, 0, 0);
          const d = x.getImageData(0, 0, w, h).data;
          let sum = 0, n = 0;
          for (let y = 0; y < h; y++) for (let i = 0; i < w - 1; i++) {
            const k = (y * w + i) * 4;
            const a = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
            const b = 0.2126 * d[k + 4] + 0.7152 * d[k + 5] + 0.0722 * d[k + 6];
            sum += Math.abs(a - b); n++;
          }
          return sum / n;
        };
        const at = (width, clarity) => {
          const h = Math.round(900 * width / 1200);
          out.width = width; out.height = h;
          renderer.uploadStill(image);
          renderer.render('rgb', { width, height: h }, undefined, { clarity });
          return acutance(width, h);
        };
        const strong = { amount: 1.1, floor: 0.026 };
        return {
          small: { off: at(600, undefined), on: at(600, strong) },
          large: { off: at(1200, undefined), on: at(1200, strong) }
        };
      });

      assert.deepEqual(errors, [], 'the clarity shader compiles and runs');
      if (measured.skip) { await page.close(); await context.close(); return; }

      // It does something at all.
      assert.ok(measured.small.on > measured.small.off * 1.1,
        `clarity raises acutance (${measured.small.off.toFixed(2)} → ${measured.small.on.toFixed(2)})`);

      // AND THE SAME SOMETHING AT BOTH SIZES.
      const smallRatio = measured.small.on / measured.small.off;
      const largeRatio = measured.large.on / measured.large.off;
      assert.ok(Math.abs(smallRatio - largeRatio) < 0.12,
        `the same amount at both sizes: ${smallRatio.toFixed(3)} vs ${largeRatio.toFixed(3)}`);

      await page.close();
      await context.close();
    });
  });

/*
 * A SETTING CHANGE PREVIEWS FIRST AND ENCODES AFTER.
 *
 * Joshua, 2026-09-20: "each time I press a filter or button it goes right to
 * export and would be nice if you could see real preview the difference and
 * then press export if you like it". Every tap used to run a whole capture —
 * a full-size JPEG at quality 1.00 and a decode back from it — so stepping
 * through four lenses cost four exports.
 *
 * What is asserted is the ORDER, which is the whole of the fix: the moment
 * the tap lands there is a picture on screen and no file; a little later
 * there is a file. And that the readout never confuses the two — while it is
 * a preview it must not claim a size or a weight it has not measured.
 *
 * refreshReview reaches its note with no await in front of it, so reading
 * straight after .click() is deterministic rather than a race.
 */
test('a review setting previews at once and encodes only after the tapping stops (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForSelector('#v2ImportPick');

      const png = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#101418';
        ctx.fillRect(0, 0, 48, 64);
        ctx.fillStyle = '#e8f0f6';
        ctx.fillRect(48, 0, 48, 64);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      });
      await page.setInputFiles('#v2ImportFile', {
        name: 'two-tone.png', mimeType: 'image/png', buffer: Buffer.from(png)
      });
      await page.waitForSelector('#v2Review:not([hidden])', { timeout: 10000 });
      await page.waitForFunction(() =>
        (document.getElementById('v2ReviewNote')?.textContent ?? '').startsWith('Held — '),
        null, { timeout: 30000 });

      // THE INSTANT AFTER THE TAP. Same task as the click, so nothing has had
      // a chance to encode even on a machine that could do it quickly.
      const instant = await page.evaluate(() => {
        document.querySelector('#v2ReviewClarity [data-clarity="high"]').click();
        const canvas = document.getElementById('v2ReviewCanvas');
        return {
          note: document.getElementById('v2ReviewNote')?.textContent ?? '',
          saveHidden: document.getElementById('v2ReviewSave').hidden,
          width: canvas.width,
          height: canvas.height
        };
      });
      assert.match(instant.note, /^Preview 96×64 /,
        `the tap puts a picture up immediately, got "${instant.note}"`);
      assert.match(instant.note, /nothing has been written yet/);
      // A PREVIEW MAY NOT QUOTE A FILE'S WEIGHT. stillLine's "· 12 kB JPEG ·"
      // is a measurement of a thing that does not exist yet.
      assert.ok(!/JPEG/.test(instant.note),
        `a preview never describes a file, got "${instant.note}"`);
      assert.equal(instant.saveHidden, true,
        'and Save is not offered for a file that has not been made');
      assert.deepEqual([instant.width, instant.height], [96, 64],
        'the preview is the picture at its own size');

      // THEN THE FILE ARRIVES ON ITS OWN, with no further tap.
      await page.waitForFunction(() => {
        const note = document.getElementById('v2ReviewNote')?.textContent ?? '';
        return note.startsWith('Held — ')
          && !document.getElementById('v2Review').classList.contains('busy');
      }, null, { timeout: 30000 });
      const settled = await page.evaluate(() => ({
        note: document.getElementById('v2ReviewNote')?.textContent ?? '',
        clarity: document.querySelector('#v2ReviewClarity .active')?.dataset.clarity ?? ''
      }));
      assert.match(settled.note, /JPEG/,
        `the settled readout describes the actual file, got "${settled.note}"`);
      assert.equal(settled.clarity, 'high', 'at the setting that was tapped');

      await page.close();
    });
  });

/*
 * A DEVICE THAT CANNOT SHOW AN ERROR CANNOT REPORT ONE.
 *
 * Joshua tests on a real installed iPhone PWA, where there is no console. So
 * when something breaks there the whole report available is "it's failing" —
 * which is how v0.101.0 came to be debugged by guessing while every headless
 * test kept passing.
 *
 * The banner is inline in the page rather than part of the app, and that is
 * the point: it has to be listening before any module loads, so it can report
 * a module that failed to parse or import. The app's own code cannot do that,
 * because by then it is the thing that did not load.
 */
test('a fault on the device says what it was, and otherwise stays out of the way (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForSelector('#v2ImportPick');

      // A CLEAN BOOT SAYS NOTHING, and leaves nothing in the document. A
      // diagnostic that might itself be a suspect is worth nothing, so it
      // adds no markup at all until it has something to report.
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2Fault')), null,
      'nothing is wrong, so there is nothing in the page');

      // A THROWN ERROR REACHES IT, with the file and line.
      await page.evaluate(() => {
        window.dispatchEvent(new ErrorEvent('error', {
          message: 'ReferenceError: held is not defined',
          filename: 'http://example/app/v2/app.js',
          lineno: 4242
        }));
      });
      const shown = await page.evaluate(() => ({
        present: !!document.getElementById('v2Fault'),
        text: document.getElementById('v2FaultText')?.textContent ?? ''
      }));
      assert.equal(shown.present, true, 'a real fault is not silent');
      assert.match(shown.text, /held is not defined/);
      assert.match(shown.text, /app\.js:4242/, 'and it says where');

      // REPEATS DO NOT PILE UP. A broken frame loop throws every frame, and a
      // banner that grows without bound is its own problem.
      await page.evaluate(() => {
        for (let i = 0; i < 5; i++) {
          window.dispatchEvent(new ErrorEvent('error', {
            message: 'ReferenceError: held is not defined',
            filename: 'http://example/app/v2/app.js',
            lineno: 4242
          }));
        }
      });
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2FaultText').textContent.split('\n\n').length), 1,
      'the same fault is reported once');

      // A REJECTED PROMISE COUNTS TOO — most of this app is async, so a
      // handler that only caught throws would miss the common case.
      await page.evaluate(() => {
        window.dispatchEvent(Object.assign(
          new Event('unhandledrejection'), { reason: new Error('decode failed') }));
      });
      assert.match(await page.evaluate(() =>
        document.getElementById('v2FaultText').textContent), /decode failed/);

      // AND IT CAN BE PUT AWAY, which takes it back out of the document.
      await page.click('#v2FaultClose');
      assert.equal(await page.evaluate(() =>
        document.getElementById('v2Fault')), null);

      await page.close();
    });
  });

/*
 * AN UPLOAD THAT FAILED MUST NOT REPORT SUCCESS.
 *
 * Joshua, 2026-09-21: "I tried to load like a 4kx8k image my camera did at
 * 36mp and it failed… it shouldn't as it has loaded that size before."
 *
 * A GPU will not carry a texture past MAX_TEXTURE_SIZE, and this is the part
 * that made it impossible to see: texImage2D does not throw for one. It
 * raises GL_INVALID_VALUE and leaves the texture undefined, so uploadStill
 * returned true for a texture that does not exist and every stage after it
 * worked on nothing — a picture rendered as black rather than a message
 * saying it could not be rendered at all.
 *
 * The limit is whatever the machine running this says it is, so the test asks
 * the context rather than hard-coding a number, and builds its oversized
 * source one pixel past it. Deliberately eight pixels tall: this is about the
 * EDGE limit, and a full-size canvas would be measuring memory instead.
 */
test('a texture past the GPU’s limit is refused, not reported as uploaded (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForTimeout(400);

      const measured = await page.evaluate(async () => {
        const { GlRenderer } = await import('./app/v2/render/gl-renderer.js');
        const out = document.createElement('canvas');
        const renderer = new GlRenderer(out);
        if (renderer.unavailableReason) return { skip: renderer.unavailableReason };
        const limit = renderer.maxEdge;
        const strip = (width) => {
          const canvas = document.createElement('canvas');
          canvas.width = width; canvas.height = 8;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#8ab'; ctx.fillRect(0, 0, width, 8);
          return canvas;
        };
        return {
          limit,
          atLimit: renderer.uploadStill(strip(limit)),
          pastLimit: renderer.uploadStill(strip(limit + 1)),
          ordinary: renderer.uploadStill(strip(64))
        };
      });
      if (measured.skip) { await page.close(); return; }

      assert.ok(measured.limit > 0,
        'the renderer can say what this GPU carries, which nothing used to ask');
      assert.equal(measured.ordinary, true, 'an ordinary picture uploads');
      assert.equal(measured.atLimit, true,
        `exactly at the limit is still carried (${measured.limit} px)`);
      assert.equal(measured.pastLimit, false,
        `one pixel past it is refused rather than silently doing nothing `
        + `(limit ${measured.limit})`);

      await page.close();
    });
  });

/*
 * A BIG PICTURE IS SHOWN ON A SCREEN, NOT AT ITS OWN SIZE.
 *
 * Joshua, 2026-09-21: "I tried to load like a 4kx8k image my camera did at
 * 36mp and it failed… it shouldn't as it has loaded that size before."
 *
 * A canvas costs four bytes a pixel whatever it is showing, so a 4000 × 8000
 * picture is 128 MB per canvas — and opening one in the review used to make
 * two more of them at full size, the one on screen and the bitmap the file
 * was decoded back into, on top of the GL canvas, the copy-out the encoder
 * reads, the held negative and the source image. iOS kills the web process
 * for that rather than refusing it.
 *
 * What is asserted is the split: the canvas being LOOKED AT is capped to
 * something a phone screen can use, and the FILE is still the picture's own
 * full size. Those two must not be allowed to drift into each other — the
 * whole point of this app is that what it saves is what the sensor saw.
 */
test('a 36-megapixel import is shown small and saved full size (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(base);
      await page.waitForSelector('#v2ImportPick');

      // 4000 × 8000, which is the shape he named: a tall 32 MP frame.
      const jpg = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 4000; canvas.height = 8000;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createLinearGradient(0, 0, 4000, 8000);
        grad.addColorStop(0, '#101820'); grad.addColorStop(1, '#e6eef6');
        ctx.fillStyle = grad; ctx.fillRect(0, 0, 4000, 8000);
        ctx.fillStyle = '#ffffff';
        for (let i = 0; i < 40; i++) ctx.fillRect(i * 100, 1000, 30, 6000);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      });
      await page.setInputFiles('#v2ImportFile', {
        name: 'big.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpg)
      });
      await page.waitForSelector('#v2Review:not([hidden])', { timeout: 20000 });
      await page.waitForFunction(() =>
        (document.getElementById('v2ReviewNote')?.textContent ?? '').startsWith('Held — '),
        null, { timeout: 120000 });

      const shown = await page.evaluate(() => ({
        note: document.getElementById('v2ReviewNote')?.textContent ?? '',
        width: document.getElementById('v2ReviewCanvas').width,
        height: document.getElementById('v2ReviewCanvas').height,
        importWidth: document.getElementById('v2ImportCanvas').width,
        importHeight: document.getElementById('v2ImportCanvas').height
      }));
      assert.deepEqual(errors, [], 'a picture this size is not an error');

      // THE CANVAS IS A SCREEN COPY. 2048 on the longest edge, aspect kept.
      assert.deepEqual([shown.width, shown.height], [1024, 2048],
        `the review shows a screen copy, got ${shown.width}×${shown.height}`);
      assert.deepEqual([shown.importWidth, shown.importHeight], [1024, 2048],
        'and so does the import panel, which is display-only for the same reason');

      // THE FILE IS NOT. Everything saved and measured is the full frame.
      assert.match(shown.note, /^Held — 4000×8000 · /,
        `the file is still the picture's own size, got "${shown.note}"`);
      // AND THE READOUT SAYS THE TWO DIFFER, rather than letting the size on
      // the line be read as the size on the screen.
      assert.match(shown.note, /shown at 1024×2048/,
        `the difference is stated, got "${shown.note}"`);


      await page.close();
    });
  });

/*
 * SHARPEN IS THE TWO SETTINGS, NOT A THIRD ONE.
 *
 * Joshua found the pair by testing them: "doing Full & High helps with the
 * image and makes it sharper without it looking distorted… can create a
 * image 'Sharpen' button to use those two combinations by default". So the
 * button must move the two rows it stands for — a preset that set some
 * private third value would be a mystery box — and it must go back off,
 * because in the same message: "some images like with the fence it makes it
 * a bit worse", and an A/B is the only way to know which kind a picture is.
 */
test('Sharpen sets auto-levels Full and clarity High, and puts them back (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForSelector('#v2SharpenRow [data-sharpen]');

      const read = () => page.evaluate(() => ({
        levels: document.querySelector('#v2LevelsRow .active')?.dataset.levels ?? '',
        clarity: document.querySelector('#v2ClarityRow .active')?.dataset.clarity ?? '',
        on: document.querySelector('#v2SharpenRow [data-sharpen]').classList.contains('active'),
        pressed: document.querySelector('#v2SharpenRow [data-sharpen]')
          .getAttribute('aria-pressed')
      }));

      await page.evaluate(() => {
        document.querySelector('#v2LevelsRow [data-levels="off"]').click();
        document.querySelector('#v2ClarityRow [data-clarity="off"]').click();
      });
      const before = await read();
      assert.equal(before.on, false, 'off to begin with');

      await page.click('#v2SharpenRow [data-sharpen]');
      const on = await read();
      assert.equal(on.levels, 'full', 'Sharpen IS auto-levels Full');
      assert.equal(on.clarity, 'high', 'and clarity High');
      assert.equal(on.on, true);
      assert.equal(on.pressed, 'true', 'and it says so to a screen reader');

      await page.click('#v2SharpenRow [data-sharpen]');
      const off = await read();
      assert.equal(off.levels, 'off', 'one more tap puts both back');
      assert.equal(off.clarity, 'off');
      assert.equal(off.on, false);

      // AND IT ONLY LIGHTS FOR THE PAIR. Half of it is not Sharpen, and a
      // button that claimed otherwise would misdescribe the picture.
      await page.click('#v2LevelsRow [data-levels="full"]');
      const half = await read();
      assert.equal(half.levels, 'full');
      assert.equal(half.on, false,
        'auto-levels Full on its own is not Sharpen');

      await page.close();
    });
  });

/*
 * CLARITY MUST NOT SPEND MORE PICTURE THAN IT HAS.
 *
 * An unsharp mask overshoots on purpose. What it may not do is drive so far
 * that a run of pixels all stop at the same wall, because a row of pixels
 * pinned at 255 is not an edge, it is a white rind around one — the halo
 * Joshua saw when he sent Off/Low/Medium/High of the same sheet and said the
 * sharper it gets, the more it needs something to balance it.
 *
 * The scene is built to provoke exactly that: fine dark lines on ground that
 * is already near white, and fine bright lines on ground already near black,
 * so almost every overshoot asks for room the pixel does not have. Under the
 * old clamp this scene pins a large share of the frame. What is asserted is
 * both halves of the bargain — clarity still has to SHARPEN, and it has to do
 * it without flattening the picture into the rails.
 */
test('clarity bends its overshoot into the room left, rather than clamping (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);

      const measured = await page.evaluate(async () => {
        const { GlRenderer } = await import('./app/v2/render/gl-renderer.js');
        const scene = document.createElement('canvas');
        scene.width = 960; scene.height = 720;
        const g = scene.getContext('2d');
        // Top third: near-white ground with fine dark detail on it, so almost
        // every overshoot asks for room the pixel does not have.
        g.fillStyle = '#eceff2'; g.fillRect(0, 0, 960, 240);
        g.fillStyle = '#3a4048';
        for (let i = 0; i < 60; i++) g.fillRect(i * 16, 30, 5, 180);
        // Middle third: near-black ground with fine bright detail, the same
        // problem against the other wall.
        g.fillStyle = '#12151a'; g.fillRect(0, 240, 960, 240);
        g.fillStyle = '#c8cfd8';
        for (let i = 0; i < 60; i++) g.fillRect(i * 16 + 8, 270, 5, 180);
        // Bottom third: a LOW-CONTRAST field, and the band limit is the only
        // thing standing between it and a white wall. Nothing here is near a
        // rail, so headroom has no opinion — but a strong mask multiplying a
        // six-level ripple is exactly how a smooth surface blows out.
        const field = g.createImageData(960, 240);
        for (let y = 0; y < 240; y++) {
          for (let x = 0; x < 960; x++) {
            const v = 190 + Math.round(18 * Math.sin(x / 3) * Math.cos(y / 4));
            const k = (y * 960 + x) * 4;
            field.data[k] = v; field.data[k + 1] = v + 2;
            field.data[k + 2] = v + 5; field.data[k + 3] = 255;
          }
        }
        g.putImageData(field, 0, 480);
        const image = new Image();
        image.src = scene.toDataURL();
        await image.decode();

        const out = document.createElement('canvas');
        const renderer = new GlRenderer(out);
        if (renderer.unavailableReason) return { skip: renderer.unavailableReason };

        const read = (clarity) => {
          out.width = 960; out.height = 720;
          renderer.uploadStill(image);
          renderer.render('rgb', { width: 960, height: 720 }, undefined, { clarity });
          const c = document.createElement('canvas');
          c.width = 960; c.height = 720;
          const x = c.getContext('2d');
          x.drawImage(out, 0, 0);
          const d = x.getImageData(0, 0, 960, 720).data;
          let pinned = 0, lost = 0, sum = 0, n = 0, fieldHigh = 0, fieldLow = 255;
          for (let y = 0; y < 720; y++) {
            for (let i = 0; i < 959; i++) {
              const k = (y * 960 + i) * 4;
              if (d[k] >= 255 || d[k + 1] >= 255 || d[k + 2] >= 255
                || d[k] <= 0 || d[k + 1] <= 0 || d[k + 2] <= 0) pinned++;
              const a = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
              // CLIPPED / CRUSHED, exposure.ts's own thresholds.
              if (a >= 250 || a <= 5) lost++;
              // The low-contrast field's own extremes, away from its seams.
              if (y > 500 && y < 700) {
                if (a > fieldHigh) fieldHigh = a;
                if (a < fieldLow) fieldLow = a;
              }
              const b = 0.2126 * d[k + 4] + 0.7152 * d[k + 5] + 0.0722 * d[k + 6];
              sum += Math.abs(a - b); n++;
            }
          }
          return {
            pinned: pinned / n, lost: lost / n, acutance: sum / n,
            fieldHigh, fieldLow
          };
        };
        return {
          off: read(undefined),
          high: read({ amount: 2, floor: 0.026 }),
          // FAR past any level the app offers. The band limit's distinctive
          // property is that the artefact stops growing with the dial.
          wild: read({ amount: 8, floor: 0.026 })
        };
      });

      assert.deepEqual(errors, [], 'the clarity shader compiles and runs');
      if (measured.skip) { await page.close(); await context.close(); return; }

      // It still sharpens. A limiter that protected the picture by doing
      // nothing would pass the half below and be worthless.
      assert.ok(measured.high.acutance > measured.off.acutance * 1.15,
        `clarity still sharpens (${measured.off.acutance.toFixed(2)} → ${measured.high.acutance.toFixed(2)})`);

      // And it does not do it by flattening the frame onto the rails. This
      // scene is the worst case on purpose, and the numbers are the reason
      // the bound is where it is: the old clamp drove 59.8% of it past
      // exposure.ts's clipped/crushed thresholds and pinned 55.0% of it at a
      // rail outright. The limit brings that to 25.8% and 27.6% while
      // keeping 83% of the acutance the clamp bought (17.48 → 26.57 became
      // 17.48 → 25.03). 40% is comfortably between the two.
      // THE LOW-CONTRAST FIELD IS WHERE THE BAND LIMIT IS THE ONLY LIMIT.
      // It sits around 190 with an 18-level ripple, so it is nowhere near a
      // rail and headroom has no opinion about it at all — a mask that only
      // watched the rails would multiply that ripple until the surface went
      // white, which is what a strong setting did to a blurred background.
      // Held inside its own range, the field can only ever reach its local
      // extremes and a little past them.
      assert.ok(measured.high.fieldHigh < 235,
        `a smooth surface is not blown out by a strong mask, got `
        + `${measured.high.fieldHigh.toFixed(0)} from a field that peaks at 213`);
      assert.ok(measured.high.fieldLow > 145,
        `nor crushed, got ${measured.high.fieldLow.toFixed(0)} from a floor of 167`);
      // And four times the amount cannot push it further: there is nowhere
      // further to go inside the neighbourhood's own range.
      assert.ok(measured.wild.fieldHigh <= measured.high.fieldHigh + 2,
        `four times the amount is not four times the artefact: field peaks at `
        + `${measured.high.fieldHigh.toFixed(0)} and ${measured.wild.fieldHigh.toFixed(0)}`);

      const added = measured.high.lost - measured.off.lost;
      assert.ok(added < 0.40,
        `clarity keeps the frame off the rails: ${(measured.off.lost * 100).toFixed(1)}% → `
        + `${(measured.high.lost * 100).toFixed(1)}% clipped or crushed, `
        + `${(measured.high.pinned * 100).toFixed(1)}% pinned`);

      await page.close();
      await context.close();
    });
  });

/*
 * THE IMPORT EDITOR, driven.
 *
 * A real picture goes through the file input, and what is asserted is the
 * thing a static test cannot reach: the review opens on it, the canvas
 * carries the picture's OWN size, tapping a lens in the review's strip
 * re-renders the held picture at that same size, a filter a single frame
 * cannot feed is disabled rather than tappable, and Discard leaves nothing
 * claiming to be a file.
 */
test('an imported picture opens in the review and is edited there (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForSelector('#v2ImportPick');

      // A PNG with a real range in it: 96×64, a dark half and a bright half,
      // so the census has something to measure and is not the flat grey that
      // would make every luma question trivially true.
      const png = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#101418';
        ctx.fillRect(0, 0, 48, 64);
        ctx.fillStyle = '#e8f0f6';
        ctx.fillRect(48, 0, 48, 64);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return Array.from(bytes);
      });
      await page.setInputFiles('#v2ImportFile', {
        name: 'two-tone.png', mimeType: 'image/png', buffer: Buffer.from(png)
      });

      // The review opens on it, and the canvas is the PICTURE'S own size.
      await page.waitForSelector('#v2Review:not([hidden])', { timeout: 10000 });
      await page.waitForFunction(() =>
        (document.getElementById('v2ReviewNote')?.textContent ?? '').startsWith('Held — '),
        null, { timeout: 30000 });
      const opened = await page.evaluate(() => ({
        note: document.getElementById('v2ReviewNote')?.textContent ?? '',
        width: document.getElementById('v2ReviewCanvas').width,
        height: document.getElementById('v2ReviewCanvas').height,
        drop: document.getElementById('v2ReviewRetake')?.textContent ?? '',
        keep: document.getElementById('v2ReviewKeep')?.textContent ?? '',
        filters: document.querySelectorAll('#v2ReviewFilters [data-filter]').length,
        custom: document.querySelectorAll('#v2ReviewFilters [data-lens-new]').length
      }));
      assert.deepEqual([opened.width, opened.height], [96, 64],
        `the imported picture at its own full size, got "${opened.note}"`);
      assert.match(opened.note, /from two-tone\.png/, 'and it names the file it came from');
      assert.match(opened.note, /an imported picture at its own full size/);
      assert.equal(opened.drop, 'Discard', 'you cannot RETAKE a picture the camera never took');
      assert.equal(opened.keep, 'Done');
      assert.ok(opened.filters >= 4, `the review carries a filter strip, got ${opened.filters}`);
      assert.equal(opened.custom, 0, 'but not Custom +, which opens a panel underneath it');

      // A FILTER A SINGLE FRAME CANNOT FEED IS DISABLED, not merely refused
      // after the tap. Speed builds its picture from a sequence.
      await page.waitForFunction(() => {
        const speed = document.querySelector('#v2ReviewFilters [data-filter="speed"]');
        return speed === null || speed.disabled === true;
      }, null, { timeout: 5000 });

      // Tapping a lens in the review re-renders the HELD picture, at the
      // same size — a re-resolve against anything else would change it.
      await page.click('#v2ReviewFilters [data-filter="ironbow"]');
      await page.waitForFunction(() => {
        const note = document.getElementById('v2ReviewNote')?.textContent ?? '';
        return note.startsWith('Held — ')
          && !document.getElementById('v2Review').classList.contains('busy');
      }, null, { timeout: 60000 });
      const edited = await page.evaluate(() => ({
        width: document.getElementById('v2ReviewCanvas').width,
        height: document.getElementById('v2ReviewCanvas').height,
        active: document.querySelector('#v2ReviewFilters .filter.active')?.dataset.filter ?? '',
        pageActive: document.querySelector('#v2FilterStrip .filter.active')?.dataset.filter ?? ''
      }));
      assert.deepEqual([edited.width, edited.height], [96, 64],
        'the re-render keeps the held size');
      assert.equal(edited.active, 'ironbow');
      assert.equal(edited.pageActive, 'ironbow',
        'two strips, one idea of which filter is on');

      // DISCARD lets the picture go and claims nothing was written.
      await page.click('#v2ReviewRetake');
      await page.waitForFunction(() =>
        document.getElementById('v2Review').hidden === true, null, { timeout: 5000 });
      const dropped = await page.evaluate(() => ({
        line: document.getElementById('v2PhotoResult')?.textContent ?? '',
        shareHidden: document.getElementById('v2SharePhoto').hidden,
        canvasHidden: document.getElementById('v2ImportCanvas').hidden
      }));
      assert.match(dropped.line, /^Discarded — /, `got "${dropped.line}"`);
      assert.match(dropped.line, /untouched/, 'and says the original is unharmed');
      assert.equal(dropped.shareHidden, true, 'nothing left claiming to be a file');
      assert.equal(dropped.canvasHidden, true, 'and the import is let go with it');
    });
  });

/*
 * AUTO-LEVELS, measured on the GPU.
 *
 * Two things a static test cannot reach. First, that the stretch actually
 * expands a flat picture's contrast — the whole point, and the thing relief's
 * note says uLumaRange could NOT do. Second, and more important, that it is
 * REFUSED where it would be dishonest: Ironbow's output is a palette choice,
 * and stretching it by the camera's black and white points would correct one
 * picture by another's numbers.
 */
test('auto-levels expands a flat picture, and is refused by a palette (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(base);
      await page.waitForSelector('#v2ImportPick');

      // A DELIBERATELY FLAT picture: every pixel between luma 40 and 70, plus
      // one white and one black pixel. Those two are what pins the absolute
      // range to 0..1 and makes the old measurement an identity; the
      // percentile points step over them and find the narrow band.
      const png = await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        const img = ctx.createImageData(64, 64);
        for (let i = 0; i < 64 * 64; i++) {
          const y = 40 + (i % 31);
          img.data[i * 4] = y;
          img.data[i * 4 + 1] = y;
          img.data[i * 4 + 2] = y;
          img.data[i * 4 + 3] = 255;
        }
        for (let c = 0; c < 3; c++) { img.data[c] = 255; img.data[4 + c] = 0; }
        ctx.putImageData(img, 0, 0);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      });
      await page.setInputFiles('#v2ImportFile', {
        name: 'flat.png', mimeType: 'image/png', buffer: Buffer.from(png)
      });
      await page.waitForSelector('#v2Review:not([hidden])', { timeout: 10000 });
      await page.waitForFunction(() =>
        (document.getElementById('v2ReviewNote')?.textContent ?? '').startsWith('Held — '),
        null, { timeout: 30000 });

      /**
       * The spread of luma actually on the review canvas — as a standard
       * deviation, and as a PERCENTILE band.
       *
       * Never as min-to-max. This picture carries one white pixel and one
       * black one, so its absolute spread is 255 before and after and says
       * nothing — which is precisely why the feature measures percentiles
       * and not uLumaRange. An earlier version of this test asserted on the
       * absolute spread and failed for exactly that reason.
       */
      const spread = async () => page.evaluate(() => {
        const canvas = document.getElementById('v2ReviewCanvas');
        const ctx = canvas.getContext('2d');
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const counts = new Uint32Array(256);
        let n = 0;
        let sum = 0;
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 4) {
          const y = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          counts[Math.max(0, Math.min(255, Math.round(y)))]++;
          sum += y;
          sumSq += y * y;
          n++;
        }
        const at = (share) => {
          let seen = 0;
          for (let i = 0; i < 256; i++) {
            seen += counts[i];
            if (seen >= n * share) return i;
          }
          return 255;
        };
        const mean = sum / n;
        return {
          band: at(0.99) - at(0.01),
          sd: Math.sqrt(Math.max(0, sumSq / n - mean * mean))
        };
      });

      const before = await spread();
      await page.click('.legacy-edits summary');
      await page.click('#v2ReviewLevels [data-levels="full"]');
      await page.waitForFunction(() => {
        const note = document.getElementById('v2ReviewNote')?.textContent ?? '';
        return note.startsWith('Held — ')
          && !document.getElementById('v2Review').classList.contains('busy');
      }, null, { timeout: 60000 });
      const after = await spread();

      // THE MEASUREMENT. A band of ~31 luma levels stretched to fill the
      // range is roughly an eightfold expansion; anything above 3x proves the
      // stretch is real and is not the identity uLumaRange would have given.
      assert.ok(after.sd > before.sd * 3,
        `the flat picture's contrast expands: sd ${before.sd.toFixed(2)} -> ${after.sd.toFixed(2)}`);
      assert.ok(after.band > before.band * 3,
        `and the band the picture occupies widens: ${before.band} -> ${after.band} levels`);

      // REFUSED BY A PALETTE, tested as the gate itself rather than through
      // the ramp: render Ironbow at Full and at Off and require the picture
      // not to move. If the stretch leaked into a palette mapping, it could
      // not leave the result identical.
      //
      // Ramp MEMBERSHIP would have been the obvious check and it is the
      // wrong instrument here — this canvas is decoded from the JPEG, and
      // JPEG chroma subsampling rings around the single isolated white pixel
      // this picture carries on purpose. That ringing put one pixel off the
      // ramp and said nothing whatever about auto-levels.
      const settle = () => page.waitForFunction(() => {
        const note = document.getElementById('v2ReviewNote')?.textContent ?? '';
        return note.startsWith('Held — ')
          && !document.getElementById('v2Review').classList.contains('busy');
      }, null, { timeout: 60000 });
      await page.click('#v2ReviewFilters [data-filter="ironbow"]');
      await settle();
      const rampAtFull = await spread();
      await page.click('#v2ReviewLevels [data-levels="off"]');
      await settle();
      const rampAtOff = await spread();
      assert.ok(Math.abs(rampAtFull.sd - rampAtOff.sd) < 0.5,
        'a palette mapping is untouched by auto-levels: Ironbow renders the same at Full and '
        + `at Off, sd ${rampAtFull.sd.toFixed(2)} vs ${rampAtOff.sd.toFixed(2)}`);
      assert.equal(rampAtFull.band, rampAtOff.band,
        `and occupies the same band: ${rampAtFull.band} vs ${rampAtOff.band}`);
    });
  });

test('every camera is a button, and the row marks the one that really opened (fake devices)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(400);
      // This browser grants the camera up front, so names are known already —
      // but nothing is running, and nothing may claim to be.
      assert.equal(await page.locator('#v2CameraList .active').count(), 0, 'no camera is marked before one runs');

      await page.click('#v2EnableCamera');
      const row = () => page.evaluate(() => ({
        track: window.VisualCamera.diagnostics.trackLabel,
        active: [...document.querySelectorAll('#v2CameraList .active')].map((b) => b.textContent),
        names: [...document.querySelectorAll('#v2CameraList button')].map((b) => b.textContent),
        note: document.getElementById('v2CameraNote').textContent
      }));
      const settled = (name) => page.waitForFunction((wanted) => {
        const active = document.querySelector('#v2CameraList .active');
        return active?.textContent === wanted && !active.disabled
          && window.VisualCamera.state === 'live';
      }, name, { timeout: 15000 });

      await settled('fake_device_0');
      assert.deepEqual((await row()).names, ['fake_device_0', 'fake_device_1', 'fake_device_2']);

      await page.click('#v2CameraList button:nth-child(3)');
      await settled('fake_device_2');
      const chosen = await row();
      assert.equal(chosen.track, 'fake_device_2', 'the stream moved, not just the highlight');
      assert.deepEqual(chosen.active, ['fake_device_2']);
      assert.equal(chosen.note, '');

      // A camera that cannot be opened: the engine falls back, and the row has
      // to say so instead of highlighting what was tapped.
      await page.evaluate(() => {
        const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = (wanted) => (wanted.video?.deviceId
          ? Promise.reject(new DOMException('gone', 'OverconstrainedError')) : real(wanted));
      });
      await page.click('#v2CameraList button:nth-child(2)');
      await page.waitForFunction(() =>
        /did not open/.test(document.getElementById('v2CameraNote').textContent),
        null, { timeout: 15000 });
      const refused = await row();
      assert.match(refused.note, /^fake_device_1 did not open, so the browser started /);
      assert.ok(!refused.active.includes('fake_device_1'), 'the refused camera is not marked as running');
      await page.close();
    }, ['--use-fake-device-for-media-stream=device-count=3']);
  });

/*
 * COMPARE WITH, STEADY AND THE RATE, through the real shaders. `grab` reads the
 * filter's own 0..1 value back out of the ramp it was painted with.
 */
const MOTION_LAB = `
  const { GlRenderer } = await import('/app/v2/render/gl-renderer.js');
  const { ironbowLut, setCustomFilters, AGE_STATE, SHADER_HEADER } = await import('/app/v2/filters/registry.js');
  const size = { width: 192, height: 256 };
  const canvas = document.createElement('canvas');
  const renderer = new GlRenderer(canvas);
  if (renderer.unavailableReason) return { unavailable: renderer.unavailableReason };
  const lut = ironbowLut();
  const source = document.createElement('canvas');
  source.width = 768; source.height = 1024;
  Object.defineProperty(source, 'videoWidth', { value: 768 });
  Object.defineProperty(source, 'videoHeight', { value: 1024 });
  const ctx = source.getContext('2d');
  let seed = 5;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const room = document.createElement('canvas');
  room.width = 900; room.height = 1160;
  const rc = room.getContext('2d');
  rc.fillStyle = '#777'; rc.fillRect(0, 0, 900, 1160);
  for (let i = 0; i < 260; i++) {
    const g = 40 + random() * 170 | 0;
    rc.fillStyle = 'rgb(' + g + ',' + g + ',' + g + ')';
    rc.fillRect(random() * 900, random() * 1160, 20 + random() * 90, 20 + random() * 90);
  }
  /** The room seen from a hand at (hx, hy), with an optional thing in it. */
  const paint = (hx, hy, thing) => {
    ctx.drawImage(room, -66 - hx, -68 - hy);
    if (thing) { ctx.fillStyle = thing.colour ?? '#eee'; ctx.fillRect(thing.x - hx, thing.y - hy, thing.w, thing.h); }
  };
  const frame = (id, fps, time) => {
    renderer.uploadFrame(source);
    renderer.render(id, size, size, { fps, time });
    const error = renderer.unavailableReason;
    const copy = document.createElement('canvas');
    copy.width = size.width; copy.height = size.height;
    const c = copy.getContext('2d'); c.drawImage(canvas, 0, 0);
    const data = c.getImageData(0, 0, size.width, size.height).data;
    renderer.snapshotHistory(size);
    if (error) throw new Error(error);
    return data;
  };
  const near = new Map();
  const value = (r, g, b) => {
    const key = r * 65536 + g * 256 + b;
    if (!near.has(key)) {
      let best = 0, gap = Infinity;
      for (let i = 0; i < 256; i++) {
        const d = (lut[i * 4] - r) ** 2 + (lut[i * 4 + 1] - g) ** 2 + (lut[i * 4 + 2] - b) ** 2;
        if (d < gap) { gap = d; best = i; }
      }
      near.set(key, best / 255);
    }
    return near.get(key);
  };
  /** Mean value inside a box given in source pixels. */
  const grab = (data, x, y, w, h) => {
    let sum = 0, n = 0;
    for (let py = Math.ceil(y / 4); py < (y + h) / 4; py++) for (let px = Math.ceil(x / 4); px < (x + w) / 4; px++) {
      const i = (py * size.width + px) * 4; sum += value(data[i], data[i + 1], data[i + 2]); n++;
    }
    return sum / n;
  };
`;

test('Compare with reaches the frame it says, and fills up without a flash (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        // The bar comes in frame 20 and stays. Difference shows it for as long
        // as the frame compared against is one from before it came.
        const seen = {}, once = {};
        for (const back of [1, 4, 8, 16]) for (const stays of [true, false]) {
          renderer.forgetHistory();
          renderer.setComparison(back, false);
          const lit = [];
          for (let i = 0; i < 44; i++) {
            paint(0, 0, i === 20 || (stays && i > 20) ? { x: 300, y: 400, w: 160, h: 160 } : null);
            if (grab(frame('difference', 30), 320, 420, 120, 120) > 0.2) lit.push(i);
          }
          if (stays) seen[back] = [lit[0], lit.at(-1), lit.length]; else once[back] = lit;
        }
        // Coming back after a gap: what was kept is dropped, not compared.
        renderer.setComparison(8, false);
        for (let i = 0; i < 10; i++) { paint(0, 0); frame('difference', 30); }
        renderer.forgetHistory();
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 768, 1024);
        return { seen, once, afterGap: grab(frame('difference', 30), 40, 40, 680, 900) };
      })()`);
      assert.equal(result.unavailable, undefined);
      assert.deepEqual(result.seen, { 1: [20, 20, 1], 4: [20, 23, 4], 8: [20, 27, 8], 16: [20, 35, 16] });
      // Joshua, 2026-12-29: at 16 back his foot "past in view 2 times when it was
      // once". It showed again when the frame compared against was the one with
      // the foot in it. One frame back the two run into each other and are one.
      assert.deepEqual(result.once, { 1: [20, 21], 4: [20], 8: [20], 16: [20] }, 'what passed once shows once');
      assert.ok(result.afterGap < 0.02, `a forgotten past reads as no change, got ${result.afterGap}`);
      await page.close();
    });
  });

test('Steady cancels the hand and leaves what moved on its own (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        const out = {};
        for (const id of ['trails', 'speed', 'motion', 'flow', 'difference']) for (const steady of [false, true]) {
          renderer.forgetHistory();
          renderer.setComparison(8, steady);
          let roomSum = 0, thingSum = 0, n = 0;
          for (let i = 0; i < 30; i++) {
            const hx = 14 * Math.sin(i / 7), hy = 10 * Math.sin(i / 5 + 1);
            const y = 300 + i * 2;
            paint(hx, hy, { x: 300, y, w: 150, h: 150, colour: '#fafafa' });
            const data = frame(id, 30);
            // Motion and Flow are not painted with the ramp, so they are drawn
            // to prove they run and are not read back.
            if (i < 18 || id === 'motion' || id === 'flow') continue;
            thingSum += grab(data, 304 - hx, y - hy + 134, 142, 14);
            roomSum += grab(data, 40, 600, 680, 380); n++;
          }
          out[id + (steady ? ' steady' : '')] = { room: roomSum / n, thing: thingSum / n };
        }
        return { out, reading: renderer.steadyReading };
      })()`);
      assert.equal(result.unavailable, undefined);
      for (const id of ['trails', 'speed']) {
        const loose = result.out[id];
        const held = result.out[`${id} steady`];
        // Trails keeps the brightest moment of the last half second, so its
        // room is the worst frame of many; Speed's is the usual one.
        assert.ok(held.room < loose.room / (id === 'speed' ? 10 : 2.5),
          `${id}: the room must go quiet, ${loose.room.toFixed(3)} -> ${held.room.toFixed(3)}`);
        assert.ok(held.thing > loose.thing * 0.5 && held.thing > held.room * 5,
          `${id}: the moving thing must stay, ${loose.thing.toFixed(3)} -> ${held.thing.toFixed(3)}`);
      }
      assert.equal(result.reading.verdict, 'matched');
      assert.ok(result.reading.travel > 0.5, 'and it says how far it moved the picture');
      await page.close();
    });
  });

test('Speed reads the same at 30 and 60 fps, and "time since motion" counts real seconds (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        // A soft ramp sliding along: no hard edge, so no clipping anywhere.
        const slide = (x) => {
          const g = ctx.createLinearGradient(x, 0, x + 768, 0);
          for (let i = 0; i <= 8; i++) g.addColorStop(i / 8, i % 2 ? '#ddd' : '#333');
          ctx.fillStyle = g; ctx.fillRect(0, 0, 768, 1024);
        };
        const speed = {};
        for (const fps of [30, 60]) {
          renderer.setComparison(1, false);
          renderer.forgetHistory();
          for (let i = 0; i < 6; i++) { slide(0); frame('rgb', fps); frame('speed', fps); }
          let data;
          for (let i = 0; i < fps * 0.6; i++) { slide(480 * i / fps); data = frame('speed', fps); }
          speed[fps] = grab(data, 320, 200, 120, 600);
        }
        setCustomFilters([{ id: 'age-lab', name: 'age', family: 'motion', temporal: true, supportsPhoto: true,
          supportsVideo: true, state: AGE_STATE, fragment: SHADER_HEADER +
            'void main() { gl_FragColor = vec4(texture2D(uRamp, vec2(texture2D(uState, vUv).r, 0.5)).rgb, 1.0); }' }]);
        paint(0, 0);
        let age;
        for (let i = 0; i < 60; i++) age = grab(frame('age-lab', 30), 100, 100, 400, 400);
        return { speed, age };
      })()`);
      assert.equal(result.unavailable, undefined);
      const { speed, age } = result;
      assert.ok(speed[30] > 0.05, `the slide must register, got ${speed[30]}`);
      assert.ok(Math.abs(speed[60] / speed[30] - 1) < 0.2,
        `the same movement at 30 and 60 fps: ${speed[30].toFixed(3)} and ${speed[60].toFixed(3)}`);
      // Two seconds of a six-second window. It read FULL here until the state
      // pass was told the frame rate.
      assert.ok(Math.abs(age * 6 - 2) < 0.5, `two still seconds read as ${(age * 6).toFixed(1)}`);
      await page.close();
    });
  });

test('the motion controls appear for motion filters only, and are remembered (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 430, height: 932 }, permissions: ['camera'] });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(300);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      assert.equal(await page.locator('#v2MotionPanel').isVisible(), false, 'RGB compares nothing');
      await page.click('#v2FilterStrip [data-filter="speed"]');
      await page.waitForSelector('#v2MotionPanel:not([hidden])');
      assert.deepEqual(await page.locator('#v2CompareRow button').allTextContents(),
        ['Last frame', '2 back', '4 back', '8 back', '16 back']);
      assert.equal(await page.locator('#v2CompareRow .active').textContent(), 'Last frame');
      await page.click('#v2CompareRow [data-compare="8"]');
      await page.click('#v2SteadyPicture');
      await page.waitForFunction(() =>
        /lined up|Cancelled|Could not/.test(document.getElementById('v2SteadyPictureNote').textContent), null, { timeout: 5000 });
      assert.match(await page.locator('#v2CompareNote').textContent(), /Compares with \d\.\d\d s ago.*8|Compares with .*Brings out slow things.*Brightest colour/);
      assert.equal(await page.locator('#v2Stage').textContent().then((t) => /failed/.test(t)), false);
      await page.click('#v2FilterStrip [data-filter="rgb"]');
      await page.waitForSelector('#v2MotionPanel', { state: 'hidden' });
      await page.reload();
      await page.waitForTimeout(500);
      await page.click('#v2FilterStrip [data-filter="trails"]');
      await page.waitForSelector('#v2MotionPanel:not([hidden])');
      assert.equal(await page.locator('#v2CompareRow .active').textContent(), '8 back');
      assert.equal(await page.locator('#v2SteadyPicture').getAttribute('aria-pressed'), 'true');
      await context.close();
    });
  });

test('Blip marks what came and went, and nothing that stayed or crept (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        const lit = (data, x, y, w, h) => {
          let sum = 0, n = 0;
          for (let py = Math.ceil(y / 4); py < (y + h) / 4; py++) for (let px = Math.ceil(x / 4); px < (x + w) / 4; px++) {
            const i = (py * size.width + px) * 4; if (Math.max(data[i], data[i + 1], data[i + 2]) > 135) sum++; n++;
          }
          return sum / n;
        };
        const SPOTS = [[90, 500], [350, 420], [610, 340]];
        const run = (back, steady, thing, frames = 26) => {
          renderer.setComparison(back, steady); renderer.forgetHistory();
          // Trails in between, because a filter keeps its memory until another
          // one takes the space, and the last run's marks are not this one's.
          paint(0, 0); frame('trails', 30); renderer.forgetHistory();
          let data;
          for (let i = 0; i < frames; i++) {
            const hx = steady ? 9 * Math.sin(i / 7) : 0, hy = steady ? 7 * Math.sin(i / 5) : 0;
            paint(hx, hy, thing(i)); data = frame('blip', 30);
          }
          return data;
        };
        const box = (x, y) => ({ x, y, w: 70, h: 70, colour: '#ff2a2a' });
        const out = {};
        // Left, middle, right, in three frames.
        const crossing = (i) => (i >= 12 && i <= 14 ? box(...SPOTS[i - 12]) : null);
        for (const [name, back, steady] of [['still', 2, false], ['long', 8, false], ['hand', 4, true]]) {
          const data = run(back, steady, crossing);
          out[name] = { marks: SPOTS.map(([x, y]) => lit(data, x + 12, y + 12, 46, 46)), rest: lit(data, 20, 640, 720, 360) };
        }
        out.stays = lit(run(4, false, (i) => (i >= 12 ? box(350, 420) : null)), 300, 370, 180, 180);
        out.leaves = lit(run(4, false, (i) => (i < 12 ? box(350, 420) : null)), 300, 370, 180, 180);
        out.creeps = lit(run(4, false, (i) => box(200 + i * 3, 420)), 180, 400, 220, 110);
        // The mark outlasts the visit, and then goes.
        out.after1s = lit(run(2, false, crossing, 45), 362, 432, 46, 46);
        out.after3s = lit(run(2, false, crossing, 105), 362, 432, 46, 46);
        return out;
      })()`);
      assert.equal(result.unavailable, undefined);
      for (const name of ['still', 'long', 'hand']) {
        for (const [i, mark] of result[name].marks.entries()) {
          assert.ok(mark > 0.7, `${name}: spot ${i + 1} of 3 must be marked, got ${mark.toFixed(2)}`);
        }
        assert.ok(result[name].rest < 0.01, `${name}: the room is not a visitor, got ${result[name].rest.toFixed(3)}`);
      }
      assert.ok(result.stays < 0.01, `arrived and stayed: ${result.stays.toFixed(3)}`);
      assert.ok(result.leaves < 0.01, `was there and left: ${result.leaves.toFixed(3)}`);
      assert.ok(result.creeps < 0.01, `moving slowly: ${result.creeps.toFixed(3)}`);
      assert.ok(result.after1s > 0.7, 'a second later the mark is still there to be seen');
      assert.ok(result.after3s < 0.01, 'and three seconds later it is gone');
      await page.close();
    });
  });

test('Emboss carves edges the way the light falls, and Motion Emboss leaves a still room flat (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        const grey = (data, x, y) => data[(Math.round(y / 4) * size.width + Math.round(x / 4)) * 4];
        const spread = (data) => {
          let low = 255, high = 0;
          for (let i = 0; i < data.length; i += 4) { low = Math.min(low, data[i]); high = Math.max(high, data[i]); }
          return [low, high];
        };
        renderer.setComparison(1, false);
        ctx.fillStyle = '#666'; ctx.fillRect(0, 0, 768, 1024);
        ctx.fillStyle = '#6e6e6e'; ctx.fillRect(240, 320, 240, 240);
        // At the source's own size, so that every edge has a pixel on it.
        const full = { width: 768, height: 1024 };
        renderer.uploadFrame(source); renderer.render('emboss', full, size, {});
        const copy = document.createElement('canvas'); copy.width = 768; copy.height = 1024;
        const cc = copy.getContext('2d'); cc.drawImage(canvas, 0, 0);
        const row = [...cc.getImageData(0, 440, 768, 1).data].filter((_, i) => i % 4 === 0);
        const still = [];
        for (let i = 0; i < 8; i++) { paint(0, 0, { x: 200, y: 300, w: 160, h: 160 }); still.push(...spread(frame('motionemboss', 30))); }
        renderer.forgetHistory();
        renderer.setComparison(4, false);
        let data;
        for (let i = 0; i < 8; i++) { paint(0, 0, { x: 200 + i * 12, y: 300, w: 160, h: 160, colour: '#fff' }); data = frame('motionemboss', 30); }
        return {
          flat: row[100], left: Math.max(...row.slice(230, 250)), right: Math.min(...row.slice(470, 490)),
          still, ahead: grey(data, 420, 380), behind: grey(data, 260, 380), away: grey(data, 600, 900)
        };
      })()`);
      assert.equal(result.unavailable, undefined);
      assert.ok(Math.abs(result.flat - 128) <= 1, `a flat area is flat grey, got ${result.flat}`);
      assert.ok(result.left > 142 && result.right < 114,
        `eight levels of brightness still stand up, lit side ${result.left}, far side ${result.right}`);
      assert.ok(result.still.every((v) => Math.abs(v - 128) <= 1), `a still room is flat grey, got ${result.still}`);
      assert.ok(result.ahead > 170, `lighter where a light thing went, got ${result.ahead}`);
      assert.ok(result.behind < 100, `darker where it left, got ${result.behind}`);
      assert.ok(Math.abs(result.away - 128) <= 1, `and nothing elsewhere, got ${result.away}`);
      await page.close();
    });
  });

test('Steady keeps a learned background dark while the hand drifts, and keeps the visitor (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        const mean = (data, x, y, w, h) => {
          let sum = 0, n = 0;
          for (let py = Math.ceil(y / 4); py < (y + h) / 4; py++) for (let px = Math.ceil(x / 4); px < (x + w) / 4; px++) {
            const i = (py * size.width + px) * 4; sum += Math.max(data[i], data[i + 1], data[i + 2]); n++;
          }
          return sum / n;
        };
        const colour = (data, x, y, w, h) => {
          let sum = 0, n = 0;
          for (let py = Math.ceil(y / 4); py < (y + h) / 4; py++) for (let px = Math.ceil(x / 4); px < (x + w) / 4; px++) {
            const i = (py * size.width + px) * 4;
            if (Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 40) sum++; n++;
          }
          return sum / n;
        };
        const out = {};
        // Drifts far enough to make the memory move with it at least once.
        const hand = (i) => [i * 1.1 + 10 * Math.sin(i / 6), 12 * Math.sin(i / 9)];
        for (const id of ['background', 'keepshape']) for (const steady of [false, true]) {
          renderer.setComparison(1, steady); renderer.startOver();
          let data, hx, hy, x;
          for (let i = 0; i < 60; i++) {
            [hx, hy] = hand(i);
            x = 760 - (i - 25) * 14;
            paint(hx, hy, i >= 25 ? { x: x, y: 420, w: 150, h: 150, colour: '#30e0e0' } : null);
            data = frame(id, 30, 1000 + i * 33.3);
          }
          const read = id === 'background' ? mean : colour;
          out[id + (steady ? ' steady' : '')] = {
            room: read(data, 60, 640, 600, 340), thing: read(data, x - hx + 14, 434 - hy, 122, 122)
          };
        }
        out.reading = renderer.steadyReading;
        out.shapes = { count: renderer.shapeReading.count, fastest: renderer.shapeReading.fastest };
        return out;
      })()`);
      assert.equal(result.unavailable, undefined);
      const { background, 'background steady': held, keepshape: loose, 'keepshape steady': shape } = result;
      assert.ok(held.room < background.room * 0.6,
        `Background: the room must stay dark, ${background.room.toFixed(0)} -> ${held.room.toFixed(0)}`);
      assert.ok(held.thing > 180, `and the visitor lit, got ${held.thing.toFixed(0)}`);
      assert.ok(shape.thing > 0.95, `Keep Shape: the WHOLE thing, not its edges, got ${shape.thing.toFixed(2)}`);
      assert.ok(shape.room < 0.01 && loose.room > shape.room,
        `and none of the room, ${loose.room.toFixed(3)} -> ${shape.room.toFixed(3)}`);
      assert.equal(result.shapes.count, 1, 'one thing is one thing');
      // 14 source pixels a frame of 768 across, 30 times a second, less the hand.
      assert.ok(Math.abs(result.shapes.fastest - 0.55) < 0.12,
        `measured against the room, not the screen: ${result.shapes.fastest.toFixed(2)} widths a second`);
      await page.close();
    });
  });

test('a leaf stands out from leaf litter in a moving hand, and Detail shows the leaf itself (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        // LITTER: detail finer than the grid, which is what no lining up can fix.
        for (let i = 0; i < 26000; i++) {
          const g = 60 + random() * 160 | 0;
          rc.fillStyle = 'rgb(' + g + ',' + (g * 0.8 | 0) + ',' + (g * 0.7 | 0) + ')';
          rc.fillRect(random() * 900, random() * 1160, 3 + random() * 6, 2 + random() * 5);
        }
        const run = (id, steady, detail) => {
          renderer.setComparison(4, steady); renderer.setDetail(detail); renderer.startOver();
          let data;
          for (let i = 0; i < 24; i++) {
            const hx = 9 * Math.sin(i / 5), hy = 7 * Math.sin(i / 4 + 1);
            // One leaf, a sixtieth of the picture across, blown along.
            paint(hx, hy, { x: 260 + i * 9, y: 500, w: 13, h: 11, colour: '#fff4b0' });
            data = frame(id, 30);
            if (i === 23) return { data, x: 260 + i * 9 - hx, y: 500 - hy };
          }
        };
        const peak = ({ data, x, y }) => {
          let best = 0;
          for (let py = (y / 4 | 0) - 1; py <= (y + 11) / 4 + 1; py++) for (let px = (x / 4 | 0) - 1; px <= (x + 13) / 4 + 1; px++) {
            const i = (py * size.width + px) * 4; best = Math.max(best, value(data[i], data[i + 1], data[i + 2]));
          }
          return best;
        };
        const out = {};
        for (const steady of [false, true]) {
          const seen = run('trails', steady, false);
          out[steady ? 'steady' : 'loose'] = { leaf: peak(seen), litter: grab(seen.data, 60, 700, 640, 280) };
        }
        // Detail: the leaf in its own colour, the litter dimmed. At a grid like
        // the app's, because the pool of light is a share of the grid.
        const big = { width: 576, height: 768 };
        renderer.setComparison(4, true); renderer.setDetail(true); renderer.startOver();
        let lx, ly;
        for (let i = 0; i < 24; i++) {
          const hx = 9 * Math.sin(i / 5), hy = 7 * Math.sin(i / 4 + 1);
          paint(hx, hy, { x: 260 + i * 9, y: 500, w: 13, h: 11, colour: '#fff4b0' });
          renderer.uploadFrame(source); renderer.render('trails', big, big, { fps: 30 }); renderer.snapshotHistory(big);
          lx = 260 + i * 9 - hx; ly = 500 - hy;
        }
        const copy = document.createElement('canvas'); copy.width = 576; copy.height = 768;
        const cc = copy.getContext('2d'); cc.drawImage(canvas, 0, 0);
        const at = (x, y) => [...cc.getImageData(Math.round(x * 0.75), Math.round(y * 0.75), 1, 1).data.slice(0, 3)];
        out.leafColour = at(lx + 6, ly + 5);
        let sum = 0, n = 0;
        const litter = cc.getImageData(45, 525, 480, 210).data;
        for (let i = 0; i < litter.length; i += 4) { sum += Math.max(litter[i], litter[i + 1], litter[i + 2]); n++; }
        out.litterLight = sum / n;
        renderer.setDetail(false);
        return out;
      })()`);
      assert.equal(result.unavailable, undefined);
      const { loose, steady } = result;
      assert.ok(loose.litter > 0.3, `the litter has to be a real test, got ${loose.litter.toFixed(2)}`);
      assert.ok(steady.litter < 0.04, `Steady: litter that did not move is dark, ${loose.litter.toFixed(2)} -> ${steady.litter.toFixed(3)}`);
      assert.ok(steady.leaf > 0.6, `and the leaf is bright, got ${steady.leaf.toFixed(2)}`);
      const [r, g, b] = result.leafColour;
      assert.ok(r > 150 && g > 130, `Detail shows the leaf, got ${result.leafColour}`);
      assert.ok(result.litterLight < 60, `in a dimmed room, got ${result.litterLight.toFixed(0)}`);
      await page.close();
    });
  });

test('Ghost shows what was added and what is missing, in a drifting hand and other light (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(`${base}/index.html`);
      const result = await page.evaluate(`(async () => {${MOTION_LAB}
        /** How much greener, and how much redder, than grey a box is, 0..255. */
        const tint = (data, x, y, w, h) => {
          let green = 0, red = 0, n = 0;
          for (let py = Math.ceil(y / 4); py < (y + h) / 4; py++) for (let px = Math.ceil(x / 4); px < (x + w) / 4; px++) {
            const i = (py * size.width + px) * 4; n++;
            green += Math.max(0, data[i + 1] - data[i]); red += Math.max(0, data[i] - data[i + 1]);
          }
          return { green: green / n, red: red / n };
        };
        const thing = (x, y) => ({ x, y, w: 150, h: 150, colour: '#30e0e0' });
        const hand = (i) => [14 * Math.sin(i / 7), 10 * Math.sin(i / 5 + 1)];
        const dim = (by) => { if (by > 0) { ctx.fillStyle = 'rgba(0,0,0,' + by + ')'; ctx.fillRect(0, 0, 768, 1024); } };
        let n = 0;
        const play = (frames, where, dark = 0) => {
          let data, hx, hy;
          for (let k = 0; k < frames; k++, n++) {
            [hx, hy] = hand(n); paint(hx, hy, where(k)); dim(dark); data = frame('ghost', 30, 1000 + n * 33.3);
          }
          return { was: tint(data, 480 - hx + 20, 640 - hy + 20, 110, 110), is: tint(data, 140 - hx + 20, 300 - hy + 20, 110, 110),
            room: tint(data, 420, 80, 280, 400), reading: renderer.ghostReading };
        };
        renderer.setComparison(1, true); renderer.setPiling(false); renderer.startOver();
        const out = {};
        out.still = play(20, () => thing(480, 640));
        out.moved = play(30, () => thing(140, 300));
        out.dimmed = play(40, () => thing(140, 300), 0.18);
        renderer.remember();
        out.again = play(20, () => thing(140, 300));
        // The thing with a hole the room shows through: by the pixel the hole
        // stays room, as whole shapes it is filled in.
        const holed = (block) => {
          renderer.setGhostBlock(block); renderer.startOver(); n = 0;
          let data, hx, hy;
          for (let k = 0; k < 30; k++, n++) {
            [hx, hy] = hand(n); paint(hx, hy, null);
            if (k > 8) {
              ctx.fillStyle = '#30e0e0';
              for (const [x, y, w, h] of [[300, 400, 200, 60], [300, 540, 200, 60], [300, 400, 70, 200], [430, 400, 70, 200]]) ctx.fillRect(x - hx, y - hy, w, h);
            }
            data = frame('ghost', 30, 90000 + block * 9000 + n * 33.3);
          }
          return { hole: tint(data, 385 - hx, 475 - hy, 30, 50).green, body: tint(data, 310 - hx, 410 - hy, 50, 180).green };
        };
        // A red thing that came must not look like a thing that went.
        renderer.setGhostBlock(1); renderer.startOver(); n = 0;
        out.redCame = play(30, (k) => k > 8 ? { x: 140, y: 300, w: 150, h: 150, colour: '#d03028' } : null).is;
        out.pixel = holed(1); out.block = holed(8); out.whole = holed(0);
        renderer.setGhostBlock(1);
        // One walks across and out. With the switch on, some of it is left behind.
        renderer.setPiling(true); renderer.remember();
        play(8, () => null);
        const walk = (k) => thing(-150 + k * 20, 300);
        play(50, walk);
        out.left = play(6, () => null);
        renderer.setPiling(false);
        out.cleared = play(4, () => null);
        return out;
      })()`);
      assert.equal(result.unavailable, undefined);
      const { still, moved, dimmed, again, left, cleared } = result;
      assert.deepEqual([still.reading.added, still.reading.missing], [0, 0], 'nothing changed, nothing shown');
      for (const [name, r] of [['moved', moved], ['in dimmer light', dimmed]]) {
        assert.deepEqual([r.reading.added, r.reading.missing], [1, 1], `${name}: one of each`);
        assert.ok(r.is.green > 40, `${name}: green where it is, got ${r.is.green.toFixed(0)}`);
        assert.ok(r.was.red > 40, `${name}: red where it was, got ${r.was.red.toFixed(0)}`);
        assert.ok(r.room.green < 3 && r.room.red < 3, `${name}: and the room left grey, got ${JSON.stringify(r.room)}`);
      }
      assert.ok(Math.abs(dimmed.reading.balance[0] - 0.82) < 0.05, `the light was followed, got ${dimmed.reading.balance}`);
      assert.deepEqual([again.reading.added, again.reading.missing], [0, 0], 'Remember starts from now');
      assert.ok(result.redCame.green > result.redCame.red, `a red thing that came is still green, got ${JSON.stringify(result.redCame)}`);
      for (const [name, r] of Object.entries({ pixel: result.pixel, block: result.block, whole: result.whole })) {
        assert.ok(r.body > 40, `${name}: the thing shows, got ${r.body.toFixed(0)}`);
      }
      assert.ok(result.pixel.hole < 5, `by the pixel, what did not change is not coloured, got ${result.pixel.hole.toFixed(0)}`);
      assert.ok(result.whole.hole > 15, `as shapes it is filled, got ${result.whole.hole.toFixed(0)}`);
      assert.ok(left.is.green > 12, `Keep adding leaves it behind, got ${left.is.green.toFixed(0)}`);
      assert.ok(cleared.is.green < 3, `and switching it off clears it, got ${cleared.is.green.toFixed(0)}`);
      await page.close();
    });
  });

test('Hide Color darkens one color and lifts the rest, and a tap chooses it (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(`${base}/index.html`);
      const bytes = await page.evaluate(async () => {
        const canvas = document.createElement('canvas'); canvas.width = 500; canvas.height = 300;
        const ctx = canvas.getContext('2d');
        // Sunlit leaf, shaded leaf, dead leaf, red, grey.
        ['#8cc850', '#1e4623', '#a0735a', '#c83c32', '#8c8c8c'].forEach((c, k) => { ctx.fillStyle = c; ctx.fillRect(k * 100, 0, 100, 300); });
        const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'));
        return [...new Uint8Array(await blob.arrayBuffer())];
      });
      await page.setInputFiles('#v2ImportFile', { name: 'bush.png', mimeType: 'image/png', buffer: Buffer.from(bytes) });
      await page.waitForSelector('#v2ReviewFilters:visible');
      const choose = (id) => page.evaluate((f) => document.querySelector(`#v2ReviewFilters [data-filter="${f}"]`).click(), id);
      const read = async () => {
        await page.waitForTimeout(400);
        return page.evaluate(() => {
          const canvas = document.getElementById('v2ReviewCanvas'), ctx = canvas.getContext('2d');
          return [0, 1, 2, 3, 4].map((k) => [...ctx.getImageData((k * 100 + 50) * canvas.width / 500 | 0, canvas.height / 2 | 0, 1, 1).data].slice(0, 3));
        });
      };
      const spread = (c) => Math.max(...c) - Math.min(...c);
      assert.equal(await page.locator('#v2ReviewHide').isVisible(), false);
      await choose('hidecolor');
      await page.waitForSelector('#v2ReviewHide:visible');
      const green = await read();
      assert.ok(Math.max(...green[0]) < 60 && Math.max(...green[1]) < 30, `both greens go dark, got ${green[0]} / ${green[1]}`);
      assert.ok(spread(green[2]) > 90 && spread(green[3]) > 160, `brown and red are lifted, got ${green[2]} / ${green[3]}`);
      assert.ok(Math.abs(green[4][0] - 140) < 4, `grey is left, got ${green[4]}`);
      // The picture is fitted inside the frame, and here zoomed to twice that as
      // well, so the place tapped is worked out through both. Bands 1 to 3 show.
      const box = await page.locator('.review-frame').boundingBox();
      const fitted = 500 * Math.min(box.width / 500, box.height / 300);
      const tap = async (k, zoom = 1) => {
        await page.click('#v2ReviewHide [data-hide="tap"]');
        await page.mouse.click(box.x + box.width / 2 + ((k + 0.5) / 5 - 0.5) * fitted * zoom, box.y + box.height / 2);
      };
      await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
      const zoom = Number(await page.locator('.review-frame').getAttribute('data-zoom'));
      assert.ok(zoom > 1.5);
      await page.click('#v2ReviewHide [data-hide="tap"]');
      await page.mouse.click(box.x + box.width / 2 + 0.16 * fitted * zoom, box.y + box.height / 2);
      await page.click('#v2ReviewFit');
      const red = await read();
      assert.equal(await page.locator('#v2ReviewHide [data-hide="colour"]').inputValue(), '#c83c32', 'the picture\u2019s colour, not the filtered one');
      assert.equal(await page.locator('#v2ReviewHide [data-hide="tap"]').getAttribute('aria-pressed'), 'false', 'one tap only');
      assert.ok(Math.max(...red[3]) < 60 && red[0][1] > 180, `red hidden and green back, got ${red[3]} / ${red[0]}`);
      await tap(4);
      const grey = await read();
      assert.ok(Math.max(...grey[4]) < 60 && grey[3][0] > 180, `a grey can be hidden too, got ${grey[4]} / ${grey[3]}`);

      // The lenses that count a picture's colours count THIS one's, with no camera on.
      await choose('lens:lens-v2-rarity-map');
      const rarity = await read();
      assert.ok(new Set(rarity.map(String)).size >= 3, `an opened picture is measured, got ${rarity.join(' / ')}`);
      await page.close();
    });
  });

test('Undo thermal colors turns an imported picture to light and dark, and back (renderer contract)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
      await page.goto(`${base}/index.html`);
      const bytes = await page.evaluate(async () => {
        const { THERMAL_SCALE: scale } = await import('/app/v2/vision/thermal-colours.js');
        const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 240;
        const ctx = canvas.getContext('2d');
        // Cold to hot across the top, and a grey strip, which is no heat, below.
        const ramp = ctx.createLinearGradient(0, 0, 480, 0);
        scale.forEach((c, k) => ramp.addColorStop(k / (scale.length - 1), `rgb(${c.join()})`));
        ctx.fillStyle = ramp; ctx.fillRect(0, 0, 480, 220);
        ctx.fillStyle = 'rgb(128,128,128)'; ctx.fillRect(0, 220, 480, 20);
        const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'));
        return [...new Uint8Array(await blob.arrayBuffer())];
      });
      await page.setInputFiles('#v2ImportFile', { name: 'heat.png', mimeType: 'image/png', buffer: Buffer.from(bytes) });
      await page.waitForSelector('#v2ReviewThermal:visible');
      assert.match(await page.locator('#v2ReviewThermalNote').textContent(), /looks like a thermal picture/);
      assert.ok((await page.locator('#v2ReviewFilters').boundingBox()).height > 40, 'the filters can be reached');
      const read = () => page.evaluate(() => {
        const canvas = document.getElementById('v2ImportCanvas');
        const ctx = canvas.getContext('2d');
        return [[24, 60], [144, 60], [240, 60], [336, 60], [456, 60], [240, 232]].map(([x, y]) =>
          [...ctx.getImageData(x * canvas.width / 480 | 0, y * canvas.height / 240 | 0, 1, 1).data].slice(0, 3));
      });
      const before = await read();
      await page.click('#v2ReviewThermal');
      await page.waitForFunction(() => document.getElementById('v2ReviewThermal').getAttribute('aria-pressed') === 'true');
      const plain = await read();
      [0.05, 0.3, 0.5, 0.7, 0.95].forEach((heat, k) => {
        for (const v of plain[k]) assert.ok(Math.abs(v - heat * 255) < 8, `at ${heat} got ${plain[k]}`);
      });
      for (const v of plain[5]) assert.ok(Math.abs(v - 128) < 4, `grey stays as it was, got ${plain[5]}`);
      await page.click('#v2ReviewThermal');
      await page.waitForFunction(() => document.getElementById('v2ReviewThermal').getAttribute('aria-pressed') === 'false');
      assert.deepEqual(await read(), before, 'and it all comes back');
      await page.close();
    });
  });

test('Steady shows without Compare with where there is no older frame to choose (fake device)',
  { skip: runnable ? false : 'no browser available' }, async () => {
    await withBrowser(async (browser, base) => {
      const context = await browser.newContext({ viewport: { width: 430, height: 932 }, permissions: ['camera'] });
      const page = await context.newPage();
      await page.goto(`${base}/index.html`);
      await page.waitForTimeout(300);
      await page.click('#v2EnableCamera');
      await page.waitForFunction(() =>
        /\d+(\.\d+)? rendered fps/.test(document.getElementById('v2DiagPreview')?.textContent ?? ''),
        null, { timeout: 8000 });
      const controls = async (id) => {
        await page.click(`#v2FilterStrip [data-filter="${id}"]`);
        await page.waitForTimeout(500);
        return {
          compare: await page.locator('#v2CompareRow').isVisible(),
          steady: await page.locator('#v2SteadyPicture').isVisible(),
          failed: /failed/.test(await page.locator('#v2Stage').textContent())
        };
      };
      assert.deepEqual(await controls('background'), { compare: false, steady: true, failed: false });
      assert.deepEqual(await controls('keepshape'), { compare: false, steady: true, failed: false });
      assert.match(await page.locator('#v2CompareNote').textContent(), /moving/);
      assert.equal(await page.locator('#v2MotionDetail').isVisible(), false, 'Keep Shape already shows its thing');
      assert.equal(await page.locator('#v2GhostRow').isVisible(), false);
      assert.deepEqual(await controls('ghost'), { compare: false, steady: true, failed: false });
      assert.equal(await page.locator('#v2GhostRow').isVisible(), true, 'Ghost has its own two buttons');
      await page.click('#v2GhostRemember');
      assert.match(await page.locator('#v2CompareNote').textContent(), /Remembered/);
      assert.equal(await page.locator('#v2GhostSize .active').textContent(), '1×1');
      await page.click('#v2GhostSize [data-block="8"]');
      assert.equal(await page.locator('#v2GhostSize .active').textContent(), '8×8');
      await page.click('#v2GhostPile');
      assert.equal(await page.locator('#v2GhostPile').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await controls('trails'), { compare: true, steady: true, failed: false });
      assert.equal(await page.locator('#v2GhostRow').isVisible(), false);
      await page.click('#v2MotionDetail');
      assert.equal(await page.locator('#v2MotionDetail').getAttribute('aria-pressed'), 'true');
      await page.waitForTimeout(500);
      assert.match(await page.locator('#v2DiagAnalysis').textContent(), /768/, 'and motion is measured on the finer grid');
      assert.deepEqual(await controls('edges'), { compare: false, steady: false, failed: false });
      await context.close();
    });
  });
