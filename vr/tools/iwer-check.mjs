#!/usr/bin/env node
// ORBHOLE in a real (emulated) WebXR session: Meta's Immersive Web Emulation Runtime (IWER, node_modules/iwer) is
// injected before the app loads and emulates a Meta Quest 3 in hand-tracking mode. The test clicks Enter VR like a
// player, so everything runs for real: navigator.xr.requestSession, three.js presenting through an XRWebGLLayer,
// the local-floor reference space, XRFrame.getViewerPose, and HandTracker reading 25 XRJointSpaces per hand through
// XRFrame.fillPoses. Hands are driven with IWER's captured Quest hand poses ('open', 'fist', 'point', ...), pinned in
// space with XRHandInput.setPin and blended with beginPoseTransition, from a callback in the session's own frame loop.
//
// Time is Playwright's fake clock: after the session starts it is paused and advanced with clock.runFor, so every XR
// frame has dt = 1/60 s however slow the software GPU is (SwiftShader takes ~100 ms per stereo frame).
//
//   node tools/iwer-check.mjs [--shots]          (or as the 'iwer' section of tools/check.mjs)
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';
import http from 'http';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IWER_JS = path.join(ROOT, 'node_modules/iwer/build/iwer.min.js');
const VIEW_W = 960, VIEW_H = 540;          // stereo: each eye 480 × 540
const FRAME_MS = 1000 / 60;                // the fake clock's animation-frame interval
// The player: standing a little off the origin, turned 0.3 rad to the left and looking slightly down at the blob.
const HEAD = { x: 0.03, y: 1.62, z: 0.05, yaw: 0.3, pitch: -0.25 };
const IGNORE = [/GPU stall due to ReadPixels/, /fonts\.(googleapis|gstatic)\.com/];

/* ---- page side: installed before the app (IWER + the emulated device) ---- */
function installDevice(head) {
  /* global IWER */
  const d = new IWER.XRDevice(IWER.metaQuest3, { stereoEnabled: true });
  d.installRuntime({ forceInstall: true });         // headless Chromium has its own (empty) navigator.xr
  d.primaryInputMode = 'hand';
  d.position.set(head.x, head.y, head.z);
  // yaw about +Y, then pitch about the local X (YXZ order)
  const cy = Math.cos(head.yaw / 2), sy = Math.sin(head.yaw / 2), cp = Math.cos(head.pitch / 2), sp = Math.sin(head.pitch / 2);
  d.quaternion.set(cy * sp, sy * cp, -sy * sp, cy * cp);
  window.__iwer = d;
  // count how the app reads hand joints (the real XRFrame path)
  window.__iwerReads = { fillPoses: 0, spaces: 0, radii: 0, jointPose: 0 };
  const P = IWER.XRFrame.prototype, R = window.__iwerReads;
  const fp = P.fillPoses, fr = P.fillJointRadii, gj = P.getJointPose;
  P.fillPoses = function (s, b, t) { R.fillPoses++; R.spaces = s.length; return fp.call(this, s, b, t); };
  P.fillJointRadii = function (s, r) { R.radii++; return fr.call(this, s, r); };
  P.getJointPose = function (j, b) { R.jointPose++; return gj.call(this, j, b); };
  window.addEventListener('unhandledrejection', (e) => console.error('unhandledrejection', e.reason && (e.reason.stack || e.reason.message || e.reason)));
  try { localStorage.clear(); } catch (e) { /* ignore */ }
}

