// ORBHOLE — hands.js: WebXR hand tracking -> HandState + robust gestures.
// Pure math (no three.js) so it runs in plain Node (tools/hands-test.mjs).
//
// API
//   const tracker = new HandTracker();
//   tracker.hands                       [left, right] persistent HandState objects (the contract in CLAUDE.md),
//                                       mutated in place every update, never reallocated.
//   tracker.update(frame, refSpace, dt, session)
//                                       XR frame: reads (session || frame.session).inputSources. Tracked
//                                       hands use frame.fillPoses + frame.fillJointRadii (else
//                                       frame.getJointPose per joint); sources without .hand but with a
//                                       gripSpace use the controller fallback (grip pose + gamepad
//                                       trigger/squeeze, X/Y or A/B = 'menu'). Hands are mapped by
//                                       inputSource.handedness. frame.getViewerPose(refSpace), when there
//                                       is one, gates where a hand may START a hold (see START_*).
//   tracker.updateSynthetic(dt)         no XR this frame: synthetic hands are processed, the others are
//                                       treated as untracked (they fade out, emit 'lost' once).
//   tracker.clearFrame(dt)              alias of updateSynthetic (call one of them when there is no XR).
//   tracker.setSynthetic(i, x)          x = a pose from makeHandPose(), OR the params for makeHandPose,
//                                       OR null to stop. The pose is copied. A synthetic hand overrides
//                                       the XR data for that hand in update() too. Same gesture code.
//   tracker.reset()                     forget all state (hands untracked, no events).
//
//   makeHandPose({handedness, wrist:[x,y,z] | palm:[x,y,z], quat:[x,y,z,w], curl, spread, pinch, point,
//                 curls:[thumb,index,middle,ring,pinky], scale}, out?) -> {joints: Float32Array(75),
//                 radii: Float32Array(25)}. `pinch` may be a bool or 0..1. Writes into `out` if given
//                 (no allocation). Identity quat = palm facing down (-Y), fingers along -Z; the right
//                 hand has its thumb on -X, the left hand is mirrored.
//   makeHandState(index)                a fresh HandState (used by desktop.js too).
//   handFrameQuat(normal, forward, out) hand-frame quaternion (local -Z = forward, -Y = normal).
//   poseOpenness(joints, handedness)    raw (unfiltered) openness of a joint set, 0 fist .. 1 open.
//   HAND_TUNING                         the main gesture thresholds (read-only, for tests / debug UI).
//
// HandState fields beyond the core contract (all optional to use):
//   index, tracked (raw "had data this frame"; `present` stays true through brief dropouts of up to
//   LOST_GRACE s — LOST_GRACE_HOLD while holding — while the hand coasts), fingers Float32Array(4)
//   (index/middle/ring/pinky openness), pinchDist (m), holdTime (s), scale (wrist->middle knuckle, m).
// Events: 'close' when hold starts; 'release' whenever hold ends without a snap (slow open, pointing,
// blocked by the menu, tracking lost); 'snap' {power}; 'pinchStart' / 'pinchEnd' (pinchEnd is also sent
// when tracking is lost mid-pinch); 'lost' once when tracking is lost (after the dropout grace); 'menu'
// when a controller's X / Y or A / B button is pressed (the Menu opens / closes on it).
// Nothing ends a hold on a single frame of tracking: a snap is confirmed over a few samples (SNAP_CONFIRM_*)
// and a release needs the hand open for RELEASE_CONFIRM, so a 1-3 frame glitch to an open pose does nothing.
// `blocked` is owned by the Menu: when it is true at update time, hold ends and strength is forced to 0.

import { BONES, MAX_COLLIDERS, JOINT_NAMES } from './config.js';

// ---- Tunables -------------------------------------------------------------------------------
// Joint smoothing: one-euro style, cutoff rises with the (regression) joint speed.
const JOINT_MIN_CUTOFF = 3.0;   // Hz when still (kills tracking jitter)
const JOINT_BETA = 25;          // Hz added per m/s of joint speed (no lag when moving)
// Velocity: least-squares slope over recent raw samples (robust to irregular dt and repeated frames).
const HIST = 10;                // samples kept per hand
const VEL_WINDOW = 0.055;       // s of history used for joint/palm velocity (~4 samples at 72 Hz)
const VEL_MAX_AGE = 0.2;        // s: older samples are never used
const VEL_SMOOTH_TAU = 0.016;   // s, extra exponential smoothing of velocities
const JOINT_VEL_MAX = 8;        // m/s
const PALM_VEL_MAX = 6;         // m/s
const TELEPORT_DIST = 0.35;     // m wrist jump in one frame = new hand (reset history)
const MAX_PATCH = 8;            // joints that may be missing in a frame and get patched from the last one
const MIN_HAND_SCALE = 0.03;    // m wrist->middle knuckle; outside this range the frame is garbage
const MAX_HAND_SCALE = 0.3;
// Openness: per finger 0.6 × bend cue + 0.4 × distance cue, then a weighted mean and an adaptive filter.
const BEND_OPEN = 0.35, BEND_CLOSED = 3.0;   // rad, summed finger bend
const DIST_CLOSED = 0.55, DIST_OPEN = 1.25;  // |tip - palm| / handScale
const W_BEND = 0.6, W_DIST = 0.4;
const FINGER_W = [0.3, 0.3, 0.22, 0.18];     // index, middle, ring, pinky
const FINGER_TAU = 0.03;                     // s, per-finger openness smoothing
const OPEN_TAU_STILL = 0.07;                 // s, adaptive openness filter when the value is steady
const OPEN_TAU_FAST = 0.012;                 // s, ... when it changes fast (snap)
const OPEN_FAST_LO = 0.02, OPEN_FAST_HI = 0.12; // residual range that blends still -> fast
const OPEN_RATE_WINDOW = 0.06;               // s, regression window for openRate
const OPEN_RATE_MAX = 40;                    // 1/s clamp
const SPREAD_LO = 0.17, SPREAD_HI = 0.77;    // rad between index and pinky (palm plane) -> spread 0..1
const SPREAD_TAU = 0.05;
// Gestures.
const POINT_INDEX_ON = 0.75, POINT_OTHERS_ON = 0.45;   // pointing on
const POINT_INDEX_OFF = 0.62, POINT_OTHERS_OFF = 0.55; // pointing off (hysteresis)
const POINT_RELEASE_T = 0.12;  // s of pointing that ends a hold
// Hold band: a fist (≈0) and a claw (≈0.6) both start a hold; it ends above HOLD_OFF. The index finger must be
// curled too (HOLD_INDEX_MAX), so pointing, finger-gun and peace never hold; a relaxed cup (≈0.69) does not.
const HOLD_ON = 0.66, HOLD_OFF = 0.76, HOLD_INDEX_MAX = 0.72;
const SNAP_FROM = 0.62, SNAP_TO = 0.85, SNAP_WINDOW = 0.35, SNAP_MIN_HOLD = 0.12;
// Snap grace: hold survives openness > HOLD_OFF while the hand opens fast. openRate is d(openness)/dt;
// the openness curve is steepest mid-way (S-shaped in finger angle), where a deliberate ~1 s open already
// peaks near 2.5/s, so the grace needs a bit more than the original 2.5 to keep slow opens a gentle release.
// The rate used for every snap decision (and the snap power) is normalised by the travel left from the steady
// hold openness `baseO` to SNAP_TO: a ball carried in a loose claw (≈0.6) snaps as easily as one in a fist.
const SNAP_GRACE = 0.25;        // s max
const SNAP_GRACE_RATE = 4.2;    // 1/s to enter the grace (opens faster than ~0.5 s)
const SNAP_GRACE_KEEP = 1.2;    // 1/s: grace ends if the opening slows below this
const SNAP_DECIDE_T = 0.035;    // s after crossing HOLD_OFF to let the rate estimate settle (snap or release)
const SNAP_RATE_LO = 3, SNAP_RATE_HI = 12;  // peak openRate range mapped to rate01 for the snap power
const SNAP_TRAVEL_REF = 0.85;   // a fist's travel to SNAP_TO: rate × REF / max(MIN, SNAP_TO - baseO)
const SNAP_TRAVEL_MIN = 0.3;
// Confirmation: a snap first becomes pending; it fires once openness has stayed above HOLD_OFF for SNAP_CONFIRM_T
// (each sample counts its frame time: 3 frames at 72 Hz) over SNAP_CONFIRM_N distinct tracking samples, with 3 of
// 4 fingers > SNAP_FINGER_OPEN by then (the per-finger filter lags a frame or two). Falling back below HOLD_OFF
// cancels it silently (a 1-3 frame tracking glitch at 72 Hz), and the hold goes on. Costs ~1-2 frames of latency.
const SNAP_CONFIRM_T = 0.04, SNAP_CONFIRM_N = 2, SNAP_FINGER_OPEN = 0.7;
const SNAP_PENDING_MAX = 0.15;  // s a pending snap may wait for its fingers; then it is a plain release
const RELEASE_CONFIRM = 0.10;   // s openness must stay above HOLD_OFF before a (non-snap) release
const STRENGTH_UP = 4, STRENGTH_DOWN = 6;   // 1/s
// strength target = smoothstep(ZERO, FULL, openness): a fist pulls at 100%, a claw (≈0.6) at about 44%
const STRENGTH_FULL = 0.40, STRENGTH_ZERO = 0.76;
const FIST_ON = 0.25, FIST_OFF = 0.32;
const PINCH_ON = 0.018, PINCH_OFF = 0.032;  // m, thumb tip - index tip
const PINCH_CONFIRM = 0.07;  // s the tips must stay together before a pinch starts: a closing fist passes
                             // through a thumb-index touch a frame or two before hold (which cancels it)
