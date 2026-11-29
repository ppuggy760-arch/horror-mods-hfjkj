// Node test of src/hands.js: `node tools/hands-test.mjs` (exit code 1 on any failure).
// Covers the hand frame (normal / forward / quat), openness, hold hysteresis, strength, snap vs release (fist and
// claw), tracking glitches (no snap / release on a few frames), pointing, pinch, jitter and dropout robustness,
// tracking loss (longer grace mid-hold), the mock WebXR paths (fillPoses and getJointPose), the hold-start gate
// from the viewer pose, the controller fallback (+ menu buttons), colliders, velocity estimation and degenerate input.

import { HandTracker, makeHandPose, makeHandState, poseOpenness, handFrameQuat, HAND_TUNING } from '../src/hands.js';
import { JOINT_NAMES, MAX_COLLIDERS } from '../src/config.js';

let failures = 0, passes = 0;
function check(name, ok, info = '') {
  if (ok) passes++; else failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
}
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : String(x));
const DT = 1 / 72;

// ---- helpers ----------------------------------------------------------------------------------
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = rng(12345);
function randQuat(r = rand) { // uniform (Shoemake)
  const u1 = r(), u2 = r() * 2 * Math.PI, u3 = r() * 2 * Math.PI;
  const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
  return [a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3)];
}
function rot(q, v) {
  const [qx, qy, qz, qw] = q, [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)];
}
const angleDeg = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b.x + a[1] * b.y + a[2] * b.z))) * 180 / Math.PI;
const H = (i) => (i === 0 ? 'left' : 'right');

// Run a tracker for `secs`, feeding poseFn(t) (params, pose or null) to hand i. Returns event list.
function run(tr, i, poseFn, secs, opts = {}) {
  const dt = opts.dt || DT, out = [];
  const n = Math.round(secs / dt);
  for (let f = 0; f < n; f++) {
    const t = (f + 1) * dt;
    const p = poseFn(t, f);
    tr.setSynthetic(i, p);
    tr.updateSynthetic(dt);
    for (const e of tr.hands[i].events) out.push(e);
    if (opts.each) opts.each(tr.hands[i], t, f);
  }
  return out;
}
const types = (ev) => ev.map((e) => e.type);
const count = (ev, type) => ev.filter((e) => e.type === type).length;

// Find the curl that gives a raw openness target (bisection; openness is monotonic in curl).
function curlFor(target, extra = {}) {
  let lo = 0, hi = 1;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    const o = poseOpenness(makeHandPose({ curl: mid, ...extra }).joints);
    if (o > target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
function noisy(pose, amp, r) {
  const j = pose.joints;
  for (let k = 0; k < 75; k++) j[k] += (r() * 2 - 1) * amp;
  return pose;
}
function allFinite(st) {
  const bad = [];
  for (const [k, v] of Object.entries(st)) {
    if (typeof v === 'number' && !Number.isFinite(v)) bad.push(k);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (ArrayBuffer.isView(v)) { for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) { bad.push(k); break; } }
      else for (const [k2, v2] of Object.entries(v)) if (typeof v2 === 'number' && !Number.isFinite(v2)) bad.push(k + '.' + k2);
    }
  }
  return bad;
}

console.log('ORBHOLE hands.js test\n');

// ---- 1. Hand frame: normal / forward / quat for both hands -------------------------------------
{
  // Identity pose: palm down, fingers -Z; right thumb on -X, left thumb on +X.
  for (const i of [0, 1]) {
    const tr = new HandTracker();
    const pose = makeHandPose({ handedness: H(i), wrist: [0, 1, 0], curl: 0.1 });
    run(tr, i, () => pose, 0.1);
    const st = tr.hands[i];
    const thumbX = pose.joints[12] - pose.joints[0];
    check(`${H(i)} identity: normal (0,-1,0), forward (0,0,-1), thumb side`,
      angleDeg([0, -1, 0], st.normal) < 0.5 && angleDeg([0, 0, -1], st.forward) < 0.5 && (i === 1 ? thumbX < 0 : thumbX > 0) &&
      Math.abs(st.quat.w) > 0.9999,
      `n=(${f3(st.normal.x)},${f3(st.normal.y)},${f3(st.normal.z)}) f=(${f3(st.forward.x)},${f3(st.forward.y)},${f3(st.forward.z)}) thumb dx=${f3(thumbX)} qw=${f3(st.quat.w)}`);
  }
  // Palm normal really points out of the palm: fingertips of a half-curled hand lie on the normal side.
  for (const i of [0, 1]) {
    const tr = new HandTracker();
    const q = randQuat();
    const pose = makeHandPose({ handedness: H(i), wrist: [0.1, 1.1, -0.2], quat: q, curl: 0.55 });
    run(tr, i, () => pose, 0.05);
    const st = tr.hands[i], j = pose.joints;
    const side = (j[42] - st.palm.x) * st.normal.x + (j[43] - st.palm.y) * st.normal.y + (j[44] - st.palm.z) * st.normal.z;
    check(`${H(i)} normal points toward the curled fingertips (palm side)`, side > 0.01, `middle tip offset along normal ${f3(side)} m`);
  }
  // 25 random orientations per hand.
  for (const i of [0, 1]) {
    let maxN = 0, maxF = 0, minQ = 1, maxOrtho = 0;
    for (let k = 0; k < 25; k++) {
      const tr = new HandTracker();
      const q = randQuat();
      const pose = makeHandPose({ handedness: H(i), wrist: [rand() - 0.5, 0.8 + rand(), rand() - 0.5], quat: q, curl: rand() * 0.9, spread: rand() });
      run(tr, i, () => pose, 0.05);
      const st = tr.hands[i];
      maxN = Math.max(maxN, angleDeg(rot(q, [0, -1, 0]), st.normal));
      maxF = Math.max(maxF, angleDeg(rot(q, [0, 0, -1]), st.forward));
      minQ = Math.min(minQ, Math.abs(q[0] * st.quat.x + q[1] * st.quat.y + q[2] * st.quat.z + q[3] * st.quat.w));
      maxOrtho = Math.max(maxOrtho, Math.abs(st.normal.x * st.forward.x + st.normal.y * st.forward.y + st.normal.z * st.forward.z));
      // the quat must map local -Y to the normal and local -Z to forward
      const qq = [st.quat.x, st.quat.y, st.quat.z, st.quat.w];
      maxN = Math.max(maxN, angleDeg(rot(qq, [0, -1, 0]), st.normal));
      maxF = Math.max(maxF, angleDeg(rot(qq, [0, 0, -1]), st.forward));
    }
    check(`${H(i)} 25 random orientations: normal / forward / quat match makeHandPose`,
      maxN < 0.5 && maxF < 0.5 && minQ > 0.9999 && maxOrtho < 1e-5,
      `max normal err ${f3(maxN)}°, forward err ${f3(maxF)}°, min |q·q'| ${minQ.toFixed(6)}, max n·f ${maxOrtho.toExponential(1)}`);
  }
  // handFrameQuat sanity
  const q = handFrameQuat({ x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: -1 }, {});
  check('handFrameQuat(identity frame) = identity', Math.abs(q.w) > 0.99999, `(${f3(q.x)},${f3(q.y)},${f3(q.z)},${f3(q.w)})`);
}

