// Dev: screenshots of index.html (landing + desktop toolbar) at phone / landscape-phone / laptop sizes, and DomUI
// behaviour checks. main.js is written by the integrator, so this script serves its own stand-ins for it:
//   none   main.js 404s: the static page must still lay out (status shows the load error)
//   stub   a tiny main.js that drives DomUI (setSupport / showDesktop / help) over the REAL scene modules
//          (sim, env, orbs, hands view, desktop camera) when they load, so the composition can be judged.
// usage: node tools/dev/page-shots.cjs <port> [plan ...]       writes test-output/page-<plan>.png
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SIZES = { phone: [360, 740], land: [844, 390], laptop: [1440, 900], quest: [1280, 720] };

const STUB = `
import * as THREE from 'three';
import { DomUI } from './dom.js';
const P = new URLSearchParams(location.search);
const log = (n) => (...a) => (window.__calls = window.__calls || []).push([n, ...a]);
const dom = new DomUI({ onEnterVR: () => new Promise((res) => setTimeout(res, 300)), onEnterAR: log('ar'), onDesktop: log('desktop'),
  onMode: log('mode'), onTheme: log('theme'), onReform: log('reform'), onSound: log('sound'), onAutoReform: log('autoReform') });
window.__dom = dom;
const sup = P.get('sup') || 'both';
if (sup !== 'wait') dom.setSupport(sup === 'both' ? { vr: true, ar: true } : sup === 'vr' ? { vr: true, ar: false }
  : sup === 'ar' ? { vr: false, ar: true } : { vr: false, ar: false, reason: sup });
if (P.get('theme')) dom.setState({ theme: P.get('theme') });
// the real scene behind the page (optional: modules may be missing or slow)
let frames = 0;
try {
  if (P.get('scene') !== '0') {
    const [{ OrbSim }, { OrbsView }, { Environment }, { DesktopInput }, { makeHandState }, cfg] = await Promise.all([
      import('./sim.js'), import('./orbs-view.js'), import('./env.js'), import('./desktop.js'), import('./hands.js'), import('./config.js')]);
    const theme = cfg.themeById(P.get('theme') || 'nebula');
    const renderer = new THREE.WebGLRenderer({ canvas: dom.canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(1); renderer.setSize(innerWidth, innerHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.1;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.02, 200);
    const sim = new OrbSim({ n: cfg.N, radius: cfg.R, seed: 1 });
    const env = new Environment(theme); env.bakeNow && env.bakeNow();
    const orbs = new OrbsView(sim, theme);
    scene.add(env.object, orbs.object);
    const desktop = new DesktopInput(dom.canvas, camera, { getAnchor: () => sim.anchor, getBox: () => sim.box, getMode: () => sim.mode });
    const input = { head: new THREE.Vector3(0, 1.45, 0.3), headFwd: { x: 0, y: 0, z: -1 }, hands: [makeHandState(0), desktop.hand] };
    const step = (dt) => { desktop.update(dt); camera.getWorldPosition(input.head); sim.step(dt, input); orbs.update(dt, camera); env.update(dt, { sim, hands: input.hands, head: input.head }); renderer.render(scene, camera); frames++; };
    for (let i = 0; i < 40; i++) step(1 / 30);
    window.__step = step;
  }
} catch (e) { console.warn('scene stub failed', e.message); }
if (P.get('view') === 'desktop') dom.showDesktop();
if (P.get('help')) { setTimeout(() => document.getElementById('btn-help').click(), 100); }
window.__frames = frames;
window.__stubReady = true;
`;

const PLANS = {
  // static page, main.js missing
  none: [['phone'], ['land'], ['laptop']].map(([s]) => ({ size: s, main: 'none' })),
  // landing with both XR buttons, over the live scene
  both: [['phone'], ['land'], ['laptop'], ['quest']].map(([s]) => ({ size: s, main: 'stub', q: 'sup=both' })),
  // no WebXR (desktop browsers / phones)
  nonxr: [['phone'], ['land'], ['laptop']].map(([s]) => ({ size: s, main: 'stub', q: 'sup=no-webxr&theme=lava' })),
  // desktop toolbar after Play
  desk: [['phone'], ['land'], ['laptop']].map(([s]) => ({ size: s, main: 'stub', q: 'sup=none&view=desktop&theme=toxic' })),
  help: [['phone'], ['laptop']].map(([s]) => ({ size: s, main: 'stub', q: 'sup=none&view=desktop&help=1', touch: s === 'phone' })),
};