// Where a hold may START (XR only: needs the viewer pose). A loosely curled hand resting at your side or hanging
// down must not become a black hole that pulls the whole box. Ongoing holds are never ended by this.
const START_CONE_COS = 0.3;     // palm within ~72° of the gaze (a hand at the edge of view still works)
const START_BELOW_MAX = 0.8;    // m: palm no lower than this below the eyes
const START_DIST_MAX = 1.1;     // m: palm no further than this from the eyes
// Tracking loss.
const LOST_GRACE = 0.18;        // s a hand may vanish (occlusion, blur) and coast before it is 'lost'
const LOST_GRACE_HOLD = 0.45;   // s while holding: Quest often loses an occluded fist for 0.2-0.5 s
const COAST_TAU = 0.05;         // s, velocity decay while coasting
const COAST_MAX = 0.05;         // m the palm may glide during a dropout; then the hand freezes (the ball stays put)
const PRESENCE_IN = 0.15, PRESENCE_OUT = 0.25; // s fades
// Colliders.
const COLLIDER_PAD = 0.003;
const PALM_COLLIDER_R = 0.022;
const PALM_INSET = 0.004;       // m palm spheres sit slightly toward the palm side
const PALM_SPHERES = [6, 0.68, 11, 0.68, 16, 0.68, 21, 0.68, 11, 0.3]; // [knuckle joint, t wrist->knuckle]
const CONTROLLER_R = 0.035;
const CONTROLLER_TIP = 0.035;   // m: a controller's poke point is this far ahead of the grip (front of the drawn ball)
const PALM_T = 0.55;            // palm = mix(wrist, middle knuckle, PALM_T)

export const HAND_TUNING = Object.freeze({
  HOLD_ON, HOLD_OFF, HOLD_INDEX_MAX, SNAP_FROM, SNAP_TO, SNAP_WINDOW, SNAP_MIN_HOLD, SNAP_GRACE,
  SNAP_GRACE_RATE, SNAP_CONFIRM_T, RELEASE_CONFIRM, PINCH_ON, PINCH_OFF, LOST_GRACE, LOST_GRACE_HOLD, PRESENCE_OUT,
  FIST_ON, STRENGTH_UP, STRENGTH_DOWN, STRENGTH_FULL, STRENGTH_ZERO, POINT_INDEX_ON, POINT_OTHERS_ON, CONTROLLER_R,
  CONTROLLER_TIP, PALM_COLLIDER_R, COLLIDER_PAD, START_CONE_COS, START_BELOW_MAX, START_DIST_MAX,
});

// ---- Small math helpers (no allocation) ----------------------------------------------------
const TAU = Math.PI * 2;
function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function smoothstep(e0, e1, x) { const t = clamp01((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); }
function num(v, d) { return typeof v === 'number' && Number.isFinite(v) ? v : d; }
function sanitizeDt(dt) { return dt > 0 && dt < 1 ? dt : (dt >= 1 ? 1 / 30 : 1 / 72); }

// Rotate (vx,vy,vz) by unit quaternion q, write to out[o..o+2].
function qrot(qx, qy, qz, qw, vx, vy, vz, out, o) {
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  out[o] = vx + qw * tx + (qy * tz - qz * ty);
  out[o + 1] = vy + qw * ty + (qz * tx - qx * tz);
  out[o + 2] = vz + qw * tz + (qx * ty - qy * tx);
}

// Quaternion of the hand frame: local -Z = forward, local -Y = normal, X = Y x Z.
// normal/forward must be unit and orthogonal. out = {x,y,z,w}.
export function handFrameQuat(n, f, out) {
  const Xx = n.y * f.z - n.z * f.y, Xy = n.z * f.x - n.x * f.z, Xz = n.x * f.y - n.y * f.x;
  const m11 = Xx, m12 = -n.x, m13 = -f.x;
  const m21 = Xy, m22 = -n.y, m23 = -f.y;
  const m31 = Xz, m32 = -n.z, m33 = -f.z;
  const tr = m11 + m22 + m33;
  let x, y, z, w;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    w = 0.25 / s; x = (m32 - m23) * s; y = (m13 - m31) * s; z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    w = (m32 - m23) / s; x = 0.25 * s; y = (m12 + m21) / s; z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    w = (m13 - m31) / s; x = (m12 + m21) / s; y = 0.25 * s; z = (m23 + m32) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
    w = (m21 - m12) / s; x = (m13 + m31) / s; y = (m23 + m32) / s; z = 0.25 * s;
  }
  const l = Math.sqrt(x * x + y * y + z * z + w * w);
  if (l > 1e-9 && Number.isFinite(l)) { out.x = x / l; out.y = y / l; out.z = z / l; out.w = w / l; }
  else { out.x = 0; out.y = 0; out.z = 0; out.w = 1; }
  return out;
}

// ---- Canonical hand skeleton (right hand, local frame, metres) ------------------------------
// Local frame: wrist at origin, fingers along -Z, back of the hand +Y (palm faces -Y), thumb on -X.
const MC_BASE = [[-0.011, 0.004, -0.026], [0.0, 0.006, -0.028], [0.010, 0.004, -0.026], [0.019, 0.001, -0.023]];
// Knuckles (phalanx-proximal joints). Index and pinky at y = 0 so the palm normal is exactly -Y.
const KNUCKLE = [[-0.022, 0.0, -0.088], [0.0, 0.003, -0.095], [0.019, 0.002, -0.090], [0.036, 0.0, -0.080]];
const PHAL = [[0.038, 0.023, 0.018], [0.042, 0.025, 0.019], [0.039, 0.024, 0.019], [0.031, 0.018, 0.017]];
const YAW0 = [-0.05, 0.0, 0.05, 0.12];      // rad finger splay at spread 0 (+ = toward the pinky side)
const YAWS = [-0.25, 0.03, 0.15, 0.35];     // rad added at spread 1
const FLEX = [1.45, 1.75, 1.15];            // rad MCP, PIP, DIP flexion at curl 1 (fist)
const PINCH_FLEX = [0.75, 0.8, 0.35];       // index flexion for the pinch pose
const PINCH_OFFSET = [-0.0055, -0.0045, 0.003]; // thumb tip relative to index tip in a pinch
const THUMB_BASE = [-0.024, -0.014, -0.030];
const THUMB_LEN = [0.045, 0.033, 0.027];
const THUMB_OPEN = [[-0.55, -0.30, -0.78], [-0.38, -0.18, -0.90], [-0.26, -0.12, -0.95]]; // + spread * THUMB_SPREAD on x
const THUMB_SPREAD = [-0.2, -0.2, -0.15];
const THUMB_FIST = [[-0.30, -0.62, -0.72], [0.62, -0.55, -0.56], [0.92, -0.12, -0.30]];
const THUMB_MC_HINT = [-1.0, -0.2, 0.15];   // pinch IK: metacarpal leans outward
const THUMB_BEND_HINT = [-0.7, -0.5, 0.1];  // pinch IK: the thumb's middle joint bulges outward
const DEFAULT_RADII = new Float32Array([
  0.021,
  0.019, 0.012, 0.010, 0.0085,
  0.021, 0.011, 0.009, 0.008, 0.007,
  0.021, 0.011, 0.009, 0.0085, 0.007,
  0.019, 0.010, 0.0085, 0.008, 0.0065,
  0.017, 0.0085, 0.0075, 0.007, 0.006,
]);

const _L = new Float64Array(75); // scratch local joints
const _v = new Float64Array(3);
const _ang = new Float64Array(3);
const _td = [new Float64Array(3), new Float64Array(3), new Float64Array(3)]; // thumb bone directions

function setL(k, x, y, z) { _L[k * 3] = x; _L[k * 3 + 1] = y; _L[k * 3 + 2] = z; }
function norm3(x, y, z, out) {
  const l = Math.sqrt(x * x + y * y + z * z) || 1;
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
}

