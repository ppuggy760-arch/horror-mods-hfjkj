# Scooter Mayhem

**Play it here: https://ppuggy760-arch.github.io/horror-mods-hfjkj/**

A ragdoll stunt game in the style of Happy Wheels, on an electric scooter. Ride through 7 levels of
spike pits, saw blades, landmines, wrecking balls and crushers. The rider is a jointed 2D human —
arms, legs and head can come off — and you win by reaching the finish flag with your head still attached.

Each level is set in front of a real 360° photo panorama, with photo-textured ground, wood and metal.
Every sound is a real recording: the electric motor whining up with speed, tyres on the ground, saw blades,
breaking bones, explosions, sword swings, footsteps and a cheering crowd at the finish.
The rider is a detailed, shaded stunt rider (helmet, stubble, tee, denim shorts, trainers) on a
modern e-scooter with a working headlight.

There is also a **Sandbox**: no finish line, ride or walk around any map, get on and off the scooter, add
people and fight them with a sword. And a **Level Maker** to build, save and share your own levels.

It runs in any modern browser, on phones and computers. Nothing to install.

> **Also in this repository: ORBHOLE**, a hand-tracked VR game for Meta Quest. 300 glowing orbs float in zero
> gravity inside a glass box: close your hand to pull them in like a black hole, snap it open to blow them
> everywhere. Play it at https://ppuggy760-arch.github.io/horror-mods-hfjkj/vr/ (it lives in [`vr/`](vr/)).

## Play

Go to https://ppuggy760-arch.github.io/horror-mods-hfjkj/ on a phone or computer. On a phone you can add it to
your home screen (Share → Add to Home Screen on iPhone, ⋮ → Add to Home screen on Android) and it opens full
screen like an app.

To run it from a copy of this repository, open `index.html` in a browser, or run `npm run serve` and go to
http://localhost:8080.

| | Phone | Keyboard |
|---|---|---|
| Gas | GAS pad (bottom right) | ↑ or W |
| Brake, then reverse | BRAKE pad | ↓ or S |
| Lean back / forward | the two arrow pads (bottom left) | ← → or A D |
| Restart | ⟲ button | R |
| Level select | grid button | Esc |

Hold a lean button in the air to flip. Blood and gore can be switched off on the menu.

In the Sandbox, on foot:

| | Phone | Keyboard |
|---|---|---|
| Walk | the two arrow pads | ← → or A D |
| Jump | JUMP pad | ↑ or W |
| Hit (swing the sword, or punch) | HIT pad | F, Space or ↓ |
| Get on or off the scooter | the person button (top right) | E |
| Add a person | the person-plus button | P |
| Sword on or off | the sword button | Q |

On the scooter in the Sandbox the controls are the usual ones; the sword is held out in front like a lance.

In the Level Maker: Delete removes the selected thing, Ctrl+Z (⌘Z) undoes, ← → look around, Esc deselects.

## Levels

1. **First Ride** — hills, a spike pit and two mines, down a suburban street
2. **Spike Valley** — jumps over spike pits in a rocky desert
3. **Sawmill** — saw blades that move up and down, in a misty pine forest
4. **Minefield** — mines everywhere, on mine-dump flats at sunset
5. **Wrecking Yard** — swinging wrecking balls and crushers in a freight yard at dusk
6. **The Gauntlet** — everything, ending in a 10 m jump, under a burning sky
7. **Dead of Night** — harder than The Gauntlet: tighter timing, double mine hops, two crushers, two wrecking
   balls and a 10 m drop over three saws, in a rocky desert under the Milky Way

## Sandbox

Pick **Sandbox** on the menu, then a map (any of the 7 levels or one of your own), whether to start on the
scooter or on foot, with or without a sword, and how many people. There is no finish line and no timer:

- Get off the scooter and walk, jump and swing your sword. Get on again next to your scooter, or from anywhere:
  if it is far away (even at the bottom of a spike pit), it comes to you.
