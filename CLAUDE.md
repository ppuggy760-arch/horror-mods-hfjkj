# Scooter Mayhem — notes for Claude

A Happy Wheels–style ragdoll game: a jointed 2D human rides an electric scooter through 6 levels of
spikes, saw blades, mines, wrecking balls and crushers. Limbs can be torn off, there is blood, and
the run ends when the rider dies or comes off the scooter.

## Layout

- `index.html` — the whole game: HTML, CSS and one inline `<script>` (about 1,470 lines). No build step.
- `vendor/planck.min.js` — planck.js 1.4.2 (a JavaScript port of Box2D), MIT, see `vendor/LICENSE-planck.txt`.
- `assets/bg/*.jpg` — one photo panorama strip per theme; `assets/tex/*.jpg` — 512 px photo textures.
  All CC0 from Poly Haven, listed in `assets/CREDITS.md` (about 2.2 MB in total).
- `tools/level-check.mjs` — headless test that drives the real game and checks every level can be finished.
- `tools/make-assets.py` — rebuilds `assets/` from the Poly Haven originals (crop, resize, colour grade).
- Website files: `manifest.webmanifest`, `.nojekyll`, `assets/icon*.{svg,png}`, `assets/apple-touch-icon.png`,
  `assets/social.jpg` (see "Website" below).
- The only network request is Google Fonts (Bungee + Rubik); the game works without it. The photos are local
  files and load as plain `<img>`s, so `file://` works. If they are missing, everything falls back to drawn art.

Run it by opening `index.html` in a browser, or `npm run serve` and visit http://localhost:8080.

## Script sections (search for the `/* ---- name ---- */` headers in index.html)

| Section | What lives there |
|---|---|
| storage | `store` (localStorage, wrapped in try/catch), `S` settings: `gore`, `sound`, `best` times |
| audio | synthesised Web Audio: engine hum `eng`, one-shot `sfx(type)` (splat, crunch, thud, clang, boom, win) |
| themes | `THEMES`: per level, the photo background (`photo`), ground textures, grass, tints, and the old drawn-art colours used as a fallback |
| photos | `IMG` (loaded images), `loadImg`, `needBg(theme)` (backgrounds load on demand), `pat(name, tileMetres)` (cached world-scaled patterns) |
| level building | `Terrain()` builder and the `LEVELS` array |
| game state | `buildLevel(idx)`, `groundY(x)`, `groundAngle(x)`, the global `G` for the current run |
| hazards | `makeHazard(spec)`: spikes, mine, saw, crate, ball (wrecking ball), crusher |
| scooter + rider | `makeScooter`, `makeRider`, `ik` (2-bone IK used only to pose the rider at spawn) |
| contacts | `onBegin` (mines), `onPostSolve` (impacts, saws, spikes) |
| gore | `applyHit`, `sawHit`, `impale`, `sever`, `kill`, `explode`, blood `spray`, wounds, splats |
| simulation | `control()` (motor, lean, assists, pose motors), `physStep()`, `updateFx(dt)` |
| camera + render | canvas drawing: background, terrain, hazards, scooter, rider (`drawPart`), particles; see "Rendering" below |
| UI | menu, HUD, result card, keyboard and touch pads |
| loop | `requestAnimationFrame` loop with a fixed physics step, plus the `window.__SM` test hooks |

## Physics conventions

- Units are metres, kilograms, seconds. **y points up** in the world. The canvas transform flips it
  (`worldXf`), so draw in world coordinates; text needs a local `scale(1, -1)`.
- Fixed step `DT = 1/120`, gravity −9.8. Box2D/planck callbacks run while the world is locked, so
  contact handlers only record things (`G.hits`, `G.queue`); joints and bodies are created or destroyed
  after `world.step` in `physStep()`.
- The rider and scooter all use `filterGroupIndex: -1`, so they never collide with each other
  (and loose limbs never hit the scooter). Everything else collides normally.
- Body `userData.kind` identifies things in contacts: `ground`, `part`, `frame`, `wheel`, `spike`,
  `mine`, `saw`, `crate`, `ball`, `crusher`.

### Scooter
Frame body (deck + stem, ~10 kg) and two wheels (radius `WR = 0.2`) on `WheelJoint`s (16 Hz suspension).
The rear wheel motor drives it: gas = −72 rad/s at 44 N·m (≈14 m/s top speed).

### Rider (~53 kg, 13 bodies)
`pelvis`, `chest`, `head`, arms `uaF/faF` + `uaN/faN` (upper/fore, F = far side, N = near side),
legs `thF/shF/ftF` + `thN/shN/ftN` (thigh, shin, foot). Each limb body's local x axis runs from the
joint nearer the torso to the far end; torso bodies point upward.

