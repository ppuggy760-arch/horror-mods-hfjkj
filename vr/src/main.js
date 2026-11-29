// ORBHOLE — main.js: bootstrap, renderer, XR sessions, the frame loop, event routing, settings and test hooks.
//
// Frame order: hands -> menu -> sim.step(dt × timeScale, input, dt) -> sim events to audio / fx / env / hud ->
// audio.setHand + audio.update -> views -> render. Desktop and XR share every step except input:
//   XR       HandTracker reads the XR frame; the head pose comes from the viewer pose.
//   desktop  HandTracker runs synthetic hands only (tests); DesktopInput is the mouse / touch hand and owns the
//            camera. The landing page is the live scene: the blob idles and the mouse can already play with it.
// Hit-stop: a big explosion dips the sim (and the effects) to 0.3× speed and eases back over 0.35 s. The sim also
// gets the real dt, so hand velocities (throws, blasts) stay real while the held ball keeps up with the hand.
// XR session care: a hidden / blurred session freezes the scene and suspends audio; a reference-space reset
// re-anchors; a quality governor trades foveation, frame rate and framebuffer scale for a steady frame rate.
// Onboarding in XR is event driven (see "XR hints + onboarding"). On the landing page, idle time pre-bakes the
// audio samples and warms the sim / gesture JIT on scratch objects, so the first gesture and blast never hitch.
// Nothing in the per-frame path allocates: hand / audio / env inputs are preallocated objects reused every frame.
//
// window.__ORB test hooks (see the bottom of this file): pause(bool), frame(n, dt, {render}), synth(i, params),
// setMode, setTheme, reform, recenter, perf.reset() / perf.report(), stats, and every module instance.
import * as THREE from 'three';
import {
  N, R, MODES, THEMES, themeById, hexToLinear,
  ANCHOR_FWD, ANCHOR_DOWN, ANCHOR_MIN_Y, ANCHOR_MAX_Y,
} from './config.js';
import { OrbSim, ORB } from './sim.js';
import { HandTracker, makeHandPose, handFrameQuat } from './hands.js';
import { DesktopInput } from './desktop.js';
import { OrbsView } from './orbs-view.js';
import { FX } from './fx.js';
import { Environment } from './env.js';
import { HandsView } from './hands-view.js';
import { AudioEngine } from './audio.js';
import { Menu } from './menu.js';
import { HUD } from './hud.js';
import { DomUI } from './dom.js';

/* ---- renderer ---- */
const FOV = 60, NEAR = 0.02, FAR = 200;      // near 2 cm: hands and orbs come very close to the eyes
const EXPOSURE = 1.1;
const MAX_PIXEL_RATIO = 2;
const FOVEATION = 0.6;
/* ---- timing ---- */
const DT_DEFAULT = 1 / 72, DT_MAX = 0.1;     // s; the sim clamps further to MAX_DT
const HITSTOP_COUNT = 120;                   // an explosion launching more orbs than this freezes time a moment
const HITSTOP_SCALE = 0.3, HITSTOP_HOLD = 0.05, HITSTOP_EASE = 0.35;   // time scale, s at the bottom, s back to 1
/* ---- event routing ---- */
const RIPPLE_MIN_SPEED = 0.4;                // m/s: softer glass touches clink but don't ripple
const WALL_SPARK_SPEED = 2.0, WALL_SPARKS_PER_FRAME = 2;
const INFLOW_MIN = 0.02;                     // inflow motes while sim.inflow is above this
const HAND_ACTIVE_STRENGTH = 0.02;
/* ---- HUD hints + onboarding in XR (see "XR hints + onboarding") ---- */
const HINT_SECS = 8, HINT_SHORT = 5;         // s: a mode hint; the shorter one returning players get
const MENU_HINT_DELAY = 45;                  // s into the session before the wrist-menu hint ...
const MENU_HINT_AFTER_BLAST = 1.5;           // ... or this long after the second explosion, whichever is first
const MENU_HINT_SECS = 7;
const MENU_HINT = 'Look at your left wrist like a watch,\nthen tap the glowing button with your right finger.';
const MENU_HINT_CTRL = 'Press X / Y or A / B to open the menu.';
const NO_HANDS_SECS = 3;                     // s with neither a hand nor a controller before saying so
const NO_HANDS_HINT = 'No hands detected: turn on Settings ›\nMovement tracking › Hand tracking,\nor pick up a controller.';
const NO_HANDS_DENIED = 'Hand tracking was not granted to this page.\nPick up a controller, or allow hand tracking\nand enter again.';
const CONTROLLER_HINT = 'Squeeze to pull · let go fast to explode\nX/Y or A/B opens the menu';
const CONTROLLER_SECS = 8;
// Black Hole tutorial (first session): fist -> (pull) -> snap -> (after) -> again -> done. [hands, controllers]
const TUT_TEXT = {
  fist: ['Make a fist near the orbs', 'Squeeze near the orbs to pull them in'],
  snap: ['Now snap your hand wide open!', 'Now let go fast!'],
  retry: ['Close your hand again, then snap it wide open', 'Squeeze again, then let go fast'],
  again: ['Close your hand again to pull them back', 'Squeeze again to pull them back'],
};
const TUT_KEY = { fist: 1, snap: 2, retry: 3, again: 4 };   // (numeric hint keys: nothing allocates per frame)
const TUT_HELD_PULL = 60;                    // orbs in the ball: the fist worked (the fist hint goes away)
const TUT_HELD_SNAP = 200, TUT_SNAP_HOLD = 0.6;   // ... a full ball held this long: time to snap
const TUT_AGAIN_WAIT = 2.5;                  // s after the first blast without a new close: say how to pull them back
const TUT_BLAST_MIN = 30;                    // orbs an explosion must launch to count as the tutorial's snap (a stray fist
                                             // that caught a handful and opened is not the lesson)
/* ---- gesture confirmation sounds ---- */
const CHARGE_HELD = 240, CHARGE_REARM = 150; // black-hole ball size that rings the "charged" chime, and re-arms it
/* ---- XR session ---- */
const ANCHOR_EMULATED_WAIT = 1.5;            // s an anchor waits for a real (not emulated) head pose before using it
/* ---- landing page ---- */
const DEFAULT_ANCHOR = { x: 0, y: 1.15, z: -0.45 };
const LANDING_MIN_W = 900, LANDING_MIN_ASPECT = 1.2;   // wide screens put the blob beside the landing column
const VIEW_SHIFT_TAU = 0.35;                 // s, easing of that sideways shift
const LANDING_MEASURE_EVERY = 1;             // s, re-read the column edge (web fonts can change the layout)
/* ---- dynamic resolution (desktop only), relative to the display's own refresh interval ---- */
const DYNRES_START = 4;                      // s after start before it measures (shader compile, sky bake)
const DYNRES_BASE_SECS = 2;                  // s of frames whose median dt is taken as the refresh interval
const DYNRES_SLOW_MUL = 1.5;                 // a frame this much longer than that interval is slow
const DYNRES_HOLD = 2, DYNRES_STEP = 0.25, DYNRES_MIN = 1;
const DYNRES_UP_SECS = 8;                    // s without a slow frame before stepping back up (doubles on a bounce)
/* ---- XR quality governor (frame rate: Quest 3 / 3S 90 Hz, others 72 Hz) ---- */
const GOV_WARMUP = 1;                        // s: median XR frame interval over the first second = the real refresh
const GOV_WINDOW = 2;                        // s per measurement window
const GOV_MISS_MUL = 1.4;                    // an interval over this × the baseline is a missed frame
const GOV_MISS_FRAC = 0.1;                   // more than this share missed in a window: step down one tier
const GOV_CLEAN_FRAC = 0.02;                 // at most this share missed: a window with headroom
const GOV_RELAX = 10, GOV_RELAX_MAX = 80;    // s of headroom before foveation steps back (doubles after each relax)
const GOV_SETTLE = 1;                        // s ignored after a step (the runtime switches rate / layer)
const GOV_FOV_HIGH = 1.0, GOV_RATE_LOW = 72, GOV_SCALE_LOW = 0.85;
/* ---- stats ---- */
const STAT_EMA = 0.05;
const PERF_EVERY = 0.25;                     // s between perf readout refreshes
const PERF_CAP = 4096;                       // frames kept for perf.report()
const STORE_KEY = 'orbhole.settings.v1';

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const now = () => performance.now();

