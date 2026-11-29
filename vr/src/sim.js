// sim.js — ORBHOLE physics and all game-mode behaviour. Pure JS (no three.js) so Node can test it.
//
// Position-based dynamics on 300 orbs in zero gravity inside a yawed glass box:
//   per substep: (1) steering / forces on velocities, (2) predict p += v h, (3) constraint iterations
//   (orb–orb via a spatial hash, hand colliders, head, glass box), (4) v = (p - old) / h, then velocity
//   fix-ups (wall bounce, swat boost, orb–orb restitution, clay viscosity).
// Everything lives in preallocated typed arrays; step() allocates nothing (events are pooled objects,
// valid until the next step()).

import {
  N as N_DEFAULT, R as R_DEFAULT, ACCENT_FRAC, SUBSTEPS, MAX_DT,
  BOX_W, BOX_H, BOX_D, BOX_Z_OFFSET, WALL_RESTITUTION, MAX_COLLIDERS,
  THEMES, themeById, hexToLinear, srgbToLinear,
} from './config.js';

/* ---- orb states ---- */
export const ORB = Object.freeze({ FREE: 0, HELD: 1, GRABBED: 2, CONSUMING: 3, DEAD: 4, SPAWNING: 5 });
const FREE = 0, HELD = 1, GRABBED = 2, CONSUMING = 3, DEAD = 4, SPAWNING = 5;
const NONE = 255;
const M_BH = 0, M_SCULPT = 1, M_VAC = 2;
const MODE_IDS = ['blackhole', 'sculpt', 'vacuum'];

/* ---- tunables: integration ---- */
const ITERATIONS = 2;            // constraint iterations per substep
const CELL_MUL = 2.1;            // hash cell size = pair search range, in orb radii (contacts need 2.0)
const CELL_MUL_SCULPT = 2.4;     // sculpt also needs the clay stickiness range (COH_R = 2.35)
const HASH_BITS = 11;
const HASH_SIZE = 1 << HASH_BITS;// buckets
// forward half of the 26 neighbour cells: every pair of distinct cells is visited exactly once
const NB_X = Int8Array.from([-1, 0, 1, -1, 0, 1, -1, 0, 1, -1, 0, 1, 1]);
const NB_Y = Int8Array.from([-1, -1, -1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0]);
const NB_Z = Int8Array.from([1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
const MAX_PAIRS = 8192;
const MAX_IMPACTS = 160;         // free–free impacts per substep that get restitution
const MAX_CORR_MUL = 0.5;        // max positional correction per contact per iteration (× R): no explosive de-overlap
const MAX_SPEED = 14;            // m/s hard cap
const TIME_EPS = 1e-6;

/* ---- free flight ---- */
const DRAG = [0.22, 7.0, 0.8];   // per mode (blackhole, sculpt, vacuum), 1/s. Zero gravity.
const ORB_RESTITUTION = 0.5;     // free–free bounce (not in sculpt)
const CLICK_SPEED = 0.5;         // orb–orb impact event threshold
const HARD_HIT = 1.5;            // impacts above this delay the trip home (orb drifts a while first)
const HARD_HIT_IDLE = 1.5;       // ... by setting its idle timer back to at most this (s)
const INVM_HELD = 0.45;          // held / grabbed orbs are "denser" when free orbs hit them
const INVM_GRAB = 0.3;

/* ---- glass box ---- */
const WALL_FRICTION = 0.05;
const WALL_EVENT_SPEED = 0.35;
const WALL_BOUNCE_MIN = 0.05;    // below this incoming speed an orb just rests against the glass

/* ---- head (comfort) ---- */
const HEAD_R = 0.17;             // hard sphere
const HEAD_SOFT_R = 0.5;         // inside this, inward speed toward the face is limited
const HEAD_SOFT_VMAX = 2.4;      // allowed inward speed at the soft edge, falls to 0 at HEAD_R
const HEAD_NUDGE = 0.9;          // m/s² outward drift for orbs lingering near the face

/* ---- blob home (blackhole + vacuum) ---- */
const HOME_K = 6.0;              // spring 1/s²
const HOME_C = 2.5;              // damping 1/s
const HOME_VMAX = 1.0;           // m/s cap of the return float
const HOME_AMAX = 1.8;           // m/s² cap
const HOME_IDLE0 = 2.5, HOME_IDLE1 = 4.5;   // idle gate (s): drift first, then float home (blob back ~7-8 s after a blast)
const HOME_STAGGER = 1.2;        // s: per-orb extra drift time (by seed), so they leave for home one by one
const HOME_SWIRL_V = 0.38;       // m/s tangential swirl around the vertical axis while returning
const HOME_SWIRL_R0 = 0.12, HOME_SWIRL_R1 = 0.55;
const BREATH_ROT = 0.09;         // rad/s slow rotation of the settled blob
const BREATH_BOB = 0.006, BREATH_BOB_W = 0.7;  // m, rad/s gentle up/down float of the whole blob
const BREATH_FLOW = 0.006;       // m/s divergence-free shimmer (ABC flow) inside the blob
const BREATH_FLOW_K = 11;        // 1/m spatial frequency of that flow

/* ---- black hole ---- */
const BH_CORE_OFF = 0.045, BH_CORE_GROW = 0.9;  // core = palm + normal * (off + grow * ballR)
const BH_CAPTURE_PAD = 0.022;    // Rc = ballR + pad: an orb is caught when it reaches the ball's surface
const BH_KNOCK_PAD = 0.12;       // held orb farther than Rc + this -> FREE
// The pull is a vortex sink. Inflow speeds up toward the core like free fall (v = V0 sqrt(D0 / d)), and the
// steering is much stronger near the core, so the near side of the blob is torn off first (tidal stretch).
// Swirl is a Rankine vortex around the palm-normal axis through the core (solid core, then 1/r), so matter
// spins up as it funnels in — even a blob sitting right on the axis spirals in as a helix.
const BH_V0 = 1.3, BH_D0 = 0.5;  // inflow speed at D0 (m/s, m)
const BH_VIN_MIN = 0.5, BH_VIN_MAX = 4.5;
const BH_GAMMA = 0.14;           // vortex circulation / 2π (m²/s): tangential speed = gamma / r_axis
const BH_RCORE = 0.07;           // solid-rotation core radius of the vortex (m)
const BH_VT_MAX = 1.35;
const BH_DISC_BAND = 0.2;        // m outside the capture radius where inflow eases off: orbs orbit (accretion disc)
const BH_DISC_INFLOW = 0.55;     // ... down to this share of the inflow at the ball's surface
const BH_CROWD_BAND = 0.08;      // orbs queued this close outside the ball count toward the capture radius
const BH_CROWD_W = 0.6;          // ... with this weight (the ball "grows ahead" so a big arrival never parks)
const BH_RESPONSE = 0.35;        // steering responds at (this + (1 - this) * s): a closing hand acts at once
const BH_SWIRL_FAR = 1.2;        // swirl fades out beyond this distance from the core (m)
const BH_KT = 0.55, BH_KF = 0.9; // steering rate (k_t / d² + k_f) * influence: tidal, near side goes first
const BH_KMAX = 45;
const BH_SEED_R = 0.05;          // capture radius while the ball is still empty
const BH_RANGE = 2.5;            // influence = clamp(1.3 - d / range, 0.15, 1)
const BH_CATCH = 0.3;            // within this of the core an orb stops feeling its way home (idle reset)
const PULL_HOME_RELEASE = 7;     // suction steering rate (1/s) at which the blob's home spring lets go fully
// Release front: a sphere around the core that starts at the nearest orb and sweeps outward, accelerating.
// Inside it the pull is full; beyond it only a slight pre-pull (the blob bulges toward the hand but stays bound),
// so the blob is torn apart nearest-first into a stream instead of sliding over as one lump.
const FRONT_START = 0.03;        // m beyond the nearest orb
const FRONT_V0 = 0.25, FRONT_A = 1.3;   // m/s, m/s² (scaled by 0.4 + 0.6 s)
const FRONT_PREPULL = 0.12;      // share of the steering felt beyond the front
const BH_DISC = 2.0;             // 1/s flattening toward the accretion-disc plane (near field only)
const BH_DISC_R = 0.35;
const HELD_K = 25;               // held-ball steering rate 1/s
const PACK_K0 = 10, PACK_K1 = 10;// kPack = k0 + k1 * s, applied to the part outside the packed radius
const PACK_SURF = 0.8;           // fraction of ballR inside which only the gentle inner pull acts
const PACK_INNER = 2.0;          // 1/s gentle pull inside the ball (keeps it packed without crushing)
const PACK_VMAX = 2.2;
const SPIN = 3.0;                // rad/s ball spin around the palm normal (× 0.6 + 0.4 s)
const FEEDFORWARD = 1.0;         // core acceleration passed straight to the held ball (tight follow)
const CORE_VEL_SMOOTH = 0.55;    // per-frame blend of the finite-difference core velocity
const CORE_VMAX = 8;
const BALLR_RATE = 9;            // 1/s smoothing of the ball radius
const REL_IGNORE = 0.3;          // s: just-released orbs ignore the releasing hand's colliders
const EXP_RECENT = 0.5;          // s: released orbs still count as "in the ball" for a snap
const EXP_NEAR = 0.45, EXP_FALL = 0.18;
const EXP_JITTER = 0.35, EXP_NORMAL = 0.8, EXP_HEAD_DOT = 0.25;
const EXP_V0 = 2.2, EXP_V1 = 3.8;
const EXP_HANDVEL = 0.5;         // share of the core velocity added to the blast
const EXP_GLOW = 1.6;
const TWO_HAND_WIN = 0.25, TWO_HAND_MUL = 1.35, POWER_MAX = 1.5;

/* ---- hand contact ---- */
const HAND_BOUNCE = 0.6;         // swats launch at up to (1 + this) × the collider's normal speed
const HAND_BOUNCE_V0 = 0.35, HAND_BOUNCE_V1 = 1.6;
const TOUCH_SPEED = 0.4;
const HAND_MARGIN = 0.012;       // broadphase margin (m)
const DEPEN_V = 0.3;             // m/s: pushing an orb OUT of a collider/head/glass never adds more speed than this
const HOME_SLIP_V = 0.35;        // m/s: a homing orb pressed against a hand slides around it ...
const HOME_STUCK_T = 0.4;        // s: ... and if it is wedged (between fingers) that long, it ghosts through
const GHOST_MAX = 2.0;           // s: released / dropped orbs pass through their hand until it has moved off them
const GHOST_APPROACH = 0.05;     // m/s: ... (a ghost stays a ghost while its hand still moves toward it)

/* ---- sculpt ---- */
const SCULPT_FAT = 0.004;        // fatter hand colliders for nicer pushing
const GRIP_OFF = 0.035, GRAB_R = 0.075;   // the original design said 0.065; the hand itself fills much of that sphere
// The closing fingers push clay out of the GRAB_R sphere before the fist registers, so a fist also takes the orbs
// it is touching (within GRAB_TOUCH_PAD of a hand collider) up to GRAB_TOUCH_R from the grip, at most GRAB_MAX.
const GRAB_TOUCH_R = 0.1, GRAB_TOUCH_PAD = 0.008, GRAB_MAX = 90;
const PINCH_R = 0.022;           // measured from the orb surface (fingertip colliders keep centres away)
const GRAB_K = 40, GRAB_KPOS = 22;
const DROP_VEL = 0.3;
const GRAB_SQUEEZE = 2.5;        // 1/s: a grabbed handful compacts into a lump in the fist ...
const GRAB_LUMP = 0.55;          // ... until it is about as dense as this packing fraction
const VISC = 0.16;               // per-substep velocity coupling of touching orbs (clay)
const COH_A = 1.1;               // m/s² stickiness between 2.0 and COH_R radii
const COH_R = 2.35;

/* ---- vacuum ---- */
const VAC_OFF = 0.03;
const VAC_RANGE0 = 1.1, VAC_RANGE = 1.6, VAC_NEAR = 0.15;
const VAC_A = 0.9, VAC_VMAX = 6.5;   // inflow speed = min(vmax, a / (d + 0.06)): accelerates into the palm
const VAC_KT = 0.45, VAC_KF = 0.8, VAC_KMAX = 50;  // tidal steering like the black hole: a stream, not a gulp
const VAC_RESPONSE = 0.35;
const VAC_CATCH = 0.25;          // within this of the nozzle an orb stops feeling its way home
const VAC_FRONT_V0 = 0.1, VAC_FRONT_A = 0.3;  // a slower release front than the black hole: the blob drains as a long stream
const CONSUME_R = 0.035, CONSUME_T = 0.09;
const COMBO_T = 1.2;
const RESPAWN_MIN = 0.25, RESPAWN_MAX = 1.2, SPAWN_T = 0.3;
const REVIVE_SPREAD = 0.6;       // s over which leaving vacuum revives the dead
const VAC_BRAKE = 7, VAC_BRAKE_T = 0.35;  // when suction stops, the stream in flight brakes (1/s, s)
const VAC_BRAKE_IDLE = 2.2;      // ... and floats home sooner than a blasted orb

/* ---- reform ---- */
const REFORM_DUR = 0.9, REFORM_STAGGER = 0.22, REFORM_SPIN = 1.5;

/* ---- glow ---- */
const GLOW_DECAY = 2.2, GLOW_RISE = 6.0, GLOW_SPEED = 0.2, GLOW_MAX = 2;
const GLOW_HELD0 = 0.55, GLOW_HELD1 = 0.55;

/* ---- misc ---- */
const BLOB_NEAR = 0.5;           // FREE orbs within this of the anchor count as "the blob"
const INFLOW_NORM = 160;         // Σ weight × inward speed (orbs·m/s) that reads as inflow 1
const INFLOW_SMOOTH = 8;
const EV_CLICK = 6, EV_WALL = 6, EV_TOUCH = 4, EV_SPAWN = 3, EV_CONSUME = 10;

/* ---- helpers ---- */
const now = (globalThis.performance && globalThis.performance.now)
  ? () => globalThis.performance.now() : () => Date.now();
function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
function easeOutBack(t) {
  const c1 = 1.70158, c3 = c1 + 1, u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}
function fin(x, d) { return (x === x && x !== Infinity && x !== -Infinity) ? x : d; }

function makeHand() {
  return {
    hs: null, present: false, hold: false, prevHold: false, s: 0, holdT: 0,
    pinch: false,
    // palm frame
    px: 0, py: 0, pz: 0, nx: 0, ny: -1, nz: 0, vx: 0, vy: 0, vz: 0,
    // core: previous frame (c0), this frame (c1), this substep (cs); velocity (vc), feedforward delta (ff).
    // vc is the hand's REAL velocity (m/s of wall-clock time: what a throw or a blast inherits); vs is the same
    // motion per second of SIM time (vc / timeScale: what a held ball follows so it never lags in a hit-stop)
    c0x: 0, c0y: 0, c0z: 0, c1x: 0, c1y: 0, c1z: 0, csx: 0, csy: 0, csz: 0,
    vcx: 0, vcy: 0, vcz: 0, vsx: 0, vsy: 0, vsz: 0, vax: 0, vay: 0, vaz: 0, ffx: 0, ffy: 0, ffz: 0, fsx: 0, fsy: 0, fsz: 0,
    hadPrev: false,
    ballR: 0.004, Rc: 0.039, held: 0, capt: 0, flux: 0,
    pull: false,        // black-hole / vacuum suction active this frame
    crowd: 0, crowdAcc: 0,
    front: 0, frontV: 0, frontOn: false,
    colOn: false, colWasOn: false, colN: 0, fat: 0,
    col: new Float32Array(MAX_COLLIDERS * 7),
    bx: 0, by: 0, bz: 0, br: 0,
    cand: null, candN: 0,
    // sculpt: grip (g0 -> g1), pinch (q0 -> q1), rotation matrix m (row-major) and angular velocity w
    g0x: 0, g0y: 0, g0z: 0, g1x: 0, g1y: 0, g1z: 0, gsx: 0, gsy: 0, gsz: 0, gvx: 0, gvy: 0, gvz: 0,
    q0x: 0, q0y: 0, q0z: 0, q1x: 0, q1y: 0, q1z: 0, qsx: 0, qsy: 0, qsz: 0, qvx: 0, qvy: 0, qvz: 0,
    m: Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), mp: Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), wx: 0, wy: 0, wz: 0,
    lastSnap: -1e9,
  };
}

