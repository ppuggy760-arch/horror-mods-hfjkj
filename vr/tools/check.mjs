#!/usr/bin/env node
// ORBHOLE end-to-end check (`npm run check`). Exit code 0 only when everything passes.
//
//  1. node      the Node suites: tools/sim-test.mjs (physics) and tools/hands-test.mjs (gestures), as child processes.
//  2. browser   serves the project, opens index.html in headless Chromium (SwiftShader WebGL2) and plays the real game
//               through window.__ORB with synthetic hands (the real HandTracker gesture code), the real mouse, keyboard
//               and toolbar, and a stand-in XR session. Every module runs together: hands -> menu -> sim -> events ->
//               audio -> views -> render. Every observed frame is checked: no NaN, every live orb inside the glass box.
//               A 30 s chaos run throws random two-hand motion and gestures at all three modes.
//  3. iwer      a real WebXR session in Meta's Immersive Web Emulation Runtime (tools/iwer-check.mjs): Enter VR on an
//               emulated Quest 3 with tracked hands, capture / snap / menu poke / vacuum / mixed reality.
// Fails on any console error / warning, page error or unhandled rejection.
//
//   node tools/check.mjs [--shots] [--port 8123] [--only node,landing,bh,sculpt,vac,theme,menu,xr,desk,robust,chaos,perf,iwer]
//
// --shots saves screenshots to test-output/check-*.png and test-output/iwer-*.png (1280×720 from the player's seat,
// 0.8 m from the blob; the IWER ones are the emulated headset's stereo view). Needs `http-server` on PATH (unless
// --port points at a running server) and Playwright with Chromium (devDependency; PLAYWRIGHT_BROWSERS_PATH is honoured).
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { runIwer } from './iwer-check.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test-output');
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const SHOTS = args.includes('--shots');
const ONLY = arg('--only', '') ? new Set(arg('--only').split(',')) : null;
const W = 1280, H = 720;
const IGNORE = [/GPU stall due to ReadPixels/, /fonts\.(googleapis|gstatic)\.com/];