/* ---- page side: the per-frame driver and hand helpers (window.X) ---- */
function pageHelpers() {
  const O = window.__ORB, D = window.__iwer;
  const v = (x, y, z) => ({ x, y, z });
  const norm = (a) => { const l = Math.hypot(a.x, a.y, a.z) || 1; return v(a.x / l, a.y / l, a.z / l); };
  const ortho = (n, f) => { const d = n.x * f.x + n.y * f.y + n.z * f.z; return norm(v(f.x - n.x * d, f.y - n.y * d, f.z - n.z * d)); };
  const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const q = { x: 0, y: 0, z: 0, w: 1 };
  const X = {
    v, norm, ortho, dot,
    q: [], frames: 0,
    tally: {}, hand: [{}, {}], explodes: [], maxOut: 0, nan: false, minTimeScale: 1, maxHeld: [0, 0],
    reset() { X.tally = {}; X.hand = [{}, {}]; X.explodes = []; X.maxOut = 0; X.minTimeScale = 1; X.maxHeld = [0, 0]; },
    /** Run in the XR session's own frame loop, after three.js' callback (so after this frame's sim step). */
    attach() {
      const s = O.xr.session;
      const tick = () => {
        if (O.xr.session !== s) return;
        s.requestAnimationFrame(tick);
        X.frames++;
        X.observe();
        const f = X.q.shift();
        if (f) f();
      };
      s.requestAnimationFrame(tick);
    },
    /** Queue fn(k, n) for the next n frames (a change made in frame k is seen by the app in frame k + 1). */
    seq(n, fn) { for (let k = 0; k < n; k++) X.q.push(() => fn(k, n)); },
    observe() {
      const S = O.sim;
      for (const e of S.events) {
        X.tally[e.type] = (X.tally[e.type] || 0) + 1;
        if (e.type === 'explode') X.explodes.push({ count: e.count, power: e.power, hand: e.hand });
      }
      for (let k = 0; k < 2; k++) {
        for (const e of O.tracker.hands[k].events) X.hand[k][e.type] = (X.hand[k][e.type] || 0) + 1;
        X.maxHeld[k] = Math.max(X.maxHeld[k], S.held[k]);
      }
      X.minTimeScale = Math.min(X.minTimeScale, O.timeScale);
      const o = X.outside();
      if (o > X.maxOut) X.maxOut = o;
      if (!X.finite()) X.nan = true;
    },
    finite() {
      const S = O.sim;
      for (const a of [S.px, S.py, S.pz, S.vx, S.vy, S.vz]) for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false;
      return true;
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
    near(c, r) {
      const S = O.sim; let k = 0;
      for (let i = 0; i < S.n; i++) if (S.state[i] !== 4 && Math.hypot(S.px[i] - c.x, S.py[i] - c.y, S.pz[i] - c.z) < r) k++;
      return k;
    },
    hw(i) { return i ? D.hands.right : D.hands.left; },
    /** Pin hand i: `anchor` (an IWER hand anchor: 'wrist', 'index-tip', ...) at `at`, the wrist frame turned so the palm
     *  faces `n` and the fingers point along `f` (WebXR wrist frame: -Z fingers, +Y back of the hand). */
    pin(i, at, n, f, anchor = 'wrist') {
      n = norm(n); f = ortho(n, f);
      O.handFrameQuat(n, f, q);
      X.hw(i).setPin({ anchor, target: [at.x, at.y, at.z], wristRotation: [q.x, q.y, q.z, q.w] });
    },
    pose(i, id) { const h = X.hw(i); h.poseTransitionProgress = null; h.poseId = id; },
    /** Blend hand i to pose `id` over n frames (IWER's own joint-by-joint blend). */
    blend(i, id, n) {
      X.q.push(() => X.hw(i).beginPoseTransition(id));
      X.seq(n, (k) => { X.hw(i).poseTransitionProgress = (k + 1) / n; });
    },
    /** Hand state summary (numbers rounded). */
    state(i) {
      const H = O.tracker.hands[i];
      const r3 = (p) => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: +p.z.toFixed(4) });
      return { present: H.present, tracked: H.tracked, source: H.source, presence: H.presence, openness: H.openness,
        hold: H.hold, fist: H.fist, pointing: H.pointing, pinch: H.pinch, blocked: H.blocked,
        palm: r3(H.palm), normal: r3(H.normal), forward: r3(H.forward), wrist: r3(v(H.joints[0], H.joints[1], H.joints[2])),
        indexTip: r3(H.indexTip), colliders: H.colliderCount,
        finite: Array.from(H.joints).every(Number.isFinite) && Array.from(H.radii).every((r) => r > 0 && r < 0.05) };
    },
  };
  window.X = X;
  return true;
}

function get(url) {
  return new Promise((res) => { http.get(url, (r) => { r.resume(); res(r.statusCode); }).on('error', () => res(0)); });
}

/**
 * Run the IWER suite in a fresh context of `browser`. `ok(name, pass, extra)` records a result; `shot(name)` paths are
 * test-output/iwer-*.png when `shots`. Returns the console problems seen in this context.
 */
