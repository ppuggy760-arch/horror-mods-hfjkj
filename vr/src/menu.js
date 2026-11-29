// ORBHOLE — menu.js: the in-VR poke menu (a floating glass panel) and the wrist button that opens it.
//
//   const menu = new Menu({ audio, onMode, onTheme, onSound, onAutoReform, onReform, onRecenter, onExit });
//   scene.add(menu.object);
//   menu.update(dt, hands, head, headFwd)   every frame after hands.update, before sim.step. Sets hand.blocked.
//                   A hand's 'menu' event (a controller's X / Y or A / B) toggles the panel like the wrist button.
//   menu.setState({ mode, theme, sound, autoReform })   any subset; never redraws a canvas
//   menu.open() / menu.close() / menu.toggle() / menu.isOpen
//   menu.buttons    id -> { x, y, w, h, x0, y0, x1, y1, kind } panel-local metres (x right, y up, origin at the
//                   panel centre, z = 0 on the surface, +z toward the player). Ids: mode-<id>, theme-<id>, sound,
//                   autoreform, reform, recenter, exit, close.
//   menu.press(id)  same as a poke (works while closed too), except that 'exit' leaves at once (a POKED Exit first
//                   turns red, "Tap again to exit", and needs a second poke within 2.5 s); 'wrist' toggles like
//                   the wrist button
//
// A poke counts only when it is deliberate: an extended index finger (not a fist, a held ball or a curled finger)
// that hovered the same button for POKE_DWELL and comes in slower than POKE_MAX_SPEED. The wrist button pulses
// the first few times it appears.
//   menu.toWorld(lx, ly, lz, out) / menu.toLocal(x, y, z, out)   panel-local <-> world (tests)
//   menu.wrist      { visible, x, y, z, hand } where the wrist button is (tests); menu.hover [id|null, id|null]
//
// Callbacks: onMode(id), onTheme(id, origin /*{x,y,z} the poking fingertip or null*/), onSound(on),
// onAutoReform(on), onReform(), onRecenter(), onExit(). State is updated optimistically on a press and
// confirmed by setState().
//
// Draw calls while open: body (procedural glass), buttons (ONE instanced batch: every face, label and icon
// is a quad sampling one static atlas canvas, with hover glow, selection, depress and toggle pills done in the
// shader) and rings (fingertip proximity rings + press ripples). The wrist button is one more small quad.
// The atlas is drawn once (and again when the web fonts arrive); state changes only touch instance attributes.
// The panel ignores depth (always readable, drawn just before the hands so your fingertip stays on top).

import * as THREE from 'three';
import { MODES, THEMES, themeById, hexToRgb } from './config.js';
import {
  makeCanvasTexture, clearCanvas, onFontsReady, font, roundRect, fitFont, drawSpaced, rgba,
  FONT_DISPLAY, FONT_BODY, GLSL_SDF,
} from './text.js';

/* ---- tunables: panel ---- */
const PX_PER_M = 2560;                    // logical canvas px per metre (1 px = 0.39 mm)
const PANEL_PX_W = 1024, PANEL_PX_H = 716;
const PANEL_W = PANEL_PX_W / PX_PER_M;    // 0.40 m
const PANEL_H = PANEL_PX_H / PX_PER_M;    // 0.28 m
const PANEL_RADIUS_PX = 40;
const PANEL_GLOW_PX = 70;                 // soft outer glow / shadow around the body
const SPAWN_DIST = 0.42;                  // m in front of the head (flat forward)
const SPAWN_DROP = 0.04;                  // m below the eyes: the blob (≈0.3 m below) stays visible under the panel
const SPAWN_SIDE = 0.1;                   // m toward the poking hand (the one without the wrist button)
const OPEN_T = 0.25, CLOSE_T = 0.18;      // s
const OPEN_SCALE0 = 0.88, CLOSE_SCALE1 = 0.95;
const OPEN_RISE = 0.012;                  // m the panel floats up while it opens
const SHEEN_T = 0.9;                      // s of the light sweep across the glass after opening
const RO_PANEL = 950;                     // after every world effect, before the hands (1000+)
const AUTO_CLOSE_MODE = 0.45;             // s after picking a mode / Reform / Recenter the panel closes
const AUTO_CLOSE_ACTION = 0.35;
const IN_VIEW_COS = 0.6;                  // wrist button re-summons the panel when it is out of view ...
const IN_VIEW_DIST = 1.0;                 // ... or further than this from the head
/* ---- tunables: poke ---- */
const HOVER_Z = 0.05;                     // m in front of the surface: hover + proximity ring
const PRESS_Z = 0.006;                    // crossing this depth presses
const REARM_Z = 0.02;                     // pull back beyond this to press again
const BEHIND_MAX = -0.06;                 // tips further behind the panel than this are ignored
const COOLDOWN = 0.25;                    // s between presses (per panel)
const BLOCK_DIST = 0.12;                  // m: a fingertip this close to the open panel blocks that hand
const BLOCK_HOLD = 0.12;                  // s blocked stays on after leaving (no flicker)
const HIT_PAD_PX = 8;                     // forgiving hit area around each button (half the smallest gap)
const MIN_OPEN_TO_POKE = 0.8;             // open-animation fraction before presses count
// Only a deliberate poke presses: an extended index finger (not a fist or a curled finger brushing through; not
// gated on overall openness, a pointing hand reads ≈ 0.3), at a sane speed, after hovering the same button.
const POKE_INDEX_MIN = 0.5;               // index finger openness
const POKE_MAX_SPEED = 1.5;               // m/s fingertip speed into the panel
const POKE_DWELL = 0.05;                  // s hovering the same button before a crossing counts
const EXIT_CONFIRM_T = 2.5;               // s the Exit button waits for its second poke ("Tap again to exit")
const CTL_COOLDOWN = 0.4;                 // s between controller menu-button toggles
/* ---- tunables: button feel ---- */
const MARGIN_PX = 20;                     // glow margin around each face quad
const SINK_M = 0.004;                     // a fully pressed face sinks this far
const LIFT_M = 0.0015;                    // a hovered face rises this far
const PRESS_SCALE = 0.075, HOVER_SCALE = 0.02;
const SPRING_K = 2200, SPRING_C = 50;     // depress spring (slightly under-damped: a tiny bounce back)
const PRESS_KICK = 1.0;                   // target depress right after a press
const PRESS_VEL = 45;                     // 1/s initial sink velocity of a pressed face (bottoms out in ~30 ms)
const PRESS_HOLD = 0.08;                  // s the face stays down after a press
const FINGER_SINK = 0.012;                // m behind the surface = fully pressed by the finger
const HOVER_RATE = 16, FLASH_DECAY = 3.2, SEL_RATE = 10;
const ACCENT_TAU = 0.25;                  // s theme colour crossfade
/* ---- tunables: rings ---- */
const RING_MIN_PX = 7, RING_MAX_PX = 50;  // proximity ring radius at contact / at HOVER_Z
const RIPPLE_T = 0.42, RIPPLE_R0 = 10, RIPPLE_R1 = 80;
/* ---- tunables: wrist button ---- */
const WRIST_R = 0.016;                    // disc radius (m)
const WRIST_OUT = 0.025;                  // off the back of the wrist (along -normal)
const WRIST_BACK = 0.01;                  // toward the elbow (along -forward)
const WRIST_QUAD = 4.6;                   // quad size in disc radii (room for glow + rings)
// cos(back of wrist, direction to the head): a deliberate watch pose (≈1.0) shows it; palm-down play (0.6-0.76) not
const WRIST_FACE_ON = 0.8, WRIST_FACE_OFF = 0.65;
const WRIST_ARM_T = 0.25;                 // s the button must be visible before it can be pressed
const WRIST_MAX_SPEED = 1.0;              // m/s: a fast-moving wrist hides the button (no accidental hits)
const WRIST_FADE_IN = 8, WRIST_FADE_OUT = 10;
const WRIST_HIT_R = 0.026;                // m lateral radius that counts as a hit (disc + forgiveness)
const WRIST_PRESS_Z = 0.006, WRIST_REARM_Z = 0.025, WRIST_HOVER_Z = 0.08, WRIST_HOVER_R = 0.05;
const WRIST_COOLDOWN = 0.6;
const WRIST_BLOCK_DIST = 0.12;            // m: a POINTING fingertip this close to the button blocks that hand's holds
const WRIST_BLOCK_NEAR = 0.06;            // m: any fingertip this close does
const WRIST_INTRO_COUNT = 3;              // the first sightings per session pulse the button ...
const WRIST_INTRO_PULSES = 3;             // ... this many times
const WRIST_INTRO_DELAY = 0.2, WRIST_INTRO_GAP = 0.5;   // s before the first pulse, between pulses
const RO_WRIST = 1010;                    // after the hands: the glowing disc sits on top of the wrist

/* ---- item kinds (GLSL uses the same numbers) ---- */
const K_LABEL = 0, K_LOGO = 1, K_MODE = 2, K_THEME = 3, K_TOGGLE = 4, K_ACTION = 5, K_CLOSE = 6;
const ATLAS_W = 1024, ATLAS_GUTTER = 6;
// Atlas texels per logical px: the 0.40 m panel at ~0.42 m covers ~51° (~1000-1300 px on a Quest), so 1.5× (1536 texels
// across) is plenty with mipmaps + anisotropy, and uploads / holds 44% less than the default 2×.
const ATLAS_SCALE = 1.5;

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const fin = (x) => Number.isFinite(x);
const finVec = (p) => p && fin(p.x) && fin(p.y) && fin(p.z);
const easeOutBack = (t) => { const c = 1.6; const u = t - 1; return 1 + (c + 1) * u * u * u + c * u * u; };
const easeOutCubic = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const usableHand = (h) => !!h && h.present && (h.source === 'hand' || h.source === 'synthetic' || h.source === 'controller');
function hasMenuEvent(h) {           // a controller's X / Y or A / B this frame (hands.js 'menu' event)
  const ev = h && h.events;
  if (!ev) return false;
  for (let k = 0; k < ev.length; k++) if (ev[k] && ev[k].type === 'menu') return true;
  return false;
}

const _v = new THREE.Vector3();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _bx = new THREE.Vector3(), _by = new THREE.Vector3(), _bz = new THREE.Vector3();

