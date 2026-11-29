# Scooter Mayhem — notes for Claude

A Happy Wheels–style ragdoll game: a jointed 2D human rides an electric scooter through 7 levels of
spikes, saw blades, mines, wrecking balls and crushers. Limbs can be torn off, there is blood, and
the run ends when the rider dies or comes off the scooter. Players can also build, save and share their own
levels in the Level Maker, with blocks, weapons, lasers, drawn ground, their own pictures and people (NPCs). Sandbox
mode has no finish: ride or walk any map, get on and off the scooter, add people and fight them with swords. Every
sound is a real CC0 recording.

## Layout

`vr/` is a separate game, ORBHOLE (hand-tracked WebXR, three.js, served at `/vr/`). It has its own
`vr/CLAUDE.md`, `package.json` and tests; nothing below applies to it, and it shares no code with Scooter Mayhem.

- `index.html` — the whole game: HTML, CSS and one inline `<script>` (about 3,100 lines). No build step.
- `vendor/planck.min.js` — planck.js 1.4.2 (a JavaScript port of Box2D), MIT, see `vendor/LICENSE-planck.txt`.
- `assets/bg/*.jpg` — one photo panorama strip per theme; `assets/tex/*.jpg` — 512 px photo textures.
  All CC0 from Poly Haven, listed in `assets/CREDITS.md` (about 2.5 MB in total).
- `tools/level-check.mjs` — headless test that drives the real game and checks every level can be finished.
- `tools/maker-check.mjs` — headless test of the Level Maker, every kind of free object, people and sandbox mode
  (`npm run check:maker`).
- `tools/make-assets.py` — rebuilds `assets/` from the Poly Haven originals (crop, resize, colour grade).
- `assets/sfx.js` — every sound, as data URLs in `window.SM_SFX` (about 800 KB), built by `tools/make-sounds.py` from
  CC0 Freesound recordings (cut, trimmed to the hit, faded, levelled; one-shots as 64 kbit/s MP3, loops as WAV so they
  wrap without a click). Edit the tables in that script, not the JS. Credits in `assets/CREDITS.md`.
- Website files: `manifest.webmanifest`, `.nojekyll`, `assets/icon*.{svg,png}`, `assets/apple-touch-icon.png`,
  `assets/social.jpg` (see "Website" below).
- The only network request is Google Fonts (Bungee + Rubik); the game works without it. The photos are local
  files and load as plain `<img>`s and the sounds as a `<script>` (not `fetch`), so `file://` works. If they are
  missing, everything falls back to drawn art and synthesised sounds.

Run it by opening `index.html` in a browser, or `npm run serve` and visit http://localhost:8080.

## Script sections (search for the `/* ---- name ---- */` headers in index.html)

