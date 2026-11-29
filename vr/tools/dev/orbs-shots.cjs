// Dev: screenshots of src/orbs-view.js + src/fx.js through tools/dev/orbs.html (fake sim scenarios).
// usage: node tools/dev/orbs-shots.cjs <port> [--real] [shot-name-prefix ...]   (serve the project root first)
//   default: fake-sim scenarios (tools/dev/orbs.html)  ->  test-output/orbs-<name>.png
//   --real : the real sim.js with synthetic hands (tools/dev/orbs-real.html)  ->  test-output/orbs-real-<name>.png
// prints draw calls, triangles, FX pool counts and any console errors / warnings.
const { chromium } = require('playwright');
const path = require('path');

const SHOTS = [
  { name: 'blob', scn: 'blob', t: 1.0 },
  { name: 'blob-near', scn: 'blob', t: 1.0, cam: 'near' },
  { name: 'ball', scn: 'ball', t: 1.3 },
  { name: 'ball-side', scn: 'ball', t: 1.3, cam: 'side' },
  { name: 'explode-a', scn: 'explode', t: 0.29 },
  { name: 'explode-b', scn: 'explode', t: 0.36 },
  { name: 'explode-c', scn: 'explode', t: 0.55 },
  { name: 'explode-d', scn: 'explode', t: 1.2 },
  { name: 'explode-side', scn: 'explode', t: 0.4, cam: 'side' },
  { name: 'vacuum', scn: 'vacuum', t: 2.6 },
  { name: 'vacuum-near', scn: 'vacuum', t: 2.2, cam: 'near' },
  { name: 'throw', scn: 'throw', t: 0.25 },
  { name: 'close', scn: 'close', t: 0.6, cam: 'close' },
  { name: 'stereo', scn: 'explode', t: 0.4, cam: 'stereo' },
  { name: 'stereo-close', scn: 'close', t: 0.6, cam: 'stereo-close' },
  { name: 'pass-blob', scn: 'blob', t: 1.0, cam: 'near', pass: true },
  { name: 'pass-explode', scn: 'explode', t: 0.36, pass: true },
  { name: 'wave-a', scn: 'blob', t: 0.55, wave: { to: 'lava', at: 0.3 } },
  { name: 'wave-b', scn: 'blob', t: 0.75, wave: { to: 'lava', at: 0.3 } },
  { name: 'wave-mid', scn: 'blob', t: 1.0, wave: { to: 'toxic', at: 0.75 }, pre: { to: 'lava', at: 0.3 } },
];
const THEME_IDS = ['nebula', 'lava', 'toxic', 'candy', 'ocean', 'gold', 'pearl', 'prism'];
const REAL = [
  { name: 'capture', scn: 'capture', t: 0.45 },
  { name: 'held', scn: 'capture', t: 1.6 },
  { name: 'explode-0', scn: 'explode', t: 0.03, rel: true },
  { name: 'explode-1', scn: 'explode', t: 0.12, rel: true },
  { name: 'explode-2', scn: 'explode', t: 0.4, rel: true },
  { name: 'explode-3', scn: 'explode', t: 1.5, rel: true },
  { name: 'throw', scn: 'throw', t: 1.62 },
  { name: 'vacuum', scn: 'vacuum', t: 1.2 },
  { name: 'vacuum-lava', scn: 'vacuum', t: 2.0, theme: 'lava' },
  // with the real Environment (src/env.js) if it loads: sky, floor, glass box + ripples
  { name: 'env-capture', scn: 'capture', t: 0.45, env: true },
  { name: 'env-explode', scn: 'explode', t: 0.4, rel: true, env: true },
  { name: 'env-explode-late', scn: 'explode', t: 1.6, rel: true, env: true, theme: 'toxic' },
];