/* =============================================================================================== layout */
// Every item: panel rect (x, y, w, h in logical px, y down), corner radius r, kind, and a draw(ctx, w, h) for its
// face in the atlas. Interactive items have an id that is also the button id.
function buildLayout() {
  const items = [];
  const PAD = 36;
  items.push({ id: 'header', kind: K_LOGO, x: PAD, y: 22, w: 540, h: 108, draw: drawHeader });
  items.push({ id: 'close', kind: K_CLOSE, x: PANEL_PX_W - PAD - 104, y: 24, w: 104, h: 104, r: 52, draw: drawClose });
  items.push({ id: 'label-mode', kind: K_LABEL, x: PAD + 4, y: 140, w: 240, h: 30, draw: (c, w, h) => drawSection(c, 'MODE', w, h) });
  MODES.forEach((m, i) => items.push({
    id: 'mode-' + m.id, kind: K_MODE, value: m.id, x: PAD + i * 324, y: 176, w: 304, h: 200, r: 28,
    draw: (c, w, h) => drawModeFace(c, m, i, w, h),
  }));
  items.push({ id: 'label-theme', kind: K_LABEL, x: PAD + 4, y: 392, w: 240, h: 30, draw: (c, w, h) => drawSection(c, 'THEME', w, h) });
  const sg = (PANEL_PX_W - 2 * PAD - THEMES.length * 104) / (THEMES.length - 1);
  THEMES.forEach((t, i) => items.push({
    id: 'theme-' + t.id, kind: K_THEME, value: t.id, x: PAD + i * (104 + sg), y: 428, w: 104, h: 140, r: 50, oy: -18,
    draw: (c, w, h) => drawSwatch(c, t, w, h),
  }));
  const bottom = [
    { id: 'sound', kind: K_TOGGLE, label: 'Sound', icon: iconSound },
    { id: 'autoreform', kind: K_TOGGLE, label: 'Auto-reform', icon: iconAutoReform },
    { id: 'reform', kind: K_ACTION, label: 'Reform', icon: iconReform },
    { id: 'recenter', kind: K_ACTION, label: 'Recenter', icon: iconRecenter },
    { id: 'exit', kind: K_ACTION, label: 'Exit', icon: iconExit, warn: 1 },     // (right in VR and in MR)
  ];
  const bw = (PANEL_PX_W - 2 * PAD - 4 * 16) / 5;
  bottom.forEach((b, i) => items.push({
    id: b.id, kind: b.kind, x: PAD + i * (bw + 16), y: 584, w: bw, h: 108, r: 24, warn: b.warn || 0,
    draw: (c, w, h) => drawBottomFace(c, b, w, h),
  }));
  // The Exit button's "Tap again to exit" face: a second instance over it (not a button of its own). The shader
  // crossfades the two with uWarn (warn 1 = the normal face, 2 = this one), so arming Exit redraws nothing.
  const ex = items[items.length - 1];
  items.push({ id: 'exit-confirm', kind: K_ACTION, overlay: true, warn: 2, x: ex.x, y: ex.y, w: ex.w, h: ex.h, r: ex.r, draw: drawExitConfirm });
  for (const it of items) { it.r = it.r || 0; it.oy = it.oy || 0; it.warn = it.warn || 0; }
  packAtlas(items);
  return items;
}

// Shelf-pack faces into the atlas (largest rows first).
function packAtlas(items) {
  const order = items.slice().sort((a, b) => b.h - a.h);
  let x = ATLAS_GUTTER, y = ATLAS_GUTTER, rowH = 0;
  for (const it of order) {
    const w = Math.ceil(it.w), h = Math.ceil(it.h);
    if (x + w + ATLAS_GUTTER > ATLAS_W) { x = ATLAS_GUTTER; y += rowH + ATLAS_GUTTER; rowH = 0; }
    it.ax = x; it.ay = y;
    x += w + ATLAS_GUTTER;
    rowH = Math.max(rowH, h);
  }
  return y + rowH + ATLAS_GUTTER;
}

/* =============================================================================================== atlas art */
// Everything in the atlas is theme-neutral (white on glass); the theme accent is added in the shaders.
const WHITE = 'rgba(255,255,255,0.96)';
const SOFT = 'rgba(255,255,255,0.62)';

function glassFace(ctx, w, h, r) {
  roundRect(ctx, 1.5, 1.5, w - 3, h - 3, r);
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(255,255,255,0.105)');
  g.addColorStop(0.55, 'rgba(255,255,255,0.05)');
  g.addColorStop(1, 'rgba(255,255,255,0.035)');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = 1.5;
  const s = ctx.createLinearGradient(0, 0, 0, h);
  s.addColorStop(0, 'rgba(255,255,255,0.30)');
  s.addColorStop(1, 'rgba(255,255,255,0.08)');
  ctx.strokeStyle = s;
  ctx.stroke();
}

function glossyDot(ctx, x, y, r, hex, glow = 0) {
  const [cr, cg, cb] = hexToRgb(hex).map((c) => Math.round(c * 255));
  if (glow > 0) {
    const gg = ctx.createRadialGradient(x, y, r * 0.5, x, y, r * 2.4);
    gg.addColorStop(0, `rgba(${cr},${cg},${cb},${0.35 * glow})`);
    gg.addColorStop(1, `rgba(${cr},${cg},${cb},0)`);
    ctx.fillStyle = gg;
    ctx.beginPath(); ctx.arc(x, y, r * 2.4, 0, Math.PI * 2); ctx.fill();
  }
  const g = ctx.createRadialGradient(x - r * 0.38, y - r * 0.42, r * 0.08, x, y, r);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.28, `rgb(${Math.min(255, cr + 60)},${Math.min(255, cg + 60)},${Math.min(255, cb + 60)})`);
  g.addColorStop(0.75, `rgb(${cr},${cg},${cb})`);
  g.addColorStop(1, `rgb(${Math.round(cr * 0.55)},${Math.round(cg * 0.55)},${Math.round(cb * 0.55)})`);
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}

// The ORBHOLE mark: a dark event horizon, a tilted accretion ring and orbs falling in.
function drawMark(ctx, cx, cy, R) {
  ctx.save();
  ctx.translate(cx, cy);
  const halo = ctx.createRadialGradient(0, 0, R * 0.3, 0, 0, R * 1.05);
  halo.addColorStop(0, 'rgba(255,255,255,0.0)');
  halo.addColorStop(0.55, 'rgba(255,255,255,0.10)');
  halo.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = halo;
  ctx.beginPath(); ctx.arc(0, 0, R * 1.05, 0, Math.PI * 2); ctx.fill();
  // back half of the ring
  ctx.save();
  ctx.rotate(-0.35);
  ctx.scale(1, 0.34);
  ctx.lineWidth = R * 0.16;
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.beginPath(); ctx.arc(0, 0, R * 0.86, Math.PI, Math.PI * 2); ctx.stroke();
  ctx.restore();
  // far-disc light bent over the top of the hole (gravitational lensing), as in assets/icon.svg
  ctx.save();
  ctx.rotate(-0.35);
  ctx.lineCap = 'round';
  ctx.lineWidth = R * 0.08;
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.beginPath(); ctx.ellipse(0, R * 0.02, R * 0.56, R * 0.53, 0, Math.PI * 1.02, Math.PI * 1.98); ctx.stroke();
  ctx.restore();
  // event horizon
  ctx.fillStyle = '#04050b';
  ctx.beginPath(); ctx.arc(0, 0, R * 0.42, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = R * 0.07;
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.stroke();
  // front half of the ring
  ctx.save();
  ctx.rotate(-0.35);
  ctx.scale(1, 0.34);
  ctx.lineWidth = R * 0.2;
  const rg = ctx.createLinearGradient(-R, 0, R, 0);
  rg.addColorStop(0, 'rgba(255,255,255,0.35)');
  rg.addColorStop(0.5, 'rgba(255,255,255,1)');
  rg.addColorStop(1, 'rgba(255,255,255,0.35)');
  ctx.strokeStyle = rg;
  ctx.beginPath(); ctx.arc(0, 0, R * 0.86, 0, Math.PI); ctx.stroke();
  ctx.restore();
  // orbs spiralling in
  const orbs = [[0.98, -0.62, 0.15], [0.62, -0.95, 0.11], [-0.92, 0.5, 0.13], [-0.4, 0.92, 0.09]];
  for (const [ox, oy, r] of orbs) glossyDot(ctx, ox * R, oy * R, r * R, '#e8eeff');
  ctx.restore();
}

function drawHeader(ctx, w, h) {
  drawMark(ctx, 50, h / 2, 42);
  ctx.textBaseline = 'alphabetic';
  ctx.font = font(800, 46, FONT_DISPLAY);
  ctx.fillStyle = WHITE;
  drawSpaced(ctx, 'ORBHOLE', 112, h / 2 + 15, 4, 'left');
  ctx.font = font(500, 19, FONT_BODY);
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  drawSpaced(ctx, 'MENU', 116 + 2, h / 2 + 44, 5, 'left');
}

function drawSection(ctx, text, w, h) {
  ctx.textBaseline = 'middle';
  ctx.font = font(600, 18, FONT_BODY);
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  drawSpaced(ctx, text, 0, h / 2 + 1, 5, 'left');
}

function drawModeFace(ctx, m, i, w, h) {
  glassFace(ctx, w, h, 28);
  const icons = [iconSpiral, iconHand, iconVacuum];
  (icons[i] || iconSpiral)(ctx, w / 2, 74, 1);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = WHITE;
  fitFont(ctx, m.name, w - 30, 700, 28, FONT_DISPLAY, 18);
  drawSpaced(ctx, m.name, w / 2, 152, 1, 'center');
  ctx.fillStyle = SOFT;
  fitFont(ctx, m.sub, w - 30, 500, 20, FONT_BODY, 14);
  drawSpaced(ctx, m.sub, w / 2, 181, 0, 'center');
}

function drawSwatch(ctx, t, w, h) {
  const cx = w / 2, cy = 52, R = 49;
  // dark sky disc
  const sky = ctx.createRadialGradient(cx, cy - 18, 4, cx, cy, R);
  sky.addColorStop(0, t.sky.bottom);
  sky.addColorStop(1, t.sky.top);
  ctx.fillStyle = sky;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
  // nebula tint
  const neb = ctx.createRadialGradient(cx + 16, cy + 20, 2, cx + 16, cy + 20, R);
  neb.addColorStop(0, rgba(t.sky.neb1, 0.45));
  neb.addColorStop(1, rgba(t.sky.neb1, 0));
  ctx.fillStyle = neb;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
  // a little blob: 7 base orbs + 1 accent
  const pts = [[0, 0], [-1, 0], [1, 0], [-0.5, -0.87], [0.5, -0.87], [-0.5, 0.87], [0.5, 0.87]];
  const s = 21;
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, R - 1, 0, Math.PI * 2); ctx.clip();
  for (let k = 0; k < pts.length; k++) {
    const hex = k === 4 ? t.accent[0] : t.base[k % t.base.length];
    glossyDot(ctx, cx + pts[k][0] * s, cy + pts[k][1] * s + 2, 10.5, hex, 0.6 + t.glow);
  }
  ctx.restore();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(255,255,255,0.82)';
  fitFont(ctx, t.name, w + 10, 600, 20, FONT_BODY, 14);
  drawSpaced(ctx, t.name, cx, 131, 0.5, 'center');
}