/* ================================================================ settings ================================================================ */

const settings = loadSettings();

// tutorialDone / menuSeen: the XR onboarding has been done / the wrist menu has been opened once (both skip hints);
// xrScale: a lower WebXR framebuffer scale the quality governor chose on this device (1 = full).
function loadSettings() {
  const s = { mode: MODES[0].id, theme: THEMES[0].id, sound: true, autoReform: true, tutorialDone: false, menuSeen: false, xrScale: 1 };
  try {
    const raw = window.localStorage && localStorage.getItem(STORE_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o && typeof o === 'object') {
      if (typeof o.mode === 'string' && MODES.some((m) => m.id === o.mode)) s.mode = o.mode;
      if (typeof o.theme === 'string' && THEMES.some((t) => t.id === o.theme)) s.theme = o.theme;
      if (typeof o.sound === 'boolean') s.sound = o.sound;
      if (typeof o.autoReform === 'boolean') s.autoReform = o.autoReform;
      if (typeof o.tutorialDone === 'boolean') s.tutorialDone = o.tutorialDone;
      if (typeof o.menuSeen === 'boolean') s.menuSeen = o.menuSeen;
      if (typeof o.xrScale === 'number' && o.xrScale >= 0.5 && o.xrScale <= 1) s.xrScale = o.xrScale;
    }
  } catch (e) { /* private mode / blocked storage: defaults */ }
  return s;
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* not persisted */ }
}

/* ================================================================ modules ================================================================ */

const dom = new DomUI({
  onEnterVR: () => startXR('immersive-vr'),
  onEnterAR: () => startXR('immersive-ar'),
  onDesktop: () => { unlockAudio(); const m = modeInfo(sim.mode); hud.title(m.name, m.sub); },
  onMode: (id) => { unlockAudio(); setMode(id); },
  onTheme: (id) => { unlockAudio(); setTheme(id); },
  onReform: () => { unlockAudio(); reform(); },
  onSound: (on) => { unlockAudio(); setSound(on); },
  onAutoReform: (on) => setAutoReform(on),
  onRecenter: () => recenter(),
  onPerf: () => togglePerf(),
});

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas: dom.canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
} catch (e) {
  dom.setSupport({ vr: false, ar: false, reason: 'Your browser could not start WebGL, so ORBHOLE can’t run here. Try another browser or device.' });
  // nothing below runs: no button, key or toolbar callback may reach the modules that never got created
  dom.cb = {};
  if (dom.el.desktop) dom.el.desktop.hidden = true;
  if (dom.el.toolbar) dom.el.toolbar.hidden = true;
  throw e;
}
let dynresCap = Infinity;                      // dynamic resolution's ceiling (desktop); see resize()
let pixelRatio = Math.min(MAX_PIXEL_RATIO, window.devicePixelRatio || 1);
renderer.setPixelRatio(pixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = EXPOSURE;
renderer.setClearColor(0x000000, 0);          // the sky covers it in VR / on desktop; passthrough shows through in MR
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(FOVEATION);

const scene = new THREE.Scene();               // scene.background stays null; env draws the sky
const camera = new THREE.PerspectiveCamera(FOV, window.innerWidth / Math.max(1, window.innerHeight), NEAR, FAR);
camera.position.set(0, 1.45, 0.3);

let theme = themeById(settings.theme);
const sim = new OrbSim({ n: N, radius: R, seed: 1 });
sim.setTheme(theme);
sim.setMode(settings.mode);
sim.autoReform = settings.autoReform;

const tracker = new HandTracker();
const desktop = new DesktopInput(dom.canvas, camera, {
  getAnchor: () => sim.anchor, getBox: () => sim.box, getMode: () => sim.mode, fov: FOV,
});
const audio = new AudioEngine();
audio.setTheme(theme);
audio.setEnabled(settings.sound);
desktop.events.onGesture = () => unlockAudio();

const env = new Environment(theme);
const orbsView = new OrbsView(sim, theme);
const fx = new FX();
const handsView = new HandsView(theme);
const hud = new HUD();
hud.setTheme(theme);
const menu = new Menu({
  audio,
  onMode: (id) => setMode(id),
  onTheme: (id, origin) => setTheme(id, origin),
  onSound: (on) => setSound(on),
  onAutoReform: (on) => setAutoReform(on),
  onReform: () => reform(),
  onRecenter: () => recenter(),
  onExit: () => exitXR(),
});
scene.add(env.object, orbsView.object, fx.object, handsView.object, hud.object, menu.object);

const state = { mode: settings.mode, theme: theme.id, sound: settings.sound, autoReform: settings.autoReform };
menu.setState(state);
dom.setState(state);
hud.showScore(sim.mode === 'vacuum');

/* ================================================================ per-frame shared data ================================================================ */

const head = new THREE.Vector3(0, 1.45, 0.3);
const headFwd = new THREE.Vector3(0, 0, -1);
const headUp = new THREE.Vector3(0, 1, 0);
const simHands = [tracker.hands[0], desktop.hand];   // what the sim, menu and views see this frame
const simInput = { head, headFwd, hands: simHands };
const envCtx = { sim, hands: simHands, head };
const handAudio = [
  { active: false, mode: 'blackhole', strength: 0, held: 0, inflow: 0, x: 0, y: 0, z: 0 },
  { active: false, mode: 'blackhole', strength: 0, held: 0, inflow: 0, x: 0, y: 0, z: 0 },
];
const synthOn = [false, false];
const chargeArmed = [true, true];             // per hand: the "ball charged" chime may ring
const fxColor = [1, 1, 1];                    // linear: explosion / inflow colour of the current theme
const _n = new THREE.Vector3();
const _c = [1, 1, 1];
const _q = new THREE.Quaternion();
const _anc = { x: 0, y: 0, z: 0, yaw: 0 };

function updateThemeColor() {
  // the theme's first base colour; Prism uses white so the rainbow orbs carry the colour
  const c = theme.rainbow ? [1, 1, 1] : hexToLinear(theme.base[0]);
  fxColor[0] = c[0]; fxColor[1] = c[1]; fxColor[2] = c[2];
}
updateThemeColor();

/* ================================================================ actions ================================================================ */

function modeInfo(id) { return MODES.find((m) => m.id === id) || MODES[0]; }

function setMode(id) {
  if (!MODES.some((m) => m.id === id)) return false;
  const changed = sim.mode !== id;
  sim.setMode(id);
  state.mode = settings.mode = id;
  menu.setState({ mode: id });
  dom.setState({ mode: id });
  hud.showScore(id === 'vacuum');
  if (id === 'vacuum') hud.setScore(sim.score, sim.combo);
  if (changed) {
    const m = modeInfo(id);
    hud.title(m.name, m.sub);
    if (xr.active) modeHintXR(id);
    audio.ui('mode');
    saveSettings();
  }
  return true;
}

function validPoint(p) { return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) ? p : null; }

/** origin: where the colour wave starts ({x,y,z}: the poking fingertip); default the blob centroid. */
function setTheme(id, origin = null) {
  const t = themeById(id);
  if (t === theme) { menu.setState({ theme: t.id }); dom.setState({ theme: t.id }); return false; }
  theme = t;
  updateThemeColor();
  sim.setTheme(t);
  orbsView.setTheme(t, validPoint(origin));
  env.setTheme(t);
  handsView.setTheme(t);
  hud.setTheme(t);
  audio.setTheme(t);
  audio.ui('theme');
  state.theme = settings.theme = t.id;
  menu.setState({ theme: t.id });
  dom.setState({ theme: t.id });
  saveSettings();
  return true;
}

function nextTheme(dir = 1) {
  const i = THEMES.indexOf(theme);
  return setTheme(THEMES[(i + dir + THEMES.length) % THEMES.length].id);
}

function setSound(on) {
  on = !!on;
  state.sound = settings.sound = on;
  audio.setEnabled(on);
  menu.setState({ sound: on });
  dom.setState({ sound: on });
  saveSettings();
}

function setAutoReform(on) {
  on = !!on;
  state.autoReform = settings.autoReform = on;
  sim.autoReform = on;
  menu.setState({ autoReform: on });
  dom.setState({ autoReform: on });
  saveSettings();
}

function reform() { sim.reset(true); }

