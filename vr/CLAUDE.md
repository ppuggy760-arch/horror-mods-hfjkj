# ORBHOLE — notes for Claude

Hand-tracked WebXR toy for Meta Quest (Quest Browser). 300 glowing orbs float in zero gravity inside a 2.6 × 2.4 ×
2.6 m glass box around the player. Close a hand = black hole (orbs pack into a ball at the palm), snap it open =
explosion. Modes Black Hole / Sculpt / Vacuum, 8 themes, a wrist-button poke menu, Mixed Reality (passthrough), and a
mouse / touch fallback that shares every code path except input. Live at
https://ppuggy760-arch.github.io/horror-mods-hfjkj/vr/ (a subfolder of a GitHub Pages site).

Target: feels like a studio-made VR game and holds 72 fps on a Quest 2, 90 on a Quest 3. Every change is judged
against that: comfort, juice, no hitches, no allocations in the frame.

## Layout

- `index.html`: landing page, desktop toolbar, help, import map (`three` → `./vendor/three.module.min.js`),
  link-preview tags. `manifest.webmanifest` (`id` / `start_url` / `scope` = `"./"`), `.nojekyll`.
- `src/*.js`: native ES modules, no build. `vendor/three.module.min.js` is three.js 0.170.0 (MIT).
- `assets/`: `icon.svg` (source) + PNG icons rendered from it by `tools/dev/make-icons.cjs`; `social.jpg` (1200×630
  link preview: a real frame ~0.2 s after a snap, with the title).
- `tools/`: the test suites (`check.mjs`, `iwer-check.mjs`, `sim-test.mjs`, `hands-test.mjs`) and `tools/dev/`
  harnesses. `test-output/` is gitignored scratch for screenshots and logs.
- Only network request: Google Fonts (Unbounded + Space Grotesk), loaded non-blocking; the game works without it.

## Modules