function drawBottomFace(ctx, b, w, h) {
  glassFace(ctx, w, h, 24);
  b.icon(ctx, w / 2, 42, 1);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = WHITE;
  fitFont(ctx, b.label, w - 20, 600, 22, FONT_BODY, 15);
  drawSpaced(ctx, b.label, w / 2, 90, 0.3, 'center');
}

// Exit, armed by a first poke: red glass, "Tap again / to exit" (the red does not follow the theme: it is a warning)
function drawExitConfirm(ctx, w, h) {
  roundRect(ctx, 1.5, 1.5, w - 3, h - 3, 24);
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(255,70,80,0.42)');
  g.addColorStop(1, 'rgba(200,20,40,0.30)');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,150,155,0.85)';
  ctx.stroke();
  iconExit(ctx, w / 2, 32, 1);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = WHITE;
  fitFont(ctx, 'Tap again', w - 20, 700, 22, FONT_BODY, 15);
  drawSpaced(ctx, 'Tap again', w / 2, 74, 0.3, 'center');
  ctx.fillStyle = 'rgba(255,255,255,0.8)';
  fitFont(ctx, 'to exit', w - 20, 500, 18, FONT_BODY, 13);
  drawSpaced(ctx, 'to exit', w / 2, 96, 0.3, 'center');
}

function drawClose(ctx, w, h) {
  ctx.beginPath(); ctx.arc(w / 2, h / 2, 50.5, 0, Math.PI * 2);
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(255,255,255,0.11)');
  g.addColorStop(1, 'rgba(255,255,255,0.04)');
  ctx.fillStyle = g; ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255,255,255,0.26)'; ctx.stroke();
  ctx.lineCap = 'round';
  ctx.lineWidth = 6;
  ctx.strokeStyle = WHITE;
  const a = 17;
  ctx.beginPath();
  ctx.moveTo(w / 2 - a, h / 2 - a); ctx.lineTo(w / 2 + a, h / 2 + a);
  ctx.moveTo(w / 2 + a, h / 2 - a); ctx.lineTo(w / 2 - a, h / 2 + a);
  ctx.stroke();
}

/* ---- icons (drawn white; cx, cy = centre) ---- */
function iconSpiral(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.lineCap = 'round';
  const R = 44, SEG = 36;
  for (let a = 0; a < 3; a++) {
    const base = a * Math.PI * 2 / 3 + 0.4;
    for (let i = 0; i < SEG; i++) {
      const t0 = i / SEG, t1 = (i + 1) / SEG;
      const r0 = R * (0.2 + 0.8 * t0), r1 = R * (0.2 + 0.8 * t1);
      const a0 = base + t0 * 2.5, a1 = base + t1 * 2.5;
      ctx.strokeStyle = `rgba(255,255,255,${(0.98 - 0.8 * t0).toFixed(3)})`;
      ctx.lineWidth = 9 * (1 - t0) + 1.5;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a0) * r0, Math.sin(a0) * r0);
      ctx.lineTo(Math.cos(a1) * r1, Math.sin(a1) * r1);
      ctx.stroke();
    }
  }
  ctx.fillStyle = '#05060d';
  ctx.beginPath(); ctx.arc(0, 0, 11, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = 2.5; ctx.strokeStyle = WHITE; ctx.stroke();
  for (const [x, y, r] of [[38, -24, 4.5], [-40, 8, 4], [10, 41, 3.5], [-18, -40, 3]]) glossyDot(ctx, x, y, r, '#ffffff');
  ctx.restore();
}

function iconHand(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx - 4, cy + 4);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = WHITE;
  ctx.fillStyle = WHITE;
  // palm
  roundRect(ctx, -21, -4, 42, 38, 15);
  ctx.fill();
  // fingers [x, angle, length, width]
  const F = [[-15, -0.16, 33, 11], [-5, -0.05, 39, 11.5], [5.5, 0.06, 37, 11.5], [15.5, 0.18, 29, 10]];
  for (const [x, a, l, wd] of F) {
    ctx.lineWidth = wd;
    ctx.beginPath();
    ctx.moveTo(x, 2);
    ctx.lineTo(x + Math.sin(a) * l, 2 - Math.cos(a) * l);
    ctx.stroke();
  }
  // thumb
  ctx.lineWidth = 12;
  ctx.beginPath(); ctx.moveTo(-15, 22); ctx.lineTo(-33, 2); ctx.stroke();
  // finger creases (cut-outs keep the silhouette readable)
  ctx.globalCompositeOperation = 'destination-out';
  ctx.lineWidth = 2;
  for (const [x, a] of F) {
    ctx.beginPath();
    ctx.moveTo(x + 5.6 + Math.sin(a) * 4, -2);
    ctx.lineTo(x + 5.6 + Math.sin(a) * 18, -2 - Math.cos(a) * 14);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'source-over';
  // orbs being pushed
  for (const [x, y, r] of [[34, -30, 6], [42, -14, 5], [30, -46, 4.2], [46, -36, 3.6]]) glossyDot(ctx, x, y, r, '#ffffff');
  ctx.restore();
}

function iconVacuum(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx + 6, cy);
  ctx.fillStyle = WHITE;
  ctx.strokeStyle = WHITE;
  ctx.lineJoin = 'round';
  // funnel (mouth on the left) + tube
  ctx.beginPath();
  ctx.moveTo(-8, -26); ctx.lineTo(22, -9); ctx.lineTo(44, -9); ctx.lineTo(44, 9); ctx.lineTo(22, 9); ctx.lineTo(-8, 26);
  ctx.quadraticCurveTo(-15, 0, -8, -26);
  ctx.closePath();
  ctx.fill();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath(); ctx.ellipse(-9, 0, 5, 21, 0, 0, Math.PI * 2); ctx.fill();
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.beginPath(); ctx.ellipse(-9, 0, 4.2, 19.5, 0, 0, Math.PI * 2); ctx.fill();
  // orbs streaming in, with motion trails
  ctx.lineCap = 'round';
  const S = [[-48, -20, 5.5], [-54, 4, 6.5], [-38, 18, 4.6], [-30, -6, 4.2], [-62, -6, 3.6]];
  for (const [x, y, r] of S) {
    const tr = ctx.createLinearGradient(x - 18, y, x, y);
    tr.addColorStop(0, 'rgba(255,255,255,0)');
    tr.addColorStop(1, 'rgba(255,255,255,0.55)');
    ctx.strokeStyle = tr;
    ctx.lineWidth = r * 1.2;
    ctx.beginPath(); ctx.moveTo(x - 18, y - y * 0.25); ctx.lineTo(x, y); ctx.stroke();
    glossyDot(ctx, x, y, r, '#ffffff');
  }
  ctx.restore();
}

function iconSound(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx - 6, cy);
  ctx.fillStyle = WHITE; ctx.strokeStyle = WHITE;
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-16, -7); ctx.lineTo(-7, -7); ctx.lineTo(4, -17); ctx.lineTo(4, 17); ctx.lineTo(-7, 7); ctx.lineTo(-16, 7);
  ctx.closePath(); ctx.fill();
  ctx.lineWidth = 3.5;
  ctx.beginPath(); ctx.arc(6, 0, 9, -0.85, 0.85); ctx.stroke();
  ctx.beginPath(); ctx.arc(6, 0, 17, -0.85, 0.85); ctx.stroke();
  ctx.restore();
}

function iconAutoReform(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE;
  ctx.lineWidth = 3.5; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(0, 0, 17, -1.2, 4.1); ctx.stroke();
  const a = -1.2, hx = Math.cos(a) * 17, hy = Math.sin(a) * 17;
  ctx.beginPath();
  ctx.moveTo(hx + 7.5, hy - 3.5); ctx.lineTo(hx - 1.5, hy - 1.5); ctx.lineTo(hx + 3.5, hy + 7);
  ctx.lineJoin = 'round'; ctx.stroke();
  for (const [x, y] of [[0, 0], [-6, 2.5], [5, 4], [1.5, -6]]) glossyDot(ctx, x, y, 3.6, '#ffffff');
  ctx.restore();
}

function iconReform(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = WHITE; ctx.lineWidth = 3.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (let k = 0; k < 4; k++) {
    ctx.save();
    ctx.rotate(Math.PI / 4 + k * Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(22, 0); ctx.lineTo(12, 0); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(16, -4.5); ctx.lineTo(11.5, 0); ctx.lineTo(16, 4.5); ctx.stroke();
    ctx.restore();
  }
  for (const [x, y] of [[0, -3.5], [-3.5, 2.5], [3.5, 2.5]]) glossyDot(ctx, x, y, 3.9, '#ffffff');
  ctx.restore();
}

function iconRecenter(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE; ctx.lineWidth = 3.2; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(0, 0, 13, 0, Math.PI * 2); ctx.stroke();
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * 17, Math.sin(a) * 17); ctx.lineTo(Math.cos(a) * 23, Math.sin(a) * 23);
    ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(0, 0, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

function iconExit(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx - 3, cy);
  ctx.strokeStyle = WHITE; ctx.lineWidth = 3.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(4, -12); ctx.lineTo(4, -17); ctx.lineTo(-17, -17); ctx.lineTo(-17, 17); ctx.lineTo(4, 17); ctx.lineTo(4, 12);
  ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-6, 0); ctx.lineTo(21, 0); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(14, -7); ctx.lineTo(21, 0); ctx.lineTo(14, 7); ctx.stroke();
  ctx.restore();
}

