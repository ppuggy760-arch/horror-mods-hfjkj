# Scooter Mayhem

A ragdoll stunt game in the style of Happy Wheels, on an electric scooter. Ride through 6 levels of
spike pits, saw blades, landmines, wrecking balls and crushers. The rider is a jointed 2D human —
arms, legs and head can come off — and you win by reaching the finish flag with your head still attached.

It runs in any modern browser, on phones and computers. Nothing to install.

## Play

Open `index.html` in a browser. To serve it locally instead: `npm run serve`, then go to http://localhost:8080.

| | Phone | Keyboard |
|---|---|---|
| Gas | GAS pad (bottom right) | ↑ or W |
| Brake, then reverse | BRAKE pad | ↓ or S |
| Lean back / forward | the two arrow pads (bottom left) | ← → or A D |
| Restart | ⟲ button | R |
| Level select | grid button | Esc |

Hold a lean button in the air to flip. Blood and gore can be switched off on the menu.

## Levels

1. **First Ride** — hills, a spike pit and two mines
2. **Spike Valley** — jumps over spike pits
3. **Sawmill** — saw blades that move up and down
4. **Minefield** — mines everywhere
5. **Wrecking Yard** — swinging wrecking balls and crushers
6. **The Gauntlet** — everything, ending in a 10 m jump

## Working on it

The whole game is `index.html`; the physics engine is [planck.js](https://github.com/piqnt/planck.js)
in `vendor/`. `CLAUDE.md` explains how the code is laid out, how the ragdoll and gore work, and how to
build levels.

To check that every level can still be finished after a change:

```
npm install
npx playwright install chromium
npm run check
```

## Credits

Physics: planck.js (MIT licence, see `vendor/LICENSE-planck.txt`).