// ---- 2. Openness ------------------------------------------------------------------------------
{
  const open = poseOpenness(makeHandPose({ curl: 0 }).joints);
  const fist = poseOpenness(makeHandPose({ curl: 1 }).joints);
  let mono = true, prev = 2, s = '';
  for (let c = 0; c <= 1.0001; c += 0.025) {
    const o = poseOpenness(makeHandPose({ curl: c, spread: 0.4 }).joints);
    if (o > prev + 1e-6) mono = false;
    prev = o;
    if (Math.abs((c * 40) % 4) < 1e-6) s += `${c.toFixed(1)}:${o.toFixed(2)} `;
  }
  check('raw openness: open ≈ 1, fist ≈ 0, monotonic in curl', open > 0.95 && fist < 0.05 && mono, `open ${f3(open)}, fist ${f3(fist)}  [${s.trim()}]`);
  for (const sc of [0.8, 1.2]) {
    const o1 = poseOpenness(makeHandPose({ curl: 0, scale: sc }).joints), o0 = poseOpenness(makeHandPose({ curl: 1, scale: sc }).joints);
    check(`hand size ×${sc}: open ≈ 1, fist ≈ 0`, o1 > 0.95 && o0 < 0.05, `open ${f3(o1)}, fist ${f3(o0)}`);
  }
  for (const i of [0, 1]) {
    const tr = new HandTracker();
    run(tr, i, () => ({ curl: 0, quat: randQuat() }), 0.4);
    const a = tr.hands[i].openness;
    run(tr, i, () => ({ curl: 1 }), 0.4);
    const b = tr.hands[i].openness;
    check(`${H(i)} filtered openness through the tracker`, a > 0.95 && b < 0.05 && tr.hands[i].fist, `open ${f3(a)}, fist ${f3(b)}`);
  }
}

// ---- 3. Hold hysteresis (on below HOLD_ON 0.66, off above HOLD_OFF 0.76) ------------------------------
{
  const c72 = curlFor(0.72), c60 = curlFor(0.60), c74 = curlFor(0.74), c84 = curlFor(0.84);
  const tr = new HandTracker();
  const ramp = (from, to, T) => (t) => ({ curl: from + (to - from) * Math.min(1, t / T) });
  run(tr, 1, () => ({ curl: 0 }), 0.3);
  const e1 = run(tr, 1, ramp(0, c72, 0.5), 0.8);
  const h1 = tr.hands[1].hold;
  const e2 = run(tr, 1, ramp(c72, c60, 0.3), 0.5);
  const h2 = tr.hands[1].hold;
  const e3 = run(tr, 1, ramp(c60, c74, 0.4), 0.6);
  const h3 = tr.hands[1].hold;
  const e4 = run(tr, 1, ramp(c74, c84, 0.4), 0.6);
  const h4 = tr.hands[1].hold;
  const e5 = run(tr, 1, ramp(c84, c72, 0.4), 0.6);
  const h5 = tr.hands[1].hold;
  check('hold hysteresis: 0.72 off -> 0.60 (claw) on -> 0.74 still on -> 0.84 off (release) -> 0.72 still off',
    !h1 && h2 && h3 && !h4 && !h5 && count(e1, 'close') === 0 && count(e2, 'close') === 1 && e3.length === 0 &&
    count(e4, 'release') === 1 && count(e4, 'snap') === 0 && e5.length === 0,
    `holds ${[h1, h2, h3, h4, h5].map(Number).join('')} events [${types(e2)}] [${types(e3)}] [${types(e4)}] [${types(e5)}]`);
}

// ---- 4. Strength ramps ----------------------------------------------------------------------------
{
  const tr = new HandTracker();
  run(tr, 1, () => ({ curl: 0 }), 0.3);
  const samples = [];
  run(tr, 1, () => ({ curl: 1 }), 0.6, { each: (st, t) => { if ([5, 9, 14, 22, 43].includes(Math.round(t * 72))) samples.push(st.strength); } });
  let inc = true;
  for (let k = 1; k < samples.length; k++) if (samples[k] < samples[k - 1] - 1e-9) inc = false;
  const full = tr.hands[1].strength;
  // a claw (0.6) holds at a lower strength (still well above the sim's capture gate)
  const tr2 = new HandTracker();
  run(tr2, 1, () => ({ curl: 0 }), 0.2);
  run(tr2, 1, () => ({ curl: curlFor(0.6) }), 0.8);
  const cupped = tr2.hands[1].strength;
  // decay after a slow release
  const dec = [];
  run(tr, 1, (t) => ({ curl: Math.max(0, 1 - t / 1.0) }), 1.2, { each: (st) => dec.push(st.strength) });
  check('strength ramps up over ~0.25 s to 1 for a fist, ≈0.44 for a claw (0.6), decays to 0 after release',
    inc && samples[0] < 0.6 && full > 0.98 && tr2.hands[1].hold && cupped > 0.3 && cupped < 0.55 && dec[dec.length - 1] === 0,
    `fist @0.07/0.13/0.19/0.31/0.6 s: ${samples.map(f3).join(' ')}; claw ${f3(cupped)}; after release ${f3(dec[dec.length - 1])}`);
}