/* =============================================================================================== shaders */
const PANEL_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// Procedural glass body: rounded-rect SDF, gradient fill, accent rim, dark contact shadow + accent glow outside,
// and a light sweep after opening. All colours sRGB, output premultiplied.
const PANEL_FRAG = /* glsl */`
uniform vec2 uHalfPx;
uniform vec2 uQuadPx;
uniform float uRadius;
uniform float uGlowPx;
uniform vec3 uAccent;
uniform float uOpacity;
uniform float uSheen;
varying vec2 vUv;
${GLSL_SDF}
void main() {
  vec2 p = (vUv - 0.5) * uQuadPx;                       // px from the centre, y up
  float d = sdRoundRect(p, uHalfPx, uRadius);
  float aa = max(fwidth(d), 1e-3);
  float inside = 1.0 - smoothstep(-aa, aa, d);
  float ty = clamp(0.5 - p.y / (2.0 * uHalfPx.y), 0.0, 1.0);   // 0 top .. 1 bottom
  vec3 body = mix(vec3(0.082, 0.098, 0.180), vec3(0.030, 0.038, 0.085), ty);
  body += uAccent * 0.045 * (1.0 - ty) * (1.0 - ty);
  float ra = mix(0.90, 0.95, ty);
  vec4 col = vec4(body * ra, ra) * inside;
  // light sweep (only right after opening)
  float band = (p.x * 0.55 - p.y) / uHalfPx.x;
  float pos = mix(-2.2, 2.2, uSheen);
  col.rgb += vec3(0.07) * exp(-pow((band - pos) * 2.6, 2.0)) * inside * step(0.001, uSheen) * (1.0 - uSheen);
  // rim: bright glass edge at the top, accent-tinted, fading down
  float rim = 1.0 - smoothstep(0.35, 0.35 + 1.4 * aa + 0.6, abs(d + 1.0));
  vec3 rimC = mix(vec3(1.0), uAccent, 0.5) * mix(0.85, 0.28, ty);
  col.rgb += rimC * rim;
  col.a = max(col.a, rim * 0.6);
  // outside: dark halo for contrast over bright scenes + soft accent glow
  float o = max(d, 0.0) / uGlowPx;
  float fade = 1.0 - smoothstep(0.55, 1.0, o);
  float outside = 1.0 - inside;
  col.a += exp(-o * 3.2) * 0.42 * fade * outside * (1.0 - col.a);
  col.rgb += uAccent * exp(-o * 5.0) * 0.20 * fade * outside;
  gl_FragColor = col * uOpacity;
}`;

const BTN_VERT = /* glsl */`
attribute vec4 aRect;     // panel px: x, y (top-left, y down), w, h
attribute vec4 aAtlas;    // atlas uv of the face: u0, v0 (top), u1, v1 (bottom)
attribute vec4 aShape;    // kind, corner radius px, shape centre y offset px, warn (0 -, 1 Exit, 2 "Tap again")
attribute vec4 aState;    // hover, press (+ sunk / - lifted), flash, selected (animated 0..1)
uniform vec2 uPanelPx;
uniform vec2 uPanelM;
uniform float uMargin;
uniform float uSink;
uniform float uLift;
uniform float uWarn;      // 0 .. 1: Exit armed (its "Tap again to exit" face shows)
varying vec2 vLocal;
varying vec2 vHalf;
varying vec4 vAtlas;
varying vec4 vShape;
varying vec4 vState;
varying float vVis;
void main() {
  // the Exit button's two faces crossfade; a face at zero is collapsed (no fragments)
  vVis = aShape.w < 0.5 ? 1.0 : (aShape.w < 1.5 ? 1.0 - uWarn : uWarn);
  if (vVis < 0.002) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float m = aShape.x > 0.5 ? uMargin : 0.0;
  vHalf = 0.5 * aRect.zw;
  vec2 c = aRect.xy + vHalf;
  vec2 lp = vec2(position.x, -position.y) * 2.0 * (vHalf + m);    // px from the face centre, y down
  vLocal = lp;
  vAtlas = aAtlas; vShape = aShape; vState = aState;
  vec2 px = c + lp;
  float z = 0.0006 + uLift * aState.x - uSink * max(aState.y, 0.0) + uLift * max(-aState.y, 0.0);
  vec3 pos = vec3((px.x / uPanelPx.x - 0.5) * uPanelM.x, (0.5 - px.y / uPanelPx.y) * uPanelM.y, z);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}`;

const BTN_FRAG = /* glsl */`
uniform sampler2D uAtlas;
uniform vec3 uAccent;
uniform float uOpacity;
uniform float uContent;
uniform float uMargin;
uniform float uPressScale;
uniform float uHoverScale;
varying vec2 vLocal;
varying vec2 vHalf;
varying vec4 vAtlas;
varying vec4 vShape;
varying vec4 vState;
varying float vVis;
${GLSL_SDF}
void main() {
  float kind = vShape.x;
  vec3 accent = vShape.w > 1.5 ? vec3(1.0, 0.24, 0.28) : uAccent;   // the armed Exit glows red
  float hover = vState.x, press = vState.y, flash = vState.z, sel = vState.w;
  bool interactive = kind > 1.5;
  float s = interactive ? 1.0 + uHoverScale * hover - uPressScale * press : 1.0;
  vec2 q = vLocal / s;                                   // face px (the face scales about its centre)
  vec2 f = q / (2.0 * vHalf) + 0.5;                      // 0..1 across the face, y down
  float inRect = step(0.0, f.x) * step(f.x, 1.0) * step(0.0, f.y) * step(f.y, 1.0);
  vec2 fc = clamp(f, 0.0, 1.0);
  vec4 tex = texture2D(uAtlas, vec2(mix(vAtlas.x, vAtlas.z, fc.x), mix(vAtlas.y, vAtlas.w, fc.y)), -0.3) * inRect;

  bool isTheme = abs(kind - 3.0) < 0.5;
  bool isToggle = abs(kind - 4.0) < 0.5;
  vec2 sc = vec2(0.0, vShape.z);
  vec2 sh = isTheme ? vec2(vShape.y) : vHalf;
  float d = sdRoundRect(q - sc, sh, vShape.y) * s;      // panel px, negative inside the (scaled) face
  float d0 = sdRoundRect(vLocal - sc, sh, vShape.y);    // the face's resting outline
  float aa = max(fwidth(d), 1e-3);
  float inside = 1.0 - smoothstep(-aa, aa, d);

  vec4 col = vec4(0.0);
  if (interactive) {
    // the well: a dark recess between the sunk face and its resting outline
    float p01 = clamp(press * 3.0, 0.0, 1.0);
    float well = (1.0 - smoothstep(-aa, aa, d0)) * (1.0 - inside) * p01;
    col = vec4(0.0, 0.0, 0.0, 0.6 * well);
    // selected mode / action: accent glass fill + border under the face content
    if (abs(kind - 2.0) < 0.5) {
      float g = mix(0.34, 0.12, clamp(f.y, 0.0, 1.0)) * sel;
      vec4 fill = vec4(accent * g, g) * inside;
      col = fill + col * (1.0 - fill.a);
      float border = (1.0 - smoothstep(1.2, 1.2 + aa, abs(d + 1.6))) * sel;
      col.rgb += accent * border * 0.95;
      col.a = max(col.a, border * 0.9);
    }
  }
  col = tex + col * (1.0 - tex.a);

  if (interactive) {
    vec3 hi = mix(vec3(1.0), accent, 0.6);
    // sunk: the face falls into shadow from its top edge, and the socket's lit rim shows around it
    float p01 = clamp(press * 2.0, 0.0, 1.0);
    float shade = p01 * inside * (0.16 + 0.34 * exp(d / 7.0)) * (0.6 + 0.4 * (1.0 - clamp(f.y, 0.0, 1.0)));
    col.rgb *= 1.0 - shade;
    col.a = max(col.a, shade * inside * 0.5);
    float socket = (1.0 - smoothstep(0.4, 1.4 + aa, abs(d0 + 0.5))) * p01 * (1.0 - inside);
    col.rgb += hi * socket * 0.55;
    col.a = max(col.a, socket * 0.5);
    if (isTheme) {
      // selection ring around the swatch disc
      float rr = length(q - sc) * s;
      float ring = (1.0 - smoothstep(1.6, 1.6 + aa, abs(rr - (vShape.y + 7.0)))) * sel;
      col.rgb += vec3(1.0) * ring * 0.95;
      col.a = max(col.a, ring * 0.95);
      col.rgb += accent * exp(-abs(rr - (vShape.y + 7.0)) / 7.0) * 0.45 * sel;
    }
    if (isToggle) {
      // on/off pill in the top-right corner; the knob slides with sel
      vec2 pc = vec2(vHalf.x - 34.0, -vHalf.y + 22.0);
      float dp = sdRoundRect(q - pc, vec2(19.0, 10.5), 10.5) * s;
      float pill = 1.0 - smoothstep(-aa, aa, dp);
      vec3 pillC = mix(vec3(0.16, 0.17, 0.24), accent * 0.95, sel);
      col = vec4(pillC, 1.0) * pill * 0.95 + col * (1.0 - pill * 0.95);
      float edge = (1.0 - smoothstep(0.6, 0.6 + aa, abs(dp + 0.6))) * (1.0 - sel);
      col.rgb += vec3(0.35) * edge;
      vec2 kc = pc + vec2(mix(-8.5, 8.5, sel), 0.0);
      float kd = (length(q - kc) - 7.5) * s;
      float knob = 1.0 - smoothstep(-aa, aa, kd);
      vec3 knobC = mix(vec3(0.62, 0.64, 0.72), vec3(1.0), sel);
      col = vec4(knobC, 1.0) * knob + col * (1.0 - knob);
    }
    // hover / press: bright rim + soft outer glow + a flash inside
    float rim = 1.0 - smoothstep(0.0, 1.0 + aa, abs(d + 0.9));
    float outer = step(0.0, d) * pow(1.0 - clamp(d / uMargin, 0.0, 1.0), 2.2);
    float glowI = hover * 0.55 + flash * 1.1 + (isTheme ? 0.0 : 0.18 * sel);
    col.rgb += accent * outer * glowI;
    col.rgb += hi * rim * (hover * 0.7 + flash * 0.8);
    col.rgb += accent * inside * (flash * 0.32 + hover * 0.05);
  } else if (kind > 0.5) {
    // the logo: a soft accent halo behind the mark
    float r = length(vLocal - vec2(-vHalf.x + 50.0, 0.0));
    col.rgb += accent * exp(-r / 26.0) * 0.55 * (1.0 - tex.a * 0.6);
  }
  gl_FragColor = col * (uOpacity * uContent * vVis);
}`;

