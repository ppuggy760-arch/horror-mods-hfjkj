// Level Maker check for Scooter Mayhem: plays custom levels with every kind of object, then drives the
// editor like a player would (tabs, placing, dragging, materials, drawing ground, uploading pictures, saving,
// sharing, test runs) and feeds it hostile level data. Built-in levels are covered by level-check.mjs.
//
// Usage: npm run check:maker      (about 30 s; needs the same Playwright setup as npm run check)

import { chromium } from 'playwright';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL = pathToFileURL(path.join(root, 'index.html')).href;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const launch = { args: ['--no-sandbox'] };
if (process.env.CHROME_PATH) launch.executablePath = process.env.CHROME_PATH;
const b = await chromium.launch(launch);
const errs = [];

// pictures to upload, drawn by the browser itself
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-maker-')), STICKER = path.join(tmp, 'sticker.png'), BG = path.join(tmp, 'background.jpg');
{
  const p = await b.newPage();
  const [png, jpg] = await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 400; c.height = 300; const x = c.getContext('2d');
    x.fillStyle = '#ff3c8c'; x.beginPath(); x.ellipse(200, 150, 180, 130, 0, 0, 7); x.fill(); const png = c.toDataURL('image/png');
    c.width = 1600; c.height = 900; const g = x.createLinearGradient(0, 0, 0, 900); g.addColorStop(0, '#28145a'); g.addColorStop(1, '#8a4a9a'); x.fillStyle = g; x.fillRect(0, 0, 1600, 900);
    return [png, c.toDataURL('image/jpeg', 0.85)]; });
  fs.writeFileSync(STICKER, Buffer.from(png.split(',')[1], 'base64')); fs.writeFileSync(BG, Buffer.from(jpg.split(',')[1], 'base64'));
  await p.close();
}