fs.mkdirSync(OUT, { recursive: true });
const results = [];
const ok = (name, pass, extra = '') => { results.push({ name, pass: !!pass, extra }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const want = (k) => !ONLY || ONLY.has(k);
const T_START = Date.now();
const section = (name) => console.log(`\n---- ${name} (${((Date.now() - T_START) / 1000).toFixed(0)} s) ----`);

/** Run a Node test file; its exit code decides, its last summary line is reported. */
function runNode(file) {
  return new Promise((res) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [path.join(ROOT, file)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => {
      const lines = out.trim().split('\n');
      const summary = lines.filter((l) => /passed|failed/i.test(l)).pop() || lines.pop() || '';
      const fails = lines.filter((l) => /^\s*FAIL/.test(l)).slice(0, 5);
      res({ code, summary: summary.trim(), fails, secs: (Date.now() - t0) / 1000 });
    });
  });
}

function get(url) {
  return new Promise((res) => { http.get(url, (r) => { r.resume(); res(r.statusCode); }).on('error', () => res(0)); });
}

async function startServer() {
  const given = arg('--port', null);
  if (given) return { port: +given, stop() {} };
  const port = 8100 + Math.floor(Math.random() * 900);
  const p = spawn('http-server', ['-c-1', '-s', '-p', String(port), ROOT], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await get(`http://localhost:${port}/index.html`) === 200) return { port, stop() { p.kill(); } };
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error('http-server did not start');
}

/* ---- page-side helpers (window.T) ---- */
function pageHelpers() {
  const O = window.__ORB;
  const DT = 1 / 72;
  const v = (x, y, z) => ({ x, y, z });
  const norm = (a) => { const l = Math.hypot(a.x, a.y, a.z) || 1; return v(a.x / l, a.y / l, a.z / l); };
  const ortho = (n, f) => { const d = n.x * f.x + n.y * f.y + n.z * f.z; return norm(v(f.x - n.x * d, f.y - n.y * d, f.z - n.z * d)); };
  const lerp = (a, b, u) => a + (b - a) * u;
  const lerpV = (a, b, u) => v(lerp(a.x, b.x, u), lerp(a.y, b.y, u), lerp(a.z, b.z, u));
  const ease = (u) => u * u * (3 - 2 * u);
  const q = { x: 0, y: 0, z: 0, w: 1 };
  const T = {
    DT, v, norm,
    tally: {}, hand: {}, explodes: [], m: null,
    resetTally() {
      T.tally = {}; T.hand = {}; T.explodes = [];
      T.m = { minTimeScale: 1, maxHeld: [0, 0], maxInflow: [0, 0], maxSparks: 0, maxSprites: 0, maxRings: 0, ripples: 0,
        humOn: [false, false], maxScore: 0, maxCombo: 0, minAlive: 1e9, frames: 0 };
    },
    // whole-run invariants (never reset): checked on every observed frame of every scenario
    inv: { frames: 0, maxOut: 0, outFrames: 0, nanFrames: 0, firstNaN: '', rendered: 0, maxCalls: 0, maxTris: 0 },
    /** after a rendered frame: draw-call / triangle budget (≤ 24 calls, < 250k triangles) */
    budget() {
      const st = O.stats, I = T.inv;
      I.rendered++;
      if (st.calls > I.maxCalls) I.maxCalls = st.calls;
      if (st.triangles > I.maxTris) I.maxTris = st.triangles;
    },
    // a hand whose palm faces along `n` (unit), fingers as close to world-up as possible
    pose(i, palm, n, curl, extra) {
      n = norm(n);
      const f = Math.abs(n.y) > 0.95 ? ortho(n, v(0, 0, -1)) : ortho(n, v(0, 1, 0));
      O.handFrameQuat(n, f, q);
      return Object.assign({ handedness: i ? 'right' : 'left', palm: [palm.x, palm.y, palm.z], quat: [q.x, q.y, q.z, q.w], curl, spread: 0.3 }, extra || {});
    },
    // the index fingertip of hand i exactly at `tip`, pointing along `dir` (a poke)
    pointAt(i, tip, dir, palmDir) {
      const f = norm(dir), n0 = norm(palmDir || v(-0.4, -1, 0)), ff = ortho(n0, f);
      const d = n0.x * ff.x + n0.y * ff.y + n0.z * ff.z;
      const nn = norm(v(n0.x - ff.x * d, n0.y - ff.y * d, n0.z - ff.z * d));
      O.handFrameQuat(nn, ff, q);
      const p = { handedness: i ? 'right' : 'left', wrist: [0, 0, 0], quat: [q.x, q.y, q.z, q.w], point: true, curl: 0 };
      const pose = O.makeHandPose(p);
      p.wrist = [tip.x - pose.joints[27], tip.y - pose.joints[28], tip.z - pose.joints[29]];
      O.synth(i, p);
    },
    // left hand raised to look at the watch: the back of the wrist toward the head
    watchPose(i, at) {
      const hd = O.head;
      const toHead = norm(v(hd.x - at.x, hd.y - at.y, hd.z - at.z));
      const n = v(-toHead.x, -toHead.y, -toHead.z);
      const f = ortho(n, v(i ? -1 : 1, 0.15, -0.2));
      O.handFrameQuat(n, f, q);
      O.synth(i, { handedness: i ? 'right' : 'left', palm: [at.x, at.y, at.z], quat: [q.x, q.y, q.z, q.w], curl: 0.2, spread: 0.2 });
    },
    // run n frames (render only the last one when `render`), with fn(k) posing hands before each frame
    run(n, render, fn) {
      for (let k = 0; k < n; k++) {
        if (fn) fn(k, n);
        const r = !!render && k === n - 1;
        O.frame(1, DT, { render: r });
        if (r) T.budget();
        T.observe();
      }
    },
    secs(s, render, fn) { T.run(Math.max(1, Math.round(s / DT)), render, fn); },
    observe() {
      const S = O.sim, m = T.m, I = T.inv;
      m.frames++;
      I.frames++;
      const out = T.outside();
      if (out > 0) { I.outFrames++; if (out > I.maxOut) I.maxOut = out; }
      if (!T.finite() || !T.handsFinite()) { if (!I.nanFrames) I.firstNaN = `${S.mode} frame ${I.frames}`; I.nanFrames++; }
      for (const e of S.events) {
        T.tally[e.type] = (T.tally[e.type] || 0) + 1;
        if (e.type === 'explode') T.explodes.push({ count: e.count, power: e.power, hand: e.hand });
      }
      for (let k = 0; k < 2; k++) {
        for (const e of O.simHands[k].events) T.hand[e.type] = (T.hand[e.type] || 0) + 1;
        m.maxHeld[k] = Math.max(m.maxHeld[k], S.held[k]);
        m.maxInflow[k] = Math.max(m.maxInflow[k], S.inflow[k]);
        const ah = O.audio._hands && O.audio._hands[k];
        if (ah && ah.on) m.humOn[k] = true;
      }
      m.minTimeScale = Math.min(m.minTimeScale, O.timeScale);
      const c = O.fx.counts;
      m.maxSparks = Math.max(m.maxSparks, c.sparks); m.maxSprites = Math.max(m.maxSprites, c.sprites); m.maxRings = Math.max(m.maxRings, c.rings);
      if (O.env.ripples.visible) m.ripples++;
      m.maxScore = Math.max(m.maxScore, S.score); m.maxCombo = Math.max(m.maxCombo, S.combo); m.minAlive = Math.min(m.minAlive, S.alive);
    },
    // animate hand i from pose a to pose b ({palm, n, curl, spread}) over s seconds
    move(i, a, b, s, render) {
      T.secs(s, render, (k, n) => {
        const u = ease((k + 1) / n);
        O.synth(i, T.pose(i, lerpV(a.palm, b.palm, u), lerpV(a.n, b.n, u), lerp(a.curl, b.curl, u), { spread: lerp(a.spread ?? 0.3, b.spread ?? 0.3, u) }));
      });
    },
    hold(i, p, s, render) { T.secs(s, render, () => O.synth(i, T.pose(i, p.palm, p.n, p.curl, { spread: p.spread ?? 0.3 }))); },
    // orbs whose centre is within r of point c (live ones)
    near(c, r) {
      const S = O.sim; let k = 0;
      for (let i = 0; i < S.n; i++) if (S.state[i] !== 4 && Math.hypot(S.px[i] - c.x, S.py[i] - c.y, S.pz[i] - c.z) < r) k++;
      return k;
    },
    finite() {
      const S = O.sim;
      for (const a of [S.px, S.py, S.pz, S.vx, S.vy, S.vz, S.scale, S.glow]) for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false;
      for (let k = 0; k < 2; k++) { const c = S.core[k]; if (!Number.isFinite(c.x + c.y + c.z + S.ballR[k] + S.inflow[k])) return false; }
      return Number.isFinite(S.centroid.x + S.centroid.y + S.centroid.z + S.blobRadius);
    },
    handsFinite() {
      for (const H of O.simHands) {
        if (!H.present) continue;
        for (const p of [H.palm, H.normal, H.forward, H.vel, H.indexTip, H.pinchPos]) if (!Number.isFinite(p.x + p.y + p.z)) return false;
        if (!Number.isFinite(H.quat.x + H.quat.y + H.quat.z + H.quat.w + H.openness + H.strength)) return false;
        const c = H.colliders;
        for (let i = 0; i < H.colliderCount * 7; i++) if (!Number.isFinite(c[i])) return false;
      }
      return true;
    },
    /** every float buffer and uniform the renderer reads: names of the ones holding NaN / Infinity */
    viewNaN() {
      const bad = [];
      const chk = (v) => typeof v === 'number' ? Number.isFinite(v)
        : v && typeof v === 'object' && (v.isVector2 || v.isVector3 || v.isVector4 || v.isColor || v.isQuaternion) ? Object.values(v).every((x) => typeof x !== 'number' || Number.isFinite(x))
        : v && (v.isMatrix3 || v.isMatrix4) ? v.elements.every(Number.isFinite)
        : v instanceof Float32Array ? v.every(Number.isFinite) : true;
      O.scene.traverse((o) => {
        const g = o.geometry;
        if (g && g.attributes) for (const [k, a] of Object.entries(g.attributes)) if (a.array instanceof Float32Array && !a.array.every(Number.isFinite)) bad.push(`${o.name || o.type}.${k}`);
        const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
        for (const mt of mats) if (mt.uniforms) for (const [k, u] of Object.entries(mt.uniforms)) if (u && !chk(u.value)) bad.push(`${mt.name || o.name}.${k}`);
        if (!o.matrixWorld.elements.every(Number.isFinite)) bad.push(`${o.name || o.type}.matrixWorld`);
      });
      return [...new Set(bad)];
    },
    outside() {
      const S = O.sim, b = S.box; let k = 0;
      for (let i = 0; i < S.n; i++) {
        if (S.state[i] === 4) continue;
        const dx = S.px[i] - b.cx, dz = S.pz[i] - b.cz;
        const lx = b.cos * dx - b.sin * dz, ly = S.py[i] - b.cy, lz = b.sin * dx + b.cos * dz;
        if (Math.abs(lx) > b.hx + 1e-3 || Math.abs(ly) > b.hy + 1e-3 || Math.abs(lz) > b.hz + 1e-3) k++;
      }
      return k;
    },
    /** Chaos: `seconds` of random two-hand play (seeded): wandering and swiping hands, random palm directions, fast
     *  snaps and slow opens, half fists, points and pinches, tracking dropouts, teleports, irregular frame times with
     *  hitches; meanwhile modes cycle, themes change, Reform / Auto-reform toggle and the menu opens and closes. */
    chaos(seconds, seed) {
      const S = O.sim;
      let st = seed >>> 0;
      const rnd = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
      const rr = (a, b) => a + (b - a) * rnd();
      const MODES = ['blackhole', 'sculpt', 'vacuum'];
      const DTS = [1 / 72, 1 / 72, 1 / 72, 1 / 72, 1 / 90, 1 / 60, 1 / 45, 1 / 30, 0.1];   // 0.1 s = a hitch
      const r = { frames: 0, simT: 0, modeT: { blackhole: 0, sculpt: 0, vacuum: 0 }, modeEv: { blackhole: {}, sculpt: {}, vacuum: {} }, themes: 0, reforms: 0, menu: 0, lost: 0, teleports: 0, snaps: 0, maxHeld: 0, maxGrab: 0 };
      const A0 = S.anchor;
      const hands = [0, 1].map((i) => ({ i, pos: v(A0.x + (i ? 0.3 : -0.3), A0.y, A0.z + 0.1), tgt: v(A0.x, A0.y, A0.z), speed: 1,
        n: v(i ? -1 : 1, 0, -0.2), nT: v(i ? -1 : 1, 0, -0.2), curl: 0, curlT: 0, rate: 3, spread: 0.3, pinch: 0, point: false, lost: 0, next: 0 }));
      let mi = 0, modeLeft = 0, themeLeft = rr(2, 5), reformLeft = rr(5, 9), menuLeft = rr(3, 8);
      O.perf.reset();
      while (r.simT < seconds) {
        const dt = DTS[(rnd() * DTS.length) | 0];
        if ((modeLeft -= dt) <= 0) { O.setMode(MODES[mi++ % 3]); modeLeft = rr(2.5, 4.5); }
        if ((themeLeft -= dt) <= 0) { O.setTheme(O.THEMES[(rnd() * O.THEMES.length) | 0].id, rnd() < 0.5 ? hands[1].pos : null); themeLeft = rr(2, 6); r.themes++; }
        if ((reformLeft -= dt) <= 0) { if (rnd() < 0.7) O.reform(); else O.setAutoReform(!S.autoReform); reformLeft = rr(4, 9); r.reforms++; }
        if ((menuLeft -= dt) <= 0) { if (O.menu.isOpen) O.menu.close(); else O.menu.open(); menuLeft = rr(1, 4); r.menu++; }
        const A = S.anchor;
        for (const h of hands) {
          if (h.lost > 0) { h.lost -= dt; O.synth(h.i, null); continue; }
          if ((h.next -= dt) <= 0) {
            h.next = rr(0.12, 1.2);
            const roll = rnd();
            // half the time into the blob (where the orbs are), else anywhere around it (the glass does not stop hands)
            const C = Number.isFinite(S.centroid.x + S.centroid.y + S.centroid.z) ? S.centroid : A;
            h.tgt = rnd() < 0.45 ? v(C.x + rr(-0.12, 0.12), C.y + rr(-0.12, 0.12), C.z + rr(-0.12, 0.12))
              : v(A.x + rr(-0.8, 0.8), A.y + rr(-0.6, 0.7), A.z + rr(-0.7, 0.8));
            h.speed = rnd() < 0.15 ? rr(3, 7) : rr(0.2, 2);
            h.nT = rnd() < 0.6 ? norm(v(C.x - h.pos.x + rr(-0.2, 0.2), C.y - h.pos.y, C.z - h.pos.z)) : norm(v(rr(-1, 1), rr(-1, 1), rr(-1, 1)));
            h.point = roll < 0.08; h.pinch = roll > 0.92 ? 1 : 0;
            const was = h.curlT;
            h.curlT = h.point || h.pinch ? 0 : rnd() < 0.5 ? 1 : rnd() < 0.5 ? 0 : rr(0, 1);
            h.rate = rnd() < 0.35 ? rr(12, 25) : rr(1, 6);                                   // snaps and slow opens
            if (was > 0.8 && h.curlT < 0.2 && h.rate > 12) r.snaps++;
            h.spread = rr(0, 1);
            if (rnd() < 0.04) { h.lost = rr(0.05, 0.6); r.lost++; }
            if (rnd() < 0.03) { h.pos = v(h.tgt.x, h.tgt.y, h.tgt.z); r.teleports++; }
          }
          const dx = h.tgt.x - h.pos.x, dy = h.tgt.y - h.pos.y, dz = h.tgt.z - h.pos.z, d = Math.hypot(dx, dy, dz);
          if (d > 1e-6) { const k = Math.min(d, h.speed * dt) / d; h.pos = v(h.pos.x + dx * k, h.pos.y + dy * k, h.pos.z + dz * k); }
          const a = 1 - Math.exp(-dt * 6);
          const nn = v(h.n.x + (h.nT.x - h.n.x) * a, h.n.y + (h.nT.y - h.n.y) * a, h.n.z + (h.nT.z - h.n.z) * a);
          if (Math.hypot(nn.x, nn.y, nn.z) > 0.2) h.n = norm(nn);
          const dc = h.curlT - h.curl;
          h.curl += Math.sign(dc) * Math.min(Math.abs(dc), h.rate * dt);
          O.synth(h.i, T.pose(h.i, h.pos, h.n, h.curl, { spread: h.spread, pinch: h.pinch, point: h.point }));
        }
        const render = r.frames % 45 === 0;
        O.frame(1, dt, { render });
        if (render) T.budget();
        T.observe();
        r.frames++; r.simT += dt; r.modeT[S.mode] += dt;
        const me = r.modeEv[S.mode];
        for (const e of S.events) me[e.type] = (me[e.type] || 0) + 1;
        if (S.mode === 'blackhole') r.maxHeld = Math.max(r.maxHeld, S.held[0], S.held[1]);
        if (S.mode === 'sculpt') r.maxGrab = Math.max(r.maxGrab, S.held[0], S.held[1]);
      }
      r.perf = O.perf.report();
      O.menu.close();
      O.synth(0, null); O.synth(1, null);
      return r;
    },
    // put everything back: black hole, nebula-free state, blob home, hands off
    clean(mode = 'blackhole') {
      O.synth(0, null); O.synth(1, null);
      O.menu.close();
      O.setMode(mode);
      O.sim.reset(false);
      T.secs(0.6, false);
      T.resetTally();
    },
  };
  T.resetTally();
  window.T = T;
  return true;
}

/* ================================================================ main ================================================================ */

/* ---- 1. the Node suites ---- */
if (want('node')) {
  section('node suites');
  for (const f of ['tools/sim-test.mjs', 'tools/hands-test.mjs']) {
    const r = await runNode(f);
    ok(`node ${f}`, r.code === 0, `${r.summary} (${r.secs.toFixed(1)} s)${r.fails.length ? ' | ' + r.fails.join(' | ') : ''}`);
  }
}
const browserSections = ['landing', 'bh', 'sculpt', 'vac', 'theme', 'menu', 'xr', 'desk', 'robust', 'chaos', 'perf', 'iwer'];
if (!browserSections.some(want)) finish();

const server = await startServer();
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required',
    '--js-flags=--expose-gc', '--enable-precise-memory-info'],
});
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleBad = [];
page.on('console', (m) => {
  if (m.type() !== 'error' && m.type() !== 'warning') return;
  const t = m.text();
  if (IGNORE.some((re) => re.test(t))) return;
  consoleBad.push(`[${m.type()}] ${t}`);
});
page.on('pageerror', (e) => consoleBad.push(`[pageerror] ${e.message}`));
await page.addInitScript(() => {
  window.addEventListener('unhandledrejection', (e) => console.error('unhandledrejection', e.reason && (e.reason.stack || e.reason.message || e.reason)));
  try { if (!sessionStorage.getItem('orbCheck')) { localStorage.clear(); sessionStorage.setItem('orbCheck', '1'); } } catch (e) { /* ignore */ }
});

