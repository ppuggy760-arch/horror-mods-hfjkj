// Dev: screenshot grids of the environment + hands views via tools/dev/env.html.
// usage: node tools/dev/env-shots.cjs <port> [plan ...]   (serve the project root on <port> first)
// writes test-output/env-<plan>.png and prints any console errors / shader warnings.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const FRONT_Z = -1.5;  // front glass pane with the default anchor (box centre z -0.2, half depth 1.3)
const RIGHT_X = 1.3;

const PLANS = {
  overview: { nx: 3, ny: 2, w: 640, h: 400, cells: [
    { scn: 'idle', label: 'idle (player view)' }, { scn: 'down', label: 'looking down' },
    { scn: 'wall', label: 'right wall + corner' }, { scn: 'corner', label: 'top corner' },
    { scn: 'back', label: 'behind (blob reflection)' }, { scn: 'outside', label: 'from outside the box' }] },
  hero: { nx: 1, ny: 1, w: 1280, h: 800, cells: [{ scn: 'idle', warm: 2 }] },
  hands: { nx: 1, ny: 1, w: 1280, h: 800, cells: [{ scn: 'closeup', fov: 50 }] },
  vacbig: { nx: 2, ny: 1, w: 960, h: 700, cells: [{ scn: 'vac', fov: 60 }, { scn: 'vacSide', fov: 55 }] },
  sky: { nx: 3, ny: 2, w: 640, h: 400, cells: [
    { scn: 'sky', args: [0, 5], fov: 90, label: 'ahead, level' }, { scn: 'sky', args: [60, 10], fov: 90, label: 'left' },
    { scn: 'sky', args: [-60, 10], fov: 90, label: 'right' }, { scn: 'sky', args: [180, 10], fov: 90, label: 'behind' },
    { scn: 'sky', args: [20, 55], fov: 90, label: 'up' }, { scn: 'sky', args: [0, -20], fov: 90, label: 'ahead, -20' }] },
  modes2: { nx: 2, ny: 1, w: 960, h: 700, cells: [{ scn: 'sculptBig', fov: 55, label: 'sculpt: grab bubble (right) + pinch (left)' },
    { scn: 'controller', label: 'controller fallback (right squeezing)' }] },
  herobh: { nx: 1, ny: 1, w: 1280, h: 800, cells: [{ scn: 'bh', args: [150], warm: 1 }] },
  bh: { nx: 3, ny: 2, w: 640, h: 400, cells: [
    { scn: 'bh', args: [0, 0.5, 0.7, 30], label: 'forming (held 0, s .5)' }, { scn: 'bh', args: [20, 0.8], label: 'held 20' },
    { scn: 'bh', args: [150], label: 'held 150' }, { scn: 'bh', args: [260, 1, 0.9, 0], label: 'held 260' },
    { scn: 'bhSide', args: [150], label: 'side view held 150' }, { scn: 'bhSide', args: [20], label: 'side view held 20' }] },
  burst: { nx: 3, ny: 1, w: 640, h: 400, cells: [
    { scn: 'bh', args: [150], label: 'before snap' },
    { scn: 'bh', args: [150], events: [{ type: 'explode', hand: 1, x: 0.07, y: 1.2, z: -0.31, nx: -0.15, ny: 0.05, nz: -1, power: 1, count: 150 }], t: 0.08, label: 'snap +0.08 s' },
    { scn: 'bh', args: [150], events: [{ type: 'explode', hand: 1, x: 0.07, y: 1.2, z: -0.31, nx: -0.15, ny: 0.05, nz: -1, power: 1, count: 150 }], t: 0.2, label: 'snap +0.2 s' }] },
  modes: { nx: 3, ny: 2, w: 640, h: 400, cells: [
    { scn: 'vac', label: 'vacuum' }, { scn: 'vacSide', label: 'vacuum side' }, { scn: 'sculpt', label: 'sculpt grab + pinch' },
    { scn: 'closeup', label: 'glass hands close-up' }, { scn: 'mouse', args: [false], label: 'mouse cursor' },
    { scn: 'mouse', args: [true], label: 'mouse cursor holding' }] },
  ripples: { nx: 2, ny: 2, w: 800, h: 500, cells: [
    { scn: 'idle', label: 'front pane hits (staggered)', ripples: [[0.25, 1.55, FRONT_Z, 3, 0.12], [-0.35, 1.1, FRONT_Z, 1.2, 0.1], [0.05, 0.85, FRONT_Z, 2.2, 0.15], [0.5, 1.2, FRONT_Z, 0.6, 0.06]] },
    { scn: 'wall', label: 'side pane hits', ripples: [[RIGHT_X, 1.4, -0.9, 3, 0.1], [RIGHT_X, 1.0, -0.4, 1.5, 0.2], [RIGHT_X, 1.7, -1.3, 2.5, 0.05]] },
    { scn: 'idle', label: 'one strong hit, 0.05 s', ripples: [[0.1, 1.3, FRONT_Z, 4, 0.05]] },
    { scn: 'idle', label: 'one strong hit, 0.3 s', ripples: [[0.1, 1.3, FRONT_Z, 4, 0.3]] }] },
  themes: { nx: 4, ny: 2, w: 480, h: 300, cells: ['nebula', 'lava', 'toxic', 'candy', 'ocean', 'gold', 'pearl', 'prism']
    .map((t) => ({ scn: 'bh', args: [120], theme: t, label: t })) },
  themesWide: { nx: 4, ny: 2, w: 480, h: 300, cells: ['nebula', 'lava', 'toxic', 'candy', 'ocean', 'gold', 'pearl', 'prism']
    .map((t) => ({ scn: 'wall', theme: t, label: t, ripples: [[RIGHT_X, 1.4, -0.9, 3, 0.12]] })) },
  pt: { nx: 2, ny: 2, w: 640, h: 400, cells: [
    { scn: 'idle', pt: true, theme: 'nebula', label: 'passthrough idle' }, { scn: 'bh', args: [150], pt: true, label: 'passthrough black hole' },
    { scn: 'wall', pt: true, label: 'passthrough wall', ripples: [[RIGHT_X, 1.4, -0.9, 3, 0.12]] }, { scn: 'vac', pt: true, label: 'passthrough vacuum' }] },
};

(async () => {
  const port = process.argv[2] || '8080';
  const names = process.argv.slice(3).length ? process.argv.slice(3) : Object.keys(PLANS);
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems = [];
  page.on('console', (m) => {
    const t = m.text();
    if (/GPU stall due to ReadPixels/.test(t)) return;
    if (/sky bake/.test(t)) { console.log(t); return; }
    if (m.type() === 'error' || m.type() === 'warning' || /shader|THREE/i.test(t)) { problems.push(`${m.type()}: ${t}`); }
  });
  page.on('pageerror', (e) => problems.push('exception: ' + e.message));
  await page.goto(`http://127.0.0.1:${port}/tools/dev/env.html`);
  await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
  const outDir = path.join(__dirname, '..', '..', 'test-output');
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of names) {
    const p = PLANS[name];
    if (!p) { console.log('unknown plan', name); continue; }
    const t0 = Date.now();
    const url = await page.evaluate(([c, nx, ny, w, h]) => window.__H.grid(c, nx, ny, w, h), [p.cells, p.nx, p.ny, p.w, p.h]);
    const file = path.join(outDir, `env-${name}.png`);
    fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
    console.log('wrote', file, `${Date.now() - t0} ms`);
  }
  if (problems.length) { console.log('--- console problems ---'); for (const l of [...new Set(problems)]) console.log(l); }
  else console.log('no console errors');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
