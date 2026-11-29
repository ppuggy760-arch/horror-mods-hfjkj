# ORBHOLE

**Your hand is a black hole.** A hand-tracked VR toy for Meta Quest that runs in the browser: 300 glossy, glowing
orbs float in zero gravity inside a big glass box around you. Close your hand and they stream into a swirling ball in
front of your palm. Carry it around, then snap your hand wide open and blow them everywhere, with sparks, a shockwave,
a boom and a moment of slow motion. They drift, clink off the glass, then float home and form the blob again, ready
for the next one.

### ▶ Play: <https://ppuggy760-arch.github.io/horror-mods-hfjkj/vr/>

On a **Meta Quest**, open that link in the Quest Browser and press **Enter VR** (or **Enter Mixed Reality** on a
Quest 3 / 3S to play in your own room). There is nothing to install. On a **computer or phone**, press **Play on this
screen** and use the mouse or a finger.

![ORBHOLE: a ball of orbs exploding out of a glass hand](assets/social.jpg)

---

## How to play (hands)

Put the controllers down: your hands are the controllers.

| Gesture | What happens |
|---|---|
| **Close your hand** (a fist or a claw) | Black hole: the orbs stream in and pack into a ball in front of your palm. A tighter fist pulls harder |
| **Move** while closed | The ball comes with you |
| **Snap wide open** (fast) | **Explode**. Snap both hands within a quarter of a second for a bigger blast |
| **Open slowly** | Let go. Move as you open to **throw** the ball |
| **Open hand** | Poke, push and swat orbs with your fingers |
| **Pinch** (thumb + index, in Sculpt) | Pull out strands |
| **Menu** | Look at the **back of your left wrist** like a watch and tap the glowing button with your right index finger |

The first time you play, a short tutorial walks you through it: make a fist near the orbs, hold the full ball, then
snap. Tracking that drops for a moment (a fast snap, a hand hidden behind the other) does not drop the ball.

### Modes

- **Black Hole** (the default): pull, carry, throw and explode. After a blast the orbs drift for a few seconds, then
  spiral home. Turn **Auto-reform** off in the menu to leave them floating until you pull them in or press **Reform**.
- **Sculpt**: the orbs act like floating clay. Push them with your fingers. Plunge your hand in and make a fist to
  grab a chunk, then move and turn it. Pinch to pull out strands. Nothing goes back on its own; **Reform** resets it.
- **Vacuum**: your closed hand is a vacuum nozzle. The orbs stream into your palm and pop, and the pitch climbs with
  your combo. They keep coming back. Accent orbs are worth 5 points.

### Themes

Eight colour themes: **Nebula**, **Lava**, **Toxic**, **Candy**, **Ocean**, **Midas**, **Pearl** and **Prism**. A
theme change sweeps over the orbs as a colour wave starting from your fingertip, and changes the sky, the glass, your
hands and the ambient chord with it.

### The menu

Tap the wrist button to open a glass panel in front of you, then poke its buttons like a touch screen:

- the three **modes** and the eight **themes**;
- **Sound** and **Auto-reform** on/off, **Reform** (call the blob home now) and **Recenter** (bring the blob and the
  glass box back in front of you);
- **Exit**, which asks for a second tap so you never leave by accident.

With controllers, **X / Y** or **A / B** opens and closes the menu.

### Mixed reality

On a Quest 3 / 3S, **Enter Mixed Reality** puts the glass box and the orbs in your room (passthrough). The sky and
the floor go away, and your real hands show in front of the orbs.

## On a computer or phone

Press **Play on this screen**. The live scene behind the start page already follows the mouse, so you can play before
you press anything.

| Mouse | |
|---|---|
| Move | your hand (a glass cursor ball) |
| Hold the left button | close the hand: pull / grab / vacuum |
| Let go while moving | throw |
| Right-click or **Space** | snap: explode |
| Right or middle drag | look around |
| Wheel | hand nearer / further; **Ctrl + wheel** (or a trackpad pinch) zooms |
| **Space** held, in Sculpt | pinch |

