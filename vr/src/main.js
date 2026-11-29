// ORBHOLE — main.js: bootstrap, renderer, XR sessions, the frame loop, event routing, settings and test hooks.
//
// Frame order (SPEC): hands -> menu -> sim.step(dt × timeScale) -> sim events to audio / fx / env / hud ->
// audio.setHand + audio.update -> views -> render. Desktop and XR share every step except input:
//   XR       HandTracker reads the XR frame; the head pose comes from the viewer pose.
//   desktop  HandTracker runs synthetic hands only (tests); DesktopInput is the mouse / touch hand and owns the
//            camera. The landing page is the live scene: the blob idles and the mouse can already play with it.
// Hit-stop: a big explosion dips the sim (and the effects) to 0.3× speed and eases back over 0.35 s.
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
/* ---- HUD hints in XR ---- */
const HINT_SECS = 8;
const MENU_HINT_DELAY = 10, MENU_HINT_SECS = 7;
const MENU_HINT = 'Tap the glowing button on the back of\nyour left wrist to open the menu.';
/* ---- landing page ---- */
const DEFAULT_ANCHOR = { x: 0, y: 1.15, z: -0.45 };
const LANDING_MIN_W = 900, LANDING_MIN_ASPECT = 1.2;   // wide screens put the blob beside the landing column
const VIEW_SHIFT_TAU = 0.35;                 // s, easing of that sideways shift
const LANDING_MEASURE_EVERY = 1;             // s, re-read the column edge (web fonts can change the layout)
/* ---- dynamic resolution (desktop only, never raises it back) ---- */
const DYNRES_START = 4;                      // s after start before it may act (shader compile, sky bake)
const DYNRES_SLOW_DT = 1 / 40, DYNRES_HOLD = 2, DYNRES_STEP = 0.25, DYNRES_MIN = 1;
/* ---- stats ---- */
const STAT_EMA = 0.05;
const PERF_EVERY = 0.25;                     // s between perf readout refreshes
const PERF_CAP = 4096;                       // frames kept for perf.report()
const STORE_KEY = 'orbhole.settings.v1';

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const now = () => performance.now();

/* ================================================================ settings ================================================================ */

const settings = loadSettings();