// ---- 5./6. Snap vs release ----------------------------------------------------------------------
function openTest(T, extra = {}) {
  const tr = new HandTracker();
  run(tr, 1, () => ({ curl: 0 }), 0.2);
  const ev = run(tr, 1, () => ({ curl: 1, ...extra }), 0.5);
  let peak = 0;
  const ev2 = run(tr, 1, (t) => ({ curl: Math.max(0, 1 - t / T), ...extra }), T + 0.6, { each: (st) => { peak = Math.max(peak, st.openRate); } });
  return { ev: ev.concat(ev2), after: ev2, peak, st: tr.hands[1] };
}
{
  const fast = openTest(0.15);
  const snaps = fast.after.filter((e) => e.type === 'snap');
  check('fast open (0.15 s) -> exactly one snap, high power, no release, hold off',
    snaps.length === 1 && snaps[0].power >= 0.75 && count(fast.after, 'release') === 0 && !fast.st.hold,
    `events [${types(fast.ev)}] power ${snaps[0] ? f3(snaps[0].power) : '-'} peak openRate ${f3(fast.peak)}/s`);
  const wide = openTest(0.12, { spread: 1 });
  const ws = wide.after.find((e) => e.type === 'snap');
  check('fast open with wide spread -> power ≈ 1', ws && ws.power > 0.95, `power ${ws ? f3(ws.power) : '-'}`);
  const slow = openTest(1.0);
  check('slow open (1 s) -> one release, no snap',
    count(slow.after, 'release') === 1 && count(slow.after, 'snap') === 0,
    `events [${types(slow.ev)}] peak openRate ${f3(slow.peak)}/s`);
  let table = '';
  let ok = true;
  for (const T of [0.08, 0.12, 0.2, 0.3, 0.45, 0.6, 0.8, 1.0, 1.5]) {
    const r = openTest(T);
    const s = r.after.find((e) => e.type === 'snap');
    table += `${T}s:${s ? 'snap ' + s.power.toFixed(2) : 'release'}  `;
    if (T <= 0.3 && !s) ok = false;
    if (T >= 0.8 && s) ok = false;
    if (count(r.after, 'snap') + count(r.after, 'release') !== 1) ok = false;
  }
  check('open-speed table: ≤0.3 s snaps, ≥0.8 s releases, exactly one outcome each', ok, table.trim());
  // the same decisions with ±3 mm jitter, 12 seeds each
  let fastOk = 0, slowOk = 0, powers = [];
  for (let seed = 1; seed <= 12; seed++) {
    for (const T of [0.15, 1.0]) {
      const tr = new HandTracker(); const r = rng(seed * 101 + T * 10);
      const P = (c) => noisy(makeHandPose({ handedness: 'right', curl: c }), 0.003, r);
      run(tr, 1, () => P(0), 0.3);
      run(tr, 1, () => P(1), 0.5);
      const ev = run(tr, 1, (t) => P(Math.max(0, 1 - t / T)), T + 0.6);
      const sn = ev.filter((e) => e.type === 'snap');
      if (T < 0.5 && sn.length === 1 && count(ev, 'release') === 0) { fastOk++; powers.push(sn[0].power); }
      if (T > 0.5 && sn.length === 0 && count(ev, 'release') === 1) slowOk++;
    }
  }
  check('with ±3 mm jitter: 0.15 s opens always snap once, 1 s opens always release', fastOk === 12 && slowOk === 12,
    `fast ${fastOk}/12 (power ${f3(Math.min(...powers))}..${f3(Math.max(...powers))}), slow ${slowOk}/12`);
  // too-short hold: close and open immediately -> no snap
  const tr = new HandTracker();
  run(tr, 1, () => ({ curl: 0 }), 0.2);
  const ev = run(tr, 1, (t) => ({ curl: t < 0.06 ? 1 : 0 }), 0.6);
  check('fist held < 0.12 s then flicked open -> release, not snap', count(ev, 'snap') === 0 && count(ev, 'release') === 1, `[${types(ev)}]`);
  // carrying the ball with a loose claw (0.55, inside the hysteresis band) then flicking open -> snap
  const tr5 = new HandTracker();
  run(tr5, 1, () => ({ curl: 0 }), 0.2);
  run(tr5, 1, () => ({ curl: 1 }), 0.3);
  const cl = curlFor(0.55);
  run(tr5, 1, (t) => ({ curl: 1 + (cl - 1) * Math.min(1, t / 0.4) }), 1.2);
  const held5 = tr5.hands[1].hold;
  const ev5 = run(tr5, 1, (t) => ({ curl: Math.max(0, cl * (1 - t / 0.12)) }), 0.5);
  check('loose claw (0.55) carried 0.8 s, then flicked open -> snap', held5 && count(ev5, 'snap') === 1 && count(ev5, 'release') === 0, `held ${held5} [${types(ev5)}]`);
  // snap after a brief dropout during the flick (motion blur on Quest)
  const tr2 = new HandTracker();
  run(tr2, 1, () => ({ curl: 0 }), 0.2);
  run(tr2, 1, () => ({ curl: 1 }), 0.5);
  const ev2 = run(tr2, 1, (t, f) => (f < 6 ? null : { curl: 0 }), 0.5);
  check('flick open hidden by a 6-frame dropout -> still one snap', count(ev2, 'snap') === 1 && count(ev2, 'lost') === 0, `[${types(ev2)}]`);
  // a ball carried in a claw (≈0.6, only 0.25 of openness left to SNAP_TO) snaps on a normal 0.25 s open: the
  // snap rate is normalised by the travel left. (The open is eased in and out like a real hand's.)
  const tr6 = new HandTracker();
  run(tr6, 1, () => ({ curl: 0 }), 0.2);
  run(tr6, 1, () => ({ curl: 1 }), 0.3);
  const cw = curlFor(0.6);
  run(tr6, 1, (t) => ({ curl: 1 + (cw - 1) * Math.min(1, t / 0.4) }), 1.2);
  const held6 = tr6.hands[1].hold, o6 = tr6.hands[1].openness;
  const ev6 = run(tr6, 1, (t) => { const u = Math.min(1, t / 0.25); return { curl: cw * (1 - u * u * (3 - 2 * u)) }; }, 0.6);
  const s6 = ev6.find((e) => e.type === 'snap');
  check('claw (0.6) carried 0.8 s, then opened in 0.25 s -> exactly one snap, power > 0.75',
    held6 && count(ev6, 'snap') === 1 && count(ev6, 'release') === 0 && s6.power > 0.75,
    `held ${held6} at ${f3(o6)} [${types(ev6)}] power ${s6 ? f3(s6.power) : '-'}`);
}

// ---- 6b. Tracking glitches during a hold: nothing ends on one or two frames --------------------------------
{
  const fistHeld = () => { const tr = new HandTracker(); run(tr, 1, () => ({ curl: 0 }), 0.2); run(tr, 1, () => ({ curl: 1 }), 0.6); return tr; };
  // 1-3 frames of a raw OPEN pose on a held fist (the tracker briefly mis-reads the occluded fingers). (From 4 frames
  // = 55 ms on, it cannot be told from a real snap.)
  let glitchOk = true, table = '';
  for (const n of [1, 2, 3]) {
    const tr = fistHeld();
    const ev = run(tr, 1, (t, f) => ({ curl: f < n ? 0 : 1 }), 0.6);
    table += `${n}f:[${types(ev)}] `;
    if (ev.length || !tr.hands[1].hold) glitchOk = false;
  }
  check('held fist, 1-3 frames of raw open pose, back to fist -> no snap, no release, still holding', glitchOk, table.trim());
  // 6 frames drifting partly open (past HOLD_OFF, short of SNAP_TO) and back: not a release
  const tr2 = fistHeld();
  const c82 = curlFor(0.82);
  let maxO = 0;
  const ev2 = run(tr2, 1, (t, f) => ({ curl: f < 6 ? 1 + (c82 - 1) * Math.min(1, (f + 1) / 3) : 1 }), 0.6,
    { each: (st) => { maxO = Math.max(maxO, st.openness); } });
  check('held fist drifts to 0.82 open for 6 frames, then closes -> no release, still holding',
    ev2.length === 0 && tr2.hands[1].hold && maxO > 0.76, `max openness ${f3(maxO)} [${types(ev2)}]`);
  // the same drift held open longer than RELEASE_CONFIRM does release (once)
  const tr3 = fistHeld();
  const ev3 = run(tr3, 1, (t, f) => ({ curl: 1 + (c82 - 1) * Math.min(1, (f + 1) / 3) }), 0.6);
  check('held fist drifts to 0.82 open and stays -> one release (after ~0.1 s), no snap',
    count(ev3, 'release') === 1 && count(ev3, 'snap') === 0 && !tr3.hands[1].hold, `[${types(ev3)}]`);
}

// ---- 7. Pointing --------------------------------------------------------------------------------
{
  const tr = new HandTracker();
  run(tr, 1, () => ({ curl: 0 }), 0.3);
  let everHold = false;
  const ev = run(tr, 1, (t) => { const k = Math.min(1, t / 0.4); return { curls: [0.8 * k, 0, k, k, k] }; }, 1.0,
    { each: (st) => { if (st.hold) everHold = true; } });
  const st = tr.hands[1];
  check('open -> pointing: pointing true, never holds, no close event', st.pointing && !everHold && count(ev, 'close') === 0,
    `pointing ${st.pointing} openness ${f3(st.openness)} index ${f3(st.fingers[0])} others ${f3(st.fingers[1])},${f3(st.fingers[2])},${f3(st.fingers[3])} [${types(ev)}]`);
  // fast pointing (snap into the poke pose)
  const tr3 = new HandTracker();
  run(tr3, 1, () => ({ curl: 0 }), 0.3);
  let ever3 = false;
  run(tr3, 1, () => ({ point: true }), 0.6, { each: (s) => { if (s.hold) ever3 = true; } });
  check('open -> point pose in one frame: never holds', !ever3 && tr3.hands[1].pointing, `pointing ${tr3.hands[1].pointing}`);
  // jittery pointing
  const tr4 = new HandTracker(); const r4 = rng(7);
  run(tr4, 1, () => ({ point: true }), 0.3);
  let ever4 = false, flips = 0, last = tr4.hands[1].pointing;
  run(tr4, 1, () => noisy(makeHandPose({ handedness: 'right', point: true }), 0.003, r4), 4,
    { each: (s) => { if (s.hold) ever4 = true; if (s.pointing !== last) flips++; last = s.pointing; } });
  check('pointing with ±3 mm jitter: never holds, pointing stable', !ever4 && flips === 0, `pointing flips ${flips}`);
  // fist -> pointing ends the hold
  const tr2 = new HandTracker();
  run(tr2, 1, () => ({ curl: 1 }), 0.5);
  const ev2 = run(tr2, 1, (t) => { const k = Math.min(1, t / 0.25); return { curls: [0.8, 1 - k, 1, 1, 1] }; }, 0.8);
  check('holding fist -> pointing: hold ends with a release (no snap)', !tr2.hands[1].hold && count(ev2, 'release') === 1 && count(ev2, 'snap') === 0, `[${types(ev2)}]`);
}

