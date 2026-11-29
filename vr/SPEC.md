# ORBHOLE — design spec and module contracts

A hand-tracked WebXR toy for Meta Quest (2, 3, 3S, Pro) in the Quest Browser. **No controllers**: the
player's real hands, tracked by the headset, are the only input. 300 small glossy glowing orbs float in a
blob in front of the player. **Zero gravity**: everything floats and drifts. The player and the orbs are
inside a **big transparent glass box** (2.6 × 2.4 × 2.6 m, standing on the floor) that the orbs can never
pass through: they bounce off the glass with a clink and a ripple of light on the glass. Hands pass through. Close your hand and it becomes a black hole that sucks the orbs in; they pack
into a swirling ball in front of your palm and follow your hand; snap the hand wide open and they explode
everywhere. ~12% of the orbs are an accent colour. A menu changes the colour theme and the mode:

- **Black Hole** (default): pull, carry, throw and explode. Orbs drift after a blast, then float back and
  reform the blob, so you can do it again forever.
- **Sculpt**: orbs behave like floating clay. Push them with your fingers, make a fist to grab a chunk and
  move/rotate it, pinch to pull strands. Nothing returns on its own; "Reform" in the menu resets.
- **Vacuum**: your closed hand is a vacuum nozzle. Orbs stream into the palm and pop out of existence with a
  rising-pitch combo; they keep reappearing in the blob. Score counter; accent orbs are worth 5.

It must look and feel like it was made by an experienced VR game developer: buttery 72–90 fps on a Quest 2,
glow everywhere, motion streaks, juicy sound, smooth animations, no jank, comfortable (nothing flies into
your face, the world never moves you), and it must work on a desktop browser too (mouse fallback) so
people without a headset can play and so it can be tested headlessly.

Hosted as static files on GitHub Pages (HTTPS, which WebXR requires). No build step: native ES modules and
an import map. three.js 0.170.0 is vendored at `vendor/three.module.min.js` (MIT, `vendor/LICENSE-three.txt`).
No other runtime dependency; the only network request is Google Fonts (game works without it).

## File layout and ownership

```
index.html            landing page + DOM UI + import map            (UI builder)
manifest.webmanifest, .nojekyll, assets/icon.svg, assets/icon-*.png  (UI builder)
src/config.js         shared constants, MODES, THEMES, joint indices (DONE — read it, do not change
                      existing exports; you may ADD exports if you must, say so in your report)
src/sim.js            OrbSim: physics + all mode behaviour           (sim builder)
src/hands.js          HandTracker: XR hands, gestures, synthetic hands, controller fallback (input builder)
src/desktop.js        DesktopInput: mouse/touch virtual hand + desktop camera   (input builder)
src/orbs-view.js      OrbsView: instanced orb spheres + glow halos/streaks      (visuals builder A)
src/fx.js             FX: sparks, shockwaves, flashes, pops, inflow streaks      (visuals builder A)
src/env.js            Environment: sky, floor platform, grid, dust motes, passthrough (visuals builder B)
src/hands-view.js     HandsView: hand rendering + black-hole / vacuum palm effects (visuals builder B)
src/audio.js          AudioEngine: all synthesized sound                         (audio builder)
src/menu.js           Menu: 3D poke panel + wrist button                         (UI builder)
src/hud.js            HUD: floating hint text, mode title, vacuum score          (UI builder)
src/text.js           canvas text/texture helpers shared by menu & hud           (UI builder)
src/dom.js            DomUI: landing page + desktop toolbar wiring               (UI builder)
src/main.js           bootstrap, XR session, frame loop, wiring, test hooks      (integrator)
tools/sim-test.mjs    Node test of sim.js        tools/hands-test.mjs  Node test of hands.js
tools/check.mjs       Playwright end-to-end test (integrator / tester)
tools/dev/*.html      optional per-module visual harness pages (any builder, for its own screenshots)
```

Every module is an ES module in `src/`. Modules that need three.js do `import * as THREE from 'three';`
(the import map in index.html resolves `three` to `./vendor/three.module.min.js`). A dev harness page in
`tools/dev/` needs its own import map pointing at `../../vendor/three.module.min.js`.
**`sim.js`, `hands.js` and `config.js` must not import three.js** (they are tested in plain Node).

Serve locally with `npx http-server -c-1 -p 8080 .` from the project root (ES modules do not load from
`file://`). Chromium + Playwright are pre-installed: `require('playwright')` works from any directory
(global install), `chromium.launch()` needs no options; do NOT run `playwright install`. For WebGL in
headless Chromium launch with `args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']` if needed.

## Coordinates and units

Metres, seconds, kilograms. World space == the XR `local-floor` reference space: y up, floor at y = 0,
the player starts near the origin looking down −Z. Never put the camera or hands under a transformed rig:
the scene root is the reference space. The blob **anchor** (its rest centre) is set from the head pose when
a session starts and on Recenter: `anchor = head + flatForward * ANCHOR_FWD`, `anchor.y = clamp(head.y -
ANCHOR_DOWN, ANCHOR_MIN_Y, ANCHOR_MAX_Y)`. Desktop default: head (0, 1.45, 0.3), anchor (0, 1.15, -0.45)…
desktop camera placement is the input builder's call, but the default anchor before any XR pose is
(0, 1.15, -0.45).