console.log('Objects in play');
{
  const p = await b.newPage({ viewport: { width: 960, height: 540 } }); p.on('pageerror', e => errs.push(e.message));
  await p.goto(URL); await p.waitForFunction(() => window.__SM && window.__SM.LEVELS);
  await p.evaluate(() => { window.requestAnimationFrame = () => 0; });
  // ride with the balancing autopilot from level-check; returns what happened
  const ride = (lv, T, shot) => p.evaluate(([lv, T]) => {
    const S = window.__SM; S.ed.setCustom(lv); S.start(-1); const G = S.G, IN = S.IN, gy = S.groundY;
    const ga = x => Math.atan2(gy(x + 0.3) - gy(x - 0.3), 0.6); let maxX = 0;
    while (G.simT < T && !G.dead && !G.bailed && !G.won) { const f = G.frame, x = f.getPosition().x; IN.gas = 1;
      const onG = f.getPosition().y - gy(x) < 0.6, e = f.getAngle() - (onG ? ga(x) : 0.1) + f.getAngularVelocity() * 0.25; IN.fwd = e > 0.12 ? 1 : 0; IN.back = e < -0.12 ? 1 : 0;
      S.step(1); maxX = Math.max(maxX, G.chest.body.getPosition().x); }
    for (const k in IN) IN[k] = 0;
    return { won: G.won, dead: G.dead, bailed: G.bailed, cause: G.cause, t: +G.simT.toFixed(1), maxX: +maxX.toFixed(1), y: +G.chest.body.getPosition().y.toFixed(2), objs: G.objs.length, solids: G.solids };
  }, [lv, T]);
  const base = { name: 'Objects', theme: 'suburb', haz: [], fin: null };

  // 1. a wedge up onto a long fixed platform, then off the end: blocks are rideable
  let lv = Object.assign({}, base, { track: [{ k: 'flat', l: 60 }], obj: [{ k: 'wedge', x: 14, y: 0.61, w: 4, h: 1.2, a: 0, m: 'stone', f: 1 }, { k: 'box', x: 22, y: 0.6, w: 12, h: 1.2, a: 0, m: 'wood', f: 1 }] });
  let r = await ride(lv, 12);
  ok(r.solids && (r.won || r.maxX > 30), 'rides up a wedge, across a platform and off: ' + JSON.stringify(r));

  // 2. drawn ground: a ramp line up into the air and a floating line to land on
  lv = Object.assign({}, base, { track: [{ k: 'flat', l: 70 }], obj: [{ k: 'line', pts: [[10, 0.02], [14, 0.6], [18, 1.6]] }, { k: 'line', pts: [[22, 1.1], [30, 1.0], [38, 0.5], [44, 0.02]] }] });
  r = await ride(lv, 14);
  ok(r.won || r.maxX > 46, 'rides drawn ground: ' + JSON.stringify(r));

  // 3. a cannon aimed at the rider
  lv = Object.assign({}, base, { track: [{ k: 'flat', l: 60 }], obj: [{ k: 'cannon', x: 26, y: 0.26, a: 180, p: 1.2, v: 18, o: 0 }] });
  r = await ride(lv, 12);
  ok(r.dead || r.bailed, 'cannon knocks the rider down: ' + JSON.stringify(r));
  const fired = await p.evaluate(() => window.__SM.G.objs[0].proj.length);
  ok(fired >= 1, 'cannon has fired ' + fired + ' shots');

  // 4. a spear gun at chest height
  lv = Object.assign({}, base, { track: [{ k: 'flat', l: 60 }], obj: [{ k: 'spear', x: 24, y: 1.4, a: 174, p: 0.8, v: 26, o: 0 }] });
  r = await ride(lv, 12);
  const sp = await p.evaluate(() => { const G = window.__SM.G, O = G.objs[0]; return { n: O.proj.length, stuck: O.proj.filter(q => q.stuck).length, wounds: G.partList.reduce((n, q) => n + q.wounds.length, 0) }; });
  ok((r.dead || r.bailed) && sp.n >= 1 && sp.stuck >= 1, 'spear gun skewers the rider: ' + JSON.stringify(r) + ' ' + JSON.stringify(sp));

  // 5. an exploding barrel on the track, and a second one next to it (chain reaction)
  lv = Object.assign({}, base, { track: [{ k: 'flat', l: 60 }], obj: [{ k: 'tnt', x: 20, y: 0.43, a: 0 }, { k: 'tnt', x: 22, y: 0.43, a: 0 }] });
  r = await ride(lv, 8); await p.evaluate(() => window.__SM.step(30));
  const tnt = await p.evaluate(() => window.__SM.G.objs.map(O => !!O.gone));
  ok((r.dead || r.bailed) && tnt.every(Boolean), 'barrels blow up (and set each other off): ' + JSON.stringify(r) + ' gone=' + tnt);

  // 6. spike strip on a ceiling (upside down) and on a slope; a loose ball rolling; decorations on all layers
  lv = Object.assign({}, base, { theme: 'night', track: [{ k: 'flat', l: 30 }, { k: 'up', l: 10, h: 2 }, { k: 'flat', l: 30 }], obj: [
    { k: 'box', x: 20, y: 4.2, w: 8, h: 0.4, a: 0, m: 'metal', f: 1 }, { k: 'fspk', x: 20, y: 3.98, w: 7, a: 180 }, { k: 'fspk', x: 37, y: 1.1, w: 3, a: 11 },
    { k: 'circle', x: 30, y: 3, r: 0.6, m: 'stone', f: 0 }, { k: 'deco', d: 'tree', x: 8, y: 0, s: 1, a: 0, fl: 0, ly: 0, t: '' }, { k: 'deco', d: 'text', x: 12, y: 0, s: 1, a: 0, fl: 0, ly: 1, t: 'Mind your head' },
    { k: 'deco', d: 'lamp', x: 15, y: 0, s: 1, a: 0, fl: 1, ly: 1, t: '' }, { k: 'deco', d: 'cone', x: 17, y: 0, s: 1.5, a: 0, fl: 0, ly: 2, t: '' }, { k: 'deco', d: 'skull', x: 26, y: 0, s: 1, a: 0, fl: 0, ly: 1, t: '' },
    { k: 'deco', d: 'warn', x: 4, y: 0, s: 1, a: 0, fl: 0, ly: 1, t: '' }, { k: 'deco', d: 'arrow', x: 6, y: 0, s: 1, a: 0, fl: 0, ly: 1, t: '' }, { k: 'deco', d: 'pine', x: 28, y: 0, s: 1, a: 0, fl: 0, ly: 0, t: '' }, { k: 'deco', d: 'rock', x: 10, y: 0, s: 1, a: 0, fl: 0, ly: 1, t: '' }] });
  r = await ride(lv, 14);
  ok(r.t > 0, 'level with ceiling spikes, a loose ball and every decoration runs: ' + JSON.stringify(r));

  // 7. own pictures and background (made in the page)
  const pics = await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 320; c.height = 200; const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 320, 200); g.addColorStop(0, '#ff3a8c'); g.addColorStop(1, '#3a7bff'); x.fillStyle = g; x.fillRect(0, 0, 320, 200); x.fillStyle = '#fff'; x.font = '48px sans-serif'; x.fillText('MY PIC', 60, 120);
    const pic = c.toDataURL('image/png'); x.fillStyle = '#1c6b3a'; x.fillRect(0, 0, 320, 200); x.fillStyle = '#ffe14a'; x.beginPath(); x.arc(250, 50, 30, 0, 7); x.fill(); return [pic, c.toDataURL('image/jpeg', 0.8)]; });
  lv = Object.assign({}, base, { track: [{ k: 'flat', l: 40 }], imgs: { iabc: pics[0], ibg: pics[1] }, bg: 'ibg', obj: [{ k: 'pic', i: 'iabc', x: 12, y: 2, s: 4, a: -8, ly: 1 }] });
  await p.evaluate(lv => { const S = window.__SM; S.ed.setCustom(lv); S.start(-1); }, lv);
  ok((await p.evaluate(() => window.__SM.G.bgImg)) === 'ibg', 'background picture used');
  const dropped = await p.evaluate(lv => { const S = window.__SM; return S.ed.decode(S.ed.code(Object.assign({ haz: [], fin: null }, lv))); }, lv);
  ok(dropped && dropped.obj.length === 0 && !dropped.bg && Object.keys(dropped.imgs).length === 0, 'share codes leave own pictures out');

  await p.close();
}

