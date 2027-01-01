# Visual Sensor Studio

A mobile-first Progressive Web App for experimenting with an iPhone's browser-accessible camera, motion/orientation sensors, GPS, image processing, parallax depth cues, and interactive 3D data visualization.

The first release is intentionally an **instrument playground**, not a fake LiDAR app. It separates measured data from inferred/visualized data and labels experimental outputs clearly.

## What the app does

- **Live camera lab** with rear/front switching and six view modes: RGB,
  Relief, Edges, Motion, Optical Flow and Frame Difference.
- **Camera zoom** — real MediaTrack zoom where the browser exposes it,
  otherwise a clearly labelled digital centre crop. Slider, quick stops and
  pinch-to-zoom all drive the same value.
- **Live instrument readout**: Brightness, Contrast, Detail, Motion, actual
  processed-frame FPS, and the zoom value with its type.
- **Device orientation + motion** with iOS permission handling.
- **Interactive Three.js sensor scene** showing the phone orientation and acceleration vector.
- **Optional GPS breadcrumb track** rendered in the same 3D scene, using approximately one scene unit per meter from the first GPS point.
- **Two-frame parallax depth experiment**: capture frame A, move the phone sideways, capture B, then estimate relative disparity with block matching.
- **Sensor JSON export** for the latest motion/GPS/parallax/vision summary.
- **PWA installability and offline shell caching** after the app has loaded once.
- **Camera diagnostics and recovery**, including a hard reset and an attempt
  log that survives reloads.
- **Observation tools** for fast or short-lived events: measured frame
  delivery, an adaptive analysis rate, generic moving-object tracking with
  trails, a frame-rate benchmark, and a computational Night/Low Light lab.
- **GitHub Pages deployment** through GitHub Actions.

## The iOS standalone-PWA camera problem

The camera works in a normal Safari tab and from a browser-style Home Screen
shortcut, but can fail when the site is installed as a standalone PWA — often
without the permission prompt you would expect.

**In the case this app was actually debugged against, the cause was an iOS
setting, not a WebKit bug.** `Settings > Apps > Safari > Camera` was set to
**Deny**. On Deny, `getUserMedia()` is refused in a couple of milliseconds
with `NotAllowedError` and no prompt is ever shown — and because an installed
web app does not inherit a per-site grant given to the same site in a Safari
tab, it falls back to that global default. That is the whole of "works in the
browser, fails in the installed app", with no exotic bug required.

So check the settings first. The diagnostics below are built to tell you when
that is what you are looking at: a refusal that returns in milliseconds cannot
have involved a prompt anybody dismissed.

The WebKit bugs below are real and the mitigations for them are worth having,
but they are the second thing to suspect, not the first.