/** XR: put the blob (and the glass box) back in front of the player. Desktop: reset the camera orbit. */
function recenter() {
  if (xr.active) {
    if (!anchorFromHead(_anc)) return;
    sim.setAnchor(_anc.x, _anc.y, _anc.z, _anc.yaw);
  } else desktop.resetView(false);
}

// anchor = head + flatForward × ANCHOR_FWD, y clamped; yaw faces the player's flat forward (yaw 0 = facing −Z).
function anchorFromHead(out) {
  let fx = headFwd.x, fz = headFwd.z, l = Math.hypot(fx, fz);
  if (l < 0.25) {                              // looking almost straight down / up: the top of the head points forward / back
    const s = headFwd.y < 0 ? 1 : -1;
    fx = headUp.x * s; fz = headUp.z * s; l = Math.hypot(fx, fz);
  }
  if (!(l > 1e-4)) { fx = 0; fz = -1; l = 1; }
  fx /= l; fz /= l;
  if (!Number.isFinite(head.x + head.y + head.z)) return false;
  out.x = head.x + fx * ANCHOR_FWD;
  out.z = head.z + fz * ANCHOR_FWD;
  out.y = clamp(head.y - ANCHOR_DOWN, ANCHOR_MIN_Y, ANCHOR_MAX_Y);
  out.yaw = Math.atan2(-fx, -fz);
  return true;
}

/* ---- audio unlock: any real user gesture (buttons, the first click / key on the scene) ---- */
let audioAsked = false;
function unlockAudio() {
  const p = audio.init();                      // repeated calls return the same promise and retry resume()
  if (!audioAsked) {
    audioAsked = true;
    p.then((ok) => { if (ok) { audio.setTheme(theme); audio.setEnabled(settings.sound); } }).catch(() => {});
  }
  return p;
}

/* ================================================================ XR sessions ================================================================ */

// quality governor state (XR only): measured frame intervals -> foveation, frame rate, framebuffer scale
const gov = {
  tier: 0, missed: 0, frames: 0, baseline: 0, median: 0, fov: FOVEATION, target: 0, scale: 1, scaleSet: false, rateDropped: false,
  warm: new Float32Array(256), warmN: 0, warmT: 0, winT: 0, winN: 0, winMiss: 0, cleanT: 0, relax: GOV_RELAX, settle: 0,
};

const xr = {
  active: false, starting: false, session: null, ref: null, ar: false,
  suspended: false,                            // session hidden / blurred: scene frozen, audio suspended
  anchorPending: false, anchorWaitT: 0, poseEmulated: false, anchorEmulated: false, everHeld: false,
  // hints: the wrist-menu countdown (menuHintT, -1 = off) and its time left on screen (menuHintOn); a timed message
  menuHintT: -1, menuHintOn: 0, menuSeen: settings.menuSeen,
  msg: { key: '', text: '', left: 0, id: 0 }, hintKey: 0,   // hintKey: what the HUD shows (0 = nothing; see updateHints)
  tut: 'done', tutT: 0, blasts: 0,             // Black Hole tutorial step, its timer, explosions this session
  noHandT: 0, noHands: false, handsGranted: true, ctrl: false, ctrlShown: false,
  gov,
};

async function checkSupport() {
  if (!window.isSecureContext) { dom.setSupport({ vr: false, ar: false, reason: 'insecure' }); return; }
  const nx = navigator.xr;
  if (!nx || typeof nx.isSessionSupported !== 'function') { dom.setSupport({ vr: false, ar: false, reason: 'no-webxr' }); return; }
  try {
    const [vr, ar] = await Promise.all([
      nx.isSessionSupported('immersive-vr').catch(() => false),
      nx.isSessionSupported('immersive-ar').catch(() => false),
    ]);
    // Mixed Reality only on headsets: a phone's handheld AR session would have no hands, no input and no way out,
    // so an AR-only phone gets the normal "play here" path instead
    dom.setSupport({ vr: !!vr, ar: !!ar && !!vr, reason: vr ? '' : 'unsupported' });
  } catch (e) {
    dom.setSupport({ vr: false, ar: false, reason: 'error' });
  }
}

function startXR(kind) {
  if (xr.active || xr.starting) return Promise.resolve();
  const nx = navigator.xr;
  if (!nx) return Promise.reject(new Error('WebXR is not available in this browser'));
  const init = kind === 'immersive-ar'
    ? { requiredFeatures: ['local-floor'], optionalFeatures: ['hand-tracking'] }
    : { requiredFeatures: ['local-floor'], optionalFeatures: ['hand-tracking', 'layers'] };
  // requestSession first, while the click's user activation is fresh; then unlock audio in the same gesture
  // (init() is cheap now: the samples were pre-baked in idle time on the landing page)
  const req = nx.requestSession(kind, init);
  unlockAudio();
  xr.starting = true;
  return req.then(async (session) => {
    // a lower framebuffer scale the quality governor stored on an earlier session (it must be set before the layer)
    if (settings.xrScale < 1) { try { renderer.xr.setFramebufferScaleFactor(settings.xrScale); } catch (e) { /* full scale */ } }
    try { await renderer.xr.setSession(session); }
    catch (e) { session.end().catch(() => {}); throw e; }
    onSessionStart(session, kind);
    pickFrameRate(session);
  }).finally(() => { xr.starting = false; });
}

function exitXR() {
  if (xr.session) xr.session.end().catch(() => {});
}

function onSessionStart(session, kind) {
  xr.active = true;
  xr.session = session;
  // passthrough follows what the session really blends with (stand-ins without the field: by the session kind)
  xr.ar = (session.environmentBlendMode || (kind === 'immersive-ar' ? 'alpha-blend' : 'opaque')) !== 'opaque';
  xr.anchorPending = true;                     // placed from the first (real) viewer pose (see placeAnchorXR)
  xr.anchorWaitT = 0; xr.poseEmulated = false; xr.anchorEmulated = false; xr.everHeld = false;
  xr.suspended = false;
  session.addEventListener('end', onSessionEnd, { once: true });
  session.addEventListener('visibilitychange', onXRVisibility);
  session.addEventListener('inputsourceschange', onInputSources);
  // a recenter (Quest: hold the Meta button) resets the reference space: re-anchor from the next viewer pose
  const ref = renderer.xr.getReferenceSpace();
  if (ref && typeof ref.addEventListener === 'function') { ref.addEventListener('reset', onRefReset); xr.ref = ref; }
  govStart();
  dom.hideAll();
  desktop.enabled = false;
  clearViewShift();
  setPassthrough(xr.ar);
  menu.close();
  startOnboarding(session);
  lastT = -1;
  applySuspend();
  if (session.visibilityState && session.visibilityState !== 'visible') setXRSuspended(true);
}

function onSessionEnd() {
  const s = xr.session;
  if (s) {
    s.removeEventListener('visibilitychange', onXRVisibility);
    s.removeEventListener('inputsourceschange', onInputSources);
  }
  if (xr.ref) { xr.ref.removeEventListener('reset', onRefReset); xr.ref = null; }
  xr.active = false;
  xr.session = null;
  xr.suspended = false;
  xr.anchorPending = false;
  xr.menuHintT = -1;
  xr.menuHintOn = 0;
  xr.msg.key = ''; xr.hintKey = 0; xr.noHands = false;
  if (gov.fov !== FOVEATION) setFov(FOVEATION);  // the next session starts at the normal foveation
  setPassthrough(false);
  menu.close();
  hud.hint('');
  // back to the desktop / landing framing around the default anchor
  sim.setAnchor(DEFAULT_ANCHOR.x, DEFAULT_ANCHOR.y, DEFAULT_ANCHOR.z, 0);
  desktop.enabled = true;
  desktop.resetView(true);
  dom.showLanding();
  lastT = -1;
  resize();
  applySuspend();                              // back to the page: its own visibility decides
}

/* ---- hidden session / page: freeze the scene, release the hands, suspend audio ---- */
function onXRVisibility() {
  const s = xr.session;
  if (s) setXRSuspended(!!s.visibilityState && s.visibilityState !== 'visible');
}

/** on: the session is hidden or blurred (headset off, system menu): tick() keeps rendering the frozen scene but
 *  skips the hands, the sim and every timer; the hands are let go of and the audio is suspended. */