const t0 = Date.now();
await page.goto(`http://localhost:${server.port}/index.html`);
await page.waitForFunction(() => window.__ORB && window.__ORB.stats.frames > 3, null, { timeout: 120000 });
ok('page boots: __ORB present and frames running', true, `${((Date.now() - t0) / 1000).toFixed(1)} s`);

const ev = (fn, a) => page.evaluate(fn, a);
async function shot(name, opts = {}) {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(OUT, `check-${name}.png`), ...opts });
}

/* ---- landing page (real RAF loop) ---- */
if (want('landing')) {
  section('landing page');
  await page.waitForTimeout(2500);
  const st = await ev(() => { const O = __ORB; return { view: O.dom.view, fps: O.stats.fps, calls: O.stats.calls, tris: O.stats.triangles, shift: O.camera.view && O.camera.view.enabled ? O.camera.view.offsetX : 0, sup: !document.getElementById('btn-desktop').hidden }; });
  ok('landing: live scene renders behind the page', st.view === 'landing' && st.calls >= 5, `${st.calls} draw calls, ${(st.tris / 1000).toFixed(0)}k tris, ${st.fps.toFixed(1)} fps (software GPU)`);
  ok('landing: blob framed beside the left column on wide screens', st.shift < -50, `view offset ${st.shift.toFixed(0)} px`);
  await ev(() => __ORB.env.bakeNow());
  await page.waitForTimeout(600);
  await shot('landing');
}

// from here on frames are driven synchronously
await ev(pageHelpers);
await ev(() => { __ORB.pause(true); __ORB.env.bakeNow(); __ORB.unlockAudio(); });
await page.waitForFunction(() => __ORB.audio.ready, null, { timeout: 20000 }).catch(() => {});
const aud = await ev(() => ({ ready: __ORB.audio.ready, state: __ORB.audio.context && __ORB.audio.context.state }));
ok('audio engine initialised (autoplay flag)', aud.ready, `context ${aud.state}`);
await ev(() => { __ORB.dom.hideAll(); T.clean(); });
await page.waitForTimeout(500);                 // let the landing card's 0.35 s CSS fade finish (frames below are synchronous)

/* ---- black hole: approach, close, carry, snap, float, reform ---- */
if (want('bh')) {
  section('black hole');
  const A = await ev(() => ({ ...__ORB.sim.anchor }));
  const P0 = { x: A.x + 0.4, y: A.y + 0.02, z: A.z + 0.1 };
  const N0 = { x: -1, y: -0.05, z: -0.25 };
  await ev(({ P0, N0 }) => T.hold(1, { palm: P0, n: N0, curl: 0 }, 0.5, true), { P0, N0 });
  await shot('bh-1-open-hand');
  const held0 = await ev(() => __ORB.sim.held[1]);
  ok('black hole: an open hand captures nothing', held0 === 0, `held ${held0}`);

  // close: 0.25 s to a fist, shot mid-stream
  await ev(({ P0, N0 }) => T.move(1, { palm: P0, n: N0, curl: 0 }, { palm: P0, n: N0, curl: 1 }, 0.25), { P0, N0 });
  await ev(({ P0, N0 }) => T.hold(1, { palm: P0, n: N0, curl: 1 }, 0.25, true), { P0, N0 });
  await shot('bh-2-pulling');
  const mid = await ev(() => ({ held: __ORB.sim.held[1], inflow: __ORB.sim.inflow[1], hand: { ...T.hand } }));
  await ev(({ P0, N0 }) => T.hold(1, { palm: P0, n: N0, curl: 1 }, 1.2, true), { P0, N0 });
  await shot('bh-3-ball');
  const ball = await ev(() => ({ held: __ORB.sim.held[1], ballR: __ORB.sim.ballR[1], m: T.m, hand: { ...T.hand }, hint: 0 }));
  ok('black hole: closing the hand emits close', (ball.hand.close || 0) === 1, JSON.stringify(ball.hand));
  ok('black hole: the stream flows in (inflow, motes)', ball.m.maxInflow[1] > 0.3 && mid.held > 0 && mid.held < ball.held, `inflow peak ${ball.m.maxInflow[1].toFixed(2)}, held ${mid.held} at 0.5 s`);
  ok('black hole: ball forms (≥ 270 held)', ball.held >= 270, `held ${ball.held}, ballR ${(ball.ballR * 1000).toFixed(0)} mm`);
  ok('black hole: the hum plays while holding', ball.m.humOn[1]);

  // carry the ball left and up
  const P1 = { x: A.x + 0.1, y: A.y + 0.14, z: A.z + 0.12 };
  await ev(({ P0, P1, N0 }) => T.move(1, { palm: P0, n: N0, curl: 1 }, { palm: P1, n: N0, curl: 1 }, 0.7, true), { P0, P1, N0 });
  await shot('bh-4-carry');
  const carry = await ev(() => ({ held: __ORB.sim.held[1], core: { ...__ORB.sim.core[1] } }));
  ok('black hole: the ball follows the hand', carry.held >= 260, `held ${carry.held}`);

  // snap open
  await ev(() => T.resetTally());
  await ev(({ P1, N0 }) => T.move(1, { palm: P1, n: N0, curl: 1, spread: 0.3 }, { palm: P1, n: N0, curl: 0, spread: 1 }, 0.08), { P1, N0 });
  await ev(({ P1, N0 }) => T.hold(1, { palm: P1, n: N0, curl: 0, spread: 1 }, 0.05, true), { P1, N0 });
  await shot('bh-5-snap');
  const snap = await ev(() => ({ ex: T.explodes.slice(), hand: { ...T.hand }, m: { ...T.m }, fx: __ORB.fx.counts }));
  ok('snap: one explode event with the whole ball', snap.ex.length === 1 && snap.ex[0].count >= 250, JSON.stringify(snap.ex));
  ok('snap: hit-stop dips time to 0.3', snap.m.minTimeScale <= 0.31, `min timeScale ${snap.m.minTimeScale.toFixed(2)}`);
  ok('snap: flash + shockwave + sparks', snap.m.maxSparks > 150 && snap.m.maxRings >= 1 && snap.m.maxSprites >= 2, JSON.stringify(snap.fx));
  await ev(({ P1, N0 }) => T.hold(1, { palm: P1, n: N0, curl: 0, spread: 1 }, 0.2, true), { P1, N0 });
  await shot('bh-6-blast');
  await ev(() => { __ORB.synth(1, null); T.secs(0.45, true); });
  await shot('bh-7-glass');
  const glass = await ev(() => ({ t: { ...T.tally }, m: { ...T.m }, ts: __ORB.timeScale }));
  ok('blast: orbs hit the glass (wall events -> ripples, clinks)', (glass.t.wall || 0) > 40 && glass.m.ripples > 10, `wall ${glass.t.wall}, ripple frames ${glass.m.ripples}, clicks ${glass.t.click || 0}`);
  ok('blast: hit-stop eased back to 1', glass.ts === 1);
  await ev(() => T.secs(2.5, true));
  await shot('bh-8-float');
  const flt = await ev(() => ({ far: __ORB.sim.n - T.near(__ORB.sim.anchor, 0.35), out: T.outside(), fin: T.finite() }));
  ok('float: orbs drift in zero-g, none leave the glass box', flt.far > 150 && flt.out === 0 && flt.fin, `${flt.far} orbs > 35 cm from home, ${flt.out} outside`);
  let home = 0, tHome = 0;
  for (let s = 0; s < 16; s++) {
    home = await ev(() => { T.secs(1, false); return T.near(__ORB.sim.anchor, 0.2); });
    tHome = 3 + s + 1;
    if (home >= 285) break;
  }
  await ev(() => T.secs(1.5, true));
  await shot('bh-9-reformed');
  ok('auto-reform: the blob floats back together', home >= 285, `${home}/300 home ${tHome.toFixed(0)} s after the snap`);
}