- People stand around, wander, run away from you or come at you, some with swords. A good hit knocks them
  down (they get up again if they still have their legs); a hard one takes something off.
- Ride into people with your sword out like a lance, or just run them over. The counter at the top counts the
  people you have knocked out for good.
- Fall off and you get up on foot. Die and you come back nearby; your old body stays where it fell.
- People you place in your own levels (the **People** tab in the Level Maker) are there too.

## Level Maker

Pick **Level Maker** on the menu to build your own level. The toolbar at the bottom has tabs:

- **Track**: flat, uphill, downhill, bumps, ramp, gap or spike pit. Pieces go after the selected piece, or at
  the end. Levels can be up to 20 km long.
- **Hazards**: spike strips you can put anywhere and at any angle (even upside down on a ceiling), spikes on the
  track, mines, saws (still or moving), crates, wrecking balls and crushers.
- **Weapons**: cannons and spear guns that fire at the rider (aim, how often, power and timing are up to you),
  and exploding barrels that go off when anything hits them, setting off barrels next to them.
- **Lasers**: a laser beam (aim it, set how far it reaches, make it blink), a laser gate (a blinking beam straight
  up from the ground: time your run), a spinning laser that sweeps round, and a laser turret that follows you and
  fires bolts. Beams cut through anything they touch, stop at walls and blocks, set off mines and barrels, and
  can be blocked with a sword. Each comes in red, green, blue or purple.
- **People**: a person, a sword fighter, a wanderer and a scaredy cat. Pick each one's clothes, what they do
  (stand still, wander, chase you, run away), whether they have a sword and which way they face.
  **Try it in sandbox** plays your level with no finish line, so you can roam around and meet them.
- **Blocks**: boxes, planks, balls, wedges (ramps), bouncy pads, ice and walls, at any size and angle. Each can
  be wood, metal, stone, ice or bouncy, and either fixed in place or loose so it falls and tumbles.
- **Pictures**: signs (arrow, warning, skull, or your own words on a text sign), trees, rocks, cones and street
  lamps, behind the ground, normal or in front of the rider. **Your picture…** adds any photo from your phone or
  computer, and **Background picture…** uses one as the sky instead of the scenery photo.
- **Draw**: switch drawing on and drag to draw solid ground anywhere: floating platforms, bridges, ramps in the air.
- **Finish**: move the finish line.

Tap anything to change it with the sliders and buttons, **Copy** it or delete it. Drag things to move them,
drag empty space to look around, pinch or scroll to zoom. **Undo** takes back the last change.

**Test** plays your level and **Back to editor** returns to it. **Save** keeps it in **My levels** on this
device. **Share** gives you a link with the whole level inside it; anyone who opens it can play it or open it
in their own Level Maker. Your own pictures stay on your device and are not part of the link.

## Working on it

The whole game is `index.html`; the physics engine is [planck.js](https://github.com/piqnt/planck.js)
in `vendor/`, the photos are in `assets/` (rebuild them with `python3 tools/make-assets.py`) and the sounds are
in `assets/sfx.js` (rebuild it with `python3 tools/make-sounds.py`). `CLAUDE.md` explains how the code is laid out, how the ragdoll and gore work, and how to
build levels.

To check that every level can still be finished after a change, and that the Level Maker, Sandbox and lasers still work:

```
npm install
npx playwright install chromium
npm run check
npm run check:maker
```

## The website

The site is this repository served by GitHub Pages (Settings → Pages → Deploy from a branch → `main`,
`/ (root)`). Every push to `main` updates it within a minute or two. Nothing is built: GitHub serves
`index.html`, `vendor/` and `assets/` as they are (`.nojekyll` turns off GitHub's Jekyll step).

## Credits

Physics: planck.js (MIT licence, see `vendor/LICENSE-planck.txt`).

Photos: panoramas and textures from [Poly Haven](https://polyhaven.com), CC0 (public domain).

Sounds: recordings from [Freesound](https://freesound.org), all CC0 (public domain).

The full lists, with every author, are in `assets/CREDITS.md`.