function loadSettings() {
  const s = { mode: MODES[0].id, theme: THEMES[0].id, sound: true, autoReform: true };
  try {
    const raw = window.localStorage && localStorage.getItem(STORE_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o && typeof o === 'object') {
      if (typeof o.mode === 'string' && MODES.some((m) => m.id === o.mode)) s.mode = o.mode;
      if (typeof o.theme === 'string' && THEMES.some((t) => t.id === o.theme)) s.theme = o.theme;
      if (typeof o.sound === 'boolean') s.sound = o.sound;
      if (typeof o.autoReform === 'boolean') s.autoReform = o.autoReform;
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
  throw e;
}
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
    if (xr.active) { hud.hint(m.hint, HINT_SECS); xr.menuHintOn = 0; }   // (replaces the wrist-button hint)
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

const xr = { active: false, starting: false, session: null, ar: false, anchorPending: false, menuHintT: -1, menuHintOn: 0, menuSeen: false };

async function checkSupport() {
  if (!window.isSecureContext) { dom.setSupport({ vr: false, ar: false, reason: 'insecure' }); return; }
  const nx = navigator.xr;
  if (!nx || typeof nx.isSessionSupported !== 'function') { dom.setSupport({ vr: false, ar: false, reason: 'no-webxr' }); return; }
  try {
    const [vr, ar] = await Promise.all([
      nx.isSessionSupported('immersive-vr').catch(() => false),
      nx.isSessionSupported('immersive-ar').catch(() => false),
    ]);
    dom.setSupport({ vr: !!vr, ar: !!ar, reason: vr || ar ? '' : 'unsupported' });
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
    : { requiredFeatures: ['local-floor'], optionalFeatures: ['hand-tracking', 'layers', 'bounded-floor'] };
  // requestSession first, while the click's user activation is fresh; then unlock audio in the same gesture
  const req = nx.requestSession(kind, init);
  unlockAudio();
  xr.starting = true;
  return req.then(async (session) => {
    try { await renderer.xr.setSession(session); }
    catch (e) { session.end().catch(() => {}); throw e; }
    onSessionStart(session, kind);
  }).finally(() => { xr.starting = false; });
}

function exitXR() {
  if (xr.session) xr.session.end().catch(() => {});
}

function onSessionStart(session, kind) {
  xr.active = true;
  xr.session = session;
  xr.ar = kind === 'immersive-ar';
  xr.anchorPending = true;                     // placed from the first viewer pose (see tick)
  session.addEventListener('end', onSessionEnd, { once: true });
  dom.hideAll();
  desktop.enabled = false;
  clearViewShift();
  setPassthrough(xr.ar);
  menu.close();
  const m = modeInfo(sim.mode);
  hud.title(m.name, m.sub);
  hud.hint(m.hint, HINT_SECS);
  xr.menuHintT = xr.menuSeen ? -1 : MENU_HINT_DELAY;
  xr.menuHintOn = 0;
  lastT = -1;
}

function onSessionEnd() {
  xr.active = false;
  xr.session = null;
  xr.anchorPending = false;
  xr.menuHintT = -1;
  xr.menuHintOn = 0;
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
}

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
  let dt = lastT < 0 ? DT_DEFAULT : (t - lastT) / 1000;
  lastT = t;
  if (!(dt > 0)) dt = DT_DEFAULT; else if (dt > DT_MAX) dt = DT_MAX;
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

/** One full frame. frame = the XRFrame (null on desktop / in tests). */
function tick(dt, frame, doRender) {
  const t0 = now();
  clock += dt;

  // 1. hands (+ head pose)
  if (frame && xr.active) {
    const ref = refOverride || renderer.xr.getReferenceSpace();
    const posed = ref ? readXRHead(frame, ref) : false;
    if (ref) tracker.update(frame, ref, dt, xr.session); else tracker.updateSynthetic(dt);
    if (xr.anchorPending && posed && anchorFromHead(_anc)) {
      sim.setAnchor(_anc.x, _anc.y, _anc.z, _anc.yaw);
      xr.anchorPending = false;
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
  menu.update(dt, simHands, head, headFwd);
  if (menu.isOpen) xr.menuSeen = true;
  const t2 = now();

  // 3. physics, slowed by the hit-stop
  timeScale = hitStopScale(dt);
  const sdt = dt * timeScale;
  sim.step(sdt, simInput);
  const t3 = now();

  // 4. sim events -> audio / fx / glass ripples
  routeEvents();
  const t4 = now();

  // 5. continuous hand sound + listener
  for (let k = 0; k < 2; k++) {
    const H = simHands[k], o = handAudio[k], c = sim.core[k];
    o.active = !!(H.present && (H.hold || H.strength > HAND_ACTIVE_STRENGTH));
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
  env.update(dt, envCtx);
  if (sim.mode === 'vacuum') hud.setScore(sim.score, sim.combo);
  hud.update(dt, head, headFwd, sim);
  updateHints(dt);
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
        break;
      case 'release':
        audio.release(e.x, e.y, e.z, e.count);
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
}

function updateHints(dt) {
  if (!xr.active) return;
  // the wrist-button hint is on screen: once the player has opened the menu it has done its job, fade it out
  // (it would otherwise hang under the open panel, telling them how to open it)
  if (xr.menuHintOn > 0) {
    xr.menuHintOn -= dt;
    if (xr.menuSeen) { xr.menuHintOn = 0; hud.hint(''); }
  }
  if (xr.menuHintT < 0) return;
  xr.menuHintT -= dt;
  if (xr.menuSeen) { xr.menuHintT = -1; return; }
  if (xr.menuHintT <= 0) { xr.menuHintT = -1; xr.menuHintOn = MENU_HINT_SECS; hud.hint(MENU_HINT, MENU_HINT_SECS); }
}

/* ---- landing page framing: on wide screens the blob sits beside the left column, not under it ---- */
let viewShift = 0, viewShiftApplied = 0, columnRight = 0, columnT = 0, lastView = '';
let viewW = 0, viewH = 0;

function updateViewShift(dt) {
  if (xr.active) return;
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
function resize() {
  if (renderer.xr.isPresenting) return;
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  columnT = 0;                                  // re-measure the landing column
}
window.addEventListener('resize', resize);

let slowT = 0;
function dynamicResolution(dt) {
  if (xr.active || clock < DYNRES_START || pixelRatio <= DYNRES_MIN) return;
  if (dt > DYNRES_SLOW_DT) slowT += dt; else slowT = Math.max(0, slowT - 2 * dt);
  if (slowT > DYNRES_HOLD) {
    slowT = 0;
    pixelRatio = Math.max(DYNRES_MIN, pixelRatio - DYNRES_STEP);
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
  return `${stats.fps.toFixed(0)} fps   ${(stats.dt * 1000).toFixed(1)} ms/frame   px ×${pixelRatio}\n`
    + `js ${f(m.js)} ms  hands ${f(m.hands)}  menu ${f(m.menu)}  sim ${f(m.sim)}  ev ${f(m.events)}  audio ${f(m.audio)}  views ${f(m.views)}\n`
    + `render ${f(m.render)} ms cpu   ${stats.calls} calls   ${(stats.triangles / 1000).toFixed(0)}k tris   ${stats.points} pts\n`
    + `${sim.mode}  alive ${sim.alive}  held ${sim.held[0]}/${sim.held[1]}  fx ${fx.counts.sparks} sparks`;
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

warmShaders();
checkSupport();
if (navigator.xr && navigator.xr.addEventListener) navigator.xr.addEventListener('devicechange', checkSupport);
renderer.setAnimationLoop(onAnimationFrame);

/* ================================================================ test hooks ================================================================ */

window.__ORB = {
  THREE, renderer, scene, camera, sim, tracker, hands: tracker.hands, simHands, desktop, menu, hud, audio, fx, env,
  orbsView, handsView, dom, settings, ORB, MODES, THEMES, makeHandPose, handFrameQuat,
  head, headFwd,
  get theme() { return theme; },
  get xr() { return xr; },
  get timeScale() { return timeScale; },
  setMode, setTheme, nextTheme, setSound, setAutoReform, reform, recenter, unlockAudio,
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
   *  frames down the XR path with a fake XRFrame whose viewer pose is `pose` = {position, orientation}. Three.js
   *  is not presenting, so render() draws with `camera` as the test placed it. */
  xrTest: {
    start(kind = 'immersive-vr') {
      const s = new EventTarget();
      s.inputSources = [];
      s.end = () => { s.dispatchEvent(new Event('end')); return Promise.resolve(); };
      onSessionStart(s, kind);
      return s;
    },
    frame(n, dt, pose, opts = null) {
      const fr = { session: xr.session, getViewerPose: () => ({ transform: pose }) };
      const doRender = !(opts && opts.render === false);
      refOverride = {};
      try { for (let i = 0; i < n; i++) tick(dt, fr, doRender); } finally { refOverride = null; }
      return stats;
    },
    end() { exitXR(); },
  },
};