function buildFinger(f, c, spread, pinchAmt) {
  const jb = 5 + f * 5;
  const mb = MC_BASE[f], kn = KNUCKLE[f], ph = PHAL[f];
  setL(jb, mb[0], mb[1], mb[2]);
  setL(jb + 1, kn[0], kn[1], kn[2]);
  let a1 = FLEX[0] * c, a2 = FLEX[1] * c, a3 = FLEX[2] * c;
  if (f === 0 && pinchAmt > 0) {
    a1 += (PINCH_FLEX[0] - a1) * pinchAmt; a2 += (PINCH_FLEX[1] - a2) * pinchAmt; a3 += (PINCH_FLEX[2] - a3) * pinchAmt;
  }
  const cEff = Math.max(c, f === 0 ? pinchAmt * 0.45 : 0);
  const psi = (YAW0[f] + YAWS[f] * spread) * (1 - 0.6 * cEff); // fingers converge as they curl
  const sp = Math.sin(psi), cp = Math.cos(psi);
  let x = kn[0], y = kn[1], z = kn[2], th = 0;
  _ang[0] = a1; _ang[1] = a2; _ang[2] = a3;
  for (let k = 0; k < 3; k++) {
    th += _ang[k];
    const ct = Math.cos(th), st = Math.sin(th);
    // base direction (sin psi, 0, -cos psi) flexed toward the palm (-Y)
    x += ph[k] * sp * ct; y += -ph[k] * st; z += -ph[k] * cp * ct;
    setL(jb + 2 + k, x, y, z);
  }
}

function buildThumb(c, spread, pinchAmt) {
  const d = _td;
  for (let b = 0; b < 3; b++) {
    const o = THUMB_OPEN[b], fz = THUMB_FIST[b];
    const ox = o[0] + THUMB_SPREAD[b] * spread;
    norm3(ox + (fz[0] - ox) * c, o[1] + (fz[1] - o[1]) * c, o[2] + (fz[2] - o[2]) * c, d[b]);
  }
  const B = THUMB_BASE, L0 = THUMB_LEN[0], L1 = THUMB_LEN[1], L2 = THUMB_LEN[2];
  setL(1, B[0], B[1], B[2]);
  let p1x = B[0] + d[0][0] * L0, p1y = B[1] + d[0][1] * L0, p1z = B[2] + d[0][2] * L0;
  let p2x = p1x + d[1][0] * L1, p2y = p1y + d[1][1] * L1, p2z = p1z + d[1][2] * L1;
  let tx = p2x + d[2][0] * L2, ty = p2y + d[2][1] * L2, tz = p2z + d[2][2] * L2;
  if (pinchAmt > 0) {
    // Target: the index tip (already built) plus a pad offset, blended from the natural thumb tip.
    const gx = _L[27] + PINCH_OFFSET[0], gy = _L[28] + PINCH_OFFSET[1], gz = _L[29] + PINCH_OFFSET[2];
    const Tx = tx + (gx - tx) * pinchAmt, Ty = ty + (gy - ty) * pinchAmt, Tz = tz + (gz - tz) * pinchAmt;
    const toX = Tx - B[0], toY = Ty - B[1], toZ = Tz - B[2];
    const toL = Math.sqrt(toX * toX + toY * toY + toZ * toZ) || 1;
    // Metacarpal aims at the target leaning outward; lean less if the rest cannot reach.
    for (let attempt = 0; attempt < 4; attempt++) {
      const lean = 0.35 - attempt * 0.12;
      norm3(toX / toL + THUMB_MC_HINT[0] * lean, toY / toL + THUMB_MC_HINT[1] * lean, toZ / toL + THUMB_MC_HINT[2] * lean, _v);
      p1x = B[0] + _v[0] * L0; p1y = B[1] + _v[1] * L0; p1z = B[2] + _v[2] * L0;
      const ex = Tx - p1x, ey = Ty - p1y, ez = Tz - p1z;
      const el = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (el < L1 + L2 - 1e-4 || attempt === 3) {
        const dd = Math.min(Math.max(el, Math.abs(L1 - L2) + 1e-4), L1 + L2 - 1e-5);
        const ax = ex / (el || 1), ay = ey / (el || 1), az = ez / (el || 1);
        const cosA = Math.max(-1, Math.min(1, (L1 * L1 + dd * dd - L2 * L2) / (2 * L1 * dd)));
        const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
        // bend direction: hint orthogonalised against the reach axis
        let hx = THUMB_BEND_HINT[0], hy = THUMB_BEND_HINT[1], hz = THUMB_BEND_HINT[2];
        const hd = hx * ax + hy * ay + hz * az; hx -= ax * hd; hy -= ay * hd; hz -= az * hd;
        norm3(hx, hy, hz, _v);
        p2x = p1x + (ax * cosA + _v[0] * sinA) * L1; p2y = p1y + (ay * cosA + _v[1] * sinA) * L1; p2z = p1z + (az * cosA + _v[2] * sinA) * L1;
        tx = p1x + ax * dd; ty = p1y + ay * dd; tz = p1z + az * dd;
        break;
      }
    }
  }
  setL(2, p1x, p1y, p1z); setL(3, p2x, p2y, p2z); setL(4, tx, ty, tz);
}

/** Synthetic hand skeleton (tests + desktop debug). See the API notes at the top of the file. */
export function makeHandPose(p = {}, out = null) {
  const left = p.handedness === 'left';
  let qx = 0, qy = 0, qz = 0, qw = 1;
  const q = p.quat;
  if (q) {
    qx = num(q[0], 0); qy = num(q[1], 0); qz = num(q[2], 0); qw = num(q[3], 1);
    const ql = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (ql > 1e-9) { qx /= ql; qy /= ql; qz /= ql; qw /= ql; } else { qx = qy = qz = 0; qw = 1; }
  }
  const curl = clamp01(num(p.curl, 0)), spread = clamp01(num(p.spread, 0.3));
  const pinchAmt = p.pinch === true ? 1 : clamp01(num(p.pinch, 0));
  const scale = Math.max(0.3, Math.min(2, num(p.scale, 1)));
  let cT = curl, cI = curl, cM = curl, cR = curl, cP = curl;
  if (p.point) { cI = 0; cM = cR = cP = 1; cT = Math.max(curl, 0.75); }
  const cs = p.curls;
  if (cs) {
    cT = clamp01(num(cs[0], cT)); cI = clamp01(num(cs[1], cI)); cM = clamp01(num(cs[2], cM));
    cR = clamp01(num(cs[3], cR)); cP = clamp01(num(cs[4], cP));
  }
  setL(0, 0, 0, 0);
  buildFinger(0, cI, spread, pinchAmt);
  buildFinger(1, cM, spread, 0);
  buildFinger(2, cR, spread, 0);
  buildFinger(3, cP, spread, 0);
  buildThumb(cT, spread, pinchAmt);

  if (!out) out = { joints: new Float32Array(75), radii: new Float32Array(25) };
  const jo = out.joints, ro = out.radii;
  const mir = left ? -1 : 1;
  let wx, wy, wz;
  if (p.palm) {
    // place the palm centre (mix(wrist, middle knuckle, PALM_T)) at p.palm
    qrot(qx, qy, qz, qw, mir * _L[33] * PALM_T * scale, _L[34] * PALM_T * scale, _L[35] * PALM_T * scale, _v, 0);
    wx = num(p.palm[0], 0) - _v[0]; wy = num(p.palm[1], 0) - _v[1]; wz = num(p.palm[2], 0) - _v[2];
  } else {
    const w = p.wrist || [0, 1.2, -0.3];
    wx = num(w[0], 0); wy = num(w[1], 0); wz = num(w[2], 0);
  }
  for (let k = 0; k < 25; k++) {
    const o = k * 3;
    qrot(qx, qy, qz, qw, mir * _L[o] * scale, _L[o + 1] * scale, _L[o + 2] * scale, _v, 0);
    jo[o] = wx + _v[0]; jo[o + 1] = wy + _v[1]; jo[o + 2] = wz + _v[2];
    ro[k] = DEFAULT_RADII[k] * scale;
  }
  return out;
}

/** A fresh HandState (the CLAUDE.md contract + the additions listed at the top). */
export function makeHandState(index) {
  const st = {
    index,
    present: false,
    tracked: false,
    source: 'none',
    handedness: index === 0 ? 'left' : 'right',
    presence: 0,
    joints: new Float32Array(75),
    radii: new Float32Array(25),
    jointVel: new Float32Array(75),
    palm: { x: 0, y: 0, z: 0 },
    normal: { x: 0, y: -1, z: 0 },
    forward: { x: 0, y: 0, z: -1 },
    quat: { x: 0, y: 0, z: 0, w: 1 },
    vel: { x: 0, y: 0, z: 0 },
    openness: 1,
    openRate: 0,
    spread: 0,
    hold: false,
    strength: 0,
    fist: false,
    pointing: false,
    pinch: false,
    pinchPos: { x: 0, y: 0, z: 0 },
    pinchDist: 0.1,
    indexTip: { x: 0, y: 0, z: 0 },
    indexTipVel: { x: 0, y: 0, z: 0 },
    colliders: new Float32Array(MAX_COLLIDERS * 7),
    colliderCount: 0,
    blocked: false,
    events: [],
    fingers: new Float32Array([1, 1, 1, 1]),
    holdTime: 0,
    scale: 0.095,
  };
  // Sensible resting joints (an open hand near the default blob) so readers never see zeros.
  const pose = makeHandPose({ handedness: st.handedness, palm: [index === 0 ? -0.2 : 0.2, 1.0, -0.25], curl: 0.2 });
  st.joints.set(pose.joints); st.radii.set(pose.radii);
  st.palm.x = index === 0 ? -0.2 : 0.2; st.palm.y = 1.0; st.palm.z = -0.25;
  st.indexTip.x = st.joints[27]; st.indexTip.y = st.joints[28]; st.indexTip.z = st.joints[29];
  st.pinchPos.x = st.palm.x; st.pinchPos.y = st.palm.y; st.pinchPos.z = st.palm.z;
  return st;
}

