// ORBHOLE — desktop.js: mouse / touch "virtual hand" + the desktop (non-XR) camera.
//
// API
//   const desktop = new DesktopInput(canvas, camera, { getAnchor, getBox?, getMode?, fov?, sway? });
//     getAnchor()  -> {x,y,z} blob anchor (sim.anchor); the camera orbits it and the cursor plane goes
//                     through it. getBox() -> sim.box (optional: keeps camera + cursor inside the glass).
//     getMode()    -> 'blackhole' | 'sculpt' | 'vacuum' (optional: in Sculpt, Space = pinch, not snap).
//   desktop.hand        HandState (index 1, right, source 'mouse'), same shape as tracker.hands[i].
//   desktop.update(dt)  call once per frame BEFORE sim.step (it clears and refills hand.events) and before
//                       rendering (it places the camera). Does nothing to the camera while disabled.
//   desktop.enabled     false while an XR session runs (input ignored, hand not present, camera untouched).
//   desktop.events      hooks: onGesture(domEvent) runs inside pointerdown/keydown/touch handlers (a real
//                       user activation: unlock audio there); onSnap(power) when a snap is queued.
//   desktop.cursor      THREE.Vector3 world position of the virtual hand.
//   desktop.resetView(immediate = false), desktop.snap(power = 1), desktop.dispose()
//
// Controls
//   mouse: move = hand; hold left = closed hand (black hole / sculpt grab / vacuum); release = release
//   (throw by moving while you let go); right-click or Space = snap (explode) with power 1; right or middle
//   drag = orbit the camera; wheel = push the hand deeper / pull it closer; ctrl+wheel (trackpad pinch) =
//   camera distance. In Sculpt, Space held = pinch.
//   touch: one finger = closed hand that follows the finger (held TOUCH_OFFSET_PX above it, so the ball is not
//   under your thumb); the BOOM button (#btn-boom, shown while a finger holds), a quick second-finger tap or a
//   double tap = snap; two-finger drag = orbit, two-finger pinch = camera distance.
//   Space is the game key only when no button / link / form control has the keyboard focus (then it does what
//   it does there).

import * as THREE from 'three';
import { BOX_W, BOX_H, BOX_D, BOX_Z_OFFSET } from './config.js';
import { makeHandState, makeHandPose, handFrameQuat } from './hands.js';

// ---- Tunables ---------------------------------------------------------------------------------
const DEFAULT_ANCHOR = { x: 0, y: 1.15, z: -0.45 };
// Default view = head (0, 1.45, 0.3) looking at the default anchor: 0.81 m away, 21.8° above.
const VIEW_DIST = Math.hypot(0.3, 0.75);
const VIEW_PITCH = Math.atan2(0.3, 0.75);
const DIST_MIN = 0.45, DIST_MAX = 1.2;
const YAW_MAX = 1.4;                 // rad either side of straight-on
const PITCH_MIN = -0.45, PITCH_MAX = 1.1;
const ORBIT_RAD_PER_PX = 0.0055;
const CAM_TAU = 0.12;                // s, orbit easing
const TARGET_TAU = 0.4;              // s, follow the anchor when it moves (Recenter / XR exit)
const CAM_BOX_MARGIN = 0.14;         // m, the camera stays this far inside the glass
const MIN_HFOV_DEG = 50;             // narrow (portrait) screens widen the vertical FOV to keep this
const MAX_VFOV_DEG = 92;             // ... up to this (enough for 0.45-aspect phones)
const SWAY_YAW = 0.05, SWAY_PITCH = 0.02, SWAY_PERIOD = 16; // idle camera drift (rad, s)
const SWAY_DELAY = 4, SWAY_FADE = 2.5;                      // s idle before it starts, fade-in time
// Virtual hand.
const CURSOR_R = 0.03;               // the single collider
const DEPTH_MIN = -0.3, DEPTH_MAX = 0.5; // m, cursor plane offset from the anchor along the view
const DEPTH_PER_PX = 0.0005;         // m per wheel pixel
const DEPTH_TAU = 0.08;
const CURSOR_TAU = 0.012;            // s, tiny smoothing of the cursor
const CURSOR_BOX_MARGIN = 0.04;      // m inside the glass
const CURSOR_MIN_CAM = 0.3;          // m, never closer to the eye than this
const HAND_VEL_TAU = 0.035, HAND_VEL_MAX = 6;
const CLOSE_RATE = 9;                // 1/s exponential approach to a closed hand
const OPEN_RATE = 3.5;               // ... to open after a release
const SNAP_OPEN_RATE = 20;           // ... to open after a snap
const SNAP_OPEN_T = 0.25;            // s the "snap" spread / fast opening lasts
const STRENGTH_UP = 4, STRENGTH_DOWN = 6;
const FIST_ON = 0.25, FIST_OFF = 0.32;
const PRESENCE_IN = 0.12, PRESENCE_OUT = 0.25;
// Gesture recognition.
const RIGHT_CLICK_PX = 6, RIGHT_CLICK_T = 0.45;   // right button: click = snap, drag = orbit
const TAP_T = 0.25, TAP_PX = 20;                   // a quick touch
const DOUBLE_TAP_T = 0.32, DOUBLE_TAP_PX = 50;     // second tap within this time / distance = snap
const TWO_TAP_T = 0.3, TWO_TAP_PX = 14;            // quick second finger = snap, else two-finger orbit
const TOUCH_FADE_T = 0.15;                         // s the hand stays after the finger lifts
const TOUCH_OFFSET_PX = 56;                        // CSS px the touch hand sits above the finger
// focused elements that own the Space key (activation, toggling, typing)
const SPACE_OWNERS = 'button, summary, a, input, select, textarea, [role=button], [role=radio], [role=switch], [contenteditable]';