| File | Owns |
|---|---|
| `config.js` | Shared constants (pure data, no three): `N` 300, `R` 0.013 m, `SUBSTEPS` 3, `MAX_DT` 1/30, anchor (`ANCHOR_FWD` 0.45, `ANCHOR_DOWN` 0.30, y clamp 0.75–1.65), glass box (`BOX_W/H/D`, `BOX_Z_OFFSET` 0.25, `WALL_RESTITUTION`), `MODES` (+ their hint text), `THEMES`, WebXR joint order, `BONES`, `MAX_COLLIDERS` 64 |
| `sim.js` | `OrbSim`: position-based dynamics + every mode's behaviour. No three.js (runs in Node) |
| `hands.js` | `HandTracker`: XR hand joints / controllers / synthetic poses → `HandState` + gesture events; `makeHandPose`, `makeHandState`, `handFrameQuat`, `HAND_TUNING`. No three.js |
| `desktop.js` | `DesktopInput`: the mouse / touch hand (a `HandState` with `source: 'mouse'`, index 1) and the desktop orbit camera |
| `main.js` | Renderer, XR sessions, frame loop, event routing, onboarding hints, quality governor, dynamic resolution, settings, idle warm-ups, `window.__ORB` test hooks. The only module that wires the others |
| `orbs-view.js` | Orb spheres (instanced icosphere, marble shader), additive halos / motion streaks, blob aura, theme colour wave |
| `fx.js` | Pooled one-shots: sparks, flashes / afterglows / pop rings / shock shells, shockwave rings, inflow motes |
| `env.js` | Sky dome, floor platform + grid, stars + dust motes, glass box + impact ripples. Hides all but the glass in MR |
| `sky-bake.js` | Nebula sky texture bake. No imports (it also runs as a module Worker: import maps don't apply there) |
| `hands-view.js` | Glass hand shell, palm effects (accretion disc, event horizon, vacuum cone, grab bubble, pinch dot), cursor / controller balls, MR hand occluder |
| `audio.js` | `AudioEngine`: everything synthesised (modal-synthesis sample banks, booms, pad, hums), 46 fixed head-locked HRTF speakers |
| `menu.js` | In-VR poke panel + wrist button; sets `hand.blocked` |
| `hud.js` | Hint, mode title, vacuum score, floating above the blob |
| `text.js` | Canvas → texture helpers for the VR UI ("channel mask" canvases coloured by uniforms) |
| `dom.js` | `DomUI`: landing page, toolbar, keys, toasts. main.js talks to the DOM only through it |

## Frame order (`main.js` `tick(dt, frame, doRender)`)

1. **hands**: XR → `tracker.update(frame, refSpace, dt, session)` + head from `getViewerPose`; desktop →
   `tracker.updateSynthetic(dt)` + `desktop.update(dt)` (also places the camera). `simHands = [left, right]`; on
   desktop the right slot is the mouse hand unless a synthetic right hand is active (tests).
2. **menu**: `menu.update(dt, simHands, head, headFwd)`: sets `blocked` on hands using the UI.
3. **sim**: `sim.step(dt * timeScale, simInput, dt)`; `timeScale` is the hit-stop (an explosion of > 120 orbs dips to
   0.3, holds 0.05 s, eases back over 0.35 s). The real dt keeps hand velocities (throws, blasts) real.
4. **events**: `routeEvents()` sends `sim.events` to audio / fx / `env.ripple`, plus gesture-confirmation sounds
   (`audio.inhale` on a hand's `close`, `audio.charged` at 240 held) and tutorial bookkeeping.
5. **audio**: `audio.setHand(k, …)` for both hands, then `audio.update(dt, head, headFwd, headUp)`.
6. **views**: orbs, fx and hands-view get the **sim** dt (the hit-stop slows them too); env, hud and hints get real dt.
7. **render**: `renderer.render(scene, camera)`.

`frame.dt` is clamped to 0.1 s (`DT_MAX`), the sim clamps again to `MAX_DT`. A hidden / blurred XR session
(`xr.suspended`) keeps rendering the frozen scene but skips 1, 3, 4 and every timer, and suspends audio.

## Units, coordinates, the glass box

- Metres, seconds. World = the XR `local-floor` space: y up, floor y = 0, the player starts near the origin
  facing −Z. No rig: the scene root is the reference space, the camera is the XR camera (desktop: `DesktopInput`).
- **Anchor** (the blob's rest centre) = head + flat forward × 0.45, y = clamp(head.y − 0.30, 0.75, 1.65). Set at
  session start from the first real (non-emulated) viewer pose, on Recenter and on a reference-space `reset`.
  Default before XR: (0, 1.15, −0.45); desktop head (0, 1.45, 0.3).
- **Glass box**: yawed to the player's flat facing (yaw about +Y, 0 = facing −Z). Centre = anchor + R_yaw·(0, 0,
  +0.25), y = 1.2, half sizes (1.3, 1.2, 1.3): it stands on the floor and contains the player. `sim.box = {cx, cy, cz,
  hx, hy, hz, yaw, cos, sin}` is the single source of truth (env draws it, desktop keeps camera and cursor inside it);
  only `sim.setAnchor(x, y, z, yaw)` moves it, and moves every orb rigidly with it. Every live orb, held ones
  included, is clamped inside it every substep; hands pass through the glass.

## Contracts

### HandState (`makeHandState`; produced by hands.js and desktop.js, read by everything)

One persistent object per hand, mutated in place, never reallocated. Index 0 = left, 1 = right.

```
present, tracked, source ('hand'|'controller'|'mouse'|'synthetic'|'none'), handedness, presence (0..1 render fade)
joints Float32Array(75) (world xyz, WebXR joint order), radii Float32Array(25), jointVel Float32Array(75)
palm {x,y,z} = mix(wrist, middle knuckle, 0.55); normal (OUT of the palm); forward (wrist → middle knuckle);
quat (hand frame: local −Z = forward, local −Y = normal); vel; scale (wrist → middle knuckle, m)
openness 0 fist .. 1 open; openRate (1/s); spread 0..1; fingers Float32Array(4) (index, middle, ring, pinky)
hold, strength 0..1, holdTime, fist, pointing, pinch, pinchPos, pinchDist
indexTip, indexTipVel; colliders Float32Array(64 × 7) [x, y, z, r, vx, vy, vz] + colliderCount
blocked (written by the Menu: hold ends, strength 0); events [] (this frame only)
```

Events: `close`, `release` (any non-snap end of a hold), `snap {power}`, `pinchStart` / `pinchEnd`, `lost` (once,
after the dropout grace), `menu` (controller X/Y or A/B).

### OrbSim (`sim.js`)

- `new OrbSim({n, radius, seed})`; `step(dt, input, realDt)` with `input = {head, headFwd, hands: [HandState,
  HandState]}`; `setMode(id)` (releases everything; leaving Vacuum revives the dead); `setAnchor(x, y, z, yaw)`;
  `reset(animated)` (Reform: every orb flies to its rest slot, inner layers first); `setTheme(theme)` (consume event
  colours); `autoReform` (false = no home force in Black Hole).
- Per-orb typed arrays: `px py pz vx vy vz`, `scale` (render scale, spawn / consume anims), `glow` (0..2), `state`
  (`ORB`: 0 FREE, 1 HELD, 2 GRABBED, 3 CONSUMING, 4 DEAD, 5 SPAWNING), `owner` (hand, 255 none), `kind` (1 = accent,
  12 %), `seed` (0..255, colour variation).
- Per hand: `held[k]`, `core[k]` (ball / nozzle / grip centre), `ballR[k]`, `inflow[k]` (0..1). Also `score`,
  `combo`, `alive`, `centroid` + `blobRadius` (free orbs within 0.5 m of the anchor), `time` (sim), `realTime`,
  `stepMs`, `mode`, `anchor`, `box`.
- `sim.events` is cleared at the start of every `step()`. Event objects are **pooled**: read them in the same frame,
  never keep references. Per-frame caps keep the strongest: `click` 6, `wall` 6, `touch` 4, `spawn` 3, `consume` 10.

```
{type:'click',   x,y,z, speed}                      orb-orb impact > 0.5 m/s
{type:'wall',    x,y,z, nx,ny,nz, speed}            orb hits the glass > 0.35 m/s (n = inward normal)
{type:'touch',   hand, x,y,z, speed}                hand collider hits an orb > 0.4 m/s
{type:'explode', hand, x,y,z, nx,ny,nz, power, count}   power 0..1.5 (two-hand bonus), count = orbs launched
{type:'release', hand, x,y,z, count}                held ball let go without a snap (a throw keeps the hand's velocity)
{type:'consume', hand, x,y,z, special, combo, r,g,b}    vacuum swallowed an orb (linear colour)
{type:'spawn',   x,y,z}  {type:'grab'|'drop', hand, count}  {type:'reform'}
```

### Views (all: `.object` to add to the scene, `setTheme`, `setPassthrough(bool)`, nothing allocates per frame)

`OrbsView(sim, theme).update(dt, camera)`, `setTheme(theme, origin)` (colour wave from `origin`); `FX.update(dt,
camera)`, `burst / shockwave / flash / pop / inflow / explode`, `counts`; `Environment(theme).update(dt, {sim, hands,
head})`, `ripple(x, y, z, speed)`, `bakeNow()`, `ready`; `HandsView(theme).update(dt, hands, sim, camera)`;
`HUD.update(dt, head, headFwd, sim)`, `hint(text, secs)`, `title(text, sub)`, `setScore`, `showScore`;
`Menu({audio, onMode, onTheme, onSound, onAutoReform, onReform, onRecenter, onExit}).update(dt, hands, head,
headFwd)`, `press(id)`, `buttons`, `toWorld / toLocal`, `wrist`. Audio methods are safe no-ops before `init()`
(which must run inside a user gesture) and while disabled or suspended.

## Tuning: where the numbers live

All tunables are named constants at the top of their module, grouped with `/* ---- tunables: … ---- */` headers.

| Feel | Where |
|---|---|
| Orb count / size, box, anchor, substeps | `config.js` |
| Drag per mode (0.22 / 7.0 / 0.8 1/s), max speed 14 m/s, head comfort sphere (`HEAD_R` 0.17, soft limit 0.5 m) | `sim.js` top |
| Black-hole pull: vortex sink `BH_V0/BH_D0`, swirl `BH_GAMMA`, release front `FRONT_*`, capture `BH_CAPTURE_PAD`, packing `PACK_*`, spin, core = palm + normal × (0.045 + 0.9 × ballR) | `sim.js` "black hole" |
| Blast: `EXP_V0/V1` speed, `EXP_NEAR` 0.45 m reach, `EXP_HEAD_DOT` (never toward the face), two-hand window 0.25 s × 1.35 | `sim.js` |
| Return home: spring `HOME_K/C`, `HOME_VMAX` 1 m/s, idle gate `HOME_IDLE0/1` 2.5–4.5 s + `HOME_STAGGER` (blob back ~7 s after a blast) | `sim.js` "blob home" |
| Sculpt grab (`GRIP_OFF`, `GRAB_R`, `GRAB_MAX`), pinch, clay viscosity / cohesion | `sim.js` "sculpt" |
| Vacuum suction, consume radius / time, combo window 1.2 s, respawn 0.25–1.2 s | `sim.js` "vacuum" |
| Hold band (`HOLD_ON` 0.66 / `HOLD_OFF` 0.76, index ≤ 0.72), strength curve (fist 1, claw ≈ 0.42), snap (0.62 → 0.85 in 0.35 s, grace, confirm 40 ms / 2 samples / 3 of 4 fingers), release confirm 0.10 s, pinch 18/32 mm, dropout grace 0.18 s (0.45 s while holding), XR start gate (palm within ~72° of gaze, ≤ 0.8 m below the eyes, ≤ 1.1 m away) | `hands.js` top (`HAND_TUNING` exports the main ones) |
| Hit-stop, ripple / wall-spark thresholds, onboarding timings, governor, dynamic resolution | `main.js` top |
| Halo size / streaks / fill-rate caps (`HALO_CAP`, `STREAK_CAP`), crowd dimming, theme wave timing | `orbs-view.js` |
| Flash comfort (`FLASH_SIZE*`, `FLASH_GAIN`, power clamped to 1), spark / pop budgets | `fx.js` |
| Disc / horizon / cone sizes, gulp smoothing, MR occluder scale | `hands-view.js` |
| Mix levels (pad, boom + floor, ducking), rate limits, one-shot cap 28 | `audio.js` |
| Poke rules (hover 5 cm, press at 6 mm, re-arm 2 cm, 0.25 s cooldown, 50 ms dwell, ≤ 1.5 m/s, index extended), wrist button (shows at cos ≥ 0.8 to the head) | `menu.js` |
| HUD placement (hint 0.16 m and title 0.27 m above the blob top, 0.2 m behind it), texture scale | `hud.js` |

## Rendering rules

- **No post-processing.** All glow is additive billboards built in view space in the vertex shader (correct per eye
  in XR, no CPU camera math). Renderer: ACES filmic, exposure 1.1, sRGB output, pixel ratio ≤ 2, foveation 0.6, clear
  colour (0, 0, 0, **0**).
- **The MR alpha rule.** In passthrough the compositor treats the layer as premultiplied: out = rgb + room × (1 − a).
  So: additive light must leave framebuffer alpha alone, either `CustomBlending` with `blendSrcAlpha: Zero,
  blendDstAlpha: One` (env.js / hands-view.js `ADDITIVE`) or `AdditiveBlending` + `premultipliedAlpha: true` with the
  shader writing `gl_FragColor.a = 0.0` (orbs-view.js, fx.js). Never plain `THREE.AdditiveBlending` with alpha > 0: it
  turns glows into opaque patches over the room. Things that absorb (glass, the event horizon) use `PREMULT` (ONE,
  ONE_MINUS_SRC_ALPHA). Opaque orb spheres write alpha 1.
- World shaders end with `#include <tonemapping_fragment>` + `#include <colorspace_fragment>`. UI (hud, menu) is
  `toneMapped: false`, premultiplied, composited in sRGB space from NoColorSpace textures.
- Precision: additive layers put `precision mediump float;` at the top of the fragment body (after three's highp
  prefix, so tone mapping stays highp). Keep unbounded phases / times highp (spin, cone phase, hue), and keep the
  floor, glass, orb sphere, sky and hand shell fully highp. Watch fp16 range: e.g. the ripple glint uses
  `exp(-(r·129.1)²)` instead of `r² / 6e-5`.
- **No per-frame allocations** anywhere in the frame path: preallocated typed arrays and reused objects, write
  instance data straight into attribute arrays, upload only the live range. `check.mjs` fails on heap growth and
  `sim-test` on `step()` allocating.
- **Draw calls** (checked: ≤ 24 and < 250k triangles on every rendered frame; landing ~7, play 11, worst seen 18):
  sky, floor+grid, stars+motes, glass, ripples (only while alive) · orb spheres, halos, aura (only for a resting blob)
  · fx sparks / sprites / rings (each only while live) · hand shell depth + shell, sprites, cone (vacuum only), MR
  occluder · hud hint / title / score (when visible) · menu body / buttons / rings, wrist button. Pools are hidden
  when empty; add to an existing batch before adding a draw call.
- Render order: env points −20, glass −10, ripples −9, aura 19, halos 20, fx 21+, hand sprites 30, cone 31, HUD 940,
  menu 950, hand shell 1000/1001, wrist button 1010; opaque floor 90 then sky 100 (early-z); MR occluder −1000.
- Fill rate is the Quest 2 budget. The glass is one full-screen layer (the player is inside a convex box) with an
  ALU-only shader; the floor shader branches out its rings, grid, gaussians far from where they matter; halos and
  streaks are capped relative to eye distance so an orb in your face doesn't cover the view.
- **First-use hitches**: `warmShaders()` compiles everything at start; each pool draws a degenerate instance for its
  first `WARM_DRAWS` (3) real draws (counted with `onAfterRender`) so GL state exists before the first blast; the sky
  bakes in a Worker; audio samples prebake in idle time; `startJitWarmup()` plays ~1 s of each mode on a scratch sim.

## XR session (`main.js`)

- `immersive-vr`: required `local-floor`, optional `hand-tracking`, `layers`. `immersive-ar`: `local-floor` +
  `hand-tracking`; offered only when VR is supported too (a phone's handheld AR has no hands and no way out).
- Call `requestSession` first, while the click's user activation is fresh, then `unlockAudio()`.
  `setFramebufferScaleFactor` must happen before `setSession`.
- Passthrough = `session.environmentBlendMode !== 'opaque'` → `setPassthrough(true)` on every view.
- After `setSession`: ask for 90 Hz on `/Quest 3/` user agents (3S included), else 72, if `supportedFrameRates` has it.
  Quality governor: baseline = max(1/frameRate, median interval of the first second); > 10 % of a 2 s window over 1.4×
  baseline → step down (foveation 1.0, then 72 Hz, then framebuffer scale 0.85 saved for the next session). Foveation
  relaxes after 10 s clean (doubling up to 80 s). State in `__ORB.xr.gov`.
- Session `visibilitychange` (headset off, system menu) → suspend; reference-space `reset` (Meta-button recenter) →
  `tracker.reset()` + re-anchor next frame; an emulated head pose is waited out for up to 1.5 s before anchoring.
- Onboarding (first session, `settings.tutorialDone`): "Make a fist near the orbs" → hold ≥ 200 orbs for 0.6 s →
  "Now snap your hand wide open!" → the first blast of ≥ 30 orbs completes it. Wrist-menu hint at 45 s or 1.5 s after
  the 2nd blast, never again once the menu has been opened (`menuSeen`). No hands for 3 s → a hand-tracking hint.
  Hints are numeric keys (no per-frame strings).
- Settings: localStorage `orbhole.settings.v1` (mode, theme, sound, autoReform, tutorialDone, menuSeen, xrScale),
  validated on load. The origin is shared with the parent site: never clear storage wholesale, keep the key prefix.

## Testing

```
node tools/sim-test.mjs        # physics, ~10 s: 68 checks
node tools/hands-test.mjs      # gestures (synthetic + mock-XR hands), < 1 s: 66 checks
node tools/check.mjs           # everything, ~2.5 min: Node suites, scripted play, desktop, chaos, perf, IWER (97 checks)
node tools/check.mjs --shots --only bh,menu,xr   # screenshots to test-output/check-*.png, iwer-*.png
node tools/iwer-check.mjs      # just the emulated Quest 3 session (~1 min)
```

- check.mjs serves the project on a random port with `http-server` (on PATH) and drives the real page through
  `window.__ORB`: `pause(true)` then `frame(n, dt, {render})` steps frames synchronously; `synth(i, poseParams)` drives
  a hand through the real HandTracker; `xrTest.start / frame(n, dt, pose) / visibility / referenceReset / end` is a
  stand-in XR session down the real XR code path. Any console error / warning fails it (except SwiftShader's "GPU stall
  due to ReadPixels" and font requests).
- iwer-check.mjs injects Meta's IWER (devDependency) as an emulated Quest 3 with tracked hands, clicks Enter VR, and
  drives IWER's captured hand poses. Playwright's fake clock steps it at exactly 60 Hz.
- Headless WebGL is SwiftShader: judge looks, not fps (13 fps at 720p is normal). It runs mediump as fp32, so
  precision bugs never show in tests.
- After changing physics run `sim-test`; gestures `hands-test`; anything visual `check.mjs --shots` and look at the
  PNGs (Read them). Before a release, the full `check.mjs` must pass.

### Dev harnesses (`tools/dev/`, all working; serve the project root first unless noted)

| Harness | Use |
|---|---|
| `audio-test.cjs` (+ `audio.html`) | `node tools/dev/audio-test.cjs [--spectro] [--wav]`: own server; renders scripted scenes through an OfflineAudioContext and checks levels, clicks, clipping, caps, prebake equivalence (80 checks). `audio.html` is also a by-hand sound lab |
| `env-shots.cjs`, `env-check.cjs` (+ `env.html`) | Environment + hands view: screenshot grids per plan (`overview`, `hero`, `bh`, `ripples`, `pt`, `themes`, …); robustness, draw calls, heap |
| `orbs-shots.cjs` (+ `orbs.html`, `orbs-real.html`) | Orbs + fx on a fake sim, or `--real` with the real sim and synthetic hands |
| `sim-shots.cjs` (+ `sim-view.html`) | Time-lapse grids of sim scenarios (`capture`, `explode`, `throw`, `sculpt`, `vacuum`, `reform`) |
| `ui-shots.cjs` (+ `ui.html`) | Menu / HUD screenshots at Quest pixel density; `tests` runs the poke-logic tests (38) |
| `desktop-check.cjs` (+ `hands.html`) | Mouse / touch hand and desktop camera checks |
| `page-shots.cjs` | Landing page + toolbar at phone / landscape / laptop / Quest sizes with stub main.js variants; DomUI checks |
| `make-icons.cjs` | Re-renders the PNG icons from `assets/icon.svg` (no server; overwrites `assets/`) |

Usage: `http-server -c-1 -p 8123 . &` then `node tools/dev/<name>.cjs 8123 [plan …]`. Output goes to `test-output/`.

## Gotchas (learned the hard way)

- `sim.js`, `hands.js`, `config.js` and `sky-bake.js` must not import three.js (Node tests; the Worker has no import
  map). Dev harness pages need their own import map pointing at `../../vendor/three.module.min.js`.
- The sim-test `World` (also used by `orbs-real.html`) has its own simplified gesture rules, not hands.js: retune
  hands.js thresholds and the sim tests won't notice. hands-test and the IWER poses cover the real thresholds.
- `hands.js` START gate cone is cos 0.30, not tighter: IWER's captured fist / grip poses sit ~68° off the gaze.
- Snap detection costs ~1 frame of latency on purpose (glitch rejection). Quest loses fast-moving hands to blur:
  a hand that vanishes mid-snap with its fingers already seen open fires the snap.
- Floor fan: a vertex exactly in the eye plane (clip w = 0) is mis-clipped by SwiftShader, and emulators start the
  head at round poses, so the fan centre is offset a few mm (`FLOOR_FAN_OFFSET`). Don't "clean that up".
- three warns when `compileAsync` runs without `KHR_parallel_shader_compile`: check the extension first.
- Headless Chromium runs audio at 44.1 kHz, so the 48 kHz prebake is not used there (Quest is 48 kHz).
- Headless Chromium can send a trusted pointermove at (0, 0) after layout (it depends on the viewport): a cursor
  ball in the top-left corner of a screenshot is the mouse hand, not a bug. CDP device-scale emulation fires no `resize`: main.js also polls
  `devicePixelRatio` once a second.
- The landing card fades out over 0.35 s of wall time; synchronous test frames don't advance it, so wait before a
  screenshot.
- Desktop screenshots (`check-menu-*`) use the desktop camera pitched at the blob; the menu is placed for a headset.
  Judge menu / HUD placement from the `iwer-*` shots.
- The governor must not misfire on runtimes that deliver frames slower than nominal (IWER at 60 Hz on a "90 Hz"
  Quest 3): that's why its baseline is the measured median.
- Publishing: every path is relative (the site lives in `/vr/`). `og:url`, `og:image`, `twitter:image` and the
  canonical link are absolute and must be updated if the address changes.

## Style

Plain browser JavaScript, ES modules, no frameworks, no build. Named constants at the top of each module with a
comment saying what they mean in feel terms. Comments explain why. Keep `window.__ORB` hooks working: the tests
depend on them.
