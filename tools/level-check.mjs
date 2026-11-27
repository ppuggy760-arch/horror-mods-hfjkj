// Level check for Scooter Mayhem.
//
// Drives the real game in headless Chromium through the window.__SM test hooks
// and reports, for each level:
//   gas      - how far a player gets by only holding gas (informational)
//   geometry - an autopilot that holds gas and balances; moving hazards removed.
//              Fails if the jumps/pits themselves can't be cleared.
//   timing   - (with --timing) searches for a launch time at each moving hazard
//              (saws, wrecking balls, crushers) and then rides the whole level.
//              Fails if no timing gets through. Slow: a few minutes.
//
// Usage:
//   npm run check                       # gas + geometry, all levels
//   npm run check:full                  # adds the timing search
//   node tools/level-check.mjs --levels 2,4 --timing
//   node tools/level-check.mjs --shots  # saves end-of-run screenshots to test-output/
//
// Needs: npm install, then a browser: npx playwright install chromium
// (or set CHROME_PATH to an installed Chrome/Chromium).

import { chromium } from 'playwright';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = pathToFileURL(path.join(root, 'index.html')).href;
const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const doTiming = flag('timing'), doShots = flag('shots');

const launch = { args: ['--no-sandbox'] };
if (process.env.CHROME_PATH) launch.executablePath = process.env.CHROME_PATH;
const browser = await chromium.launch(launch);
const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
await page.goto(url);
await page.waitForFunction(() => window.__SM && window.__SM.LEVELS);

// In-page helpers. Everything below runs inside the game page.
await page.evaluate(() => {
  const S = window.__SM;
  const isTimed = h => h.type === 'ball' || h.type === 'crusher' || (h.type === 'saw' && h.ay);
  // Ride one level. opts: { lean: autopilot balances (default true), noTimed: remove moving
  // hazards, sched: [[gateX, goTime], ...] stop before gateX until simT >= goTime, T: time limit }
  window.__ride = (L, opts = {}) => {
    S.start(L); const G = S.G, IN = S.IN, gy = S.groundY;
    if (opts.noTimed) for (const h of G.haz) if (isTimed(h) && h.body) { S.world.destroyBody(h.body); h.gone = true; }
    const ga = x => Math.atan2(gy(x + 0.3) - gy(x - 0.3), 0.6);
    const sched = opts.sched || [], T = opts.T || 60;
    let maxX = 0;
    while (G.simT < T && !G.dead && !G.bailed && !G.won) {
      const f = G.frame, x = f.getPosition().x, v = f.getLinearVelocity().x;
      IN.gas = 1; IN.brake = 0; IN.fwd = 0; IN.back = 0;
      if (opts.lean !== false) {
        const onG = f.getPosition().y - gy(x) < 0.6, e = f.getAngle() - (onG ? ga(x) : 0.1) + f.getAngularVelocity() * 0.25;
        IN.fwd = e > 0.12 ? 1 : 0; IN.back = e < -0.12 ? 1 : 0;
      }
      for (const [gx, go] of sched) if (x < gx && x > gx - 4 - v * v / 8 && G.simT < go) { IN.gas = 0; IN.brake = 1; }
      S.step(1); maxX = Math.max(maxX, G.chest.body.getPosition().x);
    }
    for (const k in IN) IN[k] = 0;
    return { won: G.won, dead: G.dead, bailed: G.bailed, cause: G.cause, t: +G.simT.toFixed(1), maxX: +maxX.toFixed(1), finishX: +G.finishX.toFixed(1), limbs: G.limbs };
  };
  // Groups moving hazards into "gates": a place to stop and wait before them.
  window.__gates = L => {
    S.start(L); const G = S.G;
    const ts = G.haz.filter(isTimed).map(h => {
      const hx = h.type === 'ball' ? h.ax : h.type === 'saw' ? h.bx : h.body.getPosition().x;
      const reach = h.type === 'ball' ? 4.5 : h.type === 'crusher' ? h.w / 2 + 1 : h.r + 1;
      return [hx - reach - 4, hx + reach + 1.5, h.type];
    }).sort((a, b) => a[0] - b[0]);
    const gs = [];
    for (const g of ts) { const last = gs[gs.length - 1]; if (last && g[0] - last[1] < 3) { last[1] = g[1]; last[2] += '+' + g[2]; } else gs.push(g.slice()); }
    return gs;
  };
});

const levels = (opt('levels') || '').split(',').filter(Boolean).map(Number);
const all = await page.evaluate(() => window.__SM.LEVELS.map(l => l.name));
const todo = levels.length ? levels : all.map((_, i) => i);
const fmt = r => r.won ? `finished in ${r.t}s` : `${r.dead ? 'died' : r.bailed ? 'bailed' : 'stopped'} at x=${r.maxX}/${r.finishX} (${r.cause || 'time limit'})`;
let failed = false;
if (doShots) fs.mkdirSync(path.join(root, 'test-output'), { recursive: true });

for (const L of todo) {
  console.log(`\nLevel ${L + 1}: ${all[L]}`);
  const gas = await page.evaluate(L => window.__ride(L, { lean: false }), L);
  console.log(`  gas only : ${fmt(gas)}`);
  const geo = await page.evaluate(L => window.__ride(L, { noTimed: true }), L);
  console.log(`  geometry : ${fmt(geo)}${geo.won ? '' : '  <-- FAIL'}`);
  if (!geo.won) failed = true;
  if (doShots) { await page.evaluate(() => window.__SM.render()); await page.screenshot({ path: path.join(root, 'test-output', `level${L + 1}-geometry.png`) }); }
  if (!doTiming) continue;
  const gates = await page.evaluate(L => window.__gates(L), L);
  if (!gates.length) { console.log('  timing   : no moving hazards'); continue; }
  const sched = []; let ok = true;
  for (const [gx, passX, kind] of gates) {
    let found = null, wins = 0, tries = 0;
    for (let go = 0; go < 60; go += 0.1) {
      const r = await page.evaluate(([L, s]) => window.__ride(L, { sched: s, T: 80 }), [L, [...sched, [gx, go]]]);
      tries++;
      if (r.maxX > passX + 2 || r.won) { wins++; if (found == null) found = go; }
      if (found != null && go > found + 6) break;
    }
    if (found == null) { console.log(`  timing   : ${kind} at x=${gx.toFixed(1)}: no launch time gets through  <-- FAIL`); ok = false; break; }
    console.log(`  timing   : ${kind} at x=${gx.toFixed(1)}: ${wins}/${tries} launch times get through`);
    sched.push([gx, found]);
  }
  if (ok) {
    const fin = await page.evaluate(([L, s]) => window.__ride(L, { sched: s, T: 120 }), [L, sched]);
    console.log(`  full run : ${fmt(fin)}${fin.won ? '' : '  <-- FAIL'}`);
    if (!fin.won) ok = false;
  }
  if (!ok) failed = true;
}

// The Level Maker's example level (what a new custom level starts as) must stay finishable too.
if (!levels.length) {
  console.log('\nLevel Maker example level');
  const ex = await page.evaluate(() => { const S = window.__SM; S.ed.setCustom(S.ed.newLevel()); return window.__ride(-1, { noTimed: true }); });
  console.log(`  geometry : ${fmt(ex)}${ex.won ? '' : '  <-- FAIL'}`);
  if (!ex.won) failed = true;
}

if (errors.length) { console.log('\nPage errors:\n  ' + errors.join('\n  ')); failed = true; }
await browser.close();
console.log(failed ? '\nSome checks failed.' : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