const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();

const nowS = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
function finiteVec(p) { return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z); }
function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function smoothstep(e0, e1, x) { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }

export class DesktopInput {
  constructor(canvas, camera, opts = {}) {
    this.canvas = canvas;
    this.camera = camera;
    this.getAnchor = typeof opts.getAnchor === 'function' ? opts.getAnchor : null;
    this.getBox = typeof opts.getBox === 'function' ? opts.getBox : null;
    this.getMode = typeof opts.getMode === 'function' ? opts.getMode : null;
    this.hand = makeHandState(1);
    this.hand.source = 'mouse';
    this.events = { onGesture: null, onSnap: null };
    this.cursor = new THREE.Vector3(DEFAULT_ANCHOR.x, DEFAULT_ANCHOR.y, DEFAULT_ANCHOR.z);
    this.sway = opts.sway !== false;
    this.baseFov = opts.fov || camera.fov || 60;
    this._fovSet = -1;
    this._aspectSet = -1;
    this._forceProj = true;
    this._enabled = true;
    this.time = 0;

    // camera orbit (current + target), around an eased copy of the anchor
    this.yaw = 0; this.yawT = 0;
    this.pitch = VIEW_PITCH; this.pitchT = VIEW_PITCH;
    this.dist = VIEW_DIST; this.distT = VIEW_DIST;
    this.target = new THREE.Vector3();
    this._targetInit = false;
    this.swayW = 0;
    this.lastInteract = 0;

    // pointer state
    this.ndcX = 0; this.ndcY = 0;
    this.pointerIn = false;
    this.btn = 0;                  // mouse buttons bitmask we track
    this.captured = false;         // the current mouse press started on the canvas
    this.mouseLeft = false;
    this.right = null;             // pending right button {x, y, t, drag}
    this.middle = false;
    this.orbit = null;             // {x, y} last position while orbit-dragging
    this.touches = new Map();      // pointerId -> {x, y, sx, sy}
    this.primary = -1;             // pointerId of the finger that is the hand
    this.touchHold = false;
    this.touchStart = 0;
    this.touchMoved = 0;
    this.touchFade = 0;
    this.lastTapEnd = -1; this.lastTapX = 0; this.lastTapY = 0;
    this.two = null;               // second finger {t, moved, cx, cy, d}
    this.spaceDown = false;
    this.pendingSnap = 0;
    this.snapLatch = false;        // after a snap, the press must end before the hand closes again
    this.depth = 0; this.depthT = 0;

    // virtual hand internals
    this.hold = false;
    this.snapT = 0;
    this.prevOpen = 1;
    this.cursorValid = false;
    this.cursorTarget = new THREE.Vector3();
    this.prevCursor = new THREE.Vector3();
    this.rayDir = new THREE.Vector3(0, 0, -1);
    this._pp = { handedness: 'right', palm: [0, 0, 0], quat: [0, 0, 0, 1], curl: 0, spread: 0.35, pinch: 0 };
    this._n = { x: 0, y: 0, z: -1 };
    this._f = { x: 0, y: 1, z: 0 };

    this._onDown = this._onDown.bind(this);
    this._onMove = this._onMove.bind(this);
    this._onUp = this._onUp.bind(this);
    this._onCancel = this._onCancel.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onBlur = this._onBlur.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._onBoom = this._onBoom.bind(this);
    this._onContext = (e) => e.preventDefault();
    this._onMouseDown = (e) => { if (e.button === 1) e.preventDefault(); }; // no middle-button autoscroll
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', this._onDown);
    canvas.addEventListener('mousedown', this._onMouseDown);
    canvas.addEventListener('contextmenu', this._onContext);
    canvas.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    window.addEventListener('pointercancel', this._onCancel);
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('pointerout', this._onLeave);
    // touch: the BOOM button in the thumb zone (index.html), shown while a finger holds the hand closed
    this.boomEl = typeof document !== 'undefined' ? document.getElementById('btn-boom') : null;
    this._boomOn = false;
    if (this.boomEl) this.boomEl.addEventListener('pointerdown', this._onBoom);

    this._placeCamera(0, true);
  }

