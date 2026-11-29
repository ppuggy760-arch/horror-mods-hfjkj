// Dev: UI screenshots + poke-logic tests via tools/dev/ui.html.
// usage: node tools/dev/ui-shots.cjs <port> [tests] [plan ...]   (serve the project root on <port> first)
// writes test-output/ui-<plan>.png, prints the poke test results and any console errors / shader warnings.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const THEMES = ['nebula', 'lava', 'toxic', 'candy', 'ocean', 'gold', 'pearl', 'prism'];
// Quest 2: ~1832 px across ~97° per eye ≈ 19 px/deg. A 1280x800 cell at 42° vertical FOV has the same density.
const QUEST_FOV = 42;

const PLANS = {
  hero: { nx: 1, ny: 1, w: 1600, h: 1000, cells: [
    { scn: 'menu', theme: 'nebula', hover: 'mode-vacuum', hoverZ: 0.02, push: 'theme-lava', fov: 50 }] },
  quest: { nx: 1, ny: 1, w: 1280, h: 800, cells: [
    { scn: 'menu', theme: 'ocean', hover: 'reform', hoverZ: 0.012, fov: QUEST_FOV, label: 'Quest 2 pixel density' }] },
  themes: { nx: 4, ny: 2, w: 640, h: 420, cells: THEMES.map((t, i) => ({
    scn: 'menu', theme: t, mode: ['blackhole', 'sculpt', 'vacuum'][i % 3], sound: i % 2 === 0, autoReform: i % 3 !== 1,
    hover: ['mode-sculpt', 'theme-gold', 'recenter', 'close', 'sound', 'theme-pearl', 'mode-blackhole', 'reform'][i], hoverZ: 0.015,
    push: ['theme-toxic', 'reform', 'mode-vacuum', 'autoreform', 'theme-candy', 'exit', 'theme-prism', 'mode-sculpt'][i],
    fov: 56, label: t })) },
  press: { nx: 3, ny: 2, w: 640, h: 420, cells: [
    { scn: 'menu', theme: 'nebula', press: 'mode-sculpt', pressAt: 0.02, fov: 56, label: 'press +0.02 s' },
    { scn: 'menu', theme: 'nebula', press: 'mode-sculpt', pressAt: 0.06, fov: 56, label: 'press +0.06 s' },
    { scn: 'menu', theme: 'nebula', press: 'mode-sculpt', pressAt: 0.2, fov: 56, label: 'press +0.2 s' },
    { scn: 'opening', theme: 'lava', t: 0.06, fov: 56, label: 'opening 0.06 s' },
    { scn: 'opening', theme: 'lava', t: 0.13, fov: 56, label: 'opening 0.13 s' },
    { scn: 'opening', theme: 'lava', t: 0.5, fov: 56, label: 'open (sheen)' }] },
  pressZoom: { nx: 4, ny: 2, w: 420, h: 300, cells: [
    ...[0, 0.015, 0.03, 0.06, 0.1, 0.16, 0.3].map((t) => ({ scn: 'menu', theme: 'nebula', mode: 'blackhole', press: 'mode-sculpt', pressAt: t || 0.0001,
      focus: 'mode-sculpt', fov: 26, label: `press +${t} s` })),
    { scn: 'menu', theme: 'nebula', hover: 'mode-sculpt', hoverZ: -0.006, focus: 'mode-sculpt', fov: 26, label: 'finger pushed in 6 mm' }] },
  wrist: { nx: 3, ny: 1, w: 640, h: 480, cells: [
    { scn: 'wrist', theme: 'nebula', label: 'wrist button idle' },
    { scn: 'wrist', theme: 'nebula', prox: 0.03, label: 'finger 3 cm away' },
    { scn: 'wrist', theme: 'lava', open: true, prox: 0.05, label: 'menu open (x)' }] },
  hud: { nx: 2, ny: 2, w: 800, h: 520, cells: [
    { scn: 'hud', theme: 'nebula', hint: 'Close your hand to pull the orbs in.\nSnap it wide open to blow them up.', label: 'hint (nebula)' },
    { scn: 'hud', theme: 'lava', title: 'Black Hole', sub: 'Pull · Carry · Explode', t: 0.5, label: 'title (lava)' },
    { scn: 'hud', theme: 'toxic', mode: 'vacuum', score: 1287, combo: 12, t: 0.6, label: 'score + combo (toxic)' },
    { scn: 'hud', theme: 'pearl', mode: 'vacuum', score: 98, combo: 3, score2: 103, combo2: 4, t2: 0.06,
      hint: 'Close your hand to vacuum the orbs.\nThey keep coming back. Accent orbs are worth 5.', label: 'score pop + hint (pearl)' }] },
  hudThemes: { nx: 4, ny: 2, w: 480, h: 320, cells: THEMES.map((t) => ({ scn: 'hud', theme: t, mode: 'vacuum', score: 4210, combo: 7,
    hint: 'Push the orbs with your fingers.\nMake a fist to grab, pinch to pull strands.', label: t })) },
  pt: { nx: 3, ny: 1, w: 640, h: 420, cells: [
    { scn: 'menu', theme: 'candy', pt: true, hover: 'mode-blackhole', fov: 56, label: 'passthrough menu' },
    { scn: 'hud', theme: 'ocean', pt: true, mode: 'vacuum', score: 56, combo: 5, hint: 'Close your hand to vacuum the orbs.', label: 'passthrough hud' },
    { scn: 'wrist', theme: 'gold', pt: true, prox: 0.02, label: 'passthrough wrist' }] },
};