function setXRSuspended(on) {
  if (on === xr.suspended) return;
  xr.suspended = on;
  if (on) {
    tracker.reset();                           // the sim lets go of the ball when it next sees the hands absent
    for (let k = 0; k < 2; k++) { handAudio[k].active = false; audio.setHand(k, handAudio[k]); }
    gov.settle = GOV_SETTLE; gov.winT = 0; gov.winN = 0; gov.winMiss = 0;
  } else {
    lastT = -1;
    xr.noHandT = 0;
  }
  applySuspend();
}

// In XR the session's visibility rules; on the 2D page (landing / desktop) the document's.
function applySuspend() { audio.setSuspended(xr.active ? xr.suspended : !!document.hidden); }

document.addEventListener('visibilitychange', () => {
  if (!xr.active) {
    if (document.hidden) desktop._onBlur();    // let go of a mouse / touch hold (like a window blur)
    else lastT = -1;
  }
  applySuspend();
});

function onRefReset() {
  tracker.reset();                             // a hand that jumped with the world is a new hand, not a fast swat
  xr.anchorPending = true;                     // setAnchor (next frame) also lets go of everything held
  xr.anchorWaitT = 0;
}

function onInputSources(e) {
  xr.handsGranted = handTrackingGranted(xr.session);
  if (e && e.added && e.added.length) xr.noHandT = 0;   // something just arrived: give it a moment to track
}

function handTrackingGranted(session) {
  const f = session && session.enabledFeatures;
  if (!f || typeof f.length !== 'number') return true;  // unknown: don't blame the permission
  for (let i = 0; i < f.length; i++) if (f[i] === 'hand-tracking') return true;
  return false;
}

/* ---- XR quality governor ----
 * Frame intervals are measured against max(1 / session.frameRate, the median interval of the first second), so
 * a runtime that simply delivers frames slower than nominal (a fixed test clock) never trips it. When more than
 * GOV_MISS_FRAC of a GOV_WINDOW's frames run over GOV_MISS_MUL × that baseline, it steps down one tier:
 *   1. foveation 1.0 (cheapest, invisible in the middle of the view)
 *   2. a 90 Hz session asks for 72 Hz
 *   3. a lower framebuffer scale (GOV_SCALE_LOW) is stored for the next session on this device
 * After GOV_RELAX s of headroom the foveation steps back to normal. (Render-side tiers belong to the views.) */
function govStart() {
  gov.tier = 0; gov.missed = 0; gov.frames = 0; gov.baseline = 0; gov.median = 0; gov.warmN = 0; gov.warmT = 0;
  gov.winT = 0; gov.winN = 0; gov.winMiss = 0; gov.cleanT = 0; gov.relax = GOV_RELAX; gov.settle = 0;
  gov.target = 0; gov.rateDropped = false; gov.scaleSet = false; gov.scale = settings.xrScale;
  if (gov.fov !== FOVEATION) setFov(FOVEATION);
}

function setFov(v) {
  gov.fov = v;
  renderer.xr.setFoveation(v);                 // three updates the live layer mid-session
}

function requestRate(session, hz) {
  try { const p = session.updateTargetFrameRate(hz); if (p && typeof p.catch === 'function') p.catch(() => {}); }
  catch (e) { /* not supported at this rate */ }
}

/** Ask for 90 Hz on a Quest 3 / 3S, 72 Hz elsewhere, when the session supports that rate. */
function pickFrameRate(session) {
  const want = /Quest 3/.test(navigator.userAgent || '') ? 90 : 72;
  const rates = session.supportedFrameRates;
  if (!rates || typeof session.updateTargetFrameRate !== 'function') return;
  let ok = false;
  for (let i = 0; i < rates.length; i++) if (Math.abs(rates[i] - want) < 0.5) ok = true;
  if (!ok) return;
  gov.target = want;
  requestRate(session, want);
}

function medianOf(buf, n) {
  const a = Array.from(buf.subarray(0, n)).sort((x, y) => x - y);
  return a[n >> 1];
}

function governor(interval) {
  const s = xr.session;
  if (!s || xr.suspended || !(interval > 0) || interval > 0.25) return;   // (a long gap is a pause, not a miss)
  if (gov.settle > 0) { gov.settle -= interval; return; }
  if (!gov.median) {
    if (gov.warmN < gov.warm.length) gov.warm[gov.warmN++] = interval;
    gov.warmT += interval;
    if (gov.warmT >= GOV_WARMUP && gov.warmN >= 8) gov.median = medianOf(gov.warm, gov.warmN);
    return;
  }
  gov.baseline = Math.max(s.frameRate > 0 ? 1 / s.frameRate : 0, gov.median);
  gov.frames++; gov.winN++; gov.winT += interval;
  if (interval > GOV_MISS_MUL * gov.baseline) { gov.missed++; gov.winMiss++; }
  if (gov.winT < GOV_WINDOW) return;
  const frac = gov.winMiss / Math.max(1, gov.winN);
  gov.winT = 0; gov.winN = 0; gov.winMiss = 0;
  if (frac > GOV_MISS_FRAC) { gov.cleanT = 0; govStepDown(s); return; }
  if (frac > GOV_CLEAN_FRAC) { gov.cleanT = 0; return; }
  gov.cleanT += GOV_WINDOW;
  if (gov.fov > FOVEATION && gov.cleanT >= gov.relax) {   // headroom: give the sharp periphery back
    setFov(FOVEATION);
    gov.cleanT = 0;
    gov.relax = Math.min(gov.relax * 2, GOV_RELAX_MAX);   // ... and wait longer before doing it again
    govTier();
  }
}

function govStepDown(s) {
  if (gov.fov < GOV_FOV_HIGH) setFov(GOV_FOV_HIGH);
  else if (!gov.rateDropped && s.frameRate > GOV_RATE_LOW + 1 && typeof s.updateTargetFrameRate === 'function') {
    gov.rateDropped = true;
    requestRate(s, GOV_RATE_LOW);
  } else if (gov.scale > GOV_SCALE_LOW) {
    gov.scale = GOV_SCALE_LOW; gov.scaleSet = true;          // takes effect from the next session
    settings.xrScale = GOV_SCALE_LOW;
    saveSettings();
  } else return;                                            // nothing left to give in this group
  gov.settle = GOV_SETTLE;
  govTier();
}

function govTier() { gov.tier = (gov.fov > FOVEATION ? 1 : 0) + (gov.rateDropped ? 1 : 0) + (gov.scaleSet ? 1 : 0); }

function setPassthrough(on) {
  env.setPassthrough(on);
  orbsView.setPassthrough(on);
  fx.setPassthrough(on);
  handsView.setPassthrough(on);
}

/* ================================================================ frame loop ================================================================ */

let paused = false;
let refOverride = null;                        // tests: a stand-in XRReferenceSpace for fake XR frames
let lastT = -1;
let hitT = 1e9;                                // s since the last big explosion (hit-stop clock)
let timeScale = 1;
let clock = 0;                                 // s of real time since start
let errCount = 0;

function onAnimationFrame(t, frame) {
  if (paused) { lastT = -1; return; }          // tests drive frames with __ORB.frame()
  const raw = lastT < 0 ? -1 : (t - lastT) / 1000;
  let dt = raw < 0 ? DT_DEFAULT : raw;
  lastT = t;
  if (!(dt > 0)) dt = DT_DEFAULT; else if (dt > DT_MAX) dt = DT_MAX;
  if (frame && xr.active) governor(raw);
  try {
    tick(dt, frame || null, true);
  } catch (e) {
    // keep the loop alive; report the first few failures only
    if (errCount++ < 5) console.error('[orbhole] frame failed:', e);
  }
  dynamicResolution(dt);
}

function hitStopScale(dt) {
  hitT += dt;
  if (hitT < HITSTOP_HOLD) return HITSTOP_SCALE;
  const u = (hitT - HITSTOP_HOLD) / HITSTOP_EASE;
  if (u >= 1) return 1;
  return HITSTOP_SCALE + (1 - HITSTOP_SCALE) * u * u * (3 - 2 * u);
}

function readXRHead(frame, ref) {
  let pose = null;
  try { pose = frame.getViewerPose(ref); } catch (e) { pose = null; }
  if (!pose) return false;
  const p = pose.transform.position, o = pose.transform.orientation;
  if (!Number.isFinite(p.x + p.y + p.z + o.x + o.y + o.z + o.w)) return false;
  xr.poseEmulated = !!pose.emulatedPosition;   // tracking not yet (or no longer) real: a guessed position
  head.set(p.x, p.y, p.z);
  _q.set(o.x, o.y, o.z, o.w);
  headFwd.set(0, 0, -1).applyQuaternion(_q);
  headUp.set(0, 1, 0).applyQuaternion(_q);
  return true;
}