| Section | What lives there |
|---|---|
| storage | `store` (localStorage, wrapped in try/catch), `S` settings: `gore`, `sound`, `best` times |
| audio | recorded sounds: `sfx(type, vol, pan)`, `sfxAt(type, x, y, vol)` (quieter with distance from the camera, panned), loops (engine, roll, saw, hum) driven by `audioTick(dt)` every frame; `synthSfx` and the oscillator `eng` are the fallback until `assets/sfx.js` has loaded. See "Sound" below |
| themes | `THEMES`: per level, the photo background (`photo`), ground textures, grass, tints, and the old drawn-art colours used as a fallback |
| photos | `IMG` (loaded images), `loadImg`, `needBg(theme)` (backgrounds load on demand), `pat(name, tileMetres)` (cached world-scaled patterns) |
| level building | `Terrain()` builder and the `LEVELS` array |
| game state | `buildLevel(idx)`, `groundY(x)`, `groundAngle(x)`, the global `G` for the current run |
| hazards | `makeHazard(spec)`: spikes, mine, saw, crate, ball (wrecking ball), crusher |
| scooter + rider | `makeScooter`, `makeRider`, `ik` (2-bone IK used only to pose the rider at spawn) |
| people | everyone as a "person": `JDEF`, `makePerson` (someone on foot), `riderPerson`, `setPlayer`, `walkerControl`, `npcThink`, swords (`giveSword`, `swordHit`), and sandbox mode (`SANDBOX`, `hopOff`, `hopOn`, `spawnNPC`, `sandboxStep`, `respawn`, `sbButtons`) |
| contacts | `onBegin` (mines), `onPreSolve` (the scooter rolls over people who are down; swords pass through scooters), `onPostSolve` (impacts, saws, spikes, swords) |
| gore | `applyHit`, `sawHit`, `impale`, `sever`, `kill`, `explode`, blood `spray`, wounds, splats |
| simulation | `control()` (motor, lean, assists, pose motors), `physStep()`, `updateFx(dt)` |
| objects | Level Maker things placed freely: `MATS`, `DECO`, `makeObject`, weapons (`objFire`, `spearHit`), `tntBoom`, lasers (`laserCast`, `laserBurn`, `laserUpdate`, `turretUpdate`, `boltHit`), `floorY`, `surfAngle`, and their drawing (`drawLaser`, `beamLine`) |
| camera + render | canvas drawing: background, terrain, hazards, scooter, rider (`drawPart`), particles; see "Rendering" below |
| UI | menu, HUD, result card, keyboard and touch pads |
| level maker | `PIECES`, `HAZ`, `cleanLevel`, `customDef`, the editor state `ED`, dialogs, My levels, share links, editor pointer handling, `drawEditor` |
| loop | `requestAnimationFrame` loop with a fixed physics step, plus the `window.__SM` test hooks |

## Physics conventions

- Units are metres, kilograms, seconds. **y points up** in the world. The canvas transform flips it
  (`worldXf`), so draw in world coordinates; text needs a local `scale(1, -1)`.
- Fixed step `DT = 1/120`, gravity −9.8. Box2D/planck callbacks run while the world is locked, so
  contact handlers only record things (`G.hits`, `G.queue`); joints and bodies are created or destroyed
  after `world.step` in `physStep()`.
- The rider and scooter all use `filterGroupIndex: -1`, so they never collide with each other
  (and loose limbs never hit the scooter). Each NPC has its own negative group (−2, −3, …), so people collide
  with each other and with the scooter but not with themselves. A sword shares its owner's group.
  Everything else collides normally.
- Body `userData.kind` identifies things in contacts: `ground`, `part`, `frame`, `wheel`, `spike`,
  `mine`, `saw`, `crate`, `ball`, `crusher`, and from the Level Maker `block` (blocks and weapon bases),
  `line` (drawn ground), `shot` (cannonball), `spear`, `tnt`, `laser` (beam emitters: sensors, never solid), and `sword`.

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

## Level Maker

- A custom level is plain data: `{ v: 2, name, theme, track: [{ k, l, h, n, s }], haz: [{ k, x, ... }], obj: [...], fin, bg, imgs }`.
  Track pieces (`PIECES`): `flat`, `up`, `down` (`l` length, `h` height), `hills` (`n` bumps), `ramp` (a kicker),
  `gap` (a pit, `s: 1` for spikes). Hazards (`HAZ`): `spikes` (`w`), `mine`, `saw` (`y` height above ground, `r`,
  `a` up/down travel, `p` cycle, `o` phase), `crate` (`n` stack level), `ball` (`a` swing, `o` phase), `crusher`
  (`p`, `o`). Each prop is `[key, label, min, max, step, unit]`; the editor's sliders come straight from them.
- `customDef(lv)` turns the data into a `LEVELS`-style entry using the same `Terrain()` builder and `h.*` helpers.
  The track starts after a fixed 16 m run-up (x = −14 to 2), so piece *i* starts at `pieceStart(i)`. The finish
  defaults to the end of the track. `buildLevel(-1)` builds `CUSTOM`; `G.idx === -1` means a custom run.