**The glass box** (constants in config.js): it is yawed to the player's flat facing at anchor time
(`yaw` = rotation about +Y; yaw 0 = facing −Z), its centre is `anchor + R_yaw * (0, 0, +BOX_Z_OFFSET)` with
`y = BOX_H / 2` (so it stands on the floor), half-sizes `(BOX_W/2, BOX_H/2, BOX_D/2)`. With the default
anchor it spans x −1.3..1.3, y 0..2.4, z −1.6..1.0 and contains the player. `sim.box = {cx, cy, cz, hx, hy,
hz, yaw, cos, sin}` is the single source of truth; env.js reads it to draw the glass and main.js sets it via
`sim.setAnchor(x, y, z, yaw)` (which also places the box). On Recenter the box moves with the anchor.

## Shared data shapes

### HandState (produced by hands.js / desktop.js, read by sim, views, menu, audio, main)

One persistent object per hand, mutated in place every frame (never reallocated). Index 0 = left, 1 = right.

```js
{
  present: false,          // tracked this frame
  source: 'none',          // 'hand' | 'controller' | 'mouse' | 'synthetic' | 'none'
  handedness: 'left',      // 'left' | 'right'
  presence: 0,             // 0..1 smoothed fade for rendering (rises when tracked, falls when lost)
  joints: Float32Array(75),// world xyz of the 25 joints in JOINT_NAMES order (valid for 'hand'/'synthetic')
  radii: Float32Array(25), // joint radii (m)
  jointVel: Float32Array(75), // per-joint velocity (m/s), smoothed, clamped to 8 m/s
  palm: {x,y,z},           // palm centre = mix(wrist, middle-finger-phalanx-proximal, 0.55)
  normal: {x,y,z},         // unit, points OUT OF THE PALM. right: cross(indexProx-wrist, pinkyProx-wrist);
                           // left: the negation. (verified by hand: right hand palm-down -> (0,-1,0))
  forward: {x,y,z},        // unit, wrist -> middle knuckle, orthogonalised against normal
  quat: {x,y,z,w},         // hand frame rotation: local -Z = forward, local -Y = normal, X = Y × Z
  vel: {x,y,z},            // palm velocity m/s (smoothed, clamped 6 m/s)
  openness: 1,             // 0 = fist .. 1 = fully open & extended (smoothed)
  openRate: 0,             // d openness / dt (1/s, smoothed)
  spread: 0,               // 0..1 finger spread (index vs pinky splay)
  hold: false,             // the "closed hand" gesture is active (with snap grace, see Gestures)
  strength: 0,             // 0..1 attraction strength (ramps up over ~0.25 s while hold)
  fist: false,             // openness < 0.25 (tight fist)
  pointing: false,         // index extended, other fingers curled (the poke pose) — never counts as hold
  pinch: false,            // thumb tip – index tip pinch (hysteresis 0.018 on / 0.032 off)
  pinchPos: {x,y,z},       // midpoint of thumb tip and index tip
  indexTip: {x,y,z}, indexTipVel: {x,y,z},
  colliders: Float32Array(MAX_COLLIDERS * 7), // [x,y,z,r,vx,vy,vz] kinematic spheres covering the hand
  colliderCount: 0,
  blocked: false,          // set by Menu each frame: this hand is using the UI -> hold/strength forced 0
  events: [],              // gesture events this frame: {type:'close'} {type:'release'}
                           // {type:'snap', power} {type:'pinchStart'} {type:'pinchEnd'} {type:'lost'}
}
```

### Sim input (built by main.js each frame)

```js
{ head: {x,y,z}, headFwd: {x,y,z} /* unit */, hands: [HandState, HandState] }
```

### Sim events (`sim.events`, cleared at the start of every `step`)

```js
{type:'click',   x,y,z, speed}              // orb-orb impact > 0.5 m/s (max 6 per frame, strongest kept)
{type:'wall',    x,y,z, nx,ny,nz, speed}    // orb hit the glass box > 0.35 m/s (max 6 per frame); n = inward wall normal
{type:'touch',   hand, x,y,z, speed}        // hand collider hits an orb > 0.4 m/s (max 4 per frame)
{type:'explode', hand, x,y,z, nx,ny,nz, power, count}   // power 0..1.5, count = orbs launched
{type:'release', hand, x,y,z, count}        // gentle release / throw of a held ball
{type:'consume', hand, x,y,z, special, combo, r,g,b}    // vacuum swallowed an orb (r,g,b linear colour)
{type:'spawn',   x,y,z}                     // vacuum respawned an orb (max 3 per frame)
{type:'grab',    hand, count} {type:'drop', hand, count} // sculpt
{type:'reform'}                             // reset animation started
```

