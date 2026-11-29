// Dev: robustness / cost checks for src/env.js + src/hands-view.js, through tools/dev/env.html.
// usage: node tools/dev/env-check.cjs <port>     (serve the project root on <port> first)
//   - garbage input (NaN poses, missing sim, junk events, odd sources) never throws and never writes NaN
//   - draw calls / triangles of env + hands in typical scenes
//   - CPU time of env.update + hands.update, and JS heap growth over many frames (should be ~0: no allocation)
const { chromium } = require('playwright');

(async () => {
  const port = process.argv[2] || '8080';
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  const errors = [];
  page.on('console', (m) => { const t = m.text(); if (/ReadPixels|sky bake/.test(t)) return; if (m.type() === 'error' || m.type() === 'warning') errors.push(t); });
  page.on('pageerror', (e) => errors.push('exception: ' + e.message));
  await page.goto(`http://127.0.0.1:${port}/tools/dev/env.html?w=800&h=500`);
  await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });

  const res = await page.evaluate(() => {
    const H = window.__H;
    const { env, hv, sim, hands, renderer, scene, camera } = H;
    const gl = renderer.getContext();
    const out = { robust: [], calls: {}, perf: {} };
    const hasNaN = (arr) => { for (let i = 0; i < arr.length; i++) if (arr[i] !== arr[i]) return true; return false; };
    const vecNaN = (u) => Object.values(u).some((x) => x && x.value && typeof x.value === 'object' && 'x' in x.value &&
      [x.value.x, x.value.y, x.value.z, x.value.w].some((v) => v !== undefined && v !== v));
    const check = (name, fn) => {
      let ok = true, msg = '';
      try {
        fn();
        renderer.render(scene, camera);
        const e = gl.getError();
        if (e) { ok = false; msg += ' gl error ' + e; }
        for (const a of [hv._sA, hv._sB, hv._sN, hv._pP, hv._pN, hv._pC, hv._pT, hv._cA, hv._cD, hv._cC, env._rHit, env._rInfo]) {
          if (hasNaN(a)) { ok = false; msg += ' NaN in instance data'; break; }
        }
        if (vecNaN(env._fu) || vecNaN(env._gu) || vecNaN(hv._hu)) { ok = false; msg += ' NaN uniform'; }
      } catch (err) { ok = false; msg = 'threw ' + err.message; }
      out.robust.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${msg}`);
    };
    H.SCENES.bh(150);
    check('env.update without ctx', () => { env.update(1 / 72); env.update(1 / 72, {}); env.update(NaN, { sim }); });
    check('hands.update without hands / sim', () => { hv.update(1 / 72); hv.update(1 / 72, [null, undefined], null); hv.update(1 / 72, [], sim); });
    check('ripples: NaN, far outside, huge speed, corners', () => {
      env.ripple(NaN, 1, 1, 2); env.ripple(0, Infinity, 0, 2); env.ripple(50, 1, -40, 1e9); env.ripple(1.3, 2.4, -1.5, 3);
      env.ripple(0, 0, 0, NaN); for (let i = 0; i < 40; i++) env.ripple(Math.sin(i), 1 + Math.cos(i) * 0.5, -1.5, i * 0.2);
      env.update(1 / 72, { sim, hands });
    });
    check('NaN joints / palm / normal', () => {
      hands[1].joints[30] = NaN; hands[0].palm.x = NaN; hands[1].normal.y = NaN;
      hv.update(1 / 72, hands, sim); env.update(1 / 72, { sim, hands });
    });
    H.SCENES.bh(150);
    check('NaN sim fields', () => {
      sim.core[1].x = NaN; sim.ballR[1] = NaN; sim.held[1] = NaN; sim.inflow[1] = NaN; sim.centroid.y = NaN; sim.blobRadius = NaN;
      sim.box = { ...sim.box, cx: NaN, yaw: NaN };
      hv.update(1 / 72, hands, sim); env.update(1 / 72, { sim, hands });
    });
    H.SCENES.bh(150);
    check('junk events', () => {
      sim.events.push(null, { type: 'explode', hand: 7 }, { type: 'explode', hand: 1, x: NaN }, { type: 'consume', hand: 0 },
        { type: 'grab', hand: 1 }, { type: 'explode', hand: 0, x: 0, y: 1, z: 0, nx: 0, ny: 0, nz: 0 });
      hv.update(1 / 72, hands, sim);
    });
    check('odd sources and presence', () => {
      hands[0].source = 'controller'; hands[0].presence = NaN; hands[1].source = 'weird'; hands[1].presence = 7;
      hv.update(1 / 72, hands, sim);
      hands[0].source = 'mouse'; hands[0].presence = 1; hands[0].openness = NaN; hands[0].strength = -3;
      hv.update(1 / 72, hands, sim);
      hands[1].source = 'hand'; hands[1].radii.fill(NaN); hands[1].presence = 1;
      hv.update(1 / 72, hands, sim);
    });
    check('mode switches mid-action', () => {
      for (const m of ['vacuum', 'sculpt', 'blackhole', 'nonsense']) { sim.mode = m; hv.update(1 / 72, hands, sim); env.update(1 / 72, { sim, hands }); }
    });
    check('theme + passthrough churn', () => {
      for (const t of ['lava', 'prism', 'pearl', 'nope']) { env.setTheme(t); hv.setTheme(t); env.update(0.3, { sim, hands }); hv.update(0.3, hands, sim); }
      env.setPassthrough(true); hv.setPassthrough(true); hv.update(1 / 72, hands, sim); env.setPassthrough(false); hv.setPassthrough(false);
      env.setTheme('nebula'); hv.setTheme('nebula'); H.advance(1);
    });

    // draw calls / triangles (env + hands only, then everything)
    const count = (scn, args, only) => {
      H.SCENES[scn](...(args || [])); H.advance(0.3);
      if (only && H.ov) H.ov.object.visible = false;
      renderer.info.reset(); renderer.info.autoReset = false;
      renderer.render(scene, camera);
      const r = { calls: renderer.info.render.calls, tris: renderer.info.render.triangles, pts: renderer.info.render.points };
      renderer.info.autoReset = true;
      if (H.ov) H.ov.object.visible = true;
      return r;
    };
    out.calls.idleEnvHands = count('idle', [], true);
    out.calls.bhEnvHands = count('bh', [150], true);
    out.calls.vacEnvHands = count('vac', [], true);
    out.calls.bhAll = count('bh', [150], false);
    env.ripple(0, 1.3, -1.5, 3); out.calls.rippleEnvHands = count('idle', [], true);

    // CPU cost of update()
    H.SCENES.bh(150);
    const N = 3000;
    let t0 = performance.now();
    for (let i = 0; i < N; i++) env.update(1 / 72, { sim, hands });
    out.perf.envUpdateUs = ((performance.now() - t0) / N * 1000).toFixed(2);
    t0 = performance.now();
    for (let i = 0; i < N; i++) hv.update(1 / 72, hands, sim, camera);
    out.perf.handsUpdateUs = ((performance.now() - t0) / N * 1000).toFixed(2);
    // heap growth over many frames (both views, with a theme fade and events in flight)
    const heap = () => { if (window.gc) window.gc(); return performance.memory ? performance.memory.usedJSHeapSize : 0; };
    env.setTheme('lava'); hv.setTheme('lava');
    for (let i = 0; i < 500; i++) { env.update(1 / 72, { sim, hands }); hv.update(1 / 72, hands, sim, camera); }
    const h0 = heap();
    for (let i = 0; i < 20000; i++) {
      if (i % 50 === 0) env.ripple(Math.sin(i), 1.2, -1.5, 2);
      env.update(1 / 72, { sim, hands }); hv.update(1 / 72, hands, sim, camera);
    }
    const h1 = heap();
    out.perf.heapGrowthBytesPer1000Frames = Math.round((h1 - h0) / 20);
    out.perf.gc = !!window.gc;
    return out;
  });
  for (const l of res.robust) console.log(l);
  console.log('draw calls / triangles:', JSON.stringify(res.calls));
  console.log('cost:', JSON.stringify(res.perf));
  console.log(errors.length ? 'console errors:\n' + [...new Set(errors)].join('\n') : 'no console errors');
  await browser.close();
  process.exit(res.robust.some((l) => l.startsWith('FAIL')) || errors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