/* ---- sculpt: push, grab a chunk, move it, release ---- */
if (want('sculpt')) {
  section('sculpt');
  await ev(() => { T.clean('sculpt'); });
  const st0 = await ev(() => ({ mode: __ORB.sim.mode, dom: document.querySelector('#mode-sculpt').getAttribute('aria-checked'), ls: localStorage.getItem('orbhole.settings.v1') }));
  ok('sculpt: mode set (sim, toolbar state, saved)', st0.mode === 'sculpt' && st0.dom === 'true' && /sculpt/.test(st0.ls || ''), st0.ls);
  const A = await ev(() => ({ ...__ORB.sim.anchor }));
  const n = { x: -1, y: 0, z: -0.15 };
  const Pa = { x: A.x + 0.32, y: A.y + 0.03, z: A.z + 0.05 };
  const Pb = { x: A.x + 0.13, y: A.y + 0.03, z: A.z + 0.02 };   // the hand plunged into the blob
  await ev(({ Pa, Pb, n }) => { T.hold(1, { palm: Pa, n, curl: 0 }, 0.3); T.move(1, { palm: Pa, n, curl: 0 }, { palm: Pb, n, curl: 0 }, 0.5); }, { Pa, Pb, n });
  await ev(({ Pb, n }) => { T.resetTally(); T.move(1, { palm: Pb, n, curl: 0 }, { palm: Pb, n, curl: 1 }, 0.22); T.hold(1, { palm: Pb, n, curl: 1 }, 0.1); }, { Pb, n });
  const grab = await ev(() => ({ t: { ...T.tally }, held: __ORB.sim.held[1] }));
  ok('sculpt: a fist grabs a chunk (30–80 orbs)', grab.t.grab === 1 && grab.held >= 25 && grab.held <= 90, `grab events ${grab.t.grab || 0}, grabbed ${grab.held}`);
  const Pc = { x: A.x + 0.42, y: A.y + 0.16, z: A.z + 0.12 };
  await ev(({ Pb, Pc, n }) => T.move(1, { palm: Pb, n, curl: 1 }, { palm: Pc, n, curl: 1 }, 0.9, true), { Pb, Pc, n });
  await shot('sculpt-1-pull');
  const pulled = await ev(({ Pc }) => ({ held: __ORB.sim.held[1], nearHand: T.near({ x: Pc.x - 0.04, y: Pc.y, z: Pc.z - 0.006 }, 0.09) }), { Pc });
  ok('sculpt: the chunk follows the hand', pulled.held >= 25 && pulled.nearHand >= 20, `grabbed ${pulled.held}, ${pulled.nearHand} near the grip`);
  await ev(({ Pc, n }) => { T.move(1, { palm: Pc, n, curl: 1 }, { palm: Pc, n, curl: 0 }, 0.7); T.move(1, { palm: Pc, n, curl: 0 }, { palm: { x: Pc.x + 0.25, y: Pc.y, z: Pc.z + 0.1 }, n, curl: 0 }, 0.4); __ORB.synth(1, null); T.secs(1.2, true); }, { Pc, n });
  await shot('sculpt-2-shaped');
  const left = await ev(({ Pc }) => ({ t: { ...T.tally }, stay: T.near({ x: Pc.x - 0.04, y: Pc.y, z: Pc.z }, 0.11) }), { Pc });
  ok('sculpt: release drops the chunk, and it stays put (clay, no home force)', left.t.drop === 1 && left.stay >= 20, `drop ${left.t.drop || 0}, ${left.stay} still there`);
  await ev(() => { __ORB.reform(); T.secs(1.6, false); });
  const ref = await ev(() => T.near(__ORB.sim.anchor, 0.2));
  ok('sculpt: Reform rebuilds the blob', ref >= 295, `${ref}/300`);
}

/* ---- vacuum: consume, combo, score, respawn ---- */
if (want('vac')) {
  section('vacuum');
  await ev(() => T.clean('vacuum'));
  const A = await ev(() => ({ ...__ORB.sim.anchor }));
  const P = { x: A.x + 0.34, y: A.y + 0.04, z: A.z + 0.1 };
  const n = { x: -1, y: -0.1, z: -0.3 };
  await ev(({ P, n }) => { T.hold(1, { palm: P, n, curl: 0 }, 0.3); T.move(1, { palm: P, n, curl: 0 }, { palm: P, n, curl: 1 }, 0.2); T.hold(1, { palm: P, n, curl: 1 }, 0.6, true); }, { P, n });
  await shot('vac-1-suck');
  await ev(({ P, n }) => T.hold(1, { palm: P, n, curl: 1 }, 1.6, true), { P, n });
  await shot('vac-2-combo');
  const vac = await ev(() => ({ t: { ...T.tally }, m: { ...T.m }, score: __ORB.sim.score, hud: __ORB.hud._score && __ORB.hud._score.shown }));
  ok('vacuum: orbs are consumed with a climbing combo', (vac.t.consume || 0) > 50 && vac.m.maxCombo > 40, `consume events ${vac.t.consume}, combo peak ${vac.m.maxCombo}`);
  ok('vacuum: score counts (HUD score shown)', vac.score > 80 && vac.hud !== false, `score ${vac.score}`);
  ok('vacuum: orbs respawn while you suck', (vac.t.spawn || 0) > 20, `spawn events ${vac.t.spawn}, min alive ${vac.m.minAlive}`);
  ok('vacuum: the whoosh plays', vac.m.humOn[1]);
  await ev(({ P, n }) => { T.move(1, { palm: P, n, curl: 1 }, { palm: P, n, curl: 0 }, 0.5); __ORB.synth(1, null); T.secs(2.5, false); }, { P, n });
  const alive = await ev(() => __ORB.sim.alive);
  ok('vacuum: the blob refills after you stop', alive === 300, `alive ${alive}`);
}

/* ---- theme change: colour wave ---- */
if (want('theme')) {
  section('theme wave');
  await ev(() => T.clean('blackhole'));
  await ev(() => { __ORB.setTheme('nebula'); T.secs(1.2, false); __ORB.setTheme('lava'); T.secs(0.25, true); });
  await shot('theme-1-wave');
  await ev(() => T.secs(1.6, true));
  await shot('theme-2-lava');
  const th = await ev(() => ({ theme: __ORB.theme.id, sw: document.querySelector('.theme-swatch[data-theme=lava]').getAttribute('aria-checked'), ls: localStorage.getItem('orbhole.settings.v1'), menu: __ORB.menu.state.theme }));
  ok('theme: lava everywhere (views, toolbar, menu, saved)', th.theme === 'lava' && th.sw === 'true' && th.menu === 'lava' && /lava/.test(th.ls), th.ls);
  for (const id of ['toxic', 'candy', 'ocean', 'gold', 'pearl', 'prism', 'nebula']) await ev((id) => { __ORB.setTheme(id); T.secs(0.05, false); }, id);
  ok('theme: cycling all themes is clean', true);
}

