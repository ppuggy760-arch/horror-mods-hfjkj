// Node test of src/sim.js — run with `node tools/sim-test.mjs` (exits non-zero on failure).
// Builds synthetic HandState objects (same shape as hands.js makes, ~54 collider spheres per hand) driven by a
// simplified copy of the gesture rules (hold / snap / pinch), then measures every behaviour and prints the numbers.

import { OrbSim, ORB } from '../src/sim.js';
import { N, R, MAX_COLLIDERS, SUBSTEPS, BOX_H } from '../src/config.js';

const DT = 1 / 72;
const HEAD = { x: 0, y: 1.45, z: 0.3 };
const HEAD_FWD = { x: 0, y: 0, z: -1 };
const HEAD_R = 0.17;

/* ---------------- tiny vector / quaternion helpers ---------------- */
const v3 = (x = 0, y = 0, z = 0) => ({ x, y, z });
const len = (x, y, z) => Math.sqrt(x * x + y * y + z * z);
function qAxis(ax, ay, az, a) {
  const l = len(ax, ay, az) || 1, s = Math.sin(a / 2);
  return [ax / l * s, ay / l * s, az / l * s, Math.cos(a / 2)];
}
function qMul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
function qRot(q, x, y, z) {
  const [qx, qy, qz, qw] = q;
  const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
  return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
}
/** Hand frame quaternion: local -Y = palm normal, local -Z = fingers forward. */
function qHand(n, f) {
  let Y = [-n[0], -n[1], -n[2]];
  const yl = len(...Y); Y = Y.map(c => c / yl);
  let Z = [-f[0], -f[1], -f[2]];
  const d = Z[0] * Y[0] + Z[1] * Y[1] + Z[2] * Y[2];
  Z = [Z[0] - d * Y[0], Z[1] - d * Y[1], Z[2] - d * Y[2]];
  const zl = len(...Z); Z = Z.map(c => c / zl);
  const X = [Y[1] * Z[2] - Y[2] * Z[1], Y[2] * Z[0] - Y[0] * Z[2], Y[0] * Z[1] - Y[1] * Z[0]];
  const m00 = X[0], m01 = Y[0], m02 = Z[0], m10 = X[1], m11 = Y[1], m12 = Z[1], m20 = X[2], m21 = Y[2], m22 = Z[2];
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = 0.5 / Math.sqrt(tr + 1); q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
  else if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
  else if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
  else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]; }
  const ql = Math.hypot(...q);
  return q.map(c => c / ql);
}

/* ---------------- synthetic hand skeleton (local frame: palm at origin, fingers -Z, palm faces -Y) ---------------- */
// right hand: thumb on -X. [metacarpal joint, knuckle, bone lengths prox/int/dist, radius scale]
const FINGERS = [
  { mc: [-0.012, 0, 0.035], k: [-0.022, 0, -0.040], L: [0.040, 0.024, 0.020] },
  { mc: [0.000, 0, 0.035], k: [0.000, 0, -0.0428], L: [0.045, 0.027, 0.020] },
  { mc: [0.011, 0, 0.037], k: [0.020, 0, -0.039], L: [0.042, 0.026, 0.020] },
  { mc: [0.021, 0, 0.040], k: [0.037, 0, -0.032], L: [0.033, 0.019, 0.018] },
];
const THUMB_OPEN = [[-0.025, -0.010, 0.035], [-0.045, -0.015, 0.012], [-0.058, -0.018, -0.012], [-0.066, -0.020, -0.032]];
const THUMB_FIST = [[-0.024, -0.012, 0.032], [-0.035, -0.028, 0.008], [-0.025, -0.046, -0.010], [-0.010, -0.050, -0.022]];
const RADII = [0.018, 0.014, 0.011, 0.0095, 0.0085];
const FRADII = [0.012, 0.0105, 0.0095, 0.0085, 0.0075];
const PALM_SPHERES = [[-0.015, 0, 0.012], [0.012, 0, 0.012], [-0.017, 0, -0.022], [0.004, 0, -0.024], [0.024, 0, -0.018]];
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [8, 9], [0, 10], [10, 11], [11, 12], [12, 13], [13, 14],
  [0, 15], [15, 16], [16, 17], [17, 18], [18, 19], [0, 20], [20, 21], [21, 22], [22, 23], [23, 24]];

function localJoints(curl, spread, pinch, out, radii) {
  const set = (j, p, r) => { out[j * 3] = p[0]; out[j * 3 + 1] = p[1]; out[j * 3 + 2] = p[2]; radii[j] = r; };
  set(0, [0, 0, 0.0522], 0.018);
  for (let t = 0; t < 4; t++) {
    const a = THUMB_OPEN[t], b = THUMB_FIST[t];
    set(1 + t, [a[0] + (b[0] - a[0]) * curl, a[1] + (b[1] - a[1]) * curl, a[2] + (b[2] - a[2]) * curl], RADII[t + 1]);
  }
  for (let f = 0; f < 4; f++) {
    const F = FINGERS[f], base = 5 + f * 5;
    const c = pinch && f === 0 ? 0.42 : curl;
    set(base, F.mc, FRADII[0]);
    set(base + 1, F.k, FRADII[1]);
    const splay = (f - 1.5) * 0.12 * spread;
    let p = F.k.slice(), th = 0;
    const bends = [1.45 * c, 1.75 * c, 1.1 * c];
    for (let b = 0; b < 3; b++) {
      th += bends[b];
      const dir = [Math.sin(splay) * Math.cos(th), -Math.sin(th), -Math.cos(th) * Math.cos(splay)];
      p = [p[0] + dir[0] * F.L[b], p[1] + dir[1] * F.L[b], p[2] + dir[2] * F.L[b]];
      set(base + 2 + b, p, FRADII[2 + b]);
    }
  }
  if (pinch) {
    // thumb tip meets the index tip
    const it = [out[27], out[28], out[29]];
    set(4, [it[0] - 0.012, it[1] - 0.004, it[2] + 0.004], RADII[4]);
    set(3, [it[0] - 0.03, it[1] - 0.012, it[2] + 0.02], RADII[3]);
  }
}

