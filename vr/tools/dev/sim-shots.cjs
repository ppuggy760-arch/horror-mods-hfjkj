// Dev: render time-lapse grids of sim scenarios with tools/dev/sim-view.html.
// usage: node tools/dev/sim-shots.cjs <port> [scenario ...]   (serve the project root on <port> first)
// writes test-output/sim-<scenario>.png
const { chromium } = require('playwright');
const path = require('path');

const PLANS = {
  capture: { nx: 4, ny: 3, shots: [[0.25, 'head'], [0.35, 'head'], [0.45, 'head'], [0.55, 'head'], [0.65, 'head'], [0.8, 'head'], [1.0, 'head'], [1.4, 'head'],
    [0.4, 'top'], [0.55, 'top'], [0.7, 'top'], [0.9, 'top']] },
  explode: { nx: 4, ny: 3, rel: true, shots: [[-0.6, 'head'], [0.08, 'head'], [0.16, 'head'], [0.4, 'head'], [1.5, 'side'], [3.5, 'side'],
    [4.5, 'side'], [5.2, 'side'], [6.0, 'side'], [6.8, 'side'], [7.6, 'head'], [9.5, 'head']] },
  throw: { nx: 3, ny: 2, shots: [[1.3, 'head'], [1.55, 'head'], [1.75, 'head'], [2.0, 'side'], [2.4, 'side'], [3.2, 'side']] },
  sculpt: { nx: 3, ny: 2, shots: [[0.6, 'head'], [1.25, 'head'], [1.9, 'head'], [2.55, 'head'], [3.2, 'head'], [5.0, 'head']] },
  vacuum: { nx: 3, ny: 2, shots: [[0.15, 'head'], [0.3, 'head'], [0.5, 'head'], [0.9, 'head'], [2.0, 'head'], [3.6, 'head']] },
  reform: { nx: 3, ny: 2, shots: [[2.9, 'side'], [3.2, 'side'], [3.45, 'side'], [3.7, 'side'], [4.0, 'head'], [6.0, 'head']] },
};

(async () => {
  const port = process.argv[2] || '8080';
  const names = process.argv.slice(3).length ? process.argv.slice(3) : Object.keys(PLANS);
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') console.log('page error:', m.text()); });
  page.on('pageerror', (e) => console.log('page exception:', e.message));
  await page.goto(`http://127.0.0.1:${port}/tools/dev/sim-view.html`);
  await page.waitForFunction(() => window.ready === true, null, { timeout: 30000 });
  for (const name of names) {
    const plan = PLANS[name];
    await page.evaluate(() => window.clearAll());
    await page.evaluate((n) => window.setup(n), name);
    let base = 0;
    if (plan.rel) {
      // times relative to the snap: run until the scenario reports it
      let info = await page.evaluate(() => window.advanceTo(0));
      while (info.snapT == null && info.t < 10) info = await page.evaluate((t) => window.advanceTo(t + 0.1), info.t);
      base = info.snapT;
    }
    const shots = plan.shots.slice().map(([t, v], i) => ({ t: base + t, v, i })).sort((a, b) => a.t - b.t);
    for (const s of shots) {
      const info = await page.evaluate((t) => window.advanceTo(t), Math.max(0, s.t));
      const lab = `${name} t=${(s.t - base).toFixed(2)}s ${s.v} held ${info.held.join('/')} alive ${info.alive}` + (name === 'vacuum' ? ` score ${info.score}` : '');
      await page.evaluate(([cx, cy, nx, ny, v, l]) => window.drawCell(cx, cy, nx, ny, v, l), [s.i % plan.nx, Math.floor(s.i / plan.nx), plan.nx, plan.ny, s.v, lab]);
    }
    await page.evaluate(() => window.finish());
    const out = path.join(__dirname, '..', '..', 'test-output', `sim-${name}.png`);
    await page.screenshot({ path: out });
    console.log('wrote', out);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