- 12 `RevoluteJoint`s with anatomical limits. Each has a **pose motor**: target angle `J.t0` (the spawn
  pose) plus `J.lean × G.lean`, driven in `control()`. `setLimp(J)` turns a joint into a floppy ragdoll joint.
- Attachments to the scooter (`G.att`): hands are pinned to the handlebar grip (revolute, breaks over 5,200 N),
  feet are welded to the deck (breaks over 9,000 N).
- `connected()` checks whether the chest still links to the scooter through intact joints. If not, the
  rider has bailed.

### Riding assists (these make "hold gas" playable on a phone)
In `control()`, only when no lean button is held:
- on the ground, a torque pulls the frame toward the ground slope;
- in the air, a weaker torque levels it out;
- anti-wheelie: motor torque is cut when the nose is more than 0.2 rad above the slope.
Leaning applies ±240 N·m to the frame and ±60 N·m to the chest, capped at 4.2 rad/s, so flips still work.
If you change masses, wheel positions or the motor, re-run `npm run check` — the rider is tall and the
scooter is short, so it flips backwards easily without these.

## Rendering

- **Background** (`drawBackground`): a 360° panorama strip (40° above to 30° below the horizon, horizon at
  57.1% of its height) tiled sideways and scrolled at 4.5% of camera speed. Above it, a gradient from
  `photo.zen` to `photo.top`; below it, the bottom of the photo mirrored and darkened (seen in pits and
  jumps). `photo.off` (0–1) picks which part of the panorama shows at the start. The horizon barely moves
  with the camera because the scenery is far away. `drawBackgroundVec` is the old drawn version, the fallback.
- **Terrain** (`drawTerrain`): the `body` texture fills the ground, then 4 offset layers of shade darken it with
  depth. Walkable segments (not pit walls) get a `band`-metre top layer of `topTex`, a rim light and optional
  grass `blades`. `gtint` colour-grades the ground to match a dark photo. `drawTerrainVec` is the fallback.
- **Patterns**: `pat(name, tile)` returns a `CanvasPattern` scaled so one image covers `tile` metres, or `null`
  until the image has loaded. Always give a colour fallback: `ctx.fillStyle = pat('planks', 0.8) || '#a86b32'`.
  Patterns are anchored to the current transform, so a texture filled after `rotate()` turns with the body.
- **Rider** (`drawUA`, `drawFA`, `drawTH`, `drawSH`, `drawFoot`, `drawPelvis`, `drawChest`, `drawHead`): an original
  character, not a copy of any existing game's. Each draws in its body's local frame and must leave its
  outline as the current path, because `drawPart` clips wounds to it. Shading uses `cylG(upLocal(), …)`:
  `upLocal()` gives world-up in local coordinates, so a tumbling body stays lit from above. `PAL` is the
  near-side palette; `PALF` is the same colours darkened for far-side limbs.
- **Scooter**: `drawWheel` (tyre tread, alloy spokes, front disc or rear hub motor), `drawScooter`, `drawShadow`
  (contact shadow) and `drawBeam` (additive headlight cone on themes with `beam`). Dust (`fx` type `dust`, theme
  `dust` colour) comes off the rear wheel under gas.
- Headless software rendering takes about 15 ms per frame at 844×390 @2×, mostly the background photo and grass;
  real GPUs are far faster. Keep full-screen layers few (no extra clip-and-stroke passes over the terrain).

## Website (GitHub Pages)

- Live at https://ppuggy760-arch.github.io/horror-mods-hfjkj/, served by GitHub Pages straight from the root of
  `main` (no build, no workflow). `.nojekyll` makes Pages serve every file as is. Pushing to `main` redeploys.
- `<head>` has the description, Open Graph/Twitter tags for link previews, icons and the web app manifest. The
  `og:url` and `og:image` URLs are absolute: update them if the repository or account name changes.
- `assets/icon.svg` is the source icon; the PNGs (32, 192, 512, 180 apple-touch, 512 maskable with a safe margin)
  are rendered from it. `assets/social.jpg` (1200×630) is the link preview: a real frame of level 2 with the title.
- `manifest.webmanifest` lets phones install the game (fullscreen, landscape). Opening `index.html` from `file://`
  logs a harmless console error for the manifest.
- Pits (`Terrain().pit`, kept in `G.pits`) get a dark far wall in `drawTerrain`, so they read as holes, not windows
  onto the background photo.

## Gore and damage