class FakeHand {
  constructor(handedness) {
    this.mirror = handedness === 'left' ? -1 : 1;
    this.hs = {
      present: false, source: 'synthetic', handedness, presence: 0,
      joints: new Float32Array(75), radii: new Float32Array(25), jointVel: new Float32Array(75),
      palm: v3(), normal: v3(0, -1, 0), forward: v3(0, 0, -1), quat: { x: 0, y: 0, z: 0, w: 1 }, vel: v3(),
      openness: 1, openRate: 0, spread: 0, hold: false, strength: 0, fist: false, pointing: false,
      pinch: false, pinchPos: v3(), indexTip: v3(), indexTipVel: v3(),
      colliders: new Float32Array(MAX_COLLIDERS * 7), colliderCount: 0, blocked: false, events: [],
    };
    this.palm = [0, 1.2, -0.2]; this.q = [0, 0, 0, 1];
    this.curl = 0; this.curlTarget = 0; this.curlSpeed = 0;   // curlSpeed 0 = instant
    this.spread = 0.3; this.pinch = false;
    this.present = false;
    this.prevCol = new Float32Array(MAX_COLLIDERS * 3); this.prevPalm = [0, 0, 0]; this.hasPrev = false;
    this.local = new Float32Array(75); this.lr = new Float32Array(25);
    this.time = 0; this.lowT = -9; this.holdT = 0; this.graceT = 0; this.prevOpen = 1;
    this.pendingLost = false;
  }
  setPose(palm, normal, forward) { this.palm = palm.slice(); this.q = qHand(normal, forward); }
  lose() { this.present = false; this.pendingLost = true; }
  frame(dt) {
    const hs = this.hs;
    hs.events.length = 0;
    this.time += dt;
    if (!this.present) {
      if (this.pendingLost) { hs.events.push({ type: 'lost' }); this.pendingLost = false; }
      hs.present = false; hs.hold = false; hs.strength = Math.max(0, hs.strength - 6 * dt);
      hs.presence = Math.max(0, hs.presence - dt / 0.25); this.hasPrev = false; hs.colliderCount = 0;
      return;
    }
    hs.present = true; hs.presence = Math.min(1, hs.presence + dt / 0.25);
    // animate curl
    if (this.curlSpeed > 0) {
      const d = this.curlTarget - this.curl, st = this.curlSpeed * dt;
      this.curl += Math.abs(d) <= st ? d : Math.sign(d) * st;
    } else this.curl = this.curlTarget;
    localJoints(this.curl, this.spread, this.pinch, this.local, this.lr);
    const q = this.q, P = this.palm, mir = this.mirror;
    for (let j = 0; j < 25; j++) {
      const w = qRot(q, this.local[j * 3] * mir, this.local[j * 3 + 1], this.local[j * 3 + 2]);
      hs.joints[j * 3] = P[0] + w[0]; hs.joints[j * 3 + 1] = P[1] + w[1]; hs.joints[j * 3 + 2] = P[2] + w[2];
      hs.radii[j] = this.lr[j];
    }
    // colliders: joints, bone midpoints, palm spheres
    const C = hs.colliders, J = hs.joints;
    let c = 0;
    const put = (x, y, z, r) => { C[c * 7] = x; C[c * 7 + 1] = y; C[c * 7 + 2] = z; C[c * 7 + 3] = r; c++; };
    for (let j = 0; j < 25; j++) put(J[j * 3], J[j * 3 + 1], J[j * 3 + 2], hs.radii[j] + 0.003);
    for (const [a, b] of BONES) put((J[a * 3] + J[b * 3]) / 2, (J[a * 3 + 1] + J[b * 3 + 1]) / 2, (J[a * 3 + 2] + J[b * 3 + 2]) / 2, (hs.radii[a] + hs.radii[b]) / 2 + 0.003);
    for (const s of PALM_SPHERES) { const w = qRot(q, s[0] * mir, s[1], s[2]); put(P[0] + w[0], P[1] + w[1], P[2] + w[2], 0.022); }
    hs.colliderCount = c;
    for (let k = 0; k < c; k++) {
      for (let a = 0; a < 3; a++) {
        let v = this.hasPrev ? (C[k * 7 + a] - this.prevCol[k * 3 + a]) / dt : 0;
        v = Math.max(-8, Math.min(8, v));
        C[k * 7 + 4 + a] = v; this.prevCol[k * 3 + a] = C[k * 7 + a];
      }
    }
    const pv = this.hasPrev ? [(P[0] - this.prevPalm[0]) / dt, (P[1] - this.prevPalm[1]) / dt, (P[2] - this.prevPalm[2]) / dt] : [0, 0, 0];
    hs.vel.x = pv[0]; hs.vel.y = pv[1]; hs.vel.z = pv[2];
    this.prevPalm = P.slice(); this.hasPrev = true;
    hs.palm.x = P[0]; hs.palm.y = P[1]; hs.palm.z = P[2];
    const n = qRot(q, 0, -1, 0), f = qRot(q, 0, 0, -1);
    hs.normal.x = n[0]; hs.normal.y = n[1]; hs.normal.z = n[2];
    hs.forward.x = f[0]; hs.forward.y = f[1]; hs.forward.z = f[2];
    hs.quat.x = q[0]; hs.quat.y = q[1]; hs.quat.z = q[2]; hs.quat.w = q[3];
    hs.indexTip.x = J[27]; hs.indexTip.y = J[28]; hs.indexTip.z = J[29];
    const wasPinch = hs.pinch;
    hs.pinch = this.pinch;
    hs.pinchPos.x = (J[12] + J[27]) / 2; hs.pinchPos.y = (J[13] + J[28]) / 2; hs.pinchPos.z = (J[14] + J[29]) / 2;
    if (hs.pinch && !wasPinch) hs.events.push({ type: 'pinchStart' });
    if (!hs.pinch && wasPinch) hs.events.push({ type: 'pinchEnd' });
    // ---- gestures (simplified hands.js rules) ----
    const open = 1 - this.curl;
    const rate = (open - this.prevOpen) / dt;
    this.prevOpen = open;
    hs.openness = open; hs.openRate = rate; hs.fist = open < 0.25; hs.spread = this.spread;
    if (open < 0.5) this.lowT = this.time;
    if (!hs.hold) {
      if (open < 0.5 && !hs.blocked) { hs.hold = true; this.holdT = 0; this.graceT = 0; hs.events.push({ type: 'close' }); }
    } else {
      this.holdT += dt;
      if (open > 0.85 && this.time - this.lowT < 0.35 && this.holdT >= 0.12) {
        const rate01 = Math.max(0, Math.min(1, (rate - 2) / 6));
        hs.events.push({ type: 'snap', power: Math.max(0, Math.min(1, 0.35 + 0.45 * rate01 + 0.2 * this.spread)) });
        hs.hold = false;
      } else if (open > 0.62) {
        if (rate > 2.5 && this.graceT < 0.25) this.graceT += dt;
        else { hs.hold = false; hs.events.push({ type: 'release' }); }
      }
    }
    const sT = 1 - smooth(0.1, 0.62, open);
    hs.strength = hs.hold ? Math.min(sT, hs.strength + 4 * dt) : Math.max(0, hs.strength - 6 * dt);
    if (hs.hold && hs.strength > sT) hs.strength = Math.max(sT, hs.strength - 4 * dt);
  }
}
function smooth(a, b, x) { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

/* ---------------- harness ---------------- */
const results = [];
let failures = 0;
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
function section(t) { console.log(`\n[${t}]`); }
const f3 = (x) => (Math.abs(x) < 10 ? x.toFixed(3) : x.toFixed(1));
const mm = (x) => (x * 1000).toFixed(1) + ' mm';

class World {
  constructor(opts = {}) {
    this.sim = new OrbSim({ n: N, radius: R, seed: opts.seed ?? 1 });
    this.L = new FakeHand('left'); this.Rh = new FakeHand('right');
    this.input = { head: { ...HEAD }, headFwd: { ...HEAD_FWD }, hands: [this.L.hs, this.Rh.hs] };
    this.evCounts = {}; this.evLog = [];
    this.minHead = Infinity; this.outside = 0; this.nan = 0; this.maxSpeed = 0;
    this.track = true; this.onFrame = null; this.t = 0;
    this.timeScale = 1;     // < 1: a hit-stop like main.js' (sim advances DT × timeScale, hands move in real DT)
  }
  frames(n, fn) {
    for (let f = 0; f < n; f++) {
      if (fn) fn(f, this.t);
      this.L.frame(DT); this.Rh.frame(DT);
      this.sim.step(DT * this.timeScale, this.input, DT);
      this.t += DT;
      for (const e of this.sim.events) {
        this.evCounts[e.type] = (this.evCounts[e.type] || 0) + 1;
        if (e.type !== 'click' && e.type !== 'wall' && e.type !== 'touch' && e.type !== 'spawn' && e.type !== 'consume') this.evLog.push({ t: this.t, ...e });
      }
      if (this.track) this.audit();
      if (this.onFrame) this.onFrame(this);
    }
  }
  seconds(s, fn) { this.frames(Math.round(s / DT), fn); }
  audit() {
    const s = this.sim, b = s.box, h = this.input.head;
    for (let i = 0; i < s.n; i++) {
      if (s.state[i] === ORB.DEAD) continue;
      const x = s.px[i], y = s.py[i], z = s.pz[i];
      if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(s.vx[i]) && Number.isFinite(s.vy[i]) && Number.isFinite(s.vz[i]))) { this.nan++; continue; }
      if (s.state[i] !== ORB.CONSUMING) {
        const dx = x - b.cx, dz = z - b.cz;
        const lx = b.cos * dx - b.sin * dz, ly = y - b.cy, lz = b.sin * dx + b.cos * dz;
        const e = 1e-4;
        if (Math.abs(lx) > b.hx - s.r + e || Math.abs(ly) > b.hy - s.r + e || Math.abs(lz) > b.hz - s.r + e) this.outside++;
        const dh = len(x - h.x, y - h.y, z - h.z);
        if (dh < this.minHead) this.minHead = dh;
      }
      const sp = len(s.vx[i], s.vy[i], s.vz[i]);
      if (sp > this.maxSpeed) this.maxSpeed = sp;
    }
  }
  count(st, owner) { const s = this.sim; let c = 0; for (let i = 0; i < s.n; i++) if (s.state[i] === st && (owner === undefined || s.owner[i] === owner)) c++; return c; }
  centroidOf(pred) {
    const s = this.sim; let x = 0, y = 0, z = 0, c = 0;
    for (let i = 0; i < s.n; i++) if (pred(i)) { x += s.px[i]; y += s.py[i]; z += s.pz[i]; c++; }
    return c ? { x: x / c, y: y / c, z: z / c, c } : { x: NaN, y: NaN, z: NaN, c: 0 };
  }
  nearAnchor(r) { const s = this.sim, A = s.anchor; let c = 0; for (let i = 0; i < s.n; i++) if (s.state[i] !== ORB.DEAD && len(s.px[i] - A.x, s.py[i] - A.y, s.pz[i] - A.z) < r) c++; return c; }
  meanSpeed(pred) { const s = this.sim; let a = 0, c = 0; for (let i = 0; i < s.n; i++) if (!pred || pred(i)) { a += len(s.vx[i], s.vy[i], s.vz[i]); c++; } return c ? a / c : 0; }
  events(type) { return this.evLog.filter(e => e.type === type); }
}

