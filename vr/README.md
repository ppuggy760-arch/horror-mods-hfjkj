# ORBHOLE

A hand-tracked VR toy for Meta Quest that runs in the browser. 300 glossy, glowing orbs float in **zero gravity**
inside a **big glass box** around you. The box is 2.6 × 2.4 × 2.6 m and stands on your floor. The orbs can never get
out: they clink off the glass and leave ripples of light on it. Your hands pass straight through.

Close your hand and it becomes a **black hole**: the orbs stream in, pack into a swirling ball in front of your palm
and follow your hand. **Snap your hand wide open** and they explode everywhere, with sparks, a shockwave, a boom and
a moment of slow motion. Then they drift, float back and form the blob again, ready for the next one.

It is built for the Quest Browser with hand tracking and no controllers. It also plays on any desktop or phone
browser with a mouse or a finger.

## How to play (hands)

| Gesture | What happens |
|---|---|
| **Close your hand** (fist or claw) | Black hole: the orbs pull in and pack into a ball in front of your palm |
| **Move** while closed | The ball comes with you |
| **Open slowly** | Let go. Move as you open to **throw** the ball |
| **Snap wide open** (fast) | **Explode**. Snapping both hands within a quarter second gives a bigger blast |
| **Open hand** | Poke, push and swat orbs with your fingers |
| **Menu** | Turn the **back of your left wrist** toward you and tap the glowing button with your right index finger. Poke the panel's buttons like a touch screen |

### Modes

- **Black Hole** (default): pull, carry, throw and explode. After a blast the orbs float for a few seconds, then
  spiral home. You can turn off **Auto-reform** in the menu to leave them floating until you pull them in or press
  **Reform**.
- **Sculpt**: the orbs act like floating clay. Push them with your fingers. Plunge your hand in and make a fist to
  grab a chunk, then move and rotate it. Pinch (thumb and index tip) to pull out strands. Nothing goes back on its
  own; **Reform** resets the blob.
- **Vacuum**: your closed hand is a vacuum nozzle. The orbs stream into your palm and pop, and the pitch rises with
  your combo. They keep coming back. Accent orbs are worth 5 points.

### Themes

There are 8 colour themes: Nebula, Lava, Toxic, Candy, Ocean, Midas, Pearl and Prism. A theme change sweeps over the
orbs as a colour wave starting from your fingertip. It also changes the sky, the glass, your hands and the ambient
chord.

### Mixed reality

On a Quest 3 / 3S, **Enter Mixed Reality** puts the glass box and the orbs in your room (passthrough).

## Desktop and phone

Press **Play on this screen**. The live scene behind the start page already responds to the mouse, so you can play
before you press anything.

| Mouse | |
|---|---|
| Move | your hand (a glass cursor ball) |
| Hold left button | close the hand: pull / grab / vacuum |
| Let go while moving | throw |
| Right-click or **Space** | snap: explode |
| Right or middle drag | look around |
| Wheel | hand nearer / further; **Ctrl + wheel** zooms |
| **Space** (held) in Sculpt | pinch |

| Touch | |
|---|---|
| One finger | a closed hand that follows your finger |
| Tap a second finger, or double-tap | explode |
| Two fingers | drag to look around, pinch to zoom |

| Keys | |
|---|---|
| **1 / 2 / 3** | Black Hole / Sculpt / Vacuum |
| **T** (Shift+T) | next (previous) theme |
| **R** | reform |
| **A** | auto-reform on/off |
| **M** | sound on/off |
| **C** | recenter the view |
| **F** | performance readout (fps, JS ms per stage, draw calls) |
| **H** or **?** | help |

Mode, theme, sound and auto-reform are remembered (in localStorage).

## Run it locally

There is no build step: it uses native ES modules, an import map and a vendored three.js. ES modules do not load from
`file://`, so serve the folder:

```sh
npm run serve          # = npx --yes http-server -c-1 -p 8080 .
# then open http://localhost:8080
```

WebXR needs **HTTPS**, except on `localhost`. To try it on a Quest from your computer, do one of these:

- Publish to GitHub Pages or any static HTTPS host. The repository root is the site, and `.nojekyll` is included.
- Use `adb reverse tcp:8080 tcp:8080` over USB (developer mode), then open `http://localhost:8080` in the Quest
  Browser.

## Quest setup tips

- Turn on hand tracking: **Settings → Movement tracking → Hand tracking**. Auto-switching between hands and
  controllers helps.
- **Put the controllers down** before you press Enter VR. Your hands are the controllers. If you do hold
  controllers, squeezing the trigger or grip closes the hand, and a quick release snaps.
- Stand or sit with about a metre of free space in front of you. The blob appears 45 cm in front of you, a little
  below your eyes. **Recenter** in the menu brings it (and the glass box) back in front of you.
- Avoid the system pinch: the Quest's palm-up pinch opens the system menu. ORBHOLE never needs it. Its own menu is
  the wrist button.
- Good light helps hand tracking. Very fast snaps are fine, because the game tolerates brief tracking dropouts.

## How it's built