// ---- 8. Pinch ------------------------------------------------------------------------------------
{
  const tr = new HandTracker();
  run(tr, 1, () => ({ curl: 0 }), 0.3);
  let onAt = -1, offAt = -1;
  const ev = run(tr, 1, (t) => { const a = t < 1 ? t : Math.max(0, 2 - t); return { pinch: a }; }, 2.2,
    { each: (st) => { if (st.pinch && onAt < 0) onAt = st.pinchDist; if (!st.pinch && onAt > 0 && offAt < 0) offAt = st.pinchDist; } });
  const pinchPose = makeHandPose({ pinch: true }).joints;
  const pd = Math.hypot(pinchPose[12] - pinchPose[27], pinchPose[13] - pinchPose[28], pinchPose[14] - pinchPose[29]);
  check('pinch sweep: one pinchStart below 18 mm, one pinchEnd above 32 mm, no hold',
    count(ev, 'pinchStart') === 1 && count(ev, 'pinchEnd') === 1 && onAt < HAND_TUNING.PINCH_ON && offAt > HAND_TUNING.PINCH_OFF && count(ev, 'close') === 0,
    `pinch pose gap ${f3(pd * 1000)} mm, on at ${f3(onAt * 1000)} mm, off at ${f3(offAt * 1000)} mm [${types(ev)}]`);
  const st = tr.hands[1];
  run(tr, 1, () => ({ pinch: true }), 0.2);
  const pp = st.pinchPos, ti = st.indexTip, j = st.joints;
  const mid = [(j[12] + j[27]) / 2, (j[13] + j[28]) / 2, (j[14] + j[29]) / 2];
  check('pinchPos = midpoint of thumb tip and index tip; indexTip = joint 9',
    Math.hypot(pp.x - mid[0], pp.y - mid[1], pp.z - mid[2]) < 1e-6 && ti.x === j[27] && ti.y === j[28] && ti.z === j[29]);
  const tr2 = new HandTracker();
  const ev2 = run(tr2, 1, () => ({ curl: 1 }), 1.0);
  check('a fist never pinches', count(ev2, 'pinchStart') === 0, `fist thumb-index gap ${f3(tr2.hands[1].pinchDist * 1000)} mm`);
}

// ---- 9. Jitter robustness ---------------------------------------------------------------------------
function jitterRun(params, secs, seed, amp = 0.003) {
  const tr = new HandTracker(); const r = rng(seed);
  run(tr, 1, () => params, 0.6);
  const st = tr.hands[1];
  const st0 = { hold: st.hold, pinch: st.pinch, pointing: st.pointing, fist: st.fist };
  let flips = 0, oMin = 1, oMax = 0, vMax = 0;
  const ev = run(tr, 1, () => noisy(makeHandPose({ handedness: 'right', ...params }), amp, r), secs, {
    each: (s) => {
      if (s.hold !== st0.hold || s.pinch !== st0.pinch || s.pointing !== st0.pointing || s.fist !== st0.fist) flips++;
      oMin = Math.min(oMin, s.openness); oMax = Math.max(oMax, s.openness);
      vMax = Math.max(vMax, Math.hypot(s.vel.x, s.vel.y, s.vel.z));
    },
  });
  return { ev, flips, oMin, oMax, vMax, st: st0 };
}
{
  for (const [name, params] of [['still fist', { curl: 1 }], ['still open hand', { curl: 0 }], ['cupped hand at 0.71 (in the band)', { curl: curlFor(0.71) }],
    ['holding a claw at 0.60', { curl: curlFor(0.6) }], ['relaxed hand at 0.80', { curl: curlFor(0.8) }]]) {
    const r = jitterRun(params, 5, name.length * 31 + 1);
    check(`±3 mm jitter @72 Hz, 5 s, ${name}: no events / transitions`, r.ev.length === 0 && r.flips === 0,
      `hold=${r.st.hold} events ${r.ev.length}, flips ${r.flips}, openness ${f3(r.oMin)}..${f3(r.oMax)}, max palm speed ${f3(r.vMax)} m/s`);
  }
  // 60 Hz tracking rendered at 72 Hz: every 6th frame repeats the previous data
  const tr = new HandTracker(); const r = rng(99);
  run(tr, 1, () => ({ curl: 1 }), 0.5);
  let lastPose = null;
  const ev = run(tr, 1, (t, f) => { if (f % 6 !== 5 || !lastPose) lastPose = noisy(makeHandPose({ curl: 1 }), 0.003, r); return lastPose; }, 3);
  check('repeated frames + jitter on a fist: no events', ev.length === 0 && tr.hands[1].hold, `events ${ev.length}`);
}