const RING_VERT = /* glsl */`
attribute vec4 aRing;     // x, y panel px (y down), radius px, width px
attribute vec4 aRingC;    // alpha, accent mix, centre dot, unused
uniform vec2 uPanelPx;
uniform vec2 uPanelM;
varying vec2 vP;
varying vec4 vR;
varying vec4 vC;
void main() {
  float ext = aRing.z + aRing.w * 3.0 + 6.0;
  vec2 lp = position.xy * 2.0 * ext;
  vP = lp; vR = aRing; vC = aRingC;
  vec2 px = vec2(aRing.x + lp.x, aRing.y - lp.y);
  vec3 pos = vec3((px.x / uPanelPx.x - 0.5) * uPanelM.x, (0.5 - px.y / uPanelPx.y) * uPanelM.y, 0.0015);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}`;

const RING_FRAG = /* glsl */`
uniform vec3 uAccent;
uniform float uOpacity;
varying vec2 vP;
varying vec4 vR;
varying vec4 vC;
void main() {
  float r = length(vP);
  float aa = max(fwidth(r), 1e-3);
  float dr = abs(r - vR.z);
  float ring = 1.0 - smoothstep(vR.w * 0.5, vR.w * 0.5 + aa, dr);
  float glow = exp(-dr / max(vR.w * 1.8, 1.0)) * 0.5;
  float dotv = (1.0 - smoothstep(3.2, 3.2 + aa, r)) * vC.z;
  vec3 c = mix(vec3(1.0), uAccent, vC.y);
  float a = vC.x;
  vec4 col = vec4(0.0, 0.0, 0.0, ring * a * 0.35);       // a thin dark under-stroke keeps it visible on white
  col.rgb += c * (ring + glow * (1.0 - ring)) * a;
  col.rgb += vec3(1.0) * dotv;
  col.a = max(col.a, dotv);
  gl_FragColor = col * uOpacity;
}`;

const WRIST_FRAG = /* glsl */`
uniform vec3 uAccent;
uniform float uVis;
uniform float uProx;
uniform float uPulse;
uniform float uOpen;
uniform float uTime;
uniform float uQuad;
varying vec2 vUv;
void main() {
  vec2 p = (vUv - 0.5) * uQuad;                          // in disc radii
  float r = length(p);
  float aa = max(fwidth(r), 1e-4) * 1.2;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  vec3 bright = mix(vec3(1.0), uAccent, 0.35);
  vec4 col = vec4(vec3(0.028, 0.034, 0.075) * 0.93, 0.93) * disc;
  // closed: an orb-hole (glowing ring + two orbiting orbs); open: a close cross
  float ring = (1.0 - smoothstep(0.075, 0.075 + aa, abs(r - 0.56))) * (1.0 - uOpen);
  float ang = uTime * 1.7;
  vec2 o1 = 0.56 * vec2(cos(ang), sin(ang));
  float dots = (1.0 - smoothstep(0.15, 0.15 + aa, length(p - o1))) + (1.0 - smoothstep(0.11, 0.11 + aa, length(p + o1)));
  vec2 q = abs(vec2(p.x + p.y, p.x - p.y) * 0.70710678);
  float bar = min(max(q.x - 0.5, q.y - 0.085), max(q.y - 0.5, q.x - 0.085));
  float cross = (1.0 - smoothstep(-aa, aa, bar)) * uOpen;
  float glyph = clamp(ring + dots * (1.0 - uOpen) + cross, 0.0, 1.0);
  col.rgb += bright * glyph * (0.8 + 0.4 * uProx);
  col.rgb += uAccent * exp(-r * r * 5.0) * (0.12 + 0.45 * uProx + 0.9 * uPulse) * disc;
  float rim = 1.0 - smoothstep(0.045, 0.045 + aa, abs(r - 0.965));
  col.rgb += mix(uAccent, vec3(1.0), 0.3) * rim * 0.9;
  col.a = max(col.a, rim);
  float o = max(r - 1.0, 0.0);
  col.rgb += uAccent * exp(-o * 3.5) * (0.22 + 0.6 * uProx + 0.6 * uPulse) * (1.0 - disc);
  col.a += exp(-o * 6.0) * 0.22 * (1.0 - disc);
  // proximity ring shrinks onto the rim as the finger comes in
  float rr = mix(2.05, 1.12, uProx);
  col.rgb += bright * (1.0 - smoothstep(0.035, 0.035 + aa, abs(r - rr))) * uProx * 0.9;
  // press pulse
  float pr = 1.0 + 1.15 * (1.0 - uPulse);
  col.rgb += bright * (1.0 - smoothstep(0.06, 0.06 + aa, abs(r - pr))) * uPulse;
  gl_FragColor = col * uVis;
}`;

function uiMaterial(vertexShader, fragmentShader, uniforms, depthTest = false) {
  return new THREE.ShaderMaterial({
    vertexShader, fragmentShader, uniforms,
    transparent: true, depthWrite: false, depthTest,
    premultipliedAlpha: true, blending: THREE.NormalBlending, // ONE, ONE_MINUS_SRC_ALPHA
    toneMapped: false, side: THREE.DoubleSide,
  });
}

/* =============================================================================================== Menu */
export class Menu {
  constructor(opts = {}) {
    this.audio = opts.audio || null;
    this.cb = opts;
    this.state = { mode: MODES[0].id, theme: THEMES[0].id, sound: true, autoReform: true };
    this.autoClose = true;            // picking a mode / Reform / Recenter closes the panel
    this.isOpen = false;
    this.time = 0;

    this.items = buildLayout();
    this.buttonItems = this.items.filter((it) => it.kind >= K_MODE && !it.overlay);
    this.byId = Object.create(null);
    for (const it of this.items) this.byId[it.id] = it;
    this.exitItem = this.byId.exit;
    this.exitOverlay = this.byId['exit-confirm'];   // mirrors the Exit button's animation state
    this.exitT = 0;                // s left for the second poke on Exit (> 0 = armed)
    this.warnA = 0;                // animated 0..1 (uWarn)
    this.buttons = Object.create(null);
    for (const it of this.buttonItems) {
      const x0 = it.x / PX_PER_M - PANEL_W / 2, x1 = (it.x + it.w) / PX_PER_M - PANEL_W / 2;
      const y1 = PANEL_H / 2 - it.y / PX_PER_M, y0 = PANEL_H / 2 - (it.y + it.h) / PX_PER_M;
      this.buttons[it.id] = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0, x0, y0, x1, y1, kind: kindName(it.kind) };
      // animation state
      it.hover = 0; it.hoverT = 0; it.press = 0; it.pressV = 0; it.fingerT = 0; it.hold = 0; it.flash = 0;
      it.sel = 0; it.selT = 0;
    }

    // ---- scene graph: object > panel (pose) > visual (open animation) > meshes
    this.object = new THREE.Group();
    this.object.name = 'menu';
    this.panel = new THREE.Group();
    this.visual = new THREE.Group();
    this.panel.add(this.visual);
    this.object.add(this.panel);
    this.panel.visible = false;

    this.accent = new THREE.Vector3(...hexToRgb(themeById(this.state.theme).floor));
    this.accentT = this.accent.clone();
    const common = {
      uPanelPx: { value: new THREE.Vector2(PANEL_PX_W, PANEL_PX_H) },
      uPanelM: { value: new THREE.Vector2(PANEL_W, PANEL_H) },
      uAccent: { value: this.accent },
      uOpacity: { value: 0 },
    };

    // body
    const quadW = PANEL_W + 2 * PANEL_GLOW_PX / PX_PER_M, quadH = PANEL_H + 2 * PANEL_GLOW_PX / PX_PER_M;
    this.bodyMat = uiMaterial(PANEL_VERT, PANEL_FRAG, {
      uHalfPx: { value: new THREE.Vector2(PANEL_PX_W / 2, PANEL_PX_H / 2) },
      uQuadPx: { value: new THREE.Vector2(PANEL_PX_W + 2 * PANEL_GLOW_PX, PANEL_PX_H + 2 * PANEL_GLOW_PX) },
      uRadius: { value: PANEL_RADIUS_PX },
      uGlowPx: { value: PANEL_GLOW_PX },
      uAccent: common.uAccent, uOpacity: common.uOpacity,
      uSheen: { value: 0 },
    });
    this.body = new THREE.Mesh(new THREE.PlaneGeometry(quadW, quadH), this.bodyMat);
    this.body.renderOrder = RO_PANEL;
    this.body.frustumCulled = false;
    this.visual.add(this.body);

    // atlas + buttons batch
    const atlasH = Math.max(...this.items.map((it) => it.ay + it.h)) + ATLAS_GUTTER;
    this.atlas = makeCanvasTexture(ATLAS_W, atlasH, ATLAS_SCALE);
    this.atlasH = atlasH;
    this._drawAtlas();
    this._unfont = onFontsReady(() => this._drawAtlas());

    const n = this.items.length;
    const g = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('uv', quad.getAttribute('uv'));
    const rect = new Float32Array(n * 4), atl = new Float32Array(n * 4), shape = new Float32Array(n * 4);
    this.stateArr = new Float32Array(n * 4);
    this.items.forEach((it, i) => {
      it.index = i;
      rect.set([it.x, it.y, it.w, it.h], i * 4);
      atl.set([it.ax / ATLAS_W, 1 - it.ay / atlasH, (it.ax + it.w) / ATLAS_W, 1 - (it.ay + it.h) / atlasH], i * 4);
      shape.set([it.kind, it.r, it.oy, it.warn], i * 4);
    });
    g.setAttribute('aRect', new THREE.InstancedBufferAttribute(rect, 4));
    g.setAttribute('aAtlas', new THREE.InstancedBufferAttribute(atl, 4));
    g.setAttribute('aShape', new THREE.InstancedBufferAttribute(shape, 4));
    this.stateAttr = new THREE.InstancedBufferAttribute(this.stateArr, 4);
    this.stateAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aState', this.stateAttr);
    g.instanceCount = n;
    this.btnMat = uiMaterial(BTN_VERT, BTN_FRAG, {
      ...common,
      uAtlas: { value: this.atlas.texture },
      uMargin: { value: MARGIN_PX },
      uSink: { value: SINK_M }, uLift: { value: LIFT_M },
      uPressScale: { value: PRESS_SCALE }, uHoverScale: { value: HOVER_SCALE },
      uContent: { value: 0 }, uWarn: { value: 0 },
    });
    this.btns = new THREE.Mesh(g, this.btnMat);
    this.btns.renderOrder = RO_PANEL + 1;
    this.btns.frustumCulled = false;
    this.visual.add(this.btns);