/* ---- the in-VR menu: poke buttons with a synthetic fingertip, wrist button ---- */
if (want('menu')) {
  section('in-VR menu (synthetic fingertip)');
  await ev(() => T.clean('blackhole'));
  await ev(() => { __ORB.menu.open(); T.secs(0.4, false); });
  const nrm = await ev(() => { const M = __ORB.menu; const a = M.toWorld(0, 0, 0), b = M.toWorld(0, 0, 1); return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }; });
  // theme swatch first (keeps the panel open), then a mode card (auto-closes)
  const pokeTheme = await ev((nrm) => {
    const M = __ORB.menu;
    for (let z = 0.07; z > 0.012; z -= 0.004) { T.pointAt(1, M.buttonWorld('theme-toxic', z), nrm); T.secs(1 / 72, false); }
    const hover = M.hover[1], blocked = __ORB.simHands[1].blocked;
    for (let z = 0.012; z > -0.012; z -= 0.003) { T.pointAt(1, M.buttonWorld('theme-toxic', z), nrm); T.secs(1 / 72, false); }
    T.secs(1 / 72, true);
    return { hover, blocked, theme: __ORB.theme.id };
  }, nrm);
  await shot('menu-1-poke-theme');
  ok('menu: fingertip hovers and the poking hand is blocked', pokeTheme.hover === 'theme-toxic' && pokeTheme.blocked, JSON.stringify(pokeTheme));
  ok('menu: poking a swatch changes the theme', pokeTheme.theme === 'toxic');
  const pokeMode = await ev((nrm) => {
    const M = __ORB.menu;
    for (let z = 0.012; z < 0.06; z += 0.004) { T.pointAt(1, M.buttonWorld('theme-toxic', z), nrm); T.secs(1 / 72, false); }
    T.secs(0.3, false);
    for (let z = 0.07; z > -0.012; z -= 0.003) { T.pointAt(1, M.buttonWorld('mode-vacuum', z), nrm); T.secs(1 / 72, false); }
    const mode = __ORB.sim.mode;
    for (let z = -0.012; z < 0.08; z += 0.004) { T.pointAt(1, M.buttonWorld('mode-vacuum', z), nrm); T.secs(1 / 72, false); }
    __ORB.synth(1, null);
    T.secs(0.8, false);
    return { mode, open: M.isOpen, dom: document.querySelector('#mode-vacuum').getAttribute('aria-checked') };
  }, nrm);
  ok('menu: poking a mode card switches mode, then the panel closes', pokeMode.mode === 'vacuum' && !pokeMode.open && pokeMode.dom === 'true', JSON.stringify(pokeMode));
  const wrist = await ev(() => {
    const O = __ORB, hd = O.head;
    T.watchPose(0, { x: hd.x - 0.06, y: hd.y - 0.32, z: hd.z - 0.33 });
    T.secs(0.5, false);
    const W = O.menu.wrist, n0 = O.hands[0].normal;
    const vis = W.visible;
    const along = (d) => ({ x: W.x - n0.x * d, y: W.y - n0.y * d, z: W.z - n0.z * d });
    for (let d = 0.08; d > -0.01; d -= 0.003) { T.watchPose(0, { x: hd.x - 0.06, y: hd.y - 0.32, z: hd.z - 0.33 }); T.pointAt(1, along(d), n0, { x: 0.3, y: -1, z: 0 }); T.secs(1 / 72, false); }
    const open = O.menu.isOpen;
    O.synth(0, null); O.synth(1, null);
    O.menu.close(); T.secs(0.3, false);
    return { vis, open };
  });
  ok('menu: wrist button shows on the back of the wrist and opens the menu', wrist.vis && wrist.open, JSON.stringify(wrist));
  await ev(() => { __ORB.setTheme('nebula'); __ORB.setMode('blackhole'); });
}