// ---- 10. Dropouts and tracking loss -------------------------------------------------------------------
{
  const tr = new HandTracker(); const r = rng(5);
  run(tr, 1, () => ({ curl: 1 }), 0.5);
  let gaps = 0;
  const ev = run(tr, 1, (t, f) => { if (f % 36 < 1 + Math.floor(r() * 3) && f % 36 < 3) { gaps++; return null; } return { curl: 1 }; }, 5);
  check('1-3 frame dropouts every 0.5 s during a hold: no release / lost, hold stays', ev.length === 0 && tr.hands[1].hold,
    `${gaps} dropped frames, events [${types(ev)}]`);

  const tr2 = new HandTracker();
  run(tr2, 1, () => ({ curl: 1 }), 0.5);
  const st = tr2.hands[1];
  const evA = run(tr2, 1, () => null, 0.1);
  const midHold = st.hold, midPresent = st.present;
  let lostAt = -1, zeroAt = -1;
  const evB = run(tr2, 1, () => null, 1.5, { each: (s, t) => { if (!s.present && lostAt < 0) lostAt = t; if (s.presence === 0 && zeroAt < 0) zeroAt = t; } });
  const ev2 = evA.concat(evB);
  check('tracking loss mid-hold: coasts, then after the 0.45 s hold grace one lost + one release, hold false, presence fades in ~0.25 s, colliders cleared',
    midHold && midPresent && count(ev2, 'lost') === 1 && count(ev2, 'release') === 1 && !st.hold && !st.present &&
    Math.abs(0.1 + lostAt - HAND_TUNING.LOST_GRACE_HOLD) < 0.03 &&
    st.presence === 0 && st.strength === 0 && st.colliderCount === 0 && zeroAt - lostAt > 0.2 && zeroAt - lostAt < 0.3 && st.source === 'none',
    `held during coast ${midHold}, events [${types(ev2)}], lost after ${f3(0.1 + lostAt)} s, faded ${f3(zeroAt - lostAt)} s later`);
  const ev3 = run(tr2, 1, () => ({ curl: 0 }), 0.3);
  check('re-acquired after loss: present, no stale events, velocity not spiking', st.present && ev3.length === 0 && Math.hypot(st.vel.x, st.vel.y, st.vel.z) < 0.05,
    `events [${types(ev3)}], speed ${f3(Math.hypot(st.vel.x, st.vel.y, st.vel.z))}`);
  // a 0.3 s dropout mid-hold (an occluded fist): nothing happens, the hand freezes after a short glide, and it
  // carries on when it comes back closed; a 0.6 s dropout releases once
  {
    const tr = new HandTracker();
    run(tr, 1, (t) => ({ curl: 1, wrist: [2 * t, 1, -0.3] }), 0.6);     // moving at 2 m/s when it vanishes
    const s = tr.hands[1], p0 = { ...s.palm }, str0 = s.strength;
    let maxGlide = 0, strMin = 1, holdAll = true;
    const evA = run(tr, 1, () => null, 0.3, { each: (h) => {
      maxGlide = Math.max(maxGlide, Math.hypot(h.palm.x - p0.x, h.palm.y - p0.y, h.palm.z - p0.z));
      strMin = Math.min(strMin, h.strength); if (!h.hold || !h.present) holdAll = false; } });
    const speed = Math.hypot(s.vel.x, s.vel.y, s.vel.z);
    const evB = run(tr, 1, () => ({ curl: 1, wrist: [1.25, 1, -0.3] }), 0.3);
    check('0.3 s dropout mid-hold: no lost / release, hold + strength kept, glide ≤ 5 cm then frozen, continues when back closed',
      evA.length === 0 && evB.length === 0 && holdAll && strMin >= str0 - 1e-9 && maxGlide > 0.04 && maxGlide <= 0.0501 && speed === 0 && s.hold,
      `events [${types(evA)}] then [${types(evB)}], glide ${f3(maxGlide * 1000)} mm, speed at the end ${f3(speed)}, strength ${f3(str0)} -> min ${f3(strMin)}`);
    const tr2 = new HandTracker();
    run(tr2, 1, () => ({ curl: 1 }), 0.6);
    const ev = run(tr2, 1, (t) => (t < 0.6 ? null : { curl: 1 }), 0.9);
    check('0.6 s dropout mid-hold: one lost + one release, then a new close when it is back',
      count(ev, 'lost') === 1 && count(ev, 'release') === 1 && count(ev, 'snap') === 0 && count(ev, 'close') === 1, `[${types(ev)}]`);
    // a hand that was not holding is lost after the short grace
    const tr3 = new HandTracker();
    run(tr3, 1, () => ({ curl: 0 }), 0.4);
    let lostAt = -1;
    run(tr3, 1, () => null, 0.5, { each: (h, t) => { if (!h.present && lostAt < 0) lostAt = t; } });
    check('an open hand that vanishes is lost after the short grace (0.18 s)', Math.abs(lostAt - HAND_TUNING.LOST_GRACE) < 0.03, `lost after ${f3(lostAt)} s`);
  }
  // never-tracked hands emit nothing
  const tr3 = new HandTracker();
  const ev4 = run(tr3, 0, () => null, 0.5);
  check('a hand that was never tracked emits no events', ev4.length === 0 && !tr3.hands[0].present);
  // blocked by the menu
  const tr4 = new HandTracker();
  run(tr4, 1, () => ({ curl: 1 }), 0.5);
  tr4.hands[1].blocked = true;
  const ev5 = run(tr4, 1, () => ({ curl: 1 }), 0.3);
  const blockedOk = !tr4.hands[1].hold && tr4.hands[1].strength === 0 && count(ev5, 'release') === 1 && count(ev5, 'close') === 0;
  tr4.hands[1].blocked = false;
  const ev6 = run(tr4, 1, () => ({ curl: 1 }), 0.1);
  check('blocked: hold ends (release), strength 0, no re-close until unblocked', blockedOk && count(ev6, 'close') === 1, `[${types(ev5)}] then [${types(ev6)}]`);
}

// ---- 11. Velocity -----------------------------------------------------------------------------------
{
  const tr = new HandTracker(); const r = rng(3);
  const v = [1.2, -0.4, 0.6], sp = Math.hypot(...v);
  let t = 0, errMax = 0, idxErr = 0, frames = 0, last = null;
  run(tr, 1, () => ({ curl: 0.2, wrist: [0, 1, 0] }), 0.3);
  for (let f = 0; f < 90; f++) {
    const dt = 1 / 90 + r() * (1 / 45 - 1 / 90);
    t += dt;
    let pose = last;
    if (f % 5 !== 4 || !last) pose = last = makeHandPose({ curl: 0.2, wrist: [v[0] * t, 1 + v[1] * t, v[2] * t] });
    tr.setSynthetic(1, pose); tr.updateSynthetic(dt);
    if (f > 20) {
      const s = tr.hands[1];
      errMax = Math.max(errMax, Math.hypot(s.vel.x - v[0], s.vel.y - v[1], s.vel.z - v[2]) / sp);
      idxErr = Math.max(idxErr, Math.hypot(s.indexTipVel.x - v[0], s.indexTipVel.y - v[1], s.indexTipVel.z - v[2]) / sp);
      frames++;
    }
  }
  check('velocity at 1.43 m/s with irregular dt (1/90..1/45) and repeated frames: within 10%', errMax < 0.1 && idxErr < 0.1,
    `max palm error ${(errMax * 100).toFixed(1)}%, index tip ${(idxErr * 100).toFixed(1)}% over ${frames} frames`);
  // curved path with jitter: circle r = 0.15 m at 1.5 rev/s (1.41 m/s), ±1.5 mm noise
  const tr4 = new HandTracker(); const r4 = rng(11);
  const w = 1.5 * 2 * Math.PI, R = 0.15;
  let dirMax = 0, spMin = 9, spMax = 0, lagSum = 0, nn = 0;
  run(tr4, 1, (tt) => noisy(makeHandPose({ curl: 0.3, wrist: [R * Math.cos(w * tt), 1.1, R * Math.sin(w * tt)] }), 0.0015, r4), 2, {
    each: (st, tt) => {
      if (tt < 0.5) return;
      // the palm moves on the same circle as the wrist (pure translation)
      const vx = -R * w * Math.sin(w * tt), vz = R * w * Math.cos(w * tt), s0 = Math.hypot(vx, vz);
      const s1 = Math.hypot(st.vel.x, st.vel.y, st.vel.z);
      const ang = Math.acos(Math.max(-1, Math.min(1, (st.vel.x * vx + st.vel.z * vz) / (s0 * s1 || 1)))) * 180 / Math.PI;
      dirMax = Math.max(dirMax, ang); spMin = Math.min(spMin, s1 / s0); spMax = Math.max(spMax, s1 / s0); lagSum += ang; nn++;
    },
  });
  const lagMs = (lagSum / nn) * Math.PI / 180 / w * 1000;
  check('velocity on a noisy circle (1.41 m/s): speed within 15%, direction lag < 45 ms', spMin > 0.85 && spMax < 1.15 && lagMs < 45,
    `speed ratio ${f3(spMin)}..${f3(spMax)}, mean direction error ${f3(lagSum / nn)}° (≈ ${lagMs.toFixed(0)} ms lag), max ${f3(dirMax)}°`);
  // clamps
  const tr2 = new HandTracker();
  run(tr2, 1, (tt) => ({ curl: 0, wrist: [20 * tt, 1, 0] }), 0.3);
  const s2 = tr2.hands[1];
  let jmax = 0;
  for (let k = 0; k < 25; k++) jmax = Math.max(jmax, Math.hypot(s2.jointVel[k * 3], s2.jointVel[k * 3 + 1], s2.jointVel[k * 3 + 2]));
  check('velocity clamps: palm ≤ 6 m/s, joints ≤ 8 m/s', Math.hypot(s2.vel.x, s2.vel.y, s2.vel.z) <= 6.0001 && jmax <= 8.0001,
    `palm ${f3(Math.hypot(s2.vel.x, s2.vel.y, s2.vel.z))}, joints max ${f3(jmax)}`);
  // joint smoothing lag while moving at 1 m/s
  const tr3 = new HandTracker();
  run(tr3, 1, (tt) => ({ curl: 0, wrist: [tt, 1, 0] }), 0.5);
  const lag = Math.abs(tr3.hands[1].joints[0] - 0.5);
  check('joint smoothing lag at 1 m/s < 5 mm', lag < 0.005, `wrist lag ${f3(lag * 1000)} mm`);
}