function readDesktopHead() {
  head.copy(camera.position);
  headFwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
  headUp.set(0, 1, 0).applyQuaternion(camera.quaternion);
}

/** XR: place the blob + glass box from the head pose when an anchor is pending (session start, a reference-space
 *  reset). An emulated pose (tracking still starting) is only used after ANCHOR_EMULATED_WAIT; an anchor taken
 *  from one is redone once from the first real pose, unless the player has already started playing. */
function placeAnchorXR(dt, posed) {
  if (xr.anchorPending) {
    xr.anchorWaitT += dt;
    if (!posed || (xr.poseEmulated && xr.anchorWaitT < ANCHOR_EMULATED_WAIT) || !anchorFromHead(_anc)) return;
    sim.setAnchor(_anc.x, _anc.y, _anc.z, _anc.yaw);
    xr.anchorPending = false;
    xr.anchorEmulated = xr.poseEmulated;
  } else if (xr.anchorEmulated && posed && !xr.poseEmulated) {
    xr.anchorEmulated = false;
    if (!xr.everHeld && anchorFromHead(_anc)) sim.setAnchor(_anc.x, _anc.y, _anc.z, _anc.yaw);
  }
}

/** One full frame. frame = the XRFrame (null on desktop / in tests). */
function tick(dt, frame, doRender) {
  const t0 = now();
  clock += dt;
  // a hidden / blurred XR session: keep rendering the frozen scene, but no hands, sim, effects or hint timers
  const live = !xr.suspended;
  const vdt = live ? dt : 0;

  // 1. hands (+ head pose)
  if (frame && xr.active) {
    const ref = refOverride || renderer.xr.getReferenceSpace();
    const posed = ref ? readXRHead(frame, ref) : false;
    if (live) {
      if (ref) tracker.update(frame, ref, dt, xr.session); else tracker.updateSynthetic(dt);
      if (tracker.hands[0].hold || tracker.hands[1].hold) xr.everHeld = true;
      placeAnchorXR(dt, posed);
    }
    simHands[0] = tracker.hands[0];
    simHands[1] = tracker.hands[1];
  } else {
    tracker.updateSynthetic(dt);
    desktop.update(dt);                        // also places the desktop camera
    readDesktopHead();
    simHands[0] = tracker.hands[0];
    // a synthetic right hand replaces the mouse hand until it has faded out (so its loss runs the real path)
    simHands[1] = synthOn[1] || tracker.hands[1].presence > 0 ? tracker.hands[1] : desktop.hand;
  }
  const t1 = now();

  // 2. menu (sets hand.blocked)
  menu.update(vdt, simHands, head, headFwd);
  if (menu.isOpen && xr.active) markMenuSeen();
  const t2 = now();

  // 3. physics, slowed by the hit-stop (the sim also gets the real dt: hand velocities stay real)
  if (live) {
    timeScale = hitStopScale(dt);
    sim.step(dt * timeScale, simInput, dt);
  }
  const sdt = live ? dt * timeScale : 0;
  const t3 = now();

  // 4. sim events -> audio / fx / glass ripples (a skipped step leaves last frame's events: don't replay them)
  if (live) routeEvents();
  const t4 = now();

  // 5. continuous hand sound + listener
  for (let k = 0; k < 2; k++) {
    const H = simHands[k], o = handAudio[k], c = sim.core[k];
    o.active = live && !!(H.present && (H.hold || H.strength > HAND_ACTIVE_STRENGTH));
    o.mode = sim.mode;
    o.strength = H.strength;
    o.held = sim.held[k];
    o.inflow = sim.inflow[k];
    o.x = c.x; o.y = c.y; o.z = c.z;
    audio.setHand(k, o);
  }
  audio.update(dt, head, headFwd, headUp);
  const t5 = now();

  // 6. views (orbs, effects and hand effects run on sim time, so the hit-stop slows them too)
  orbsView.update(sdt, camera);
  fx.update(sdt, camera);
  handsView.update(sdt, simHands, sim, camera);
  env.update(vdt, envCtx);
  if (sim.mode === 'vacuum') hud.setScore(sim.score, sim.combo);
  hud.update(vdt, head, headFwd, sim);
  updateHints(vdt);
  updateViewShift(dt);
  const t6 = now();

  // 7. render
  if (doRender) renderer.render(scene, camera);
  const t7 = now();

  recordStats(dt, t1 - t0, t2 - t1, t3 - t2, t4 - t3, t5 - t4, t6 - t5, t7 - t6, doRender);
}

function routeEvents() {
  const ev = sim.events;
  let wallFx = 0;
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    switch (e.type) {
      case 'click':
        audio.click(e.x, e.y, e.z, e.speed);
        break;
      case 'wall':
        if (e.speed > RIPPLE_MIN_SPEED) env.ripple(e.x, e.y, e.z, e.speed);
        audio.glass(e.x, e.y, e.z, e.speed);
        if (e.speed > WALL_SPARK_SPEED && wallFx < WALL_SPARKS_PER_FRAME) {
          wallFx++;
          _n.set(e.nx, e.ny, e.nz);
          fx.burst(e, _n, 0.1, fxColor, 2);
        }
        break;
      case 'touch':
        audio.touch(e.x, e.y, e.z, e.speed);
        break;
      case 'explode':
        _n.set(e.nx, e.ny, e.nz);
        fx.explode(e, _n, e.power, fxColor, e.count);
        audio.boom(e.x, e.y, e.z, e.power, e.count);
        if (e.count > HITSTOP_COUNT) hitT = 0;
        if (xr.active) onBlastXR(e.count);
        break;
      case 'release':
        audio.release(e.x, e.y, e.z, e.count);
        // let go of the ball without the snap: the tutorial asks again
        if (xr.active && sim.mode === 'blackhole' && (xr.tut === 'pull' || xr.tut === 'snap')) xr.tut = 'retry';
        break;
      case 'consume':
        _c[0] = e.r; _c[1] = e.g; _c[2] = e.b;
        fx.pop(e, _c, e.special);
        audio.pop(e.x, e.y, e.z, e.combo, e.special);
        break;
      case 'spawn':
        audio.spawn(e.x, e.y, e.z);
        break;
      case 'grab': case 'drop': {
        const c = sim.core[e.hand] || sim.anchor;
        if (e.type === 'grab') audio.grab(c.x, c.y, c.z); else audio.drop(c.x, c.y, c.z);
        break;
      }
      case 'reform': {
        const a = sim.anchor;              // the orbs swirl home: a soft whoosh at the blob
        audio.release(a.x, a.y, a.z, 160);
        break;
      }
      default:
    }
  }
  // motes streaming into each pulling hand
  for (let k = 0; k < 2; k++) {
    const f = sim.inflow[k], H = simHands[k];
    if (f > INFLOW_MIN && H.present) fx.inflow(sim.core[k], H.normal, fxColor, f);
  }
  // gesture confirmation: an inhale as a hand closes (black hole / vacuum: the pull has started), a soft chime
  // when a black-hole ball is fully charged (re-armed once it has shrunk again)
  const pulls = sim.mode === 'blackhole' || sim.mode === 'vacuum';
  for (let k = 0; k < 2; k++) {
    const H = simHands[k], c = sim.core[k], evs = H.events;
    if (evs && !H.blocked) {
      for (let j = 0; j < evs.length; j++) {
        if (evs[j].type !== 'close') continue;
        if (pulls) audio.inhale(c.x, c.y, c.z);
        if (xr.active && (xr.tut === 'after' || xr.tut === 'again')) xr.tut = 'done';
      }
    }
    const held = sim.mode === 'blackhole' ? sim.held[k] : 0;
    if (chargeArmed[k] && held >= CHARGE_HELD) { chargeArmed[k] = false; audio.charged(c.x, c.y, c.z); }
    else if (!chargeArmed[k] && held < CHARGE_REARM) chargeArmed[k] = true;
  }
}