## Gestures (hands.js)

Hand tracking on Quest runs 60–90 Hz with noise and brief dropouts; everything below is smoothed and uses
hysteresis. All thresholds are named constants at the top of hands.js.

- **Per-finger bend** (index, middle, ring, pinky): sum of the angles between consecutive bone directions
  metacarpal→proximal→intermediate→distal→tip. `open_f = 1 - smoothstep(0.35, 3.0, bend)`.
  Also a distance cue: `d = |tip - palm| / handScale` (handScale = |middleProx - wrist|), `open_d =
  smoothstep(0.55, 1.25, d)`. Per finger use `0.6*open_f + 0.4*open_d`. Openness = weighted mean
  (index .3, middle .3, ring .22, pinky .18), then a one-euro or adaptive exponential filter
  (responsive to fast changes, steady when still).
- **pointing** = index open > 0.75 while middle, ring, pinky < 0.45. Pointing never sets hold.
- **hold** turns on when openness < 0.50 and index open < 0.6 and not pointing and not blocked; turns off
  when openness > 0.62 — except the **snap grace**: if the hand is opening fast (openRate > 2.5/s) hold stays
  true for up to 0.25 s so the snap can be detected while the ball is still together.
- **snap** (the explosion gesture): openness rises from < 0.5 to > 0.85 within 0.35 s, after hold lasted at
  least 0.12 s. Emits `{type:'snap', power}` with `power = clamp(0.35 + 0.45*rate01 + 0.2*spread, 0, 1)`
  where `rate01 = clamp((peakOpenRate - 2) / 6, 0, 1)`. Then hold = false. A slow opening instead emits
  `{type:'release'}` when hold ends.
- **strength** ramps toward `smoothstep(0.62, 0.1, openness)` (fist = 1, cupped hand ≈ 0.4) at rate 4/s
  while hold, decays at 6/s otherwise.
- **pinch**: |thumbTip - indexTip| < 0.018 on, > 0.032 off.
- **lost tracking**: present = false, hold = false, strength decays, `{type:'lost'}` once. presence fades
  over 0.25 s. Joint data stays at the last value (for the fade-out).
- **Colliders**: one sphere per joint (r = jointRadius + 0.003), one per bone midpoint (r = average of the two
  joint radii + 0.003), and 5 palm spheres (r ≈ 0.022) filling the palm between wrist and knuckles. Each has
  the velocity of its joint(s). ≤ MAX_COLLIDERS.
- **Controller fallback** (inputSource without `hand`, with `gripSpace`): synthesize a HandState from the grip
  pose: palm = grip position, normal = grip's local -X for right hand / +X for left rotated... (any sensible
  palm-ish direction), openness = 1 - max(trigger, squeeze) values from the gamepad (so squeezing = closing the
  hand, quick release = snap), one 0.035 m collider. source = 'controller'. Not the main path; keep it simple.
- **Synthetic hands** (tests + desktop debug): `makeHandPose({handedness, wrist:[x,y,z], quat:[x,y,z,w],
  curl /*0 open .. 1 fist*/, spread /*0..1*/, pinch /*bool*/, point /*bool*/})` returns
  `{joints: Float32Array(75), radii: Float32Array(25)}` from a canonical anatomically sensible hand skeleton
  (adult bone lengths: wrist→middle knuckle ≈ 0.095 m, middle finger ≈ 0.085 m). Identity quat = the hand frame
  described above (palm facing down −Y, fingers pointing −Z), right hand has its thumb on −X; left is mirrored.
  `tracker.setSynthetic(i, pose | null)` feeds it through the exact same gesture code as real XR joints.

## Physics (sim.js)

`export class OrbSim` with typed arrays (no per-frame allocation in hot loops). Pure JS, no three.js.

```js
const sim = new OrbSim({ n: N, radius: R, seed: 1 });
sim.n, sim.r
sim.px, sim.py, sim.pz, sim.vx, sim.vy, sim.vz   // Float32Array(n)
sim.scale   // Float32Array(n) render scale (0..~1.15; spawn/consume animations, 1 normally)
sim.glow    // Float32Array(n) 0..2 energy for rendering (impacts, held, explosions, speed)
sim.state   // Uint8Array(n): 0 FREE, 1 HELD, 2 GRABBED, 3 CONSUMING, 4 DEAD, 5 SPAWNING
sim.owner   // Uint8Array(n): hand index for HELD/GRABBED/CONSUMING, 255 otherwise
sim.kind    // Uint8Array(n): 0 base colour, 1 accent
sim.seed    // Uint8Array(n): per-orb random 0..255 (colour variation; views use it)
sim.mode    // 'blackhole' | 'sculpt' | 'vacuum'
sim.anchor  // {x,y,z}
sim.held    // [n0, n1] orbs held per hand this frame
sim.core    // [{x,y,z},{x,y,z}] current black-hole / vacuum / grab centre per hand (for views & audio)
sim.ballR   // [r0, r1] radius of the held ball per hand
sim.inflow  // [f0, f1] 0..1 how much stuff is streaming into each hand (audio whoosh, fx)
sim.score, sim.combo, sim.alive  // vacuum
sim.centroid {x,y,z}, sim.blobRadius   // of FREE orbs near the anchor (for env shadow, hud)
sim.stepMs  // last step() CPU time
sim.events  // see above
sim.setMode(id)      // switches behaviour; releases everything; vacuum->other revives dead orbs
sim.setAnchor(x,y,z, yaw = current)   // also places the glass box (see Coordinates)
sim.box     // {cx,cy,cz,hx,hy,hz,yaw,cos,sin} the glass box
sim.autoReform  // bool, default true (blackhole mode home force on/off)
sim.reset(animated = true)  // reform the blob (animated: orbs fly back over ~1 s)
sim.step(dt, input)  // dt already clamped by caller to <= MAX_DT; runs SUBSTEPS substeps
sim.accentOf(i) / sim.kind[i]
```