(async () => {
  const port = process.argv[2] || '8080';
  let names = process.argv.slice(3);
  const doTests = !names.length || names.includes('tests');
  names = names.filter((n) => n !== 'tests');
  if (!process.argv.slice(3).length) names = Object.keys(PLANS);
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems = [];
  page.on('console', (m) => {
    const t = m.text();
    if (/GPU stall due to ReadPixels|unavailable:/.test(t)) return;
    if (m.type() === 'error' || m.type() === 'warning' || /shader|THREE/i.test(t)) problems.push(`${m.type()}: ${t}`);
  });
  page.on('pageerror', (e) => problems.push('exception: ' + e.message));
  await page.goto(`http://127.0.0.1:${port}/tools/dev/ui.html`);
  await page.waitForFunction(() => window.__H && window.__H.ready === true, null, { timeout: 90000 });
  const meta = await page.evaluate(() => ({ views: window.__H.hasViews, fonts: window.__H.fonts }));
  console.log('views', JSON.stringify(meta.views), 'fonts', meta.fonts.join(', ') || '(fallback)');
  const outDir = path.join(__dirname, '..', '..', 'test-output');
  fs.mkdirSync(outDir, { recursive: true });
  let failed = 0;
  if (doTests) {
    const res = await page.evaluate(() => window.__H.pokeTests());
    for (const r of res) { console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.extra ? '  ' + r.extra : ''}`); if (!r.pass) failed++; }
    console.log(`poke tests: ${res.length - failed}/${res.length} passed`);
  }
  for (const name of names) {
    const p = PLANS[name];
    if (!p) { console.log('unknown plan', name); continue; }
    const t0 = Date.now();
    const r = await page.evaluate(([c, nx, ny, w, h]) => window.__H.grid(c, nx, ny, w, h), [p.cells, p.nx, p.ny, p.w, p.h]);
    const file = path.join(outDir, `ui-${name}.png`);
    fs.writeFileSync(file, Buffer.from(r.url.split(',')[1], 'base64'));
    console.log('wrote', file, `${Date.now() - t0} ms`, 'calls', r.info.map((i) => i.calls).join('/'));
  }
  if (problems.length) { console.log('--- console problems ---'); for (const l of [...new Set(problems)]) console.log(l); }
  else console.log('no console errors');
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