    // rings: [0, 1] fingertip proximity rings, [2, 3] press ripples
    const rg = new THREE.InstancedBufferGeometry();
    rg.index = quad.index;
    rg.setAttribute('position', quad.getAttribute('position'));
    this.ringArr = new Float32Array(16);
    this.ringCArr = new Float32Array(16);
    this.ringAttr = new THREE.InstancedBufferAttribute(this.ringArr, 4).setUsage(THREE.DynamicDrawUsage);
    this.ringCAttr = new THREE.InstancedBufferAttribute(this.ringCArr, 4).setUsage(THREE.DynamicDrawUsage);
    rg.setAttribute('aRing', this.ringAttr);
    rg.setAttribute('aRingC', this.ringCAttr);
    rg.instanceCount = 4;
    this.ringMat = uiMaterial(RING_VERT, RING_FRAG, { ...common });
    this.rings = new THREE.Mesh(rg, this.ringMat);
    this.rings.renderOrder = RO_PANEL + 2;
    this.rings.frustumCulled = false;
    this.visual.add(this.rings);
    this.ripples = [{ t: 1, x: 0, y: 0 }, { t: 1, x: 0, y: 0 }];
    this.rippleNext = 0;

    // wrist button
    this.wristMat = uiMaterial(PANEL_VERT, WRIST_FRAG, {
      uAccent: common.uAccent,
      uVis: { value: 0 }, uProx: { value: 0 }, uPulse: { value: 0 }, uOpen: { value: 0 },
      uTime: { value: 0 }, uQuad: { value: WRIST_QUAD },
    }, true);
    this.wristMesh = new THREE.Mesh(new THREE.PlaneGeometry(WRIST_R * WRIST_QUAD, WRIST_R * WRIST_QUAD), this.wristMat);
    this.wristMesh.renderOrder = RO_WRIST;
    this.wristMesh.frustumCulled = false;
    this.wristMesh.visible = false;
    this.object.add(this.wristMesh);
    this.wrist = { visible: false, x: 0, y: 0, z: 0, hand: -1 };
    this._w = { hand: -1, vis: 0, on: false, onT: 0, armed: false, cool: 0, prox: 0, pulse: 0, ox: 0, oy: 0, oz: 0,
      was: false, introN: 0, introT: 0 };
    this._introLeft = WRIST_INTRO_COUNT;   // sightings (this session = this page) that still get the intro pulses

    // poke state per hand
    this.hover = [null, null];
    this._poke = [0, 1].map(() => ({ armed: false, lz: 1, lx: 0, ly: 0, seen: false, hoverItem: null, blockT: 0, using: false, dwellItem: null, dwellT: 0 }));
    this.cool = 0;
    this.ctlCool = 0;
    this._side = 1;                // which side the panel opens toward: +1 right (the default poking hand), -1 left
    this.anim = 0;                 // 0 closed .. 1 open
    this.animDir = 0;              // +1 opening, -1 closing
    this.sheen = 0;
    this.autoCloseT = -1;
    this.warm = 3;                 // frames drawn invisibly so shaders compile + the atlas uploads up front