// ---- Measurements ---------------------------------------------------------------------------
// Per-finger openness, overall raw openness, spread and pinch distance from a joint set.
// n = palm normal (unit) used for the spread projection.
function measureHand(j, n, m) {
  const wx = j[0], wy = j[1], wz = j[2];
  const mx = j[33] - wx, my = j[34] - wy, mz = j[35] - wz;
  let scale = Math.sqrt(mx * mx + my * my + mz * mz);
  if (!(scale > 1e-4)) scale = 1e-4;
  m.scale = scale;
  const px = wx + mx * PALM_T, py = wy + my * PALM_T, pz = wz + mz * PALM_T;
  let open = 0;
  for (let f = 0; f < 4; f++) {
    const b = (5 + f * 5) * 3;
    let ax = j[b + 3] - j[b], ay = j[b + 4] - j[b + 1], az = j[b + 5] - j[b + 2];
    let bend = 0;
    for (let k = 1; k < 4; k++) {
      const o = b + k * 3;
      const bx = j[o + 3] - j[o], by = j[o + 4] - j[o + 1], bz = j[o + 5] - j[o + 2];
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
      bend += Math.atan2(Math.sqrt(cx * cx + cy * cy + cz * cz), ax * bx + ay * by + az * bz);
      ax = bx; ay = by; az = bz;
    }
    const t = b + 12;
    const dx = j[t] - px, dy = j[t + 1] - py, dz = j[t + 2] - pz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / scale;
    const v = W_BEND * (1 - smoothstep(BEND_OPEN, BEND_CLOSED, bend)) + W_DIST * smoothstep(DIST_CLOSED, DIST_OPEN, d);
    m.open[f] = v;
    open += FINGER_W[f] * v;
  }
  m.openness = open;
  // spread: angle between index (knuckle->tip) and pinky (knuckle->tip) in the palm plane
  let ax = j[27] - j[18], ay = j[28] - j[19], az = j[29] - j[20];
  let bx = j[72] - j[63], by = j[73] - j[64], bz = j[74] - j[65];
  let d = ax * n.x + ay * n.y + az * n.z; ax -= n.x * d; ay -= n.y * d; az -= n.z * d;
  d = bx * n.x + by * n.y + bz * n.z; bx -= n.x * d; by -= n.y * d; bz -= n.z * d;
  const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
  const ang = Math.atan2(Math.sqrt(cx * cx + cy * cy + cz * cz), ax * bx + ay * by + az * bz);
  m.spread = clamp01((ang - SPREAD_LO) / (SPREAD_HI - SPREAD_LO));
  const qx = j[12] - j[27], qy = j[13] - j[28], qz = j[14] - j[29];
  m.pinchDist = Math.sqrt(qx * qx + qy * qy + qz * qz);
}

const _pm = { scale: 0, open: new Float32Array(4), openness: 0, spread: 0, pinchDist: 0 };
const _pn = { x: 0, y: -1, z: 0 };
/** Raw openness (0 fist .. 1 open) of a joint set, no filtering. For tests and tooling. */
export function poseOpenness(j, handedness = 'right') {
  const ax = j[18] - j[0], ay = j[19] - j[1], az = j[20] - j[2];
  const bx = j[63] - j[0], by = j[64] - j[1], bz = j[65] - j[2];
  let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
  if (handedness === 'left') { nx = -nx; ny = -ny; nz = -nz; }
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (l > 1e-9) { _pn.x = nx / l; _pn.y = ny / l; _pn.z = nz / l; }
  measureHand(j, _pn, _pm);
  return _pm.openness;
}

// ---- Per-hand engine: filters, history, gestures --------------------------------------------
class HandEngine {
  constructor(st) {
    this.st = st;
    this.left = st.handedness === 'left';
    this.time = 0;
    this.dt = 1 / 72;
    this.hT = new Float64Array(HIST);
    this.hJ = new Float32Array(HIST * 75);
    this.hO = new Float32Array(HIST);
    this.hN = 0;
    this.hHead = 0;
    this.sel = new Int32Array(HIST);
    this.w = new Float64Array(HIST);
    this.velRaw = new Float32Array(75);
    this.raw = new Float32Array(75);     // validated raw joints of this frame
    this.lastRaw = new Float32Array(75);
    this.bad = new Uint8Array(25);
    this.hasRaw = false;
    this.m = { scale: 0.095, open: new Float32Array(4), openness: 1, spread: 0, pinchDist: 0.1 };
    this.q = { x: 0, y: 0, z: 0, w: 1 };
    this.lastTrackedT = -1e9;
    this.lostSent = true;
    this.holdT = 0;
    this.graceT = -1;
    this.lastBelowT = -1e9;
    this.baseO = 0;                 // steady openness while holding (snap rates are normalised by SNAP_TO - baseO)
    this.peakRate = 0;
    this.peakSpread = 0;
    this.rawSpread = 0;
    this.sameRun = 0;
    this.deciding = false;
    this.aboveT = 0;                // s openness has stayed above HOLD_OFF during a hold (its first frame included)
    this.aboveN = 0;                // ... over this many distinct samples
    this.relOnly = false;           // this opening can only end in a release (not a snap)
    this.pend = false;              // a snap waits for confirmation
    this.pendT = 0;                 // s a snap has been pending
    this.pendOpen = false;          // its fingers were open on the last sample
    this.coastD = 0;                // m the palm has glided in the current dropout
    this.shortGrace = false;        // XR frames stopped (session over) during this dropout: no long hold grace
    this.view = null;               // HandTracker's viewer-pose gate {ok, x, y, z, fx, fy, fz}
    this.ctlMenu = false;           // a controller menu button (X / Y or A / B) is down
    this.pointT = 0;
    this.pinchT = 0;                // s the fingertips have been together (pinch debounce)
    this.controller = false;
    // controller fallback scratch
    this.pp = { handedness: st.handedness, palm: [0, 0, 0], quat: [0, 0, 0, 1], curl: 0, spread: 0.4 };
    this.pose = { joints: new Float32Array(75), radii: new Float32Array(25) };
    this.cn = { x: 0, y: 0, z: 0 };
    this.cf = { x: 0, y: 0, z: 0 };
    this.cq = { x: 0, y: 0, z: 0, w: 1 };
  }

  begin(dt) {
    this.dt = dt;
    this.time += dt;
    this.st.events.length = 0;
  }

  reset() {
    const st = this.st;
    this.hN = 0; this.hasRaw = false; this.lostSent = true; this.graceT = -1; this.holdT = 0; this.pinchT = 0;
    this.deciding = false; this.aboveT = 0; this.relOnly = false; this.pend = false; this.pendOpen = false;
    this.baseO = 0; this.coastD = 0; this.ctlMenu = false; this.shortGrace = false;
    st.present = false; st.tracked = false; st.source = 'none'; st.presence = 0;
    st.hold = false; st.strength = 0; st.pinch = false; st.pointing = false; st.fist = false;
    st.colliderCount = 0; st.events.length = 0; st.holdTime = 0;
    st.vel.x = st.vel.y = st.vel.z = 0; st.jointVel.fill(0); st.openRate = 0;
  }