- `onPostSolve` turns each contact impulse into `dv = impulse / part mass` (m/s).
- `applyHit`: blood when `dv > 0.55 × tough`; damage `(dv − tough) × dmg` off `hp`.
  Head, chest and pelvis are `vital` (death at 0 hp); arms and legs are cut off at 0 hp.
  A head hit over 17 m/s (or a crusher over 11) takes the head off.
- A vital part hitting something over 4.5 m/s, or an upper arm/thigh over 9 m/s, throws the rider off.
- Joints also tear if their reaction force passes `J.breakF` (newtons, set in `makeRider`).
- `sawHit` cuts the touched part off at its parent joint (chest/pelvis: cut in half). `impale` welds
  the part to the spikes. `explode` pushes everything within 4.2 m and damages parts within 2.6 m.
- `sever(part)` destroys the joint, leaves stumps on both pieces and adds a bleeding emitter.
- `S.gore === false` turns off blood, wounds and dismemberment; riders still die.
- Particle caps: 1,400 blood drops, 650 splats. Keep them if you add effects; phones need them.

## How a run ends (`physStep`)

`kill(cause)` → dead, result shown 2 s later. Not connected → bailed, result after 2.4 s. Lying on the
ground for 1.2 s (`crash`) or holding gas without moving for 3.5 s (`stuck`) releases the rider.
Falling below y = −28 → `fall`. Win when the chest passes `G.finishX`. Death messages are in `CAUSES`.

## Making levels

Each entry in `LEVELS` is `{ name, blurb, theme, build(t, h) }`; `build` returns the finish line x.
The terrain starts at x = −14, y = 0 and the rider spawns at x = 0. `t.x` / `t.y` are the current end.

Terrain (chainable): `flat(len)`, `slope(len, dy)`, `hills(len, amp, count)`, `kicker(len, height)`
(a launch ramp ending in a drop), `pit(width, depth)` (sets `t.last = {x0, x1, y}`),
`table(up, h, top, down)`. `end()` is added automatically.

Hazards: `h.spikes(t.last)` or `h.spikes({x0, x1})` (on the ground), `h.mine(x)`, `h.mines(t.last)`,
`h.saw({x, y | abs, r, ay, period, phase})` (`y` = height above ground, `ay` = up/down swing, 0 = static),
`h.crate(x, y)`, `h.ball({x, h, len, r, amp, phase})` (wrecking ball: anchor height, chain length,
swing in radians), `h.crusher({x, w, hh, period, phase})`.

Rules of thumb that came out of testing:
- `kicker(3, 0.9–1.0)` clears a 5 m pit at about 10 m/s. The Gauntlet's 10 m pit needs
  `kicker(4.2, 1.6)` after a long downhill.
- Keep hills gentle: `len / count ≥ 8` and `amp ≤ 0.7`, or bumps launch the rider into backflips.
- Players stop to time moving hazards, so leave 12+ m of flat or downhill after one before any jump,
  and space moving hazards 8+ m apart so there is a safe place to wait between them.
- Crates must stay light (3 kg) and sit on flat ground, or they get pushed up slopes and block the scooter.

## Testing

`window.__SM` exposes: `start(i)`, `step(n)` (advance n physics steps), `IN` (set `gas`, `brake`,
`back`, `fwd` to 1/0), `G` (current run), `world`, `cam`, `setZoom(m)`, `render()`, `menu()`,
`LEVELS`, `groundY(x)`.

```
npm install
npx playwright install chromium     # once
npm run check        # ~5 s: gas-only and geometry runs for every level
npm run check:full   # a few minutes: also finds a working timing for every saw, ball and crusher
```
Use `--levels 2,4` to check some levels and `--shots` to save screenshots to `test-output/`.
Background photos load on demand, so a screenshot taken right after `start(i)` may still show the drawn
fallback; wait a moment first.
Run `npm run check` after any change to physics, terrain or hazards, and `check:full` after changing
moving hazards. A level that fails `geometry` cannot be finished by anyone.

## Style

- Plain browser JavaScript in one block-scoped script, no frameworks, no build. Keep it that way so the
  game still runs by opening the file.
- Mobile first: touch pads are the main controls, the canvas is capped at 2× device pixel ratio, and
  layouts must work from a 360 px wide portrait phone up to desktop.
- Colours: asphalt `#14161b`, hazard yellow `#ffd21f`, blood red `#d3121f`; fonts Bungee and Rubik.
- New photos must be CC0 or similarly free (Poly Haven is the source so far). Add them to
  `tools/make-assets.py` and `assets/CREDITS.md`, keep backgrounds around 250 KB and textures 512 px.