    this.head = { x: 0, y: 1.45, z: 0.3 };
    this.headFwd = { x: 0, y: 0, z: -1 };
    this.hasHead = false;
    this.ex = new THREE.Vector3(1, 0, 0); this.ey = new THREE.Vector3(0, 1, 0); this.ez = new THREE.Vector3(0, 0, 1);
    this.setState(this.state);
    for (const it of this.buttonItems) it.sel = it.selT;
    this._writeState();
  }

  /* ---------------------------------------------------------------- public API */
  setState(s = {}) {
    if (!s) return;
    if (typeof s.mode === 'string') this.state.mode = s.mode;
    if (typeof s.theme === 'string') {
      this.state.theme = s.theme;
      const [r, g, b] = hexToRgb(themeById(s.theme).floor);
      this.accentT.set(r, g, b);
    }
    if (typeof s.sound === 'boolean') this.state.sound = s.sound;
    if (typeof s.autoReform === 'boolean') this.state.autoReform = s.autoReform;
    for (const it of this.buttonItems) {
      if (it.kind === K_MODE) it.selT = it.value === this.state.mode ? 1 : 0;
      else if (it.kind === K_THEME) it.selT = it.value === this.state.theme ? 1 : 0;
      else if (it.id === 'sound') it.selT = this.state.sound ? 1 : 0;
      else if (it.id === 'autoreform') it.selT = this.state.autoReform ? 1 : 0;
    }
  }

  open() {
    if (this.isOpen && this.animDir >= 0) return;
    this._place();
    this.isOpen = true;
    this.animDir = 1;
    if (this.anim <= 0.001) this.anim = 0;
    this.sheen = 0;
    this.autoCloseT = -1;
    this.panel.visible = true;
    for (const p of this._poke) { p.armed = false; p.seen = false; }
    this._ui('open');
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.animDir = -1;
    this.autoCloseT = -1;
    this.exitT = 0;
    this.hover[0] = this.hover[1] = null;
    this._ui('close');
  }

  toggle() { if (this.isOpen) this.close(); else this.open(); }

  /** Same as poking a button (also while closed). 'wrist' toggles like the wrist button. */
  press(id, origin = null) {
    if (id === 'wrist') { this._wristAction(); return true; }
    const it = this.byId[id];
    if (!it || it.kind < K_MODE) return false;
    it.flash = 1;
    it.hold = PRESS_HOLD;
    it.pressV += PRESS_VEL;
    this.cool = COOLDOWN;
    this._ui(it.kind === K_TOGGLE ? 'toggle' : 'press');
    const cb = this.cb;
    const call = (fn, ...a) => { if (typeof fn === 'function') { try { fn(...a); } catch (e) { console.error('[menu]', id, e); } } };
    switch (it.kind) {
      case K_MODE:
        this.setState({ mode: it.value });
        call(cb.onMode, it.value);
        if (this.autoClose && this.isOpen) this.autoCloseT = AUTO_CLOSE_MODE;
        break;
      case K_THEME:
        this.setState({ theme: it.value });
        call(cb.onTheme, it.value, origin);
        break;
      case K_TOGGLE:
        if (id === 'sound') { this.setState({ sound: !this.state.sound }); call(cb.onSound, this.state.sound); }
        else { this.setState({ autoReform: !this.state.autoReform }); call(cb.onAutoReform, this.state.autoReform); }
        break;
      case K_CLOSE:
        this.close();
        break;
      default:
        if (id === 'reform') { call(cb.onReform); if (this.autoClose && this.isOpen) this.autoCloseT = AUTO_CLOSE_ACTION; }
        else if (id === 'recenter') { call(cb.onRecenter); if (this.autoClose && this.isOpen) this.autoCloseT = AUTO_CLOSE_ACTION; }
        else if (id === 'exit') { this.exitT = 0; this.close(); call(cb.onExit); }
    }
    return true;
  }

  /** Panel-local (metres) -> world. */
  toWorld(lx, ly, lz, out = new THREE.Vector3()) {
    const p = this.panel.position;
    return out.set(
      p.x + this.ex.x * lx + this.ey.x * ly + this.ez.x * lz,
      p.y + this.ex.y * lx + this.ey.y * ly + this.ez.y * lz,
      p.z + this.ex.z * lx + this.ey.z * ly + this.ez.z * lz);
  }

  /** World -> panel-local (metres). */
  toLocal(x, y, z, out = new THREE.Vector3()) {
    const p = this.panel.position;
    const dx = x - p.x, dy = y - p.y, dz = z - p.z;
    return out.set(
      dx * this.ex.x + dy * this.ex.y + dz * this.ex.z,
      dx * this.ey.x + dy * this.ey.y + dz * this.ey.z,
      dx * this.ez.x + dy * this.ez.y + dz * this.ez.z);
  }

  /** World position of a button centre, `lz` metres in front of its surface (tests). */
  buttonWorld(id, lz = 0, out = new THREE.Vector3()) {
    const b = this.buttons[id];
    return b ? this.toWorld(b.x, b.y, lz, out) : null;
  }

  dispose() {
    if (this._unfont) this._unfont();
    this.atlas.texture.dispose();
    for (const m of [this.body, this.btns, this.rings, this.wristMesh]) { m.geometry.dispose(); m.material.dispose(); }
  }

  /* ---------------------------------------------------------------- frame */
  update(dt, hands, head, headFwd) {
    dt = fin(dt) ? clamp(dt, 0, 0.1) : 0;
    this.time += dt;
    if (finVec(head)) { this.head.x = head.x; this.head.y = head.y; this.head.z = head.z; this.hasHead = true; }
    if (finVec(headFwd)) { this.headFwd.x = headFwd.x; this.headFwd.y = headFwd.y; this.headFwd.z = headFwd.z; }
    const H0 = hands && hands[0], H1 = hands && hands[1];

    // theme colour crossfade
    const ka = 1 - Math.exp(-dt / ACCENT_TAU);
    this.accent.lerp(this.accentT, ka);

    // open / close animation
    if (this.animDir > 0) { this.anim = Math.min(1, this.anim + dt / OPEN_T); if (this.anim >= 1) this.animDir = 0; }
    else if (this.animDir < 0) {
      this.anim = Math.max(0, this.anim - dt / CLOSE_T);
      if (this.anim <= 0) { this.animDir = 0; this.panel.visible = false; }
    }
    if (this.isOpen) this.sheen = Math.min(1, this.sheen + dt / SHEEN_T);
    if (this.autoCloseT > 0) { this.autoCloseT -= dt; if (this.autoCloseT <= 0) { this.autoCloseT = -1; this.close(); } }
    this.cool = Math.max(0, this.cool - dt);
    // Exit armed by a first poke: it waits EXIT_CONFIRM_T for the second one
    if (this.exitT > 0) this.exitT = Math.max(0, this.exitT - dt);
    this.warnA += ((this.exitT > 0 ? 1 : 0) - this.warnA) * (1 - Math.exp(-dt * 14));
    if (this.warnA < 0.002 && this.exitT <= 0) this.warnA = 0;
    this.btnMat.uniforms.uWarn.value = this.warnA;

    // controllers: X / Y or A / B arrive as a 'menu' event (hands.js): open, re-summon or close like the wrist button,
    // with the panel toward the other hand
    this.ctlCool = Math.max(0, this.ctlCool - dt);
    const cm0 = hasMenuEvent(H0), cm1 = hasMenuEvent(H1);
    if ((cm0 || cm1) && this.ctlCool <= 0) {
      this.ctlCool = CTL_COOLDOWN;
      this._side = cm1 && !cm0 ? -1 : 1;
      this._wristAction();
    }

    // blocked: recomputed every frame (the Menu owns it)
    const blk0 = this._pokeHand(0, H0, dt);
    const blk1 = this._pokeHand(1, H1, dt);
    const wb = this._wristUpdate(dt, H0, H1, this._poke[0].using, this._poke[1].using);
    if (H0) H0.blocked = blk0 || wb === 0;
    if (H1) H1.blocked = blk1 || wb === 1;

    this._animate(dt);
  }

  /* ---------------------------------------------------------------- internals */
  _ui(type) {
    const a = this.audio;
    if (a && typeof a.ui === 'function') { try { a.ui(type); } catch (e) { /* audio must never break the UI */ } }
  }

  // Spawn the panel in front of the head (flat forward), just below the eyes and a little toward the poking hand,
  // facing the eyes: the blob (≈0.3 m below the eyes) stays visible under it, and the arm reaching for the
  // buttons does not cross it.
  _place() {
    const h = this.head, f = this.headFwd;
    let fx = f.x, fz = f.z;
    const fl = Math.hypot(fx, fz);
    if (fl < 1e-3) { fx = -Math.sin(this.panel.rotation.y || 0); fz = -Math.cos(this.panel.rotation.y || 0); }
    else { fx /= fl; fz /= fl; }
    const side = SPAWN_SIDE * (this._side < 0 ? -1 : 1);   // right of the gaze = (-fz, 0, fx)
    const px = h.x + fx * SPAWN_DIST - fz * side, py = h.y - SPAWN_DROP, pz = h.z + fz * SPAWN_DIST + fx * side;
    this.panel.position.set(px, py, pz);
    const yaw = Math.atan2(h.x - px, h.z - pz);
    const tilt = Math.atan2(h.y - py, Math.hypot(h.x - px, h.z - pz));
    this.panel.quaternion.setFromEuler(_e.set(-tilt, yaw, 0, 'YXZ'));
    this.panel.updateMatrixWorld(true);
    this.ex.set(1, 0, 0).applyQuaternion(this.panel.quaternion);
    this.ey.set(0, 1, 0).applyQuaternion(this.panel.quaternion);
    this.ez.set(0, 0, 1).applyQuaternion(this.panel.quaternion);
  }

  _inView() {
    const p = this.panel.position, h = this.head, f = this.headFwd;
    const dx = p.x - h.x, dy = p.y - h.y, dz = p.z - h.z;
    const d = Math.hypot(dx, dy, dz);
    if (!(d > 1e-4) || d > IN_VIEW_DIST) return false;
    return (dx * f.x + dy * f.y + dz * f.z) / d > IN_VIEW_COS;
  }

  // Hit test in panel px (x right, y down from the top-left). Returns the nearest padded button or null.
  _hit(px, py, pad = HIT_PAD_PX) {
    let best = null, bestD = pad;
    for (const it of this.buttonItems) {
      const dx = Math.max(it.x - px, px - (it.x + it.w), 0);
      const dy = Math.max(it.y - py, py - (it.y + it.h), 0);
      const inside = dx === 0 && dy === 0;
      const d = inside ? -Math.min(px - it.x, it.x + it.w - px, py - it.y, it.y + it.h - py) : Math.hypot(dx, dy);
      if (d < bestD) { bestD = d; best = it; }
    }
    return best;
  }

  // Poke logic for one hand. Returns whether the hand is blocked by the panel.
  _pokeHand(i, h, dt) {
    const P = this._poke[i];
    P.blockT = Math.max(0, P.blockT - dt);
    const ring = i;
    const prevHover = this.hover[i];
    this.hover[i] = null;
    P.hoverItem = null;
    P.using = false;
    const active = this.isOpen && this.anim >= MIN_OPEN_TO_POKE && usableHand(h) && finVec(h.indexTip);
    if (!active) { P.seen = false; P.armed = false; P.dwellItem = null; P.dwellT = 0; this._ringOff(ring); return P.blockT > 0 && this.isOpen; }
    const t = h.indexTip;
    const pp = this.panel.position;
    const dx = t.x - pp.x, dy = t.y - pp.y, dz = t.z - pp.z;
    const lx = dx * this.ex.x + dy * this.ex.y + dz * this.ex.z;
    const ly = dx * this.ey.x + dy * this.ey.y + dz * this.ey.z;
    const lz = dx * this.ez.x + dy * this.ez.y + dz * this.ez.z;
    // distance from the tip to the panel rectangle
    const ox = Math.max(Math.abs(lx) - PANEL_W / 2, 0), oy = Math.max(Math.abs(ly) - PANEL_H / 2, 0);
    if (Math.hypot(ox, oy, lz) < BLOCK_DIST) P.blockT = BLOCK_HOLD;
    const px = (lx + PANEL_W / 2) * PX_PER_M, py = (PANEL_H / 2 - ly) * PX_PER_M;
    const overPanel = ox < 0.02 && oy < 0.02;

    if (lz > REARM_Z && overPanel) P.armed = true;
    if (!overPanel) P.armed = false;
    if (P.seen && P.armed && lz < PRESS_Z && P.lz >= PRESS_Z && lz > BEHIND_MAX) {
      // the tip crossed the surface this frame: hit-test where it crossed
      const k = (P.lz - PRESS_Z) / Math.max(P.lz - lz, 1e-6);
      const cx = P.lx + (lx - P.lx) * k, cy = P.ly + (ly - P.ly) * k;
      const it = this._hit((cx + PANEL_W / 2) * PX_PER_M, (PANEL_H / 2 - cy) * PX_PER_M);
      P.armed = false;
      // a deliberate poke only: not a fist / held ball or a curled index finger reaching through, not a fast swipe,
      // and the fingertip has hovered this same button for a moment
      const v = h.indexTipVel;
      const approach = finVec(v) ? -(v.x * this.ez.x + v.y * this.ez.y + v.z * this.ez.z) : 0;
      const finger = !h.hold && !(h.fingers && h.fingers[0] < POKE_INDEX_MIN) && approach <= POKE_MAX_SPEED;
      if (it && this.cool <= 0 && finger && P.dwellItem === it && P.dwellT >= POKE_DWELL) {
        if (it.id === 'exit' && !(this.exitT > 0)) this._armExit();   // two-step: "Tap again to exit"
        else this.press(it.id, { x: t.x, y: t.y, z: t.z });
        this._ripple((cx + PANEL_W / 2) * PX_PER_M, (PANEL_H / 2 - cy) * PX_PER_M);
      }
    } else if (lz < PRESS_Z) P.armed = false;

    // hover + proximity ring
    if (overPanel && lz < HOVER_Z && lz > BEHIND_MAX) {
      P.using = true;
      const it = this._hit(px, py);
      if (it === P.dwellItem) P.dwellT += dt; else { P.dwellItem = it; P.dwellT = 0; }
      if (it) {
        this.hover[i] = it.id;
        P.hoverItem = it;
        const near = clamp01(1 - lz / HOVER_Z);
        it.hoverT = Math.max(it.hoverT, 0.35 + 0.65 * near);
        // a fingertip pushed through the surface keeps the face down, following its depth
        if (lz < PRESS_Z) it.fingerT = Math.max(it.fingerT, clamp01((PRESS_Z - lz) / FINGER_SINK));
      }
      const z01 = clamp01(lz / HOVER_Z);
      const ri = ring * 4;
      this.ringArr[ri] = px; this.ringArr[ri + 1] = py;
      this.ringArr[ri + 2] = RING_MIN_PX + (RING_MAX_PX - RING_MIN_PX) * z01;
      this.ringArr[ri + 3] = lz < PRESS_Z ? 4 : 3;
      this.ringCArr[ri] = 0.3 + 0.7 * (1 - z01);
      this.ringCArr[ri + 1] = it ? 0.85 : 0.0;
      this.ringCArr[ri + 2] = clamp01(1 - lz / (HOVER_Z * 0.45));
    } else { P.dwellItem = null; P.dwellT = 0; this._ringOff(ring); }
    if (this.hover[i] && this.hover[i] !== prevHover && this.hover[i] !== this.hover[1 - i]) this._ui('hover');

    P.lx = lx; P.ly = ly; P.lz = lz; P.seen = true;
    return P.blockT > 0;
  }

  // First poke on Exit: it turns red and reads "Tap again to exit" for EXIT_CONFIRM_T (menu.press('exit') stays
  // immediate). Feels like a press (depress + flash), without leaving.
  _armExit() {
    const it = this.exitItem;
    it.flash = 1; it.hold = PRESS_HOLD; it.pressV += PRESS_VEL;
    this.cool = COOLDOWN;
    this.exitT = EXIT_CONFIRM_T;
    this.autoCloseT = -1;
    this._ui('toggle');
  }

  _ringOff(i) {
    const ri = i * 4;
    this.ringCArr[ri] = 0; this.ringCArr[ri + 2] = 0; this.ringArr[ri + 2] = 0;
  }

  _ripple(px, py) {
    const r = this.ripples[this.rippleNext];
    this.rippleNext = (this.rippleNext + 1) % this.ripples.length;
    r.t = 0; r.x = px; r.y = py;
  }

  // The wrist button. Returns the index of the hand it blocks (the poking hand near it), or -1.
  _wristUpdate(dt, H0, H1, use0 = false, use1 = false) {
    const W = this._w;
    W.cool = Math.max(0, W.cool - dt);
    W.pulse = Math.max(0, W.pulse - dt * 2.6);
    let wi = usableHand(H0) ? 0 : usableHand(H1) ? 1 : -1;
    const H = wi === 0 ? H0 : wi === 1 ? H1 : null;
    let want = false, blockHand = -1;
    if (H && H.joints && H.joints.length >= 3 && finVec(H.normal) && finVec(H.forward)) {
      if (wi !== W.hand) { W.on = false; W.onT = 0; W.armed = false; W.vis = 0; }
      W.hand = wi;
      const j = H.joints, n = H.normal, f = H.forward;
      const bx = j[0] - n.x * WRIST_OUT - f.x * WRIST_BACK;
      const by = j[1] - n.y * WRIST_OUT - f.y * WRIST_BACK;
      const bz = j[2] - n.z * WRIST_OUT - f.z * WRIST_BACK;
      if (fin(bx) && fin(by) && fin(bz)) {
        W.ox = bx; W.oy = by; W.oz = bz;
        const hx = this.head.x - bx, hy = this.head.y - by, hz = this.head.z - bz;
        const hl = Math.hypot(hx, hy, hz) || 1;
        const facing = -(n.x * hx + n.y * hy + n.z * hz) / hl;      // back of the wrist vs direction to the head
        const v = H.vel;
        const speed = v && finVec(v) ? Math.hypot(v.x, v.y, v.z) : 0;
        // hidden while that hand makes a black hole, moves fast, or is itself poking the open panel
        const ok = !H.hold && speed < WRIST_MAX_SPEED && !(wi === 0 ? use0 : use1);
        W.on = ok && (W.on ? facing > WRIST_FACE_OFF : facing > WRIST_FACE_ON);
        want = W.on;
        // orient the disc: +Z out of the back of the wrist, +Y toward the fingers
        _bz.set(-n.x, -n.y, -n.z);
        _by.set(f.x, f.y, f.z).addScaledVector(_bz, -_by.dot(_bz));
        if (_by.lengthSq() < 1e-8) _by.set(0, 1, 0);
        _by.normalize();
        _bx.crossVectors(_by, _bz);
        _m.makeBasis(_bx, _by, _bz);
        this.wristMesh.quaternion.setFromRotationMatrix(_m);
        this.wristMesh.position.set(bx, by, bz);
      }
    } else { W.on = false; W.hand = -1; }
    W.onT = want ? W.onT + dt : 0;
    W.vis += ((want ? 1 : 0) - W.vis) * (1 - Math.exp(-dt * (want ? WRIST_FADE_IN : WRIST_FADE_OUT)));
    if (W.vis < 0.002 && !want) W.vis = 0;

    // poking it with the other hand's index tip
    let prox = 0;
    const pi = W.hand === 0 ? 1 : 0;
    const Pk = W.hand < 0 ? null : (pi === 0 ? H0 : H1);
    if (want && usableHand(Pk) && finVec(Pk.indexTip) && !Pk.hold) {
      const t = Pk.indexTip;
      const rx = t.x - W.ox, ry = t.y - W.oy, rz = t.z - W.oz;
      const lz = rx * _bz.x + ry * _bz.y + rz * _bz.z;
      const lat = Math.hypot(rx - _bz.x * lz, ry - _bz.y * lz, rz - _bz.z * lz);
      const dist = Math.hypot(rx, ry, rz);
      // the poking hand's holds are blocked only when it is clearly going for the button
      if (dist < WRIST_BLOCK_NEAR || (Pk.pointing && dist < WRIST_BLOCK_DIST)) blockHand = pi;
      if (lz > WRIST_REARM_Z && lat < WRIST_HOVER_R) W.armed = true;
      if (lz < WRIST_HOVER_Z && lz > -0.03 && lat < WRIST_HOVER_R) prox = clamp01(1 - Math.max(lz, 0) / WRIST_HOVER_Z) * clamp01(1.4 - lat / WRIST_HOVER_R);
      if (W.armed && lz < WRIST_PRESS_Z) {
        W.armed = false;
        if (lz > -0.03 && lat < WRIST_HIT_R && W.onT >= WRIST_ARM_T && W.cool <= 0) {
          W.cool = WRIST_COOLDOWN;
          W.pulse = 1;
          W.introN = 0;
          this._ui('press');
          this._side = W.hand === 1 ? -1 : 1;   // the panel opens toward the poking hand
          this._wristAction();
        }
      }
    } else W.armed = false;
    W.prox += (prox - W.prox) * (1 - Math.exp(-dt * 18));
    // the first few times it appears, the button pulses (three pings and a soft chime) so it gets noticed
    if (want && !W.was && this._introLeft > 0) { this._introLeft--; W.introN = WRIST_INTRO_PULSES; W.introT = WRIST_INTRO_DELAY; }
    W.was = want;
    if (W.introN > 0) {
      if (!want) W.introN = 0;
      else if ((W.introT -= dt) <= 0) {
        if (W.introN === WRIST_INTRO_PULSES) this._ui('hover');
        W.pulse = 1; W.introN--; W.introT = WRIST_INTRO_GAP;
      }
    }

    const vis = W.vis;
    this.wristMesh.visible = vis > 0.003;
    this.wristMat.uniforms.uVis.value = vis;
    this.wristMat.uniforms.uProx.value = W.prox;
    this.wristMat.uniforms.uPulse.value = W.pulse;
    const u = this.wristMat.uniforms.uOpen;
    u.value += ((this.isOpen ? 1 : 0) - u.value) * (1 - Math.exp(-dt * 12));
    this.wristMat.uniforms.uTime.value = this.time;
    this.wrist.visible = want; this.wrist.hand = W.hand;
    this.wrist.x = W.ox; this.wrist.y = W.oy; this.wrist.z = W.oz;
    return blockHand;
  }

  // Wrist button: open, close, or bring a far-away / out-of-view panel back in front of you.
  _wristAction() {
    if (!this.isOpen) this.open();
    else if (!this._inView()) { this.isOpen = false; this.anim = 0; this.open(); }
    else this.close();
  }

  _animate(dt) {
    const a = this.anim;
    const opening = this.isOpen;
    const e = opening ? easeOutBack(a) : easeOutCubic(a);
    const s = opening ? OPEN_SCALE0 + (1 - OPEN_SCALE0) * e : CLOSE_SCALE1 + (1 - CLOSE_SCALE1) * a;
    this.visual.scale.setScalar(Math.max(1e-3, s));
    this.visual.position.y = (opening ? -OPEN_RISE * (1 - easeOutCubic(a)) : 0);
    const op = opening ? easeOutCubic(clamp01(a * 1.3)) : a;
    this.bodyMat.uniforms.uOpacity.value = op;
    this.btnMat.uniforms.uContent.value = opening ? clamp01((a - 0.15) / 0.75) : 1;
    this.bodyMat.uniforms.uSheen.value = this.sheen;

    // warm-up: draw everything a few frames at zero opacity, so the shaders compile and the atlas uploads
    // up front (on the landing page) instead of hitching the first time the menu opens in VR
    const shown = this.isOpen || this.anim > 0;
    const warming = this.warm > 0;
    if (warming) this.warm--;
    this.panel.visible = shown || warming;
    if (!shown) this.bodyMat.uniforms.uOpacity.value = 0;
    if (warming) this.wristMesh.visible = true;
    if (!shown) return;

    // button springs, hover, flash, selection
    const kh = 1 - Math.exp(-dt * HOVER_RATE), ks = 1 - Math.exp(-dt * SEL_RATE);
    for (const it of this.buttonItems) {
      it.hover += (it.hoverT - it.hover) * kh;
      it.hoverT = 0;
      it.sel += (it.selT - it.sel) * ks;
      it.flash = Math.max(0, it.flash - dt * FLASH_DECAY);
      if (it.hold > 0) it.hold -= dt;
      const target = Math.max(it.hold > 0 ? PRESS_KICK : 0, it.fingerT);
      it.fingerT = 0;
      // semi-implicit spring toward the target (sunk when > 0); a little bounce back on release
      const acc = SPRING_K * (target - it.press) - SPRING_C * it.pressV;
      it.pressV += acc * dt;
      it.press += it.pressV * dt;
      if (!fin(it.press) || !fin(it.pressV)) { it.press = 0; it.pressV = 0; }
      it.press = clamp(it.press, -0.6, 1.4);
    }
    this._writeState();

    // ripples
    for (let k = 0; k < 2; k++) {
      const r = this.ripples[k];
      r.t = Math.min(1, r.t + dt / RIPPLE_T);
      const ri = (2 + k) * 4;
      const e2 = easeOutCubic(r.t);
      this.ringArr[ri] = r.x; this.ringArr[ri + 1] = r.y;
      this.ringArr[ri + 2] = RIPPLE_R0 + (RIPPLE_R1 - RIPPLE_R0) * e2;
      this.ringArr[ri + 3] = 5 * (1 - r.t) + 1;
      this.ringCArr[ri] = r.t >= 1 ? 0 : (1 - r.t) * (1 - r.t);
      this.ringCArr[ri + 1] = 0.9;
      this.ringCArr[ri + 2] = 0;
    }
    this.ringAttr.needsUpdate = true;
    this.ringCAttr.needsUpdate = true;
  }

  _writeState() {
    const a = this.stateArr;
    for (const it of this.buttonItems) {
      const o = it.index * 4;
      a[o] = it.hover; a[o + 1] = it.press; a[o + 2] = it.flash; a[o + 3] = it.sel;
    }
    const ex = this.exitItem, ov = this.exitOverlay;
    if (ex && ov) { const o = ov.index * 4; a[o] = ex.hover; a[o + 1] = ex.press; a[o + 2] = ex.flash; a[o + 3] = ex.sel; }
    this.stateAttr.needsUpdate = true;
  }

  _drawAtlas() {
    const ct = this.atlas;
    clearCanvas(ct);
    const ctx = ct.ctx;
    for (const it of this.items) {
      ctx.save();
      ctx.translate(it.ax, it.ay);
      ctx.beginPath(); ctx.rect(0, 0, Math.ceil(it.w), Math.ceil(it.h)); ctx.clip();
      try { it.draw(ctx, it.w, it.h); } catch (e) { console.warn('[menu] draw failed', it.id, e); }
      ctx.restore();
    }
    ct.texture.needsUpdate = true;
    this.warm = Math.max(this.warm || 0, 2);
  }
}

function kindName(k) {
  return k === K_MODE ? 'mode' : k === K_THEME ? 'theme' : k === K_TOGGLE ? 'toggle' : k === K_CLOSE ? 'close' : 'action';
}

export const MENU_LAYOUT = { PANEL_W, PANEL_H, PX_PER_M, HOVER_Z, PRESS_Z, REARM_Z, COOLDOWN, BLOCK_DIST, WRIST_R };