| Touch | |
|---|---|
| One finger | a closed hand that follows your finger (held just above it, so you can see the ball) |
| **BOOM** button, a second finger or a double tap | explode |
| Two fingers | drag to look around, pinch to zoom |

| Keys | |
|---|---|
| **1 / 2 / 3** | Black Hole / Sculpt / Vacuum |
| **T** (**Shift + T**) | next (previous) theme |
| **R** | reform |
| **A** | auto-reform on/off |
| **M** | sound on/off |
| **C** | recenter the view |
| **F** | performance readout (fps, JS ms per stage, draw calls) |
| **H** or **?** | help |

Mode, theme, sound and auto-reform are remembered on this device.

## Quest setup tips

- Turn on hand tracking: **Settings → Movement tracking → Hand tracking**. Auto-switching between hands and
  controllers helps. If the game sees no hands it says so in the headset.
- Put the controllers down **before** you press Enter VR. If you do play with controllers, squeeze the trigger or grip
  to close the hand and let go fast to explode.
- Stand or sit with about a metre of free space in front of you. The blob appears 45 cm in front of you, a little
  below your eyes. If it ends up somewhere awkward, use **Recenter** in the menu, or hold the Meta button to recenter
  the headset (the blob follows).
- Don't use the palm-up pinch: on Quest it opens the system menu. ORBHOLE never needs it; its menu is the wrist
  button.
- Good, even light helps hand tracking.
- Taking the headset off or opening the system menu pauses the game and its sound.
- It runs at 90 Hz on a Quest 3 / 3S and 72 Hz on a Quest 2. If a headset struggles, the game quietly lowers its
  rendering cost (stronger foveation first).

---

## For developers

Plain ES modules, an import map and a vendored three.js (r170): no build step and no runtime dependencies. The game
is the folder itself. Notes for working on the code (module contracts, frame order, tuning constants, rendering
rules, gotchas) are in [CLAUDE.md](CLAUDE.md).

### Run it locally

```sh
npm install        # dev only: Playwright and IWER for the tests (the game itself has no dependencies)
npm run serve      # = npx --yes http-server -c-1 -p 8080 .
# then open http://localhost:8080
```

ES modules don't load from `file://`, so always serve the folder. WebXR needs **HTTPS**, except on `localhost`. To
try a local copy on a Quest, connect it over USB (developer mode), run `adb reverse tcp:8080 tcp:8080` and open
`http://localhost:8080` in the Quest Browser.

### Deploying

The live site is a subfolder of a GitHub Pages site (`/horror-mods-hfjkj/vr/`). Every path in the game is
relative, and the web app manifest uses `"./"` for its id, start URL and scope, so the folder works from any
subfolder of any static HTTPS host. Copy `index.html`, `manifest.webmanifest`, `assets/`, `src/` and `vendor/`
(`.nojekyll` belongs at the root of the Pages site). The link-preview tags in `index.html` (`og:url`, `og:image`,
`twitter:image`, canonical) are absolute URLs: update them if the address changes. `assets/social.jpg` (1200×630)
is a real frame of the game, about 0.2 s after a snap.

### How it's built

```
index.html            landing page, desktop toolbar, import map, link-preview tags
src/main.js           bootstrap, renderer, XR sessions, frame loop, event routing, onboarding, settings, test hooks
src/config.js         shared constants: orb count and size, the glass box, anchor, modes, themes, joint indices
src/sim.js            OrbSim: position-based dynamics for 300 orbs (typed arrays, spatial hash), all mode behaviour
src/hands.js          HandTracker: WebXR hand joints -> smoothed HandState + gestures (hold, snap, pinch, point)
src/desktop.js        DesktopInput: the mouse / touch virtual hand and the desktop camera
src/orbs-view.js      the orbs: instanced marble spheres + additive halos stretched into motion streaks
src/fx.js             sparks, shockwaves, flashes, vacuum pops, inflow motes (preallocated pools)
src/env.js            sky, floor, stars and dust, and the glass box with impact ripples
src/sky-bake.js       the nebula sky texture, baked in a Worker (or on the main thread in small slices)
src/hands-view.js     glass hands, accretion disc / event horizon, vacuum funnel, cursor, MR hand occluder
src/audio.js          every sound synthesised with Web Audio (no audio files), HRTF spatialised
src/menu.js, hud.js   the in-VR poke menu + wrist button; floating hint / title / score text
src/dom.js, text.js   landing page + toolbar wiring; canvas text textures for the VR UI
```