/* ================================================================ XR hints + onboarding ================================================================ */
// One HUD hint under the blob, chosen every frame by priority (and nothing while the menu panel is open):
//   1. no hand or controller for NO_HANDS_SECS (stays until one shows up)
//   2. a timed message (xr.msg): the controller primer, the wrist-menu hint, a mode hint
//   3. the Black Hole tutorial step (stays until the player has done it)
// The tutorial is event driven, so a hint never cuts in mid-gesture:
//   fist   "Make a fist near the orbs"       -> a hold with >= TUT_HELD_PULL orbs in the ball
//   pull   (no hint)                          -> >= TUT_HELD_SNAP orbs held for TUT_SNAP_HOLD s
//   snap   "Now snap your hand wide open!"   -> the first explosion of >= TUT_BLAST_MIN orbs (tutorialDone is saved)
//                                             [a slow release: retry]
//   after  (no hint)                          -> a close within TUT_AGAIN_WAIT s: done
//   again  "Close your hand again ..."        -> a close: done
// Returning players get the title and a short mode hint. The wrist-menu hint comes MENU_HINT_DELAY s in, or
// MENU_HINT_AFTER_BLAST s after the second explosion, never during a hold, and never again once the menu has
// been opened (menuSeen is saved).

function showMsg(key, text, secs) {
  const m = xr.msg;
  m.key = key; m.text = text; m.left = secs; m.id++;
}

function clearMsg(key) { if (!key || xr.msg.key === key) xr.msg.key = ''; }

function tutorialBusy() {
  const t = xr.tut;
  return sim.mode === 'blackhole' && (t === 'fist' || t === 'pull' || t === 'snap' || t === 'retry');
}

function startOnboarding(session) {
  const m = modeInfo(sim.mode);
  xr.tut = settings.tutorialDone ? 'done' : 'fist';
  xr.tutT = 0; xr.blasts = 0;
  xr.msg.key = ''; xr.hintKey = 0;
  xr.noHandT = 0; xr.noHands = false; xr.ctrl = false; xr.ctrlShown = false;
  xr.handsGranted = handTrackingGranted(session);
  xr.menuSeen = settings.menuSeen;
  xr.menuHintT = xr.menuSeen ? -1 : MENU_HINT_DELAY;
  xr.menuHintOn = 0;
  hud.title(m.name, m.sub);
  if (!tutorialBusy()) showMsg('mode', m.hint, settings.tutorialDone ? HINT_SHORT : HINT_SECS);
}

function modeHintXR(id) {
  clearMsg('menu');                            // (a mode switch replaces the wrist-button hint)
  if (id === 'blackhole' && tutorialBusy()) clearMsg('mode');   // the tutorial step says it better
  else showMsg('mode', modeInfo(id).hint, HINT_SECS);
}

function markMenuSeen() {
  if (xr.menuSeen) return;
  xr.menuSeen = true;
  if (!settings.menuSeen) { settings.menuSeen = true; saveSettings(); }
}

function onBlastXR(count) {
  xr.blasts++;
  if (xr.blasts === 2 && xr.menuHintT > MENU_HINT_AFTER_BLAST) xr.menuHintT = MENU_HINT_AFTER_BLAST;
  if (tutorialBusy() && count >= TUT_BLAST_MIN) {
    xr.tut = 'after'; xr.tutT = 0;
    if (!settings.tutorialDone) { settings.tutorialDone = true; saveSettings(); }
  }
}

function tutorialStep(dt, holding) {
  if (sim.mode !== 'blackhole') return;
  const held = Math.max(sim.held[0], sim.held[1]);
  switch (xr.tut) {
    case 'fist': case 'retry':
      if (holding && held >= TUT_HELD_PULL) { xr.tut = 'pull'; xr.tutT = 0; }
      break;
    case 'pull':
      xr.tutT = holding && held >= TUT_HELD_SNAP ? xr.tutT + dt : 0;
      if (xr.tutT >= TUT_SNAP_HOLD) xr.tut = 'snap';
      break;
    case 'after':
      xr.tutT += dt;
      if (xr.tutT >= TUT_AGAIN_WAIT) xr.tut = 'again';
      break;
    default:
  }
}

function updateHints(dt) {
  if (!xr.active || xr.suspended) return;
  const h0 = simHands[0], h1 = simHands[1];
  // input: hands or controllers at all, and which kind (the copy changes for controllers)
  const any = h0.present || h1.present;
  if (any) { xr.noHandT = 0; xr.noHands = false; } else if ((xr.noHandT += dt) >= NO_HANDS_SECS) xr.noHands = true;
  if (any) xr.ctrl = (h0.present && h0.source === 'controller') || (h1.present && h1.source === 'controller');
  if (xr.ctrl && !xr.ctrlShown) { xr.ctrlShown = true; showMsg('ctrl', CONTROLLER_HINT, CONTROLLER_SECS); }
  const holding = (h0.present && h0.hold) || (h1.present && h1.hold);
  tutorialStep(dt, holding);
  // the wrist-menu hint: counts down, then waits for a calm moment
  if (xr.menuHintT >= 0) {
    if (xr.menuSeen) xr.menuHintT = -1;
    else {
      xr.menuHintT = Math.max(0, xr.menuHintT - dt);
      if (xr.menuHintT === 0 && !holding && !xr.noHands && !menu.isOpen && !tutorialBusy() && xr.msg.key !== 'ctrl') {
        xr.menuHintT = -1;
        showMsg('menu', xr.ctrl ? MENU_HINT_CTRL : MENU_HINT, MENU_HINT_SECS);
      }
    }
  }
  // the timed message runs out (the wrist hint also once the menu has been opened: it has done its job)
  const m = xr.msg;
  if (m.key) { m.left -= dt; if (m.left <= 0 || (m.key === 'menu' && xr.menuSeen)) m.key = ''; }
  xr.menuHintOn = m.key === 'menu' ? m.left : 0;
  // what shows now: key 0 nothing, 1 / 2 no hands (granted / not), 10.. a tutorial step (+1 controllers), 100.. a message
  let key = 0, text = '', secs = Infinity;
  if (menu.isOpen) key = 0;
  else if (xr.noHands) { key = xr.handsGranted ? 1 : 2; text = xr.handsGranted ? NO_HANDS_HINT : NO_HANDS_DENIED; }
  else if (m.key) { key = 100 + m.id; text = m.text; secs = m.left; }
  else if (sim.mode === 'blackhole' && TUT_KEY[xr.tut]) { key = 10 + 2 * TUT_KEY[xr.tut] + (xr.ctrl ? 1 : 0); text = TUT_TEXT[xr.tut][xr.ctrl ? 1 : 0]; }
  if (key !== xr.hintKey) {
    xr.hintKey = key;
    hud.hint(key ? text : '', key ? secs : 0);
  }
}

/* ---- landing page framing: on wide screens the blob sits beside the left column, not under it ---- */
let viewShift = 0, viewShiftApplied = 0, columnRight = 0, columnT = 0, lastView = '';
let viewW = 0, viewH = 0;

function updateViewShift(dt) {
  if (xr.active) return;
  checkPixelRatio();
  const W = window.innerWidth, H = window.innerHeight;
  columnT -= dt;
  if (dom.view !== lastView || (dom.view === 'landing' && columnT <= 0)) {
    lastView = dom.view;
    columnT = LANDING_MEASURE_EVERY;
    columnRight = dom.view === 'landing' ? dom.landingInset() : 0;
  }
  let target = 0;
  if (dom.view === 'landing' && W >= LANDING_MIN_W && W / Math.max(1, H) >= LANDING_MIN_ASPECT && columnRight > 0) target = columnRight * 0.5;
  viewShift += (target - viewShift) * (1 - Math.exp(-dt / VIEW_SHIFT_TAU));
  if (Math.abs(target - viewShift) < 0.25) viewShift = target;
  if (viewShift < 0.5) {
    if (camera.view && camera.view.enabled) { camera.clearViewOffset(); viewShiftApplied = 0; }
    return;
  }
  if (viewShift !== viewShiftApplied || W !== viewW || H !== viewH) {
    camera.setViewOffset(W, H, -viewShift, 0, W, H);
    viewShiftApplied = viewShift; viewW = W; viewH = H;
  }
}

function clearViewShift() {
  viewShift = 0; viewShiftApplied = 0;
  if (camera.view && camera.view.enabled) camera.clearViewOffset();
}

/* ---- resize + dynamic resolution ---- */
const deviceRatio = () => Math.min(MAX_PIXEL_RATIO, window.devicePixelRatio || 1);