  // Feed one frame of joints (75 floats, NaN = missing) + radii. Returns false if unusable.
  feedJoints(src, radii, source, openOverride) {
    const st = this.st, dt = this.dt, raw = this.raw, bad = this.bad;
    // 1. validate (and patch a few missing joints from the last frame, moved with the wrist)
    let nBad = 0;
    for (let k = 0; k < 25; k++) {
      const x = src[k * 3], y = src[k * 3 + 1], z = src[k * 3 + 2];
      const ok = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) &&
        Math.abs(x) < 1e4 && Math.abs(y) < 1e4 && Math.abs(z) < 1e4;
      bad[k] = ok ? 0 : 1;
      if (ok) { raw[k * 3] = x; raw[k * 3 + 1] = y; raw[k * 3 + 2] = z; } else nBad++;
    }
    if (nBad > 0) {
      if (nBad > MAX_PATCH || !this.hasRaw || !st.present || bad[0] || bad[6] || bad[11] || bad[21]) {
        this.feedMissing();
        return false;
      }
      const dx = raw[0] - this.lastRaw[0], dy = raw[1] - this.lastRaw[1], dz = raw[2] - this.lastRaw[2];
      for (let k = 0; k < 25; k++) {
        if (!bad[k]) continue;
        raw[k * 3] = this.lastRaw[k * 3] + dx; raw[k * 3 + 1] = this.lastRaw[k * 3 + 1] + dy; raw[k * 3 + 2] = this.lastRaw[k * 3 + 2] + dz;
      }
    }
    {
      const sx = raw[33] - raw[0], sy = raw[34] - raw[1], sz = raw[35] - raw[2];
      const s2 = sx * sx + sy * sy + sz * sz;
      if (!(s2 > MIN_HAND_SCALE * MIN_HAND_SCALE && s2 < MAX_HAND_SCALE * MAX_HAND_SCALE)) { this.feedMissing(); return false; }
    }
    // 2. (re)acquisition: new source, first frame, or a teleport -> restart filters and history
    let fresh = !st.present || !this.hasRaw || st.source !== source;
    if (!fresh) {
      const dx = raw[0] - this.lastRaw[0], dy = raw[1] - this.lastRaw[1], dz = raw[2] - this.lastRaw[2];
      if (dx * dx + dy * dy + dz * dz > TELEPORT_DIST * TELEPORT_DIST) fresh = true;
    }
    if (fresh && st.present && st.source !== source) this.endHold(false); // source switched mid-hold
    // A frame identical to the last one is usually a repeated sample (tracking at 60 Hz, rendering at
    // 72 Hz): it carries no new timing information, so it is not added to the velocity history. Only
    // the first repeat in a row is skipped: a longer run means the hand really is still.
    let same = !fresh;
    if (same) { for (let k = 0; k < 75; k++) if (raw[k] !== this.lastRaw[k]) { same = false; break; } }
    this.sameRun = same ? this.sameRun + 1 : 0;
    const dup = this.sameRun === 1;
    this.lastRaw.set(raw);
    this.hasRaw = true;
    this.controller = source === 'controller';
    if (fresh) this.hN = 0;
    // 3. history + velocity regression on raw joints
    if (!dup) {
      this.hHead = (this.hHead + 1) % HIST;
      this.hT[this.hHead] = this.time;
      this.hJ.set(raw, this.hHead * 75);
      if (this.hN < HIST) this.hN++;
    }
    const vr = this.velRaw;
    const cnt = dup ? 0 : this.weights(VEL_WINDOW);
    if (cnt >= 2) {
      const sel = this.sel, w = this.w, hJ = this.hJ;
      for (let c = 0; c < 75; c++) {
        let s = 0;
        for (let i = 0; i < cnt; i++) s += w[i] * hJ[sel[i] * 75 + c];
        vr[c] = s;
      }
    } else if (fresh) vr.fill(0);
    // 4. joint smoothing (one-euro: cutoff from the joint speed)
    const j = st.joints, jv = st.jointVel;
    if (fresh) { j.set(raw); jv.fill(0); }
    else {
      for (let k = 0; k < 25; k++) {
        const o = k * 3;
        const sp = Math.sqrt(vr[o] * vr[o] + vr[o + 1] * vr[o + 1] + vr[o + 2] * vr[o + 2]);
        const a = 1 - Math.exp(-TAU * (JOINT_MIN_CUTOFF + JOINT_BETA * sp) * dt);
        j[o] += (raw[o] - j[o]) * a; j[o + 1] += (raw[o + 1] - j[o + 1]) * a; j[o + 2] += (raw[o + 2] - j[o + 2]) * a;
      }
      const av = 1 - Math.exp(-dt / VEL_SMOOTH_TAU);
      for (let k = 0; k < 25; k++) {
        const o = k * 3;
        let x = jv[o] + (vr[o] - jv[o]) * av, y = jv[o + 1] + (vr[o + 1] - jv[o + 1]) * av, z = jv[o + 2] + (vr[o + 2] - jv[o + 2]) * av;
        const s2 = x * x + y * y + z * z;
        if (s2 > JOINT_VEL_MAX * JOINT_VEL_MAX) { const s = JOINT_VEL_MAX / Math.sqrt(s2); x *= s; y *= s; z *= s; }
        jv[o] = x; jv[o + 1] = y; jv[o + 2] = z;
      }
    }
    // palm velocity: palm = mix(wrist, middle knuckle) so its slope is the same mix of slopes
    {
      const v = st.vel;
      let x = vr[0] + (vr[33] - vr[0]) * PALM_T, y = vr[1] + (vr[34] - vr[1]) * PALM_T, z = vr[2] + (vr[35] - vr[2]) * PALM_T;
      if (fresh) { x = 0; y = 0; z = 0; v.x = v.y = v.z = 0; }
      const av = 1 - Math.exp(-dt / VEL_SMOOTH_TAU);
      x = v.x + (x - v.x) * av; y = v.y + (y - v.y) * av; z = v.z + (z - v.z) * av;
      const s2 = x * x + y * y + z * z;
      if (s2 > PALM_VEL_MAX * PALM_VEL_MAX) { const s = PALM_VEL_MAX / Math.sqrt(s2); x *= s; y *= s; z *= s; }
      v.x = x; v.y = y; v.z = z;
    }
    // 5. hand frame + measurements
    this.frame();
    const m = this.m;
    measureHand(j, st.normal, m);
    st.scale = m.scale;
    // 6. radii (the runtime's, else the canonical table scaled to this hand)
    const rs = Math.max(0.6, Math.min(1.6, m.scale / 0.095));
    for (let k = 0; k < 25; k++) {
      const r = radii ? radii[k] : NaN;
      st.radii[k] = r > 0.001 && r < 0.05 ? r : DEFAULT_RADII[k] * rs;
    }
    // 7. openness: adaptive exponential filter (steady when still, instant when snapping)
    const rawOpen = openOverride >= 0 ? clamp01(openOverride) : clamp01(m.openness);
    const fo = st.fingers;
    if (fresh) {
      st.openness = rawOpen;
      for (let f = 0; f < 4; f++) fo[f] = openOverride >= 0 ? rawOpen : m.open[f];
      st.spread = m.spread;
    } else {
      const r = Math.abs(rawOpen - st.openness);
      const tau = OPEN_TAU_STILL + (OPEN_TAU_FAST - OPEN_TAU_STILL) * smoothstep(OPEN_FAST_LO, OPEN_FAST_HI, r);
      st.openness += (rawOpen - st.openness) * (1 - Math.exp(-dt / tau));
      const af = 1 - Math.exp(-dt / FINGER_TAU);
      for (let f = 0; f < 4; f++) fo[f] += ((openOverride >= 0 ? rawOpen : m.open[f]) - fo[f]) * af;
      st.spread += (m.spread - st.spread) * (1 - Math.exp(-dt / SPREAD_TAU));
    }
    if (!dup) {
      this.hO[this.hHead] = st.openness;
      const oc = this.weights(OPEN_RATE_WINDOW);
      let rate = 0;
      if (oc >= 2) { for (let i = 0; i < oc; i++) rate += this.w[i] * this.hO[this.sel[i]]; }
      st.openRate = Math.max(-OPEN_RATE_MAX, Math.min(OPEN_RATE_MAX, rate));
    }