- `def.ranges` holds each piece's x range (for tapping) and `def.hazBase` the number of spike-pit hazards that
  come first in `G.haz`, so `G.haz[def.hazBase + i]` is the live hazard for `lv.haz[i]`.
- Hazards and objects have absolute positions. Inserting, resizing or deleting a piece shifts every hazard, object
  and the finish after it (`shiftAfter`), so they stay on the same bit of track.
- **Untrusted input:** share links (`#lvl=` + base64url JSON) and localStorage go through `cleanLevel()`, which
  keeps only known piece, hazard and object kinds (own properties only), clamps every number to its slider range,
  caps sizes (see Limits below), limits the name to 32 characters and sign text to 24. Level names are only ever shown
  with `textContent`, never `innerHTML`.
- Editor state `ED`: the level being edited, the selection (`{ t: 'p' | 'h' | 'o' | 'f', i }`: piece, hazard, object, finish), the toolbar `tab`, `drawMode` and the `stroke` being drawn, the undo history (JSON
  snapshots; `edChange(key)` before every change, one snapshot per drag or slider gesture), `dirty` (rebuild on
  the next frame) and `changed` (unsaved, so leaving asks first via `guardLeave`). `state === 'edit'` stops the
  physics; the loop rebuilds the level when `ED.dirty` and `render()` adds `drawEditor()`.
- Saved levels: localStorage key `scootmayhem.mine` (newest first, up to 60). Dialogs are in-page (`dialog()`),
  because native `alert`/`confirm` are blocked in some places the game runs.
- Test hooks: `__SM.ed` has `open(lv)`, `lvl`, `sel`, `code(lv)`, `decode(code)`, `newLevel()`, `setCustom(lv)`
  (then `start(-1)`), `toScreen(x, y)` and `anchor(i)`. `npm run check` also rides the example level that a new
  custom level starts from, so keep it finishable. Run `npm run check:maker` after changing the editor or objects.

### Free objects (`lv.obj`, the "objects" section)
- Kinds (`OBJ` in the editor, `makeObject` in the game): `box`, `circle`, `wedge` (blocks: `w`/`h`/`r`, `a` angle in
  degrees, `m` material from `MATS`, `f` 1 = static, `fl` mirrors a wedge), `cannon` and `spear` (`a` aim, `p` seconds
  between shots, `v` speed, `o` timing; a static base of kind `block`), `tnt`, `fspk` (spike strip: `w`, `a`; same
  `spike` kind as track spikes, so impaling works), `line` (`pts`, a static chain of kind `line`), `deco` (`d` from
  `DECO`, `s` scale, `a`, `fl`, `ly` layer 0/1/2, `t` text for the text sign) and `pic` (`i` image id, `s` width, `a`, `ly`).
  Blocks, weapons and tnt have their centre at (x, y); deco has its bottom centre there.
- Weapons fire on the beat `floor(T / p − o)` and only when the rider is within 45 m. Cannonballs (30 kg) hurt
  through the normal impact damage (cause `cannon`). Spears weld into the part they hit (`spearHit`, cause `spear`);
  a spear that hits the ground, drawn ground or a fixed block sticks and becomes a sensor, so it is never a wall.
- `tnt` goes off when touched by the rider, scooter, a projectile or a moving hazard, or on an impulse over 40;
  `explode(h, cause)` then sets off other barrels within 3.5 m on the next step.
- `G.solids` is true when a level has blocks or drawn ground. Only then does `control()` take the slope from the
  wheel contact normals (`surfAngle`) and the crash check use a downward ray (`floorY`); built-in levels never set
  it, so their physics is unchanged (keep it that way: `npm run check` numbers must not move).
- Render layers: `drawDecor(0)` behind the ground, terrain, `drawLines`, `drawDecor(1)`, hazards, `drawObjects`,
  the rider, particles, `drawDecor(2)`. On dark themes decorations are dimmed with `ctx.filter`.