/* ---- XR session path (stand-in session + fake XRFrame): anchor, yawed box, recenter, AR passthrough, exit ---- */
if (want('xr')) {
  section('XR session path (stand-in session)');
  await ev(() => T.clean('blackhole'));
  const xr = await ev(() => {
    const O = __ORB, THREE = O.THREE;
    const yaw = 0.5;   // the player faces 0.5 rad to the left of -Z
    const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.25, yaw, 0, 'YXZ'));
    const pose = { position: { x: 0.6, y: 1.62, z: 0.9 }, orientation: { x: qq.x, y: qq.y, z: qq.z, w: qq.w } };
    O.xrTest.start('immersive-vr');
    const r = { view: O.dom.view, desktop: O.desktop.enabled };
    O.xrTest.frame(2, 1 / 72, pose, { render: false });
    const a = O.sim.anchor, b = O.sim.box;
    r.anchor = { x: a.x, y: a.y, z: a.z }; r.yaw = b.yaw;
    // expected: head + flatFwd(yaw) * 0.45, y = 1.62 - 0.30
    r.expect = { x: 0.6 - Math.sin(yaw) * 0.45, y: 1.32, z: 0.9 - Math.cos(yaw) * 0.45 };
    // the camera at the head, like three.js does in a real session
    O.camera.position.set(0.6, 1.62, 0.9); O.camera.quaternion.copy(qq); O.camera.updateMatrixWorld();
    O.xrTest.frame(Math.round(0.9 * 72), 1 / 72, pose, { render: false });
    O.xrTest.frame(1, 1 / 72, pose);
    r.out = T.outside();
    return r;
  });
  await shot('xr-1-session-start');
  ok('xr: session start hides the page and the mouse hand', xr.view === 'xr' && xr.desktop === false);
  const da = Math.hypot(xr.anchor.x - xr.expect.x, xr.anchor.y - xr.expect.y, xr.anchor.z - xr.expect.z);
  ok('xr: anchor + glass box placed from the first viewer pose (yawed)', da < 1e-3 && Math.abs(xr.yaw - 0.5) < 1e-6 && xr.out === 0, `anchor off by ${(da * 1000).toFixed(2)} mm, yaw ${xr.yaw.toFixed(3)}`);
  // black hole in the yawed box, then a snap: orbs must stay inside the yawed glass
  const yb = await ev(() => {
    const O = __ORB, A = O.sim.anchor, THREE = O.THREE;
    const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.25, 0.5, 0, 'YXZ'));
    const pose = { position: { x: 0.6, y: 1.62, z: 0.9 }, orientation: { x: qq.x, y: qq.y, z: qq.z, w: qq.w } };
    const P = { x: A.x + 0.3, y: A.y + 0.05, z: A.z + 0.25 }, n = { x: -0.8, y: -0.1, z: -0.6 };
    T.resetTally();
    const step = (s, fn) => { const k = Math.round(s * 72); for (let i = 0; i < k; i++) { fn && fn(i, k); O.xrTest.frame(1, 1 / 72, pose, { render: false }); T.observe(); } };
    step(1.4, (i, k) => O.synth(1, T.pose(1, P, n, Math.min(1, i / 18))));
    const held = O.sim.held[1];
    step(0.1, (i, k) => O.synth(1, T.pose(1, P, n, 1 - Math.min(1, (i + 1) / 6), { spread: 1 })));
    O.synth(1, null);
    step(0.5);
    O.xrTest.frame(1, 1 / 72, pose);
    return { held, ex: T.explodes.length, wall: T.tally.wall || 0, out: T.outside(), fin: T.finite() };
  });
  await shot('xr-2-yawed-blast');
  ok('xr: capture + snap inside the yawed box, nothing escapes', yb.held > 250 && yb.ex === 1 && yb.wall > 20 && yb.out === 0 && yb.fin, JSON.stringify(yb));
  const rc = await ev(() => {
    const O = __ORB, THREE = O.THREE;
    const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -0.7, 0, 'YXZ'));
    const pose = { position: { x: -0.2, y: 1.5, z: 0.4 }, orientation: { x: qq.x, y: qq.y, z: qq.z, w: qq.w } };
    O.xrTest.frame(2, 1 / 72, pose, { render: false });
    O.menu.press('recenter');
    O.xrTest.frame(3, 1 / 72, pose, { render: false });
    return { a: { ...O.sim.anchor }, yaw: O.sim.box.yaw, expect: { x: -0.2 + Math.sin(0.7) * 0.45, y: 1.2, z: 0.4 - Math.cos(0.7) * 0.45 } };
  });
  const dr = Math.hypot(rc.a.x - rc.expect.x, rc.a.y - rc.expect.y, rc.a.z - rc.expect.z);
  ok('xr: Recenter (menu) moves the blob + box in front of the head', dr < 1e-3 && Math.abs(rc.yaw + 0.7) < 1e-6, `off ${(dr * 1000).toFixed(2)} mm, yaw ${rc.yaw.toFixed(3)}`);
  const ex = await ev(() => { const O = __ORB; O.menu.open(); O.menu.press('exit'); T.secs(0.3, false); return { view: O.dom.view, xr: O.xr.active, desktop: O.desktop.enabled, a: { ...O.sim.anchor }, yaw: O.sim.box.yaw }; });
  ok('xr: Exit VR returns to the landing page, desktop input and default anchor', ex.view === 'landing' && !ex.xr && ex.desktop && Math.abs(ex.a.z + 0.45) < 1e-6 && ex.yaw === 0, JSON.stringify(ex));
  // mixed reality: passthrough look over a fake room
  await page.addStyleTag({ content: 'html.fake-room, html.fake-room body { background: linear-gradient(180deg,#8b8478 0%,#6e675d 55%,#4a443c 56%,#5a5249 100%) !important } html.fake-room #stars { display:none }' });
  await ev(() => {
    const O = __ORB, THREE = O.THREE;
    document.documentElement.classList.add('fake-room');
    O.xrTest.start('immersive-ar');
    const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, 0, 0, 'YXZ'));
    const pose = { position: { x: 0, y: 1.55, z: 0.3 }, orientation: { x: qq.x, y: qq.y, z: qq.z, w: qq.w } };
    O.camera.position.set(0, 1.55, 0.3); O.camera.quaternion.copy(qq); O.camera.updateMatrixWorld();
    const A = { x: 0, y: 1.25, z: -0.15 };
    const P = { x: A.x + 0.3, y: A.y, z: A.z + 0.05 }, n = { x: -1, y: 0, z: -0.2 };
    let k = 0;
    O.xrTest.frame(2, 1 / 72, pose, { render: false });
    for (; k < 100; k++) { O.synth(1, T.pose(1, P, n, Math.min(1, k / 20))); O.xrTest.frame(1, 1 / 72, pose, { render: k === 99 }); }
  });
  await shot('xr-3-passthrough');
  const ar = await ev(() => { const O = __ORB; const r = { sky: O.env.sky.visible, floor: O.env.floor.visible }; O.synth(1, null); O.xrTest.end(); T.secs(0.2, false); document.documentElement.classList.remove('fake-room'); r.after = O.env.sky.visible; r.view = O.dom.view; return r; });
  ok('xr: mixed reality hides sky + floor, restores them on exit', !ar.sky && !ar.floor && ar.after && ar.view === 'landing', JSON.stringify(ar));

  // onboarding (a first session: tutorial + wrist hint not yet done), the no-hands hint and a hidden session
  await ev(() => T.clean('blackhole'));
  const ob = await ev(() => {
    const O = __ORB, THREE = O.THREE, S = O.settings, out = {};
    S.tutorialDone = false; S.menuSeen = false;
    const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.25, 0, 0, 'YXZ'));
    const pose = { position: { x: 0, y: 1.6, z: 0.3 }, orientation: { x: qq.x, y: qq.y, z: qq.z, w: qq.w } };
    O.camera.position.set(0, 1.6, 0.3); O.camera.quaternion.copy(qq); O.camera.updateMatrixWorld();
    const step = (s, fn) => { const k = Math.round(s * 72); for (let i = 0; i < k; i++) { fn && fn(i, k); O.xrTest.frame(1, 1 / 72, pose, { render: false }); T.observe(); } };
    const hint = () => (O.xr.hintKey ? O.hud._hint.next || O.hud._hint.text : '');
    O.xrTest.start('immersive-vr');
    step(0.5);
    out.start = hint();
    const A = O.sim.anchor, P = { x: A.x + 0.3, y: A.y + 0.05, z: A.z + 0.1 }, n = { x: -1, y: 0, z: -0.25 };
    step(0.7, (i) => O.synth(1, T.pose(1, P, n, Math.min(1, i / 15))));
    out.pulling = hint(); out.pullHeld = O.sim.held[1];
    step(1.2, () => O.synth(1, T.pose(1, P, n, 1)));
    out.full = hint();
    step(0.1, (i) => O.synth(1, T.pose(1, P, n, 1 - Math.min(1, (i + 1) / 6), { spread: 1 })));
    out.saved = JSON.parse(localStorage.getItem('orbhole.settings.v1')).tutorialDone;
    step(3, () => O.synth(1, T.pose(1, P, n, 0)));
    out.again = hint();
    step(0.4, (i) => O.synth(1, T.pose(1, P, n, Math.min(1, i / 10))));
    out.tut = O.xr.tut;
    step(0.15, (i) => O.synth(1, T.pose(1, P, n, 1 - Math.min(1, (i + 1) / 6), { spread: 1 })));
    out.menuT = O.xr.menuHintT;
    step(2.2, () => O.synth(1, T.pose(1, P, n, 0)));
    out.menu = hint(); out.menuOn = O.xr.menuHintOn > 0;
    O.synth(1, null);
    step(4);
    out.noHands = hint();
    O.synth(1, T.pose(1, P, n, 0));
    step(0.4, () => O.synth(1, T.pose(1, P, n, 0)));
    out.handsBack = hint();
    // a hidden session: the scene freezes (sim, timers), the hands are let go of, audio is suspended; then it resumes
    const t0 = O.sim.time, mt = O.xr.menuHintT;
    O.xrTest.visibility('hidden');
    step(0.5, () => O.synth(1, T.pose(1, P, n, 1)));
    out.hidden = { frozen: O.sim.time === t0, audio: O.audio.suspended, hands: O.hands[1].present, held: O.sim.held[1] };
    O.xrTest.visibility('visible');
    step(0.3, () => O.synth(1, T.pose(1, P, n, 0)));
    out.visible = { runs: O.sim.time > t0, audio: O.audio.suspended, hands: O.hands[1].present };
    O.synth(1, null);
    O.xrTest.end(); T.secs(0.2, false);
    // a returning player: the title and a short mode hint, no tutorial
    O.xrTest.start('immersive-vr');
    step(0.3);
    out.returning = { tut: O.xr.tut, hint: hint(), menuT: O.xr.menuHintT };
    O.xrTest.end(); T.secs(0.2, false);
    return out;
  });
  ok('xr onboarding: a first session starts with "Make a fist near the orbs", which clears once the pull works',
    /fist/i.test(ob.start) && !/fist/i.test(ob.pulling), JSON.stringify({ start: ob.start, pulling: ob.pulling, held: ob.pullHeld }));
  ok('xr onboarding: a full ball held asks for the snap; the first blast saves tutorialDone',
    /snap/i.test(ob.full) && ob.saved === true, JSON.stringify({ full: ob.full, saved: ob.saved }));
  ok('xr onboarding: no close 2.5 s after the blast asks to pull them back; closing again finishes it',
    /again/i.test(ob.again) && ob.tut === 'done', JSON.stringify({ again: ob.again, tut: ob.tut }));
  ok('xr onboarding: the second blast brings the wrist-menu hint forward (shown ~1.5 s later)',
    ob.menuT > 0 && ob.menuT <= 1.5 && /wrist/.test(ob.menu) && ob.menuOn, JSON.stringify({ menuT: ob.menuT, menu: ob.menu }));
  ok('xr: no hands for 3 s says how to turn hand tracking on; it clears when a hand appears',
    /No hands detected/.test(ob.noHands) && !/No hands/.test(ob.handsBack), JSON.stringify({ noHands: ob.noHands, back: ob.handsBack }));
  ok('xr: a hidden session freezes the sim, lets go of the hands and suspends audio; visible again resumes',
    ob.hidden.frozen && ob.hidden.audio && !ob.hidden.hands && ob.visible.runs && !ob.visible.audio && ob.visible.hands, JSON.stringify({ hidden: ob.hidden, visible: ob.visible }));
  // the anchor waits for a real head pose (an emulated one is used after 1.5 s, then redone once from a real one);
  // a reference-space reset re-anchors from the next pose
  const an = await ev(() => {
    const O = __ORB, r = {};
    const at = (x, z, emu) => ({ position: { x, y: 1.6, z }, orientation: { x: 0, y: 0, z: 0, w: 1 }, emulatedPosition: emu });
    const az = () => +O.sim.anchor.z.toFixed(4);
    O.xrTest.start('immersive-vr');
    O.xrTest.frame(Math.round(1.0 * 72), 1 / 72, at(0, 0.5, true), { render: false });
    r.emu1s = { pending: O.xr.anchorPending, z: az() };
    O.xrTest.frame(2, 1 / 72, at(0, 0.3, false), { render: false });
    r.real = { pending: O.xr.anchorPending, z: az() };
    O.xrTest.end(); T.secs(0.2, false);
    O.xrTest.start('immersive-vr');
    O.xrTest.frame(Math.round(1.7 * 72), 1 / 72, at(0, 0.5, true), { render: false });
    r.emu17 = { pending: O.xr.anchorPending, z: az() };
    O.xrTest.frame(2, 1 / 72, at(0, 0.2, false), { render: false });
    r.redo = az();
    O.xrTest.referenceReset();
    O.xrTest.frame(2, 1 / 72, at(0, -0.1, false), { render: false });
    r.reset = az();
    O.xrTest.end(); T.secs(0.2, false);
    return r;
  });
  ok('xr: the anchor waits for a real head pose (or 1.5 s), redoes an emulated one once; a reference-space reset re-anchors',
    an.emu1s.pending && an.real.z === -0.15 && !an.emu17.pending && an.emu17.z === 0.05 && an.redo === -0.25 && an.reset === -0.55, JSON.stringify(an));
  ok('xr onboarding: a returning player gets a short mode hint, no tutorial; the wrist hint waits 45 s',
    ob.returning.tut === 'done' && /Close your hand/.test(ob.returning.hint) && ob.returning.menuT > 40, JSON.stringify(ob.returning));
}