  get enabled() { return this._enabled; }
  set enabled(v) {
    v = !!v;
    if (v === this._enabled) return;
    this._enabled = v;
    this._releaseAll();
    if (!v) {
      const st = this.hand;
      st.present = false; st.tracked = false; st.hold = false; st.strength = 0; st.colliderCount = 0;
      st.pinch = false; this.hold = false;
      this._showBoom(false);
    } else {
      this._targetInit = false; // snap the camera back to its orbit on the next update
      this._fovSet = -1;        // the XR session rewrote fov / projection: restore ours
      this._forceProj = true;
    }
  }

  /** Queue a snap (explosion gesture) for the next update. */
  snap(power = 1) {
    this.pendingSnap = Math.max(this.pendingSnap, clamp(+power || 1, 0, 1));
    if (this.events.onSnap) { try { this.events.onSnap(this.pendingSnap); } catch (err) { console.error(err); } }
  }

  /** Back to the default seated view (eased unless immediate). */
  resetView(immediate = false) {
    this.yawT = 0; this.pitchT = VIEW_PITCH; this.distT = VIEW_DIST; this.depthT = 0;
    if (immediate) { this.yaw = 0; this.pitch = VIEW_PITCH; this.dist = VIEW_DIST; this.depth = 0; this._targetInit = false; }
  }

  update(dt) {
    dt = dt > 0 && dt < 0.25 ? dt : 1 / 60;
    this.time += dt;
    const st = this.hand;
    st.events.length = 0;
    if (!this._enabled) {
      st.present = false; st.tracked = false; st.colliderCount = 0;
      st.presence = Math.max(0, st.presence - dt / PRESENCE_OUT);
      st.strength = Math.max(0, st.strength - STRENGTH_DOWN * dt);
      return;
    }
    this._placeCamera(dt, false);
    this._updateCursor(dt);
    this._updateHand(dt);
    this._showBoom(this.touchHold && !this.snapLatch && !this.orbit);
  }

  // The BOOM button: only touched when its state changes (no per-frame DOM writes).
  _showBoom(on) {
    if (on === this._boomOn || !this.boomEl) return;
    this._boomOn = on;
    this.boomEl.classList.toggle('show', on);
  }

  _onBoom(e) {
    if (!this._enabled) return;
    e.preventDefault();             // no focus, no emulated mouse events
    this._gesture(e);
    this.snap(1);                   // the finger on the scene stays open until it lifts (snapLatch)
  }

  dispose() {
    const c = this.canvas;
    c.removeEventListener('pointerdown', this._onDown);
    c.removeEventListener('mousedown', this._onMouseDown);
    c.removeEventListener('contextmenu', this._onContext);
    c.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    window.removeEventListener('pointercancel', this._onCancel);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('pointerout', this._onLeave);
    if (this.boomEl) { this.boomEl.removeEventListener('pointerdown', this._onBoom); this._showBoom(false); }
  }

  // ---- camera ---------------------------------------------------------------------------------
  _anchor() {
    const a = this.getAnchor ? this.getAnchor() : null;
    return finiteVec(a) ? a : DEFAULT_ANCHOR;
  }

  _box() {
    const b = this.getBox ? this.getBox() : null;
    if (b && Number.isFinite(b.cx) && Number.isFinite(b.hx) && b.hx > 0) return b;
    // fallback: the default box around the anchor, unyawed
    const a = this._anchor();
    const fb = this._fbBox || (this._fbBox = { cx: 0, cy: 0, cz: 0, hx: 0, hy: 0, hz: 0, yaw: 0, cos: 1, sin: 0 });
    fb.cx = a.x; fb.cy = BOX_H / 2; fb.cz = a.z + BOX_Z_OFFSET; fb.hx = BOX_W / 2; fb.hy = BOX_H / 2; fb.hz = BOX_D / 2;
    return fb;
  }