let lastDpr = window.devicePixelRatio || 1, dprAt = 0;
function resize() {
  if (renderer.xr.isPresenting) return;
  // the device ratio can change (another monitor, browser zoom); dynamic resolution only ever caps it
  lastDpr = window.devicePixelRatio || 1;
  pixelRatio = Math.min(deviceRatio(), dynresCap);
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  columnT = 0;                                  // re-measure the landing column
}
window.addEventListener('resize', resize);

// a devicePixelRatio change does not always come with a resize event: watch it (the query names the old ratio)
let dprQuery = null;
function watchPixelRatio() {
  if (!window.matchMedia) return;
  if (dprQuery) {
    if (dprQuery.removeEventListener) dprQuery.removeEventListener('change', onPixelRatioChange);
    else if (dprQuery.removeListener) dprQuery.removeListener(onPixelRatioChange);
  }
  dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  if (dprQuery.addEventListener) dprQuery.addEventListener('change', onPixelRatioChange);
  else if (dprQuery.addListener) dprQuery.addListener(onPixelRatioChange);
}
function onPixelRatioChange() { resize(); watchPixelRatio(); }
watchPixelRatio();
// (and once a second from the frame loop, for browsers / emulators that fire neither event)
function checkPixelRatio() {
  const t = now();
  if (t - dprAt < 1000) return;
  dprAt = t;
  if ((window.devicePixelRatio || 1) !== lastDpr) onPixelRatioChange();
}

// Desktop only. The display's refresh interval is the median dt of DYNRES_BASE_SECS of frames (a 30 Hz display or a
// power-saving browser is not "slow"); frames over DYNRES_SLOW_MUL × that count as slow. Sustained slowness lowers
// the pixel ratio a step; DYNRES_UP_SECS without a slow frame raises it back toward the device's ratio (and a
// step back up that soon proves too much doubles that wait, so it never oscillates quickly).
const dynBuf = new Float32Array(1024);
let dynN = 0, dynT = 0, dynBase = 0, slowT = 0, goodT = 0, dynUpSecs = DYNRES_UP_SECS, dynUpAt = -1e9;
function dynamicResolution(dt) {
  if (xr.active || clock < DYNRES_START) return;
  if (!dynBase) {
    if (dynN < dynBuf.length) dynBuf[dynN++] = dt;
    dynT += dt;
    if (dynT >= DYNRES_BASE_SECS && dynN >= 10) dynBase = Math.max(1 / 240, medianOf(dynBuf, dynN));
    return;
  }
  if (dt > DYNRES_SLOW_MUL * dynBase) { slowT += dt; goodT = 0; } else { slowT = Math.max(0, slowT - 2 * dt); goodT += dt; }
  if (slowT > DYNRES_HOLD && pixelRatio > DYNRES_MIN) {
    slowT = 0; goodT = 0;
    if (clock - dynUpAt < 3 * DYNRES_UP_SECS) dynUpSecs = Math.min(dynUpSecs * 2, 16 * DYNRES_UP_SECS);
    dynresCap = Math.max(DYNRES_MIN, pixelRatio - DYNRES_STEP);
    resize();
  } else if (goodT > dynUpSecs && pixelRatio < deviceRatio()) {
    goodT = 0; dynUpAt = clock;
    dynresCap = pixelRatio + DYNRES_STEP;
    if (dynresCap >= deviceRatio()) dynresCap = Infinity;
    resize();
  }
}

/* ================================================================ stats ================================================================ */

const stats = {
  fps: 0, dt: 0, timeScale: 1, pixelRatio,
  // EMA ms per stage of the JS frame (render = renderer.render CPU time; the GPU runs after)
  ms: { hands: 0, menu: 0, sim: 0, events: 0, audio: 0, views: 0, render: 0, js: 0 },
  calls: 0, triangles: 0, points: 0, frames: 0,
};
// per-frame samples for perf.report(): hands, menu, sim, events, audio, views, render
const perfBuf = new Float32Array(PERF_CAP * 7);
let perfN = 0;
let perfOn = false, perfT = 0;

function recordStats(dt, hands, menuMs, simMs, events, audioMs, views, render, rendered) {
  const s = stats, m = s.ms, k = STAT_EMA;
  s.frames++;
  s.dt += (dt - s.dt) * k;
  s.fps = s.dt > 0 ? 1 / s.dt : 0;
  s.timeScale = timeScale;
  s.pixelRatio = pixelRatio;
  m.hands += (hands - m.hands) * k;
  m.menu += (menuMs - m.menu) * k;
  m.sim += (simMs - m.sim) * k;
  m.events += (events - m.events) * k;
  m.audio += (audioMs - m.audio) * k;
  m.views += (views - m.views) * k;
  if (rendered) {
    m.render += (render - m.render) * k;
    const info = renderer.info.render;
    s.calls = info.calls; s.triangles = info.triangles; s.points = info.points;
  }
  m.js = m.hands + m.menu + m.sim + m.events + m.audio + m.views;
  if (perfN < PERF_CAP) {
    const o = perfN++ * 7;
    perfBuf[o] = hands; perfBuf[o + 1] = menuMs; perfBuf[o + 2] = simMs; perfBuf[o + 3] = events;
    perfBuf[o + 4] = audioMs; perfBuf[o + 5] = views; perfBuf[o + 6] = rendered ? render : 0;
  }
  if (perfOn) {
    perfT -= dt;
    if (perfT <= 0) { perfT = PERF_EVERY; dom.setPerf(perfText()); }
  }
}

function perfText() {
  const m = stats.ms, f = (x) => x.toFixed(2);
  const s = xr.session, xrLine = xr.active
    ? `\nxr tier ${gov.tier}  missed ${gov.missed}/${gov.frames}  base ${(gov.baseline * 1000).toFixed(1)} ms  fov ${gov.fov}  `
      + `${s && s.frameRate ? s.frameRate + ' Hz' : '? Hz'}  fb ×${gov.scale}${xr.suspended ? '  (suspended)' : ''}`
    : '';
  return `${stats.fps.toFixed(0)} fps   ${(stats.dt * 1000).toFixed(1)} ms/frame   px ×${pixelRatio}\n`
    + `js ${f(m.js)} ms  hands ${f(m.hands)}  menu ${f(m.menu)}  sim ${f(m.sim)}  ev ${f(m.events)}  audio ${f(m.audio)}  views ${f(m.views)}\n`
    + `render ${f(m.render)} ms cpu   ${stats.calls} calls   ${(stats.triangles / 1000).toFixed(0)}k tris   ${stats.points} pts\n`
    + `${sim.mode}  alive ${sim.alive}  held ${sim.held[0]}/${sim.held[1]}  fx ${fx.counts.sparks} sparks` + xrLine;
}

function togglePerf() {
  perfOn = !perfOn;
  perfT = 0;
  dom.setPerf(perfOn ? perfText() : null);
}

/** Mean / p95 / max per stage over the frames recorded since perf.reset() (ms). */
function perfReport() {
  const names = ['hands', 'menu', 'sim', 'events', 'audio', 'views', 'render'];
  const out = { frames: perfN };
  const col = new Float64Array(perfN);
  const tot = new Float64Array(perfN);
  for (let c = 0; c < 7; c++) {
    let sum = 0, mx = 0;
    for (let i = 0; i < perfN; i++) {
      const v = perfBuf[i * 7 + c];
      col[i] = v; sum += v; if (v > mx) mx = v;
      if (c < 6) tot[i] += v;
    }
    const sorted = Array.from(col).sort((a, b) => a - b);
    out[names[c]] = { mean: perfN ? sum / perfN : 0, p95: perfN ? sorted[Math.floor(perfN * 0.95)] : 0, max: mx };
  }
  const st = Array.from(tot).sort((a, b) => a - b);
  let ts = 0; for (let i = 0; i < perfN; i++) ts += tot[i];
  out.js = { mean: perfN ? ts / perfN : 0, p95: perfN ? st[Math.floor(perfN * 0.95)] : 0, max: perfN ? st[perfN - 1] : 0 };
  return out;
}

/* ================================================================ start ================================================================ */