| WebKit behaviour | What the app does |
| --- | --- |
| A capture grant is bound to the top frame document's current URL, and a URL change can tear down the media environment mid-capture ([215884](https://bugs.webkit.org/show_bug.cgi?id=215884), [212040](https://bugs.webkit.org/show_bug.cgi?id=212040)) | The app never changes its own URL while running, and strips its `refresh` cache-buster once at startup, before any camera request |
| `getUserMedia()` resolves with a track reporting `readyState: "live"` while the video element never receives a decoded frame ([252465](https://bugs.webkit.org/show_bug.cgi?id=252465)) | Liveness is proved by an actual decoded frame — `requestVideoFrameCallback`, or an advancing `currentTime` — never by `readyState` or `videoWidth`, both of which the broken state satisfies. No frame means a reported failure, not "Camera Live" |
| Calling `getUserMedia()` again can kill the previous stream's video ([179363](https://bugs.webkit.org/show_bug.cgi?id=179363)), and standalone mode does not persist the grant, so each call may re-prompt ([185448](https://bugs.webkit.org/show_bug.cgi?id=185448)) | Constraint fallbacks are tried only for genuine constraint errors. A no-frames failure ends in a hard reset and a user-driven retry. There is no automatic camera-request loop |
| Tracks mute across a background/foreground transition and never unmute | Backgrounding fully releases the camera and enters a `suspended` state. Returning shows **Resume Camera**; a brand-new stream starts from that tap |

**What remains broken.** If WebKit refuses to deliver frames in standalone
mode on a given device or OS build, no amount of application code fixes that.
The honest outcome is a clear failure with diagnostics, plus the suggestion to
use Safari — which is what the app does. A full device restart has sometimes
cleared the condition, which is itself a sign the fault is below the web
layer. **None of these mitigations is a guaranteed fix.**

### Reading a camera failure

In-memory camera state is wiped by any reload, so diagnostics read after a
restart show `idle` no matter what failed beforehand. The **Last camera
attempt** row is therefore backed by a log that outlives the page, and it
distinguishes three failures that otherwise look identical:

| Reading | Meaning |
| --- | --- |
| `NotAllowedError at stage "getUserMedia"` after a few ms | Refused with no prompt shown — an iOS-level block. Check `Settings > Apps > Safari > Camera` first, then Screen Time |
| `NotAllowedError at stage "getUserMedia"` after a second or more | A prompt was probably shown and dismissed |
| `NotReadableError at stage "first-frame" … track live` | The WebKit fake-success: the track is live, the video has dimensions, and no frame ever arrived |
| `getUserMedia never settled — no prompt, no resolve, no reject` | The call was entered and never came back. No live state can show this after a reload |

A live `stage:` trace also appears under the camera controls during a request,
so a stalled call is visible without opening Settings. **Copy Diagnostics**
puts the whole report, including the attempt log, on the clipboard.

Settings → Diagnostics also reports camera state and request stage, track
readyState/muted, the video element's state, **time to first decoded frame**
and how it was detected, hardware-zoom support and range, processing FPS,
display mode, secure context, and storage usage. **Hard Reset Camera** tears
the media element fully down (stop tracks → pause → clear `srcObject` →
`load()` → restore `playsinline`/`autoplay`/`muted`) for a clean restart.

## Four different frame rates

These get conflated constantly, and the app keeps them apart because only one
of them is a measurement:

| Rate | What it is |
| --- | --- |
| **Camera capture** | What the sensor is configured to run at. Not observable from the web platform — only the track's *claim* is. |
| **Delivered** | Video frames the page actually receives. Counted from `requestVideoFrameCallback` and de-duplicated by `mediaTime`. **This is the honest number.** |
| **Vision processing** | Frames the pipeline actually analysed. |
| **Display** | `requestAnimationFrame` — the screen's refresh rate, which has nothing to do with the camera. |

A 30 fps camera on a 60 Hz screen presents every frame twice. Counting
callbacks reports 60; counting *distinct* `mediaTime` values reports 30. The
old loop was driven by `requestAnimationFrame` and could not tell the
difference, so analysis was capped by the display and a repeated frame was
indistinguishable from a new one. Analysis is now driven by frame delivery.

**Camera Frame Rate** offers Auto Max / 30 / 60 / 120 / 240. A rate is
requested with `ideal`+`max`, never `exact` — on WebKit an unsatisfiable
`exact` fails the whole `getUserMedia` call, which would take the camera down
instead of falling back. Rate changes use `applyConstraints` on the live
track, so they cannot re-prompt for permission or drop the stream.

**Auto Max asks for the rate the active configuration advertises**, not a
hopeful 240. Measured on a device whose track advertised 1-60: requesting 240
delivered 38.3 fps, while requesting 120 delivered 51.6 and requesting 60
delivered 50. Asking for a rate the hardware cannot reach is not politely
ignored — it destabilises delivery and makes the result worse. Capabilities
are only readable once a track exists, so the first request uses a sane 60 and
the advertised ceiling is applied once known.

**Run the benchmark** (Settings → Camera Performance) to find out what this
device really does. It applies 30/60/120/240 to the live track, counts
presented frames for each, and reports `accepted`, `negotiated`, `unsupported`
or `unstable` from the *measured* rate rather than the requested one. If
WebKit only gives 60, it will say 60.

## Adaptive analysis

The camera stream stays at a stable rate; only the expensive analysis varies.
Renegotiating camera constraints on every movement is slow, visible, and on
WebKit can drop the stream.

The rate comes from how far the fastest tracked object moves **between
analyses**, not from a motion percentage — 30 fps is useless if the subject
crosses 40 px per frame, and wasteful if it crosses a fraction of one. Rise is
roughly 11× faster than fall: arriving at the right rate after the event has
passed is the same as missing it, while falling slowly costs only power.
Hysteresis stops a steady scene oscillating. The target is capped by measured
delivery and by what the device can actually process.

## Object tracking

Connected regions of the motion mask, followed over time by predicted-position
association. This is **not** semantic recognition — the tracker has no idea
what anything is, and the app does not guess. It observes movement; it does
not decide what caused it.

Speeds are in **analysis-frame pixels per second** and stay that way.
Converting to m/s or mph needs distance to the subject and the lens's angular
scale, neither of which this app has.

## Compare with, and Steady

Difference, Motion, Speed, Trails, Motion Emboss, Blip and Flow all compare the
newest frame with an older one. Two controls under the filter strip decide what they can see. They
appear only for filters that read an older frame.

**Compare with** picks the older frame: the last one, or 2, 4, 8 or 16 back. A
slow thing hardly changes in a thirtieth of a second, so a longer gap lets the
movement add up before it is measured. The picture still updates on every
camera frame.

A long gap has a trap: something that passed once shows again when the frame it
was in becomes the one compared against. From 4 back up, a spot that looks now
as it did twice as far back, and also halfway back, is taken for that echo and
left dark. Something that had been resting on a spot and then left still shows
where it was, because that spot really has changed.

**Steady** lines the older frame up with the newest before they are compared, so
a hand moving the phone does not light up the whole room. It works from the
picture itself: sideways, up and down, tilt, and nearer or further. It needs no
motion permission. The note underneath says how far it moved the picture and how
long that took.

What Steady cannot do: something filling most of the picture is taken for the
picture; a blank wall or a fast swing gives it nothing to match, and it says so
and compares the frames as they came; and when the phone moves sideways, near
and far things shift by different amounts, which one movement cannot undo.

Speed is corrected for the frame rate the camera delivers, so the same movement
reads the same at 30 and 60 fps. Its brightest colour means something slower as
the gap gets longer, and the note says what.

### Seeing the thing rather than a glow

Motion used to be measured on a grid 384 pixels across and stretched over the
screen. Filters that compare frames or learn a room now use 768 (576 at 16 back,
to keep the stored frames under about 30 MB). Speeds are still stated on the
384 grid, so finer is sharper and not faster.

With Steady on, a spot only counts as changed if its brightness is outside what
the older frame had around that spot, plus a quarter of that range. Fine texture
such as dead leaves reads differently on a grid when it shifts by half a square,
though nothing in it moved, and this is what tells the two apart.

**Detail** (Difference, Trails, Speed, Flow) uses the motion as a light: the scene is dimmed
and whatever moves is shown as the camera saw it, with some of the filter's
colour over it.

Recorded clips have one trap the live camera does not. Video compression redraws
the whole picture every so often (every 32 frames on an iPhone clip), and motion
filters see that as a faint twitch everywhere.

## Emboss, Motion Emboss and Blip

**Emboss** draws the slope of the picture's brightness, lit from the top left.
It is shading, not a height map: bright looks raised because of the light, not
because anything was measured. A soft limit keeps faint slopes visible without
turning hard edges into solid bars.

**Motion Emboss** shows the signed change since the older frame, so a still
scene is flat grey and only what moved is carved out of it.

**Blip** marks things that were there only for a moment. It takes the newest
frame, an older one, and the one halfway between, and marks a spot where the
middle frame differs from both ends, and from everything right beside that spot
in both. Something that stays, leaves or creeps matches one end or the other. A
mark fades over two seconds. The picture it is judging is half the gap old, so
the mark appears a moment late. It cannot see something that no frame caught.

## Keep Shape, and a background that holds still

Comparing two frames only ever finds a moving thing's edges: the middle of a
black cat looks like the middle of a black cat did a moment ago. **Keep Shape**
learns the room instead, finds everything that does not match it, fills the
holes, and paints each whole thing one colour by how fast it crosses the
picture. The following is done by the same tracker V1 uses.

- Start with the room in view, not the thing. A thing that is there from the
  start is learned as room, and shows only at its edges until it has moved off
  the spot. The empty spot it leaves is recognised and learned again.
- Something that stops for about three seconds fades back into the room.
- Two things that touch are one thing until they part.
- The speed is across the picture. Nothing here knows how far away a thing is.

**Steady for a learned background** (Keep Shape, Background, and lenses that use
"Not normally here") works differently from Steady for frame comparisons. The
memory stays anchored and each new frame is laid onto it, because a memory
shifted a fraction of a pixel thirty times a second would blur itself away. When
the phone has drifted about a tenth of the picture the memory is moved once. If
the picture cannot be placed for a while, the room is learned again.

Compare with is hidden for these, because they do not compare with any one frame.

## Ghost: what was added, and what is missing

**Ghost** keeps one picture of the scene and shows everything that has changed
since. **Remember** takes that picture again. Something added is shown as the
camera sees it with a green tint. Something missing is drawn from the remembered
picture, see-through and red, over the empty place. **Keep adding** leaves a
faint copy of each thing that passes, one every time it has gone its own length,
until the switch is turned off or Remember is tapped.

**1×1 to 8×8** is how big a spot is judged at once, in squares of the motion
grid (768 across the short side of the picture, so 1×1 is a little coarser than
a camera pixel, and 8×8 makes blocks 96 across). Small spots give true edges;
big ones ignore specks. **Shapes** fills each thing in whole. The size decides
only what is coloured and how strongly. Red or green always comes from the shape,
because one spot on its own is only different. Yellow means it changed but the
two could not be told apart.

Telling added from missing is a judgement, not a measurement. A changed spot is
only different; which way round it is comes from three hints: whether the outline
is in the picture now or only in the memory, which of the two colours matches
more of the unchanged scene around it, and what the neighbouring pieces say.
Something the same colour as what it stands on, or that fills much of the
picture, can come out the wrong way round.

- The brightness and colour of the light are followed from what has not changed.
  A shadow or a patch of sun is a real change and shows as one.
- With more than about two thirds of the picture different it is taken for some
  other scene: nothing is coloured in, and the note says so. It picks up again
  when the phone points back.
- Branches in the wind show, but are not kept by Keep adding. It keeps things
  that travelled, or that were put down and left for about a second.
- The remembered picture is not saved. It is gone when the app closes.

## Hide Color

Darkens every shade of one color and lifts the rest. It starts on green: point
it at a bush and the leaves go nearly black while dead leaves, flowers and litter
stand out. Choose another color from the swatch, or tap **Tap picture** and then
the color itself. **Shades** is how wide a range goes with it, **Darkness** how
dark it gets. It works live, and on opened photos and clips.

- It goes by hue, so sunlit and shaded leaves are the same green. A grey or white
  has no hue, and is matched by how light it is instead.
- Color is all it has. A green bug on a green leaf is hidden with the leaf, and
  leaves seen through haze or dirty glass can turn olive enough to be missed.

## Undo thermal colors, for imported pictures and clips

A thermal app colours its picture by looking each temperature up on a colour
scale. **Undo thermal colors** (under Import, and on the review screen) finds the
nearest place on that scale for every pixel and gives back plain light and dark,
lighter for hotter. Every filter then works on the plain picture, and so does
saving. What is not on the scale keeps its own brightness, so temperatures the
app printed over the picture stay readable.

- It knows one scale, THG Start's rainbow, measured from a photo and a clip made
  with it. On any other picture it still runs and says it is only a guess.
- It does not bring back the colours the eye would see. A thermal camera never
  recorded them.
- It gives no degrees. The app stretches its scale over whatever is in view, so
  the same colour is a different temperature from one moment to the next. The
  app's sharpening also draws bright and dark edges that are not heat.

## Frame rate and resolution share one set of modes

A camera does not have independent frame-rate and resolution dials. It has a
set of sensor modes, and asking for a rate one of them cannot sustain makes
WebKit re-select a different mode — usually a much smaller one.

That produced a stream which opened at 3024×4032 and collapsed about half a
second later: the app applied "Auto Max" after the stream was already live,
which asked a twelve-megapixel track for 60 fps and got a mode that could
actually do 60.

**Auto no longer re-constrains a live track.** The opening request already
asked for a rate, so applying it again bought nothing and silently spent the
resolution to pay for it. Auto means "whatever this camera is comfortable
with", which is what it already negotiated. Returning to Auto after an
explicit rate *does* release the constraint, so the frame-rate benchmark can
still restore what was there before.

An explicitly chosen rate still applies — that is the user asking for the
trade with their eyes open — and the cost is now measured and reported rather
than absorbed: the stream size is read before and after, and a drop is named.

## Installed app vs browser

The same URL can behave differently installed to the home screen than opened in
the browser, and the two most likely reasons are worth separating before
reaching for anything exotic:

1. **Different builds.** An installed app is resumed far more often than it is
   launched and iOS can keep one suspended for days, so it can quietly run an
   older build than the same URL in the browser. The service worker claims
   clients the moment it activates, but only once something has fetched it —
   so the app now checks for a new build whenever it comes back to the front.
2. **Different negotiated camera modes.** Standalone and in-browser can
   genuinely land on different sensor modes for the same constraints.

The viewer chip therefore states the **negotiated stream size** and the
**running version** (with `PWA` when standalone) beside the frame rates, so
comparing the two containers is one glance rather than a dig through two menus.

Note that on iOS there is no engine to switch to: Safari, Chrome, Firefox and
every in-app browser are all WebKit, and an installed web app cannot bring its
own. A difference between containers is a difference in configuration or in
build, not in engine.

## What the camera can and cannot give a web page

`getUserMedia` delivers a **video stream**, and that stream is the ceiling for
everything in this app — the live view, every filter, and every saved frame.
It is not the sensor's still resolution. A 36MP or 48MP iPhone photo comes
from a still-capture path only an installed app can use; Safari does not
implement `ImageCapture.takePhoto()` either, so there is no web route to it.

A frame saved from the LIVE camera will therefore never match the Camera app,
however high the capture resolution is set. The gap is roughly:

- a 36MP still is 4536×8064
- a maxed-out video stream is 3840×2160 at best, where the device offers it,
  and commonly 1920×1080

That is four to eighteen times fewer pixels, before considering that the
native photo also gets multi-frame HDR, noise reduction and sharpening that
no browser API exposes.

The stream request **imposes no orientation**, and two earlier attempts got
this wrong in opposite directions. Hard-coding `width = height * 16/9` asked a
portrait camera for a landscape mode; guessing the orientation from the window
then forced the opposite mistake on a device whose sensor disagreed, and
produced a landscape frame letterboxed into an upright phone.

A square ideal was the second wrong answer. It did remove the orientation
guess — against `1080×1080` the modes `1920×1080` and `1080×1920` score
identically — but a phone has **real square capture modes**, so asking for
1080×1080 got exactly that: a 1080×1080 mode, a tenth of the sensor, on a
camera advertising 4032×3024.

The request now uses the shape this camera SAYS it has. `getCapabilities()`
is read once a track exists and the advertised maximum is remembered across
launches, so the first run asks for a 4:3 target — which beats a square in
either orientation — and every run after that asks for the device's own
maximum, scaled to the chosen tier. Two different ideals still score a mode
and its transpose identically, so the shape is expressed without saying which
way up.

There is also a **Maximum this camera has** tier. It asks for a very large
ideal on both axes, whose lowest fitness distance lands on the biggest mode
the camera actually has — so it resolves to the device maximum without anyone
needing to know in advance what that is.

What the app CAN do about the stream is ask for the most it will give and
report what it actually got. The Camera Resolution control does that, and the
message beside it names three separate things: what was asked for, what was
negotiated, and what the camera advertises it could deliver.

### Full-resolution stills DO have a route

The live stream is capped; a photograph is not. **Apply to a photo…** in the
lens panel takes a picture the Camera app already shot and runs the lens over
it at the photograph's own size — tens of megapixels rather than two. That is
the highest-detail lens image this app can produce, and it does not come from
its own camera.

Two honest limits come with it:

- **Four of the seven channels cannot exist.** Image speed, change, time since
  motion and departure from the background all need a sequence, and one
  photograph has none. A lens bound to one renders empty and the app says
  why rather than leaving it to look like a bug.
- **The browser may not hold a canvas that large.** iOS Safari refuses an
  over-large canvas by returning a BLANK one rather than throwing, so the
  decoder starts at the file's own size, draws, checks whether anything
  actually landed, and halves until it does — reporting any reduction it had
  to make. The check is on ALPHA, not colour: an undrawn canvas is
  transparent, while a night photograph is opaque black, and judging by colour
  would throw away exactly the dark frames this app exists to look at.

For reference, `<input type="file" accept="image/*" capture>` would invoke the
system camera app directly instead of using an existing photo. This app
deliberately does not use `capture` — the native photo fallback was removed on
purpose and a test keeps it out — so the flow is: take the picture with the
Camera app, then load it here.

### More pixels is not always more picture

**Compare Resolutions** applies each capture tier in turn and measures the real
detail at each, because asking a camera for more pixels does not always get
more information. A phone's video pipeline has a set of sensor readout modes,
and a size that is not one of them can be synthesised by scaling a smaller one
up — reporting a bigger number, carrying no more detail, and costing more of
every frame to move around.

The comparable number across tiers is **real detail on the short side**, not
the reported size. If a bigger tier does not give more real pixels, the extra
ones are interpolation, and the honest choice is the smallest tier that reaches
the maximum rather than the highest one available.

The ladder only steps DOWN: `applyConstraints` narrows a live track reliably
and routinely refuses to widen one, so descending is the only order that gives
trustworthy readings without restarting the camera between rungs. It waits for
each renegotiation before reading — measuring immediately reports the previous
mode under the new tier's name — and puts the original setting back when done.

### Effective detail is a bound, not always a number

**Measure Effective Detail** takes a native-pixel crop from the centre of the
frame and halves it repeatedly, watching for the level where real information
stops. It is a coarse search, and it has a floor: with N halvings the smallest
scale it can express is 1/2^N, and a frame upscaled by more than that pegs
there.

A pegged search has NOT measured anything — it has run out of levels. So it
now reports a bound ("at least 8× coarser than that") instead of quoting a
pixel size, and shows the raw energy ratio either way so the verdict can be
checked. The sample is 512 px rather than 256, which buys a fourth halving;
range, not per-level accuracy, is what a bigger sample is for.

This mattered in practice: a 3024×4032 stream reported "≈378×504 real detail",
which is exactly 3024/8 — the floor of a three-level search presented as a
measurement.

## Custom Lenses

A **lens** is a false-colour mapping you design: pick one of the per-pixel
fields the app already measures, pick the colours it maps to, and optionally
let a second field drive the brightness. It is exactly the pairing that the
built-in modes hard-code — Ironbow is speed through a thermography ramp,
Trails is speed through hue and age through brightness — pulled out into data.

A lens is a small JSON document, so nothing in one can execute, and everything
in one is validated and clamped before it reaches the renderer.

The channels are: brightness, image speed, change, edge strength, relief, time
since motion, and departure from the learned background.

**There is no depth channel.** A browser on iOS gets camera frames and nothing
else — no depth buffer, no disparity map, no LiDAR access, whatever the
hardware behind the glass can do. `relief` is *shading* read as a surface: it
looks three-dimensional and it is not a distance. Naming it depth would make
every lens built on it a false claim.

A lens only pays for the channels it binds. One reading edges never starts the
speed field, the trail buffer or the background model.

### Designing one

The editor carries a **live preview running a synthetic test scene**, because
designing a motion lens while pointing a phone at a still room shows nothing:
every palette looks identical and no control appears to do anything.

The scene has stated properties — three bars travelling at 0.05, 0.15 and 0.30
frame widths per second, a sharp checkerboard that never moves, a smooth
gradient, and a block that enters and leaves so the background model has
something to notice. A test asserts the bars really travel at those rates, by
tracking their brightness centroid through the rendered frames.

The synthetic frames go through the **same modules the camera uses** — the
real `MotionSpeedField`, the real `sobelEdges`. A preview that synthesised its
own channels would be a drawing of a lens rather than a test of one.

Note that the per-pixel speed estimate is *biased*: inside a textured moving
block the local gradient varies, and where it is weak the ratio inflates, so
it reads high rather than recovering the quoted number. What survives — and
what setting a range actually needs — is the ordering.

### Which modes can be drawn large, and which cannot

**Live detail** applies to every processed mode, not just custom lenses — but
only six of them can honestly use it, and the division is about what a mode
MEASURES rather than about effort.

| Drawn at the display size | Drawn at the analysis size |
|---------------------------|----------------------------|
| Relief, Edges, Motion, Difference, Night, Custom lens | Speed, Trails, Amplify, Background, Chronochrome, Slit scan |

The left column reads only the current frame — shading, edges, tone, and the
difference against the previous frame — so recomputing at the display size
produces genuinely more detail. A display-size difference is taken against a
display-size PREVIOUS frame, kept for exactly this: differencing against an
analysis-size one compares two different pictures and is not a frame
difference at all.

The right column accumulates over time on the analysis frame. There is no
full-resolution history to re-derive those from, so drawing them larger would
enlarge a small measurement and pass it off as a big one. They stay at the
analysis size, and the note under the control says which case the current mode
is in.

RGB is always full resolution because it is the video element itself, not a
processed picture — which is why the control hides in that mode.

### Auto detail climbs; it never falls

Two fixed guesses were tried and both were wrong in opposite directions. 540p
threw away detail the device had. Full resolution on a twelve-megapixel stream
gave one to two frames a second and took the camera down with it.

**Auto** is the default, and it CLIMBS a ladder rather than falling down one.
That distinction matters: starting high and backing off sounds equivalent, but
the first measurement at a level too expensive is taken while the device is
already failing, and on a phone that can mean the tab is reclaimed before any
adjustment happens. Starting one rung above the analysis frame and stepping up
only from measured headroom means every level the app occupies is one it has
already seen work.

The band comes from device measurements — below 12 fps is failing, above 20 is
comfortable enough to try one more — and the gap between them is what stops
oscillation, since a single boundary would make every rung both too slow and
fast enough. Climbing needs twice the agreement of backing off: a step up that
does not hold costs a visible stutter, a step down that was not needed costs
only detail nobody had yet. The settled rung is remembered, so a device learns
this once.

### Three sizes are all called "resolution"

**Settings → Display vs Camera** reports them separately, because conflating
them is what several rounds of guessing here actually came down to:

| | what it is | example |
|---|---|---|
| SOURCE | what the camera stream delivers | 3024×4032 |
| CONTENT | real pixels the picture occupies on this screen | 1290×1720 |
| RENDER | what the app chose to draw | 734×979 |

A phone reports its screen in CSS **points**, not pixels — 430×932 points at a
ratio of 3 is 1290×2796 real ones — and the canvas does not fill the screen
anyway: it is fitted into a box with `contain` or `cover`, so the content box
is smaller again and which axis limits it depends on both the fit and the
aspect ratio. **Overdraw** above 1.0 means pixels are being drawn that cannot
be seen.

The arithmetic is a pure function with no DOM access, checked against a device
whose dimensions are known, so the numbers can be verified rather than
trusted.

The geometry is sampled while a view is actually on screen, not when the
button is pressed — the button lives in Settings, and opening Settings covers
the camera, so measuring on demand reported a 0×0 box and "no picture on
screen". The readout says whether the figure is live or the last one seen, and
where.

It also reports **throughput** — megapixels a second, measured in the mode
that is running — and projects what each tier would cost from it. The work is
per-pixel, so one measured rate predicts them all. On an iPhone 15 Plus with a
custom lens the panel measured 0.72 MP in 55 ms, which is 13.1 MP/s, and that
one number predicts:

| short side | picture | fps |
|-----------|---------|-----|
| 540 | 540×720 = 0.39 MP | 34 |
| 720 | 720×960 = 0.69 MP | 19 |
| 1080 | 1080×1440 = 1.56 MP | 8 |
| 1290 (all the screen shows) | 1290×1720 = 2.22 MP | 6 |

The 6 fps at the bottom is the full-screen figure that was actually observed,
predicted from a panel measurement — so the model holds. A test asserts that
prediction.

**Overdraw means opposite things in the two cases.** In RGB the browser hands
the video to the compositor and the GPU scales it for nothing, so a large
number there costs nothing. A canvas render is CPU work per pixel, and the
same number is the frame rate.

The viewer chip now labels its sizes too (`cam` and `draw`). It previously
showed the camera source unlabelled, which was read as the render size — so a
working screen bound looked like a broken one.

### The screen is a hard bound

The small panel preview looked sharper than the same mode full screen, while
full screen lagged. Both were true, and the reason is that neither picture was
ever fully shown.

An iPhone 15 Plus is 2796×1290 physical pixels — 932×430 points at a device
pixel ratio of 3. A 4:3 frame letterboxed into the full-screen box occupies
about **1720×1290 device pixels**, and inside the panel about **1020×765**. So
a 3024×4032 render was putting twelve megapixels through a window that can
display two, and the small window looked better precisely because it was
closer to showing what it was given.

This is not the detail estimator inferring an upscale. It is arithmetic about
a display: pixels beyond what a screen can resolve are not merely wasteful,
they are invisible. So the bound applies at **every** setting including the
explicit ones, it is measured from layout rather than assumed (the canvas is
fitted with `contain` or `cover`, and the content box is not the element box),
and the layout read is throttled out of the render loop.

**Saving is exempt.** A file is rendered from the full sensor capture, because
it is zoomed into and cropped long after the screen it was framed on stopped
mattering.

### Everything about size is a SHORT SIDE

Width is orientation-dependent, so a setting named in width means two
different pictures depending on how the phone is held. Capping width at 1280
gave a landscape frame 1280×960 and a portrait one 1280×1707 — 1.78× the
pixels for the same choice, which is why one read 63 ms/frame and the other
92.

Every tier, every ladder rung and the detail cap are therefore short sides.
`short=720` is 960×720 held sideways and 720×960 upright: 0.69 MP either way.

### The display size is capped by measured detail

Measured on one phone, same build, same **Full** setting, two containers:

| container | stream | cost |
|-----------|--------|------|
| installed app | 3024×4032 | 289 ms/frame |
| a browser | 1080×1440 | 35 ms/frame |

The two pictures looked the same — because they *were* the same. The larger
stream carries about as much real detail as the smaller one, so eight times
the pixels bought eight times the cost and nothing else. A stream can report a
size its sensor mode never resolved.

**The cap applies to Auto only.** Choosing a tier is an instruction, and an
instruction is not a starting point for a heuristic to argue with: capping
"Full" produced 756×1008 from a 3024 stream under a label promising the
sensor's own size, which is the control lying about what it did. The evidence
is also weaker than it looked — the readings driving it were pegged at the
estimator's floor, so "about 189px of real detail" only ever meant "no more
than roughly that". Good enough to inform a ladder that is explicitly asking
to be told what to do; nowhere near good enough to overrule someone who has
said what they want.

Within Auto, the display size is capped by what the frame is measured to
CONTAIN rather than by what it claims. The margin is deliberately generous (4×, floor 1280):
the estimator is a coarse halving search, and rendering somewhat more than
necessary costs a little speed, while rendering less than the frame holds
costs detail that cannot be got back. Only a confident, textured reading
counts — a flat scene has nothing to measure, and treating that as "upscaled"
would shrink the picture because someone pointed the camera at a wall.

When the cap is active it says so, because a picture smaller than the setting
asked for otherwise reads as the setting being ignored — and it says whether
the reading behind it was a measurement or only a BOUND. A pegged search ran
out of levels without finding where detail stops, so quoting a pixel figure
from it states a precision never established. Two readings of exactly 1/16 —
the floor of a four-level search — were being reported as "measures about
252px", which is the same false precision fixed once in the readout and
reintroduced the moment the number was reused for something.

### Saved shape

A camera cannot change its aspect ratio: the sensor reads out 4:3 and that is
what arrives. **Saved Shape → Widescreen** is therefore a CROP — sides in
portrait, top and bottom in landscape — and the confirmation states what
fraction of the frame it kept. It can only ever give up field of view, never
gain it.

The crop is taken AFTER the mode renders, never before. Cropping first would
change what the edge and relief filters see at the new border, so the same
scene would render differently depending on a setting about the file's shape.

### Live detail, and what it costs

The live lens picture is drawn at the analysis frame's size by default, which
is a few hundred pixels across — cheap, and blocky when stretched to fill a
phone. **Live detail** raises it, using the same technique as a saved still:
the spatial channels are recomputed at the display size and only the temporal
ones are enlarged.

It is not free, and the numbers are not close. Per-frame cost for the lens
render alone, measured over 12 frames per size:

|         | luma lens | edge lens | speed lens |
|---------|-----------|-----------|------------|
| 256 px  |    1.4 ms |    3.3 ms |     2.4 ms |
| 540p    |   16.5 ms |   42.9 ms |    27.7 ms |
| 720p    |   26.8 ms |   72.2 ms |    45.2 ms |
| 1080p   |   59.3 ms |  161.5 ms |   101.7 ms |

That is before the camera, the frame difference and the metrics, so full
resolution is a single-figure frame rate for anything but the cheapest lens.
It is offered anyway — a still, careful observation may well be worth six
frames a second — but the panel reports the cost measured on the device in
front of you rather than asking anyone to trust the table.

Raising the detail does **not** improve the reading. The measurement is still
made on the analysis frame; what changes is how sharply it is drawn.

### Saved stills

A lens still is rendered at the frame's FULL resolution. Four of the seven
channels are recomputed there at their real size — luma, edges, relief, and a
frame difference taken from a second full capture. The three that accumulate
across time (speed, time since motion, and departure from the background) are
measured on the analysis frame and have no full-resolution history to be
re-derived from, so they are enlarged — smoothly, and with a conservative
valid mask, so a pixel counts as measured only when every sample feeding it
was.

### Where lenses live

- **Local** — saved in this browser, on this device, offline, unlimited. A
  lens is a few hundred bytes against a multi-megabyte quota, so there is no
  slot limit; the real limit is the quota, and it is reported when it is
  actually reached.
- **Shared** — a share code packs the whole lens into a link. There is no
  server in this path: sending someone a lens is sending them text. **Share
  this lens…** works from the panel without opening the editor, puts the code
  on screen as selectable text BEFORE offering the clipboard (iOS refuses a
  clipboard write from anything but a direct gesture often enough that
  treating it as the primary path loses the thing being shared), and prints a
  plain-language description beside it — a share code is opaque, so a lens
  arriving as a wall of base64 says nothing about what it does.
- **Gallery** — the lenses in `public/lenses/index.json` ship with the site.

There is deliberately no "publish to everyone" button. This is a static site
on GitHub Pages, and a static site can be read by anyone and written by no
one: pushing a file into the repository needs a token with write access, and a
token shipped inside a public web app is a token handed to everybody who opens
it. So the gallery is curated — a lens joins it through a pull request — and
the share code is what lets one person hand a lens to another with no account,
no server and no upload.

## Night / Low Light

Computational low-light enhancement — **not** infrared. The camera does not
become an IR sensor, and the Green palette is a colour scheme, not night
vision.

WebKit exposes no hardware shutter, so a 30-second exposure is assembled from
the frames that arrive during those 30 seconds: each is folded into a fixed
accumulator and discarded, so memory is constant in exposure length.

| Stack mode | What it does |
| --- | --- |
| **Clean** | Averages frames. Random noise falls away, stationary detail survives. Best on a tripod. |
| **Brighten** | Accumulates and tone-maps, so dim signal climbs out of the noise floor. |
| **Light Trails** | Keeps the brightest value each pixel ever showed — headlights, torches, moving lights. |

Stability is measured from the IMU rather than assumed, so a stack disturbed
by a knock is flagged instead of silently blurred.

## Full screen view and capture

Tap the camera preview to open a full-screen view laid out like a phone camera
app: mode buttons, zoom stops, a shutter and a switch-camera control. It
re-presents the SAME pipeline output rather than running a second one, so
opening it costs one canvas blit per analysed frame and cannot change what the
instruments read.

The shutter saves a PNG at the **camera's full resolution**, not at the
analysis resolution. The on-screen canvas holds the analysis frame, which is
sized to a pixel budget for real-time processing — 144x256 on a portrait phone
— so the filter is re-run at the video's native size for the still instead. A
motion, difference or flow still captures two consecutive full-resolution
frames so the comparison is real.

The one exception is a stacked Night exposure: it is accumulated at analysis
resolution over many frames, so there is no full-resolution version of it to
save. Re-rendering a single frame at full size would be a different picture,
not the same one larger, so the stack is saved as it exists and the message
says which resolution it was.

**Capture Resolution** (720p to 2160p) sets what the track is asked for.
Higher resolutions usually cost frame rate — the sensor cannot read out
4032x3024 as fast as 1280x720 — so the negotiated result and its frame rate
are reported rather than assumed. Nothing is uploaded. Video and GIF recording
are not built yet.

## Lens selection, and why 0.5x can look soft

An iPhone exposes the ultrawide as its **own video input** alongside the
virtual "Back Dual Wide Camera". Asking the virtual device for zoom 0.5 does
not reliably switch lenses — it can answer by scaling the wide sensor instead,
which cannot add field of view and looks noticeably soft at high capture
resolutions.

So each camera the device exposes gets its own button. Selecting the dedicated
ultrawide gets its real optics at its own native resolution rather than a
stretched crop of another lens. The row only appears when the device exposes
more than one camera, and labels are only available after a permission grant.

**Simultaneous dual-camera capture is not possible in a browser.** WebKit does
not allow two back cameras to stream at once, so blending a sharp 1x centre
into a wide 0.5x frame — with the alignment and feathering that would need —
cannot be done here at all. It is a native-app capability. The `FrameSource`
interface exists so a future native provider could supply multiple streams
without the processing modes changing, and this app does not pretend to have
it in the meantime.

The main app shows the same choice as a **Cameras** row under the viewfinder,
one button per camera, because its round switch button can only ask for front
or back. After a tap the app reads the track back and marks the camera that
really opened; if the chosen one could not be opened it says which camera the
browser started instead. Plugging a camera in or pulling it out refreshes the
row.

**A USB camera on an iPhone may not appear.** Apple says only iPads support
external USB cameras, so one that works in its own iPhone app can still be
absent here. Save a photo or video in that app and use Import instead. An iPad
or a computer can list a plug-in camera, if the camera behaves as a standard
USB camera.

## Manual camera controls

Torch, white balance and focus distance appear only when the live track
actually advertises them, because a control for a capability WebKit does not
expose is a button that does nothing. A control the camera refuses says so
rather than silently failing.

What a given device offers is visible under Settings → Manual Camera. One
iPhone reported zoom 0.5-10, torch, white balance (manual/continuous) and
frame rate 1-60, with exposure time, ISO and exposure compensation not exposed
at all.

## Important limits

- The iPhone 15 Plus does **not** have Apple's rear LiDAR scanner.
- Safari does not expose Apple's raw TrueDepth/AVDepthData stream to ordinary web pages, so this app does not claim to read TrueDepth depth maps.
- The **Relief** view is image-derived and is not physical depth.
- The **Parallax** view is relative disparity, not calibrated range. It works best on textured, static scenes when the phone is moved sideways with little rotation.
- **Digital zoom is a centre crop, not optical zoom**, and is labelled Digital wherever it is shown. Real camera zoom is used only when a `MediaStreamTrack` actually advertises the `zoom` capability, which iOS Safari currently does not — so on an iPhone expect the digital fallback.
- The **Optical Flow** view is relative image motion. It cannot separate camera motion from subject motion, and like all block matching it can only see motion along axes the scene actually has structure on — a plain wall or a set of vertical stripes yields no vertical flow.
- **Brightness, Contrast, Detail and Motion are normalised indicators, not photometric measurements.** They are computed from the downsampled analysis frame, so their absolute values shift with the processing preset.
- Simultaneous multi-lens capture (0.5x + 1x fusion) is **not** attempted in the browser; WebKit does not expose it. The `FrameSource` interface exists so a future native provider could supply it without rewriting the processing modes.
- **Object tracking is motion-based, not recognition.** It follows regions that changed. It cannot identify anything, and an unexplained moving region is exactly that — the app stays neutral about what any object is.
- **Reported frame rates are measurements, not requests.** If a rate was asked for and not delivered, the panel shows what arrived.
- Manual camera controls are reported straight from `getCapabilities()`. **Not exposed** means WebKit reports nothing for that control, which is not the same as reporting that it is unsupported.
- GPS and phone IMU data are not survey-grade. GPS can be noisy indoors, and accelerometer integration drifts too quickly to use as trustworthy position, so v0.1 visualizes acceleration rather than pretending it can reconstruct a stable inertial path.

## iPhone use

1. Open the GitHub Pages site in Safari over HTTPS.
2. Tap **Enable Camera** and allow camera access.
3. Tap **Enable Motion Sensors** and allow motion/orientation access.
4. Optionally tap **Start GPS Track** and allow location access.
5. Pinch the preview, or use the zoom slider and quick stops, to zoom.
6. For a parallax scan, capture A, slide the phone roughly 5–10 cm sideways while keeping the same scene framed, then tap **Analyze B**.
7. Use Safari's Share sheet → **Add to Home Screen** for the installed PWA experience. If the camera then fails in the installed app, see the WebKit notes above — and expect to tap **Resume Camera** after the app has been backgrounded.

## Development

The app is written in TypeScript and compiled to browser-native ES modules. Three.js is loaded with an import map so the runtime stays simple and GitHub Pages can host the app as static files.

```bash
npm install
npm test
npm run build
```

Then serve `public/` from localhost, for example:

```bash
python3 -m http.server 8080 --directory public
```

Open `http://localhost:8080`. Camera APIs work on localhost as a secure-context exception; motion behavior is best tested on the actual iPhone over HTTPS.

## Project layout

```text
src/
  core/             shared math and data types
  sensors/          camera, motion/orientation, GPS
  vision/           frame source interface, image processing, flow, parallax
  visualization/    Three.js 3D sensor viewer
public/
  index.html        mobile UI shell
  styles.css        responsive visual design
  sw.js             PWA service worker
  manifest.webmanifest
  app/              generated JavaScript after `npm run build`
tests/              Node test suite for pure sensor/vision math
```

## Privacy

Visual Sensor Studio has no application backend. Camera frames and image-processing work stay in the browser. The app does not upload camera images, GPS coordinates, or motion data. Three.js is fetched from jsDelivr and cached by the service worker after first use.

## Architecture

The data flow is one-directional, and deliberately so:

```text
camera acquisition -> FrameSource -> vision processing -> sensor state -> optional Three.js
```

- `public/camera-bootstrap.js` is plain JavaScript, loads before the compiled
  app, and owns the `<video>` element, every `getUserMedia` call and the whole
  camera lifecycle. A TypeScript or Three.js failure cannot take the camera
  down with it. `src/sensors/camera.ts` is only a typed bridge to it.
- `src/vision/frame-source.ts` defines the acquisition boundary. Processing
  modes consume generic `AnalysisFrame`s and never touch `getUserMedia`, a
  `<video>` element or a `MediaStreamTrack`, so a future native provider is a
  new `FrameSource` rather than a rewrite.
- Three.js is a visualization consumer only. It never captures anything.

Vision work runs on a downsampled analysis frame (~176/256/384 px wide for
Battery Saver / Balanced / Fast), into buffers allocated once per frame
geometry and reused. Tracking, integration and the overlays all consume
analysis output rather than the camera, so a future native provider is a new
`FrameSource` and nothing downstream changes.

Measured per-frame cost at 256x144: tracking 0.13 ms, night integration
0.11 ms, histogram 0.20 ms, optical flow 0.16 ms. In the browser the dominant
cost is not any of these — it is capturing the frame at all (`drawImage` plus
`getImageData`, a GPU-to-CPU readback), which is most of the ~10 ms measured
per analysed frame. Optimising the algorithms further would not move that.

## Next experiments

Potential follow-ons include feeding flow and parallax summaries into the 3D
sensor scene, guided panorama capture, improved parallax confidence filtering,
point-cloud reconstruction, exportable height/disparity maps, and a native iOS
camera provider for multi-lens capture.