  // Clamp a world point into the box shrunk by `margin` (box-local, yawed about +Y).
  _clampToBox(p, margin) {
    const b = this._box();
    const c = Number.isFinite(b.cos) ? b.cos : 1, s = Number.isFinite(b.sin) ? b.sin : 0;
    const dx = p.x - b.cx, dy = p.y - b.cy, dz = p.z - b.cz;
    // R(yaw) maps box-local to world: x = c*lx + s*lz, z = -s*lx + c*lz
    let lx = c * dx - s * dz, lz = s * dx + c * dz;
    const hx = Math.max(0.01, b.hx - margin), hy = Math.max(0.01, b.hy - margin), hz = Math.max(0.01, b.hz - margin);
    lx = clamp(lx, -hx, hx);
    const ly = clamp(dy, -hy, hy);
    lz = clamp(lz, -hz, hz);
    p.x = b.cx + c * lx + s * lz; p.y = b.cy + ly; p.z = b.cz - s * lx + c * lz;
    return p;
  }

  _placeCamera(dt, immediate) {
    const cam = this.camera, a = this._anchor();
    if (immediate || !this._targetInit) {
      this.target.set(a.x, a.y, a.z);
      this.yaw = this.yawT; this.pitch = this.pitchT; this.dist = this.distT;
      this._targetInit = true;
    } else {
      const kt = 1 - Math.exp(-dt / TARGET_TAU);
      this.target.x += (a.x - this.target.x) * kt;
      this.target.y += (a.y - this.target.y) * kt;
      this.target.z += (a.z - this.target.z) * kt;
      const kc = 1 - Math.exp(-dt / CAM_TAU);
      this.yaw += (this.yawT - this.yaw) * kc;
      this.pitch += (this.pitchT - this.pitch) * kc;
      this.dist += (this.distT - this.dist) * kc;
    }
    // gentle idle drift so the landing page breathes (fades in after a few seconds without input)
    const idle = this.time - this.lastInteract;
    const busy = this.orbit || this.btn || this.touches.size > 0 || this.hold;
    const want = this.sway && idle > SWAY_DELAY && !busy ? 1 : 0;
    this.swayW += (want - this.swayW) * (1 - Math.exp(-dt / SWAY_FADE));
    const ph = (this.time / SWAY_PERIOD) * Math.PI * 2;
    const yaw = this.yaw + Math.sin(ph) * SWAY_YAW * this.swayW;
    const pitch = this.pitch + Math.sin(ph * 0.7 + 1.3) * SWAY_PITCH * this.swayW;
    const b = this._box();
    const byaw = Number.isFinite(b.yaw) ? b.yaw : 0;
    const by = Math.cos(byaw), bs = Math.sin(byaw);
    const cp = Math.cos(pitch);
    const ox = Math.sin(yaw) * cp * this.dist, oy = Math.sin(pitch) * this.dist, oz = Math.cos(yaw) * cp * this.dist;
    _v1.set(this.target.x + by * ox + bs * oz, this.target.y + oy, this.target.z - bs * ox + by * oz);
    this._clampToBox(_v1, CAM_BOX_MARGIN);
    cam.position.copy(_v1);
    cam.up.set(0, 1, 0);
    cam.lookAt(this.target);
    // keep a sensible horizontal FOV on narrow (portrait) screens
    if (this._fovSet >= 0 && Math.abs(cam.fov - this._fovSet) > 1e-6) this.baseFov = cam.fov; // someone else set it
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    let aspect = cam.aspect;
    if (w > 0 && h > 0) {
      aspect = w / h;
      if (Math.abs(cam.aspect - aspect) > 1e-3) cam.aspect = aspect;
    }
    const minV = 2 * Math.atan(Math.tan((MIN_HFOV_DEG * Math.PI) / 360) / Math.max(0.2, aspect)) * 180 / Math.PI;
    const fov = clamp(Math.max(this.baseFov, minV), 10, Math.max(this.baseFov, MAX_VFOV_DEG));
    if (this._forceProj || Math.abs(cam.fov - fov) > 1e-4 || Math.abs(cam.aspect - this._aspectSet) > 1e-6) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
      this._aspectSet = cam.aspect;
      this._forceProj = false;
    }
    this._fovSet = cam.fov;
    cam.updateMatrixWorld();
  }

  _orbitBy(dx, dy) {
    this.yawT = clamp(this.yawT - dx * ORBIT_RAD_PER_PX, -YAW_MAX, YAW_MAX);
    this.pitchT = clamp(this.pitchT + dy * ORBIT_RAD_PER_PX, PITCH_MIN, PITCH_MAX);
  }

  // ---- cursor ---------------------------------------------------------------------------------
  _updateCursor(dt) {
    const cam = this.camera;
    this.depth += (this.depthT - this.depth) * (1 - Math.exp(-dt / DEPTH_TAU));
    if (this.orbit) return; // the hand is parked (hidden) while orbiting
    const O = cam.position;
    _v2.set(this.ndcX, this.ndcY, 0.5).unproject(cam).sub(O);
    const dl = _v2.length();
    if (!(dl > 1e-9)) return;
    _v2.multiplyScalar(1 / dl); // ray direction
    cam.getWorldDirection(_v3);  // plane normal = view direction
    // plane through the anchor (pushed by the wheel depth), facing the camera
    const t0 = this.target;
    const planeD = (t0.x - O.x) * _v3.x + (t0.y - O.y) * _v3.y + (t0.z - O.z) * _v3.z + this.depth;
    const along = Math.max(CURSOR_MIN_CAM, planeD);
    const denom = Math.max(0.2, _v2.dot(_v3));
    const tt = along / denom;
    this.cursorTarget.set(O.x + _v2.x * tt, O.y + _v2.y * tt, O.z + _v2.z * tt);
    this._clampToBox(this.cursorTarget, CURSOR_BOX_MARGIN);
    this.rayDir.copy(_v2);
    if (!this.cursorValid) {
      this.cursor.copy(this.cursorTarget);
      this.prevCursor.copy(this.cursor);
      this.cursorValid = true;
    } else {
      this.cursor.lerp(this.cursorTarget, 1 - Math.exp(-dt / CURSOR_TAU));
    }
  }

  // ---- virtual hand -----------------------------------------------------------------------------
  _updateHand(dt) {
    const st = this.hand;
    if (this.touchFade > 0) this.touchFade -= dt;
    const touching = this.touches.size > 0 || this.touchFade > 0;
    const present = (this.pointerIn || touching) && !this.orbit && this.cursorValid;
    if (present && !st.present) {
      // (re)appearing: jump straight to the pointer, no velocity spike from wherever it was last
      this.cursor.copy(this.cursorTarget);
      this.prevCursor.copy(this.cursor);
      st.vel.x = st.vel.y = st.vel.z = 0;
    }
    st.present = present;
    st.tracked = present;
    st.source = 'mouse';
    st.presence = present ? Math.min(1, st.presence + dt / PRESENCE_IN) : Math.max(0, st.presence - dt / PRESENCE_OUT);

    // velocity of the cursor
    const v = st.vel;
    if (present) {
      const k = 1 - Math.exp(-dt / HAND_VEL_TAU);
      let vx = (this.cursor.x - this.prevCursor.x) / dt, vy = (this.cursor.y - this.prevCursor.y) / dt, vz = (this.cursor.z - this.prevCursor.z) / dt;
      vx = v.x + (vx - v.x) * k; vy = v.y + (vy - v.y) * k; vz = v.z + (vz - v.z) * k;
      const s = Math.hypot(vx, vy, vz);
      if (s > HAND_VEL_MAX) { const f = HAND_VEL_MAX / s; vx *= f; vy *= f; vz *= f; }
      v.x = vx; v.y = vy; v.z = vz;
    } else { v.x *= 0.8; v.y *= 0.8; v.z *= 0.8; }
    this.prevCursor.copy(this.cursor);

    // gestures: snap first (it ends a hold), then close / release from the button state
    const sculpt = this.getMode && this.getMode() === 'sculpt';
    const closedInput = (this.mouseLeft || this.touchHold) && present && !this.snapLatch;
    if (this.pendingSnap > 0) {
      if (present) {
        st.events.push({ type: 'snap', power: this.pendingSnap });
        this.snapT = SNAP_OPEN_T;
        if (this.mouseLeft || this.touchHold) this.snapLatch = true;
      }
      this.hold = false;
      this.pendingSnap = 0;
    }
    const wantHold = closedInput && !this.snapLatch && !st.blocked;
    if (wantHold && !this.hold) { this.hold = true; st.events.push({ type: 'close' }); st.holdTime = 0; }
    else if (!wantHold && this.hold) { this.hold = false; st.events.push({ type: 'release' }); }
    st.hold = this.hold;
    st.holdTime = this.hold ? st.holdTime + dt : 0;

    // openness eases like a real hand closing / opening (the sim sees a natural close)
    if (this.snapT > 0) this.snapT -= dt;
    const target = this.hold ? 0 : 1;
    const rate = this.hold ? CLOSE_RATE : this.snapT > 0 ? SNAP_OPEN_RATE : OPEN_RATE;
    this.prevOpen = st.openness;
    st.openness += (target - st.openness) * (1 - Math.exp(-dt * rate));
    if (Math.abs(st.openness - target) < 1e-4) st.openness = target;
    const r = (st.openness - this.prevOpen) / dt;
    st.openRate += (r - st.openRate) * (1 - Math.exp(-dt / 0.03));
    st.spread = this.snapT > 0 ? 1 : 0.35;
    st.fingers.fill(st.openness);
    if (st.blocked) st.strength = 0;
    else if (this.hold) {
      const tgt = smoothstep(0.62, 0.1, st.openness);
      st.strength = st.strength < tgt ? Math.min(tgt, st.strength + STRENGTH_UP * dt) : Math.max(tgt, st.strength - STRENGTH_DOWN * dt);
    } else st.strength = Math.max(0, st.strength - STRENGTH_DOWN * dt);
    st.fist = st.fist ? st.openness < FIST_OFF : st.openness < FIST_ON;
    st.pointing = false;
    // Sculpt: Space held = pinch (pull strands)
    const wantPinch = sculpt && this.spaceDown && present;
    if (wantPinch && !st.pinch) { st.pinch = true; st.events.push({ type: 'pinchStart' }); }
    else if (!wantPinch && st.pinch) { st.pinch = false; st.events.push({ type: 'pinchEnd' }); }

    // hand frame: palm at the cursor facing into the scene (along the view ray), fingers up
    const n = this._n, f = this._f, rd = this.rayDir;
    n.x = rd.x; n.y = rd.y; n.z = rd.z;
    const up = this.camera.up;
    let d = up.x * n.x + up.y * n.y + up.z * n.z;
    let fx = up.x - n.x * d, fy = up.y - n.y * d, fz = up.z - n.z * d;
    let fl = Math.hypot(fx, fy, fz);
    if (!(fl > 1e-6)) { fx = 0; fy = 0; fz = -1; d = fz * n.z; fx -= n.x * d; fy -= n.y * d; fz -= n.z * d; fl = Math.hypot(fx, fy, fz) || 1; }
    f.x = fx / fl; f.y = fy / fl; f.z = fz / fl;
    st.normal.x = n.x; st.normal.y = n.y; st.normal.z = n.z;
    st.forward.x = f.x; st.forward.y = f.y; st.forward.z = f.z;
    handFrameQuat(n, f, st.quat);
    st.palm.x = this.cursor.x; st.palm.y = this.cursor.y; st.palm.z = this.cursor.z;

    // a plausible skeleton around the palm, for any reader that wants joints
    const pp = this._pp;
    pp.palm[0] = st.palm.x; pp.palm[1] = st.palm.y; pp.palm[2] = st.palm.z;
    pp.quat[0] = st.quat.x; pp.quat[1] = st.quat.y; pp.quat[2] = st.quat.z; pp.quat[3] = st.quat.w;
    pp.curl = 1 - st.openness; pp.spread = st.spread; pp.pinch = st.pinch ? 1 : 0;
    makeHandPose(pp, st);
    const jv = st.jointVel;
    for (let k = 0; k < 25; k++) { jv[k * 3] = v.x; jv[k * 3 + 1] = v.y; jv[k * 3 + 2] = v.z; }
    st.indexTip.x = st.joints[27]; st.indexTip.y = st.joints[28]; st.indexTip.z = st.joints[29];
    st.indexTipVel.x = v.x; st.indexTipVel.y = v.y; st.indexTipVel.z = v.z;
    st.pinchPos.x = st.palm.x + n.x * 0.02; st.pinchPos.y = st.palm.y + n.y * 0.02; st.pinchPos.z = st.palm.z + n.z * 0.02;
    st.pinchDist = st.pinch ? 0.01 : 0.08;
    st.scale = 0.095;

    // one collider at the cursor so the hand can push orbs around
    const c = st.colliders;
    if (present) {
      c[0] = st.palm.x; c[1] = st.palm.y; c[2] = st.palm.z; c[3] = CURSOR_R;
      c[4] = v.x; c[5] = v.y; c[6] = v.z;
      st.colliderCount = 1;
    } else st.colliderCount = 0;
  }

  // ---- DOM events -------------------------------------------------------------------------------
  _gesture(e) {
    this.lastInteract = this.time;
    if (this.events.onGesture) { try { this.events.onGesture(e); } catch (err) { console.error(err); } }
  }

  _setNdc(e, offsetY = 0) {
    const r = this.canvas.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return;
    this.ndcX = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1.2, 1.2);
    this.ndcY = clamp(-(((e.clientY - offsetY - r.top) / r.height) * 2 - 1), -1.2, 1.2);
  }

  // Mouse buttons are tracked as a bitmask: a second button pressed while another is held arrives as
  // a pointermove (chorded buttons), not a pointerdown. Presses only count if the press started on the
  // canvas (not on the toolbar); releases always count.
  _mouseButtons(e) {
    const b = e.buttons | 0, prev = this.btn;
    this.btn = b;
    const pressed = this.captured ? b & ~prev : 0, released = prev & ~b;
    const now = nowS();
    if (pressed & 1) this.mouseLeft = true;
    if (released & 1) { this.mouseLeft = false; this.snapLatch = false; }
    if (pressed & 2) this.right = { x: e.clientX, y: e.clientY, t: now, drag: false };
    if (released & 2) {
      if (this.right && !this.right.drag && now - this.right.t < RIGHT_CLICK_T) this.snap(1); // right click
      this.right = null;
    }
    if (pressed & 4) this.middle = true;
    if (released & 4) this.middle = false;
    this._syncOrbit(e.clientX, e.clientY);
    if (b === 0) this.captured = false;
  }

  _syncOrbit(x, y) {
    const want = this.middle || (this.right && this.right.drag);
    if (want && !this.orbit) this.orbit = { x, y };
    else if (!want) this.orbit = null;
  }

  _onDown(e) {
    if (!this._enabled) return;
    this._gesture(e);
    if (e.pointerType === 'touch') { this._touchDown(e); return; }
    this.pointerIn = true;
    this.captured = true;
    this._setNdc(e);
    try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (e.button === 1) e.preventDefault(); // no autoscroll
    this._mouseButtons(e);
    // keyboard focus off any toolbar button so Space reaches us
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) document.activeElement.blur();
  }

  _onMove(e) {
    if (!this._enabled) return;
    if (e.pointerType === 'touch') { this._touchMove(e); return; }
    this.lastInteract = this.time;
    this._mouseButtons(e);
    // the hand lives over the scene only: over the landing card / toolbar it hides (re-entering the scene then
    // makes it reappear at the pointer with no velocity, instead of swatting from wherever the UI was)
    this.pointerIn = e.target === this.canvas || this.captured;
    const rt = this.right;
    if (rt && !rt.drag && Math.hypot(e.clientX - rt.x, e.clientY - rt.y) > RIGHT_CLICK_PX) {
      rt.drag = true;           // a right drag orbits (the hand hides, releasing any hold)
      this._syncOrbit(rt.x, rt.y);
    }
    if (this.orbit) {
      this._orbitBy(e.clientX - this.orbit.x, e.clientY - this.orbit.y);
      this.orbit.x = e.clientX; this.orbit.y = e.clientY;
      return;
    }
    this._setNdc(e);
  }

  _onUp(e) {
    if (!this._enabled) return;
    if (e.pointerType === 'touch') { this._touchUp(e, false); return; }
    this._mouseButtons(e);
  }

  _onCancel(e) {
    if (e.pointerType === 'touch') { this._touchUp(e, true); return; }
    this._releaseAll();
  }

  // pointerout with no relatedTarget = the pointer left the window
  _onLeave(e) {
    if (e.relatedTarget || (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen')) return;
    if (this.btn) return; // still dragging with a button held (captured)
    this.pointerIn = false;
  }

  _onBlur() { this._releaseAll(); this.pointerIn = false; }

  _releaseAll() {
    this.btn = 0; this.captured = false; this.mouseLeft = false; this.right = null; this.middle = false; this.orbit = null;
    this.touches.clear(); this.primary = -1; this.touchHold = false; this.two = null;
    this.spaceDown = false; this.snapLatch = false;
  }

  _onWheel(e) {
    if (!this._enabled) return;
    e.preventDefault(); // no page scroll / browser zoom
    this.lastInteract = this.time;
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dy = clamp(e.deltaY * scale, -300, 300);
    if (e.ctrlKey) this.distT = clamp(this.distT * Math.exp(dy * 0.004), DIST_MIN, DIST_MAX); // trackpad pinch
    else this.depthT = clamp(this.depthT - dy * DEPTH_PER_PX, DEPTH_MIN, DEPTH_MAX);
  }

  // Space belongs to the game when the page itself (body) or the scene has the focus, or a non-interactive element;
  // a focused button, summary, link or form control keeps its own Space (activate, toggle, type).
  _spaceIsOurs(e) {
    const t = e.target;
    if (!t || t === document.body || t === document.documentElement || t === this.canvas || t === this.boomEl) return true;
    if (t.isContentEditable) return false;
    return !(typeof t.closest === 'function' && t.closest(SPACE_OWNERS));
  }

  _onKeyDown(e) {
    if (!this._enabled || e.code !== 'Space') return;
    if (!this._spaceIsOurs(e)) return;
    e.preventDefault(); // no page scroll
    if (e.repeat) return;
    this._gesture(e);
    this.spaceDown = true;
    if (!(this.getMode && this.getMode() === 'sculpt')) this.snap(1);
  }

  _onKeyUp(e) {
    if (e.code !== 'Space') return;
    this.spaceDown = false;          // (always: a Sculpt pinch must end even if the focus moved meanwhile)
    if (this._spaceIsOurs(e)) e.preventDefault();
  }

  // ---- touch ------------------------------------------------------------------------------------
  _touchDown(e) {
    try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
    if (this.touches.size === 1) {
      this.primary = e.pointerId;
      this._setNdc(e, TOUCH_OFFSET_PX);
      this.touchStart = nowS();
      this.touchMoved = 0;
      this.touchFade = 0;
      if (this.lastTapEnd >= 0 && nowS() - this.lastTapEnd < DOUBLE_TAP_T &&
        Math.hypot(e.clientX - this.lastTapX, e.clientY - this.lastTapY) < DOUBLE_TAP_PX) {
        this.snap(1);          // double tap
        this.touchHold = false;
        this.snapLatch = true;
        this.lastTapEnd = -1;
      } else this.touchHold = true;
    } else if (this.touches.size === 2) {
      const c = this._touchCentroid();
      this.two = { t: nowS(), moved: false, cx: c.x, cy: c.y, d: c.d, d0: c.d };
    }
  }

  _touchCentroid() {
    let x = 0, y = 0, n = 0;
    const pts = this._tp || (this._tp = [{ x: 0, y: 0 }, { x: 0, y: 0 }]);
    for (const t of this.touches.values()) { if (n < 2) { pts[n].x = t.x; pts[n].y = t.y; } x += t.x; y += t.y; n++; }
    const r = this._tc || (this._tc = { x: 0, y: 0, d: 0 });
    r.x = n ? x / n : 0; r.y = n ? y / n : 0;
    r.d = n >= 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return r;
  }

  _touchMove(e) {
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    this.lastInteract = this.time;
    this.touchMoved += Math.hypot(e.clientX - t.x, e.clientY - t.y);
    t.x = e.clientX; t.y = e.clientY;
    if (this.touches.size === 1) {
      if (e.pointerId === this.primary && !this.orbit) this._setNdc(e, TOUCH_OFFSET_PX);
      return;
    }
    const tw = this.two;
    if (!tw) return;
    const c = this._touchCentroid();
    if (!tw.moved && (Math.hypot(c.x - tw.cx, c.y - tw.cy) > TWO_TAP_PX || Math.abs(c.d - tw.d0) > TWO_TAP_PX || nowS() - tw.t > TWO_TAP_T)) {
      tw.moved = true;
      this.orbit = { x: c.x, y: c.y };
      this.touchHold = false; // two-finger orbit releases the hand
    }
    if (this.orbit) {
      this._orbitBy(c.x - tw.cx, c.y - tw.cy);
      if (tw.d > 1 && c.d > 1) this.distT = clamp(this.distT * (tw.d / c.d), DIST_MIN, DIST_MAX);
    }
    tw.cx = c.x; tw.cy = c.y; tw.d = c.d;
  }

  _touchUp(e, cancelled) {
    if (!this.touches.has(e.pointerId)) return;
    this.touches.delete(e.pointerId);
    if (this.two && this.touches.size <= 1) {
      if (!cancelled && !this.two.moved && nowS() - this.two.t < TWO_TAP_T) this.snap(1); // quick second finger
      if (this.orbit) { this.orbit = null; this.snapLatch = true; } // remaining finger stays open until lifted
      this.two = null;
    }
    if (e.pointerId === this.primary && this.touches.size > 0) { this.touchHold = false; this.primary = -1; }
    if (this.touches.size === 0) {
      if (!cancelled && this.touchHold && nowS() - this.touchStart < TAP_T && this.touchMoved < TAP_PX) {
        this.lastTapEnd = nowS(); this.lastTapX = e.clientX; this.lastTapY = e.clientY;
      }
      this.touchHold = false;
      this.snapLatch = false;
      this.primary = -1;
      this.touchFade = cancelled ? 0 : TOUCH_FADE_T;
    }
  }
}