```
index.html            landing page, desktop toolbar, import map
src/main.js           bootstrap, renderer, XR sessions, frame loop, event routing, settings, test hooks
src/config.js         shared constants: sizes, modes, themes, joint indices
src/sim.js            OrbSim: position-based dynamics for 300 orbs (typed arrays, spatial hash), all mode behaviour
src/hands.js          HandTracker: WebXR hand joints -> smoothed HandState + gestures (hold, snap, pinch, point)
src/desktop.js        DesktopInput: the mouse / touch virtual hand and the desktop camera
src/orbs-view.js      the orbs: instanced marble spheres + additive halos stretched into motion streaks
src/fx.js             sparks, shockwaves, flashes, vacuum pops, inflow motes (preallocated pools)
src/env.js            sky, floor, stars and dust, and the glass box with impact ripples
src/hands-view.js     glass hands, black-hole accretion disc / event horizon, vacuum funnel, cursor
src/audio.js          every sound synthesised with Web Audio (no audio files), HRTF spatialised
src/menu.js, hud.js   the in-VR poke menu + wrist button, floating hint / title / score text
src/dom.js, text.js   landing page + toolbar wiring; canvas text textures for the VR UI
```

Each frame runs in this order: hands → menu → sim (substepped, slowed by a hit-stop after big explosions) → sim
events to audio, effects and glass ripples → audio → views → render.

Rendering uses no post-processing. All glow comes from additive billboards, so it works in WebXR and stays cheap on
a Quest 2. A frame is about 7–14 draw calls and 100–130k triangles. Nothing allocates per frame.

Measured in headless Chromium on a desktop CPU, over a busy scenario with two hands pulling, snapping and then
vacuuming: about **0.3 ms of JS per frame**, of which the sim is ~0.26 ms; under 30 s of random two-hand abuse it
averages ~0.5 ms (p95 ~1 ms). Expect roughly 3–4× that on a Quest 2. Use `npm run check` or the **F** readout to
measure on your machine.

## Tests

```sh
npm install                      # dev only: Playwright and IWER (the game itself has no dependencies)
npm run check                    # everything below, ~2.5 min; exit code 0 only if all pass (--shots saves screenshots)
npm run test:sim                 # physics: capture, carry, snap, glass, sculpt, vacuum, reform, robustness, speed
npm run test:hands               # gestures on synthetic + mock-XR hands
node tools/iwer-check.mjs        # just the emulated-headset session (~1 min)
```

`npm run check` (`tools/check.mjs`) runs the two Node suites, then serves the folder and plays the real game in
headless Chromium (SwiftShader WebGL) through `window.__ORB`:

- **Scripted play** with synthetic hands that run the real gesture code: capture, carry, snap, hit-stop, glass
  ripples, float and auto-reform; the sculpt grab and release; vacuum combos and respawn; theme waves; poking the VR
  menu and the wrist button; a stand-in XR session (anchor in a yawed box, Recenter, passthrough, exit).
- **Desktop**: the real mouse (hold, move, right-click snap), keys, every toolbar control, settings across a reload.
- **Chaos**: 30 s of seeded random two-hand play in all three modes, with fast snaps, slow opens, pinches, points,
  tracking dropouts, teleports, irregular frame times and hitches, while modes, themes, Reform and the menu change.
- **Invariants on every frame** of all of the above: no NaN in the sim, hand states or colliders (and none in any
  view buffer or uniform), every live orb inside the glass box, at most 24 draw calls and 250k triangles.
- **Performance**: JS ms per stage (mean / p95 / max), heap growth after GC, render CPU and the live frame rate,
  written to `test-output/check-perf.json`.
- **A real WebXR session** (`tools/iwer-check.mjs`): Meta's [Immersive Web Emulation Runtime](https://github.com/meta-quest/immersive-web-emulation-runtime)
  emulates a Quest 3 with tracked hands. The test clicks **Enter VR** and checks local-floor + hand-tracking, the
  anchor from the real viewer pose, HandTracker reading 25 joints per hand through `XRFrame.fillPoses`, palm
  normals, IWER's captured Quest poses (open, fist, point, pinch, grip), a fist capture and snap, the wrist button
  and menu pokes with the real index fingertip, vacuum, Exit VR, and **Enter Mixed Reality** (alpha-blend
  passthrough). Playwright's fake clock steps the session at exactly 60 Hz, however slow the software GPU is.

Any console error or warning fails the run. `--only node,bh,chaos,iwer,…` runs some sections. Screenshots (with
`--shots`) and logs go to `test-output/`.

Test hooks: `window.__ORB = { renderer, scene, camera, sim, tracker, hands, desktop, menu, hud, audio, fx, env,
orbsView, handsView, setMode, setTheme, reform, recenter, pause(bool), frame(n, dt, {render}), synth(i, params),
stats, perf, xrTest }`.

## Credits and licence

- **three.js** r170, © 2010–2024 three.js authors, MIT licence: `vendor/LICENSE-three.txt`.
- Fonts: **Unbounded** and **Space Grotesk** from Google Fonts (SIL Open Font License). The game works without them.
- All sound is synthesised at runtime. All art (sky, glass, orbs, hands, icons) is procedural or original.