/* ---- pooled events ---- */
function makePool(size, proto) {
  const a = [];
  for (let i = 0; i < size; i++) a.push(Object.assign({}, proto));
  return { a, i: 0 };
}

export class OrbSim {
  constructor({ n = N_DEFAULT, radius = R_DEFAULT, seed = 1 } = {}) {
    n = clamp(n | 0, 1, 4096);
    this.n = n;
    this.r = radius;
    const F = () => new Float32Array(n);
    this.px = F(); this.py = F(); this.pz = F();
    this.vx = F(); this.vy = F(); this.vz = F();
    this.scale = F().fill(1);
    this.glow = F();
    this.state = new Uint8Array(n);
    this.owner = new Uint8Array(n).fill(NONE);
    this.kind = new Uint8Array(n);
    this.seed = new Uint8Array(n);

    this.mode = 'blackhole';
    this._m = M_BH;
    this.anchor = { x: 0, y: 1.15, z: -0.45 };
    this.box = { cx: 0, cy: BOX_H / 2, cz: 0, hx: BOX_W / 2, hy: BOX_H / 2, hz: BOX_D / 2, yaw: 0, cos: 1, sin: 0 };
    this.autoReform = true;
    this.held = [0, 0];
    this.core = [{ x: 0, y: 1.15, z: -0.45 }, { x: 0, y: 1.15, z: -0.45 }];
    this.ballR = [0, 0];
    this.inflow = [0, 0];
    this.score = 0; this.combo = 0; this.alive = n;
    this.centroid = { x: 0, y: 1.15, z: -0.45 };
    this.blobRadius = 0;
    this.stepMs = 0;
    this.events = [];
    this.time = 0;                  // s of sim time (slowed by main.js' hit-stop)
    this.realTime = 0;              // s of real time (step()'s realDt): the two-hand snap window runs on it

    // internal per-orb data
    this._ox = F(); this._oy = F(); this._oz = F();      // position before predict
    this._ux = F(); this._uy = F(); this._uz = F();      // velocity used for predict (pre-contact)
    this._rx = F(); this._ry = F(); this._rz = F();      // rest offset from the anchor (Reform)
    this._ax = F(); this._ay = F(); this._az = F();      // animation start (consume / reform)
    this._gx = F(); this._gy = F(); this._gz = F();      // grab offset (hand frame or world)
    this._gt = new Uint8Array(n);                          // grab type: 0 fist, 1 pinch
    this._idle = F().fill(100);
    this._relHand = new Uint8Array(n).fill(NONE);
    this._relTime = new Float64Array(n).fill(-1e9);
    this._ghost = new Uint8Array(n);                       // passes through _relHand's colliders until clear
    this._timer = F();                                     // CONSUMING/SPAWNING/DEAD anim time; FREE: brake time
    this._rf = new Uint8Array(n);                          // reforming
    this._rfT = new Float64Array(n);                       // reform start time
    this._rfS = F();                                       // reform spiral angle
    this._invm = F();
    this._rad = F().fill(radius);                          // collision radius (spawning orbs grow into it)
    this._stuck = F();                                     // time a homing orb has been pinned on a hand
    this._act = new Uint8Array(n);                         // takes part in constraints this substep
    this._wall = new Uint8Array(n);                        // wall bits hit this substep
    this._tH = new Uint8Array(n);                          // touched by hand (index + 1)
    this._tnx = F(); this._tny = F(); this._tnz = F(); this._tvn = F(); this._trs = F(); this._tvm = F();
    // spatial hash
    this._key = new Int32Array(n);                         // packed cell key (10 bits per axis)
    this._done = new Uint8Array(n);
    this._mem = new Uint16Array(n);
    this._next = new Int32Array(n);
    this._head = new Int32Array(HASH_SIZE);
    this._pa = new Uint16Array(MAX_PAIRS); this._pb = new Uint16Array(MAX_PAIRS); this._np = 0;
    this._ia = new Uint16Array(MAX_IMPACTS); this._ib = new Uint16Array(MAX_IMPACTS);
    this._in = new Float32Array(MAX_IMPACTS * 4); this._ni = 0;
    this._invCell = 1 / (CELL_MUL * radius);
    this._invCellS = 1 / (CELL_MUL_SCULPT * radius);

    this._hand = [makeHand(), makeHand()];
    this._hand[0].cand = new Uint16Array(n);
    this._hand[1].cand = new Uint16Array(n);
    this._hasHead = false; this._hx = 0; this._hy = 1.45; this._hz = 0.3;
    this._comboT = 0;
    this._nearCount = n;
    this._pendingReform = false;
    this._reforming = 0;
    this._dt = 1 / 72;
    this._kin = 1;                  // real dt / sim dt of this frame (1 / timeScale): hand velocity -> sim-frame velocity

    // event candidate buffers (strongest kept) and pools
    this._clk = new Float32Array(EV_CLICK * 4); this._clkN = 0;
    this._wl = new Float32Array(EV_WALL * 7); this._wlN = 0;
    this._tc = new Float32Array(EV_TOUCH * 5); this._tcN = 0;
    this._spN = 0; this._csN = 0;
    this._pool = {
      click: makePool(EV_CLICK, { type: 'click', x: 0, y: 0, z: 0, speed: 0 }),
      wall: makePool(EV_WALL, { type: 'wall', x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, speed: 0 }),
      touch: makePool(EV_TOUCH, { type: 'touch', hand: 0, x: 0, y: 0, z: 0, speed: 0 }),
      explode: makePool(4, { type: 'explode', hand: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, power: 0, count: 0 }),
      release: makePool(4, { type: 'release', hand: 0, x: 0, y: 0, z: 0, count: 0 }),
      consume: makePool(EV_CONSUME, { type: 'consume', hand: 0, x: 0, y: 0, z: 0, special: false, combo: 0, r: 1, g: 1, b: 1 }),
      spawn: makePool(EV_SPAWN, { type: 'spawn', x: 0, y: 0, z: 0 }),
      grab: makePool(4, { type: 'grab', hand: 0, count: 0 }),
      drop: makePool(4, { type: 'drop', hand: 0, count: 0 }),
      reform: makePool(1, { type: 'reform' }),
    };
    this._poolList = Object.values(this._pool);

    // deterministic PRNG (mulberry32)
    this._rs = (seed >>> 0) || 1;
    for (let i = 0; i < n; i++) this.seed[i] = (this._rand() * 256) | 0;
    this._rollKinds();
    this.setTheme(THEMES[0]);
    this._placeBox();
    this._buildBlob();
  }

  /* ================= public API ================= */

  accentOf(i) { return this.kind[i] === 1; }

  /** Colour table for `consume` events (linear rgb, same idea as the views: base by seed, accent). */
  setTheme(theme) {
    const t = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    this._rainbow = !!t.rainbow;
    this._base = (t.base || ['#ffffff']).map(hexToLinear);
    this._accent = hexToLinear((t.accent && t.accent[0]) || '#ffffff');
  }

  setMode(id) {
    const m = MODE_IDS.indexOf(id);
    if (m < 0 || m === this._m) return;
    const prev = this._m;
    this._releaseAll(false);
    const n = this.n, st = this.state;
    for (let i = 0; i < n; i++) {
      if (st[i] === CONSUMING) { this._kill(i); }
    }
    if (prev === M_VAC) {
      // revive the swallowed orbs over a short spread so the blob refills with spawn pops
      for (let i = 0; i < n; i++) if (st[i] === DEAD) this._timer[i] = this._rand() * REVIVE_SPREAD;
    }
    if (m === M_VAC) { this.score = 0; this.combo = 0; this._comboT = 0; }
    this._m = m;
    this.mode = MODE_IDS[m];
    // a hand that is still closed must close again to start a sculpt grab
    for (let k = 0; k < 2; k++) this._hand[k].prevHold = this._hand[k].hold;
  }

  setAnchor(x, y, z, yaw = this.box.yaw) {
    x = fin(x, this.anchor.x); y = fin(y, this.anchor.y); z = fin(z, this.anchor.z); yaw = fin(yaw, this.box.yaw);
    this._releaseAll(false);
    const A = this.anchor, dyaw = yaw - this.box.yaw;
    const c = Math.cos(dyaw), s = Math.sin(dyaw);
    const n = this.n;
    const { px, py, pz, vx, vz, _ax, _ay, _az, _rx, _rz } = this;
    // move everything rigidly with the anchor (the glass box moves with it, so nothing is clamped)
    for (let i = 0; i < n; i++) {
      let ox = px[i] - A.x, oz = pz[i] - A.z;
      px[i] = x + c * ox + s * oz; py[i] += y - A.y; pz[i] = z - s * ox + c * oz;
      const wx = vx[i], wz = vz[i];
      vx[i] = c * wx + s * wz; vz[i] = -s * wx + c * wz;
      ox = _ax[i] - A.x; oz = _az[i] - A.z;
      _ax[i] = x + c * ox + s * oz; _ay[i] += y - A.y; _az[i] = z - s * ox + c * oz;
      const rx = _rx[i], rz = _rz[i];
      _rx[i] = c * rx + s * rz; _rz[i] = -s * rx + c * rz;
    }
    A.x = x; A.y = y; A.z = z;
    this.box.yaw = yaw;
    this._placeBox();
    for (let k = 0; k < 2; k++) this._hand[k].hadPrev = false;
  }

  reset(animated = true) {
    this._releaseAll(false);
    const n = this.n, A = this.anchor, st = this.state;
    const { px, py, pz, vx, vy, vz, _rx, _ry, _rz } = this;
    let rmax = 1e-6;
    for (let i = 0; i < n; i++) rmax = Math.max(rmax, Math.hypot(_rx[i], _ry[i], _rz[i]));
    this._reforming = 0;
    for (let i = 0; i < n; i++) {
      const tx = A.x + _rx[i], ty = A.y + _ry[i], tz = A.z + _rz[i];
      const swallowed = st[i] === DEAD || st[i] === CONSUMING;
      if (swallowed) {
        // swallowed orbs reappear in their slot with the spawn animation
        st[i] = SPAWNING; this._timer[i] = 0; this.scale[i] = 0; this.owner[i] = NONE;
        px[i] = tx; py[i] = ty; pz[i] = tz; vx[i] = vy[i] = vz[i] = 0;
        this._rf[i] = 0;
      }
      if (animated) {
        // Every orb reforms kinematically, the swallowed ones too (they wait in their slot): a dynamic orb here
        // would be the only thing the home force moves while the rest are in flight, sink into the inner slots,
        // and be blasted out at ~3 m/s when the inner layer lands on it.
        this._ax[i] = px[i]; this._ay[i] = py[i]; this._az[i] = pz[i];
        const far = Math.hypot(tx - px[i], ty - py[i], tz - pz[i]);
        // inner slots land first, outer ones last: the ball re-forms in layers
        this._rfT[i] = this.time + REFORM_STAGGER * (Math.hypot(_rx[i], _ry[i], _rz[i]) / rmax) + 0.06 * this._rand();
        this._rfS[i] = REFORM_SPIN * smoothstep(0.03, 0.6, far);
        this._rf[i] = 1; this._reforming++;
      } else if (!swallowed) {
        px[i] = tx; py[i] = ty; pz[i] = tz; vx[i] = vy[i] = vz[i] = 0; this._rf[i] = 0;
      }
      this._idle[i] = 100;
      this._relHand[i] = NONE;
    }
    this._pendingReform = true;
  }