(async () => {
  const port = process.argv[2] || '8080';
  const real = process.argv.includes('--real');
  const only = process.argv.slice(3).filter((a) => a !== '--real');
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = [];
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !/GPU stall due to ReadPixels/.test(m.text())) errs.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errs.push('exception: ' + e.message));
  const want = (n) => !only.length || only.some((p) => n.startsWith(p));
  if (real) {
    await page.goto(`http://127.0.0.1:${port}/tools/dev/orbs-real.html`);
    await page.waitForFunction(() => window.H && window.H.ready === true, null, { timeout: 30000 });
    const hasEnv = await page.evaluate(() => window.H.loadEnv());
    console.log('env.js', hasEnv ? 'loaded' : 'not available');
    for (const s of REAL) {
      if (!want(s.name) || (s.env && !hasEnv)) continue;
      const info = await page.evaluate((o) => window.H.shot(o), s);
      await page.screenshot({ path: path.join(__dirname, '..', '..', 'test-output', `orbs-real-${s.name}.png`) });
      console.log('real', s.name, JSON.stringify(info));
    }
    if (errs.length) console.log('CONSOLE:\n' + errs.join('\n')); else console.log('no console errors');
    await browser.close();
    return;
  }
  await page.goto(`http://127.0.0.1:${port}/tools/dev/orbs.html`);
  await page.waitForFunction(() => window.H && window.H.ready === true, null, { timeout: 30000 });
  const out = (n) => path.join(__dirname, '..', '..', 'test-output', `orbs-${n}.png`);
  for (const s of SHOTS) {
    if (!want(s.name)) continue;
    await page.evaluate(() => { window.H.passthrough(false); window.H.setTheme('nebula'); });
    if (s.pre) {
      // a wave that is interrupted by another theme change mid-way
      const info = await page.evaluate((o) => {
        const H = window.H; H.setup(o.scn); H.advance(o.pre.at); H.setTheme(o.pre.to, true);
        H.advance(o.wave.at - o.pre.at); H.setTheme(o.wave.to, true); H.advance(o.t - o.wave.at); H.label(o.name); H.render('head');
        return { calls: H.renderer.info.render.calls, tris: H.renderer.info.render.triangles };
      }, s);
      await page.screenshot({ path: out(s.name) });
      console.log(s.name, JSON.stringify(info));
      continue;
    }
    // passthrough stays on until the next shot (the page composites the transparent canvas over a fake room)
    const info = await page.evaluate((o) => { window.H.passthrough(!!o.pass); return window.H.shot({ ...o, label: o.name }); }, s);
    await page.screenshot({ path: out(s.name) });
    console.log(s.name, JSON.stringify(info));
  }
  if (want('themes')) {
    // contact sheet: every theme on the resting blob (4 x 2)
    await page.evaluate((ids) => {
      const H = window.H; H.label('');
      H.renderer.setClearColor(0x000000, 1); H.renderer.clear();
      ids.forEach((id, k) => H.cell({ scn: 'blob', theme: id, t: 0.8, cam: 'near' }, k % 4, (k / 4) | 0, 4, 2));
    }, THEME_IDS);
    await page.screenshot({ path: out('themes') });
    console.log('themes');
  }
  if (want('themes-ball')) {
    await page.evaluate((ids) => {
      const H = window.H; H.label('');
      ids.forEach((id, k) => H.cell({ scn: 'ball', theme: id, t: 1.3, cam: 'head' }, k % 4, (k / 4) | 0, 4, 2));
    }, THEME_IDS);
    await page.screenshot({ path: out('themes-ball') });
    console.log('themes-ball');
  }
  if (want('themes-explode')) {
    await page.evaluate((ids) => {
      const H = window.H; H.label('');
      ids.forEach((id, k) => H.cell({ scn: 'explode', theme: id, t: 0.36, cam: 'head' }, k % 4, (k / 4) | 0, 4, 2));
    }, THEME_IDS);
    await page.screenshot({ path: out('themes-explode') });
    console.log('themes-explode');
  }
  if (want('bench')) console.log('bench', JSON.stringify(await page.evaluate(() => window.H.bench(600))));
  if (want('robust')) console.log('robust', JSON.stringify(await page.evaluate(() => window.H.robust())));
  if (errs.length) console.log('CONSOLE:\n' + errs.join('\n')); else console.log('no console errors');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
