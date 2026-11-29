// Playwright check of src/desktop.js through tools/dev/hands.html (dev harness, input builder).
// Usage: http-server -c-1 -p 8123 <project root> &  node tools/dev/desktop-check.cjs 8123
const { chromium } = require('playwright');
const path = require('path');

const port = process.argv[2] || '8123';
const base = `http://localhost:${port}/tools/dev/hands.html`;
const out = path.join(__dirname, '..', '..', 'test-output');
let fails = 0;
const check = (name, ok, info = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };

(async () => {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  // ---------------- mouse ----------------
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(base);
    await page.waitForFunction(() => window.__H && window.__H.ready);
    await page.evaluate(() => __H.pause(true));
    const S = () => page.evaluate(() => {
      const st = __H.desktop.hand, c = __H.camera;
      return { present: st.present, hold: st.hold, strength: st.strength, openness: st.openness, pinch: st.pinch, palm: { ...st.palm }, normal: { ...st.normal },
        vel: Math.hypot(st.vel.x, st.vel.y, st.vel.z), cam: c.position.toArray(), fov: c.fov, colliders: st.colliderCount, events: __H.events.slice() };
    });
    const F = (k = 1) => page.evaluate((k) => __H.frame(k), k);
    await F(2);
    let s = await S();
    check('default camera at head (0, 1.45, 0.3), fov kept at 60 on a wide screen', Math.abs(s.cam[0]) < 1e-3 && Math.abs(s.cam[1] - 1.45) < 1e-3 && Math.abs(s.cam[2] - 0.3) < 1e-3 && Math.abs(s.fov - 60) < 1e-6 && !s.present,
      `cam ${s.cam.map((v) => v.toFixed(3))}, fov ${s.fov}`);
    await page.mouse.move(640, 360);
    await F(5);
    s = await S();
    check('mouse at screen centre -> hand present on the anchor plane, one 0.03 m collider', s.present && Math.hypot(s.palm.x, s.palm.y - 1.15, s.palm.z + 0.45) < 0.01 && s.colliders === 1,
      `palm ${[s.palm.x, s.palm.y, s.palm.z].map((v) => v.toFixed(3))}`);
    await page.mouse.move(800, 300, { steps: 4 });
    await F(3);
    s = await S();
    check('mouse right/up moves the hand right/up', s.palm.x > 0.05 && s.palm.y > 1.17, `palm ${[s.palm.x, s.palm.y, s.palm.z].map((v) => v.toFixed(3))}`);
    await page.mouse.move(640, 360);
    await F(3);
    await page.mouse.down();
    await F(4);
    const early = await S();
    await F(40);
    s = await S();
    await page.screenshot({ path: path.join(out, 'desktop-hold.png') });
    check('hold left -> close, openness eases to 0, strength ramps to 1', early.hold && early.strength < 0.5 && s.hold && s.strength > 0.95 && s.openness < 0.02 && s.events.includes('close'),
      `after 4 frames strength ${early.strength.toFixed(2)} open ${early.openness.toFixed(2)}; after 44: ${s.strength.toFixed(2)} / ${s.openness.toFixed(3)}`);
    await page.mouse.up();
    await F(2);
    s = await S();
    check('release left -> release event, hold off', !s.hold && s.events[s.events.length - 1] === 'release', `events ${s.events.join(',')}`);
    await F(30);
    // right click = snap
    await page.mouse.down({ button: 'right' });
    await page.mouse.up({ button: 'right' });
    await F(2);
    s = await S();
    check('right click -> snap power 1', s.events[s.events.length - 1] === 'snap 1.00', `events ${s.events.slice(-3).join(',')}`);
    await F(40);
    // hold + right click (chorded) -> snap and the hold stays off until left is released
    await page.mouse.down();
    await F(20);
    await page.mouse.down({ button: 'right' });
    await page.mouse.up({ button: 'right' });
    await F(10);
    const afterChord = await S();
    await page.mouse.up();
    await F(2);
    await page.mouse.down();
    await F(5);
    const reclose = await S();
    await page.mouse.up();
    await F(2);
    const tail = afterChord.events.slice(-2).join(',');
    check('left held + right click -> snap (no release), hand stays open until left is pressed again', tail === 'close,snap 1.00' && !afterChord.hold && reclose.hold,
      `events ${afterChord.events.slice(-3).join(',')} then hold ${reclose.hold}`);
    await page.screenshot({ path: path.join(out, 'desktop-after-snap.png') });
    await F(60);
    // Space = snap
    await page.keyboard.press('Space');
    await F(2);
    s = await S();
    check('Space -> snap', s.events[s.events.length - 1] === 'snap 1.00');
    // Sculpt: Space held = pinch
    await page.evaluate(() => __H.setMode('sculpt'));
    await page.keyboard.down('Space');
    await F(3);
    const pin = await S();
    await page.keyboard.up('Space');
    await F(3);
    const unpin = await S();
    check('Sculpt: Space held = pinch (no snap)', pin.pinch && !unpin.pinch && pin.events.slice(-1)[0] === 'pinchStart' && unpin.events.slice(-1)[0] === 'pinchEnd', `${pin.events.slice(-2)} / ${unpin.events.slice(-1)}`);
    await page.evaluate(() => __H.setMode('blackhole'));
    // wheel pushes the hand deeper
    const before = await S();
    await page.mouse.wheel(0, -300);
    await F(40);
    const deeper = await S();
    const dz0 = Math.hypot(before.palm.x - before.cam[0], before.palm.y - before.cam[1], before.palm.z - before.cam[2]);
    const dz1 = Math.hypot(deeper.palm.x - deeper.cam[0], deeper.palm.y - deeper.cam[1], deeper.palm.z - deeper.cam[2]);
    check('wheel up pushes the hand deeper', dz1 > dz0 + 0.1, `distance from eye ${dz0.toFixed(3)} -> ${dz1.toFixed(3)} m`);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 400);
    await F(60);
    const closest = await S();
    const dz2 = Math.hypot(closest.palm.x - closest.cam[0], closest.palm.y - closest.cam[1], closest.palm.z - closest.cam[2]);
    check('wheel down pulls it closer but never nearer than 0.3 m', dz2 < dz0 && dz2 >= 0.299, `${dz2.toFixed(3)} m`);
    await page.mouse.wheel(0, -600);
    await F(40);
    // right drag = orbit, hand hidden while orbiting
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(700, 360, { steps: 3 });
    await F(1);
    const mid = await S();
    await page.mouse.move(900, 300, { steps: 6 });
    await page.mouse.up({ button: 'right' });
    await F(60);
    s = await S();
    // dragging right orbits the camera to the left (the scene turns with the drag); dragging up lowers it
    check('right drag orbits the camera (no snap), hand hidden during the drag', s.cam[0] < -0.2 && s.cam[1] < 1.4 && !mid.present && s.events.slice(-1)[0] !== 'snap 1.00',
      `cam ${s.cam.map((v) => v.toFixed(2))}`);
    await page.screenshot({ path: path.join(out, 'desktop-orbit.png') });
    // keep looking at the anchor, camera inside the box
    const look = await page.evaluate(() => { const c = __H.camera; const d = new c.position.constructor(); c.getWorldDirection(d); const a = __H.anchor; const t = [a.x - c.position.x, a.y - c.position.y, a.z - c.position.z]; const l = Math.hypot(...t); return (d.x * t[0] + d.y * t[1] + d.z * t[2]) / l; });
    check('camera keeps looking at the anchor', look > 0.9999, `cos ${look.toFixed(6)}`);
    // orbit limits: huge drags stay inside the glass box
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(-2000, 2000, { steps: 10 });
    await page.mouse.up({ button: 'middle' });
    await F(120);
    s = await S();
    const inside = Math.abs(s.cam[0]) <= 1.3 - 0.13 && s.cam[1] > 0.13 && s.cam[1] < 2.27 && s.cam[2] < 1.1 - 0.13 && s.cam[2] > -1.5 + 0.13;
    check('middle drag orbits; extreme drags keep the camera inside the glass box', inside, `cam ${s.cam.map((v) => v.toFixed(2))}`);
    await page.screenshot({ path: path.join(out, 'desktop-orbit-limit.png') });
    // disabled (XR): input ignored, camera untouched
    await page.evaluate(() => { __H.desktop.enabled = false; __H.camera.position.set(9, 9, 9); });
    await page.mouse.down();
    await F(5);
    const dis = await S();
    await page.mouse.up();
    check('enabled = false: hand absent, camera untouched, no events', !dis.present && !dis.hold && dis.cam[0] === 9);
    await page.evaluate(() => { __H.desktop.enabled = true; __H.desktop.resetView(true); });
    await F(3);
    s = await S();
    check('re-enabled + resetView(true): back at the default view', Math.abs(s.cam[1] - 1.45) < 1e-3 && Math.abs(s.cam[2] - 0.3) < 1e-3);
    // portrait phone: FOV widens to keep ~54° horizontally
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => dispatchEvent(new Event('resize')));
    await F(2);
    s = await S();
    const hfov = 2 * Math.atan(Math.tan((s.fov * Math.PI) / 360) * (390 / 844)) * 180 / Math.PI;
    check('portrait 390×844: vertical FOV widened, horizontal ≥ 50°', s.fov > 80 && s.fov <= 92 && hfov >= 49.9, `vfov ${s.fov.toFixed(1)}°, hfov ${hfov.toFixed(1)}°`);
    await page.screenshot({ path: path.join(out, 'desktop-portrait.png') });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => dispatchEvent(new Event('resize')));
    await F(2);
    s = await S();
    check('back to landscape: FOV restored to 60', Math.abs(s.fov - 60) < 1e-6, `fov ${s.fov}`);
    // allocation check: frames after warm-up allocate nothing measurable
    const heap = await page.evaluate(() => {
      if (!performance.memory) return null;
      __H.frame(200); const a = performance.memory.usedJSHeapSize; for (let i = 0; i < 2000; i++) __H.desktop.update(1 / 72); return performance.memory.usedJSHeapSize - a;
    });
    console.log(`info  heap delta over 2000 desktop.update() calls: ${heap === null ? 'n/a' : (heap / 1024).toFixed(1) + ' KB'}`);
    const cost = await page.evaluate(() => { const t = performance.now(); for (let i = 0; i < 5000; i++) __H.desktop.update(1 / 72); return (performance.now() - t) / 5000; });
    check('desktop.update() cost < 0.05 ms', cost < 0.05, `${(cost * 1000).toFixed(1)} µs`);
    await page.close();
  }
  // ---------------- touch ----------------
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base);
    await page.waitForFunction(() => window.__H && window.__H.ready);
    await page.evaluate(() => __H.pause(true));
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i + 1 })) });
    const F = (k = 1) => page.evaluate((k) => __H.frame(k), k);
    const S = () => page.evaluate(() => { const st = __H.desktop.hand; return { present: st.present, hold: st.hold, strength: st.strength, events: __H.events.slice(), cam: __H.camera.position.toArray() }; });
    await touch('touchStart', [[195, 422]]);
    await F(30);
    let s = await S();
    await page.screenshot({ path: path.join(out, 'desktop-touch-hold.png') });
    check('one finger held = closed hand', s.present && s.hold && s.strength > 0.9);
    await touch('touchEnd', []);
    await F(30);
    s = await S();
    check('finger lifted = release, hand fades out', !s.hold && !s.present && s.events.slice(-1)[0] === 'release', `${s.events.slice(-2)}`);
    // quick second-finger tap while holding = snap
    await touch('touchStart', [[195, 422]]);
    await F(20);
    // (quick gestures render a single slow software frame in between so they stay inside the tap windows)
    await touch('touchStart', [[195, 422], [260, 500]]);
    await F(1);
    await touch('touchEnd', [[195, 422]]);
    await F(3);
    s = await S();
    check('second-finger tap while holding = snap', s.events.slice(-2).join(',') === 'close,snap 1.00' && !s.hold, `${s.events.slice(-3)}`);
    await touch('touchEnd', []);
    await F(30);
    // double tap = snap
    await touch('touchStart', [[200, 400]]); await F(1); await touch('touchEnd', []); await F(1);
    await touch('touchStart', [[205, 405]]); await F(3);
    s = await S();
    check('double tap = snap', s.events.slice(-1)[0] === 'snap 1.00' && !s.hold, `${s.events.slice(-4)}`);
    await touch('touchEnd', []);
    await F(30);
    // two-finger drag = orbit (no snap)
    const n0 = (await S()).events.length;
    await touch('touchStart', [[150, 400]]);
    await touch('touchStart', [[150, 400], [250, 400]]);
    for (let i = 1; i <= 10; i++) { await touch('touchMove', [[150 + i * 15, 400 - i * 4], [250 + i * 15, 400 - i * 4]]); await F(1); }
    await touch('touchEnd', [[300, 360]]);
    await touch('touchEnd', []);
    await F(60);
    s = await S();
    const newEv = s.events.slice(n0);
    check('two-finger drag orbits the camera, no snap', s.cam[0] < -0.1 && !newEv.includes('snap 1.00'), `cam ${s.cam.map((v) => v.toFixed(2))} events ${newEv}`);
    await ctx.close();
  }
  // ---------------- synthetic pose gallery ----------------
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + '?poses=1');
    await page.waitForFunction(() => window.__H && window.__H.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, 'hand-poses.png') });
    const t = await page.evaluate(() => __H.trackers.map((x) => ({ k: x.kind, h: x.st.hold, p: x.st.pointing, pi: x.st.pinch, f: x.st.fist })));
    const ok = t.every((x) => (x.k === 'fist' ? x.h && x.f : !x.h) && (x.k === 'point') === x.p && (x.k === 'pinch') === x.pi);
    check('pose gallery: fist holds, point points, pinch pinches (both hands)', ok, JSON.stringify(t));
    await page.close();
  }
  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  console.log(fails ? `${fails} FAILED` : 'all passed');
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