- The player's own pictures: uploaded files are shrunk in the browser (backgrounds to 2048 px, stickers to 720 px,
  WebP where supported) and kept as data URLs in `lv.imgs` (up to 5 MB per level), with `lv.bg` naming the
  background. `cleanLevel(o, allowImgs)` only accepts `data:image/png|jpeg|webp;base64` from localStorage, never from
  a link; `lvlCode()` leaves pictures out. Undo snapshots skip `imgs`. If localStorage is full, Save says so.
- `npc` (a person): `u` outfit 1–5 (`OUTFITS`: Office, Builder, Hoodie, Punk, Sporty; 0 is the player), `b` behaviour
  (`BEHAVIOURS`: `stand`, `wander`, `chase`, `flee`), `w` 1 = sword, `dir` ±1 facing; (x, y) is where the feet stand.
  `makeObject` builds it with `makePerson`; it is drawn with the people, not by `drawObjects`.
- Lasers: `laser` (beam: `a` aim, `l` range, `p` blink period, 0 = always on, on for 60% of it, `o` timing), `lspin` (`l`,
  `v` degrees per second, `a` start angle), `lturret` (`r` range, `p` seconds between shots, `v` bolt speed); all have `c`
  colour 0–3 (`LASER_COL`). The Lasers tab adds a beam on a post at chest height, a gate (a beam pointing up from the
  ground, blinking), a spinner and a turret. Beams are ray casts every physics step (`laserCast`), not bodies: they stop
  at the first solid fixture (sensors, the scooter and body parts don't stop them), cut every part they cross on the
  way (`laserBurn`: like a saw, the part comes off at its joint; cause `laser`), spark on the scooter, and set off mines
  and barrels. Beam and spinner emitters are sensors of kind `laser`, so a gate on the track never trips the scooter;
  the turret base is a solid `block`. Turret bolts are points moved and ray cast each step, not bodies (`boltHit`:
  limbs come off, head and body lose hp). In the editor, beams are drawn from a dry cast; spinner reach and turret
  range are dashed circles.
- Limits: 500 track pieces, 20 km of track, 300 hazards, 800 objects (of which 40 people), 400 points per drawn line.

## People and sandbox

- Everyone is a person (`G.people`); `G.me` is the player. In built-in levels `G.people` holds only the rider, so
  nothing below changes their physics. A person has `parts`, `partList`, `joints`, `J` (joints by name), `att`
  (scooter attachments), `kind` (`rider` on the scooter or `walker` on foot), `dir`, `down`, `dead`, `npc`, `pal`.
  Every part has `p.who`, so `applyHit`, `sawHit`, `impale`, `sever`, `kill(cause, who)` and `explode` work for anyone.
  `G.parts`, `G.joints`, `G.att`, `G.chest` and friends always point at `G.me`'s (`setPlayer`).
- People on foot are active ragdolls (`walkerControl`): torques hold pelvis (700) and chest (380) upright, a spring
  holds the pelvis at standing height over `floorY`, a horizontal force walks them (3.2 m/s, 4.6 running), and the
  joint motors play a walk cycle around the standing angles `J.st` from `standPose()`. Jump: 4.3 m/s up (~0.8 m).
- Facing the other way rebuilds the body mirrored (`rebuildPerson`: angles θ → π − θ, joint reference and limits
  negated, `p.mir` flips the drawing); hp and wounds are kept. Only an intact person can turn, and not while another
  standing person is within 0.9 m (2.1 m with a sword), because the rebuilt body or sword would appear inside them.
- `knock(P, t)`: the helpers let go for t seconds, then they get up over 1.3 s (`P.rise`) if `canStand(P)`.
  Knocked by a vital hit over 6 m/s, any non-leg hit over 10 m/s (feet and shins land jumps), a sword hit, a saw, or a
  steady shove from a moving scooter or a rider's lance (`P.push` > 12, so a lance never props up a standing person).
  Walking into a still sword or a parked scooter does not count.
- Footsteps never hurt: a foot weighs 1.1 kg but carries the whole body, so `dv` for feet runs 5–18 on every step and
  landing. While a walker is up (`down <= 0`), `applyHit` ignores feet and shins touching `FLOOR` things (ground, drawn
  ground, blocks, crates, bodies, the scooter) unless the pelvis was falling faster than 8 m/s (`P.vy`, a drop of over
  3 m). `check:maker` walks for 40 s over slopes and bumps and expects no blood at all.
- Swords (`giveSword`): a dynamic body welded to the near hand, blade 1 m. Riding, it points forward like a lance;
  on foot it is held raised (ready), and HIT plays an overhead chop (wind up 0.15 s, strike to level at chest height;
  the tip passes 1.1–1.6 m in front at ~13 m/s). `onPostSolve` queues `swordHit` when the relative speed is over
  3.2 m/s and the sword itself moves over 3 m/s (walking into a still blade does nothing): damage `(speed − 3) × 13`,
  knock down (the player gets up sooner), cut off a head over 7.5 m/s or a limb over 6.5 m/s. NPCs swing 1.7× less
  often than the player. Swords pass through scooters (`onPreSolve`), so they reach the rider instead of shoving
  the scooter away.
- `npcThink` sets each NPC's `intent` (move, run, jump, hit, face): `chase` comes within reach (1.35 m with a sword,
  the middle of the chop) or until its sword or body touches you or your scooter (`touchT`), then swings; `flee` runs
  when you are within 9 m, `stand` turns to face you, `wander` strolls ±6 m around home.