console.log('\nThe editor');
{
  const ctx = await b.newContext({ viewport: { width: 960, height: 540 } });
  const p = await ctx.newPage(); p.on('pageerror', e => errs.push(e.message)); p.on('dialog', d => { errs.push('native dialog: ' + d.message()); d.dismiss(); });
  await p.goto(URL); await p.waitForFunction(() => window.__SM && window.__SM.LEVELS); await p.waitForTimeout(500);
  const lv = () => p.evaluate(() => window.__SM.ed.lvl), sel = () => p.evaluate(() => JSON.stringify(window.__SM.ed.sel));
  const tab = async t => { await p.locator(`#edTabs [data-tab="${t}"]`).click(); await p.waitForTimeout(40); };
  const add = async (t, a) => { await tab(t); await p.locator(`#edItems [data-add="${a}"]`).click(); await p.waitForTimeout(60); };
  const setCam = (x, y, z) => p.evaluate(([x, y, z]) => { const S = window.__SM; if (z) S.setZoom(z); S.cam.x = x; S.cam.y = y; }, [x, y, z]);
  const slide = (k, v) => p.evaluate(([k, v]) => { const r = document.querySelector(`#edPanel input[data-k="${k}"]`); r.value = v; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); }, [k, v]);

  ok(await p.locator('#levels .lv').count() === 8, 'menu shows 7 levels + Level Maker');
  await p.locator('#levels .lv.mk').click(); await p.waitForTimeout(300);
  ok(await p.locator('#ed').isVisible() && (await lv()).track.length === 6, 'editor opens with the example level');
  ok(await p.locator('#edTabs .tab').count() === 7, 'seven tabs: ' + (await p.locator('#edTabs').textContent()));

  // track pieces still work and shift what comes after
  await add('track', 'p:ramp'); await add('track', 'p:spikepit');
  let L = await lv(); ok(L.track.length === 8 && L.track[7].s === 1, 'Ramp and Spike pit added');
  const sawX0 = L.haz[0].x;
  await setCam(16, 1.5); await p.waitForTimeout(40);
  const tp = await p.evaluate(() => { const S = window.__SM, x = 13.5; return S.ed.toScreen(x, S.groundY(x) - 0.3); });
  await p.mouse.click(tp.x, tp.y); await p.waitForTimeout(60);
  ok(await sel() === '{"t":"p","i":1}', 'tapping the track selects a piece');
  await add('track', 'p:flat'); L = await lv();
  ok(Math.abs(L.haz[0].x - (sawX0 + 10)) < 0.01, 'inserting a piece shifts hazards after it');

  // weapons
  await setCam(30, 1.5, 0.7); await p.waitForTimeout(40);
  await add('weapons', 'o:cannon'); L = await lv();
  const cn = L.obj[L.obj.length - 1];
  ok(cn.k === 'cannon' && (await p.locator('#edPanel h3').textContent()) === 'Cannon' && await p.locator('#edPanel input[data-k="a"]').count() === 1, 'cannon added with an Aim slider');
  await slide('a', 135); L = await lv(); ok(L.obj[L.obj.length - 1].a === 135, 'aim changes');
  await add('weapons', 'o:spear'); await add('weapons', 'o:tnt'); L = await lv();
  ok(L.obj.map(o => o.k).join() === 'cannon,spear,tnt', 'spear gun and exploding barrel added');

  // blocks: material, loose, angle, drag up into the air, copy
  await setCam(20, 2, 0.7); await p.waitForTimeout(40);
  await add('blocks', 'o:box'); await p.waitForTimeout(40);
  await p.locator('#edPanel [data-act="mat"][data-v="metal"]').click();
  await p.locator('#edPanel [data-act="fix"]').click();
  await slide('a', 30);
  L = await lv(); let box = L.obj[L.obj.length - 1];
  ok(box.k === 'box' && box.m === 'metal' && box.f === 0 && box.a === 30, 'box: metal, loose, 30°: ' + JSON.stringify(box));
  ok((await p.locator('#edPanel [data-act="fix"]').textContent()) === 'Loose: it falls', 'fixed toggle label');
  await p.waitForTimeout(60);
  const bs = await p.evaluate(() => { const S = window.__SM, o = S.ed.lvl.obj[S.ed.lvl.obj.length - 1]; return { s: S.ed.toScreen(o.x, o.y), z: S.cam.z, x: o.x, y: o.y }; });
  await p.mouse.move(bs.s.x, bs.s.y); await p.mouse.down(); await p.mouse.move(bs.s.x + 20, bs.s.y - 20, { steps: 3 }); await p.mouse.move(bs.s.x + 2 * bs.z, bs.s.y - 3 * bs.z, { steps: 6 }); await p.mouse.up();
  L = await lv(); box = L.obj[L.obj.length - 1];
  ok(Math.abs(box.x - (bs.x + 2)) < 0.15 && Math.abs(box.y - (bs.y + 3)) < 0.15, `drag moves a block anywhere (${bs.x},${bs.y} -> ${box.x},${box.y})`);
  await p.locator('#edPanel [data-act="copy"]').click(); L = await lv();
  ok(L.obj.length === 5 && L.obj[4].k === 'box' && Math.abs(L.obj[4].x - box.x - 1.5) < 0.01, 'Copy duplicates the block');
  await add('blocks', 'o:pad'); await add('blocks', 'o:wedge'); await add('hazards', 'o:fspk');
  L = await lv(); ok(L.obj[5].m === 'bouncy' && L.obj[6].k === 'wedge' && L.obj[7].k === 'fspk', 'bouncy pad, wedge and spike strip added');
  await slide('a', 180); L = await lv(); ok(L.obj[7].a === 180, 'spike strip turned upside down');

  // pictures: text sign with typed text, layer
  await add('pictures', 'd:text');
  await p.locator('#edPanel input[data-txt]').fill('Jump <b>now</b>');
  await p.locator('#edPanel [data-act="ly"][data-v="2"]').click();
  L = await lv(); const sign = L.obj[L.obj.length - 1];
  ok(sign.k === 'deco' && sign.d === 'text' && sign.t === 'Jump <b>now</b>' && sign.ly === 2, 'text sign with text and layer');
  ok((await p.locator('#edPanel input[data-txt]').inputValue()) === 'Jump <b>now</b>' && await p.locator('#edPanel b').count() === 0, 'sign text shown as text, not HTML');
  for (const d of ['arrow', 'tree', 'lamp']) await add('pictures', 'd:' + d);

  // draw ground
  await setCam(40, 3, 0.7); await tab('draw'); await p.locator('#edItems [data-add="x:draw"]').click();
  ok((await p.locator('#edItems [data-add="x:draw"]').getAttribute('aria-pressed')) === 'true', 'drawing switched on');
  const n0 = (await lv()).obj.length;
  await p.mouse.move(300, 200); await p.mouse.down(); for (let i = 1; i <= 12; i++) await p.mouse.move(300 + i * 25, 200 + Math.sin(i / 2) * 30); await p.mouse.up();
  L = await lv(); const line = L.obj[L.obj.length - 1];
  ok(L.obj.length === n0 + 1 && line.k === 'line' && line.pts.length >= 6, 'dragging draws solid ground with ' + (line.pts || []).length + ' points');
  await p.locator('#edItems [data-add="x:draw"]').click();
  ok((await p.locator('#edItems [data-add="x:draw"]').getAttribute('aria-pressed')) === 'false', 'drawing switched off');
  
  // own picture and background picture
  await setCam(26, 2, 0.7); await tab('pictures');
  let fc = p.waitForEvent('filechooser'); await p.locator('#edItems [data-add="u:pic"]').click(); await (await fc).setFiles(STICKER); await p.waitForTimeout(500);
  L = await lv(); const pic = L.obj[L.obj.length - 1];
  ok(pic.k === 'pic' && L.imgs[pic.i] && /^data:image\/(webp|png);base64,/.test(L.imgs[pic.i]), 'your picture added (' + Math.round(L.imgs[pic.i].length / 1024) + ' KB)');
  fc = p.waitForEvent('filechooser'); await p.locator('#edItems [data-add="u:bg"]').click(); await (await fc).setFiles(BG); await p.waitForTimeout(500);
  L = await lv(); ok(L.bg && L.imgs[L.bg], 'background picture set (' + Math.round(L.imgs[L.bg].length / 1024) + ' KB)');
  ok((await p.locator('#edItems [data-add="u:bg"]').textContent()).includes('✓'), 'background button shows it is set');

  // undo keeps pictures out of the history, save keeps them
  const beforeUndo = (await lv()).obj.length; await p.locator('#edUndo').click(); L = await lv();
  ok(!L.bg && L.obj.length === beforeUndo, 'undo removes the background picture choice');
  await p.locator('#edUndo').click(); L = await lv(); ok(L.obj.length === beforeUndo - 1, 'undo removes the sticker');
  for (let i = 0; i < 2; i++) { const f = p.waitForEvent('filechooser'); await p.locator(`#edItems [data-add="${i ? 'u:bg' : 'u:pic'}"]`).click(); await (await f).setFiles((i ? BG : STICKER)); await p.waitForTimeout(400); }
  await p.locator('#edName').fill('Everything');
  await p.locator('#edSave').click(); await p.waitForTimeout(100);
  const saved = await p.evaluate(() => JSON.parse(localStorage.getItem('scootmayhem.mine') || '[]'));
  ok(saved.length === 1 && saved[0].bg && Object.keys(saved[0].imgs).length === 2 && saved[0].obj.some(o => o.k === 'pic'), 'saved with 2 pictures (' + Math.round(JSON.stringify(saved).length / 1024) + ' KB)');

  // share: pictures stay home
  await p.locator('#edShare').click(); await p.waitForTimeout(80);
  const link = await p.locator('#dlgB input').inputValue();
  ok((await p.locator('#dlgB').textContent()).includes('Your own pictures stay on this device'), 'share explains pictures stay on the device');
  const dec = await p.evaluate(l => window.__SM.ed.decode(l), link); L = await lv();
  ok(dec && !dec.bg && !dec.obj.some(o => o.k === 'pic') && dec.obj.length === L.obj.length - 1 && dec.obj.some(o => o.k === 'line'), 'link carries everything except own pictures (' + link.length + ' chars)');
  await p.locator('#dlgA button', { hasText: 'Close' }).click();

  // test play with all of it
  await p.locator('#edTest').click(); await p.waitForTimeout(100);
  const run = await p.evaluate(() => { const S = window.__SM; S.IN.gas = 1; S.step(600); S.IN.gas = 0; S.step(120); return { t: S.G.simT.toFixed(1), x: S.G.chest.body.getPosition().x.toFixed(1), cause: S.G.cause, objs: S.G.objs.length }; });
  ok(run.objs === (await lv()).obj.length, 'test run with all objects: ' + JSON.stringify(run));
  await p.evaluate(() => { const S = window.__SM; S.G.endAt = S.G.simT; S.step(1); }); await p.waitForTimeout(80);
  await p.locator('#rNext').click(); await p.waitForTimeout(100);
  ok(await p.locator('#ed').isVisible(), 'back to the editor');

  // reopen from My levels: pictures come back
  await p.locator('#edMine').click(); await p.locator('.myl .btn', { hasText: 'Edit' }).click(); await p.waitForTimeout(200);
  L = await lv(); ok(L.bg && L.obj.some(o => o.k === 'pic'), 'reopened level still has its pictures');

  // hostile data
  const evil = await p.evaluate(() => {
    const S = window.__SM;
    const o = { name: 'x', track: [{ k: 'flat', l: 1e9 }].concat(Array.from({ length: 600 }, () => ({ k: 'flat', l: 60 }))), haz: [], bg: 'javascript:alert(1)',
      imgs: { ibad: 'javascript:alert(1)', iok: 'data:image/png;base64,iVBORw0KGgo=', __proto__x: 'data:image/png;base64,AAAA' },
      obj: [{ k: '__proto__' }, { k: 'box', x: 'NaN', y: 1e99, w: -5, h: 1e9, a: 9999, m: 'gold', f: 'yes' }, { k: 'line', pts: [[0, 0], [NaN, 1], [0, 0], [5, 'x'], [9, 9]] },
        { k: 'pic', i: 'ibad', x: 1, y: 1, s: 3 }, { k: 'pic', i: 'iok', x: 1, y: 1, s: 3 }, { k: 'deco', d: 'constructor', x: 1, y: 0, s: 1, t: 'x'.repeat(500) }] };
    const code = S.ed.code(Object.assign({ fin: null }, o));   // link path: no pictures at all
    const viaLink = S.ed.decode(code);
    S.ed.open(o); const viaStore = S.ed.lvl;
    return { link: viaLink && { pieces: viaLink.track.length, objs: viaLink.obj.map(q => q.k), bg: viaLink.bg, imgs: Object.keys(viaLink.imgs) },
      store: { pieces: viaStore.track.length, len: viaStore.track.reduce((n, q) => n + q.l, 0), bg: viaStore.bg, imgs: Object.keys(viaStore.imgs), box: viaStore.obj.find(q => q.k === 'box'), line: viaStore.obj.find(q => q.k === 'line'), pics: viaStore.obj.filter(q => q.k === 'pic').map(q => q.i), deco: viaStore.obj.find(q => q.k === 'deco') } };
  });
  const st = evil.store;
  ok(st.len <= 20000 && st.pieces <= 500 && st.bg === null && st.imgs.join() === 'iok' && st.pics.join() === 'iok', 'stored data: length capped, bad pictures dropped: ' + JSON.stringify({ len: st.len, pieces: st.pieces, imgs: st.imgs }));
  ok(st.box && st.box.w === 0.2 && st.box.h === 40 && st.box.a === 180 && st.box.m === 'wood' && st.box.f === 1 && st.box.y === 600 && st.box.x === 10, 'box values clamped: ' + JSON.stringify(st.box));
  ok(st.line && st.line.pts.length === 2, 'bad line points dropped: ' + JSON.stringify(st.line && st.line.pts));
  ok(st.deco && st.deco.d === 'tree' && st.deco.t.length === 24, 'unknown decoration and long text cleaned');
  ok(evil.link && evil.link.bg === null && evil.link.imgs.length === 0 && !evil.link.objs.includes('pic'), 'links never carry pictures');

  // a long level builds and renders
  const long = await p.evaluate(() => { const S = window.__SM, t0 = performance.now(); S.ed.setCustom({ name: 'long', track: Array.from({ length: 400 }, (_, i) => ({ k: i % 3 ? 'flat' : 'hills', l: 45, h: 0.5, n: 4 })), haz: [], obj: [] }); S.start(-1);
    const t1 = performance.now(); S.cam.x = 15000; S.render(); return { finish: S.G.finishX.toFixed(0), build: Math.round(t1 - t0), render: Math.round(performance.now() - t1) }; });
  ok(+long.finish > 17000, 'an 18 km level builds and renders: ' + JSON.stringify(long));

  await ctx.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
await b.close();
if (errs.length) { console.log('\nPage errors:\n  ' + errs.join('\n  ')); process.exitCode = 1; }
console.log(process.exitCode ? '\nSome checks failed.' : '\nAll checks passed.');