/** Packing stats: radius about the centroid, contacts and overlap (pairs closer than 2R). */
function packing(sim, pred = () => true) {
  const idx = []; for (let i = 0; i < sim.n; i++) if (pred(i)) idx.push(i);
  let cx = 0, cy = 0, cz = 0;
  for (const i of idx) { cx += sim.px[i]; cy += sim.py[i]; cz += sim.pz[i]; }
  cx /= idx.length; cy /= idx.length; cz /= idx.length;
  let rmax = 0, ov = 0, ovMax = 0, contacts = 0, nn = 0;
  for (const i of idx) {
    rmax = Math.max(rmax, len(sim.px[i] - cx, sim.py[i] - cy, sim.pz[i] - cz));
    let best = Infinity;
    for (const j of idx) {
      if (j === i) continue;
      const d = len(sim.px[j] - sim.px[i], sim.py[j] - sim.py[i], sim.pz[j] - sim.pz[i]);
      if (d < best) best = d;
      if (j > i && d < 2 * sim.r * 1.02) { contacts++; const o = Math.max(0, 2 * sim.r - d); ov += o; ovMax = Math.max(ovMax, o); }
    }
    nn += best;
  }
  return { n: idx.length, radius: rmax + sim.r, centre: { x: cx, y: cy, z: cz }, contactsPerOrb: 2 * contacts / idx.length,
    meanOverlap: contacts ? ov / contacts : 0, maxOverlap: ovMax, meanNN: nn / idx.length };
}

/** Put the right hand at `palm` facing the blob and close it into a fist; returns frames until 85 % captured. */
function captureBall(w, palm, normal, forward, maxS = 3) {
  const H = w.Rh;
  H.present = true; H.setPose(palm, normal, forward); H.curlTarget = 0; H.curlSpeed = 0;
  w.frames(3);
  H.curlTarget = 1; H.curlSpeed = 4;     // a fist in 0.25 s
  let t85 = null, t95 = null;
  const t0 = w.t;
  w.seconds(maxS, () => {
    const held = w.count(ORB.HELD, 1);
    if (t85 === null && held >= 0.85 * N) t85 = w.t - t0;
    if (t95 === null && held >= 0.95 * N) t95 = w.t - t0;
  });
  return { t85, t95, held: w.count(ORB.HELD, 1) };
}

// The harness above is importable (tools/dev/sim-view.html uses it); the tests run only as a script.
export { World, FakeHand, packing, captureBall, qHand, qAxis, qMul, qRot, len, DT, HEAD, HEAD_FWD };