// ---- 12. Colliders ------------------------------------------------------------------------------------
{
  const tr = new HandTracker();
  run(tr, 1, (t) => ({ curl: 0.3, wrist: [0.5 * t, 1, 0] }), 0.5);
  const st = tr.hands[1], c = st.colliders;
  let rMin = 1, rMax = 0, finite = true, vErr = 0;
  for (let i = 0; i < st.colliderCount; i++) {
    const r = c[i * 7 + 3];
    rMin = Math.min(rMin, r); rMax = Math.max(rMax, r);
    for (let k = 0; k < 7; k++) if (!Number.isFinite(c[i * 7 + k])) finite = false;
    vErr = Math.max(vErr, Math.hypot(c[i * 7 + 4] - 0.5, c[i * 7 + 5], c[i * 7 + 6]));
  }
  // every collider sits near the hand
  let farthest = 0;
  for (let i = 0; i < st.colliderCount; i++) farthest = Math.max(farthest, Math.hypot(c[i * 7] - st.palm.x, c[i * 7 + 1] - st.palm.y, c[i * 7 + 2] - st.palm.z));
  check('colliders: count ≤ MAX_COLLIDERS, sane radii, finite, velocity = hand velocity, near the hand',
    st.colliderCount > 40 && st.colliderCount <= MAX_COLLIDERS && rMin >= 0.004 && rMax <= 0.03 && finite && vErr < 0.08 && farthest < 0.16,
    `count ${st.colliderCount}/${MAX_COLLIDERS}, r ${f3(rMin)}..${f3(rMax)} m, max vel error ${f3(vErr)} m/s, farthest ${f3(farthest)} m`);
}