/* ---- desktop: real mouse + keyboard + toolbar through the page ---- */
if (want('desk')) {
  section('desktop: mouse, keyboard, toolbar');
  await ev(() => { T.clean('blackhole'); __ORB.dom.showLanding(); T.secs(0.3, false); });
  await page.click('#btn-desktop');
  await page.waitForTimeout(700);
  await ev(() => T.secs(0.6, false));
  const view = await ev(() => __ORB.dom.view);
  ok('desktop: "Play on this screen" shows the toolbar', view === 'desktop');
  // hold the left button near the blob: the mouse hand becomes a black hole
  const scr = await ev(() => { const O = __ORB, a = O.sim.anchor, v = new O.THREE.Vector3(a.x + 0.16, a.y + 0.02, a.z).project(O.camera); return { x: (v.x + 1) / 2 * innerWidth, y: (1 - v.y) / 2 * innerHeight }; });
  await page.mouse.move(scr.x - 30, scr.y);
  await ev(() => T.secs(0.1, false));
  await page.mouse.move(scr.x, scr.y, { steps: 4 });
  await ev(() => { T.resetTally(); T.secs(0.15, false); });
  await page.mouse.down();
  await ev(() => T.secs(2.2, true));
  await shot('desk-1-mouse-hold');
  const mh = await ev(() => ({ held: __ORB.sim.held[1], src: __ORB.simHands[1].source, hand: { ...T.hand } }));
  ok('desktop: holding the left button pulls the orbs in', mh.held > 200 && mh.src === 'mouse', JSON.stringify(mh));
  await page.mouse.click(scr.x, scr.y, { button: 'right' });
  await ev(() => T.secs(0.12, false));
  await page.mouse.up();
  await ev(() => T.secs(0.3, true));
  await shot('desk-2-mouse-snap');
  const ms = await ev(() => ({ ex: T.explodes.slice() }));
  ok('desktop: right-click explodes the ball', ms.ex.length >= 1 && ms.ex[0].count > 150, JSON.stringify(ms.ex));
  await page.mouse.move(5, H - 5);
  // keyboard
  await page.keyboard.press('3');
  await page.keyboard.press('t');
  await page.keyboard.press('f');
  await ev(() => { __ORB.pause(false); });
  await page.waitForTimeout(800);
  await ev(() => { __ORB.pause(true); });
  const kb = await ev(() => ({ mode: __ORB.sim.mode, theme: __ORB.theme.id, perf: !!document.getElementById('perf') && !document.getElementById('perf').hidden, txt: document.getElementById('perf') && document.getElementById('perf').textContent }));
  ok('desktop keys: 3 = vacuum, T = next theme, F = perf readout', kb.mode === 'vacuum' && kb.theme === 'lava' && kb.perf, `${kb.mode} ${kb.theme} | ${kb.txt && kb.txt.split('\n')[0]}`);
  await page.keyboard.press('f');
  // toolbar buttons
  await page.click('#mode-sculpt');
  await page.click('.theme-swatch[data-theme=ocean]');
  await page.click('#btn-sound');
  await page.click('#btn-autoreform');
  await ev(() => T.secs(0.5, true));
  await shot('desk-3-toolbar');
  const tb = await ev(() => ({ mode: __ORB.sim.mode, theme: __ORB.theme.id, sound: __ORB.audio.enabled, auto: __ORB.sim.autoReform, s: JSON.parse(localStorage.getItem('orbhole.settings.v1')) }));
  ok('toolbar: mode / theme / sound / auto-reform reach the game and are saved', tb.mode === 'sculpt' && tb.theme === 'ocean' && !tb.sound && !tb.auto && tb.s.sound === false && tb.s.autoReform === false && tb.s.theme === 'ocean', JSON.stringify(tb));
  await page.click('#btn-sound');
  await page.click('#btn-autoreform');
  await page.click('#btn-reform');
  await ev(() => T.secs(0.2, false));
  const rf = await ev(() => ({ t: { ...T.tally }, sound: __ORB.audio.enabled }));
  ok('toolbar: Reform starts the reform, Sound back on', (rf.t.reform || 0) >= 1 && rf.sound, JSON.stringify(rf.t));
  // reload: settings persist
  await page.reload();
  await page.waitForFunction(() => window.__ORB && window.__ORB.stats.frames > 2, null, { timeout: 120000 });
  const per = await ev(() => ({ mode: __ORB.sim.mode, theme: __ORB.theme.id, auto: __ORB.sim.autoReform, sound: __ORB.audio.enabled }));
  ok('settings persist across a reload', per.mode === 'sculpt' && per.theme === 'ocean' && per.auto === true && per.sound === true, JSON.stringify(per));
  await ev(pageHelpers);
  await ev(() => { __ORB.pause(true); __ORB.env.bakeNow(); __ORB.unlockAudio(); __ORB.dom.hideAll(); __ORB.setTheme('nebula'); T.clean('blackhole'); });
  await page.waitForFunction(() => __ORB.audio.ready, null, { timeout: 20000 }).catch(() => {});
}

/* ---- robustness: tracking loss mid-hold, mode switch mid-action, garbage poses ---- */
if (want('robust')) {
  section('robustness');
  await ev(() => T.clean('blackhole'));
  const rb = await ev(() => {
    const O = __ORB, A = O.sim.anchor;
    const P = { x: A.x + 0.35, y: A.y, z: A.z + 0.1 }, n = { x: -1, y: 0, z: -0.2 };
    T.secs(1.0, false, (i) => O.synth(1, T.pose(1, P, n, Math.min(1, i / 15))));
    const held = O.sim.held[1];
    O.synth(1, null);                    // tracking lost mid-hold
    T.secs(0.5, false);
    const r = { held, after: O.sim.held[1], hand: { ...T.hand } };
    T.secs(0.8, false, (i) => O.synth(1, T.pose(1, P, n, Math.min(1, i / 15))));
    O.setMode('vacuum'); T.secs(0.3, false, () => O.synth(1, T.pose(1, P, n, 1)));
    O.setMode('sculpt'); T.secs(0.3, false, () => O.synth(1, T.pose(1, P, n, 1)));
    O.setMode('blackhole'); T.secs(0.3, false, () => O.synth(1, T.pose(1, P, n, 1)));
    O.synth(0, { handedness: 'left', palm: [NaN, 1, 0], quat: [0, 0, 0, 1], curl: 0.5 });
    T.secs(0.2, false);
    O.synth(0, { handedness: 'left', palm: [1e9, 1e9, 1e9], quat: [0, 0, 0, 0], curl: NaN });
    T.secs(0.2, false);
    O.synth(0, null); O.synth(1, null);
    T.secs(0.3, false);
    r.fin = T.finite(); r.out = T.outside();
    return r;
  });
  ok('robust: tracking loss mid-hold releases gracefully', rb.held > 100 && rb.after === 0 && (rb.hand.release || 0) >= 1, JSON.stringify(rb));
  ok('robust: mode switches mid-action + garbage hands: no NaN, nothing outside the box', rb.fin && rb.out === 0);
}

/* ---- chaos: 30 s of random two-hand play in all modes; invariants checked on every frame ---- */
let chaos = null;
if (want('chaos')) {
  section('chaos');
  await ev(() => T.clean('blackhole'));
  const w0 = Date.now();
  chaos = await ev(() => T.chaos(30, 0x0bb1e));
  const after = await ev(() => {
    const O = __ORB;
    O.setMode('blackhole'); O.setAutoReform(true); O.setTheme('nebula');
    const r = { alive0: O.sim.alive, viewNaN: T.viewNaN() };
    O.reform(); T.secs(2.0, true);
    r.home = T.near(O.sim.anchor, 0.2); r.alive = O.sim.alive; r.inv = { ...T.inv };
    return r;
  });
  const c = chaos, I = after.inv, pf = c.perf;
  const mt = c.modeT;
  console.log(`  ${c.frames} frames, ${c.simT.toFixed(1)} s sim (black hole ${mt.blackhole.toFixed(1)} s, sculpt ${mt.sculpt.toFixed(1)} s, vacuum ${mt.vacuum.toFixed(1)} s), ` +
    `${c.themes} theme changes, ${c.reforms} reform/auto toggles, ${c.menu} menu open/close, ${c.lost} dropouts, ${c.teleports} teleports, ${c.snaps} snap attempts, ${((Date.now() - w0) / 1000).toFixed(1)} s wall`);
  console.log(`  sim events ${JSON.stringify(T_tally(await ev(() => T.tally)))}`);
  console.log(`  hand events ${JSON.stringify(await ev(() => T.hand))}`);
  ok('chaos: 30 s of random two-hand play covers all three modes (irregular dt + hitches, dropouts, teleports)',
    c.simT >= 30 && mt.blackhole > 6 && mt.sculpt > 6 && mt.vacuum > 6 && c.lost > 0 && c.teleports > 0, `${c.frames} frames`);
  const { blackhole: eb, sculpt: es, vacuum: evc } = c.modeEv;
  ok('chaos: every mode got played (black hole explodes, sculpt clay touched / grabbed, vacuum consumes)',
    (eb.explode || 0) >= 1 && c.maxHeld > 20 && (es.touch || 0) + (es.grab || 0) >= 1 && (evc.consume || 0) >= 1,
    `black hole: explode ${eb.explode || 0}, release ${eb.release || 0}, max held ${c.maxHeld}; sculpt: touch ${es.touch || 0}, grab ${es.grab || 0}, max grabbed ${c.maxGrab}; vacuum: consume ${evc.consume || 0}`);
  ok('chaos: no NaN on any frame (sim, hand states, colliders) and none in any view buffer / uniform', I.nanFrames === 0 && after.viewNaN.length === 0,
    I.nanFrames ? `first at ${I.firstNaN}` : after.viewNaN.join(', '));
  ok('chaos: every live orb inside the glass box on every frame', I.maxOut === 0, `${I.outFrames} frames with escapees, max ${I.maxOut}`);
  ok('chaos: afterwards Reform brings the whole blob home, nothing lost', after.home >= 290 && after.alive === 300, `${after.home}/300 home, alive ${after.alive}`);
  ok('chaos: CPU per frame stays in budget under abuse (JS mean < 2 ms, p95 < 4 ms)', pf.js.mean < 2 && pf.js.p95 < 4,
    `js mean ${pf.js.mean.toFixed(3)} / p95 ${pf.js.p95.toFixed(3)} / max ${pf.js.max.toFixed(2)} ms; sim mean ${pf.sim.mean.toFixed(3)} / max ${pf.sim.max.toFixed(2)} ms`);
  await ev(() => T.clean('blackhole'));
}
function T_tally(t) { return Object.fromEntries(Object.entries(t).sort((a, b) => b[1] - a[1])); }