export async function runIwer({ browser, port, ok, shots = false, outDir = path.join(ROOT, 'test-output') }) {
  const ctx = await browser.newContext({ viewport: { width: VIEW_W, height: VIEW_H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const bad = [];
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    const t = m.text();
    if (!IGNORE.some((re) => re.test(t))) bad.push(`[${m.type()}] ${t}`);
  });
  page.on('pageerror', (e) => bad.push(`[pageerror] ${e.message}`));
  const ev = (fn, a) => page.evaluate(fn, a);
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(outDir, `iwer-${name}.png`) }); };
  /** advance the paused clock by s seconds of frames (60 Hz) */
  const run = (s) => page.clock.runFor(Math.round(s * 1000));
  /** run until the frame driver's queue is empty (+ extra seconds) */
  const drain = async (extra = 0) => {
    for (let i = 0; i < 400; i++) { if ((await ev(() => X.q.length)) === 0) break; await page.clock.runFor(FRAME_MS * 4); }
    if (extra > 0) await run(extra);
  };

  await page.clock.install();
  await page.addInitScript({ path: IWER_JS });
  await page.addInitScript(installDevice, HEAD);
  await page.goto(`http://localhost:${port}/index.html`);
  await page.waitForFunction(() => window.__ORB && window.__ORB.stats.frames > 3, null, { timeout: 120000, polling: 100 });
  await page.waitForFunction(() => !document.getElementById('btn-vr').hidden, null, { timeout: 20000, polling: 100 }).catch(() => {});

  const sup = await ev(() => ({ vr: !document.getElementById('btn-vr').hidden, ar: !document.getElementById('btn-ar').hidden,
    ua: navigator.userAgent, iwer: window.__iwer && window.__iwer.version }));
  ok('iwer: emulated Quest 3 offers Enter VR and Enter Mixed Reality', sup.vr && sup.ar, `IWER ${sup.iwer}, UA "${sup.ua.slice(0, 48)}…"`);

  // ---- Enter VR like a player ----
  await page.click('#btn-vr');
  await page.waitForFunction(() => __ORB.xr.active, null, { timeout: 30000, polling: 100 });
  const tNow = await ev(() => Date.now());
  await page.clock.pauseAt(tNow + 500);
  await ev(pageHelpers);
  await ev(() => { __ORB.env.bakeNow(); X.attach(); });
  await run(0.5);
  const s0 = await ev(() => {
    const O = __ORB, s = O.xr.session, R = window.__iwerReads;
    return {
      presenting: O.renderer.xr.isPresenting, view: O.dom.view, desktop: O.desktop.enabled,
      features: Array.from(s.enabledFeatures || []), blend: s.environmentBlendMode, refType: O.renderer.xr.getReferenceSpace() && O.renderer.xr.getReferenceSpace().constructor.name,
      inputs: Array.from(s.inputSources).map((i) => ({ h: i.handedness, joints: i.hand ? i.hand.size : 0 })),
      head: { ...O.head }, anchor: { ...O.sim.anchor }, yaw: O.sim.box.yaw, dt: O.stats.dt, reads: { ...R },
      hands: [X.state(0), X.state(1)],
      hint: O.xr.hintKey ? O.hud._hint.text : '', tut: O.xr.tut, rate: s.frameRate, target: O.xr.gov.target,
    };
  });
  ok('iwer: Enter VR starts an immersive-vr session; three.js presents; the page and mouse hand step aside',
    s0.presenting && s0.view === 'xr' && !s0.desktop && s0.blend === 'opaque', `blend ${s0.blend}, dt ${(s0.dt * 1000).toFixed(1)} ms`);
  ok('iwer: session has local-floor + hand-tracking', s0.features.includes('local-floor') && s0.features.includes('hand-tracking'), s0.features.join(', '));
  ok('iwer: two tracked hands with 25 joints each', s0.inputs.length === 2 && s0.inputs.every((i) => i.joints === 25), JSON.stringify(s0.inputs));
  ok('iwer: a first session opens the Black Hole tutorial; a Quest 3 asks for 90 Hz', /fist/i.test(s0.hint) && s0.tut === 'fist' && s0.target === 90,
    `hint "${s0.hint}", step ${s0.tut}, target ${s0.target} Hz, session ${s0.rate} Hz`);
  // anchor from the first real viewer pose (local-floor == IWER's global space: floor at y = 0)
  const hd = Math.hypot(s0.head.x - HEAD.x, s0.head.y - HEAD.y, s0.head.z - HEAD.z);
  const exp = { x: HEAD.x - Math.sin(HEAD.yaw) * 0.45, y: HEAD.y - 0.3, z: HEAD.z - Math.cos(HEAD.yaw) * 0.45 };
  const da = Math.hypot(s0.anchor.x - exp.x, s0.anchor.y - exp.y, s0.anchor.z - exp.z);
  ok('iwer: head pose from XRFrame.getViewerPose; blob + glass box anchored in front of it, yawed to the facing',
    hd < 0.002 && da < 0.002 && Math.abs(s0.yaw - HEAD.yaw) < 0.002, `head off ${(hd * 1000).toFixed(1)} mm, anchor off ${(da * 1000).toFixed(1)} mm, yaw ${s0.yaw.toFixed(3)}`);
  const hs = s0.hands;
  ok('iwer: HandTracker sees both hands through XRFrame.fillPoses (25 joints) + fillJointRadii',
    hs.every((h) => h.present && h.tracked && h.source === 'hand' && h.finite && h.colliders > 40) && s0.reads.fillPoses > 20 && s0.reads.spaces === 25 && s0.reads.radii > 20,
    `fillPoses ×${s0.reads.fillPoses} (${s0.reads.spaces} spaces), radii ×${s0.reads.radii}, getJointPose ×${s0.reads.jointPose}, colliders ${hs[0].colliders}/${hs[1].colliders}`);
  await shot('1-session');

  // ---- palm normals: pin each wrist in a known frame and compare ----
  const A = s0.anchor;
  const frames = [
    { n: { x: 0, y: -1, z: 0 }, f: { x: 0, y: 0, z: -1 } },          // palm down, fingers forward
    { n: { x: -1, y: 0, z: 0 }, f: { x: 0, y: 1, z: -0.3 } },        // palm left, fingers up
    { n: { x: 0.3, y: 0.2, z: 1 }, f: { x: 0, y: 1, z: 0 } },        // palm toward the player (back to the blob)
  ];
  const normals = [];
  for (const fr of frames) {
    await ev((fr) => {
      const A = __ORB.sim.anchor;
      X.pose(0, 'flat'); X.pose(1, 'flat');
      X.wristAt = [X.v(A.x - 0.3, A.y + 0.1, A.z + 0.15), X.v(A.x + 0.3, A.y + 0.1, A.z + 0.15)];
      X.pin(0, X.wristAt[0], fr.n, fr.f);
      X.pin(1, X.wristAt[1], fr.n, fr.f);
    }, fr);
    await run(0.4);
    normals.push(await ev((fr) => {
      const n = X.norm(fr.n), f = X.ortho(n, fr.f);
      return [0, 1].map((i) => {
        const s = X.state(i), w = X.wristAt[i];
        return { dn: X.dot(n, s.normal), df: X.dot(f, s.forward), wristErr: Math.hypot(s.wrist.x - w.x, s.wrist.y - w.y, s.wrist.z - w.z) };
      });
    }, fr));
  }
  const all = normals.flat();
  const worstN = Math.min(...all.map((r) => r.dn)), worstF = Math.min(...all.map((r) => r.df)), worstW = Math.max(...all.map((r) => r.wristErr));
  ok('iwer: joints land where IWER put them; palm normal (out of the palm) and forward match the wrist frame, both hands',
    worstN > 0.9 && worstF > 0.9 && worstW < 0.002,
    `wrist off by ≤ ${(worstW * 1000).toFixed(2)} mm; min dot normal ${worstN.toFixed(3)}, forward ${worstF.toFixed(3)} over 3 frames × 2 hands`);

  // ---- IWER's captured Quest hand poses through the gesture code ----
  const poses = {};
  for (const id of ['open', 'flat', 'fist', 'open', 'point', 'open', 'pinch', 'open', 'grip']) {
    await ev((id) => {
      const A = __ORB.sim.anchor;
      X.pose(1, id);
      X.pin(1, X.v(A.x + 0.45, A.y + 0.2, A.z + 0.25), X.v(0, -1, 0), X.v(0, 0, -1));
    }, id);
    await run(0.35);
    poses[id] = await ev(() => { const H = __ORB.tracker.hands[1]; return { o: +H.openness.toFixed(2), hold: H.hold, fist: H.fist, point: H.pointing, pinch: H.pinch }; });
  }
  const P = poses;
  ok('iwer: captured poses classify (open/flat open; fist + grip hold; point never holds; pinch pinches, no hold)',
    !P.open.hold && P.open.o > 0.85 && !P.flat.hold && P.fist.hold && P.fist.fist && P.grip.hold && P.point.point && !P.point.hold && P.pinch.pinch && !P.pinch.hold,
    Object.entries(P).map(([k, s]) => `${k} ${s.o}${s.hold ? ' hold' : ''}${s.point ? ' point' : ''}${s.pinch ? ' pinch' : ''}`).join(', '));

  // ---- black hole in the real session: open hand next to the blob, close to a fist, snap open ----
  await ev(() => {
    const O = __ORB, A = O.sim.anchor;
    O.setMode('blackhole'); O.sim.reset(false);
    X.pose(0, 'open'); X.pin(0, X.v(A.x - 0.5, A.y - 0.25, A.z + 0.3), X.v(0, -1, 0), X.v(0, 0, -1));
    X.pose(1, 'open');
  });
  await run(0.6);
  // palm 30 cm to the right of the blob, facing it
  const cap = await ev(() => {
    const O = __ORB, A = O.sim.anchor;
    const palm = X.v(A.x + 0.3, A.y + 0.03, A.z + 0.06);
    const n = X.norm(X.v(A.x - palm.x, A.y - palm.y, A.z - palm.z));
    X.reset();
    X.pin(1, X.v(palm.x, palm.y - 0.05, palm.z), n, X.v(0, 1, 0));   // wrist below the palm: fingers up
    return { palm, n };
  });
  await run(0.3);
  const open0 = await ev(() => ({ held: __ORB.sim.held[1], s: X.state(1) }));
  ok('iwer: an open real hand by the blob captures nothing', open0.held === 0 && !open0.s.hold, `held ${open0.held}, openness ${open0.s.openness.toFixed(2)}`);
  await ev(() => X.blend(1, 'fist', 12));             // close over 0.2 s
  await drain(0.3);
  await shot('2-pulling');
  const mid = await ev(() => ({ held: __ORB.sim.held[1], inflow: __ORB.sim.inflow[1] }));
  await run(1.1);
  const ball = await ev(() => ({ held: __ORB.sim.held[1], ballR: __ORB.sim.ballR[1], hand: { ...X.hand[1] }, s: X.state(1), maxOut: X.maxOut }));
  ok('iwer: closing the real hand to a fist pulls the blob into a ball',
    (ball.hand.close || 0) === 1 && mid.held > 0 && ball.held >= 250 && ball.maxOut === 0,
    `close ×${ball.hand.close || 0}, held ${mid.held} after 0.5 s (inflow ${mid.inflow.toFixed(2)}), ${ball.held} after 1.6 s, ballR ${(ball.ballR * 1000).toFixed(0)} mm`);
  await shot('3-ball');
  // carry it up and toward the centre, then snap open over 5 frames (83 ms)
  await ev(() => {
    const H = __ORB.tracker.hands[1], A = __ORB.sim.anchor;
    const n = X.v(H.normal.x, H.normal.y, H.normal.z);
    const w0 = X.v(H.joints[0], H.joints[1], H.joints[2]);
    X.seq(30, (k, m) => { const u = (k + 1) / m; X.pin(1, X.v(w0.x - 0.1 * u, w0.y + 0.12 * u, w0.z), n, X.v(0, 1, 0)); });
  });
  await drain(0.1);
  const carry = await ev(() => ({ held: __ORB.sim.held[1] }));
  await ev(() => { X.reset(); X.blend(1, 'open', 5); });
  await drain(0.05);
  await shot('4-snap');
  await run(0.4);
  await shot('5-blast');
  const snap = await ev(() => ({ ex: X.explodes.slice(), hand: { ...X.hand[1] }, minTs: X.minTimeScale, fx: { ...__ORB.fx.counts }, wall: X.tally.wall || 0 }));
  ok('iwer: the carried ball follows the real hand', carry.held >= 240, `held ${carry.held}`);
  ok('iwer: snapping the real hand open explodes the ball (snap event, hit-stop)',
    (snap.hand.snap || 0) === 1 && snap.ex.length === 1 && snap.ex[0].count >= 200 && snap.minTs <= 0.31,
    `snap ×${snap.hand.snap || 0}, ${JSON.stringify(snap.ex)}, min timeScale ${snap.minTs.toFixed(2)}`);
  await run(1.5);
  const after = await ev(() => ({ maxOut: X.maxOut, nan: X.nan, wall: X.tally.wall || 0 }));
  ok('iwer: after the blast every orb stays inside the glass box', after.maxOut === 0 && !after.nan && after.wall > 10, `${after.wall} wall hits, max outside ${after.maxOut}`);
  const tut = await ev(() => ({ tut: __ORB.xr.tut, saved: JSON.parse(localStorage.getItem('orbhole.settings.v1') || '{}').tutorialDone }));
  ok('iwer: the first real snap completes the tutorial core (tutorialDone saved)', tut.saved === true && (tut.tut === 'after' || tut.tut === 'again'), JSON.stringify(tut));

  // ---- the wrist button and the menu, poked by the real index fingertip ----
  await ev(() => { __ORB.sim.reset(false); X.pose(0, 'flat'); X.pose(1, 'point'); X.reset(); });
  // left hand raised like looking at a watch: the back of the wrist toward the eyes
  const watch = await ev(() => {
    const O = __ORB, hd = O.head, fw = O.headFwd;
    const fl = X.norm(X.v(fw.x, 0, fw.z)), rt = X.v(-fl.z, 0, fl.x);
    const at = X.v(hd.x + fl.x * 0.32 - rt.x * 0.06, hd.y - 0.3, hd.z + fl.z * 0.32 - rt.z * 0.06);
    const toHead = X.norm(X.v(hd.x - at.x, hd.y - at.y, hd.z - at.z));
    const n = X.v(-toHead.x, -toHead.y, -toHead.z);
    const f = X.ortho(n, X.v(rt.x, 0.15, rt.z));
    X.pin(0, at, n, f);
    X.pin(1, X.v(at.x + rt.x * 0.25, at.y - 0.1, at.z + rt.z * 0.25), X.v(0, -1, 0), fl);
    return { at, n };
  });
  // (the wrist-button hint normally appears 45 s into the session, or 1.5 s after the 2nd blast: bring it forward)
  await ev(() => { const x = __ORB.xr; if (x.menuHintT > 0.05) x.menuHintT = 0.05; });
  await run(0.5);
  const wb = await ev(() => ({ ...__ORB.menu.wrist, open: __ORB.menu.isOpen, hintOn: __ORB.xr.menuHintOn > 0, hint: __ORB.hud._hint.text }));
  ok('iwer: the wrist button shows on the back of the real left wrist', wb.visible && wb.hand === 0, JSON.stringify({ visible: wb.visible, hand: wb.hand }));
  // poke it: the right index tip travels along the left palm normal (from the eye side) through the button
  await ev(() => {
    const W = __ORB.menu.wrist, n0 = __ORB.tracker.hands[0].normal;
    const n = X.v(n0.x, n0.y, n0.z), b = X.v(W.x, W.y, W.z);
    const palmDir = X.ortho(n, X.v(0.3, -1, 0));
    X.seq(36, (k, m) => { const d = 0.08 - 0.09 * (k / (m - 1)); X.pin(1, X.v(b.x - n.x * d, b.y - n.y * d, b.z - n.z * d), palmDir, n, 'index-tip'); });
  });
  await drain(0.1);
  const opened = await ev(() => ({ open: __ORB.menu.isOpen, pointing: __ORB.tracker.hands[1].pointing, hintOn: __ORB.xr.menuHintOn > 0, hintPhase: __ORB.hud._hint.phase }));
  ok('iwer: poking the wrist button with the real index tip opens the menu', opened.open && opened.pointing, JSON.stringify({ open: opened.open, pointing: opened.pointing }));
  ok('iwer: the wrist-button hint was showing and fades once the menu is open', wb.hintOn && /wrist/.test(wb.hint) && !opened.hintOn && (opened.hintPhase === 'out' || opened.hintPhase === 'off'),
    `before: ${wb.hintOn ? 'shown' : 'not shown'}; after opening: phase ${opened.hintPhase}`);
  // move both hands away, let the panel ease in, then poke the Toxic swatch
  await ev(() => {
    const A = __ORB.sim.anchor;
    X.pin(0, X.v(A.x - 0.5, A.y - 0.35, A.z + 0.35), X.v(0, -1, 0), X.v(0, 0, -1));
    X.pin(1, X.v(A.x + 0.5, A.y - 0.35, A.z + 0.35), X.v(0, -1, 0), X.v(0, 0, -1));
  });
  await run(0.5);
  await ev(() => {
    const M = __ORB.menu, a = M.toWorld(0, 0, 0), c = M.toWorld(0, 0, 1);
    const into = X.norm(X.v(a.x - c.x, a.y - c.y, a.z - c.z));
    const palmDir = X.ortho(into, X.v(-0.3, -1, 0));
    X.seq(40, (k, m) => { const z = 0.07 - 0.085 * (k / (m - 1)); const p = M.buttonWorld('theme-toxic', z); X.pin(1, X.v(p.x, p.y, p.z), palmDir, into, 'index-tip'); });
    X.seq(6, () => { X.peek = X.peek || { hover: __ORB.menu.hover[1], blocked: __ORB.tracker.hands[1].blocked }; });
  });
  await drain(0.05);
  await shot('6-menu-poke');
  const poke = await ev(() => ({ theme: __ORB.theme.id, peek: X.peek, open: __ORB.menu.isOpen }));
  ok('iwer: the real fingertip pokes a theme swatch (hover, hand blocked, theme changes)', poke.theme === 'toxic' && poke.open, JSON.stringify(poke));
  // pull the finger back out, then poke the Vacuum mode card (the panel closes after a mode change)
  await ev(() => {
    const M = __ORB.menu, a = M.toWorld(0, 0, 0), c = M.toWorld(0, 0, 1);
    const into = X.norm(X.v(a.x - c.x, a.y - c.y, a.z - c.z));
    const palmDir = X.ortho(into, X.v(-0.3, -1, 0));
    X.seq(18, (k, m) => { const p = M.buttonWorld('theme-toxic', -0.015 + 0.09 * (k / (m - 1))); X.pin(1, X.v(p.x, p.y, p.z), palmDir, into, 'index-tip'); });
    X.seq(30, () => {});
    X.seq(40, (k, m) => { const p = M.buttonWorld('mode-vacuum', 0.07 - 0.085 * (k / (m - 1))); X.pin(1, X.v(p.x, p.y, p.z), palmDir, into, 'index-tip'); });
  });
  await drain(0.6);
  const pm = await ev(() => ({ mode: __ORB.sim.mode, open: __ORB.menu.isOpen }));
  ok('iwer: poking a mode card switches mode and closes the panel', pm.mode === 'vacuum' && !pm.open, JSON.stringify(pm));

  // ---- vacuum in the real session ----
  await ev(() => {
    const A = __ORB.sim.anchor;
    X.pose(1, 'open'); X.reset();
    const palm = X.v(A.x + 0.32, A.y + 0.03, A.z + 0.06);
    X.pin(1, X.v(palm.x, palm.y - 0.05, palm.z), X.norm(X.v(A.x - palm.x, A.y - palm.y, A.z - palm.z)), X.v(0, 1, 0));
  });
  await run(0.4);
  await ev(() => X.blend(1, 'fist', 10));
  await drain(1.6);
  await shot('7-vacuum');
  const vac = await ev(() => ({ consume: X.tally.consume || 0, score: __ORB.sim.score, alive: __ORB.sim.alive }));
  ok('iwer: vacuum: the real fist swallows orbs', vac.consume > 40 && vac.score > 40, JSON.stringify(vac));
  await ev(() => { X.blend(1, 'open', 10); __ORB.setMode('blackhole'); __ORB.setTheme('nebula'); });
  await drain(0.5);

  // the quality governor measures the fixed 60 Hz test clock as the real refresh (not IWER's nominal 90 Hz): idle
  const gv = await ev(() => { const g = __ORB.xr.gov; return { tier: g.tier, missed: g.missed, frames: g.frames, baseMs: +(g.baseline * 1000).toFixed(1), fov: g.fov }; });
  ok('iwer: the XR quality governor stays idle on a steady clock (tier 0, no missed frames)', gv.tier === 0 && gv.missed === 0 && gv.frames > 100 && gv.fov === 0.6, JSON.stringify(gv));

  // ---- Exit VR from the menu: the real session ends ----
  await ev(() => { __ORB.menu.open(); __ORB.menu.press('exit'); });
  await run(0.3);
  const ex = await ev(() => ({ xr: __ORB.xr.active, presenting: __ORB.renderer.xr.isPresenting, view: __ORB.dom.view, desktop: __ORB.desktop.enabled, anchor: { ...__ORB.sim.anchor }, live: !!(window.__iwer.activeSession) }));
  ok('iwer: Exit VR (menu) ends the real session and returns to the landing page',
    !ex.xr && !ex.presenting && !ex.live && ex.view === 'landing' && ex.desktop && Math.abs(ex.anchor.z + 0.45) < 1e-6, JSON.stringify(ex));

  // ---- Mixed reality: passthrough session over a stand-in room ----
  await page.addStyleTag({ content: 'html.fake-room, html.fake-room body { background: linear-gradient(180deg,#8b8478 0%,#6e675d 55%,#4a443c 56%,#5a5249 100%) !important } html.fake-room #stars { display:none }' });
  await ev(() => document.documentElement.classList.add('fake-room'));
  await page.clock.resume();
  await page.click('#btn-ar');
  await page.waitForFunction(() => __ORB.xr.active, null, { timeout: 30000, polling: 100 });
  await page.clock.pauseAt((await ev(() => Date.now())) + 500);
  await ev(() => { X.attach(); X.reset(); X.pose(1, 'open'); X.pose(0, 'open'); });
  await run(0.3);
  await ev(() => {
    const A = __ORB.sim.anchor;
    const palm = X.v(A.x + 0.3, A.y + 0.03, A.z + 0.06);
    X.pin(1, X.v(palm.x, palm.y - 0.05, palm.z), X.norm(X.v(A.x - palm.x, A.y - palm.y, A.z - palm.z)), X.v(0, 1, 0));
    X.blend(1, 'fist', 12);
  });
  await drain(1.0);
  await shot('8-mixed-reality');
  const ar = await ev(() => {
    const O = __ORB, s = O.xr.session;
    return { blend: s.environmentBlendMode, sky: O.env.sky.visible, floor: O.env.floor.visible, glass: O.env.glass.visible, held: O.sim.held[1], features: Array.from(s.enabledFeatures || []) };
  });
  ok('iwer: Enter Mixed Reality: alpha-blend passthrough hides sky + floor, keeps the glass, hands still work',
    ar.blend === 'alpha-blend' && !ar.sky && !ar.floor && ar.glass && ar.held > 150 && ar.features.includes('hand-tracking'), JSON.stringify(ar));
  await ev(() => { X.blend(1, 'open', 10); });
  await drain(0.2);
  await ev(() => __ORB.xrTest.end());
  await run(0.3);
  const ae = await ev(() => ({ xr: __ORB.xr.active, sky: __ORB.env.sky.visible, view: __ORB.dom.view }));
  await ev(() => document.documentElement.classList.remove('fake-room'));
  ok('iwer: leaving mixed reality restores the sky and the landing page', !ae.xr && ae.sky && ae.view === 'landing', JSON.stringify(ae));

  await page.clock.resume();
  ok('iwer: zero console errors / warnings / page errors in the emulated session', bad.length === 0, bad.slice(0, 6).join(' | '));
  await ctx.close();
  return bad;
}

/* ---- standalone ---- */
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright');
  const args = process.argv.slice(2);
  const port = 8100 + Math.floor(Math.random() * 900);
  const srv = spawn('http-server', ['-c-1', '-s', '-p', String(port), ROOT], { stdio: 'ignore' });
  for (let i = 0; i < 100 && (await get(`http://localhost:${port}/index.html`)) !== 200; i++) await new Promise((r) => setTimeout(r, 100));
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  const results = [];
  const ok = (name, pass, extra = '') => { results.push({ name, pass: !!pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
  const t0 = Date.now();
  try { await runIwer({ browser, port, ok, shots: args.includes('--shots') }); } catch (e) { ok('iwer suite ran to the end', false, e.stack || e.message); }
  await browser.close(); srv.kill();
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  process.exit(failed.length ? 1 : 0);
}