// ---- 13. Mock WebXR: fillPoses path and getJointPose path == setSynthetic --------------------------------
class MockSpace { constructor(hand, k) { this.hand = hand; this.k = k; } }
function mockHand(hi) { const m = new Map(); JOINT_NAMES.forEach((n, k) => m.set(n, new MockSpace(hi, k))); return m; }
function makeMockXR({ fill = true, handedness = ['left', 'right'] } = {}) {
  const data = [null, null]; // current poses per hand index (null = untracked)
  const sources = [
    { handedness: handedness[0], hand: mockHand(0), gripSpace: {}, targetRaySpace: {} },
    { handedness: handedness[1], hand: mockHand(1), gripSpace: {}, targetRaySpace: {} },
  ];
  const session = { inputSources: sources };
  const ref = { type: 'local-floor' };
  const frame = {
    session,
    getJointPose(space, r) {
      if (r !== ref) throw new Error('wrong ref space');
      const d = data[space.hand]; if (!d) return null;
      const k = space.k;
      return { transform: { position: { x: d.joints[k * 3], y: d.joints[k * 3 + 1], z: d.joints[k * 3 + 2], w: 1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }, radius: d.radii[k] };
    },
  };
  if (fill) {
    frame.fillPoses = (spaces, r, out) => {
      if (r !== ref) throw new Error('wrong ref space');
      if (spaces.length !== 25 || out.length < 16 * 25) throw new Error('bad args');
      let all = true;
      spaces.forEach((s, i) => {
        const d = data[s.hand];
        if (!d) { for (let k = 0; k < 16; k++) out[i * 16 + k] = NaN; all = false; return; }
        out.fill(0, i * 16, i * 16 + 16);
        out[i * 16] = out[i * 16 + 5] = out[i * 16 + 10] = out[i * 16 + 15] = 1;
        out[i * 16 + 12] = d.joints[s.k * 3]; out[i * 16 + 13] = d.joints[s.k * 3 + 1]; out[i * 16 + 14] = d.joints[s.k * 3 + 2];
      });
      return all;
    };
    frame.fillJointRadii = (spaces, out) => { spaces.forEach((s, i) => { const d = data[s.hand]; out[i] = d ? d.radii[s.k] : NaN; }); return true; };
  }
  return { data, frame, ref, session, sources };
}
{
  const seq = (t) => {
    if (t > 2.0 && t < 2.6) return null; // a real loss in the middle (longer than the 0.45 s hold grace)
    const curl = t < 0.5 ? 0 : t < 1.2 ? 1 : t < 1.32 ? Math.max(0, 1 - (t - 1.2) / 0.12) : t < 1.8 ? 0.2 : 1;
    const q = [Math.sin(t) * 0.3, Math.sin(t * 0.7) * 0.4, 0.1, 1];
    return { handedness: 'right', curl, wrist: [0.1 + 0.3 * Math.sin(t * 2), 1.1 + 0.1 * t, -0.3], quat: q, pinch: t > 1.5 && t < 1.7 };
  };
  const seqL = (t) => ({ handedness: 'left', curl: 0.5 + 0.5 * Math.sin(t * 3), wrist: [-0.2, 1.1, -0.3 - 0.1 * t], quat: [0.2, 0, 0, 1] });
  const A = new HandTracker();
  const xr1 = makeMockXR({ fill: true }), B = new HandTracker();
  const xr2 = makeMockXR({ fill: false }), C = new HandTracker();
  let maxJ = 0, maxO = 0, maxN = 0, maxV = 0, maxC = 0, mismatch = 0, evA = [], evB = [], evC = [];
  const cmp = (s1, s2) => {
    for (let k = 0; k < 75; k++) maxJ = Math.max(maxJ, Math.abs(s1.joints[k] - s2.joints[k]));
    maxO = Math.max(maxO, Math.abs(s1.openness - s2.openness), Math.abs(s1.strength - s2.strength));
    maxN = Math.max(maxN, Math.abs(s1.normal.x - s2.normal.x) + Math.abs(s1.normal.y - s2.normal.y) + Math.abs(s1.normal.z - s2.normal.z));
    maxV = Math.max(maxV, Math.abs(s1.vel.x - s2.vel.x) + Math.abs(s1.vel.y - s2.vel.y) + Math.abs(s1.vel.z - s2.vel.z));
    for (let k = 0; k < s1.colliderCount * 7; k++) maxC = Math.max(maxC, Math.abs(s1.colliders[k] - s2.colliders[k]));
    if (s1.hold !== s2.hold || s1.pinch !== s2.pinch || s1.present !== s2.present || s1.colliderCount !== s2.colliderCount) mismatch++;
  };
  for (let f = 0; f < 216; f++) {
    const t = (f + 1) * DT;
    const pr = seq(t), pl = seqL(t);
    const poseR = pr ? makeHandPose(pr) : null, poseL = makeHandPose(pl);
    A.setSynthetic(1, poseR); A.setSynthetic(0, poseL); A.updateSynthetic(DT);
    xr1.data[1] = poseR; xr1.data[0] = poseL; B.update(xr1.frame, xr1.ref, DT, xr1.session);
    xr2.data[1] = poseR; xr2.data[0] = poseL; C.update(xr2.frame, xr2.ref, DT, null); // session from frame.session
    for (const i of [0, 1]) { cmp(A.hands[i], B.hands[i]); cmp(A.hands[i], C.hands[i]); }
    evA.push(...types(A.hands[1].events)); evB.push(...types(B.hands[1].events)); evC.push(...types(C.hands[1].events));
  }
  check('mock XRFrame (fillPoses + fillJointRadii) and (getJointPose) give the same HandState as setSynthetic',
    maxJ < 1e-6 && maxO < 1e-6 && maxN < 1e-6 && maxV < 1e-5 && maxC < 1e-5 && mismatch === 0 && evA.join() === evB.join() && evA.join() === evC.join() &&
    B.hands[1].source === 'hand' && A.hands[1].source === 'synthetic',
    `max diffs: joints ${maxJ.toExponential(1)}, openness ${maxO.toExponential(1)}, normal ${maxN.toExponential(1)}, vel ${maxV.toExponential(1)}, colliders ${maxC.toExponential(1)}; state mismatches ${mismatch}; events [${evB.join(',')}]`);
  check('mock XR events include close, snap, pinch and loss', evB.includes('close') && evB.includes('snap') && evB.includes('pinchStart') && evB.includes('lost'));
  // handedness mapping: swap the sources' order
  const xr3 = makeMockXR({ fill: true, handedness: ['right', 'left'] }), D = new HandTracker();
  xr3.data[0] = makeHandPose({ handedness: 'right', curl: 1, wrist: [0.3, 1, -0.3] });
  xr3.data[1] = makeHandPose({ handedness: 'left', curl: 0, wrist: [-0.3, 1, -0.3] });
  for (let f = 0; f < 30; f++) D.update(xr3.frame, xr3.ref, DT, xr3.session);
  check('XR sources mapped by handedness (not order)', D.hands[1].hold && !D.hands[0].hold && D.hands[1].palm.x > 0 && D.hands[0].palm.x < 0,
    `right palm x ${f3(D.hands[1].palm.x)} hold ${D.hands[1].hold}, left palm x ${f3(D.hands[0].palm.x)} hold ${D.hands[0].hold}`);
  // a few NaN joints (occluded fingertips) are patched, many -> coast
  const xr4 = makeMockXR({ fill: true }), E = new HandTracker();
  const base = makeHandPose({ curl: 1, wrist: [0, 1, -0.3] });
  xr4.data[1] = base;
  for (let f = 0; f < 40; f++) E.update(xr4.frame, xr4.ref, DT, xr4.session);
  const part = { joints: Float32Array.from(base.joints), radii: base.radii };
  for (const k of [9, 14, 19, 24]) part.joints[k * 3] = NaN;
  xr4.data[1] = part;
  let ev4 = [];
  for (let f = 0; f < 40; f++) { E.update(xr4.frame, xr4.ref, DT, xr4.session); ev4.push(...types(E.hands[1].events)); }
  const bad = allFinite(E.hands[1]);
  check('4 missing fingertips: patched, still tracked and holding, no NaN', E.hands[1].tracked && E.hands[1].hold && ev4.length === 0 && bad.length === 0, `events [${ev4}], bad fields [${bad}]`);
}

// ---- 14. Controller fallback --------------------------------------------------------------------------
{
  const ref = {};
  const btn = [{ value: 0 }, { value: 0 }];
  const gq = [0, Math.sin(0.3), 0, Math.cos(0.3)]; // yawed 0.6 rad
  const src = { handedness: 'right', gripSpace: { id: 'grip' }, gamepad: { buttons: btn } };
  const frame = { getPose: (s, r) => (s === src.gripSpace && r === ref ? { transform: { position: { x: 0.2, y: 1.1, z: -0.3 }, orientation: { x: gq[0], y: gq[1], z: gq[2], w: gq[3] } } } : null) };
  const session = { inputSources: [src] };
  const tr = new HandTracker();
  const ev = [];
  const step = (n, sq) => { for (let i = 0; i < n; i++) { btn[1].value = typeof sq === 'function' ? sq(i) : sq; tr.update(frame, ref, DT, session); ev.push(...types(tr.hands[1].events)); } };
  step(20, 0);
  const st = tr.hands[1];
  const nExp = rot(gq, [-1, 0, 0]);
  const palmOk = Math.hypot(st.palm.x - 0.2, st.palm.y - 1.1, st.palm.z + 0.3) < 1e-4;
  const nErr = angleDeg(nExp, st.normal);
  step(40, 1);
  const held = st.hold, sStr = st.strength;
  step(12, (i) => Math.max(0, 1 - i / 4));
  check('controller fallback: palm = grip, normal = grip -X (right), squeeze = hold, quick release = snap, one 0.035 m collider',
    st.source === 'controller' && palmOk && nErr < 0.5 && held && sStr > 0.9 && ev.filter((e) => e === 'snap').length === 1 &&
    st.colliderCount === 1 && Math.abs(st.colliders[3] - 0.035) < 1e-6 && !st.pinch && !st.pointing,
    `normal err ${f3(nErr)}°, strength ${f3(sStr)}, events [${ev}]`);
  // a tracked hand wins over a controller of the same handedness
  const xr = makeMockXR({ fill: true });
  xr.data[1] = makeHandPose({ curl: 0, wrist: [0.1, 1, -0.3] });
  xr.session.inputSources.unshift({ handedness: 'right', gripSpace: {}, gamepad: { buttons: [] } });
  const tr2 = new HandTracker();
  for (let i = 0; i < 5; i++) tr2.update(xr.frame, xr.ref, DT, xr.session);
  check('tracked hand preferred over a controller of the same handedness', tr2.hands[1].source === 'hand');
  // X / Y or A / B (xr-standard buttons 4 / 5) -> one 'menu' event per press; the poke point is the front of the ball
  const mb = [{ value: 0 }, { value: 0 }, { value: 0 }, { value: 0 }, { pressed: false }, { pressed: false }];
  const msrc = { handedness: 'left', gripSpace: { id: 'grip' }, gamepad: { buttons: mb } };
  const mframe = { getPose: (s, r) => (s === msrc.gripSpace && r === ref ? { transform: { position: { x: -0.2, y: 1.1, z: -0.3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } } : null) };
  const msess = { inputSources: [msrc] };
  const tr3 = new HandTracker();
  const mev = [];
  const press = (n, b4, b5) => { for (let i = 0; i < n; i++) { mb[4].pressed = b4; mb[5].pressed = b5; tr3.update(mframe, ref, DT, msess); mev.push(...types(tr3.hands[0].events)); } };
  press(5, false, false); press(10, true, false); press(5, false, false); press(3, false, true); press(3, true, true); press(5, false, false);
  const L = tr3.hands[0], tip = L.indexTip;
  const tipD = Math.hypot(tip.x - (L.palm.x + L.forward.x * 0.035), tip.y - (L.palm.y + L.forward.y * 0.035), tip.z - (L.palm.z + L.forward.z * 0.035));
  check('controller: X / Y or A / B -> one menu event per press (no repeats while held); indexTip 3.5 cm ahead of the grip',
    mev.filter((e) => e === 'menu').length === 2 && tipD < 1e-6 && Math.abs(Math.hypot(tip.x + 0.2, tip.y - 1.1, tip.z + 0.3) - 0.035) < 1e-3,
    `events [${mev}], tip off ${f3(tipD * 1000)} mm`);
}

// ---- 14b. Where a hold may start (XR viewer pose): not with a hand resting low or behind you -----------------
{
  // head at 1.6 m looking straight ahead (-Z); a fist in front of the chest, and the same fist hanging at the side
  const sideTest = (palm, withHead = true) => {
    const xr = makeMockXR({ fill: true });
    if (withHead) xr.frame.getViewerPose = (r) => ({ transform: { position: { x: 0, y: 1.6, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }, emulatedPosition: false });
    const tr = new HandTracker(), ev = [];
    for (let f = 0; f < 50; f++) {
      xr.data[1] = makeHandPose({ handedness: 'right', curl: f < 10 ? 0 : 1, palm });
      tr.update(xr.frame, xr.ref, DT, xr.session);
      ev.push(...types(tr.hands[1].events));
    }
    return { hold: tr.hands[1].hold, ev };
  };
  const front = sideTest([0.15, 1.25, -0.35]), low = sideTest([0.25, 0.7, -0.05]), behind = sideTest([0.3, 1.4, 0.25]);
  const noHead = sideTest([0.25, 0.7, -0.05], false);
  check('XR: a fist in front of you holds; hanging 0.9 m below the head or beside / behind it does not start one; no viewer pose = no gate',
    front.hold && front.ev.filter((t) => t === 'close').length === 1 && !low.hold && low.ev.length === 0 && !behind.hold && behind.ev.length === 0 && noHead.hold,
    `front ${front.hold} [${front.ev}], low ${low.hold} [${low.ev}], behind ${behind.hold} [${behind.ev}], no head ${noHead.hold}`);
  // the gate never ends a hold: close in front, then lower the fist to the hip
  const xr = makeMockXR({ fill: true });
  xr.frame.getViewerPose = () => ({ transform: { position: { x: 0, y: 1.6, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } });
  const tr = new HandTracker(), ev = [];
  for (let f = 0; f < 90; f++) {
    const u = Math.min(1, Math.max(0, (f - 30) / 40));
    xr.data[1] = makeHandPose({ handedness: 'right', curl: f < 10 ? 0 : 1, palm: [0.15 + 0.1 * u, 1.25 - 0.55 * u, -0.35 + 0.3 * u] });
    tr.update(xr.frame, xr.ref, DT, xr.session);
    ev.push(...types(tr.hands[1].events));
  }
  check('XR: a hold started in front carries on when the fist is lowered to the hip', tr.hands[1].hold && ev.join() === 'close', `[${ev}]`);
  // the long hold grace is for XR dropouts: when the XR frames stop (the session ended) mid-dropout, the hand is lost
  // after the short grace, so no ghost hold lingers on the page
  const xr2 = makeMockXR({ fill: true }), tr2 = new HandTracker();
  xr2.data[1] = makeHandPose({ handedness: 'right', curl: 1, wrist: [0.1, 1.2, -0.3] });
  for (let f = 0; f < 40; f++) tr2.update(xr2.frame, xr2.ref, DT, xr2.session);
  xr2.data[1] = null;
  for (let f = 0; f < 7; f++) tr2.update(xr2.frame, xr2.ref, DT, xr2.session);   // 0.1 s XR dropout: still holding
  const midHold = tr2.hands[1].hold && tr2.hands[1].present;
  let lostAt = -1;
  for (let f = 0; f < 40; f++) { tr2.updateSynthetic(DT); if (!tr2.hands[1].present && lostAt < 0) lostAt = (f + 1) * DT; }
  check('XR frames stop mid-dropout (session over): lost after the short 0.18 s grace, not the 0.45 s hold grace',
    midHold && lostAt > 0 && 0.1 + lostAt < HAND_TUNING.LOST_GRACE + 0.03, `held through the XR dropout ${midHold}, lost ${f3(0.1 + lostAt)} s after the last data`);
}

// ---- 15. Degenerate input ------------------------------------------------------------------------------
{
  const tr = new HandTracker();
  const one = { joints: new Float32Array(75), radii: new Float32Array(25) };
  for (let k = 0; k < 25; k++) { one.joints[k * 3] = 0.1; one.joints[k * 3 + 1] = 1.2; one.joints[k * 3 + 2] = -0.3; }
  const ev = run(tr, 1, () => one, 1);
  const b1 = allFinite(tr.hands[1]);
  run(tr, 1, () => ({ joints: new Float32Array(75), radii: new Float32Array(25) }), 0.5); // all zeros
  const b2 = allFinite(tr.hands[1]);
  const nan = { joints: new Float32Array(75).fill(NaN), radii: new Float32Array(25).fill(NaN) };
  run(tr, 1, () => nan, 0.5);
  const b3 = allFinite(tr.hands[1]);
  run(tr, 1, () => ({ joints: new Float32Array(75).fill(1e9), radii: new Float32Array(25) }), 0.3);
  const b4 = allFinite(tr.hands[1]);
  run(tr, 1, () => ({ curl: 0.5, quat: [0, 0, 0, 0], wrist: [NaN, 1, 0] }), 0.3); // bad params
  const b5 = allFinite(tr.hands[1]);
  // accepted but collapsed: every joint on the wrist except the middle knuckle (zero-length bones,
  // zero palm cross product) -> the math itself must stay finite
  const col = { joints: new Float32Array(75), radii: new Float32Array(25).fill(0.01) };
  for (let k = 0; k < 25; k++) { col.joints[k * 3 + 1] = 1; }
  col.joints[33 + 2] = -0.09;
  const evc = run(tr, 1, () => col, 0.5);
  const b6 = allFinite(tr.hands[1]);
  const colOk = tr.hands[1].present && tr.hands[1].source === 'synthetic';
  const st = tr.hands[1];
  const nl = Math.hypot(st.normal.x, st.normal.y, st.normal.z), fl = Math.hypot(st.forward.x, st.forward.y, st.forward.z);
  void st;
  check('degenerate input (all joints at one point, zeros, NaN, 1e9, bad params): no NaN, unit vectors',
    b1.length + b2.length + b3.length + b4.length + b5.length + b6.length === 0 && Math.abs(nl - 1) < 1e-5 && Math.abs(fl - 1) < 1e-5 && colOk && ev.length === 0,
    `bad fields [${[b1, b2, b3, b4, b5, b6].map((b) => b.join('|')).join(' / ')}], events: one point [${types(ev)}] collapsed [${types(evc)}]`);
  // dt edge cases
  const tr2 = new HandTracker();
  for (const dt of [0, -1, NaN, 1e-6, 5, 1 / 72]) { tr2.setSynthetic(1, { curl: 0.3 }); tr2.update(null, null, dt, null); }
  check('dt = 0 / negative / NaN / huge: no NaN', allFinite(tr2.hands[1]).length === 0);
  check('makeHandState: fresh state is finite and not present', allFinite(makeHandState(0)).length === 0 && !makeHandState(1).present);
}

// ---- 16. Performance ----------------------------------------------------------------------------------
{
  const tr = new HandTracker();
  const xr = makeMockXR({ fill: true });
  const poses = [];
  for (let i = 0; i < 64; i++) poses.push([makeHandPose({ handedness: 'left', curl: (i % 16) / 16 }), makeHandPose({ handedness: 'right', curl: ((i + 5) % 16) / 16 })]);
  for (let i = 0; i < 500; i++) { xr.data[0] = poses[i % 64][0]; xr.data[1] = poses[i % 64][1]; tr.update(xr.frame, xr.ref, DT, xr.session); }
  const N = 5000, t0 = performance.now();
  for (let i = 0; i < N; i++) { xr.data[0] = poses[i % 64][0]; xr.data[1] = poses[i % 64][1]; tr.update(xr.frame, xr.ref, DT, xr.session); }
  const ms = (performance.now() - t0) / N;
  check('update() cost for two tracked hands < 0.1 ms (desktop CPU)', ms < 0.1, `${(ms * 1000).toFixed(1)} µs per frame`);
}

console.log(`\n${passes} passed, ${failures} failed`);
if (failures) process.exitCode = 1;