Initial layout: orbs packed in a sphere around the anchor (relax with a few hundred no-render iterations
at construction so the blob is a nicely packed ball, then compute and keep `restOffset` per orb for Reform).
`kind[i] = 1` for round(n * ACCENT_FRAC) orbs scattered randomly (seeded PRNG, deterministic).

Per substep `h = dt / SUBSTEPS`: (1) velocity forces/steering, (2) `old = p; p += v*h`, (3) 2 iterations of
constraints: orb–orb overlap via a spatial hash (cell = 2R, typed-array buckets, 27-cell neighbourhood),
hand colliders, head, floor and the play bounds, (4) `v = (p - old) / h` (position-based dynamics; stable),
(5) glow decay. Skip DEAD orbs everywhere; CONSUMING orbs only animate.

Steering (`v += (vDesired - v) * (1 - exp(-k*h))`) is used for all hand-driven motion: it is controllable
and makes orbs *flow*. Forces/drag are used for free flight.

**Free flight (all modes):** ZERO GRAVITY — orbs float. Drag `v *= exp(-drag*h)`: blackhole 0.22/s (long
graceful floating drifts after a blast), vacuum 0.8/s, sculpt 7/s. **The glass box** is a hard constraint for
every live orb in every mode (including HELD/GRABBED ones — carrying a ball into the glass squashes it against
the wall): transform to box-local (yaw), clamp to `±(half - R)`, reflect the normal velocity with
`WALL_RESTITUTION` (0.6) and a little tangential friction (0.05), emit `wall` events. Orbs are gently pushed out
of a head sphere (r = 0.17). There is no other floor: the box bottom (y = 0) is the floor.

**Blob home (blackhole + vacuum):** free orbs are pulled to the anchor by a spring-damper (k ≈ 6 /s², damping
≈ 2.5 /s, acceleration capped so the return trip is a graceful float, max ~1.0 m/s) plus a small swirl around
the vertical axis through the anchor while returning, so they spiral home. Gated per orb by an idle timer:
`gate = smoothstep(3.5, 6.0, idle)` (they float around the box for a few seconds first), where idle resets
when the orb is held, exploded or hit hard. `sim.autoReform` (default true; menu toggle "Auto-reform") —
when false there is NO home force in blackhole mode: orbs float in zero-g forever until you pull them in or
press Reform. The settled blob slowly breathes (tiny curl-noise drift, very slow rotation) so it looks alive
but never jitters.

**Black hole (blackhole mode, per hand with hold, strength s):**
`core = palm + normal * (0.045 + 0.9 * ballR)` (the ball floats just in front of the palm and grows outward).
`ballR = R * cbrt(held / 0.6) + 0.004`. Capture radius `Rc = ballR + 0.035`.
- Orbs outside Rc are pulled: steer to `vDes = handVel + dirToCore * inflow(d) + tangent * swirl(d)`
  (`inflow(d) = clamp(1.4 + 5d, 1.4, 5.5) * s`, `swirl(d) = 1.1 * s * clamp(0.25/d, 0.3, 2)`, tangent around
  the palm normal), steering rate `k = s * (2 + 3 / max(d, 0.08))` with influence fading with distance
  (`clamp(1.3 - d/2.5, 0.15, 1)`). Far orbs accelerate in, near orbs are caught: like falling into a black hole.
- Inside Rc an orb becomes HELD (owner = hand): steer to `vDes = handVel + (core - p) * kPack + spinTangent`
  with `k ≈ 25/s`, `kPack = 10 + 10*s` (tighter fist = denser ball), the ball spins around the palm normal
  (~3 rad/s). Orb–orb constraints keep it a packed ball. Held orbs skip their OWN hand's finger colliders (so
  the fist never fights the ball) but other hand colliders still hit them. A held orb more than Rc + 0.12 from
  the core (knocked away) becomes FREE. Held orbs glow up.
- `release` / hold ending without a snap: held orbs become FREE keeping their velocity (≈ hand velocity) —
  so you can THROW the ball. Emit `release`. Record per orb `relHand` and `relTime`.