function main() {
  console.log(`ORBHOLE sim test — N=${N}, R=${R}, substeps=${SUBSTEPS}, dt=1/72`);

  /* (1) initial blob */
  section('1. initial blob');
  {
    const t0 = performance.now();
    const w = new World();
    const tc = performance.now() - t0;
    const s = w.sim, A = s.anchor;
    const p0 = packing(s);
    check('constructed a packed ball', p0.n === N && p0.radius < 0.13 && p0.radius > 0.08,
      `radius ${mm(p0.radius)}, ${p0.contactsPerOrb.toFixed(1)} contacts/orb, mean NN ${mm(p0.meanNN)}, build ${tc.toFixed(0)} ms`);
    check('centred on the anchor', len(p0.centre.x - A.x, p0.centre.y - A.y, p0.centre.z - A.z) < 0.003,
      `centre offset ${mm(len(p0.centre.x - A.x, p0.centre.y - A.y, p0.centre.z - A.z))}`);
    check('initial overlap small', p0.meanOverlap < 0.05 * R, `mean ${mm(p0.meanOverlap)} (${(100 * p0.meanOverlap / R).toFixed(1)}% R), max ${mm(p0.maxOverlap)}`);
    let acc = 0; for (let i = 0; i < N; i++) acc += s.kind[i];
    check('accent orbs = round(n * 0.12)', acc === Math.round(N * 0.12), `${acc} accent`);
    // idle for 6 s: settles, breathes, never jitters or drifts
    w.seconds(6);
    const p1 = packing(s);
    const ms = w.meanSpeed(), maxs = w.maxSpeed;
    check('idle blob stays put and calm', len(p1.centre.x - A.x, p1.centre.y - A.y, p1.centre.z - A.z) < 0.012 && ms < 0.03,
      `after 6 s: centre ${mm(len(p1.centre.x - A.x, p1.centre.y - A.y, p1.centre.z - A.z))}, radius ${mm(p1.radius)}, mean speed ${(ms * 1000).toFixed(1)} mm/s, max speed seen ${f3(maxs)} m/s`);
    check('settled overlap small', p1.meanOverlap < 0.08 * R, `mean ${mm(p1.meanOverlap)} (${(100 * p1.meanOverlap / R).toFixed(1)}% R), max ${mm(p1.maxOverlap)}`);
    check('no NaN', w.nan === 0, `${w.nan}`);
    const clicks = w.evCounts.click || 0;
    check('no spurious clicks while idle', clicks === 0, `${clicks} clicks`);
  }

  /* (2) black hole capture */
  section('2. black hole capture');
  let capW;
  {
    const w = new World();
    const A = w.sim.anchor;
    // palm 0.35 m from the blob surface (≈0.45 m from its centre), palm facing the blob
    const res = captureBall(w, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.5);
    check('closed hand 0.35 m from the blob captures > 85% within 2.5 s', res.t85 !== null && res.t85 <= 2.5,
      `85% at ${res.t85 === null ? '—' : res.t85.toFixed(2) + ' s'}, 95% at ${res.t95 === null ? '—' : res.t95.toFixed(2) + ' s'}, held ${res.held}/${N}`);
    const ball = packing(w.sim, i => w.sim.state[i] === ORB.HELD);
    const core = w.sim.core[1];
    check('held ball is a dense round ball at the core', ball.radius < 0.14 && len(ball.centre.x - core.x, ball.centre.y - core.y, ball.centre.z - core.z) < 0.03,
      `ball radius ${mm(ball.radius)} (ballR ${mm(w.sim.ballR[1])}), centroid–core ${mm(len(ball.centre.x - core.x, ball.centre.y - core.y, ball.centre.z - core.z))}, mean overlap ${mm(ball.meanOverlap)} (${(100 * ball.meanOverlap / R).toFixed(1)}% R), ${ball.contactsPerOrb.toFixed(1)} contacts/orb`);
    check('inflow reported while pulling', w.sim.inflow[1] >= 0, `inflow now ${w.sim.inflow[1].toFixed(2)}`);
    check('no NaN, all inside box', w.nan === 0 && w.outside === 0, `nan ${w.nan}, outside ${w.outside}`);
    capW = w;
    // a closer hand (0.35 m from the blob centre) is faster
    const w2 = new World();
    const r2 = captureBall(w2, [A.x + 0.35, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.5);
    console.log(`        (palm 0.35 m from the blob centre: 85% at ${r2.t85?.toFixed(2)} s, 95% at ${r2.t95?.toFixed(2)} s)`);
    // how it looks: a spiralling stream that peels the blob nearest-first, not a lump sliding over
    const w3 = new World(); const s3 = w3.sim;
    const H3 = w3.Rh;
    H3.present = true; H3.setPose([A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1]); w3.frames(3);
    const c0 = { ...s3.core[1] };
    const d0 = new Float32Array(N), tCap = new Float32Array(N).fill(-1);
    for (let i = 0; i < N; i++) d0[i] = len(s3.px[i] - c0.x, s3.py[i] - c0.y, s3.pz[i] - c0.z);
    H3.curlTarget = 1; H3.curlSpeed = 4;
    let tan = 0, rad = 0, cnt = 0, peakInflow = 0, spanAt30 = null;
    const t0 = w3.t;
    w3.seconds(2.0, (f) => {
      const c = s3.core[1];
      peakInflow = Math.max(peakInflow, s3.inflow[1]);
      let held = 0;
      for (let i = 0; i < N; i++) {
        if (s3.state[i] === ORB.HELD) { held++; if (tCap[i] < 0) tCap[i] = w3.t - t0; continue; }
        if (f % 3) continue;
        const dx = c.x - s3.px[i], dy = c.y - s3.py[i], dz = c.z - s3.pz[i], d = len(dx, dy, dz);
        if (d > 0.3 || d < 0.07) continue;
        const vr = (s3.vx[i] * dx + s3.vy[i] * dy + s3.vz[i] * dz) / d;
        const vt = Math.sqrt(Math.max(0, len(s3.vx[i], s3.vy[i], s3.vz[i]) ** 2 - vr * vr));
        if (vr > 0.1) { tan += vt; rad += vr; cnt++; }
      }
      if (spanAt30 === null && held >= 0.3 * N) {
        // length of the stream: spread of the free orbs' distances to the core
        const ds = [];
        for (let i = 0; i < N; i++) if (s3.state[i] === ORB.FREE) ds.push(len(s3.px[i] - c.x, s3.py[i] - c.y, s3.pz[i] - c.z));
        ds.sort((a, b) => a - b);
        spanAt30 = ds[Math.floor(ds.length * 0.95)] - ds[Math.floor(ds.length * 0.05)];
      }
    });
    // rank correlation between the starting distance and the capture time (1 = strictly nearest-first)
    const idx = [...Array(N).keys()].filter(i => tCap[i] >= 0);
    const rank = (arr) => { const o = idx.slice().sort((a, b) => arr[a] - arr[b]); const r = new Float32Array(N); o.forEach((i, k) => { r[i] = k; }); return r; };
    const ra = rank(d0), rb = rank(tCap);
    let num = 0; const m = (idx.length - 1) / 2;
    let va = 0, vb = 0;
    for (const i of idx) { num += (ra[i] - m) * (rb[i] - m); va += (ra[i] - m) ** 2; vb += (rb[i] - m) ** 2; }
    const rho = num / Math.sqrt(va * vb);
    const ds0 = Array.from(d0).sort((a, b) => a - b);
    const span0 = ds0[Math.floor(N * 0.95)] - ds0[Math.floor(N * 0.05)];
    check('pull peels the blob nearest-first into a stream', rho > 0.6 && spanAt30 > 1.15 * span0,
      `rank corr(start distance, capture time) ${rho.toFixed(2)}; radial extent of the free orbs at 30% captured ${mm(spanAt30)} vs ${mm(span0)} at the start (×${(spanAt30 / span0).toFixed(2)})`);
    check('the stream swirls (tangential/radial speed near the core)', cnt > 50 && tan / rad > 0.3,
      `ratio ${(tan / rad).toFixed(2)} over ${cnt} samples, mean inflow speed ${(rad / cnt).toFixed(2)} m/s, peak inflow ${peakInflow.toFixed(2)}`);
    // far pull: from across the box
    const w4 = new World();
    const r4 = captureBall(w4, [A.x - 1.1, A.y + 0.3, A.z + 0.6], [1, -0.3, -0.5], [0, 0, -1], 4);
    check('far pull (palm 1.3 m away) still brings the blob in', r4.t85 !== null && r4.t85 < 3.5,
      `85% at ${r4.t85?.toFixed(2)} s, 95% at ${r4.t95?.toFixed(2)} s; nan ${w4.nan}, outside ${w4.outside}`);
  }

  /* (3) carrying: hand moving at 1.5 m/s */
  section('3. carry at 1.5 m/s');
  {
    const w = capW;
    w.seconds(0.5);
    const H = w.Rh, s = w.sim;
    const held0 = w.count(ORB.HELD, 1);
    let maxErr = 0, sumErr = 0, nErr = 0;
    const start = H.palm.slice();
    w.seconds(1.0, (f) => {
      H.palm = [start[0] - 1.5 * (f + 1) * DT, start[1], start[2]];   // moving left at 1.5 m/s
    });
    // sample error during the move (re-run with tracking per frame)
    const w2 = new World(); const A = w2.sim.anchor;
    captureBall(w2, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    w2.seconds(0.5);
    const H2 = w2.Rh, st = H2.palm.slice();
    const heldA = w2.count(ORB.HELD, 1);
    w2.seconds(1.0, (f) => {
      H2.palm = [st[0] - 1.5 * (f + 1) * DT, st[1], st[2]];
      if (f > 0) {
        const c = w2.centroidOf(i => w2.sim.state[i] === ORB.HELD && w2.sim.owner[i] === 1), core = w2.sim.core[1];
        const e = len(c.x - core.x, c.y - core.y, c.z - core.z);
        maxErr = Math.max(maxErr, e); sumErr += e; nErr++;
      }
    });
    const heldB = w2.count(ORB.HELD, 1);
    check('held ball centroid stays within ~4 cm of the core', maxErr < 0.04,
      `max ${mm(maxErr)}, mean ${mm(sumErr / nErr)}; held ${heldA} -> ${heldB}`);
    check('ball keeps its orbs while carried', heldB >= 0.95 * heldA, `${heldB}/${heldA}`);
    // a sudden flick: 3 m/s for 0.25 s, then stop
    let flickErr = 0;
    const st2 = H2.palm.slice();
    w2.seconds(0.5, (f) => {
      const tt = Math.min(f + 1, 18) * DT;
      H2.palm = [st2[0] + 3.0 * tt, st2[1] + 0.5 * tt, st2[2]];
      const c = w2.centroidOf(i => w2.sim.state[i] === ORB.HELD && w2.sim.owner[i] === 1), core = w2.sim.core[1];
      flickErr = Math.max(flickErr, len(c.x - core.x, c.y - core.y, c.z - core.z));
    });
    check('fast flick (3 m/s, sudden stop) keeps the ball', w2.count(ORB.HELD, 1) >= 0.9 * heldA,
      `held ${w2.count(ORB.HELD, 1)}, max centroid error ${mm(flickErr)}`);
    check('no NaN, inside box', w.nan === 0 && w2.nan === 0 && w2.outside === 0, `nan ${w.nan + w2.nan}, outside ${w2.outside}`);
    void held0; void s;
  }

  /* (4) throw: slow open while moving */
  section('4. throw (slow open)');
  {
    const w = new World(); const A = w.sim.anchor, s = w.sim;
    captureBall(w, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    w.seconds(0.4);
    const H = w.Rh;
    const st = H.palm.slice();
    const VX = -1.2, VY = 0.5;
    let relEvt = null, expEvt = null, velAtRel = null, coreVel = null;
    const evBefore = w.evLog.length;
    w.seconds(0.8, (f) => {
      const t = (f + 1) * DT;
      H.palm = [st[0] + VX * t, st[1] + VY * t, st[2]];
      if (f === 20) { H.curlTarget = 0; H.curlSpeed = 1.5; }   // slow opening: a release, not a snap
    });
    for (const e of w.evLog.slice(evBefore)) { if (e.type === 'release') relEvt = e; if (e.type === 'explode') expEvt = e; }
    // velocity right after release: re-run deterministically and sample at the release frame
    const w2 = new World(); const s2 = w2.sim;
    captureBall(w2, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    w2.seconds(0.4);
    const H2 = w2.Rh, st2 = H2.palm.slice();
    let done = false;
    w2.onFrame = (ww) => {
      if (done) return;
      if (ww.sim.events.some(e => e.type === 'release')) {
        done = true;
        let vx = 0, vy = 0, vz = 0, c = 0;
        for (let i = 0; i < s2.n; i++) if (s2.state[i] === ORB.FREE && s2._relHand[i] === 1) { vx += s2.vx[i]; vy += s2.vy[i]; vz += s2.vz[i]; c++; }
        velAtRel = { x: vx / c, y: vy / c, z: vz / c, c };
        coreVel = { x: H2.hs.vel.x, y: H2.hs.vel.y, z: H2.hs.vel.z };
      }
    };
    w2.seconds(0.8, (f) => {
      const t = (f + 1) * DT;
      H2.palm = [st2[0] + VX * t, st2[1] + VY * t, st2[2]];
      if (f === 20) { H2.curlTarget = 0; H2.curlSpeed = 1.5; }
    });
    w2.onFrame = null;
    check('slow open emits release (not explode)', !!relEvt && !expEvt, relEvt ? `release count ${relEvt.count}` : 'no release');
    const ok = velAtRel && Math.abs(velAtRel.x - VX) < 0.25 * Math.abs(VX) + 0.1 && Math.abs(velAtRel.y - VY) < 0.25;
    check('released orbs keep ≈ hand velocity (throw)', !!ok,
      velAtRel ? `mean orb v (${f3(velAtRel.x)}, ${f3(velAtRel.y)}, ${f3(velAtRel.z)}) over ${velAtRel.c} orbs vs hand (${f3(coreVel.x)}, ${f3(coreVel.y)}, ${f3(coreVel.z)})` : 'n/a');
    // the thrown ball flies on, then splashes on the glass
    w2.seconds(2.0);
    check('thrown ball reaches the glass', (w2.evCounts.wall || 0) > 0, `${w2.evCounts.wall || 0} wall events`);
    check('no NaN, inside box', w.nan === 0 && w2.nan === 0 && w2.outside === 0, `nan ${w.nan + w2.nan}, outside ${w2.outside}`);
    void s;
  }

  /* (4b) a throw during a hit-stop: the sim runs at 0.3× while the hand moves in real time */
  section('4b. throw during a hit-stop');
  {
    // same throw as above (release while moving), once at normal speed and once with the sim slowed to 0.3×
    // (another hand's big blast): the ball must follow the hand while slowed and leave at the hand's REAL speed
    const VY = 1.0;
    const run = (ts) => {
      const w = new World(); const A = w.sim.anchor, s = w.sim;
      captureBall(w, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
      w.seconds(0.4);
      const H = w.Rh, st = H.palm.slice();
      let rel = null, maxErr = 0, t = 0;
      w.timeScale = ts;
      w.onFrame = (ww) => {
        if (rel) return;
        if (ww.sim.events.some(e => e.type === 'release')) {
          let vx = 0, vy = 0, vz = 0, c = 0;
          for (let i = 0; i < s.n; i++) if (s.state[i] === ORB.FREE && s._relHand[i] === 1) { vx += s.vx[i]; vy += s.vy[i]; vz += s.vz[i]; c++; }
          rel = { x: vx / c, y: vy / c, z: vz / c, c };
        } else if (s.held[1] > 0) {
          const c = ww.centroidOf(i => s.state[i] === ORB.HELD && s.owner[i] === 1), core = s.core[1];
          maxErr = Math.max(maxErr, len(c.x - core.x, c.y - core.y, c.z - core.z));
        }
      };
      w.seconds(0.9, (f) => {
        t = (f + 1) * DT;
        H.palm = [st[0], st[1] + VY * t, st[2]];
        if (f === 20) { H.curlTarget = 0; H.curlSpeed = 1.5; }   // slow opening: a release, not a snap
      });
      return { rel, maxErr, nan: w.nan, outside: w.outside };
    };
    const a = run(1), b = run(0.3);
    const ok = a.rel && b.rel && Math.abs(b.rel.y - VY) < 0.3 && Math.abs(b.rel.y - a.rel.y) < 0.25;
    check('release during a hit-stop (0.3×): orbs leave at ≈ the hand\'s real speed', !!ok,
      a.rel && b.rel ? `mean orb vy ${f3(b.rel.y)} m/s slowed vs ${f3(a.rel.y)} m/s normal (hand ${VY} m/s; was ~3.3× before)` : 'no release');
    check('held ball keeps up with the hand during the slow-mo', b.maxErr < 0.06, `max centroid error ${mm(b.maxErr)} (normal speed ${mm(a.maxErr)})`);
    check('no NaN, inside box', a.nan + b.nan === 0 && a.outside + b.outside === 0, `nan ${a.nan + b.nan}, outside ${a.outside + b.outside}`);
  }

  /* (5) snap -> explosion; (6) reform; (7) walls */
  section('5. snap -> explosion');
  let blastW;
  function blast(autoReform, normal, palmPos) {
    const w = new World(); const s = w.sim, A = s.anchor;
    s.autoReform = autoReform;
    captureBall(w, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    // bring the ball in front of the player
    const H = w.Rh;
    const from = H.palm.slice(), to = palmPos;
    const q0 = H.q.slice(), q1 = qHand(normal, [0, 1, 0]);
    w.seconds(0.6, (f) => {
      const u = Math.min(1, (f + 1) / 40);
      H.palm = from.map((c, k) => c + (to[k] - c) * u);
      H.q = u < 1 ? q0 : q1;
    });
    w.seconds(0.3);
    const held = w.count(ORB.HELD, 1);
    w.minHead = Infinity; w.outside = 0;
    H.curlTarget = 0; H.curlSpeed = 12;     // snap wide open in ~0.08 s
    let exp = null, speeds = null;
    w.onFrame = (ww) => {
      if (exp) return;
      const e = ww.sim.events.find(e => e.type === 'explode');
      if (e) {
        exp = { ...e };
        let a = 0, c = 0, mn = Infinity;
        for (let i = 0; i < s.n; i++) if (s.glow[i] > 1.0 && s.state[i] === ORB.FREE) { const v = len(s.vx[i], s.vy[i], s.vz[i]); a += v; c++; mn = Math.min(mn, v); }
        speeds = { mean: a / c, min: mn, c };
      }
    };
    w.frames(30);
    w.onFrame = null;
    return { w, held, exp, speeds };
  }
  {
    const { w, held, exp, speeds } = blast(true, [0, 0, -1], [0.1, 1.3, -0.25]);
    check('snap emits explode with count ≈ held', !!exp && Math.abs(exp.count - held) <= Math.max(6, 0.06 * held),
      exp ? `held ${held}, count ${exp.count}, power ${exp.power.toFixed(2)}` : 'no explode event');
    check('blast mean speed > 2 m/s', !!speeds && speeds.mean > 2, speeds ? `mean ${speeds.mean.toFixed(2)} m/s (min ${speeds.min.toFixed(2)}) over ${speeds.c} orbs` : '');
    blastW = w;
    w.seconds(3);
    check('no orb inside the head sphere (palm facing away)', w.minHead >= HEAD_R, `closest ${mm(w.minHead)} (head r ${mm(HEAD_R)})`);
    check('all orbs stay inside the glass box', w.outside === 0, `${w.outside} violations`);
    // nasty case: snap with the palm facing the player's face, close to it
    const b2 = blast(true, [0, 0.2, 1], [0.0, 1.35, -0.12]);
    b2.w.seconds(3);
    check('palm facing the face: spray reflected away, head sphere respected', b2.w.minHead >= HEAD_R && b2.w.outside === 0 && !!b2.exp,
      `closest ${mm(b2.w.minHead)}, outside ${b2.w.outside}, count ${b2.exp?.count}`);
    // how many orbs come within 0.35 m of the face during the 3 s after the blast (comfort)
    check('no NaN', w.nan === 0 && b2.w.nan === 0, `${w.nan + b2.w.nan}`);
  }

  section('6. reform after the blast');
  {
    const w = blastW, s = w.sim;
    // w has run ~3.4 s since the snap; keep going and record when 90% / 98% are home
    let t90 = null, t98 = null;
    const tSnap = w.events('explode')[0].t;
    w.seconds(10, () => {
      const home = w.nearAnchor(0.2);
      if (t90 === null && home >= 0.9 * N) t90 = w.t - tSnap;
      if (t98 === null && home >= 0.98 * N) t98 = w.t - tSnap;
    });
    const pk = packing(s);
    check('blob reforms near the anchor within ~12 s (autoReform)', t98 !== null && t98 < 12.5,
      `90% home at ${t90?.toFixed(1)} s, 98% at ${t98?.toFixed(1)} s after the snap; final radius ${mm(pk.radius)}, centre offset ${mm(len(pk.centre.x - s.anchor.x, pk.centre.y - s.anchor.y, pk.centre.z - s.anchor.z))}`);
    const { w: w2 } = blast(false, [0, 0, -1], [0.1, 1.3, -0.25]);
    w2.seconds(12);
    const home2 = w2.nearAnchor(0.2);
    check('autoReform false: no reform (orbs keep floating)', home2 < 0.3 * N, `${home2}/${N} near the anchor after 12 s; mean speed ${(w2.meanSpeed() * 100).toFixed(1)} cm/s`);
    w2.sim.reset(true);
    w2.seconds(1.6);
    check('Reform button brings them home in ~1 s', w2.nearAnchor(0.16) >= N - 1 && w2.events('reform').length === 1,
      `${w2.nearAnchor(0.16)}/${N} home 1.6 s after reset; reform events ${w2.events('reform').length}`);
    check('no NaN, inside box', w.nan === 0 && w2.nan === 0 && w.outside === 0 && w2.outside === 0, `nan ${w.nan + w2.nan}, outside ${w.outside + w2.outside}`);
  }

  section('7. glass walls');
  {
    const w = blastW;
    check('wall events fired during the blast', (w.evCounts.wall || 0) > 20, `${w.evCounts.wall || 0} wall events, ${w.evCounts.click || 0} clicks`);
    // single orb shot at the +X wall
    const w2 = new World(); const s = w2.sim, b = s.box;
    w2.track = true;
    const i = 0;
    for (let k = 1; k < s.n; k++) { s.state[k] = ORB.DEAD; s._timer[k] = 1e9; s.scale[k] = 0; }
    s.px[i] = b.cx + 0.6; s.py[i] = 1.2; s.pz[i] = b.cz; s.vx[i] = 3; s.vy[i] = 0.4; s.vz[i] = 0; s._idle[i] = 0;
    let ev = null, vAfter = null;
    w2.onFrame = (ww) => {
      const e = ww.sim.events.find(e => e.type === 'wall');
      if (e && !ev) { ev = { ...e }; vAfter = { x: s.vx[i], y: s.vy[i] }; }
    };
    w2.seconds(0.6);
    w2.onFrame = null;
    const inside = Math.abs(s.px[i] - b.cx) <= b.hx - s.r + 1e-4;
    check('orb bounces off the glass with restitution ≈ 0.6', !!ev && vAfter.x < -1.4 && vAfter.x > -2.2 && inside,
      ev ? `hit speed ${ev.speed.toFixed(2)}, n (${ev.nx}, ${ev.ny}, ${ev.nz}) at x=${ev.x.toFixed(3)} (wall ${(b.cx + b.hx).toFixed(3)}); vx after ${vAfter.x.toFixed(2)}, vy ${vAfter.y.toFixed(2)}` : 'no wall event');
    // yawed box: same check after setAnchor with yaw
    const w3 = new World(); const s3 = w3.sim;
    s3.setAnchor(0.3, 1.2, -0.4, Math.PI / 5);
    const b3 = s3.box;
    for (let k = 1; k < s3.n; k++) { s3.state[k] = ORB.DEAD; s3._timer[k] = 1e9; s3.scale[k] = 0; }
    // shoot along the box's local +Z (toward the player side of the box)
    const lzx = b3.sin, lzz = b3.cos;
    s3.px[0] = b3.cx; s3.py[0] = 1.0; s3.pz[0] = b3.cz; s3.vx[0] = lzx * 4; s3.vz[0] = lzz * 4; s3.vy[0] = 0; s3._idle[0] = 0;
    let ev3 = null;
    w3.input.head = { x: 5, y: 5, z: 5 };
    w3.onFrame = (ww) => { const e = ww.sim.events.find(e => e.type === 'wall'); if (e && !ev3) ev3 = { ...e }; };
    w3.seconds(0.8);
    check('yawed box: hit on its local +Z face, inward normal correct', !!ev3 && Math.abs(ev3.nx + lzx) < 1e-3 && Math.abs(ev3.nz + lzz) < 1e-3 && w3.outside === 0,
      ev3 ? `n (${ev3.nx.toFixed(3)}, ${ev3.ny}, ${ev3.nz.toFixed(3)}), expected (${(-lzx).toFixed(3)}, 0, ${(-lzz).toFixed(3)}); box centre (${b3.cx.toFixed(2)}, ${b3.cy}, ${b3.cz.toFixed(2)})` : 'no event');
    check('box spans the floor and contains the player', Math.abs(b.cy - BOX_H / 2) < 1e-9 && Math.abs(b.cz - (s.anchor.z + 0.25)) < 1e-6,
      `default box x ${(b.cx - b.hx).toFixed(2)}..${(b.cx + b.hx).toFixed(2)}, y 0..${(2 * b.hy).toFixed(1)}, z ${(b.cz - b.hz).toFixed(2)}..${(b.cz + b.hz).toFixed(2)}`);
  }

  /* (8) sculpt */
  section('8. sculpt');
  {
    const w = new World(); const s = w.sim, A = s.anchor;
    s.setMode('sculpt');
    const H = w.Rh;
    // open hand pushes into the blob from the right, palm facing it, then makes a fist
    H.present = true; H.setPose([A.x + 0.2, A.y, A.z], [-1, 0, 0], [0, 0, -1]); H.curlTarget = 0;
    w.frames(3);
    const st0 = H.palm.slice();
    w.seconds(0.5, (f) => { H.palm = [st0[0] - 0.1 * Math.min(1, (f + 1) / 36), st0[1], st0[2]]; });  // palm 0.1 m from the centre
    const pushedSpeed = w.meanSpeed();
    w.seconds(0.5);
    H.curlTarget = 1; H.curlSpeed = 5;
    w.seconds(0.3);
    const grabEv = w.events('grab')[0];
    const grabbed = [];
    for (let i = 0; i < s.n; i++) if (s.state[i] === ORB.GRABBED && s.owner[i] === 1) grabbed.push(i);
    check('fist grabs a chunk of 30–80 orbs', !!grabEv && grabbed.length >= 30 && grabbed.length <= 80,
      `grab event count ${grabEv?.count}, grabbed now ${grabbed.length}`);
    // move the hand 0.3 m up-right and turn it 90° about the vertical axis over 1 s
    const g0 = { ...s.core[1] };
    const p0 = grabbed.map(i => [s.px[i] - g0.x, s.py[i] - g0.y, s.pz[i] - g0.z]);
    const pStart = H.palm.slice(), qStart = H.q.slice();
    const turn = Math.PI / 2;
    w.seconds(1.0, (f) => {
      const u = Math.min(1, (f + 1) / 60), e = u * u * (3 - 2 * u);
      H.palm = [pStart[0] + 0.25 * e, pStart[1] + 0.15 * e, pStart[2] + 0.05 * e];
      H.q = qMul(qAxis(0, 1, 0, turn * e), qStart);
    });
    w.seconds(0.3);
    const g1 = s.core[1];
    const qd = qAxis(0, 1, 0, turn);
    let err = 0, moved = 0;
    grabbed.forEach((i, k) => {
      const r = qRot(qd, ...p0[k]);
      err += len(s.px[i] - (g1.x + r[0]), s.py[i] - (g1.y + r[1]), s.pz[i] - (g1.z + r[2]));
      moved += len(s.px[i] - (g0.x + p0[k][0]), s.py[i] - (g0.y + p0[k][1]), s.pz[i] - (g0.z + p0[k][2]));
    });
    err /= grabbed.length; moved /= grabbed.length;
    const stillGrabbed = grabbed.filter(i => s.state[i] === ORB.GRABBED).length;
    check('chunk follows hand translation + rotation', err < 0.015 && moved > 0.2 && stillGrabbed === grabbed.length,
      `mean target error ${mm(err)}, mean displacement ${mm(moved)}, still grabbed ${stillGrabbed}/${grabbed.length}`);
    // neighbours dragged along (strands): free orbs that moved > 3 cm
    const ref = new World(); // reference rest positions from a fresh sim of the same seed
    let dragged = 0;
    for (let i = 0; i < s.n; i++) if (s.state[i] === ORB.FREE && len(s.px[i] - ref.sim.px[i], s.py[i] - ref.sim.py[i], s.pz[i] - ref.sim.pz[i]) > 0.06) dragged++;
    // release (open the hand), then everything should come to rest and stay put
    H.curlTarget = 0; H.curlSpeed = 2;
    w.seconds(0.6);
    const dropEv = w.events('drop')[0];
    // move the hand away so it does not touch anything
    w.seconds(0.4, (f) => { H.palm = [H.palm[0] + 0.01, H.palm[1] + 0.006, H.palm[2] + 0.01]; });
    w.seconds(0.5);
    const cA = w.centroidOf(i => grabbed.includes(i));
    w.seconds(1.5);
    const cB = w.centroidOf(i => grabbed.includes(i));
    const ms = w.meanSpeed();
    check('chunk stays put after release (speed ~0)', !!dropEv && ms < 0.004 && len(cA.x - cB.x, cA.y - cB.y, cA.z - cB.z) < 0.004,
      `drop count ${dropEv?.count}; mean speed ${(ms * 1000).toFixed(2)} mm/s; chunk drift over 1.5 s ${mm(len(cA.x - cB.x, cA.y - cB.y, cA.z - cB.z))}; ${dragged} free neighbours were dragged > 6 cm`);
    const chunk = packing(s, i => grabbed.includes(i));
    check('the chunk stays a coherent lump', chunk.radius < 0.09, `chunk radius ${mm(chunk.radius)}, ${chunk.contactsPerOrb.toFixed(1)} contacts/orb, overlap ${mm(chunk.meanOverlap)}`);
    {
      // resting clay never jitters: velocity sign flips of every orb over 1 s
      const wc = new World(); const sc = wc.sim; sc.setMode('sculpt');
      wc.seconds(1);
      const prev = new Float32Array(N); let flips = 0, ms = 0;
      wc.seconds(1, () => {
        for (let i = 0; i < N; i++) { const v = sc.vx[i]; if (prev[i] * v < 0 && Math.abs(v) > 2e-4) flips++; prev[i] = v; }
      });
      for (let i = 0; i < N; i++) ms += len(sc.vx[i], sc.vy[i], sc.vz[i]);
      check('resting clay does not jitter', flips < N * 0.05 && ms / N < 0.002, `${flips} velocity sign flips (300 orbs, 1 s), mean speed ${(ms / N * 1000).toFixed(2)} mm/s`);
    }
    console.log(`        (open-hand push into clay: mean orb speed while pushing ${(pushedSpeed * 100).toFixed(1)} cm/s)`);
    // pinch pulls a few
    const L = w.L;
    L.present = true;
    // find a surface orb of the remaining blob on the left and pinch it
    const blobC = w.centroidOf(i => s.state[i] === ORB.FREE && !grabbed.includes(i));
    let far = -1, fx = Infinity;
    for (let i = 0; i < s.n; i++) if (s.state[i] === ORB.FREE && !grabbed.includes(i) && s.px[i] < fx) { fx = s.px[i]; far = i; }
    const target = [s.px[far], s.py[far], s.pz[far]];
    // pinch pose: place the hand so that its pinch point lands just outside that orb
    L.pinch = true; L.curlTarget = 0; L.setPose([0, 0, 0], [0, 0, -1], [0, 1, 0]); L.frame(DT);
    const pp = L.hs.pinchPos, off = [pp.x - L.palm[0], pp.y - L.palm[1], pp.z - L.palm[2]];
    L.pinch = false; L.hs.pinch = false;
    const reach = [target[0] - 0.03, target[1], target[2]];
    L.palm = [reach[0] - off[0], reach[1] - off[1], reach[2] - off[2]];
    w.frames(2);
    L.pinch = true;
    w.frames(2);
    const pinched = [];
    for (let i = 0; i < s.n; i++) if (s.state[i] === ORB.GRABBED && s.owner[i] === 0) pinched.push(i);
    const pp0 = pinched.map(i => [s.px[i], s.py[i], s.pz[i]]);
    const lp = L.palm.slice();
    w.seconds(0.6, (f) => { const u = Math.min(1, (f + 1) / 36); L.palm = [lp[0] - 0.15 * u, lp[1] + 0.03 * u, lp[2]]; });
    let pm = 0; pinched.forEach((i, k) => { pm += len(s.px[i] - pp0[k][0], s.py[i] - pp0[k][1], s.pz[i] - pp0[k][2]); });
    pm /= Math.max(1, pinched.length);
    L.pinch = false;
    w.frames(3);
    check('pinch pulls a few orbs', pinched.length >= 1 && pinched.length <= 10 && pm > 0.1,
      `pinched ${pinched.length} (blob centre x ${blobC.x.toFixed(3)}), moved ${mm(pm)}; released: ${pinched.filter(i => s.state[i] === ORB.FREE).length}`);
    // Reform restores the ball
    s.reset(true);
    w.seconds(1.5);
    let maxDev = 0;
    for (let i = 0; i < s.n; i++) maxDev = Math.max(maxDev, len(s.px[i] - (A.x + s._rx[i]), s.py[i] - (A.y + s._ry[i]), s.pz[i] - (A.z + s._rz[i])));
    check('Reform restores the ball', maxDev < 0.01, `max deviation from rest slots ${mm(maxDev)} 1.5 s after reset`);
    check('no NaN, inside box', w.nan === 0 && w.outside === 0, `nan ${w.nan}, outside ${w.outside}`);
  }

  /* (9) vacuum */
  section('9. vacuum');
  {
    const w = new World(); const s = w.sim, A = s.anchor;
    s.setMode('vacuum');
    const H = w.Rh;
    H.present = true; H.setPose([A.x + 0.4, A.y, A.z], [-1, 0, 0], [0, 0, -1]); w.frames(3);
    H.curlTarget = 1; H.curlSpeed = 5;
    let consumed = 0, expectScore = 0, maxCombo = 0, firstT = null, peakInflow = 0, minAlive = N;
    const prevState = new Uint8Array(s.n);
    const t0 = w.t;
    w.onFrame = (ww) => {
      for (let i = 0; i < s.n; i++) {
        if (s.state[i] === ORB.CONSUMING && prevState[i] !== ORB.CONSUMING) { consumed++; expectScore += s.kind[i] ? 5 : 1; if (firstT === null) firstT = ww.t - t0; }
        prevState[i] = s.state[i];
      }
      maxCombo = Math.max(maxCombo, s.combo);
      peakInflow = Math.max(peakInflow, s.inflow[1]);
      minAlive = Math.min(minAlive, s.alive);
    };
    w.seconds(2.5);
    const specials = (w.evCounts.consume || 0);
    check('vacuum consumes orbs', consumed > 100, `${consumed} consumed in 2.5 s (first after ${firstT?.toFixed(2)} s), ${specials} consume events (capped 10/frame), min alive ${minAlive}`);
    check('combo climbs', maxCombo > 30, `max combo ${maxCombo}`);
    check('score counts accents as 5', s.score === expectScore, `score ${s.score}, expected ${expectScore}`);
    check('inflow reported', peakInflow > 0.3, `peak inflow ${peakInflow.toFixed(2)}`);
    check('spawn events fire (capped 3/frame)', (w.evCounts.spawn || 0) > 0, `${w.evCounts.spawn || 0} spawn events`);
    // open the hand: respawns refill to 300
    H.curlTarget = 0; H.curlSpeed = 3;
    let tFull = null; const t1 = w.t;
    w.seconds(3, () => { if (tFull === null && s.alive === N) tFull = w.t - t1; });
    w.onFrame = null;
    check('alive returns to 300 via respawn', s.alive === N, `alive ${s.alive} (full after ${tFull?.toFixed(2)} s), combo now ${s.combo}`);
    w.seconds(3);
    const pk = packing(s);
    check('blob is round again after refilling', pk.radius < 0.14 && w.nearAnchor(0.2) === N, `radius ${mm(pk.radius)}, overlap ${mm(pk.meanOverlap)}`);
    // vacuum again, then leave vacuum mid-suck: the dead revive
    H.curlTarget = 1; H.curlSpeed = 5;
    w.seconds(1.2);
    const deadBefore = w.count(ORB.DEAD);
    s.setMode('blackhole');
    let tRev = null; const t2 = w.t;
    w.seconds(1.5, () => { if (tRev === null && s.alive === N && w.count(ORB.SPAWNING) === 0) tRev = w.t - t2; });
    check('leaving vacuum revives the dead', s.alive === N && w.count(ORB.DEAD) === 0, `${deadBefore} dead before switch, all back after ${tRev?.toFixed(2)} s`);
    check('no NaN, inside box', w.nan === 0 && w.outside === 0, `nan ${w.nan}, outside ${w.outside}`);
    // Reform pressed while orbs are swallowed: they wait in their slots while the rest fly home, and nothing is
    // launched when the layers land (regression: the revived orbs used to sink into the inner slots and get blasted out)
    s.setMode('vacuum');
    H.curlTarget = 1; H.curlSpeed = 5;
    w.seconds(1.0);
    H.curlTarget = 0; H.curlSpeed = 12;
    w.frames(4);
    const deadAtReform = w.count(ORB.DEAD) + w.count(ORB.CONSUMING);
    s.reset(true);
    w.seconds(1.4);                                   // the reform lands
    let peak = 0;
    w.seconds(1.0, () => { for (let i = 0; i < s.n; i++) peak = Math.max(peak, len(s.vx[i], s.vy[i], s.vz[i])); });
    check('Reform with swallowed orbs lands softly: all home, nothing launched', deadAtReform > 20 && w.nearAnchor(0.16) === N && peak < 0.3,
      `${deadAtReform} swallowed at Reform; ${w.nearAnchor(0.16)}/${N} home after 2.4 s, peak speed after landing ${peak.toFixed(2)} m/s`);
  }

  /* (10) robustness */
  section('10. robustness');
  {
    // tracking loss mid-hold
    const w = new World(); const s = w.sim, A = s.anchor;
    captureBall(w, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    const st = w.Rh.palm.slice();
    w.seconds(0.3, (f) => { w.Rh.palm = [st[0] - 0.8 * (f + 1) * DT, st[1], st[2]]; });
    const heldBefore = w.count(ORB.HELD);
    const e0 = w.evLog.length;
    w.Rh.lose();
    w.frames(1);
    const heldAfter = w.count(ORB.HELD);
    const ms = w.meanSpeed(i => s.state[i] === ORB.FREE);
    w.seconds(1);
    const evs = w.evLog.slice(e0).map(e => e.type);
    check('tracking loss mid-hold releases cleanly', heldBefore > 250 && heldAfter === 0 && !evs.includes('explode') && ms < 2,
      `held ${heldBefore} -> ${heldAfter}; events ${JSON.stringify(evs)}; mean speed after ${ms.toFixed(2)} m/s`);
    // tracking comes back somewhere else: no jump, no NaN
    w.Rh.present = true; w.Rh.palm = [-0.5, 1.4, -0.6]; w.Rh.curlTarget = 0;
    w.seconds(0.5);
    check('re-acquired hand is safe', w.nan === 0 && w.outside === 0, `nan ${w.nan}, outside ${w.outside}, max speed ${w.maxSpeed.toFixed(2)} m/s`);

    // mode switching mid-action
    const w2 = new World(); const s2 = w2.sim;
    captureBall(w2, [A.x + 0.45, A.y, A.z], [-1, 0, 0], [0, 0, -1], 2.0);
    s2.setMode('sculpt');
    const heldInSculpt = w2.count(ORB.HELD);
    w2.seconds(0.5);
    const grabbedNoReclose = w2.count(ORB.GRABBED);
    s2.setMode('vacuum');
    w2.seconds(0.6);
    const consumedV = w2.evCounts.consume || 0;
    s2.setMode('blackhole');
    w2.seconds(0.2);
    s2.reset(true);
    w2.seconds(0.4);
    s2.setMode('sculpt');
    w2.seconds(0.2);
    s2.setMode('vacuum');
    s2.setMode('blackhole');
    s2.setAnchor(0.2, 1.3, -0.3, 0.7);
    w2.seconds(2.0);
    let bad = 0;
    for (let i = 0; i < s2.n; i++) if (s2.state[i] === ORB.HELD && s2.owner[i] > 1) bad++;
    check('mode switching mid-action is safe', heldInSculpt === 0 && grabbedNoReclose === 0 && w2.nan === 0 && w2.outside === 0 && bad === 0 && s2.alive === N,
      `held after switch ${heldInSculpt}, grabbed w/o re-close ${grabbedNoReclose}, vacuum consumed ${consumedV}, alive ${s2.alive}, nan ${w2.nan}, outside ${w2.outside}`);
    // garbage input: NaN hand data, missing fields, zero dt, huge dt
    const w3 = new World(); const s3 = w3.sim;
    const junk = { present: true, hold: true, strength: NaN, palm: { x: NaN, y: 1, z: 0 }, normal: { x: 0, y: 0, z: 0 }, vel: { x: Infinity, y: 0, z: 0 },
      quat: { x: 0, y: 0, z: 0, w: 0 }, colliders: new Float32Array(MAX_COLLIDERS * 7).fill(NaN), colliderCount: 10, events: [{ type: 'snap', power: NaN }], pinchPos: null };
    s3.step(DT, { head: { x: NaN, y: 0, z: 0 }, hands: [junk, null] });
    s3.step(0, { hands: [] });
    s3.step(1, {});
    s3.step(DT, undefined);
    w3.frames(30);
    check('garbage input never produces NaN', w3.nan === 0 && w3.outside === 0, `nan ${w3.nan}, outside ${w3.outside}`);
  }

  /* two hands */
  section('10b. two hands');
  {
    const w = new World(); const s = w.sim, A = s.anchor;
    const Rh = w.Rh, L = w.L;
    Rh.present = true; L.present = true;
    Rh.setPose([A.x + 0.4, A.y, A.z], [-1, 0, 0], [0, 0, -1]);
    L.setPose([A.x - 0.4, A.y, A.z], [1, 0, 0], [0, 0, -1]);
    w.frames(3);
    Rh.curlTarget = 1; Rh.curlSpeed = 4; L.curlTarget = 1; L.curlSpeed = 4;
    w.seconds(2);
    const hL = s.held[0], hR = s.held[1];
    check('two black holes share the blob', hL > 60 && hR > 60 && hL + hR >= 0.95 * N, `held L ${hL} / R ${hR}`);
    // the left hand (still closed) pokes the right ball with its knuckles: touch events, ball survives
    const c = { ...s.core[1] };
    const evT = w.evCounts.touch || 0;
    L.curlTarget = 1; L.curlSpeed = 0;
    const lp = L.palm.slice();
    w.seconds(0.5, (f) => { const u = Math.min(1, (f + 1) / 30); L.palm = [lp[0] + (c.x - 0.2 - lp[0]) * u, lp[1] + (c.y - lp[1]) * u, lp[2] + (c.z - lp[2]) * u]; });
    // both snap 0.07 s apart: the second blast gets the two-hand bonus
    const e0 = w.evLog.length;
    Rh.curlTarget = 0; Rh.curlSpeed = 12;
    w.frames(5);
    L.curlTarget = 0; L.curlSpeed = 12;
    w.frames(15);
    const ex = w.evLog.slice(e0).filter(e => e.type === 'explode');
    const bonus = ex.length === 2 && ex[1].power > ex[0].power * 1.2;
    check('both hands snap together: two blasts, the second with the 1.35× bonus', bonus,
      ex.map(e => `hand ${e.hand} power ${e.power.toFixed(2)} count ${e.count}`).join('; ') + `; touch events while poking ${(w.evCounts.touch || 0) - evT}`);
    w.seconds(2);
    check('no NaN, inside box, head respected', w.nan === 0 && w.outside === 0 && w.minHead >= HEAD_R, `nan ${w.nan}, outside ${w.outside}, closest to head ${mm(w.minHead)}`);
  }

  /* (11) performance */
  section('11. performance');
  {
    function perfRun(mode, label) {
      const w = new World(); const s = w.sim, A = s.anchor;
      w.track = false;
      s.setMode(mode);
      const Rh = w.Rh, L = w.L;
      Rh.present = true; L.present = true;
      Rh.setPose([A.x + 0.4, A.y, A.z], [-1, 0, 0], [0, 0, -1]);
      L.setPose([A.x - 0.25, A.y + 0.05, A.z + 0.1], [1, 0, 0], [0, 0, -1]);
      let tot = 0, cnt = 0, worst = 0;
      const FR = 2000;
      for (let f = 0; f < FR; f++) {
        const t = f * DT;
        // right hand: close / carry / snap cycles every 4 s; left hand: open, sweeping through the scene
        const ph = t % 4;
        Rh.curlTarget = ph < 2.6 ? 1 : 0; Rh.curlSpeed = ph < 2.6 ? 4 : 12;
        Rh.palm = [A.x + 0.35 + 0.25 * Math.sin(t * 1.7), A.y + 0.15 * Math.sin(t * 2.3), A.z + 0.1 * Math.cos(t * 1.3)];
        L.palm = [A.x - 0.15 + 0.3 * Math.sin(t * 2.1), A.y + 0.2 * Math.cos(t * 1.9), A.z + 0.15 * Math.sin(t * 1.1)];
        L.curlTarget = 0;
        L.frame(DT); Rh.frame(DT);
        const t0 = performance.now();
        s.step(DT, w.input);
        const el = performance.now() - t0;
        if (f >= 100) { tot += el; cnt++; worst = Math.max(worst, el); }
      }
      let nan = 0; for (let i = 0; i < s.n; i++) if (!Number.isFinite(s.px[i] + s.vx[i])) nan++;
      return { label, avg: tot / cnt, worst, nan, pairs: s._np, stepMs: s.stepMs };
    }
    // warm up the JIT once; the machine may be shared, so each mode reports the best of 3 runs
    perfRun('blackhole', 'warmup');
    const best = (mode, label) => { let r = null; for (let k = 0; k < 3; k++) { const x = perfRun(mode, label); if (!r || x.avg < r.avg) r = x; } return r; };
    const rows = [best('blackhole', 'black hole (pull/carry/snap + swiping hand)'), best('sculpt', 'sculpt (grab cycles + pushing hand)'), best('vacuum', 'vacuum (suck/refill + swiping hand)')];
    for (const r of rows) console.log(`        ${r.label}: avg ${r.avg.toFixed(3)} ms, worst frame ${r.worst.toFixed(2)} ms, nan ${r.nan}`);
    const avg = rows.reduce((a, r) => a + r.avg, 0) / rows.length;
    check('average step() < 0.5 ms (busy scene, 2000 frames each, best of 3)', rows.every(r => r.avg < 0.5 && r.nan === 0), `mean of modes ${avg.toFixed(3)} ms`);
    // step() allocates nothing: heap growth over 3000 frames with static hands (one pulling, one swatting)
    {
      const w = new World(); const s = w.sim, A = s.anchor; w.track = false;
      w.Rh.present = true; w.Rh.setPose([A.x + 0.4, A.y, A.z], [-1, 0, 0], [0, 0, -1]); w.Rh.curlTarget = 1;
      w.L.present = true; w.L.setPose([A.x - 0.12, A.y, A.z + 0.05], [1, 0, 0], [0, 0, -1]);
      w.frames(10);
      // freeze the hand data (the fake hands allocate; the sim must not)
      for (let f = 0; f < 200; f++) s.step(DT, w.input);
      const h0 = process.memoryUsage().heapUsed;
      for (let f = 0; f < 3000; f++) s.step(DT, w.input);
      const grow = process.memoryUsage().heapUsed - h0;
      check('step() does not allocate per frame', grow < 256 * 1024, `heap growth over 3000 steps ${(grow / 1024).toFixed(1)} KB (${(grow / 3000).toFixed(1)} B/frame)`);
    }
    // per-frame event caps
    {
      let worst = { click: 0, wall: 0, touch: 0, spawn: 0, consume: 0 };
      const tally = (ww) => { const c = {}; for (const e of ww.sim.events) c[e.type] = (c[e.type] || 0) + 1; for (const k in worst) worst[k] = Math.max(worst[k], c[k] || 0); };
      const wb = blast(true, [0, 0, -1], [0.1, 1.3, -0.25]).w; wb.onFrame = tally; wb.seconds(2);
      const wv = new World(); wv.sim.setMode('vacuum'); wv.Rh.present = true; wv.Rh.setPose([wv.sim.anchor.x + 0.3, wv.sim.anchor.y, wv.sim.anchor.z], [-1, 0, 0], [0, 0, -1]);
      wv.Rh.curlTarget = 1; wv.onFrame = tally; wv.seconds(3);
      check('event caps per frame hold (click 6, wall 6, touch 4, spawn 3, consume 10)', worst.click <= 6 && worst.wall <= 6 && worst.touch <= 4 && worst.spawn <= 3 && worst.consume <= 10,
        JSON.stringify(worst));
    }
  }

  /* ---------------- summary ---------------- */
  console.log(`\n${results.length - failures}/${results.length} checks passed${failures ? `, ${failures} FAILED` : ''}.`);
  return failures;
}

const IS_MAIN = typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1] &&
  import.meta.url.endsWith('/' + process.argv[1].replace(/\\/g, '/').split('/').pop());
if (IS_MAIN) process.exit(main() ? 1 : 0);