// Compile every shader now (hidden effect pools included: compile() visits invisible objects), so the first
// explosion or vacuum pop never stalls a frame. Parallel where KHR_parallel_shader_compile exists.
function warmShaders() {
  try {
    desktop.update(DT_DEFAULT);
    // (three warns when compileAsync runs without the extension, so check it first)
    if (renderer.extensions.has('KHR_parallel_shader_compile')) renderer.compileAsync(scene, camera).catch(() => {});
    else renderer.compile(scene, camera);
  } catch (e) { console.warn('[orbhole] shader warm-up failed:', e); }
}

/* ---- JIT warm-up: the first explosion / vacuum stream / sculpt grab must not run cold code ----
 * In idle time on the landing page, a scratch OrbSim and HandTracker (synthetic hands) play ~1 s of each mode:
 * Black Hole close + snap (+ a reform), Vacuum stream, Sculpt grab + pinch. Their events go nowhere (no audio,
 * fx or score) and both are dropped afterwards; the live sim, settings and audio are never touched. It stops as
 * soon as an XR session starts. (The GPU side of first-use hitches is the views' shader warm-up.) */
const WARM_N = 160;                            // a smaller scratch blob: the same code paths, a cheaper build
const WARM_SLICE_MS = 6;                       // work per slice when the idle callback timed out
let warmState = 'pending';                     // pending | running | done | skipped | failed

function* warmScript() {
  const ws = new OrbSim({ n: WARM_N, radius: R, seed: 7 });
  yield;
  const tr = new HandTracker();
  const input = { head: { x: 0, y: 1.45, z: 0.3 }, headFwd: { x: 0, y: 0, z: -1 }, hands: tr.hands };
  const A = ws.anchor, q = { x: 0, y: 0, z: 0, w: 1 };
  handFrameQuat({ x: -0.98058, y: 0, z: -0.19612 }, { x: 0, y: 1, z: 0 }, q);   // palm toward the blob, fingers up
  const pose = { handedness: 'right', palm: [0, 0, 0], quat: [q.x, q.y, q.z, q.w], curl: 0, spread: 0.3, pinch: 0 };
  const hand = (dx, dy, curl, spread = 0.3, pinch = 0) => {
    pose.palm[0] = A.x + dx; pose.palm[1] = A.y + dy; pose.palm[2] = A.z + 0.05;
    pose.curl = curl; pose.spread = spread; pose.pinch = pinch;
    tr.setSynthetic(1, pose);
  };
  const frames = function* (n, fn) {
    for (let k = 0; k < n; k++) { fn(k); tr.updateSynthetic(DT_DEFAULT); ws.step(DT_DEFAULT, input, DT_DEFAULT); yield; }
  };
  // Black Hole: close beside the blob, carry, snap wide open, let it fly; then a Reform
  yield* frames(70, (k) => hand(0.3, 0.1 * Math.min(1, k / 50), Math.min(1, k / 15)));
  yield* frames(8, (k) => hand(0.3, 0.1, Math.max(0, 1 - (k + 1) / 4), 1));
  yield* frames(24, () => hand(0.3, 0.1, 0, 1));
  ws.reset(true);
  yield* frames(20, () => hand(0.5, 0.2, 0));
  // Vacuum: a fist streams the orbs in and pops them
  ws.setMode('vacuum');
  yield* frames(72, (k) => hand(0.3, 0, Math.min(1, k / 15)));
  yield* frames(8, () => hand(0.3, 0, 0));
  // Sculpt: plunge in, grab a chunk, move it, open; then pinch a strand
  ws.setMode('sculpt');
  yield* frames(40, (k) => hand(0.04 + (k > 15 ? (k - 15) * 0.006 : 0), 0, Math.min(1, k / 8)));
  yield* frames(10, () => hand(0.2, 0, 0));
  yield* frames(40, (k) => hand(0.1 + (k > 15 ? (k - 15) * 0.004 : 0), 0, 0.2, 0.3, 1));
  tr.setSynthetic(1, null);
}

function startJitWarmup() {
  if (warmState !== 'pending') return;
  warmState = 'running';
  let it = null;
  const ric = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 1000 }) : (fn) => setTimeout(fn, 40);
  const slice = (deadline) => {
    if (xr.active || xr.starting) { warmState = 'skipped'; it = null; return; }
    try {
      if (!it) it = warmScript();
      const t0 = now(), budget = deadline && !deadline.didTimeout ? Math.max(1, deadline.timeRemaining() - 1) : WARM_SLICE_MS;
      do { if (it.next().done) { warmState = 'done'; it = null; return; } } while (now() - t0 < budget);
    } catch (e) { warmState = 'failed'; it = null; return; }
    ric(slice);
  };
  ric(slice);
}

warmShaders();
checkSupport();
if (navigator.xr && navigator.xr.addEventListener) navigator.xr.addEventListener('devicechange', checkSupport);
renderer.setAnimationLoop(onAnimationFrame);

// after the page has loaded (or 4 s, whichever is first): bake the audio samples and warm the JIT in idle time
{
  let started = false;
  const start = () => { if (started) return; started = true; audio.prebake(); startJitWarmup(); };
  if (document.readyState === 'complete') setTimeout(start, 0);
  else { window.addEventListener('load', start, { once: true }); setTimeout(start, 4000); }
}

/* ================================================================ test hooks ================================================================ */

window.__ORB = {
  THREE, renderer, scene, camera, sim, tracker, hands: tracker.hands, simHands, desktop, menu, hud, audio, fx, env,
  orbsView, handsView, dom, settings, ORB, MODES, THEMES, makeHandPose, handFrameQuat,
  head, headFwd,
  get theme() { return theme; },
  get xr() { return xr; },
  get timeScale() { return timeScale; },
  setMode, setTheme, nextTheme, setSound, setAutoReform, reform, recenter, unlockAudio,
  /** JIT warm-up state: pending | running | done | skipped | failed */
  get warm() { return warmState; },
  /** Stop (true) or resume (false) the animation loop; frames then only advance through frame(). */
  pause(on = true) { paused = !!on; lastT = -1; return paused; },
  /** Run n full frames synchronously (hands, menu, sim, events, audio, views, render). opts.render = false skips the
   *  render call (fast scenario stepping on a software GPU). Returns the stats. */
  frame(n = 1, dt = DT_DEFAULT, opts = null) {
    n = Math.max(0, n | 0);
    const doRender = !(opts && opts.render === false);
    for (let i = 0; i < n; i++) tick(dt, null, doRender);
    return stats;
  },
  /** Drive hand i with a synthetic pose (makeHandPose params or a pose), or null to stop. It runs through the real
   *  HandTracker gesture code; on desktop a synthetic right hand replaces the mouse hand for the sim. */
  synth(i, params) {
    i = i ? 1 : 0;
    tracker.setSynthetic(i, params || null);
    synthOn[i] = !!params;
    return tracker.hands[i];
  },
  stats,
  perf: { reset() { perfN = 0; }, report: perfReport, toggle: togglePerf },
  /** Headless stand-in for a WebXR session (no headset in CI): runs the real session start / end code and full
   *  frames down the XR path with a fake XRFrame whose viewer pose is `pose` = {position, orientation,
   *  emulatedPosition?}. Three.js
   *  is not presenting, so render() draws with `camera` as the test placed it. */
  xrTest: {
    start(kind = 'immersive-vr') {
      const s = new EventTarget();
      s.inputSources = [];
      s.visibilityState = 'visible';
      s.end = () => { s.dispatchEvent(new Event('end')); return Promise.resolve(); };
      onSessionStart(s, kind);
      return s;
    },
    /** What a reference-space 'reset' event (a recenter) does: the next frame re-anchors from the viewer pose. */
    referenceReset() { onRefReset(); },
    /** Set the stand-in session's visibilityState ('visible' | 'visible-blurred' | 'hidden') and fire the event. */
    visibility(state) {
      const s = xr.session;
      if (!s) return;
      s.visibilityState = state;
      s.dispatchEvent(new Event('visibilitychange'));
    },
    frame(n, dt, pose, opts = null) {
      // (pose.emulatedPosition = true stands in for a pose the runtime only estimates)
      const vp = { transform: pose, emulatedPosition: !!pose.emulatedPosition };
      const fr = { session: xr.session, getViewerPose: () => vp };
      const doRender = !(opts && opts.render === false);
      refOverride = {};
      try { for (let i = 0; i < n; i++) tick(dt, fr, doRender); } finally { refOverride = null; }
      return stats;
    },
    end() { exitXR(); },
  },
};