  /** dt = sim time to advance (main.js passes frame dt × hit-stop time scale); realDt = the real frame time
   *  (optional, defaults to dt). Hand velocities are measured over realDt, so a throw or a blast during a hit-stop
   *  inherits the hand's real speed, while held / grabbed orbs follow the hand's per-step displacement. */
  step(dt, input, realDt) {
    const t0 = now();
    this._beginEvents();
    dt = fin(dt, 0);
    if (dt <= TIME_EPS) { this.stepMs = now() - t0; return; }
    if (dt > MAX_DT) dt = MAX_DT;
    // real time: never less than the sim time; long hitches are already clamped by the caller (main.js DT_MAX)
    let rdt = realDt === undefined ? dt : fin(realDt, dt);
    if (rdt < dt) rdt = dt; else if (rdt > 0.25) rdt = 0.25;
    this._dt = dt;
    this._kin = rdt / dt;
    this.time += dt;
    this.realTime += rdt;
    this._readHead(input);
    this._frameHands(dt, input, rdt);
    const S = SUBSTEPS, h = dt / S;
    for (let s = 0; s < S; s++) this._substep(h, s, S, dt);
    this._post(dt);
    this._endEvents();
    this.stepMs = now() - t0;
  }

  /* ================= setup ================= */

  _rand() {
    let t = (this._rs = (this._rs + 0x6D2B79F5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  _rollKinds() {
    const n = this.n, k = this.kind;
    k.fill(0);
    const want = Math.round(n * ACCENT_FRAC);
    let got = 0;
    while (got < want) {
      const i = (this._rand() * n) | 0;
      if (!k[i]) { k[i] = 1; got++; }
    }
  }

  _placeBox() {
    const b = this.box, A = this.anchor;
    b.cos = Math.cos(b.yaw); b.sin = Math.sin(b.yaw);
    b.hx = BOX_W / 2; b.hy = BOX_H / 2; b.hz = BOX_D / 2;
    // centre = anchor + R_yaw * (0, 0, +BOX_Z_OFFSET), standing on the floor
    b.cx = A.x + b.sin * BOX_Z_OFFSET;
    b.cz = A.z + b.cos * BOX_Z_OFFSET;
    b.cy = BOX_H / 2;
  }

  /** Random points in a sphere, relaxed into a nicely packed ball; keeps the rest offsets for Reform. */
  _buildBlob() {
    const n = this.n, R = this.r;
    const { px, py, pz } = this;
    const rad = R * Math.cbrt(n / 0.6) * 1.15;
    for (let i = 0; i < n; i++) {
      let x, y, z;
      do { x = this._rand() * 2 - 1; y = this._rand() * 2 - 1; z = this._rand() * 2 - 1; } while (x * x + y * y + z * z > 1);
      px[i] = x * rad; py[i] = y * rad; pz[i] = z * rad;
    }
    this._act.fill(1);
    this._invm.fill(1);
    const sep = 2 * R * 1.015, sep2 = sep * sep;
    for (let it = 0; it < 360; it++) {
      // gentle inward squeeze, then de-overlap: converges to a round, evenly packed ball
      const squeeze = it < 300 ? 0.006 : 0;
      for (let i = 0; i < n; i++) { px[i] *= 1 - squeeze; py[i] *= 1 - squeeze; pz[i] *= 1 - squeeze; }
      this._buildPairs();
      const pa = this._pa, pb = this._pb, np = this._np;
      for (let rep = 0; rep < 2; rep++) {
        for (let k = 0; k < np; k++) {
          const i = pa[k], j = pb[k];
          const dx = px[j] - px[i], dy = py[j] - py[i], dz = pz[j] - pz[i];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= sep2 || d2 < 1e-14) continue;
          const d = Math.sqrt(d2), c = 0.5 * (sep - d) / d;
          px[i] -= dx * c; py[i] -= dy * c; pz[i] -= dz * c;
          px[j] += dx * c; py[j] += dy * c; pz[j] += dz * c;
        }
      }
    }
    // centre the ball on its centroid
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) { cx += px[i]; cy += py[i]; cz += pz[i]; }
    cx /= n; cy /= n; cz /= n;
    const A = this.anchor;
    for (let i = 0; i < n; i++) {
      this._rx[i] = px[i] - cx; this._ry[i] = py[i] - cy; this._rz[i] = pz[i] - cz;
      px[i] = A.x + this._rx[i]; py[i] = A.y + this._ry[i]; pz[i] = A.z + this._rz[i];
      this.vx[i] = this.vy[i] = this.vz[i] = 0;
      this._ax[i] = px[i]; this._ay[i] = py[i]; this._az[i] = pz[i];
    }
  }

  /* ================= frame-level hand logic ================= */

  _readHead(input) {
    const hd = input && input.head;
    if (hd && Number.isFinite(hd.x) && Number.isFinite(hd.y) && Number.isFinite(hd.z)) {
      this._hasHead = true; this._hx = hd.x; this._hy = hd.y; this._hz = hd.z;
    } else this._hasHead = false;
  }

  _frameHands(dt, input, rdt = dt) {
    const hands = input && input.hands;
    const m = this._m, R = this.r, kin = this._kin;
    for (let k = 0; k < 2; k++) {
      const H = this._hand[k];
      const hs = hands ? hands[k] : null;
      H.hs = hs;
      const present = !!(hs && hs.present);
      let snap = false, snapPower = 0, lost = false, pinchStart = false, pinchEnd = false;
      const evs = hs && hs.events;
      if (evs) {
        for (let e = 0; e < evs.length; e++) {
          const ev = evs[e];
          if (!ev) continue;
          const ty = ev.type;
          if (ty === 'snap') { snap = true; snapPower = Math.max(snapPower, fin(+ev.power, 0.6)); }
          else if (ty === 'lost') lost = true;
          else if (ty === 'pinchStart') pinchStart = true;
          else if (ty === 'pinchEnd') pinchEnd = true;
        }
      }
      const hold = present && !!hs.hold && !hs.blocked;
      H.present = present;
      H.hold = hold;
      H.s = hold ? clamp(fin(+hs.strength, 0), 0, 1) : 0;
      H.holdT = hold ? H.holdT + dt : 0;

      if (present) {
        const pa = hs.palm, no = hs.normal, ve = hs.vel;
        H.px = fin(pa.x, H.px); H.py = fin(pa.y, H.py); H.pz = fin(pa.z, H.pz);
        let nx = fin(no.x, 0), ny = fin(no.y, -1), nz = fin(no.z, 0);
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = -1; nz = 0; }
        H.nx = nx; H.ny = ny; H.nz = nz;
        H.vx = ve ? fin(ve.x, 0) : 0; H.vy = ve ? fin(ve.y, 0) : 0; H.vz = ve ? fin(ve.z, 0) : 0;
      }

      // ball radius follows the held count smoothly
      const heldPrev = this.held[k];
      H.crowd = H.crowdAcc; H.crowdAcc = 0;
      const brT = m === M_BH ? (heldPrev > 0 ? R * Math.cbrt(heldPrev / 0.6) + 0.004 : 0.004)
        : m === M_SCULPT ? (heldPrev > 0 ? R * Math.cbrt(heldPrev / 0.6) : 0) : 0;
      H.ballR += (brT - H.ballR) * (1 - Math.exp(-BALLR_RATE * dt));
      // capture radius: the ball's surface, grown ahead by the crowd orbiting just outside it
      const crowdR = m === M_BH && H.crowd > 0 ? R * Math.cbrt((heldPrev + BH_CROWD_W * H.crowd) / 0.6) + 0.004 : 0;
      H.Rc = Math.max(Math.max(H.ballR, crowdR) + BH_CAPTURE_PAD, BH_SEED_R);

      // the core this frame
      let off;
      if (m === M_BH) off = BH_CORE_OFF + BH_CORE_GROW * H.ballR;
      else if (m === M_VAC) off = VAC_OFF;
      else off = GRIP_OFF;
      const cx = H.px + H.nx * off, cy = H.py + H.ny * off, cz = H.pz + H.nz * off;
      if (present && H.hadPrev) {
        H.c0x = H.c1x; H.c0y = H.c1y; H.c0z = H.c1z;
        // real m/s (measured over the real frame time, not the hit-stop's slowed one)
        let vx = (cx - H.c0x) / rdt, vy = (cy - H.c0y) / rdt, vz = (cz - H.c0z) / rdt;
        const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
        if (sp > CORE_VMAX) { const f = CORE_VMAX / sp; vx *= f; vy *= f; vz *= f; }
        H.vcx += (vx - H.vcx) * CORE_VEL_SMOOTH; H.vcy += (vy - H.vcy) * CORE_VEL_SMOOTH; H.vcz += (vz - H.vcz) * CORE_VEL_SMOOTH;
      } else if (present) {
        H.c0x = cx; H.c0y = cy; H.c0z = cz;
        H.vcx = H.vcy = H.vcz = 0; H.vax = H.vay = H.vaz = 0;
      }
      if (present) { H.c1x = cx; H.c1y = cy; H.c1z = cz; }
      // the same motion per second of sim time: the carrier of the held ball (equal to vc outside a hit-stop)
      H.vsx = H.vcx * kin; H.vsy = H.vcy * kin; H.vsz = H.vcz * kin;
      // feedforward: the change of carrier velocity since last frame goes straight into the held ball
      H.ffx = (H.vsx - H.vax) * FEEDFORWARD; H.ffy = (H.vsy - H.vay) * FEEDFORWARD; H.ffz = (H.vsz - H.vaz) * FEEDFORWARD;
      H.vax = H.vsx; H.vay = H.vsy; H.vaz = H.vsz;

      // sculpt frames: grip, pinch point, rotation + angular velocity
      if (present) this._handFrame(H, hs, rdt);

      // colliders: active when tracked; a pulling hand (black-hole core / vacuum nozzle) is energy, not a wall
      H.pull = hold && H.s > 0.001 && (m === M_BH || m === M_VAC) && this._reforming === 0;
      H.colN = present && hs.colliders ? Math.min(hs.colliderCount | 0, MAX_COLLIDERS) : 0;
      H.colOn = H.colN > 0 && !H.pull;
      H.fat = m === M_SCULPT ? SCULPT_FAT : 0;
      // colliders that switch back on when a pulling hand opens never shove what is already inside the hand
      // (a re-acquired hand is NOT ghosted: tracking drops out briefly all the time, and a sculpting hand
      // must keep pushing; its de-penetration is gentle anyway, see DEPEN_V)
      if (H.colOn && !H.colWasOn && H.hadPrev) this._ghostInside(k);
      H.colWasOn = H.colOn;
      H.capt = 0; H.flux = 0;
      // release front
      if (H.pull) {
        if (!H.frontOn) { H.frontOn = true; H.frontV = m === M_VAC ? VAC_FRONT_V0 : FRONT_V0; H.front = this._nearestFree(H.c1x, H.c1y, H.c1z) + FRONT_START; }
        else {
          const g = 0.4 + 0.6 * H.s;
          H.frontV += (m === M_VAC ? VAC_FRONT_A : FRONT_A) * g * dt;
          H.front = Math.min(H.front + H.frontV * g * dt, 10);
        }
      } else H.frontOn = false;

      const core = this.core[k];
      core.x = H.c1x; core.y = H.c1y; core.z = H.c1z;
      if (m === M_SCULPT && H.pinch) { core.x = H.q1x; core.y = H.q1y; core.z = H.q1z; }

      // ---- gesture transitions ----
      if (m === M_BH) {
        if (snap && present) this._explode(k, snapPower);
        else if ((H.prevHold && !hold) || lost || (!present && this.held[k] > 0)) this._release(k, lost || !present);
      } else if (m === M_SCULPT) {
        if (!present || lost) { this._drop(k, 2); H.pinch = false; }
        else {
          if (hold && !H.prevHold) { this._drop(k, 1); H.pinch = false; this._grab(k); }
          else if (!hold && H.prevHold) { this._drop(k, 0); this._ghostInside(k); }
          const pinchNow = !!hs.pinch && !hold;
          if (!hold && (pinchStart || (pinchNow && !H.pinch))) { this._pinchGrab(k); H.pinch = true; }
          if (H.pinch && (pinchEnd || !hs.pinch)) { this._drop(k, 1); H.pinch = false; }
          if (hold && this.held[k] > 0) this._squeeze(k, dt);
        }
      } else if (H.prevHold && !hold) this._vacuumStop(k);
      H.prevHold = hold;
      H.hadPrev = present;
    }
  }

  /** Every orb inside hand k's bounds becomes a ghost of that hand until the hand has moved off it. */
  _ghostInside(k) {
    const H = this._hand[k], hs = H.hs;
    const cn = H.colN;
    if (!hs || !cn) return;
    const src = hs.colliders;
    let ax = 0, ay = 0, az = 0;
    for (let c = 0; c < cn; c++) { ax += fin(src[c * 7], H.px); ay += fin(src[c * 7 + 1], H.py); az += fin(src[c * 7 + 2], H.pz); }
    ax /= cn; ay /= cn; az /= cn;
    let br = 0;
    for (let c = 0; c < cn; c++) {
      const o = c * 7;
      const r = Math.sqrt((fin(src[o], ax) - ax) ** 2 + (fin(src[o + 1], ay) - ay) ** 2 + (fin(src[o + 2], az) - az) ** 2) + fin(src[o + 3], 0.01);
      if (r > br) br = r;
    }
    br += this.r + HAND_MARGIN;
    const n = this.n, st = this.state, px = this.px, py = this.py, pz = this.pz, t = this.time - REL_IGNORE;
    for (let i = 0; i < n; i++) {
      const s = st[i];
      if (s !== FREE && s !== SPAWNING) continue;
      const dx = px[i] - ax, dy = py[i] - ay, dz = pz[i] - az;
      if (dx * dx + dy * dy + dz * dz > br * br) continue;
      if (this._relHand[i] === k && this._ghost[i]) continue;
      this._relHand[i] = k; this._relTime[i] = t; this._ghost[i] = 1;
    }
  }