/* ---- CPU per frame (JS: hands + menu + sim + events + audio + views; no render) over a busy scenario ---- */
let perf = null;
if (want('perf')) {
  section('performance');
  await ev(() => T.clean('blackhole'));
  perf = await ev(() => {
    const O = __ORB, A = O.sim.anchor;
    const PL = { x: A.x - 0.36, y: A.y + 0.02, z: A.z + 0.1 }, NL = { x: 1, y: 0, z: -0.25 };
    const PR = { x: A.x + 0.36, y: A.y + 0.02, z: A.z + 0.1 }, NR = { x: -1, y: 0, z: -0.25 };
    const busy = () => {
      // both hands pull, carry, snap; then a vacuum run with both hands
      T.secs(1.3, false, (i) => { const c = Math.min(1, i / 18); O.synth(0, T.pose(0, PL, NL, c)); O.synth(1, T.pose(1, PR, NR, c)); });
      T.secs(0.5, false, (i, k) => { const u = (i + 1) / k; O.synth(0, T.pose(0, { x: PL.x, y: PL.y + 0.1 * u, z: PL.z }, NL, 1)); O.synth(1, T.pose(1, { x: PR.x, y: PR.y + 0.1 * u, z: PR.z }, NR, 1)); });
      T.secs(0.1, false, (i) => { const c = 1 - Math.min(1, (i + 1) / 6); O.synth(0, T.pose(0, PL, NL, c, { spread: 1 })); O.synth(1, T.pose(1, PR, NR, c, { spread: 1 })); });
      T.secs(1.5, false, () => { O.synth(0, T.pose(0, PL, NL, 0, { spread: 1 })); O.synth(1, T.pose(1, PR, NR, 0, { spread: 1 })); });
      O.setMode('vacuum');
      T.secs(2.0, false, (i) => { const c = Math.min(1, i / 15); O.synth(0, T.pose(0, PL, NL, c)); O.synth(1, T.pose(1, PR, NR, c)); });
      O.setMode('blackhole');
      O.synth(0, null); O.synth(1, null);
      T.secs(0.3, false);
    };
    busy();                                        // warm-up (JIT)
    O.sim.reset(false); T.secs(0.3, false);
    O.perf.reset();
    T.resetTally();
    const w0 = performance.now();
    busy();
    const wall = performance.now() - w0;
    const rep = O.perf.report();
    rep.simEvents = { ...T.tally };
    rep.wallPerFrame = wall / Math.max(1, rep.frames);   // incl. the test's own pose building (makeHandPose ×2)
    // retention check: heap before / after many frames (forced GC). Sound off meanwhile: Web Audio one-shots still
    // playing are held by the audio thread, which swings the number by ±10 KB per frame of noise.
    if (window.gc && performance.memory) {
      O.setSound(false);
      O.sim.reset(false); T.secs(0.3, false);
      busy(); busy();
      gc(); const h0 = performance.memory.usedJSHeapSize;
      const f0 = T.m.frames;
      busy(); busy(); busy();
      gc(); const h1 = performance.memory.usedJSHeapSize;
      rep.heapPerFrame = (h1 - h0) / Math.max(1, T.m.frames - f0);
      rep.heapFrames = T.m.frames - f0;
      O.setSound(true);
    }
    return rep;
  });
  const f = (s) => `${s.mean.toFixed(3)} / ${s.p95.toFixed(3)} / ${s.max.toFixed(2)}`;
  console.log(`\nCPU per frame over a busy scenario (${perf.frames} frames; mean / p95 / max ms, desktop CPU, headless):`);
  for (const k of ['hands', 'menu', 'sim', 'events', 'audio', 'views', 'js']) console.log(`  ${k.padEnd(7)} ${f(perf[k])}`);
  console.log(`  wall    ${perf.wallPerFrame.toFixed(3)} ms per frame (whole tick without render + the test's hand posing)`);
  if (perf.heapPerFrame != null) console.log(`  heap growth ${perf.heapPerFrame.toFixed(0)} B/frame after GC`);
  ok('perf: JS frame (hands+sim+views+…) mean < 2 ms on desktop', perf.js.mean < 2.0, `mean ${perf.js.mean.toFixed(3)} ms, p95 ${perf.js.p95.toFixed(3)} ms`);
  if (perf.heapPerFrame != null) ok('perf: nothing retained per frame (heap after GC does not grow)', perf.heapPerFrame < 128, `${perf.heapPerFrame.toFixed(0)} B/frame over ${perf.heapFrames} frames`);
  // rendering: CPU cost of renderer.render (three.js + GL calls; on SwiftShader the GL calls rasterise on the CPU, so
  // this is a software-GPU number, not a Quest one) and the real animation loop's frame rate
  const rp = await ev(() => {
    const O = __ORB, A = O.sim.anchor;
    const P = { x: A.x + 0.3, y: A.y + 0.02, z: A.z + 0.1 }, N = { x: -1, y: 0, z: -0.2 };
    T.secs(0.3, false, (i) => O.synth(1, T.pose(1, P, N, Math.min(1, i / 12))));
    O.perf.reset();
    for (let k = 0; k < 40; k++) { O.synth(1, T.pose(1, P, N, 1)); O.frame(1, T.DT); T.budget(); T.observe(); }
    const r = O.perf.report();
    O.synth(1, null); T.secs(0.3, false);
    return { render: r.render, frames: r.frames, calls: O.stats.calls, tris: O.stats.triangles, px: O.renderer.getPixelRatio() };
  });
  await ev(() => { __ORB.dom.showDesktop && __ORB.dom.showDesktop(); __ORB.pause(false); });
  await page.waitForTimeout(3000);
  const live = await ev(() => { const O = __ORB; const r = { fps: O.stats.fps, view: O.dom.view }; O.pause(true); O.dom.hideAll(); return r; });
  console.log(`  render: ${rp.render.mean.toFixed(2)} ms mean CPU per rendered frame (${rp.calls} calls, ${(rp.tris / 1000).toFixed(0)}k tris, px ×${rp.px}); live loop ${live.fps.toFixed(1)} fps on SwiftShader at ${W}×${H}`);
  perf.render = rp.render; perf.liveFps = live.fps;
  ok('perf: the live animation loop runs (software GPU, informational)', live.fps > 2, `${live.fps.toFixed(1)} fps, render ${rp.render.mean.toFixed(1)} ms CPU`);
}

/* ---- the real WebXR session in IWER (emulated Meta Quest 3, tracked hands) ---- */
let iwerBad = [];
if (want('iwer')) {
  section('IWER: emulated Quest 3 session');
  try { iwerBad = await runIwer({ browser, port: server.port, ok, shots: SHOTS, outDir: OUT }); }
  catch (e) { ok('iwer: suite ran to the end', false, e.stack || e.message); }
}

/* ---- the end: whole-run invariants ---- */
section('whole run');
const inv = await ev(() => ({ ...T.inv, fin: T.finite(), viewNaN: T.viewNaN() }));
ok('every observed frame: all live orbs inside the glass box', inv.maxOut === 0, `${inv.frames} frames checked, ${inv.outFrames} with escapees (max ${inv.maxOut})`);
ok('every observed frame: no NaN in the sim or the hands; none in any view buffer now', inv.nanFrames === 0 && inv.fin && inv.viewNaN.length === 0,
  inv.nanFrames ? `first at ${inv.firstNaN}` : inv.viewNaN.join(', '));
ok('draw budget: ≤ 24 draw calls and < 250k triangles on every rendered frame', inv.maxCalls <= 24 && inv.maxTris < 250000,
  `${inv.rendered} rendered frames: max ${inv.maxCalls} calls, ${(inv.maxTris / 1000).toFixed(0)}k triangles`);
ok('zero console errors / warnings / page errors / unhandled rejections', consoleBad.length === 0, consoleBad.slice(0, 8).join(' | '));

await browser.close();
server.stop();
if (perf) fs.writeFileSync(path.join(OUT, 'check-perf.json'), JSON.stringify(perf, null, 1));
finish();

function finish() {
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed in ${((Date.now() - T_START) / 1000).toFixed(0)} s${failed.length ? ' — FAILED: ' + failed.map((r) => r.name).join('; ') : ''}`);
  process.exit(failed.length ? 1 : 0);
}