    this.rawSpread = m.spread;
    st.pinchDist = m.pinchDist;
    // 8. gestures, derived points, colliders
    st.present = true;
    st.tracked = true;
    st.source = source;
    this.lostSent = false;
    this.lastTrackedT = this.time;
    this.coastD = 0;
    this.shortGrace = false;
    this.gestures(dt, fresh, dup);
    this.derive();
    st.presence = Math.min(1, st.presence + dt / PRESENCE_IN);
    return true;
  }

  // Controller fallback: grip pose (position + orientation quaternion) and squeeze 0..1.
  feedController(px, py, pz, qx, qy, qz, qw, squeeze) {
    if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz) && Number.isFinite(qx) && Number.isFinite(qy) &&
      Number.isFinite(qz) && Number.isFinite(qw) && Number.isFinite(squeeze))) { this.feedMissing(); return false; }
    const ql = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (!(ql > 1e-6)) { this.feedMissing(); return false; }
    qx /= ql; qy /= ql; qz /= ql; qw /= ql;
    // Palm-ish normal: the grip's -X for the right hand, +X for the left (palm faces the controller
    // body / inward); forward along the controller (-Z).
    const v = _v;
    qrot(qx, qy, qz, qw, this.left ? 1 : -1, 0, 0, v, 0);
    const n = this.cn; n.x = v[0]; n.y = v[1]; n.z = v[2];
    qrot(qx, qy, qz, qw, 0, 0, -1, v, 0);
    const f = this.cf; const d = v[0] * n.x + v[1] * n.y + v[2] * n.z;
    f.x = v[0] - n.x * d; f.y = v[1] - n.y * d; f.z = v[2] - n.z * d;
    const fl = Math.sqrt(f.x * f.x + f.y * f.y + f.z * f.z) || 1;
    f.x /= fl; f.y /= fl; f.z /= fl;
    handFrameQuat(n, f, this.cq);
    const open = 1 - clamp01(squeeze);
    const pp = this.pp;
    pp.palm[0] = px; pp.palm[1] = py; pp.palm[2] = pz;
    pp.quat[0] = this.cq.x; pp.quat[1] = this.cq.y; pp.quat[2] = this.cq.z; pp.quat[3] = this.cq.w;
    pp.curl = 1 - open;
    makeHandPose(pp, this.pose);
    return this.feedJoints(this.pose.joints, this.pose.radii, 'controller', open);
  }

  // No usable data this frame: coast briefly, then declare the hand lost. A holding hand gets a longer grace
  // (an occluded fist often vanishes for 0.2-0.5 s on Quest): the hold and its strength stay, so the sim keeps the
  // ball parked where the hand was last seen. Coming back closed continues silently; coming back open goes through
  // the normal snap-window logic (a snap if it is still recent, else a release).
  feedMissing() {
    const st = this.st, dt = this.dt;
    st.tracked = false;
    // A snap pending confirmation when the hand vanishes: a fast opening is exactly when Quest loses a hand (motion
    // blur), so if its fingers were already seen open it fires now; otherwise it waits for the hand to come back.
    if (st.hold && this.pend && this.pendOpen && st.present) this.endHold(this.snapPower());
    const grace = st.hold && !this.shortGrace ? LOST_GRACE_HOLD : LOST_GRACE;
    if (st.present && this.time - this.lastTrackedT <= grace) {
      // glide the joints with decaying velocity, at most COAST_MAX (palm travel), then freeze them
      const k = Math.exp(-dt / COAST_TAU);
      const j = st.joints, jv = st.jointVel, v = st.vel;
      v.x *= k; v.y *= k; v.z *= k;
      const step = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) * dt;
      const f = this.coastD + step <= COAST_MAX ? 1 : step > 1e-9 ? Math.max(0, (COAST_MAX - this.coastD) / step) : 0;
      for (let i = 0; i < 75; i++) { jv[i] *= k; j[i] += jv[i] * dt * f; }
      this.coastD += step * f;
      if (f < 1) { jv.fill(0); v.x = v.y = v.z = 0; }   // frozen until the hand is seen again
      st.openRate *= k;
      if (st.hold) { this.holdT += dt; st.holdTime = this.holdT; }
      this.frame();
      this.derive();
      return;
    }
    if (st.present) {
      st.present = false;
      this.endHold(false);
      if (st.pinch) { st.pinch = false; st.events.push({ type: 'pinchEnd' }); }
      this.pinchT = 0;
      if (!this.lostSent) { st.events.push({ type: 'lost' }); this.lostSent = true; }
      this.hN = 0;
      this.hasRaw = false;
    }
    st.hold = false;
    st.pointing = false;
    st.colliderCount = 0;
    st.strength = Math.max(0, st.strength - STRENGTH_DOWN * dt);
    const k = Math.exp(-dt / COAST_TAU);
    st.vel.x *= k; st.vel.y *= k; st.vel.z *= k;
    st.openRate = 0;
    st.presence = Math.max(0, st.presence - dt / PRESENCE_OUT);
    if (st.presence === 0) st.source = 'none';
  }

  // Pick recent history samples and least-squares weights: slope = sum(w[i] * y[sel[i]]).
  weights(window) {
    const n = this.hN;
    if (n < 2) return 0;
    const hT = this.hT, sel = this.sel, w = this.w;
    const t0 = hT[this.hHead];
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      const idx = (this.hHead - i + HIST) % HIST;
      const age = t0 - hT[idx];
      if (age > VEL_MAX_AGE || (i >= 2 && age > window)) break;
      sel[cnt++] = idx;
    }
    if (cnt < 2) return 0;
    let tm = 0;
    for (let i = 0; i < cnt; i++) tm += hT[sel[i]];
    tm /= cnt;
    let den = 0;
    for (let i = 0; i < cnt; i++) { const d = hT[sel[i]] - tm; w[i] = d; den += d * d; }
    if (!(den > 1e-12)) return 0;
    for (let i = 0; i < cnt; i++) w[i] /= den;
    return cnt;
  }

  // palm, normal, forward, quat from st.joints (keeps the previous values for degenerate input)
  frame() {
    const st = this.st, j = st.joints;
    const wx = j[0], wy = j[1], wz = j[2];
    const ax = j[18] - wx, ay = j[19] - wy, az = j[20] - wz;  // index knuckle
    const bx = j[63] - wx, by = j[64] - wy, bz = j[65] - wz;  // pinky knuckle
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    if (this.left) { nx = -nx; ny = -ny; nz = -nz; }
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const n = st.normal;
    if (nl > 1e-9) { n.x = nx / nl; n.y = ny / nl; n.z = nz / nl; }
    const f = st.forward;
    let fx = j[33] - wx, fy = j[34] - wy, fz = j[35] - wz;
    let d = fx * n.x + fy * n.y + fz * n.z;
    fx -= n.x * d; fy -= n.y * d; fz -= n.z * d;
    let fl = Math.sqrt(fx * fx + fy * fy + fz * fz);
    if (!(fl > 1e-9)) {
      // re-orthogonalise the previous forward, or any perpendicular if that fails too
      fx = f.x; fy = f.y; fz = f.z;
      d = fx * n.x + fy * n.y + fz * n.z; fx -= n.x * d; fy -= n.y * d; fz -= n.z * d;
      fl = Math.sqrt(fx * fx + fy * fy + fz * fz);
      if (!(fl > 1e-6)) {
        if (Math.abs(n.x) < 0.9) { fx = 1; fy = 0; fz = 0; } else { fx = 0; fy = 0; fz = 1; }
        d = fx * n.x + fy * n.y + fz * n.z; fx -= n.x * d; fy -= n.y * d; fz -= n.z * d;
        fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
      }
    }
    f.x = fx / fl; f.y = fy / fl; f.z = fz / fl;
    const q = this.q, sq = st.quat;
    handFrameQuat(n, f, q);
    if (q.x * sq.x + q.y * sq.y + q.z * sq.z + q.w * sq.w < 0) { q.x = -q.x; q.y = -q.y; q.z = -q.z; q.w = -q.w; }
    sq.x = q.x; sq.y = q.y; sq.z = q.z; sq.w = q.w;
    st.palm.x = wx + (j[33] - wx) * PALM_T; st.palm.y = wy + (j[34] - wy) * PALM_T; st.palm.z = wz + (j[35] - wz) * PALM_T;
  }

  endHold(snapPower) {
    const st = this.st;
    if (!st.hold) return;
    st.hold = false;
    this.graceT = -1;
    this.deciding = false;
    this.aboveT = 0; this.relOnly = false; this.pend = false; this.pendOpen = false;
    this.holdT = 0;
    st.holdTime = 0;
    if (snapPower === false) st.events.push({ type: 'release' });
    else st.events.push({ type: 'snap', power: snapPower });
  }

  // XR only (update() got a viewer pose): may a hold START here? The palm must be in front of the face (within
  // ~72° of the gaze), no more than START_BELOW_MAX below the eyes and within START_DIST_MAX of them. Controllers
  // are exempt (a squeeze is deliberate). Without a viewer pose (desktop, tests) anything goes.
  startOK() {
    const v = this.view;
    if (!v || !v.ok || this.controller) return true;
    const p = this.st.palm;
    const dx = p.x - v.x, dy = p.y - v.y, dz = p.z - v.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(d <= START_DIST_MAX) || dy < -START_BELOW_MAX) return false;
    return d < 1e-3 || (dx * v.fx + dy * v.fy + dz * v.fz) / d > START_CONE_COS;
  }

  // snap power from how fast (peak normalised openRate) and how wide (peak spread) the hand opened
  snapPower() {
    const r01 = clamp01((this.peakRate - SNAP_RATE_LO) / (SNAP_RATE_HI - SNAP_RATE_LO));
    return clamp01(0.35 + 0.45 * r01 + 0.2 * this.peakSpread);
  }

  gestures(dt, fresh, dup) {
    const st = this.st, fo = st.fingers, o = st.openness;
    const ctl = this.controller;
    // openRate normalised by the travel left from the steady hold openness to SNAP_TO (× 1 for a fist)
    const rate = st.openRate * SNAP_TRAVEL_REF / Math.max(SNAP_TRAVEL_MIN, SNAP_TO - this.baseO);
    // pointing (with hysteresis); controllers never point
    if (ctl) st.pointing = false;
    else if (!st.pointing) {
      st.pointing = fo[0] > POINT_INDEX_ON && fo[1] < POINT_OTHERS_ON && fo[2] < POINT_OTHERS_ON && fo[3] < POINT_OTHERS_ON;
    } else if (fo[0] < POINT_INDEX_OFF || fo[1] > POINT_OTHERS_OFF || fo[2] > POINT_OTHERS_OFF || fo[3] > POINT_OTHERS_OFF) {
      st.pointing = false;
    }
    this.pointT = st.pointing ? this.pointT + dt : 0;
    // snap bookkeeping: when was the hand last closed (or steadily holding in the hysteresis band, a
    // loose claw carrying the ball), how open was it then (baseO), and how fast / how wide has it opened since
    if (o < SNAP_FROM || fresh || (st.hold && o <= HOLD_OFF && rate < SNAP_GRACE_KEEP)) {
      this.lastBelowT = this.time; this.peakRate = 0; this.peakSpread = 0;
      if (st.openRate < SNAP_GRACE_KEEP) this.baseO = o;
    } else {
      if (rate > this.peakRate) this.peakRate = rate;
      if (this.rawSpread > this.peakSpread) this.peakSpread = this.rawSpread;
    }

    if (!st.hold) {
      if (o < HOLD_ON && fo[0] < HOLD_INDEX_MAX && !st.pointing && !st.blocked && this.startOK()) {
        st.hold = true;
        this.holdT = 0;
        this.graceT = -1;
        st.events.push({ type: 'close' });
      }
    } else {
      this.holdT += dt;
      let end = 0; // 1 = release, 2 = snap
      if (st.blocked || (st.pointing && this.pointT > POINT_RELEASE_T)) end = 1;
      else if (o > HOLD_OFF) {
        // Crossing HOLD_OFF starts a short decision window (the rate estimate lags a flick that starts
        // from a still hand by a frame or two); a fast enough opening turns it into the snap grace.
        // Nothing ends on one frame: a snap becomes pending and must be confirmed, a release (relOnly)
        // needs the hand open for RELEASE_CONFIRM. Dropping back below HOLD_OFF cancels both (else branch).
        if (this.graceT < 0) { this.graceT = 0; this.deciding = true; this.aboveT = dt; this.aboveN = dup ? 0 : 1; this.relOnly = false; }
        else { this.graceT += dt; this.aboveT += dt; if (!dup) this.aboveN++; }
        if (this.deciding && rate > SNAP_GRACE_RATE) this.deciding = false;
        if (!this.relOnly && !this.pend) {
          const snapOK = o > SNAP_TO && this.time - this.lastBelowT <= SNAP_WINDOW && this.holdT >= SNAP_MIN_HOLD;
          if (snapOK && !this.deciding) { this.pend = true; this.pendT = 0; this.pendOpen = false; }
          else if (this.deciding) { if (this.graceT >= SNAP_DECIDE_T || o > SNAP_TO) this.relOnly = true; }
          else if (this.graceT > SNAP_GRACE || rate < SNAP_GRACE_KEEP || o > SNAP_TO) this.relOnly = true;
        }
        if (this.pend) {
          // the hand must stay open over a few distinct samples, its fingers too (a 1-3 frame glitch snaps nothing)
          this.pendT += dt;
          const nOpen = (fo[0] > SNAP_FINGER_OPEN) + (fo[1] > SNAP_FINGER_OPEN) + (fo[2] > SNAP_FINGER_OPEN) + (fo[3] > SNAP_FINGER_OPEN);
          this.pendOpen = nOpen >= 3;
          if (this.pendOpen && this.aboveT >= SNAP_CONFIRM_T - 1e-6 && this.aboveN >= SNAP_CONFIRM_N) end = 2;
          else if (this.pendT > SNAP_PENDING_MAX) { this.pend = false; this.relOnly = true; }
        }
        if (end === 0 && this.relOnly && this.aboveT >= RELEASE_CONFIRM) end = 1;
      } else {
        // back below HOLD_OFF: a pending snap or release was a tracking glitch (or a change of mind): keep holding
        this.graceT = -1; this.deciding = false; this.aboveT = 0; this.relOnly = false; this.pend = false;
      }
      if (end === 2) this.endHold(this.snapPower());
      else if (end === 1) this.endHold(false);
    }
    st.holdTime = st.hold ? this.holdT : 0;
    // strength: ramps while holding (frozen during the snap grace so the ball stays together)
    if (st.blocked) st.strength = 0;
    else if (st.hold) {
      if (this.graceT < 0) {
        const target = smoothstep(STRENGTH_ZERO, STRENGTH_FULL, o);
        if (st.strength < target) st.strength = Math.min(target, st.strength + STRENGTH_UP * dt);
        else st.strength = Math.max(target, st.strength - STRENGTH_DOWN * dt);
      }
    } else st.strength = Math.max(0, st.strength - STRENGTH_DOWN * dt);
    // fist
    st.fist = st.fist ? o < FIST_OFF : o < FIST_ON;
    // pinch: cannot start during a hold (a fist brings the thumb near the index); controllers never pinch
    if (ctl) {
      if (st.pinch) { st.pinch = false; st.events.push({ type: 'pinchEnd' }); }
    } else if (!st.pinch) {
      if (st.pinchDist < PINCH_ON && !st.hold) {
        this.pinchT += dt;
        if (this.pinchT >= PINCH_CONFIRM) { st.pinch = true; st.events.push({ type: 'pinchStart' }); }
      } else this.pinchT = 0;
    } else if (st.pinchDist > PINCH_OFF) { st.pinch = false; this.pinchT = 0; st.events.push({ type: 'pinchEnd' }); }
  }

  // indexTip, pinchPos and colliders from the current joints / velocities
  derive() {
    const st = this.st, j = st.joints, jv = st.jointVel, r = st.radii, c = st.colliders;
    st.indexTip.x = j[27]; st.indexTip.y = j[28]; st.indexTip.z = j[29];
    st.indexTipVel.x = jv[27]; st.indexTipVel.y = jv[28]; st.indexTipVel.z = jv[29];
    st.pinchPos.x = (j[12] + j[27]) * 0.5; st.pinchPos.y = (j[13] + j[28]) * 0.5; st.pinchPos.z = (j[14] + j[29]) * 0.5;
    let o = 0;
    if (this.controller) {
      // poke point: the front of the drawn controller ball (the synthesized hand's index tip floats ~12 cm ahead
      // of it, where nothing is drawn)
      const fw = st.forward;
      st.indexTip.x = st.palm.x + fw.x * CONTROLLER_TIP; st.indexTip.y = st.palm.y + fw.y * CONTROLLER_TIP; st.indexTip.z = st.palm.z + fw.z * CONTROLLER_TIP;
      st.indexTipVel.x = st.vel.x; st.indexTipVel.y = st.vel.y; st.indexTipVel.z = st.vel.z;
      c[0] = st.palm.x; c[1] = st.palm.y; c[2] = st.palm.z; c[3] = CONTROLLER_R;
      c[4] = st.vel.x; c[5] = st.vel.y; c[6] = st.vel.z;
      st.colliderCount = 1;
      return;
    }
    for (let k = 0; k < 25; k++, o += 7) {
      const a = k * 3;
      c[o] = j[a]; c[o + 1] = j[a + 1]; c[o + 2] = j[a + 2]; c[o + 3] = r[k] + COLLIDER_PAD;
      c[o + 4] = jv[a]; c[o + 5] = jv[a + 1]; c[o + 6] = jv[a + 2];
    }
    for (let b = 0; b < BONES.length; b++, o += 7) {
      const p = BONES[b][0], q = BONES[b][1], a = p * 3, e = q * 3;
      c[o] = (j[a] + j[e]) * 0.5; c[o + 1] = (j[a + 1] + j[e + 1]) * 0.5; c[o + 2] = (j[a + 2] + j[e + 2]) * 0.5;
      c[o + 3] = (r[p] + r[q]) * 0.5 + COLLIDER_PAD;
      c[o + 4] = (jv[a] + jv[e]) * 0.5; c[o + 5] = (jv[a + 1] + jv[e + 1]) * 0.5; c[o + 6] = (jv[a + 2] + jv[e + 2]) * 0.5;
    }
    const n = st.normal;
    const pr = PALM_COLLIDER_R * Math.max(0.75, Math.min(1.3, st.scale / 0.095));
    for (let s = 0; s < PALM_SPHERES.length; s += 2, o += 7) {
      const e = PALM_SPHERES[s] * 3, t = PALM_SPHERES[s + 1];
      c[o] = j[0] + (j[e] - j[0]) * t + n.x * PALM_INSET;
      c[o + 1] = j[1] + (j[e + 1] - j[1]) * t + n.y * PALM_INSET;
      c[o + 2] = j[2] + (j[e + 2] - j[2]) * t + n.z * PALM_INSET;
      c[o + 3] = pr;
      c[o + 4] = jv[0] + (jv[e] - jv[0]) * t; c[o + 5] = jv[1] + (jv[e + 1] - jv[1]) * t; c[o + 6] = jv[2] + (jv[e + 2] - jv[2]) * t;
    }
    st.colliderCount = Math.min(MAX_COLLIDERS, o / 7);
  }
}