- `snap` → explosion at core: affects orbs HELD by that hand or released by it in the last 0.5 s (full
  power) plus other orbs within 0.45 m (falloff `1 / (1 + (d/0.18)²)`). Direction: `normalize(p - core +
  jitter*0.35)` biased by `+ normal * 0.8`, renormalised; if it points toward the head (dot with
  dirToHead > 0.25) reflect it away. Speed `(2.2 + 3.8*power) * (0.7 + 0.6*rand)` (scaled by
  `0.6 + 0.4*min(1, count/150)` so bigger balls make bigger booms). glow = 1.6, idle = 0, state FREE.
  Emit `explode` with the count. Two-hand bonus: if both hands snap within 0.25 s, power × 1.35.
- Open hands (no hold) are kinematic colliders: poke, swat and push orbs (PBD gives it; also add the collider
  velocity's normal component to the orb so swats launch). Touched orbs glow; emit `touch`.

**Sculpt mode:** no home force, no explosions, heavy drag (7/s) so orbs stay where you put them. Contacting
orbs couple their velocities (viscous, like clay) and a weak stickiness pulls neighbours within 2.0–2.35 R
together, so pulled strands bring neighbours along — keep it stable (no jitter, no collapse).
- hold (fist/claw) start: orbs within 0.065 m of `grip = palm + normal * 0.035` become GRABBED; store their
  offset in the hand frame (`quat`) relative to grip. While grabbed, steer (k ≈ 40/s) to `grip + quat *
  offset` so the chunk follows hand translation AND rotation. hold end: FREE with 0.3 × hand velocity. Emit
  grab / drop. Grabbing gathers ~30–80 orbs: enough to pull a chunk out.
- pinch start: orbs within 0.022 m of pinchPos → GRABBED (translation only, offset from pinchPos); pinch end
  drops them. Lets you pull strands and points.
- Hand colliders are slightly fatter (+0.004) for nicer pushing.
- `reset()` (Reform) steers every orb back to anchor + restOffset over ~1 s with a smooth ease.

**Vacuum mode:** `core = palm + normal * 0.03`. With hold, suction steers orbs to the core: strong in a cone in
front of the palm (`smoothstep(-0.2, 0.6, dot(normal, dirCoreToOrb))`) plus an omni near-field within 0.15 m,
range ~1.6 m, inflow up to 6.5 m/s, no swirl: they stream in like liquid. An orb within 0.035 m of the core →
CONSUMING: over 0.09 s it shrinks to 0 while moving into the core, then DEAD. Emit `consume` (special =
accent). `combo` increments per consume and resets after 1.2 s without one; `score += special ? 5 : 1`.
DEAD orbs respawn after 0.25–1.2 s: SPAWNING at a random point on the blob surface (anchor + random
direction × current blob radius estimate), scale 0 → 1 with an ease-out-back over 0.3 s, zero velocity, glow
1, kind re-rolled with ACCENT_FRAC. Emit `spawn`. Home force keeps the blob round as it refills.
`sim.alive` = number of non-DEAD orbs. Leaving vacuum mode revives all dead orbs (spawn animation).

**Performance budget:** `step()` < 0.5 ms on a desktop CPU, which is ~2 ms on a Quest 2. Typed arrays, no
closures/allocations in loops, early-out broadphase for hand colliders (skip orbs > 0.3 m from palm).

## Rendering

Renderer settings (main.js): `WebGLRenderer({antialias: true, alpha: true, powerPreference:
'high-performance'})`, `outputColorSpace = SRGBColorSpace`, `toneMapping = ACESFilmicToneMapping`,
`toneMappingExposure ≈ 1.1`, pixel ratio ≤ 2, `xr.enabled`, `xr.setReferenceSpaceType('local-floor')`,
`xr.setFoveation(0.6)`. No post-processing (EffectComposer/bloom do not work well in WebXR and are too slow on
Quest): glow is faked with additive billboards. Total budget ≈ 20 draw calls, < 250k triangles.
Custom `ShaderMaterial`s must end their fragment shader with `#include <tonemapping_fragment>` and
`#include <colorspace_fragment>` so they match the renderer's output. Additive glow materials:
`blending: AdditiveBlending, depthWrite: false, transparent: true`. Set `frustumCulled = false` on instanced
geometry whose bounds change. No per-frame allocations; write straight into typed attribute arrays and set
`needsUpdate` / `addUpdateRange`.

**OrbsView** (`src/orbs-view.js`): `new OrbsView(sim, theme)`, `.object` (add to scene), `.update(dt, camera)`,
`.setTheme(theme, origin /*{x,y,z} where the colour wave starts*/)`, `.setPassthrough(bool)`.
- Spheres: one `InstancedBufferGeometry` (icosahedron detail 2 or 3, unit radius) with instanced
  `aOffset` (vec4: xyz + scale·R) and `aColor` (vec3 linear) + `aGlow` (float). One draw call. Shader: glossy
  glowing marble — wrapped diffuse from a soft key light + hemisphere ambient (sky/floor colours from theme),
  sharp Blinn-Phong highlight, fresnel rim in the orb colour, emissive core scaled by `theme.glow + aGlow`,
  a subtle inner "subsurface" brighten toward the centre. Accent orbs a touch more emissive.
- Halos: second instanced draw call, camera-facing quads (billboard in view space in the vertex shader so it
  works per-eye in XR), soft radial falloff, additive, size ~3–4 R, intensity from glow and speed, and
  **velocity streaks**: stretch the quad along the view-space velocity (length ∝ speed × ~0.035 s, capped) so
  fast orbs leave motion-blur trails. Hidden (scale 0) for DEAD orbs.
- Per-orb colour: base colours mixed by `seed` + ±8% brightness jitter; accent orbs use the accent colour.
  Prism theme: hue from seed (rainbow). Linear colours for the shader (`hexToLinear`).
- `setTheme`: animated **colour wave**: each orb lerps to its new colour starting after a delay ∝ distance from
  `origin` (≈ 1.4 s/m) with a quick glow pulse as it changes (~0.35 s each).

**FX** (`src/fx.js`): `new FX()`, `.object`, `.update(dt, camera)`, preallocated pools only:
- sparks: one `THREE.Points` pool (~1500) with custom shader (additive, size attenuation, colour, life
  fade, slight drag, optional velocity stretch), `.burst(pos, dir|null, power, colorLinear[3], count)`;
- `.shockwave(pos, normal, power, color)`: expanding additive ring/shell (pool of ~6 meshes), ~0.5 s;
- `.flash(pos, power, color)`: bright additive sprite that blooms and fades in ~0.15 s;
- `.pop(pos, color, special)`: vacuum consume — tiny ring + 4–8 sparks (special: gold-white sparkle burst);
- `.inflow(pos, coreToward, color, rate)` optional streak motes being sucked toward a hand core.
- `.setPassthrough(bool)` (tone down flashes in MR).

**Environment** (`src/env.js`): `new Environment(theme)`, `.object`, `.update(dt, {sim, hands, head})`,
`.setTheme(theme)` (smooth 0.8 s uniform crossfade), `.setPassthrough(bool)` (hide everything opaque).
- Sky dome (r ≈ 80, BackSide, fog off): bake ONCE at start into a CanvasTexture (equirect ~2048×1024):
  R = nebula layer 1, G = nebula layer 2 (soft clouds from many radial gradients), B = stars (2–3k dots,
  some bright with tiny glints). Fragment shader composes `mix(bottom, top, height) + R*neb1 + G*neb2 +
  B*star` from theme uniforms → theme changes are instant and free. Keep fragment cost minimal (1 fetch).
- Floor (inside the glass box, at y = 0): circular platform under the player (r ≈ 1.3 m) with a cheap shader: dark glossy base, faint
  concentric rings + radial lines, glowing rim ring in `theme.floor`, a soft contact shadow under the blob
  centroid (uniform) and a coloured light pool under each active hand core (uniforms). Outer grid plane
  (r ≈ 40 m) with thin theme-coloured grid lines fading with distance into darkness. Scene fog for depth.
- Dust motes: ~350 very faint drifting points around the play space (parallax/depth cue).
- **The glass box** (from `sim.box`, follow it when it moves): this is a signature visual, make it gorgeous
  and cheap. Five-six large quads (all faces incl. the floor face as a faint surface; the player is inside,
  so render back faces / both sides) with ONE cheap shader: almost fully transparent glass, fresnel
  reflection tint (stronger at grazing angles), faint fake environment streaks, a thin softly glowing frame
  along all 12 edges in `theme.floor` (edge glow computed in the shader from box-local UV distance to the
  face border, or a separate thin line/quad set), subtle corner highlights. **Impact ripples**: a uniform
  ring buffer of the last 8–12 `wall` hits (world pos + time + strength); each draws an expanding, fading
  light ring on the glass around the hit point (~0.6 s, radius to ~0.25 m). `env.ripple(x,y,z, speed)` adds
  one (main.js routes sim `wall` events to it, rate-limited). The glass must not hide the orbs or look like
  fog: max opacity well under 0.15 except at the edges. Depth: `depthWrite: false`, transparent, rendered
  after the opaque orbs (renderOrder) and before additive halos is fine.
- In passthrough (MR on Quest 3) hide sky, floor, grid and motes; scene background transparent. Keep the glass
  box (it looks amazing in your room), slightly lighter.

**HandsView** (`src/hands-view.js`): `new HandsView(theme)`, `.object`, `.update(dt, hands, sim, camera)`,
`.setTheme(theme)`, `.setPassthrough(bool)`.
- Stylised energy hands: per hand one instanced draw for 25 joint spheres + one for 24 bone capsules
  (cylinders scaled between joints) with a translucent fresnel "ghost glass" shader in `theme.hand`
  (bright rim, dim core), fingertips brighter, fading with `presence`. In passthrough draw only glowing
  fingertip dots + palm effects (the real hand is visible). Source 'mouse': a glowing cursor ball instead.
  Source 'controller': a small glowing sphere at the grip.
- Black-hole effect at `sim.core[i]` while strength > 0 in blackhole mode: a spinning accretion disc
  (additive ring with spiral-arm shader, oriented to the palm normal, radius ≈ ballR × 2.2 + 0.03, spin and
  brightness grow with strength and held count), a dark "event horizon" core sphere (small, radius ≈ 0.35 ×
  ballR, black with bright fresnel edge) and a glow sprite. Charge-up: the disc brightens and spins faster as
  `held` grows.
- Vacuum effect: a translucent swirling suction cone from the palm along the normal (scrolling spiral-stripe
  shader, additive, 0.35 m long) while hold.
- Sculpt: a faint grab sphere at the grip point while hold; pinch shows a small bright point.

## Audio (`src/audio.js`)

`new AudioEngine()`. All sound synthesized with Web Audio — no files. `await audio.init()` must be called from
a user gesture (Enter VR / Play buttons); before that every method is a safe no-op. Graph: voices → panners
(HRTF `PannerNode`, positions in world metres) → bus → master gain → `DynamicsCompressor` → destination,
plus a reverb send (`ConvolverNode` with a generated ~2.4 s stereo noise impulse) for space.

```js
audio.init(); audio.setEnabled(bool); audio.enabled; audio.setTheme(theme)
audio.update(dt, head /*{x,y,z}*/, headFwd, headUp)   // listener pose (setPosition/orientation fallback)
audio.setHand(i, { active, mode, strength, held, inflow, x,y,z })  // continuous per-hand sound each frame
audio.click(x,y,z, speed)      // glass-marble tick (orb–orb), pitch-randomised, rate-limited (≤ 30/s)
audio.glass(x,y,z, speed)      // orb hits the glass box: bright resonant glass clink (rate-limited ≤ 20/s)
audio.touch(x,y,z, speed)      // softer, lower tock for hand–orb contact
audio.boom(x,y,z, power, count)// explosion: sub drop 90→30 Hz + filtered noise burst + pentatonic shimmer tail
audio.release(x,y,z, count)    // soft whoosh for a throw/release
audio.pop(x,y,z, combo, special) // vacuum bloop; pitch climbs a pentatonic scale with combo; special = bell chime
audio.spawn(x,y,z)             // very quiet bubble blip (rate-limited)
audio.grab(x,y,z) / audio.drop(x,y,z)   // sculpt: squishy clay sounds
audio.ui(type)                 // 'hover' | 'press' | 'open' | 'close' | 'mode' | 'theme' | 'toggle'
```
- Ambient pad: 4–5 detuned voices playing `theme.chord`, slow filter LFO, very low level; `setTheme`
  crossfades over ~2 s. Ducks briefly under big booms.
- Black hole per hand: low hum (sine 50–110 Hz rising with held count + gentle saw through a low-pass),
  plus a band-passed noise whoosh ∝ inflow; follows the hand core in 3D. Vacuum: higher, airier whoosh.
  Smooth parameter ramps (`setTargetAtTime`), never clicks.
- One-shots are short-lived nodes; cap concurrent one-shots (~28) and drop extras. Everything pleasant and
  soft — this is an ASMR-ish toy, never harsh. Master level conservative.

## UI

**Menu** (`src/menu.js`): `new Menu({ audio, onMode, onTheme, onSound, onReform, onRecenter, onExit })`,
`.object`, `.update(dt, hands, head, headFwd)`, `.setState({mode, theme, sound})`, `.open()`, `.close()`,
`.toggle()`, `.isOpen`, `.buttons` (id → panel-local rect, for tests), `.press(id)` (same as a poke).
- A wrist button: small glowing disc (r ≈ 0.016) on the BACK of the left wrist (wrist + (−normal) × 0.025 +
  forward × −0.01), visible only when the back of the wrist faces the head; poked by the other hand's index
  tip → toggles the panel. If the left hand is not tracked, show it on the right wrist. Never requires a pinch
  (the Quest system gesture is palm-up pinch — avoid it).
- Panel ≈ 0.40 × 0.28 m, spawns 0.42 m in front of the head (flat forward), 0.15 m below the eyes, facing the
  player; opens with a scale/opacity ease (0.25 s). One CanvasTexture (≈ 1024 wide) redrawn only on state
  changes: glassy dark rounded panel, title ORBHOLE, three big mode buttons with drawn icons (spiral, hand,
  vacuum), eight round theme swatches (each a little cluster of base + accent dots), and Sound on/off,
  Auto-reform on/off, Reform, Recenter, Exit VR, Close (×). Constructor also takes `onAutoReform`, and
  `setState` takes `autoReform`.
- Poke: fingertip in panel-local space; hover when within 5 cm in front over a button (highlight + a
  proximity ring under the fingertip that shrinks as it nears); press when the tip crosses the surface
  (z < 0.006) inside a button; re-arm when z > 0.02; 0.25 s cooldown. The poking hand gets `blocked = true`
  while its index tip is within 0.12 m of the open panel or the wrist button.
- Desktop: the same actions are on the DOM toolbar (index.html), so Menu is XR-only but must not break when
  never opened.

**HUD** (`src/hud.js`): `new HUD()`, `.object`, `.update(dt, head, headFwd, sim)`, `.hint(text, secs)`
(floating soft text below the blob, fades in/out), `.title(text, sub)` (big mode title that flashes in front
of the blob on mode change), `.setScore(score, combo)` + `.showScore(bool)` (vacuum: number above the blob
that pulses on change, combo "×12"), `.setTheme(theme)`. Text via `src/text.js` canvas textures (rendered at
2× for crispness, `anisotropy` max, sRGB). Fonts: 'Unbounded' (display) and 'Space Grotesk' (body) from Google
Fonts, falling back to system sans; redraw after `document.fonts.ready`.

**index.html**: full-screen canvas (the live scene is the landing page's background: the blob idles and the
mouse can play with it), overlay card: ORBHOLE logo/title, one-line pitch, buttons **Enter VR** and **Enter
Mixed Reality** (shown only when `navigator.xr.isSessionSupported('immersive-vr' / 'immersive-ar')`, with a
clear message when WebXR is missing, e.g. "Open this page in the Meta Quest Browser"), **Play on this
screen** (desktop mode), Quest tips (turn on hand tracking: Settings → Movement tracking → Hand tracking; put
the controllers down). Desktop toolbar after Play: mode tabs, theme swatches, Reform, Sound, a "?" help with
mouse controls. Mobile-friendly (360 px wide up). Meta description / Open Graph tags, favicon, web manifest.
Visual style: deep space dark, glassmorphism cards, theme-coloured glow accents, fonts Unbounded + Space
Grotesk. All DOM UI elements have stable ids for tests: `#btn-vr`, `#btn-ar`, `#btn-desktop`, `#toolbar`,
`#mode-blackhole`, `#mode-sculpt`, `#mode-vacuum`, `.theme-swatch[data-theme=ID]`, `#btn-reform`, `#btn-sound`,
`#btn-autoreform`.

**src/dom.js** (UI builder): `new DomUI({ onEnterVR, onEnterAR, onDesktop, onMode, onTheme, onReform, onSound,
onAutoReform })`, `.setSupport({vr, ar, reason})`, `.setState({mode, theme, sound, autoReform})`,
`.showLanding()`, `.showDesktop()`, `.hideAll()` (while in XR), `.toast(text)`. main.js only talks to the DOM
through this class.

## main.js (integrator)

Creates renderer/scene/camera, all modules, the XR session buttons (`immersive-vr` with requiredFeatures
`['local-floor']`, optionalFeatures `['hand-tracking', 'layers', 'bounded-floor']`; `immersive-ar` with
`['local-floor']` required, `['hand-tracking']` optional), the frame loop and test hooks. On session start:
`audio.init()`, hide the DOM overlay, set anchor from the first viewer pose, `setPassthrough(isAR)` on all
views, hud hint for the mode. On end: back to the landing page. Frame order: hands.update → menu.update →
sim.step(dt × timeScale) → route sim.events to audio/fx/hud → audio.setHand/update → views update → render.
Hit-stop: an explosion with count > 120 dips timeScale to 0.3 and eases back over 0.35 s.
Route `wall` events to `env.ripple` and `audio.glass`. Recenter: `sim.setAnchor(head-based anchor, head yaw)`.
Mode change: sim.setMode, hud.title, audio.ui('mode'), menu/DOM state. Settings (mode, theme, sound,
autoReform) persist in localStorage (try/catch). Theme change: every view's setTheme
with origin = blob centroid (or the poking finger), audio.setTheme, persisted in localStorage (try/catch).
`window.__ORB = { THREE, renderer, scene, camera, sim, hands, desktop, menu, hud, audio, fx, env, orbsView,
handsView, setMode, setTheme, reform, recenter, pause(bool), frame(n, dt=1/72) /* run n full frames
synchronously incl. render */, synth(i, poseParams|null) /* drive a synthetic hand */, stats }`.

## Quality bar

- 72 fps minimum on Quest 2 (frame budget 13.8 ms incl. compositor): keep draw calls ~20, no shadows, no
  post, no per-frame allocations, cheap shaders on full-screen surfaces (sky/floor), foveation on.
- Comfort: the world never moves the player; nothing explodes into the face (head sphere + explosion bias);
  no flashing full-screen strobes; sounds never clip.
- Juice: everything eases (no pops), colours glow, impacts tick, explosions boom with sparks + shockwave +
  flash + hit-stop, vacuum pops climb in pitch, the blob reforms gracefully, the theme change is a wave.
- Robust: hand tracking loss mid-hold releases gracefully; switching modes mid-action is safe; no NaNs ever
  (guard normalisations); desktop and XR share all code paths except input.