async function check(page) {
  // DomUI behaviour: ids, swatches, optimistic state, keyboard
  return page.evaluate(async () => {
    const r = [];
    const ok = (name, c, x = '') => r.push({ name, pass: !!c, x });
    const $ = (s) => document.querySelector(s);
    ok('ids present', ['#btn-vr', '#btn-ar', '#btn-desktop', '#toolbar', '#mode-blackhole', '#mode-sculpt', '#mode-vacuum', '#btn-reform', '#btn-sound', '#btn-autoreform']
      .every((s) => $(s)));
    ok('8 swatches', document.querySelectorAll('.theme-swatch[data-theme]').length === 8);
    ok('VR + MR shown', !$('#btn-vr').hidden && !$('#btn-ar').hidden);
    window.__calls = [];
    $('#btn-desktop').click();
    await new Promise((res) => setTimeout(res, 400));
    ok('play -> onDesktop + toolbar', window.__calls.some((c) => c[0] === 'desktop') && !$('#toolbar').hidden && window.__dom.view === 'desktop');
    $('#mode-vacuum').click();
    ok('mode click', window.__calls.some((c) => c[0] === 'mode' && c[1] === 'vacuum') && $('#mode-vacuum').getAttribute('aria-checked') === 'true');
    $('.theme-swatch[data-theme=gold]').click();
    ok('theme click', window.__calls.some((c) => c[0] === 'theme' && c[1] === 'gold') && $('.theme-swatch[data-theme=gold]').getAttribute('aria-checked') === 'true');
    ok('theme recolours page', getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ffc24d');
    $('#btn-sound').click();
    ok('sound toggle', window.__calls.some((c) => c[0] === 'sound' && c[1] === false) && $('#btn-sound').getAttribute('aria-pressed') === 'false');
    $('#btn-autoreform').click();
    ok('autoreform toggle', window.__calls.some((c) => c[0] === 'autoReform' && c[1] === false));
    $('#btn-reform').click();
    ok('reform', window.__calls.some((c) => c[0] === 'reform'));
    window.__calls = [];
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't' }));
    ok('keys 2 / t', window.__calls.some((c) => c[0] === 'mode' && c[1] === 'sculpt') && window.__calls.some((c) => c[0] === 'theme' && c[1] === 'pearl'));
    window.__dom.setState({ mode: 'blackhole', theme: 'nebula', sound: true, autoReform: true });
    ok('setState reflects', $('#mode-blackhole').getAttribute('aria-checked') === 'true' && $('#btn-sound').getAttribute('aria-pressed') === 'true');
    window.__dom.hideAll();
    ok('hideAll', document.documentElement.classList.contains('in-xr') && window.__dom.view === 'xr');
    window.__dom.showLanding();
    await new Promise((res) => setTimeout(res, 50));
    ok('showLanding', !document.documentElement.classList.contains('in-xr') && !$('#landing').classList.contains('is-hidden'));
    window.__dom.setSupport({ vr: false, ar: false, reason: 'insecure' });
    ok('insecure text', /https/.test($('#xr-status').textContent) && $('#btn-vr').hidden && $('#btn-desktop').classList.contains('primary'));
    window.__dom.setSupport({ vr: false, ar: false, reason: '<img src=x onerror=alert(1)> custom reason' });
    ok('custom reason escaped', !$('#xr-status img'));
    window.__dom.setSupport({ vr: true, ar: false });
    const p = new Promise((res) => setTimeout(res, 10));
    $('#btn-vr').click();
    ok('enter VR busy while the promise runs', $('#btn-vr').getAttribute('aria-busy') === 'true');
    await new Promise((res) => setTimeout(res, 400));
    ok('busy cleared', !$('#btn-vr').hasAttribute('aria-busy'));
    window.__dom.toast('Hello');
    ok('toast', $('#toast').classList.contains('show') && $('#toast').textContent === 'Hello');
    // layout: no horizontal overflow, buttons >= 44 px (only visible ones: the hidden BOOM button is scaled down)
    const small = [...document.querySelectorAll('button')].filter((b) => b.offsetParent && getComputedStyle(b).visibility !== 'hidden'
      && (b.getBoundingClientRect().height < 44)).map((b) => b.id || b.className);
    ok('touch targets >= 44 px', !small.length, small.join(','));
    return r;
  });
}

(async () => {
  const port = process.argv[2] || '8080';
  const names = process.argv.slice(3).length ? process.argv.slice(3) : [...Object.keys(PLANS), 'check'];
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const outDir = path.join(__dirname, '..', '..', 'test-output');
  fs.mkdirSync(outDir, { recursive: true });
  const problems = [];
  let failed = 0;
  const open = async (c) => {
    const [w, h] = SIZES[c.size];
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: c.size === 'phone' || c.size === 'land' ? 2 : 1,
      hasTouch: !!c.touch || c.size === 'phone' || c.size === 'land', isMobile: c.size === 'phone' || c.size === 'land' });
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${c.size}/${c.main}] ${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`[${c.size}/${c.main}] exception: ${e.message}`));
    await page.route('**/src/main.js', (route) => c.main === 'none'
      ? route.fulfill({ status: 404, body: 'not found' })
      : route.fulfill({ status: 200, contentType: 'text/javascript', body: STUB }));
    await page.goto(`http://127.0.0.1:${port}/index.html?${c.q || ''}`);
    if (c.main === 'stub') await page.waitForFunction(() => window.__stubReady === true, null, { timeout: 120000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1300);   // entrance animations
    return { ctx, page };
  };
  for (const name of names) {
    if (name === 'check') {
      const { ctx, page } = await open({ size: 'laptop', main: 'stub', q: 'sup=both&scene=0' });
      const res = await check(page);
      for (const r of res) { console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.x ? '  ' + r.x : ''}`); if (!r.pass) failed++; }
      const over = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      console.log(`${over ? 'FAIL' : 'PASS'}  no horizontal overflow`); if (over) failed++;
      await ctx.close();
      continue;
    }
    const plan = PLANS[name];
    if (!plan) { console.log('unknown plan', name); continue; }
    for (const c of plan) {
      const { ctx, page } = await open(c);
      const file = path.join(outDir, `page-${name}-${c.size}.png`);
      await page.screenshot({ path: file });
      const info = await page.evaluate(() => ({ frames: window.__frames, overflowX: document.documentElement.scrollWidth > innerWidth,
        overflowY: [...document.querySelectorAll('.card, .bar')].some((e) => { const r = e.getBoundingClientRect(); return r.height && (r.bottom > innerHeight + 1 || r.top < -1); }) }));
      console.log('wrote', file, JSON.stringify(info));
      await ctx.close();
    }
  }
  if (problems.length) { console.log('--- console problems ---'); for (const l of [...new Set(problems)]) console.log(l); }
  else console.log('no console errors');
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