// ---- XR helpers -----------------------------------------------------------------------------
// The 25 XRJointSpaces of an XRHand in JOINT_NAMES order (by name; falls back to iteration order).
function jointSpacesOf(hand) {
  const arr = new Array(25);
  let ok = true;
  if (typeof hand.get === 'function') {
    for (let k = 0; k < 25; k++) { arr[k] = hand.get(JOINT_NAMES[k]); if (!arr[k]) ok = false; }
  } else ok = false;
  if (!ok && typeof hand.values === 'function') {
    const v = Array.from(hand.values());
    if (v.length >= 25) { for (let k = 0; k < 25; k++) arr[k] = v[k]; ok = true; }
  }
  return ok ? arr : null;
}

export class HandTracker {
  constructor() {
    this.hands = [makeHandState(0), makeHandState(1)];
    this._eng = [new HandEngine(this.hands[0]), new HandEngine(this.hands[1])];
    this._synth = [
      { on: false, joints: new Float32Array(75), radii: new Float32Array(25) },
      { on: false, joints: new Float32Array(75), radii: new Float32Array(25) },
    ];
    this._xf = new Float32Array(16 * 25);
    this._raw = new Float32Array(75);
    this._rad = new Float32Array(25);
    this._spaces = new WeakMap();
    this._src = [null, null];
    // the viewer pose of the current XR frame (gates where a hold may start; ok = false without one)
    this._view = { ok: false, x: 0, y: 0, z: 0, fx: 0, fy: 0, fz: -1 };
    this._eng[0].view = this._eng[1].view = this._view;
    this._wasXR = false;
  }