  _nearestFree(x, y, z) {
    const n = this.n, st = this.state, px = this.px, py = this.py, pz = this.pz;
    let best = 1e9;
    for (let i = 0; i < n; i++) {
      if (st[i] !== FREE && st[i] !== SPAWNING) continue;
      const dx = px[i] - x, dy = py[i] - y, dz = pz[i] - z, d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best) best = d2;
    }
    return best < 1e9 ? Math.sqrt(best) : 0;
  }

  /** dt here is the REAL frame time: grip / pinch velocities and the angular velocity come out in real units. */
  _handFrame(H, hs, dt) {
    // grip point (sculpt fist) and its velocity
    const gx = H.px + H.nx * GRIP_OFF, gy = H.py + H.ny * GRIP_OFF, gz = H.pz + H.nz * GRIP_OFF;
    const pp = hs.pinchPos || hs.palm;
    const qx = fin(pp.x, gx), qy = fin(pp.y, gy), qz = fin(pp.z, gz);
    const m = H.m, mp = H.mp;
    for (let i = 0; i < 9; i++) mp[i] = m[i];
    // rotation matrix from the hand quaternion (row-major)
    const q = hs.quat;
    let x = q ? fin(q.x, 0) : 0, y = q ? fin(q.y, 0) : 0, z = q ? fin(q.z, 0) : 0, w = q ? fin(q.w, 1) : 1;
    const ql = Math.sqrt(x * x + y * y + z * z + w * w);
    if (ql > 1e-8) { x /= ql; y /= ql; z /= ql; w /= ql; } else { x = y = z = 0; w = 1; }
    m[0] = 1 - 2 * (y * y + z * z); m[1] = 2 * (x * y - z * w); m[2] = 2 * (x * z + y * w);
    m[3] = 2 * (x * y + z * w); m[4] = 1 - 2 * (x * x + z * z); m[5] = 2 * (y * z - x * w);
    m[6] = 2 * (x * z - y * w); m[7] = 2 * (y * z + x * w); m[8] = 1 - 2 * (x * x + y * y);
    if (H.hadPrev) {
      H.g0x = H.g1x; H.g0y = H.g1y; H.g0z = H.g1z;
      H.q0x = H.q1x; H.q0y = H.q1y; H.q0z = H.q1z;
      H.gvx = (gx - H.g0x) / dt; H.gvy = (gy - H.g0y) / dt; H.gvz = (gz - H.g0z) / dt;
      H.qvx = (qx - H.q0x) / dt; H.qvy = (qy - H.q0y) / dt; H.qvz = (qz - H.q0z) / dt;
      // angular velocity from Rd = M * Mp^T (small-angle vee of its skew part)
      const r01 = m[0] * mp[3] + m[1] * mp[4] + m[2] * mp[5];
      const r02 = m[0] * mp[6] + m[1] * mp[7] + m[2] * mp[8];
      const r10 = m[3] * mp[0] + m[4] * mp[1] + m[5] * mp[2];
      const r12 = m[3] * mp[6] + m[4] * mp[7] + m[5] * mp[8];
      const r20 = m[6] * mp[0] + m[7] * mp[1] + m[8] * mp[2];
      const r21 = m[6] * mp[3] + m[7] * mp[4] + m[8] * mp[5];
      H.wx = clamp((r21 - r12) / (2 * dt), -30, 30);
      H.wy = clamp((r02 - r20) / (2 * dt), -30, 30);
      H.wz = clamp((r10 - r01) / (2 * dt), -30, 30);
      H.gvx = clamp(H.gvx, -CORE_VMAX, CORE_VMAX); H.gvy = clamp(H.gvy, -CORE_VMAX, CORE_VMAX); H.gvz = clamp(H.gvz, -CORE_VMAX, CORE_VMAX);
      H.qvx = clamp(H.qvx, -CORE_VMAX, CORE_VMAX); H.qvy = clamp(H.qvy, -CORE_VMAX, CORE_VMAX); H.qvz = clamp(H.qvz, -CORE_VMAX, CORE_VMAX);
    } else {
      H.g0x = gx; H.g0y = gy; H.g0z = gz; H.q0x = qx; H.q0y = qy; H.q0z = qz;
      H.gvx = H.gvy = H.gvz = 0; H.qvx = H.qvy = H.qvz = 0; H.wx = H.wy = H.wz = 0;
    }
    H.g1x = gx; H.g1y = gy; H.g1z = gz; H.q1x = qx; H.q1y = qy; H.q1z = qz;
  }

  _releaseAll(lostTracking) {
    for (let k = 0; k < 2; k++) {
      this._release(k, lostTracking, true);
      this._drop(k, 2, true);
      this._hand[k].pinch = false;
    }
  }

  /** Black hole: the hold ended without a snap. Held orbs keep their velocity (≈ hand velocity): a throw. */
  _release(k, lostTracking, quiet = false) {
    const n = this.n, st = this.state, ow = this.owner;
    const H = this._hand[k];
    // held orbs ride the sim-frame carrier vs; a throw keeps the REAL hand velocity vc (they differ in a hit-stop)
    const cx = H.vcx - H.vsx, cy = H.vcy - H.vsy, cz = H.vcz - H.vsz;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (st[i] !== HELD || ow[i] !== k) continue;
      st[i] = FREE; ow[i] = NONE;
      this.vx[i] += cx; this.vy[i] += cy; this.vz[i] += cz;
      this._relHand[i] = k; this._relTime[i] = this.time; this._idle[i] = 0; this._ghost[i] = 1;
      if (lostTracking) { this.vx[i] *= 0.5; this.vy[i] *= 0.5; this.vz[i] *= 0.5; }
      count++;
    }
    this.held[k] = 0;
    if (count > 0 && !quiet) {
      const e = this._ev('release');
      if (e) { e.hand = k; e.x = H.c1x; e.y = H.c1y; e.z = H.c1z; e.count = count; }
    }
    return count;
  }

  _explode(k, power) {
    const H = this._hand[k], other = this._hand[1 - k];
    // (on the real clock: the first snap's hit-stop must not stretch the two-hand window)
    if (this.realTime - other.lastSnap < TWO_HAND_WIN) power *= TWO_HAND_MUL;
    H.lastSnap = this.realTime;
    power = clamp(power, 0, POWER_MAX);
    const n = this.n, st = this.state, ow = this.owner, act = this._act;
    const { px, py, pz, vx, vy, vz, glow, _idle, _relHand, _relTime } = this;
    const cx = H.c1x, cy = H.c1y, cz = H.c1z;
    const nx = H.nx, ny = H.ny, nz = H.nz;
    // direction to the head (the spray is reflected away from the face)
    let hx = 0, hy = 0, hz = 0, hasHead = false;
    if (this._hasHead) {
      hx = this._hx - cx; hy = this._hy - cy; hz = this._hz - cz;
      const hl = Math.sqrt(hx * hx + hy * hy + hz * hz);
      if (hl > 1e-4) { hx /= hl; hy /= hl; hz /= hl; hasHead = true; }
    }
    let full = 0;
    for (let i = 0; i < n; i++) {
      const s = st[i];
      act[i] = 0;
      if (this._rf[i]) continue;
      if ((s === HELD && ow[i] === k) ||
          ((s === FREE || s === SPAWNING) && _relHand[i] === k && this.time - _relTime[i] < EXP_RECENT)) {
        act[i] = 2; full++;
      }
    }
    const sizeMul = 0.6 + 0.4 * Math.min(1, full / 150);
    const base = (EXP_V0 + EXP_V1 * power) * sizeMul;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const s = st[i];
      if (s === DEAD || s === CONSUMING || this._rf[i]) continue;
      if (s === HELD && ow[i] !== k) continue;          // the other hand's ball stays put
      if (s === GRABBED) continue;
      let dx = px[i] - cx, dy = py[i] - cy, dz = pz[i] - cz;
      let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      let f = 1;
      if (act[i] !== 2) {
        if (d >= EXP_NEAR) continue;
        f = 1 / (1 + (d / EXP_FALL) * (d / EXP_FALL));
      }
      if (d > 1e-5) { dx /= d; dy /= d; dz /= d; } else { dx = nx; dy = ny; dz = nz; }
      // jitter: random unit vector
      const uz = this._rand() * 2 - 1, ua = this._rand() * 6.283185307179586, ur = Math.sqrt(Math.max(0, 1 - uz * uz));
      let ex = dx + EXP_JITTER * ur * Math.cos(ua) + EXP_NORMAL * nx;
      let ey = dy + EXP_JITTER * ur * Math.sin(ua) + EXP_NORMAL * ny;
      let ez = dz + EXP_JITTER * uz + EXP_NORMAL * nz;
      let el = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (el < 1e-6) { ex = nx; ey = ny; ez = nz; el = 1; }
      ex /= el; ey /= el; ez /= el;
      if (hasHead) {
        const dh = ex * hx + ey * hy + ez * hz;
        if (dh > EXP_HEAD_DOT) {
          ex -= 2 * dh * hx; ey -= 2 * dh * hy; ez -= 2 * dh * hz;
          el = Math.sqrt(ex * ex + ey * ey + ez * ez) || 1;
          ex /= el; ey /= el; ez /= el;
        }
      }
      const sp = base * (0.7 + 0.6 * this._rand()) * f;
      const hv = EXP_HANDVEL * f;
      if (f === 1) {
        vx[i] = ex * sp + H.vcx * hv; vy[i] = ey * sp + H.vcy * hv; vz[i] = ez * sp + H.vcz * hv;
      } else {
        vx[i] += ex * sp + H.vcx * hv; vy[i] += ey * sp + H.vcy * hv; vz[i] += ez * sp + H.vcz * hv;
      }
      st[i] = FREE; ow[i] = NONE; _relHand[i] = NONE;
      if (glow[i] < EXP_GLOW * f) glow[i] = EXP_GLOW * f;
      if (f > 0.3) { _idle[i] = 0; count++; }
    }
    this.held[k] = 0;
    if (count > 0) {
      const e = this._ev('explode');
      if (e) {
        e.hand = k; e.x = cx; e.y = cy; e.z = cz; e.nx = nx; e.ny = ny; e.nz = nz;
        e.power = power; e.count = count;
      }
    }
  }

  /** Sculpt: a fist closes — orbs near the grip become a chunk that follows the hand frame. */
  _grab(k) {
    const H = this._hand[k], m = H.m;
    const n = this.n, st = this.state, ow = this.owner;
    const { px, py, pz } = this;
    const gx = H.g1x, gy = H.g1y, gz = H.g1z, r2 = GRAB_R * GRAB_R, t2 = GRAB_TOUCH_R * GRAB_TOUCH_R;
    const hs = H.hs, C = hs && hs.colliders, cn = C ? Math.min(hs.colliderCount | 0, MAX_COLLIDERS) : 0;
    let count = 0;
    for (let i = 0; i < n && count < GRAB_MAX; i++) {
      if ((st[i] !== FREE && st[i] !== SPAWNING) || this._rf[i]) continue;
      const dx = px[i] - gx, dy = py[i] - gy, dz = pz[i] - gz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) {
        if (d2 > t2 || !cn) continue;
        let touch = false;
        for (let c = 0; c < cn && !touch; c++) {
          const o = c * 7, ex = px[i] - C[o], ey = py[i] - C[o + 1], ez = pz[i] - C[o + 2];
          const rr = fin(C[o + 3], 0) + this.r + GRAB_TOUCH_PAD;
          touch = ex * ex + ey * ey + ez * ez < rr * rr;
        }
        if (!touch) continue;
      }
      st[i] = GRABBED; ow[i] = k; this._gt[i] = 0;
      if (this.scale[i] < 1) this.scale[i] = 1;
      // offset in the hand frame: M^T * d
      this._gx[i] = m[0] * dx + m[3] * dy + m[6] * dz;
      this._gy[i] = m[1] * dx + m[4] * dy + m[7] * dz;
      this._gz[i] = m[2] * dx + m[5] * dy + m[8] * dz;
      count++;
    }
    this.held[k] = count;
    if (count > 0) { const e = this._ev('grab'); if (e) { e.hand = k; e.count = count; } }
  }

  /** Sculpt: the fist's handful slowly compacts toward the grip (offsets shrink in the hand frame). */
  _squeeze(k, dt) {
    const n = this.n, st = this.state, ow = this.owner, gt = this._gt;
    const gx = this._gx, gy = this._gy, gz = this._gz;
    let cnt = 0, mean = 0;
    for (let i = 0; i < n; i++) {
      if (st[i] !== GRABBED || ow[i] !== k || gt[i] !== 0) continue;
      cnt++;
      mean += Math.sqrt(gx[i] * gx[i] + gy[i] * gy[i] + gz[i] * gz[i]);
    }
    if (!cnt) return;
    mean /= cnt;
    // a filled ball of these orbs has a mean radius of ~0.75 of its edge
    const want = 0.75 * this.r * Math.cbrt(cnt / GRAB_LUMP);
    if (mean <= want) return;
    const f = Math.max(Math.exp(-GRAB_SQUEEZE * dt), want / mean);
    for (let i = 0; i < n; i++) {
      if (st[i] !== GRABBED || ow[i] !== k || gt[i] !== 0) continue;
      gx[i] *= f; gy[i] *= f; gz[i] *= f;
    }
  }

  _pinchGrab(k) {
    const H = this._hand[k];
    const n = this.n, st = this.state, ow = this.owner;
    const { px, py, pz } = this;
    const qx = H.q1x, qy = H.q1y, qz = H.q1z, rr = PINCH_R + this.r, r2 = rr * rr;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if ((st[i] !== FREE && st[i] !== SPAWNING) || this._rf[i]) continue;
      const dx = px[i] - qx, dy = py[i] - qy, dz = pz[i] - qz;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      st[i] = GRABBED; ow[i] = k; this._gt[i] = 1;
      if (this.scale[i] < 1) this.scale[i] = 1;
      this._gx[i] = dx; this._gy[i] = dy; this._gz[i] = dz;
      count++;
    }
    if (count > 0) { const e = this._ev('grab'); if (e) { e.hand = k; e.count = count; } }
  }

  /** Sculpt: let go. type 0 = fist chunk, 1 = pinch, 2 = both. */
  _drop(k, type, quiet = false) {
    const H = this._hand[k];
    const n = this.n, st = this.state, ow = this.owner, gt = this._gt;
    const vx0 = H.vx * DROP_VEL, vy0 = H.vy * DROP_VEL, vz0 = H.vz * DROP_VEL;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (st[i] !== GRABBED || ow[i] !== k) continue;
      if (type !== 2 && gt[i] !== type) continue;
      st[i] = FREE; ow[i] = NONE;
      this.vx[i] = vx0; this.vy[i] = vy0; this.vz[i] = vz0;
      this._relHand[i] = k; this._relTime[i] = this.time; this._idle[i] = 0; this._ghost[i] = 1;
      count++;
    }
    if (count > 0) {
      this.held[k] = Math.max(0, this.held[k] - count);
      if (!quiet) { const e = this._ev('drop'); if (e) { e.hand = k; e.count = count; } }
    }
  }

  /** Vacuum hold ended: orbs that were streaming in brake softly instead of shooting past the palm. */
  _vacuumStop(k) {
    const H = this._hand[k];
    const n = this.n, st = this.state, idle = this._idle, tm = this._timer;
    const { px, py, pz } = this;
    for (let i = 0; i < n; i++) {
      if (st[i] !== FREE && st[i] !== SPAWNING) continue;
      if (idle[i] > 0.6) continue;                   // not sucked in the last moments
      const dx = px[i] - H.c1x, dy = py[i] - H.c1y, dz = pz[i] - H.c1z;
      if (dx * dx + dy * dy + dz * dz > 1.2 * 1.2) continue;
      if (st[i] === FREE) tm[i] = VAC_BRAKE_T;
      if (idle[i] < VAC_BRAKE_IDLE) idle[i] = VAC_BRAKE_IDLE;
      this._relHand[i] = k; this._relTime[i] = this.time; this._ghost[i] = 1;
    }
  }

  _kill(i) {
    this.state[i] = DEAD; this.owner[i] = NONE;
    this.scale[i] = 0; this.glow[i] = 0;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this._timer[i] = RESPAWN_MIN + (RESPAWN_MAX - RESPAWN_MIN) * this._rand();
  }

  /* ================= substep ================= */

  _substep(h, si, S, dt) {
    const t = (si + 1) / S, back = dt * (1 - t);
    for (let k = 0; k < 2; k++) {
      const H = this._hand[k];
      H.csx = H.c0x + (H.c1x - H.c0x) * t; H.csy = H.c0y + (H.c1y - H.c0y) * t; H.csz = H.c0z + (H.c1z - H.c0z) * t;
      H.gsx = H.g0x + (H.g1x - H.g0x) * t; H.gsy = H.g0y + (H.g1y - H.g0y) * t; H.gsz = H.g0z + (H.g1z - H.g0z) * t;
      H.qsx = H.q0x + (H.q1x - H.q0x) * t; H.qsy = H.q0y + (H.q1y - H.q0y) * t; H.qsz = H.q0z + (H.q1z - H.q0z) * t;
      if (si === 0) { H.fsx = H.ffx; H.fsy = H.ffy; H.fsz = H.ffz; } else { H.fsx = H.fsy = H.fsz = 0; }
      if (H.colOn) this._prepColliders(H, back);
    }
    if (this._m === M_SCULPT) this._clay(h);
    this._forces(h, si, S, dt);
    this._buildPairs();
    this._candidates();
    this._ni = 0;
    for (let it = 0; it < ITERATIONS; it++) {
      this._solvePairs(it === 0);
      this._solveHands(it === 0);
      this._solveHeadBox();
    }
    this._velocities(h);
  }

  /** Collider spheres at this substep's time (extrapolated back from the frame pose along their velocity). */
  _prepColliders(H, back) {
    const src = H.hs.colliders, dst = H.col, cn = H.colN, fat = H.fat;
    let ax = 0, ay = 0, az = 0;
    for (let c = 0; c < cn; c++) {
      const o = c * 7;
      const vx = fin(src[o + 4], 0), vy = fin(src[o + 5], 0), vz = fin(src[o + 6], 0);
      const x = fin(src[o], H.px) - vx * back, y = fin(src[o + 1], H.py) - vy * back, z = fin(src[o + 2], H.pz) - vz * back;
      dst[o] = x; dst[o + 1] = y; dst[o + 2] = z; dst[o + 3] = Math.max(0, fin(src[o + 3], 0.01)) + fat;
      dst[o + 4] = vx; dst[o + 5] = vy; dst[o + 6] = vz;
      ax += x; ay += y; az += z;
    }
    ax /= cn; ay /= cn; az /= cn;
    let br = 0;
    for (let c = 0; c < cn; c++) {
      const o = c * 7;
      const dx = dst[o] - ax, dy = dst[o + 1] - ay, dz = dst[o + 2] - az;
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz) + dst[o + 3];
      if (r > br) br = r;
    }
    H.bx = ax; H.by = ay; H.bz = az; H.br = br + this.r + HAND_MARGIN;
  }

  _forces(h, si, S, dt) {
    const n = this.n, R = this.r, m = this._m;
    const { px, py, pz, vx, vy, vz, state: st, owner: ow, glow } = this;
    const { _ox, _oy, _oz, _ux, _uy, _uz, _idle, _act, _invm, _wall, _tH, _tvn, _rf } = this;
    const A = this.anchor;
    const tsub = this.time - dt + (si + 1) * h;
    const drag = Math.exp(-DRAG[m] * h);
    const homeOn = (m === M_VAC || (m === M_BH && this.autoReform));
    const fHome1 = 1 - Math.exp(-HOME_C * h);
    const fHeld = 1 - Math.exp(-HELD_K * h);
    const fGrab = 1 - Math.exp(-GRAB_K * h);
    const homeY = A.y + BREATH_BOB * Math.sin(tsub * BREATH_BOB_W);
    const ph1 = tsub * 0.43, ph2 = tsub * 0.37, ph3 = tsub * 0.51;
    const H0 = this._hand[0], H1 = this._hand[1];
    const anyPull = H0.pull || H1.pull;
    const hasHead = this._hasHead, hx = this._hx, hy = this._hy, hz = this._hz;
    const aMaxH = HOME_AMAX * h;
    const kin = this._kin;
    for (let i = 0; i < n; i++) {
      const s = st[i];
      _wall[i] = 0; _tH[i] = 0; _tvn[i] = 0; this._tvm[i] = 0;
      if (s === DEAD || s === CONSUMING) { _act[i] = 0; continue; }
      if (_rf[i]) { _act[i] = 0; this._reformStep(i, tsub); continue; }
      let x = px[i], y = py[i], z = pz[i];
      let ux = vx[i], uy = vy[i], uz = vz[i];
      _act[i] = 1;
      if (s === FREE || s === SPAWNING) {
        _invm[i] = 1;
        this._rad[i] = s === SPAWNING ? R * clamp(this.scale[i], 0.15, 1) : R;
        ux *= drag; uy *= drag; uz *= drag;
        if (s === FREE && this._timer[i] > 0) {
          this._timer[i] -= h;
          const b = Math.exp(-VAC_BRAKE * h);
          ux *= b; uy *= b; uz *= b;
        }
        // ---- hand suction (black hole / vacuum) ----
        let pullK = 0;                                  // strongest suction steering rate on this orb
        let freed = false;                              // inside a pulling hand's release front
        if (anyPull) {
          let taken = false;
          for (let k = 0; k < 2 && !taken; k++) {
            const H = k === 0 ? H0 : H1;
            if (!H.pull) continue;
            let dx = H.csx - x, dy = H.csy - y, dz = H.csz - z;
            const d2 = dx * dx + dy * dy + dz * dz;
            const d = Math.sqrt(d2) + 1e-9;
            dx /= d; dy /= d; dz /= d;
            const sH = H.s;
            if (m === M_BH) {
              if (d < H.Rc && sH > 0.05) {
                st[i] = HELD; ow[i] = k; _idle[i] = 0; H.capt++; taken = true;
                break;
              }
              const infl = clamp(1.3 - d / BH_RANGE, 0.15, 1);
              if (d < H.Rc + BH_CROWD_BAND && si === S - 1) H.crowdAcc++;
              const vIn = clamp(BH_V0 * Math.sqrt(BH_D0 / d), BH_VIN_MIN, BH_VIN_MAX) * sH *
                (BH_DISC_INFLOW + (1 - BH_DISC_INFLOW) * smoothstep(H.Rc, H.Rc + BH_DISC_BAND, d));
              // vortex around the palm-normal axis: r = offset of the orb from the axis
              const ex = x - H.csx, ey = y - H.csy, ez = z - H.csz;
              const hax = ex * H.nx + ey * H.ny + ez * H.nz;          // height above the disc plane
              const rx = ex - H.nx * hax, ry = ey - H.ny * hax, rz = ez - H.nz * hax;
              const ra = Math.sqrt(rx * rx + ry * ry + rz * rz);
              let wx = H.vcx * infl + dx * vIn, wy = H.vcy * infl + dy * vIn, wz = H.vcz * infl + dz * vIn;
              if (ra > 1e-5) {
                let vt = ra < BH_RCORE ? BH_GAMMA * ra / (BH_RCORE * BH_RCORE) : BH_GAMMA / ra;
                if (vt > BH_VT_MAX) vt = BH_VT_MAX;
                vt *= sH * clamp(1.3 - d / BH_SWIRL_FAR, 0, 1) / ra;
                // tangent = normal × r (counter-clockwise seen from in front of the palm)
                wx += (H.ny * rz - H.nz * ry) * vt; wy += (H.nz * rx - H.nx * rz) * vt; wz += (H.nx * ry - H.ny * rx) * vt;
              }
              // near field: flatten toward the accretion-disc plane
              if (d < BH_DISC_R) {
                const fl = BH_DISC * sH * (1 - d / BH_DISC_R) * hax;
                wx -= H.nx * fl; wy -= H.ny * fl; wz -= H.nz * fl;
              }
              // tidal: steering ~ 1/d² (near side of the blob is torn off first), plus a floor for far orbs
              let kk = (BH_RESPONSE + (1 - BH_RESPONSE) * sH) * (BH_KT / Math.max(d * d, 0.0036) + BH_KF) * infl;
              if (kk > BH_KMAX) kk = BH_KMAX;
              if (d > H.front) kk *= FRONT_PREPULL; else freed = true;
              if (kk > pullK) pullK = kk;
              const f = 1 - Math.exp(-kk * h);
              ux += (wx - ux) * f; uy += (wy - uy) * f; uz += (wz - uz) * f;
              if (d < BH_CATCH) _idle[i] = 0;
              const vin = ux * dx + uy * dy + uz * dz;
              if (vin > 0 && d < 0.8) H.flux += infl * sH * vin;
            } else {
              // vacuum: a cone in front of the palm + an omni near field, straight in like liquid
              if (d < CONSUME_R && sH > 0.15) {
                this._consume(i, k);
                taken = true;
                break;
              }
              if (d > VAC_RANGE) continue;
              const cosA = -(dx * H.nx + dy * H.ny + dz * H.nz);
              const cone = smoothstep(-0.2, 0.6, cosA);
              const near = 1 - smoothstep(VAC_NEAR * 0.5, VAC_NEAR, d);
              const w = Math.max(cone, near) * (1 - smoothstep(VAC_RANGE0, VAC_RANGE, d));
              if (w <= 0.001) continue;
              const vIn = Math.min(VAC_VMAX, VAC_A / (d + 0.06)) * sH;
              const wx = H.vcx + dx * vIn, wy = H.vcy + dy * vIn, wz = H.vcz + dz * vIn;
              let kk = (VAC_RESPONSE + (1 - VAC_RESPONSE) * sH) * w * (VAC_KT / Math.max(d * d, 0.0036) + VAC_KF);
              if (kk > VAC_KMAX) kk = VAC_KMAX;
              if (d > H.front) kk *= FRONT_PREPULL; else freed = true;
              if (kk > pullK) pullK = kk;
              const f = 1 - Math.exp(-kk * h);
              ux += (wx - ux) * f; uy += (wy - uy) * f; uz += (wz - uz) * f;
              if (d < VAC_CATCH) _idle[i] = 0;
              const vin = ux * dx + uy * dy + uz * dz;
              if (vin > 0) H.flux += w * sH * vin;
            }
          }
          if (st[i] === CONSUMING) { _act[i] = 0; continue; }
        }

        // ---- blob home: spring-damper float back to the anchor, spiralling, then a breathing rest ----
        // (let go once a hand's release front has passed the orb; before that it clings, giving a little
        // with the pre-pull, so the blob bulges toward the hand and is then peeled off nearest-first)
        const homeRel = freed ? 0 : pullK > 0 ? 1 - pullK / PULL_HOME_RELEASE : 1;
        if (homeOn && st[i] !== HELD && homeRel > 0) {
          const idle = _idle[i] - HOME_STAGGER * this.seed[i] * (1 / 255);
          if (idle > HOME_IDLE0) {
            const gate = idle >= HOME_IDLE1 ? 1 : smoothstep(HOME_IDLE0, HOME_IDLE1, idle);
            const tx = A.x - x, ty = homeY - y, tz = A.z - z;
            const dist = Math.sqrt(tx * tx + ty * ty + tz * tz);
            let wx = tx * (HOME_K / HOME_C), wy = ty * (HOME_K / HOME_C), wz = tz * (HOME_K / HOME_C);
            const ws = dist * (HOME_K / HOME_C);
            if (ws > HOME_VMAX) { const f = HOME_VMAX / ws; wx *= f; wy *= f; wz *= f; }
            // swirl (far) + slow rotation (near) around the vertical axis through the anchor
            const sw = HOME_SWIRL_V * smoothstep(HOME_SWIRL_R0, HOME_SWIRL_R1, dist);
            const hd = Math.sqrt(tx * tx + tz * tz);
            if (hd > 1e-4) { const f = sw / hd; wx += -tz * f; wz += tx * f; }
            wx += -tz * BREATH_ROT; wz += tx * BREATH_ROT;
            // divergence-free shimmer (each component depends only on the other coordinates)
            wx += BREATH_FLOW * Math.sin(y * BREATH_FLOW_K + ph1);
            wy += BREATH_FLOW * Math.sin(z * BREATH_FLOW_K + ph2);
            wz += BREATH_FLOW * Math.sin(x * BREATH_FLOW_K + ph3);
            const f = (gate === 1 ? fHome1 : 1 - Math.exp(-HOME_C * gate * h)) * homeRel;
            let dvx = (wx - ux) * f, dvy = (wy - uy) * f, dvz = (wz - uz) * f;
            const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
            if (dv > aMaxH) { const g = aMaxH / dv; dvx *= g; dvy *= g; dvz *= g; }
            ux += dvx; uy += dvy; uz += dvz;
          }
        }
        // ---- comfort: limit the speed toward the face, nudge lingering orbs away ----
        if (hasHead && st[i] !== HELD) {
          const dx = x - hx, dy = y - hy, dz = z - hz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < HEAD_SOFT_R * HEAD_SOFT_R && d2 > 1e-8) {
            const d = Math.sqrt(d2), nx = dx / d, ny = dy / d, nz = dz / d;
            const vr = ux * nx + uy * ny + uz * nz;
            const allow = HEAD_SOFT_VMAX * clamp((d - HEAD_R) / (HEAD_SOFT_R - HEAD_R), 0, 1);
            if (-vr > allow) { const e = -vr - allow; ux += nx * e; uy += ny * e; uz += nz * e; }
            const nud = HEAD_NUDGE * h * (1 - d / HEAD_SOFT_R);
            ux += nx * nud; uy += ny * nud; uz += nz * nud;
          }
        }
      }
      if (st[i] === HELD) {
        // ---- held ball: carried with the core, packed, spinning ----
        const k = ow[i], H = k === 0 ? H0 : H1;
        _invm[i] = INVM_HELD; this._rad[i] = R;
        const ex = x - H.csx, ey = y - H.csy, ez = z - H.csz;
        const d = Math.sqrt(ex * ex + ey * ey + ez * ez);
        if (!H.hold || d > H.Rc + BH_KNOCK_PAD) {
          st[i] = FREE; ow[i] = NONE; _invm[i] = 1;
          this._relHand[i] = k; this._relTime[i] = this.time; _idle[i] = 0;
          ux += H.vcx - H.vsx; uy += H.vcy - H.vsy; uz += H.vcz - H.vsz;   // knocked out: real carrier (see _release)
        } else {
          // carried kinematically on the sim-frame carrier vs: the ball keeps up with the hand in a hit-stop
          ux += H.fsx; uy += H.fsy; uz += H.fsz;
          let wx = ux - H.vsx, wy = uy - H.vsy, wz = uz - H.vsz;
          const sH = H.s, kPack = PACK_K0 + PACK_K1 * sH;
          let inward = kPack * Math.max(0, d - PACK_SURF * H.ballR) + PACK_INNER * d;
          if (inward > PACK_VMAX) inward = PACK_VMAX;
          let tx = 0, ty = 0, tz = 0;
          if (d > 1e-6) { const f = -inward / d; tx = ex * f; ty = ey * f; tz = ez * f; }
          const sp = SPIN * (0.6 + 0.4 * sH);
          tx += sp * (H.ny * ez - H.nz * ey); ty += sp * (H.nz * ex - H.nx * ez); tz += sp * (H.nx * ey - H.ny * ex);
          wx += (tx - wx) * fHeld; wy += (ty - wy) * fHeld; wz += (tz - wz) * fHeld;
          ux = H.vsx + wx; uy = H.vsy + wy; uz = H.vsz + wz;
          _idle[i] = 0;
        }
      } else if (s === GRABBED) {
        // ---- sculpt chunk: follow the hand frame (translation + rotation), or the pinch point ----
        // (hand velocities are real; × kin = per sim-second, so the chunk keeps up with the hand in a hit-stop)
        const k = ow[i], H = k === 0 ? H0 : H1;
        _invm[i] = INVM_GRAB; this._rad[i] = R;
        let tx, ty, tz, tvx, tvy, tvz;
        if (this._gt[i] === 0) {
          const M = H.m, ox = this._gx[i], oy = this._gy[i], oz = this._gz[i];
          const rx = M[0] * ox + M[1] * oy + M[2] * oz;
          const ry = M[3] * ox + M[4] * oy + M[5] * oz;
          const rz = M[6] * ox + M[7] * oy + M[8] * oz;
          tx = H.gsx + rx; ty = H.gsy + ry; tz = H.gsz + rz;
          tvx = (H.gvx + H.wy * rz - H.wz * ry) * kin; tvy = (H.gvy + H.wz * rx - H.wx * rz) * kin; tvz = (H.gvz + H.wx * ry - H.wy * rx) * kin;
        } else {
          tx = H.qsx + this._gx[i]; ty = H.qsy + this._gy[i]; tz = H.qsz + this._gz[i];
          tvx = H.qvx * kin; tvy = H.qvy * kin; tvz = H.qvz * kin;
        }
        const wx = tvx + (tx - x) * GRAB_KPOS, wy = tvy + (ty - y) * GRAB_KPOS, wz = tvz + (tz - z) * GRAB_KPOS;
        ux += (wx - ux) * fGrab; uy += (wy - uy) * fGrab; uz += (wz - uz) * fGrab;
        _idle[i] = 0;
      }
      // ---- predict ----
      _ux[i] = ux; _uy[i] = uy; _uz[i] = uz;
      vx[i] = ux; vy[i] = uy; vz[i] = uz;
      _ox[i] = x; _oy[i] = y; _oz[i] = z;
      px[i] = x + ux * h; py[i] = y + uy * h; pz[i] = z + uz * h;
    }
  }

  /** Kinematic spiral home for one reforming orb. */
  _reformStep(i, tsub) {
    const A = this.anchor;
    const u = (tsub - this._rfT[i]) / REFORM_DUR;
    const px = this.px, py = this.py, pz = this.pz;
    this._ox[i] = px[i]; this._oy[i] = py[i]; this._oz[i] = pz[i];
    if (u <= 0) return;
    const rx = this._rx[i], ry = this._ry[i], rz = this._rz[i];
    if (u >= 1) {
      px[i] = A.x + rx; py[i] = A.y + ry; pz[i] = A.z + rz;
      this._rf[i] = 0; this._reforming--;
      this.vx[i] = this.vy[i] = this.vz[i] = 0;
      this._ox[i] = px[i]; this._oy[i] = py[i]; this._oz[i] = pz[i];
      return;
    }
    const e = easeInOutCubic(u), sp = this._rfS[i];
    // lerp from the start offset to the target pre-rotated by -spin, while rotating by spin * e: a spiral
    const c0 = Math.cos(-sp), s0 = Math.sin(-sp);
    const trx = c0 * rx + s0 * rz, trz = -s0 * rx + c0 * rz;
    const sx = this._ax[i] - A.x, sy = this._ay[i] - A.y, sz = this._az[i] - A.z;
    const lx = sx + (trx - sx) * e, ly = sy + (ry - sy) * e, lz = sz + (trz - sz) * e;
    const c1 = Math.cos(sp * e), s1 = Math.sin(sp * e);
    px[i] = A.x + c1 * lx + s1 * lz; py[i] = A.y + ly; pz[i] = A.z - s1 * lx + c1 * lz;
  }

  _consume(i, k) {
    const st = this.state;
    st[i] = CONSUMING; this.owner[i] = k;
    this._timer[i] = 0;
    this._ax[i] = this.px[i]; this._ay[i] = this.py[i]; this._az[i] = this.pz[i];
    this.glow[i] = GLOW_MAX;
    const special = this.kind[i] === 1;
    this.score += special ? 5 : 1;
    this.combo++;
    this._comboT = 0;
    const e = this._csN < EV_CONSUME ? this._ev('consume') : null;
    if (e) {
      this._csN++;
      e.hand = k; e.x = this.px[i]; e.y = this.py[i]; e.z = this.pz[i];
      e.special = special; e.combo = this.combo;
      this._colorOf(i, e);
    }
  }

  _colorOf(i, e) {
    let c;
    if (this.kind[i] === 1) c = this._accent;
    else if (this._rainbow) {
      // hue from seed (same idea as the Prism view), full saturation
      const hh = (this.seed[i] / 256) * 6, x = 1 - Math.abs((hh % 2) - 1);
      let r = 0, g = 0, b = 0;
      if (hh < 1) { r = 1; g = x; } else if (hh < 2) { r = x; g = 1; } else if (hh < 3) { g = 1; b = x; }
      else if (hh < 4) { g = x; b = 1; } else if (hh < 5) { r = x; b = 1; } else { r = 1; b = x; }
      e.r = srgbToLinear(r); e.g = srgbToLinear(g); e.b = srgbToLinear(b);
      return;
    } else c = this._base[this.seed[i] % this._base.length];
    e.r = c[0]; e.g = c[1]; e.b = c[2];
  }

  /* ================= collision detection ================= */

  /**
   * Spatial hash -> candidate pair list of active orbs. Cells are keyed by a packed integer (10 bits per axis,
   * wrapping every 1024 cells — far bigger than the glass box) in linked-list buckets. Work is done per occupied
   * cell: its own pairs plus the 13 "forward" neighbour cells, so each bucket is walked ~once per cell, not per orb.
   */
  _buildPairs() {
    const n = this.n, px = this.px, py = this.py, pz = this.pz, act = this._act;
    const head = this._head, next = this._next, key = this._key, done = this._done, mem = this._mem;
    const sculpt = this._m === M_SCULPT;
    const inv = sculpt ? this._invCellS : this._invCell;
    const rr = (sculpt ? CELL_MUL_SCULPT : CELL_MUL) * this.r, maxD2 = rr * rr;
    const SH = 32 - HASH_BITS;
    head.fill(-1);
    for (let i = 0; i < n; i++) {
      if (!act[i]) { done[i] = 1; continue; }
      done[i] = 0;
      const k = (Math.floor(px[i] * inv) & 1023) | ((Math.floor(py[i] * inv) & 1023) << 10) | ((Math.floor(pz[i] * inv) & 1023) << 20);
      key[i] = k;
      const hsh = Math.imul(k, 0x9E3779B1) >>> SH;
      next[i] = head[hsh]; head[hsh] = i;
    }
    const pa = this._pa, pb = this._pb;
    let np = 0;
    for (let i0 = 0; i0 < n; i0++) {
      if (done[i0]) continue;
      const k = key[i0];
      // members of this cell
      let M = 0;
      for (let j = head[Math.imul(k, 0x9E3779B1) >>> SH]; j >= 0; j = next[j]) {
        if (key[j] === k) { mem[M++] = j; done[j] = 1; }
      }
      // pairs inside the cell
      for (let a = 0; a < M; a++) {
        const i = mem[a], xi = px[i], yi = py[i], zi = pz[i];
        for (let b = a + 1; b < M; b++) {
          const j = mem[b];
          const dx = px[j] - xi, dy = py[j] - yi, dz = pz[j] - zi;
          if (dx * dx + dy * dy + dz * dz < maxD2 && np < MAX_PAIRS) { pa[np] = i; pb[np] = j; np++; }
        }
      }
      // pairs with the forward neighbour cells
      const ix = k & 1023, iy = (k >> 10) & 1023, iz = (k >> 20) & 1023;
      for (let q = 0; q < 13; q++) {
        const nk = ((ix + NB_X[q]) & 1023) | (((iy + NB_Y[q]) & 1023) << 10) | (((iz + NB_Z[q]) & 1023) << 20);
        for (let j = head[Math.imul(nk, 0x9E3779B1) >>> SH]; j >= 0; j = next[j]) {
          if (key[j] !== nk) continue;
          const xj = px[j], yj = py[j], zj = pz[j];
          for (let a = 0; a < M; a++) {
            const i = mem[a];
            const dx = xj - px[i], dy = yj - py[i], dz = zj - pz[i];
            if (dx * dx + dy * dy + dz * dz < maxD2 && np < MAX_PAIRS) { pa[np] = i; pb[np] = j; np++; }
          }
        }
      }
    }
    this._np = np;
  }

  /** Per hand: active orbs inside the hand's bounding sphere (broadphase for the collider loop). */
  _candidates() {
    const n = this.n, px = this.px, py = this.py, pz = this.pz, act = this._act;
    for (let k = 0; k < 2; k++) {
      const H = this._hand[k];
      H.candN = 0;
      if (!H.colOn) continue;
      const bx = H.bx, by = H.by, bz = H.bz, br2 = H.br * H.br, cand = H.cand;
      const ghost = this._ghost, rel = this._relHand;
      let c = 0;
      for (let i = 0; i < n; i++) {
        if (!act[i]) continue;
        const dx = px[i] - bx, dy = py[i] - by, dz = pz[i] - bz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < br2) cand[c++] = i;
        else if (ghost[i] && rel[i] === k && dx * H.vx + dy * H.vy + dz * H.vz < GHOST_APPROACH * Math.sqrt(d2)) {
          ghost[i] = 0;                                     // the hand has moved off it (and isn't coming back): solid again
        }
      }
      H.candN = c;
    }
  }

  _solvePairs(first) {
    const np = this._np, pa = this._pa, pb = this._pb;
    const { px, py, pz, state: st, glow } = this;
    const { _invm, _ux, _uy, _uz, _idle, _rad } = this;
    const maxC = MAX_CORR_MUL * this.r;
    const bounce = this._m !== M_SCULPT;
    for (let k = 0; k < np; k++) {
      const i = pa[k], j = pb[k];
      let dx = px[j] - px[i], dy = py[j] - py[i], dz = pz[j] - pz[i];
      let d2 = dx * dx + dy * dy + dz * dz;
      const D = _rad[i] + _rad[j];
      if (d2 >= D * D) continue;
      const wi = _invm[i], wj = _invm[j], ws = wi + wj;
      if (ws <= 0) continue;
      if (d2 < 1e-14) { dx = 1e-7 * (1 + (i & 3)); dy = 1e-7 * (1 + (j & 3)); dz = 1e-7; d2 = dx * dx + dy * dy + dz * dz; }
      const d = Math.sqrt(d2);
      let over = D - d;
      if (over > maxC) over = maxC;
      const c = over / (d * ws);
      px[i] -= dx * c * wi; py[i] -= dy * c * wi; pz[i] -= dz * c * wi;
      px[j] += dx * c * wj; py[j] += dy * c * wj; pz[j] += dz * c * wj;
      if (first) {
        const nx = dx / d, ny = dy / d, nz = dz / d;
        const appr = (_ux[i] - _ux[j]) * nx + (_uy[i] - _uy[j]) * ny + (_uz[i] - _uz[j]) * nz;
        if (appr > CLICK_SPEED) {
          const si = st[i], sj = st[j];
          const bothHeld = (si === HELD || si === GRABBED) && (sj === HELD || sj === GRABBED);
          if (!bothHeld) {
            this._candClick(px[i] + dx * 0.5, py[i] + dy * 0.5, pz[i] + dz * 0.5, appr);
            const g = Math.min(0.6, appr * 0.12);
            glow[i] = Math.min(GLOW_MAX, glow[i] + g); glow[j] = Math.min(GLOW_MAX, glow[j] + g);
            if (appr > HARD_HIT) {
              if (si === FREE) _idle[i] = Math.min(_idle[i], HARD_HIT_IDLE);
              if (sj === FREE) _idle[j] = Math.min(_idle[j], HARD_HIT_IDLE);
            }
          }
          if (bounce && this._ni < MAX_IMPACTS && (si === FREE || si === SPAWNING) && (sj === FREE || sj === SPAWNING)) {
            const q = this._ni++;
            this._ia[q] = i; this._ib[q] = j;
            this._in[q * 4] = nx; this._in[q * 4 + 1] = ny; this._in[q * 4 + 2] = nz; this._in[q * 4 + 3] = appr;
          }
        }
      }
    }
  }

  _solveHands(first) {
    const { px, py, pz, state: st, owner: ow } = this;
    const { _relHand, _relTime, _ghost, _tH, _tnx, _tny, _tnz, _tvn, _trs, _tvm, _ux, _uy, _uz } = this;
    const R = this.r, tnow = this.time;
    for (let k = 0; k < 2; k++) {
      const H = this._hand[k];
      if (!H.colOn || H.candN === 0) continue;
      const col = H.col, cn = H.colN, cand = H.cand, nc = H.candN;
      for (let q = 0; q < nc; q++) {
        const i = cand[q];
        const s = st[i];
        if ((s === HELD || s === GRABBED) && ow[i] === k) continue;   // the fist never fights its own ball
        if (s === CONSUMING || s === DEAD) continue;
        let x = px[i], y = py[i], z = pz[i];
        if (_relHand[i] === k) {
          // just let go: pass through that hand (the opening fingers never scatter the ball / clay / stream);
          // ghosts stay ghosts until the hand has moved off them (see _candidates)
          const age = tnow - _relTime[i];
          if (age < REL_IGNORE || (_ghost[i] && age < GHOST_MAX)) continue;
        }
        for (let c = 0; c < cn; c++) {
          const o = c * 7;
          const dx = x - col[o], dy = y - col[o + 1], dz = z - col[o + 2];
          const rr = col[o + 3] + R;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= rr * rr) continue;
          let d = Math.sqrt(d2), nx, ny, nz;
          if (d > 1e-7) { nx = dx / d; ny = dy / d; nz = dz / d; } else { nx = 0; ny = 1; nz = 0; d = 0; }
          x = col[o] + nx * rr; y = col[o + 1] + ny * rr; z = col[o + 2] + nz * rr;
          const cvx = col[o + 4], cvy = col[o + 5], cvz = col[o + 6];
          const cvm = cvx * cvx + cvy * cvy + cvz * cvz;
          if (!_tH[i] || cvm > _tvm[i]) _tvm[i] = cvm;
          if (first) {
            const cvn = col[o + 4] * nx + col[o + 5] * ny + col[o + 6] * nz;
            if (!_tH[i] || _tH[i] !== k + 1 || cvn > _tvn[i]) {
              _tH[i] = k + 1; _tnx[i] = nx; _tny[i] = ny; _tnz[i] = nz; _tvn[i] = cvn;
              _trs[i] = cvn - (_ux[i] * nx + _uy[i] * ny + _uz[i] * nz);
            }
          }
        }
        px[i] = x; py[i] = y; pz[i] = z;
      }
    }
  }

  _solveHeadBox() {
    const n = this.n, R = this.r;
    const { px, py, pz, _act, _rf, _wall } = this;
    const b = this.box, bc = b.cos, bs = b.sin;
    const lxm = b.hx - R, lym = b.hy - R, lzm = b.hz - R;
    const hasHead = this._hasHead, hx = this._hx, hy = this._hy, hz = this._hz;
    const hr = HEAD_R + R, hr2 = hr * hr;
    for (let i = 0; i < n; i++) {
      const a = _act[i];
      if (!a && !_rf[i]) continue;
      let x = px[i], y = py[i], z = pz[i];
      if (a && hasHead) {
        const dx = x - hx, dy = y - hy, dz = z - hz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < hr2) {
          const d = Math.sqrt(d2);
          if (d > 1e-6) { const f = hr / d; x = hx + dx * f; y = hy + dy * f; z = hz + dz * f; }
          else { y = hy + hr; }
          _wall[i] |= 64;
        }
      }
      // glass box in its yawed local frame: local = R(-yaw) (p - c)
      const dx = x - b.cx, dz = z - b.cz;
      let lx = bc * dx - bs * dz, ly = y - b.cy, lz = bs * dx + bc * dz;
      let w = 0;
      if (lx > lxm) { lx = lxm; w |= 1; } else if (lx < -lxm) { lx = -lxm; w |= 2; }
      if (ly > lym) { ly = lym; w |= 4; } else if (ly < -lym) { ly = -lym; w |= 8; }
      if (lz > lzm) { lz = lzm; w |= 16; } else if (lz < -lzm) { lz = -lzm; w |= 32; }
      if (w) {
        _wall[i] |= w;
        x = b.cx + bc * lx + bs * lz; y = b.cy + ly; z = b.cz - bs * lx + bc * lz;
      }
      px[i] = x; py[i] = y; pz[i] = z;
    }
  }

  /* ================= velocity update ================= */

  _velocities(h) {
    const n = this.n, R = this.r, inv = 1 / h, m = this._m;
    const { px, py, pz, vx, vy, vz, state: st, glow } = this;
    const { _ox, _oy, _oz, _ux, _uy, _uz, _act, _rf, _wall, _tH, _tnx, _tny, _tnz, _tvn, _trs, _idle } = this;
    const b = this.box, bc = b.cos, bs = b.sin;
    const A = this.anchor;
    const handBounce = m === M_SCULPT ? 0 : HAND_BOUNCE;
    const homeOn = (m === M_VAC || (m === M_BH && this.autoReform));
    for (let i = 0; i < n; i++) {
      if (!_act[i]) {
        if (_rf[i]) { vx[i] = (px[i] - _ox[i]) * inv; vy[i] = (py[i] - _oy[i]) * inv; vz[i] = (pz[i] - _oz[i]) * inv; }
        continue;
      }
      let x = (px[i] - _ox[i]) * inv, y = (py[i] - _oy[i]) * inv, z = (pz[i] - _oz[i]) * inv;
      const s = st[i];
      // ---- glass: reflect the incoming normal velocity, a touch of friction ----
      const wb = _wall[i], w = wb & 63;
      if (w) {
        const ux = _ux[i], uz = _uz[i];
        const lux = bc * ux - bs * uz, luy = _uy[i], luz = bs * ux + bc * uz;   // incoming, box-local
        let lx = bc * x - bs * z, ly = y, lz = bs * x + bc * z;                 // derived, box-local
        const free = s === FREE || s === SPAWNING;
        const e = free ? WALL_RESTITUTION : 0;
        let best = 0, bnx = 0, bny = 0, bnz = 0;
        // per axis: incoming outward speed vin (>0), then velocity = -e * vin inward
        // (and never faster inward than that + DEPEN_V: clamping a deep orb back must not launch it)
        if (w & 3) {
          const sg = (w & 1) ? 1 : -1, vin = lux * sg;
          const out = vin > WALL_BOUNCE_MIN ? -e * vin : 0;
          if (lx * sg > out || lx * sg < out - DEPEN_V) lx = (lx * sg > out ? out : out - DEPEN_V) * sg;
          if (vin > best) { best = vin; bnx = -sg; bny = 0; bnz = 0; }
        }
        if (w & 12) {
          const sg = (w & 4) ? 1 : -1, vin = luy * sg;
          const out = vin > WALL_BOUNCE_MIN ? -e * vin : 0;
          if (ly * sg > out || ly * sg < out - DEPEN_V) ly = (ly * sg > out ? out : out - DEPEN_V) * sg;
          if (vin > best) { best = vin; bnx = 0; bny = -sg; bnz = 0; }
        }
        if (w & 48) {
          const sg = (w & 16) ? 1 : -1, vin = luz * sg;
          const out = vin > WALL_BOUNCE_MIN ? -e * vin : 0;
          if (lz * sg > out || lz * sg < out - DEPEN_V) lz = (lz * sg > out ? out : out - DEPEN_V) * sg;
          if (vin > best) { best = vin; bnx = 0; bny = 0; bnz = -sg; }
        }
        // tangential friction (the normal component was just set; scaling all is close enough at 5 %)
        lx *= 1 - WALL_FRICTION * ((w & 3) ? 0 : 1);
        ly *= 1 - WALL_FRICTION * ((w & 12) ? 0 : 1);
        lz *= 1 - WALL_FRICTION * ((w & 48) ? 0 : 1);
        x = bc * lx + bs * lz; y = ly; z = -bs * lx + bc * lz;
        if (best > WALL_EVENT_SPEED) {
          // contact point on the glass, inward normal in world space
          const wnx = bc * bnx + bs * bnz, wny = bny, wnz = -bs * bnx + bc * bnz;
          this._candWall(px[i] - wnx * R, py[i] - wny * R, pz[i] - wnz * R, wnx, wny, wnz, best);
          glow[i] = Math.min(GLOW_MAX, glow[i] + Math.min(0.7, best * 0.15));
          if (best > HARD_HIT && free) _idle[i] = Math.min(_idle[i], HARD_HIT_IDLE);
        }
      }
      // ---- hand swats: launch a little faster than the hand pushes (not in sculpt) ----
      if (_tH[i]) {
        const nx = _tnx[i], ny = _tny[i], nz = _tnz[i], cvn = _tvn[i];
        const want = cvn > 0 ? cvn * (1 + handBounce * smoothstep(HAND_BOUNCE_V0, HAND_BOUNCE_V1, cvn)) : 0;
        const vn = x * nx + y * ny + z * nz;
        if (cvn > 0 && vn < want) { const e = want - vn; x += nx * e; y += ny * e; z += nz * e; }
        else if (vn > want + DEPEN_V) { const e = vn - want - DEPEN_V; x -= nx * e; y -= ny * e; z -= nz * e; }
        // a hand can't make an orb faster than it was, or than the hand × (1 + bounce): de-penetration adds nothing
        const lim = Math.max(Math.sqrt(_ux[i] * _ux[i] + _uy[i] * _uy[i] + _uz[i] * _uz[i]),
          Math.sqrt(this._tvm[i]) * (1 + handBounce)) + DEPEN_V;
        const sp2t = x * x + y * y + z * z;
        if (sp2t > lim * lim) { const f = lim / Math.sqrt(sp2t); x *= f; y *= f; z *= f; }
        // homing orb pinned against a hand: slide around it instead of waiting there
        if (homeOn && s === FREE && _idle[i] > HOME_IDLE0) {
          if ((this._stuck[i] += h) > HOME_STUCK_T) {
            this._stuck[i] = 0;
            this._relHand[i] = _tH[i] - 1; this._relTime[i] = this.time - REL_IGNORE; this._ghost[i] = 1;
          }
          let hx = A.x - px[i], hy = A.y - py[i], hz = A.z - pz[i];
          const hl = Math.sqrt(hx * hx + hy * hy + hz * hz);
          if (hl > 0.02) {
            hx /= hl; hy /= hl; hz /= hl;
            const dn = hx * nx + hy * ny + hz * nz;
            if (dn < 0) {
              let tx = hx - nx * dn, ty = hy - ny * dn, tz = hz - nz * dn;
              let tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
              if (tl < 0.2) {
                // home is straight through the hand: pick a fixed per-orb sideways direction
                const a = this.seed[i] * 0.0245;
                tx = Math.cos(a) * (Math.abs(ny) < 0.9 ? -nz : 1); ty = Math.abs(ny) < 0.9 ? 0 : -nz * Math.cos(a);
                tz = Math.cos(a) * (Math.abs(ny) < 0.9 ? nx : 0) + Math.sin(a) * ny;
                const d2 = tx * nx + ty * ny + tz * nz;
                tx -= nx * d2; ty -= ny * d2; tz -= nz * d2;
                tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
              }
              if (tl > 1e-6) { const f = HOME_SLIP_V * -dn / tl; x += tx * f; y += ty * f; z += tz * f; }
            }
          }
        }
        const rs = _trs[i];
        if (rs > TOUCH_SPEED) {
          this._candTouch(_tH[i] - 1, px[i], py[i], pz[i], rs);
          glow[i] = Math.min(GLOW_MAX, glow[i] + Math.min(0.8, rs * 0.25));
          if (rs > HARD_HIT && s === FREE) _idle[i] = 0;
        }
      }
      if (wb & 64) {
        const dx = px[i] - this._hx, dy = py[i] - this._hy, dz = pz[i] - this._hz;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > 1e-6) {
          const vr = (x * dx + y * dy + z * dz) / d;
          if (vr > DEPEN_V) { const e = (vr - DEPEN_V) / d; x -= dx * e; y -= dy * e; z -= dz * e; }
        }
      }
      if (!_tH[i] && this._stuck[i] > 0) this._stuck[i] = Math.max(0, this._stuck[i] - h);
      // ---- cap + NaN guard ----
      const sp2 = x * x + y * y + z * z;
      if (!(sp2 < MAX_SPEED * MAX_SPEED)) {
        if (sp2 === sp2 && sp2 !== Infinity) { const f = MAX_SPEED / Math.sqrt(sp2); x *= f; y *= f; z *= f; }
        else {
          x = y = z = 0;
          if (!(px[i] === px[i] && py[i] === py[i] && pz[i] === pz[i])) {
            px[i] = A.x + this._rx[i]; py[i] = A.y + this._ry[i]; pz[i] = A.z + this._rz[i];
          }
        }
      }
      vx[i] = x; vy[i] = y; vz[i] = z;
    }
    // ---- free–free orb impacts: a little restitution so marbles clink apart ----
    const ni = this._ni, ia = this._ia, ib = this._ib, In = this._in;
    for (let q = 0; q < ni; q++) {
      const i = ia[q], j = ib[q], o = q * 4;
      const nx = In[o], ny = In[o + 1], nz = In[o + 2], appr = In[o + 3];
      const sep = (vx[j] - vx[i]) * nx + (vy[j] - vy[i]) * ny + (vz[j] - vz[i]) * nz;
      const want = ORB_RESTITUTION * appr;
      if (sep < want) {
        const e = 0.5 * (want - sep);
        vx[i] -= nx * e; vy[i] -= ny * e; vz[i] -= nz * e;
        vx[j] += nx * e; vy[j] += ny * e; vz[j] += nz * e;
      }
    }
  }

  /**
   * Sculpt clay, applied to velocities before the predict step (using the previous substep's pair list) so the
   * reported velocity is real motion: touching orbs share velocity (viscous), near neighbours stick.
   */
  _clay(h) {
    const R = this.r;
    const { px, py, pz, vx, vy, vz, _act: act } = this;
    const np = this._np, pa = this._pa, pb = this._pb, invm = this._invm;
    const D = 2 * R, DV = D * 1.08, DC = COH_R * R, coh = COH_A * h;
    for (let k = 0; k < np; k++) {
      const i = pa[k], j = pb[k];
      if (!act[i] || !act[j]) continue;
      const dx = px[j] - px[i], dy = py[j] - py[i], dz = pz[j] - pz[i];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= DC * DC || d2 < 1e-14) continue;
      const wi = invm[i], wj = invm[j], ws = wi + wj;
      if (ws <= 0) continue;
      const d = Math.sqrt(d2);
      if (d < DV) {
        const f = VISC / ws;
        const ex = (vx[j] - vx[i]) * f, ey = (vy[j] - vy[i]) * f, ez = (vz[j] - vz[i]) * f;
        vx[i] += ex * wi; vy[i] += ey * wi; vz[i] += ez * wi;
        vx[j] -= ex * wj; vy[j] -= ey * wj; vz[j] -= ez * wj;
      }
      if (d > D) {
        // stickiness: 0 at contact (so it never fights the contact constraint -> no jitter), peaks a
        // quarter of the way out, fades to 0 at COH_R
        const u = (d - D) / (DC - D);
        const g = coh * Math.min(1, 4 * u) * (1 - u) / (d * ws);
        vx[i] += dx * g * wi; vy[i] += dy * g * wi; vz[i] += dz * g * wi;
        vx[j] -= dx * g * wj; vy[j] -= dy * g * wj; vz[j] -= dz * g * wj;
      }
    }
  }

  /* ================= per-frame bookkeeping ================= */

  _post(dt) {
    const n = this.n, R = this.r, A = this.anchor;
    const { px, py, pz, vx, vy, vz, state: st, owner: ow, glow, scale } = this;
    const { _idle, _timer, _ax, _ay, _az } = this;
    const decay = Math.exp(-GLOW_DECAY * dt), rise = 1 - Math.exp(-GLOW_RISE * dt);
    let held0 = 0, held1 = 0, alive = 0;
    let cx = 0, cy = 0, cz = 0, cn = 0;
    const near2 = BLOB_NEAR * BLOB_NEAR;
    const vac = this._m === M_VAC;
    for (let i = 0; i < n; i++) {
      const s = st[i];
      if (s === DEAD) {
        _timer[i] -= dt;
        if (_timer[i] <= 0) this._spawn(i);
        else continue;
      } else if (s === CONSUMING) {
        // shrink into the core over CONSUME_T, then vanish
        const H = this._hand[ow[i]] || this._hand[0];
        _timer[i] += dt;
        const u = Math.min(1, _timer[i] / CONSUME_T), e = u * u;
        const ox = px[i], oy = py[i], oz = pz[i];
        px[i] = _ax[i] + (H.c1x - _ax[i]) * e; py[i] = _ay[i] + (H.c1y - _ay[i]) * e; pz[i] = _az[i] + (H.c1z - _az[i]) * e;
        vx[i] = (px[i] - ox) / dt; vy[i] = (py[i] - oy) / dt; vz[i] = (pz[i] - oz) / dt;
        scale[i] = 1 - u;
        if (u >= 1) { this._kill(i); continue; }
        if (ow[i] === 0) held0++; else held1++;
        alive++;
        continue;
      }
      alive++;
      if (st[i] === SPAWNING) {
        _timer[i] += dt;
        const u = Math.min(1, _timer[i] / SPAWN_T);
        scale[i] = Math.max(0, easeOutBack(u));
        if (u >= 1) { st[i] = FREE; scale[i] = 1; _timer[i] = 0; }
      }
      const s2 = st[i];
      if (s2 === HELD || s2 === GRABBED) { if (ow[i] === 0) held0++; else held1++; }
      else _idle[i] += dt;
      // glow: decays toward a speed-based floor
      const x = vx[i], y = vy[i], z = vz[i];
      const sp = Math.sqrt(x * x + y * y + z * z);
      let gT = Math.min(1.1, sp * GLOW_SPEED);
      if (s2 === HELD) gT = Math.max(gT, GLOW_HELD0 + GLOW_HELD1 * this._hand[ow[i]].s);
      else if (s2 === GRABBED) gT = Math.max(gT, 0.45);
      const g = glow[i];
      glow[i] = g > gT ? gT + (g - gT) * decay : g + (gT - g) * rise;
      // blob centroid
      if (s2 === FREE || s2 === SPAWNING) {
        const dx = px[i] - A.x, dy = py[i] - A.y, dz = pz[i] - A.z;
        if (dx * dx + dy * dy + dz * dz < near2) { cx += px[i]; cy += py[i]; cz += pz[i]; cn++; }
      }
    }
    this.held[0] = held0; this.held[1] = held1;
    this.alive = alive;
    this._nearCount = cn;
    const C = this.centroid;
    if (cn > 0) {
      C.x = cx / cn; C.y = cy / cn; C.z = cz / cn;
      let r2 = 0;
      for (let i = 0; i < n; i++) {
        const s = st[i];
        if (s !== FREE && s !== SPAWNING) continue;
        const dx = px[i] - A.x, dy = py[i] - A.y, dz = pz[i] - A.z;
        if (dx * dx + dy * dy + dz * dz >= near2) continue;
        const ex = px[i] - C.x, ey = py[i] - C.y, ez = pz[i] - C.z;
        r2 += ex * ex + ey * ey + ez * ez;
      }
      // a uniform ball has rms radius sqrt(3/5) of its edge radius
      this.blobRadius = Math.sqrt((r2 / cn) * (5 / 3)) + R;
    } else { C.x = A.x; C.y = A.y; C.z = A.z; this.blobRadius = 0; }

    for (let k = 0; k < 2; k++) {
      const H = this._hand[k];
      const target = clamp(H.flux / (INFLOW_NORM * SUBSTEPS), 0, 1);
      this.inflow[k] += (target - this.inflow[k]) * (1 - Math.exp(-INFLOW_SMOOTH * dt));
      if (this.inflow[k] < 1e-4) this.inflow[k] = 0;
      this.ballR[k] = this._m === M_VAC ? 0 : H.ballR;
    }
    if (vac || this.combo > 0) {
      this._comboT += dt;
      if (this._comboT > COMBO_T) this.combo = 0;
    }
    if (this._reforming < 0) this._reforming = 0;
  }

  _spawn(i) {
    const A = this.anchor, R = this.r;
    // on the surface of the current blob (or in its slot when the blob is empty)
    const rb = Math.max(R * Math.cbrt(Math.max(1, this._nearCount) / 0.62), R * 1.5) + R * 0.3;
    const uz = this._rand() * 2 - 1, ua = this._rand() * 6.283185307179586, ur = Math.sqrt(Math.max(0, 1 - uz * uz));
    this.px[i] = A.x + ur * Math.cos(ua) * rb;
    this.py[i] = A.y + uz * rb;
    this.pz[i] = A.z + ur * Math.sin(ua) * rb;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this.state[i] = SPAWNING; this.owner[i] = NONE;
    this.scale[i] = 0; this.glow[i] = 1; this._timer[i] = 0;
    this._idle[i] = 100; this._relHand[i] = NONE;
    this.kind[i] = this._rand() < ACCENT_FRAC ? 1 : 0;
    if (this._spN < EV_SPAWN) {
      const e = this._ev('spawn');
      if (e) { this._spN++; e.x = this.px[i]; e.y = this.py[i]; e.z = this.pz[i]; }
    }
  }

  /* ================= events ================= */

  _beginEvents() {
    this.events.length = 0;
    const pl = this._poolList;
    for (let k = 0; k < pl.length; k++) pl[k].i = 0;
    this._clkN = 0; this._wlN = 0; this._tcN = 0; this._spN = 0; this._csN = 0;
    if (this._pendingReform) { this._pendingReform = false; this._ev('reform'); }
  }

  _ev(type) {
    const p = this._pool[type];
    if (p.i >= p.a.length) return null;
    const e = p.a[p.i++];
    this.events.push(e);
    return e;
  }

  // keep the strongest N candidates of each capped kind
  _candClick(x, y, z, speed) {
    const b = this._clk;
    let slot = this._clkN;
    if (slot >= EV_CLICK) {
      let mi = 0;
      for (let q = 1; q < EV_CLICK; q++) if (b[q * 4 + 3] < b[mi * 4 + 3]) mi = q;
      if (b[mi * 4 + 3] >= speed) return;
      slot = mi;
    } else this._clkN++;
    b[slot * 4] = x; b[slot * 4 + 1] = y; b[slot * 4 + 2] = z; b[slot * 4 + 3] = speed;
  }

  _candWall(x, y, z, nx, ny, nz, speed) {
    const b = this._wl;
    let slot = this._wlN;
    if (slot >= EV_WALL) {
      let mi = 0;
      for (let q = 1; q < EV_WALL; q++) if (b[q * 7 + 6] < b[mi * 7 + 6]) mi = q;
      if (b[mi * 7 + 6] >= speed) return;
      slot = mi;
    } else this._wlN++;
    const o = slot * 7;
    b[o] = x; b[o + 1] = y; b[o + 2] = z; b[o + 3] = nx; b[o + 4] = ny; b[o + 5] = nz; b[o + 6] = speed;
  }

  _candTouch(hand, x, y, z, speed) {
    const b = this._tc;
    let slot = this._tcN;
    if (slot >= EV_TOUCH) {
      let mi = 0;
      for (let q = 1; q < EV_TOUCH; q++) if (b[q * 5 + 4] < b[mi * 5 + 4]) mi = q;
      if (b[mi * 5 + 4] >= speed) return;
      slot = mi;
    } else this._tcN++;
    const o = slot * 5;
    b[o] = hand; b[o + 1] = x; b[o + 2] = y; b[o + 3] = z; b[o + 4] = speed;
  }

  _endEvents() {
    for (let q = 0; q < this._clkN; q++) {
      const e = this._ev('click'); if (!e) break;
      const o = q * 4, b = this._clk;
      e.x = b[o]; e.y = b[o + 1]; e.z = b[o + 2]; e.speed = b[o + 3];
    }
    for (let q = 0; q < this._wlN; q++) {
      const e = this._ev('wall'); if (!e) break;
      const o = q * 7, b = this._wl;
      e.x = b[o]; e.y = b[o + 1]; e.z = b[o + 2]; e.nx = b[o + 3]; e.ny = b[o + 4]; e.nz = b[o + 5]; e.speed = b[o + 6];
    }
    for (let q = 0; q < this._tcN; q++) {
      const e = this._ev('touch'); if (!e) break;
      const o = q * 5, b = this._tc;
      e.hand = b[o]; e.x = b[o + 1]; e.y = b[o + 2]; e.z = b[o + 3]; e.speed = b[o + 4];
    }
  }
}