Each frame runs in this order: hands → menu → sim (substepped, slowed by a hit-stop after big explosions) → sim
events to audio, effects and glass ripples → audio → views → render. There is no post-processing: all glow is
additive billboards, which works in WebXR and is cheap on a Quest 2. A frame is 7–18 draw calls and about 130k
triangles. In steady play the game's own per-frame code reuses preallocated buffers; only three.js's renderer and the
browser's WebXR pose objects allocate.

Measured in headless Chromium on a desktop CPU over a busy scenario (two hands pulling, snapping, then vacuuming):
about **0.3 ms of JS per frame**, of which the sim is about 0.25 ms; 30 s of random two-hand abuse averages about
0.45 ms (p95 about 1 ms). Expect 3–4× that on a Quest 2. In XR a quality governor watches for missed frames and steps
down foveation, then the frame rate, then the framebuffer scale. Press **F** to see the numbers on your machine.

### Tests

```sh
npm run check                    # everything below, ~2.5 min; exit code 0 only if all pass
node tools/check.mjs --shots     # ... and save screenshots to test-output/
node tools/check.mjs --only bh,iwer   # some sections: node,landing,bh,sculpt,vac,theme,menu,xr,desk,robust,chaos,perf,iwer
npm run test:sim                 # physics: capture, carry, snap, throw, glass, sculpt, vacuum, reform, robustness, speed
npm run test:hands               # gestures on synthetic + mock-XR hands
node tools/iwer-check.mjs        # just the emulated-headset session (~1 min)
```

`npm run check` (`tools/check.mjs`) runs the two Node suites, then serves the folder and plays the real game in
headless Chromium (SwiftShader WebGL) through `window.__ORB`:

- **Scripted play** with synthetic hands that run the real gesture code: capture, carry, snap, hit-stop, glass
  ripples, float and auto-reform; the sculpt grab and release; vacuum combos and respawn; theme waves; poking the VR
  menu and the wrist button; a stand-in XR session (anchoring, Recenter, passthrough, the first-session tutorial,
  hidden sessions, reference-space resets, exit).
- **Desktop**: the real mouse (hold, move, right-click snap), keys, every toolbar control, settings across a reload.
- **Chaos**: 30 s of seeded random two-hand play in all three modes, with fast snaps, slow opens, pinches, points,
  tracking dropouts, teleports, irregular frame times and hitches, while modes, themes, Reform and the menu change.
- **Invariants on every frame**: no NaN in the sim, hand states or colliders (and none in any view buffer or uniform),
  every live orb inside the glass box, at most 24 draw calls and 250k triangles.
- **Performance**: JS ms per stage (mean / p95 / max), heap growth after GC, render CPU and the live frame rate,
  written to `test-output/check-perf.json`.
- **A real WebXR session** (`tools/iwer-check.mjs`): Meta's
  [Immersive Web Emulation Runtime](https://github.com/meta-quest/immersive-web-emulation-runtime) emulates a Quest 3
  with tracked hands. The test clicks **Enter VR** and checks the session features, the 90 Hz request, the anchor
  from the real viewer pose, 25 joints per hand through `XRFrame.fillPoses`, palm normals, IWER's captured Quest poses,
  a fist capture and snap, the tutorial, the wrist button and menu pokes with the real index fingertip, vacuum, the
  quality governor, Exit, and **Enter Mixed Reality** (alpha-blend passthrough).

Any console error or warning fails the run. Visual and focused harnesses for single modules live in `tools/dev/`
(see CLAUDE.md).

## Credits and licence

- **three.js** r170, © 2010–2024 three.js authors, MIT licence: `vendor/LICENSE-three.txt`.
- Fonts: **Unbounded** and **Space Grotesk** from Google Fonts (SIL Open Font License). The game works without them.
- All sound is synthesised at runtime. All art (sky, glass, orbs, hands, icons) is procedural or original.