- Sandbox (`SANDBOX` = `{ map, foot, sword, people }` from the menu dialog, remembered in `store` `sandbox`):
  `G.sandbox`, `G.finishX = Infinity`, no timer or result card. `sandboxStep` replaces the win/lose checks: a crash
  (`lyingLow` for 1.2 s) or losing hold for 1.3 s puts you on foot; dying respawns you on the first `goodSpot`
  (level, no hazard or pit within reach, nobody in the way: `spotBusy`) from 1.5 m behind `G.safeX` after 2.6 s (the old
  body stays as an NPC corpse). `G.safeX` is only recorded away from hazards and pits. `spawnNPC` uses `goodSpot` too.
  `hopOff(quiet, stepOff)` stands you just behind the scooter (or the nearest clear spot, `clearSpot`); `hopOn`
  rebuilds the scooter upright with you on it, and if the scooter is more than 2.4 m away it comes to you
  (`hopProblem` says why you can't: still down, or a limb missing). `G.kills` counts NPCs who die within 5 s of being hit by you,
  your scooter or your sword (`P.byMe`). The camera zooms in 1.3× on foot.
- Controls on foot: `IN.fwd`/`IN.back` walk, `IN.gas` jumps, `IN.brake` hits; keys E (on/off), P (add person),
  Q (sword), F or Space (hit). `sbButtons()` shows the HUD buttons and relabels the touch pads.
- Cost: each person is 13 bodies. 15 people take about 0.8 ms per physics step on a desktop; keep the caps (40 per
  level, about 30 added in a sandbox).

## Sound

- `audioInit()` runs on the first tap or key (browsers block audio before that). It creates the `AudioContext`, the
  synthesised fallback and then loads `assets/sfx.js` with a `<script>` tag and decodes every clip (`BUF[type]` holds
  the variants). `leadIn()` skips the silence an MP3 starts with, so hits are not late.
- `sfx(type, vol, pan)` picks a random variant (never the same one twice in a row) at a pitch of ±7%, with
  `SFX_GAIN[type]` for the mix. `SFX_GAP[type]` is the shortest time between two of the same (so a tumbling body is not
  a drum roll) and at most 24 sounds play at once. `sfxAt(type, x, y, vol)` scales by `camGain` (1 in the middle of the
  screen, fading with distance) and pans left or right.
- Types: `splat`, `crunch` (bones), `thud` (body on ground), `hit` (punches, bodies), `clang` (metal, the scooter
  landing), `boom`, `cannon`, `twang` (spear gun), `swish` (swings), `slash` (blades, spikes, spears), `clash` (blade on
  metal), `step`, `slam` (crushers, wrecking balls), `win` (crowd), `spark` (laser burning), `zap` (laser on), `pew`
  (turret). `applyHit` picks thud, hit, slam or clang from what was hit.
- `audioTick(dt)` (every frame, sound only, never physics): the `engine` loop speeds up with the rear wheel and is
  louder on gas, `roll` follows ground speed, `saw` and `hum` follow the nearest saw blade and laser beam, crushers
  `slam` when they hit the bottom, walkers make a `step` every 0.78 m, and the scooter lands with a clang and a thud.
- Test hooks in `__SM.snd`: `init()`, `buf` (clips per type), `loops` (current loop volumes), `tick(dt)`, `log(true)`
  then `played` (every sound asked for, before the gap check). Headless Chromium needs
  `--autoplay-policy=no-user-gesture-required` to run the audio.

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
Falling 20 m below the terrain → `fall`. Win when the chest passes `G.finishX`. Death messages are in `CAUSES`.
In sandbox none of this ends the run: `sandboxStep` puts you on foot or respawns you instead (see above).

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
- Two mine hops (`kicker(2.4, 0.65)` over mines at +1, +2, +3 m) need about 14 m of flat between them, or the
  rider is still unsettled from the first landing.
- Two spike pits in a row: after the first landing use `flat(6).slope(8, -1.2).flat(2).kicker(3.2, 1.0)` before
  the second 5 m pit (as in Spike Valley); a plain `flat(5)` run-up is too slow.
- Dead of Night (level 7) is the hardest: at its first moving saw only about 15% of start times get through
  (61% in The Gauntlet), and its crushers and wrecking balls form one long timing gate. `check:full` passes.

## Testing

`window.__SM` exposes: `start(i)`, `step(n)` (advance n physics steps), `IN` (set `gas`, `brake`,
`back`, `fwd` to 1/0), `G` (current run), `world`, `cam`, `setZoom(m)`, `render()`, `menu()`,
`LEVELS`, `groundY(x)`, the editor hooks in `ed`, and `pp` for people: `sandbox(cfg)`, `spawn(x, o)`,
`make(x, feetY, o)`, `hopOff()`, `hopOn()`, `sword(P)`, `floorY(x, y)`.

```
npm install
npx playwright install chromium     # once
npm run check        # ~5 s: gas-only and geometry runs for every level
npm run check:full   # a few minutes: also finds a working timing for every saw, ball and crusher
npm run check:maker  # about a minute: Level Maker, objects, people, swords, sandbox and lasers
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
- No page zoom: iPhone Safari ignores `user-scalable=no`, so the UI section blocks `gesturestart` and multi-finger
  `touchmove` (two thumbs on the pads read as a pinch) and turns a second tap within 350 ms into a plain `click()`
  instead of a double-tap zoom. All of it stands down while `visualViewport.scale > 1`, so a zoomed page can still
  be pinched back out. The editor's own pinch zoom uses pointer events and is unaffected.
- Colours: asphalt `#14161b`, hazard yellow `#ffd21f`, blood red `#d3121f`; fonts Bungee and Rubik.
- New photos must be CC0 or similarly free (Poly Haven is the source so far). Add them to
  `tools/make-assets.py` and `assets/CREDITS.md`, keep backgrounds around 250 KB and textures 512 px.
- New sounds must be CC0 too (Freesound, filtered to "Creative Commons 0"; check the licence on the sound's own page).
  Add them to the tables in `tools/make-sounds.py` and to `assets/CREDITS.md`, then rebuild `assets/sfx.js`.