  /** i = 0 left / 1 right; pose = makeHandPose() result, its params, or null. */
  setSynthetic(i, pose) {
    const s = this._synth[i];
    if (!s) return;
    if (!pose) { s.on = false; return; }
    if (pose.joints && pose.joints.length >= 75) {
      s.joints.set(pose.joints.subarray ? pose.joints.subarray(0, 75) : pose.joints.slice(0, 75));
      if (pose.radii && pose.radii.length >= 25) s.radii.set(pose.radii.subarray ? pose.radii.subarray(0, 25) : pose.radii.slice(0, 25));
      else s.radii.set(DEFAULT_RADII);
    } else {
      const p = Object.assign({}, pose);
      if (!p.handedness) p.handedness = i === 0 ? 'left' : 'right';
      makeHandPose(p, s);
    }
    s.on = true;
  }

  get synthetic() { return [this._synth[0].on, this._synth[1].on]; }

  /** XR frame update. frame/refSpace may be null (then it behaves like updateSynthetic). */
  update(frame, refSpace, dt, session) {
    dt = sanitizeDt(dt);
    const sess = session || (frame && frame.session) || null;
    const srcs = sess && sess.inputSources;
    const src = this._src;
    src[0] = src[1] = null;
    this._readView(frame, refSpace);
    // XR frames stopped (the session ended): a hand that is in a dropout now will not come back, so it does not get
    // the long hold grace (no ghost hold pulling orbs on the page for half a second)
    const xrNow = !!(frame && refSpace);
    if (this._wasXR && !xrNow) for (const e of this._eng) e.shortGrace = true;
    this._wasXR = xrNow;
    if (frame && refSpace && srcs) {
      for (let i = 0; i < srcs.length; i++) {
        const s = srcs[i];
        if (!s) continue;
        const k = s.handedness === 'left' ? 0 : s.handedness === 'right' ? 1 : -1;
        if (k < 0 || (!s.hand && !s.gripSpace)) continue;
        if (src[k] && src[k].hand && !s.hand) continue; // prefer tracked hands over controllers
        src[k] = s;
      }
    }
    for (let k = 0; k < 2; k++) {
      const e = this._eng[k];
      e.begin(dt);
      const sy = this._synth[k];
      if (sy.on) { e.ctlMenu = false; e.feedJoints(sy.joints, sy.radii, 'synthetic', -1); continue; }
      const s = src[k];
      if (!s || s.hand) e.ctlMenu = false;
      if (s && s.hand) this._readHand(frame, refSpace, s.hand, e);
      else if (s) this._readController(frame, refSpace, s, e);
      else e.feedMissing();
    }
  }

  /** No XR this frame: process synthetic hands, everything else is untracked. */
  updateSynthetic(dt) { this.update(null, null, dt, null); }
  clearFrame(dt) { this.update(null, null, dt, null); }

  reset() { for (const e of this._eng) e.reset(); }

  // Head position + gaze for the hold-start gate. An emulated (not really tracked) head position gates nothing.
  _readView(frame, ref) {
    const v = this._view;
    v.ok = false;
    if (!frame || !ref || typeof frame.getViewerPose !== 'function') return;
    let pose = null;
    try { pose = frame.getViewerPose(ref); } catch (err) { pose = null; }
    const t = pose && pose.transform;
    if (!t || !t.position || !t.orientation || pose.emulatedPosition) return;
    const p = t.position, q = t.orientation;
    if (!Number.isFinite(p.x + p.y + p.z + q.x + q.y + q.z + q.w)) return;
    qrot(q.x, q.y, q.z, q.w, 0, 0, -1, _v, 0);
    const fl = Math.sqrt(_v[0] * _v[0] + _v[1] * _v[1] + _v[2] * _v[2]);
    if (!(fl > 1e-6)) return;
    v.x = p.x; v.y = p.y; v.z = p.z;
    v.fx = _v[0] / fl; v.fy = _v[1] / fl; v.fz = _v[2] / fl;
    v.ok = true;
  }

  _readHand(frame, ref, hand, e) {
    let spaces = this._spaces.get(hand);
    if (!spaces) {
      spaces = jointSpacesOf(hand);
      if (!spaces) { e.feedMissing(); return false; }
      this._spaces.set(hand, spaces);
    }
    const raw = this._raw, rad = this._rad, xf = this._xf;
    let got = false;
    if (typeof frame.fillPoses === 'function') {
      for (let k = 0; k < 25; k++) { xf[k * 16 + 12] = NaN; xf[k * 16 + 13] = NaN; xf[k * 16 + 14] = NaN; }
      try { frame.fillPoses(spaces, ref, xf); got = true; } catch (err) { got = false; }
      if (got) {
        for (let k = 0; k < 25; k++) { raw[k * 3] = xf[k * 16 + 12]; raw[k * 3 + 1] = xf[k * 16 + 13]; raw[k * 3 + 2] = xf[k * 16 + 14]; }
        rad.fill(NaN);
        if (typeof frame.fillJointRadii === 'function') { try { frame.fillJointRadii(spaces, rad); } catch (err) { /* defaults */ } }
      }
    }
    if (!got) {
      if (typeof frame.getJointPose !== 'function') { e.feedMissing(); return false; }
      for (let k = 0; k < 25; k++) {
        let p = null;
        try { p = frame.getJointPose(spaces[k], ref); } catch (err) { p = null; }
        if (p && p.transform) {
          const t = p.transform.position;
          raw[k * 3] = t.x; raw[k * 3 + 1] = t.y; raw[k * 3 + 2] = t.z; rad[k] = p.radius;
        } else { raw[k * 3] = NaN; raw[k * 3 + 1] = NaN; raw[k * 3 + 2] = NaN; rad[k] = NaN; }
      }
    }
    return e.feedJoints(raw, rad, 'hand', -1);
  }

  _readController(frame, ref, s, e) {
    // xr-standard gamepad: [0] trigger, [1] squeeze -> closing the hand; [4] / [5] X / Y (left) or A / B (right)
    // -> 'menu' on the press edge (the wrist button is hard to reach holding a controller)
    let v = 0, menu = false;
    const gp = s.gamepad;
    if (gp && gp.buttons) {
      const b = gp.buttons, b0 = b[0], b1 = b[1], b4 = b[4], b5 = b[5];
      v = Math.max(b0 ? +b0.value || (b0.pressed ? 1 : 0) : 0, b1 ? +b1.value || (b1.pressed ? 1 : 0) : 0);
      menu = !!((b4 && b4.pressed) || (b5 && b5.pressed));
    }
    if (menu && !e.ctlMenu) e.st.events.push({ type: 'menu' });
    e.ctlMenu = menu;
    let pose = null;
    try { pose = typeof frame.getPose === 'function' ? frame.getPose(s.gripSpace, ref) : null; } catch (err) { pose = null; }
    if (!pose || !pose.transform) { e.feedMissing(); return false; }
    const p = pose.transform.position, q = pose.transform.orientation;
    return e.feedController(p.x, p.y, p.z, q.x, q.y, q.z, q.w, v);
  }
}
