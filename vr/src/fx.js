// fx.js — ORBHOLE one-shot effects: sparks, shockwaves, flashes, vacuum pops, inflow motes.
//
// Three instanced draw calls, each skipped (visible = false) when its pool is empty (after a short warm-up):
//   sparks   : up to SPARK_CAP view-space billboards stretched along their velocity (hot white core)
//   sprites  : flashes, afterglows, pop rings, sparkle glints and shock shells (one shader, `type` per
//              instance; a shell is an analytic projected thin sphere, so it has no polygon edges at any size)
//   rings    : shockwave rings oriented by a normal
// Everything is preallocated; live elements are kept packed at the front of each pool (swap-remove), so
// instanceCount = live count and only that range is uploaded. All billboarding happens in view space in the
// vertex shader, so every effect is correct per eye in XR; no CPU-side camera math is needed.
//
//   const fx = new FX(); scene.add(fx.object);
//   fx.burst(pos, dir|null, power, colorLinear, count); fx.shockwave(pos, normal, power, color);
//   fx.flash(pos, power, color); fx.pop(pos, color, special); fx.inflow(core, dir, color, rate);
//   fx.explode(pos, normal, power, color, count)   // convenience: flash + shockwave + two bursts
//   fx.update(dt, camera); fx.setPassthrough(bool)
// Positions/directions: {x,y,z} (sim events work as-is) or [x,y,z]. Colours: linear [r,g,b], {r,g,b} or '#hex'.

import * as THREE from 'three';
import { hexToLinear } from './config.js';

/* ---- pools ---- */
const SPARK_CAP = 1500;
const SPRITE_CAP = 72;
const RING_CAP = 6;
const ATTRACTOR_CAP = 4;

/* ---- sparks ---- */
const SPARK_SIZE0 = 0.0034, SPARK_SIZE1 = 0.004;  // m quad radius (+ random), scaled by power
const SPARK_SPEED0 = 0.55, SPARK_SPEED1 = 2.7;      // m/s base + per unit power
const SPARK_LIFE0 = 0.32, SPARK_LIFE1 = 0.6;        // s base + random
const SPARK_DRAG0 = 2.0, SPARK_DRAG1 = 1.6;         // 1/s base + random (zero-g: they glide and slow)
const SPARK_STRETCH = 0.02;                         // s of motion in a spark's streak
const SPARK_CONE = 1.25;                            // rad half-angle of a directed burst
const SPARK_HOT_FRAC = 0.22;                        // share of white-hot sparks
const SPARK_GAIN = 1.5;

/* ---- shockwave ---- */
const RING_R0 = 0.1, RING_R1 = 0.2, RING_LIFE = 0.5, RING_WIDTH = 0.05;   // m, m per power, s, band
const RING_GAIN = 0.55;
const SHELL_R0 = 0.07, SHELL_R1 = 0.16, SHELL_LIFE = 0.38, SHELL_GAIN = 0.22;

/* ---- flash ---- (comfort: a punchy pop at arm's length, never a white-out of a third of the eye; power above 1,
   e.g. the two-hand bonus, adds sparks and speed only) */
const FLASH_SIZE0 = 0.045, FLASH_SIZE1 = 0.04;      // m half-size base + per unit power
const FLASH_LIFE = 0.16, FLASH_ATTACK = 0.018;
const FLASH_GAIN = 0.55;
const AFTERGLOW_LIFE = 0.55, AFTERGLOW_GAIN = 0.16;

/* ---- vacuum pop ---- */
const POP_RING = 0.028, POP_RING_LIFE = 0.24;
const POP_SPARKS0 = 4, POP_SPARKS1 = 4;             // 4..8 sparks
const SPECIAL_SPARKS = 16;
const GOLD = [1.0, 0.72, 0.3];
const POP_SPARK_SPEED = 0.75;    // pop sparks: slower (× burst speed) ...
const POP_SPARK_DRAG = 6;        // ... and they stop quickly (1/s), staying close to the palm
const POP_HEAT_K = 0.12, POP_HEAT_DECAY = 5;   // spark thinning: count / (1 + k * recent pops), decays 1/s
const POP_MIN_DT = 1 / 24;       // at most this often a pop gets its ring ...
const POP_FLASH_DT = 1 / 8;      // ... its flash (a stream of flashes at the palm reads as flicker) ...
const STAR_MIN_DT = 0.12;        // ... and an accent pop its star glint

/* ---- inflow motes ---- */
const MOTE_RATE = 85;            // motes per second at rate 1
const MOTE_DIST0 = 0.12, MOTE_DIST1 = 0.34;   // spawn distance from the core (m)
const MOTE_CONE = 0.95;          // rad half-angle of the source cone around `dir`
const MOTE_V0 = 0.45, MOTE_K = 0.28, MOTE_VMAX = 2.4;   // speed toward the core: v0 + k / d (m/s)
const MOTE_STEER = 9;            // 1/s
const MOTE_SWIRL = 0.55;         // m/s tangential swirl around `dir`
const MOTE_KILL = 0.022;         // m: swallowed
const MOTE_LIFE = 0.9;
const MOTE_STRETCH = 0.024;      // s of motion in a mote's streak
const ATTRACTOR_TTL = 0.15;      // s an attractor survives without an inflow() call

/* ---- passthrough ---- */
const PASS_FLASH = 0.5, PASS_OTHER = 0.85;

/* ---- GPU warm-up: for the first draws every pool draws one zero-intensity instance, so its GL buffers and vertex
   arrays are created on the landing page instead of in the first blast frame ---- */
const WARM_DRAWS = 3;

/* ---- types ---- */
const K_SPARK = 0, K_TWINKLE = 1, K_MOTE = 2;
const T_FLASH = 0, T_RING = 1, T_STAR = 2, T_GLOW = 3, T_SHELL = 4;

/* ---------------------------------------------------------------- shaders ---- */

// Shared billboard basis: `dir` = unit view ray to the centre; right/up perpendicular to it.
const BASIS = /* glsl */`
void viewBasis(vec3 dir, out vec3 right, out vec3 up) {
  right = cross(dir, vec3(0.0, 1.0, 0.0));
  float rl = length(right);
  right = rl > 1e-4 ? right / rl : vec3(1.0, 0.0, 0.0);
  up = cross(right, dir);
}`;

const SPARK_VS = /* glsl */`
attribute vec4 aPos;      // xyz, w = quad radius (m)
attribute vec4 aVel;      // xyz velocity (m/s), w = streak seconds
attribute vec4 aCol;      // rgb intensity (life fade applied), w = white-hot amount
uniform float uGain;
varying vec3 vQ;
varying vec3 vS;          // x radius, y streak length, z hot
varying vec3 vCol;
${BASIS}
void main() {
  vec3 c = (modelViewMatrix * vec4(aPos.xyz, 1.0)).xyz;
  float dist = length(c);
  vec3 dir = c / max(dist, 1e-4);
  vec3 v = mat3(modelViewMatrix) * aVel.xyz;
  vec3 vp = v - dir * dot(v, dir);
  float sp = length(vp);
  vec3 right, up;
  viewBasis(dir, right, up);
  vec3 ax = sp > 1e-4 ? vp / sp : right;
  vec3 bx = cross(ax, dir);           // (ax, bx) is counter-clockwise as seen from the eye
  float rad = aPos.w;
  float len = min(sp * aVel.w, 0.2);
  float lx = position.x > 0.0 ? rad : -(rad + len);
  vec3 p = c + ax * lx + bx * (position.y * rad);
  vQ = vec3(lx, position.y * rad, 0.0);
  vS = vec3(max(rad, 1e-5), len, aCol.w);
  float near = smoothstep(0.04, 0.18, dist);
  vCol = aCol.rgb * (uGain * near * mix(1.0, rad / max(rad + len, 1e-6), 0.35));
  if (rad <= 0.0) p = c;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;

// The fragment stages are additive light only and run at mediump (fp16 on Quest): quad-local metres (<= ~0.4),
// normalised radii and colours. The statement follows three's highp prefix (tone mapping / colour space stay highp).
const SPARK_FS = /* glsl */`
precision mediump float;
varying vec3 vQ;
varying vec3 vS;
varying vec3 vCol;
void main() {
  float rad = vS.x, len = vS.y;
  float cx = clamp(vQ.x, -len, 0.0);
  float d = length(vec2(vQ.x - cx, vQ.y)) / rad;
  float tail = len > 1e-6 ? -cx / len : 0.0;
  float f = clamp(1.0 - d, 0.0, 1.0);
  float glow = f * f;
  float core = 1.0 - smoothstep(0.0, 0.42, d);
  float peak = max(vCol.r, max(vCol.g, vCol.b));
  vec3 hot = mix(vCol, vec3(peak), vS.z * 0.7);
  vec3 c = (vCol * glow * 0.6 + hot * core) * (1.0 - 0.8 * tail);
  gl_FragColor = vec4(c, 0.0);        // pure additive light (alpha untouched, see fxMaterial)
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SPRITE_VS = /* glsl */`
attribute vec4 aPos;      // xyz, w = half-size (m)
attribute vec4 aCol;      // rgb intensity, w = type (0 flash, 1 ring, 2 star, 3 soft glow, 4 shell)
attribute vec4 aPar;      // x unused, y rotation, z ring radius (0..1), w ring width
uniform float uGain;
uniform float uFlashGain;
varying vec2 vUv;
varying vec4 vCol;
varying vec2 vRing;
${BASIS}
void main() {
  vec3 c = (modelViewMatrix * vec4(aPos.xyz, 1.0)).xyz;
  float dist = length(c);
  vec3 dir = c / max(dist, 1e-4);
  vec3 right, up;
  viewBasis(dir, right, up);
  float cs = cos(aPar.y), sn = sin(aPar.y);
  vec2 q = position.xy;
  vec2 qr = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  bool shell = aCol.w > 3.5;
  // pull toward the eye a little so a flash is not cut in half by the orbs it sits among
  float pull = shell ? 0.0 : min(aPos.w * 0.5, dist * 0.3);
  vec3 p = c - dir * pull + (right * qr.x + up * qr.y) * aPos.w;
  // comfort: big bright sprites close to the eye are toned down; a shell fades before the eye enters it
  float near = smoothstep(0.12, 0.6, dist);
  if (shell) near *= smoothstep(aPos.w * 1.1, aPos.w * 1.7 + 0.05, dist);
  float g = aCol.w < 0.5 ? uFlashGain : uGain;
  vCol = vec4(aCol.rgb * (g * mix(0.25, 1.0, near)), aCol.w);
  vUv = q;
  vRing = aPar.zw;
  if (aPos.w <= 0.0) p = c;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;

const SPRITE_FS = /* glsl */`
precision mediump float;
varying vec2 vUv;
varying vec4 vCol;
varying vec2 vRing;
void main() {
  vec2 q = vUv;
  float r = length(q);
  float w = clamp(1.0 - r, 0.0, 1.0);
  vec3 col = vCol.rgb;
  float peak = max(col.r, max(col.g, col.b));
  vec3 white = vec3(peak);
  float t = vCol.w;
  vec3 c;
  if (t < 0.5) {            // flash: white-hot core, coloured corona, faint anamorphic rays
    float core = exp(-r * r * 38.0);
    float corona = exp(-r * r * 9.0) * w;
    float rays = (exp(-abs(q.y) * 90.0) * 0.7 + exp(-abs(q.x) * 90.0) * 0.35) * w * w;
    c = white * core * 1.2 + col * (corona * 0.4 + rays * 0.5);
  } else if (t < 1.5) {     // ring
    float x = (r - vRing.x) / max(vRing.y, 1e-3);
    float band = exp(-x * x);
    c = mix(col, white, 0.3) * band * w * 2.2 + col * 0.12 * w * w * step(r, vRing.x);
  } else if (t < 2.5) {     // sparkle glint: 4-point star
    float rays = exp(-abs(q.y) * 34.0) * (1.0 - abs(q.x)) + exp(-abs(q.x) * 34.0) * (1.0 - abs(q.y));
    vec2 d = vec2(q.x + q.y, q.x - q.y) * 0.7071;
    float diag = exp(-abs(d.y) * 60.0) * (1.0 - abs(d.x) * 1.4) + exp(-abs(d.x) * 60.0) * (1.0 - abs(d.y) * 1.4);
    float core = exp(-r * r * 70.0);
    c = mix(col, white, 0.55) * (rays * w + max(diag, 0.0) * 0.3 * w + core);
  } else if (t < 3.5) {     // soft afterglow
    c = col * (w * w * w);
  } else {                  // shock shell: a thin sphere seen in projection is brightest at its limb
    float rs = min(r * 1.06, 0.995);
    float limb = 1.0 / sqrt(1.0 - rs * rs) - 1.0;
    c = col * (min(limb, 5.0) * (1.0 - smoothstep(0.88, 0.995, r * 1.06)));
  }
  gl_FragColor = vec4(c, 0.0);        // pure additive light (alpha untouched, see fxMaterial)
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const RING_VS = /* glsl */`
attribute vec4 aC;        // centre xyz, w = radius (m)
attribute vec3 aU;        // in-plane axes (unit)
attribute vec3 aV;
attribute vec4 aCol;      // rgb intensity, w = band width (fraction of radius)
uniform float uGain;
varying vec2 vUv;
varying vec4 vCol;
void main() {
  vec3 wp = aC.xyz + (aU * position.x + aV * position.y) * aC.w;
  vec4 mv = modelViewMatrix * vec4(wp, 1.0);
  float near = smoothstep(0.08, 0.3, length(mv.xyz));
  vUv = position.xy;
  vCol = vec4(aCol.rgb * uGain * near, aCol.w);
  gl_Position = projectionMatrix * mv;
}`;

const RING_FS = /* glsl */`
precision mediump float;
varying vec2 vUv;
varying vec4 vCol;
void main() {
  float r = length(vUv);
  float x = (r - 0.8) / vCol.w;
  // sharp leading edge, soft trailing wake
  float band = x > 0.0 ? exp(-x * x * 2.2) : exp(-x * x * 0.35);
  band *= 1.0 - smoothstep(0.9, 1.0, r);
  float peak = max(vCol.r, max(vCol.g, vCol.b));
  vec3 c = mix(vCol.rgb, vec3(peak), 0.25 * exp(-x * x * 3.0)) * band;
  gl_FragColor = vec4(c, 0.0);        // pure additive light (alpha untouched, see fxMaterial)
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ---------------------------------------------------------------- helpers ---- */

function quadGeometry() {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
  return g;
}

function addInst(geo, name, arr, size) {
  const a = new THREE.InstancedBufferAttribute(arr, size).setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute(name, a);
  return a;
}

function fxMaterial(name, vs, fs, uniforms, side = THREE.FrontSide) {
  return new THREE.ShaderMaterial({
    name, uniforms, vertexShader: vs, fragmentShader: fs, side,
    // premultiplied additive = blendFunc(ONE, ONE) with alpha 0 out: light is added and the framebuffer alpha is
    // left alone, so in MR passthrough effects are light over the room instead of dark rectangles
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true,
  });
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const num = (v, d) => (typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity ? v : d);

/** Reads {x,y,z} | [x,y,z] | {nx,ny,nz} into out[o..o+2]. Returns false if not a finite vector. */
function readVec(p, out, o = 0) {
  if (!p) return false;
  let x, y, z;
  if (typeof p.x === 'number') { x = p.x; y = p.y; z = p.z; }
  else if (typeof p.nx === 'number') { x = p.nx; y = p.ny; z = p.nz; }
  else if (p.length >= 3) { x = p[0]; y = p[1]; z = p[2]; }
  else return false;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  out[o] = x; out[o + 1] = y; out[o + 2] = z;
  return true;
}

/** Reads a linear colour ([r,g,b] | {r,g,b} | '#rrggbb' sRGB) into out[0..2]; white if missing. */
function readColor(c, out) {
  out[0] = 1; out[1] = 1; out[2] = 1;
  if (c == null) return out;
  if (typeof c === 'string') { if (c[0] === '#' && c.length === 7) { const l = hexToLinear(c); out[0] = l[0]; out[1] = l[1]; out[2] = l[2]; } }
  else if (typeof c.r === 'number') { out[0] = num(c.r, 1); out[1] = num(c.g, 1); out[2] = num(c.b, 1); }
  else if (c.length >= 3) { out[0] = num(+c[0], 1); out[1] = num(+c[1], 1); out[2] = num(+c[2], 1); }
  for (let k = 0; k < 3; k++) out[k] = clamp(out[k], 0, 16);
  return out;
}

/* ---------------------------------------------------------------- FX ---- */

export class FX {
  constructor() {
    this.object = new THREE.Group();
    this.object.name = 'FX';
    this.time = 0;
    this._dt = 1 / 72;
    this._popHeat = 0; this._popT = -1; this._popFlashT = -1; this._starT = -1;
    this.passthrough = false;
    this._rs = 0x2f6b9d1;                 // PRNG state (deterministic, allocation-free)
    this._camX = 0; this._camY = 1.45; this._camZ = 0.3;
    this._p = new Float32Array(3); this._d = new Float32Array(3); this._c = new Float32Array(3);

    const gain = (v) => ({ value: v });
    this._uSpark = { uGain: gain(SPARK_GAIN) };
    this._uSprite = { uGain: gain(1), uFlashGain: gain(1) };
    this._uRing = { uGain: gain(1) };

    /* ---- sparks ---- */
    const S = SPARK_CAP;
    this._sn = 0;
    this._sx = new Float32Array(S); this._sy = new Float32Array(S); this._sz = new Float32Array(S);
    this._svx = new Float32Array(S); this._svy = new Float32Array(S); this._svz = new Float32Array(S);
    this._sage = new Float32Array(S); this._slife = new Float32Array(S); this._ssize = new Float32Array(S);
    this._sr = new Float32Array(S); this._sg = new Float32Array(S); this._sb = new Float32Array(S);
    this._shot = new Float32Array(S); this._sdrag = new Float32Array(S); this._sph = new Float32Array(S);
    this._skind = new Uint8Array(S); this._satt = new Int8Array(S);
    this._sparkFields = [this._sx, this._sy, this._sz, this._svx, this._svy, this._svz, this._sage, this._slife,
      this._ssize, this._sr, this._sg, this._sb, this._shot, this._sdrag, this._sph, this._skind, this._satt];
    const sg = quadGeometry();
    this._aSPos = addInst(sg, 'aPos', new Float32Array(S * 4), 4);
    this._aSVel = addInst(sg, 'aVel', new Float32Array(S * 4), 4);
    this._aSCol = addInst(sg, 'aCol', new Float32Array(S * 4), 4);
    sg.instanceCount = 0;
    this.sparks = new THREE.Mesh(sg, fxMaterial('FxSparks', SPARK_VS, SPARK_FS, this._uSpark, THREE.DoubleSide));

    /* ---- sprites ---- */
    const P = SPRITE_CAP;
    this._pn = 0;
    this._px = new Float32Array(P); this._py = new Float32Array(P); this._pz = new Float32Array(P);
    this._ps0 = new Float32Array(P); this._ps1 = new Float32Array(P);
    this._page = new Float32Array(P); this._plife = new Float32Array(P);
    this._pr = new Float32Array(P); this._pg = new Float32Array(P); this._pb = new Float32Array(P);
    this._prot = new Float32Array(P); this._prv = new Float32Array(P);
    this._ptype = new Uint8Array(P);
    this._spriteFields = [this._px, this._py, this._pz, this._ps0, this._ps1, this._page, this._plife,
      this._pr, this._pg, this._pb, this._prot, this._prv, this._ptype];
    const pg = quadGeometry();
    this._aPPos = addInst(pg, 'aPos', new Float32Array(P * 4), 4);
    this._aPCol = addInst(pg, 'aCol', new Float32Array(P * 4), 4);
    this._aPPar = addInst(pg, 'aPar', new Float32Array(P * 4), 4);
    pg.instanceCount = 0;
    this.sprites = new THREE.Mesh(pg, fxMaterial('FxSprites', SPRITE_VS, SPRITE_FS, this._uSprite, THREE.DoubleSide));

    /* ---- shock rings ---- */
    const Q = RING_CAP;
    this._rn = 0;
    this._rx = new Float32Array(Q); this._ry = new Float32Array(Q); this._rz = new Float32Array(Q);
    this._ru = new Float32Array(Q * 3); this._rv = new Float32Array(Q * 3);
    this._rmax = new Float32Array(Q); this._rage = new Float32Array(Q); this._rlife = new Float32Array(Q);
    this._rr = new Float32Array(Q); this._rg = new Float32Array(Q); this._rb = new Float32Array(Q);
    const rg = quadGeometry();
    this._aRC = addInst(rg, 'aC', new Float32Array(Q * 4), 4);
    this._aRU = addInst(rg, 'aU', new Float32Array(Q * 3), 3);
    this._aRV = addInst(rg, 'aV', new Float32Array(Q * 3), 3);
    this._aRCol = addInst(rg, 'aCol', new Float32Array(Q * 4), 4);
    rg.instanceCount = 0;
    this.rings = new THREE.Mesh(rg, fxMaterial('FxRings', RING_VS, RING_FS, this._uRing, THREE.DoubleSide));

    /* ---- inflow attractors ---- */
    const A = ATTRACTOR_CAP;
    this._ax = new Float32Array(A); this._ay = new Float32Array(A); this._az = new Float32Array(A);
    this._adx = new Float32Array(A); this._ady = new Float32Array(A); this._adz = new Float32Array(A);
    this._aseen = new Float32Array(A).fill(-1e9); this._aacc = new Float32Array(A);

    const meshes = [this.rings, this.sprites, this.sparks];
    meshes.forEach((m, k) => {
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = 21 + k;           // after the orb halos (20)
      this.object.add(m);
    });
    this.rings.name = 'fx-rings'; this.sprites.name = 'fx-sprites'; this.sparks.name = 'fx-sparks';
    // warm-up (see WARM_DRAWS): counted in real draws, so frames stepped without rendering do not use it up
    this._warm = WARM_DRAWS;
    this.sparks.onAfterRender = () => { if (this._warm > 0) this._warm--; };
  }

  /* ================= public API ================= */

  /**
   * Spray of sparks. dir = unit direction of the cone ({x,y,z}) or null for all directions.
   * power 0..1.5 scales speed, size and brightness. color = linear rgb. count = number of sparks.
   */
  burst(pos, dir, power = 1, color = null, count = 24) {
    if (!readVec(pos, this._p)) return;
    const hasDir = readVec(dir, this._d);
    readColor(color, this._c);
    this._burst(this._p[0], this._p[1], this._p[2], hasDir, this._d[0], this._d[1], this._d[2],
      clamp(num(power, 1), 0, 2), this._c[0], this._c[1], this._c[2], clamp(Math.round(num(count, 24)), 0, 600),
      K_SPARK, SPARK_CONE, 1);
  }

  /** Expanding ring (in the plane perpendicular to `normal`; null = facing the camera) + shock shell, ~0.5 s. */
  shockwave(pos, normal, power = 1, color = null) {
    if (!readVec(pos, this._p)) return;
    const pw = clamp(num(power, 1), 0, 2);
    readColor(color, this._c);
    const x = this._p[0], y = this._p[1], z = this._p[2];
    let nx, ny, nz;
    if (readVec(normal, this._d)) { nx = this._d[0]; ny = this._d[1]; nz = this._d[2]; }
    else { nx = this._camX - x; ny = this._camY - y; nz = this._camZ - z; }
    let l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(l > 1e-6)) { nx = 0; ny = 0; nz = 1; l = 1; }
    nx /= l; ny /= l; nz /= l;
    const r = this._c[0], g = this._c[1], b = this._c[2];
    // ring
    let i = this._rn < RING_CAP ? this._rn++ : this._oldest(this._rage, this._rlife, RING_CAP);
    this._rx[i] = x; this._ry[i] = y; this._rz[i] = z;
    // in-plane basis
    let ux, uy, uz;
    if (Math.abs(ny) < 0.9) { ux = nz; uy = 0; uz = -nx; } else { ux = 0; uy = -nz; uz = ny; }
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
    const i3 = i * 3;
    this._ru[i3] = ux; this._ru[i3 + 1] = uy; this._ru[i3 + 2] = uz;
    this._rv[i3] = vx; this._rv[i3 + 1] = vy; this._rv[i3 + 2] = vz;
    this._rmax[i] = RING_R0 + RING_R1 * pw; this._rage[i] = 0; this._rlife[i] = RING_LIFE * (0.85 + 0.15 * pw);
    const ki = (0.9 + 0.7 * pw) * RING_GAIN;
    this._rr[i] = r * ki; this._rg[i] = g * ki; this._rb[i] = b * ki;
    // shell
    const ks = (0.55 + 0.45 * pw) * SHELL_GAIN;
    this._sprite(T_SHELL, x, y, z, 0.01, SHELL_R0 + SHELL_R1 * pw, SHELL_LIFE,
      (r * 0.7 + 0.3) * ks, (g * 0.7 + 0.3) * ks, (b * 0.7 + 0.3) * ks, 0, 0);
  }

  /** Bright additive sprite that blooms and fades in ~0.15 s (+ a soft coloured afterglow). */
  flash(pos, power = 1, color = null) {
    if (!readVec(pos, this._p)) return;
    const pw = clamp(num(power, 1), 0, 1);              // comfort: extra power never makes the flash bigger
    readColor(color, this._c);
    const x = this._p[0], y = this._p[1], z = this._p[2], r = this._c[0], g = this._c[1], b = this._c[2];
    const size = FLASH_SIZE0 + FLASH_SIZE1 * pw, k = (1.1 + 0.9 * pw) * FLASH_GAIN;
    this._sprite(T_FLASH, x, y, z, size * 0.55, size, FLASH_LIFE, r * k, g * k, b * k, this._rand() * 0.5 - 0.25, 0);
    const ka = (1 + 0.8 * pw) * AFTERGLOW_GAIN;
    this._sprite(T_GLOW, x, y, z, size * 0.7, size * 1.25, AFTERGLOW_LIFE, r * ka, g * ka, b * ka, 0, 0);
  }

  /** Vacuum consume: tiny ring + 4–8 sparks; special (accent) = gold-white sparkle burst with a star glint. */
  pop(pos, color = null, special = false) {
    if (!readVec(pos, this._p)) return;
    readColor(color, this._c);
    const x = this._p[0], y = this._p[1], z = this._p[2];
    let r = this._c[0], g = this._c[1], b = this._c[2];
    const m = Math.max(r, g, b);
    if (m < 0.05) { r = g = b = 1; }                    // never a black pop
    // A fast vacuum stream can swallow 200+ orbs a second. Every pop keeps full colour (dimmed sparks turn
    // into brown dust), but rings/flashes are rate-limited and spark counts thin out as pops pile up, so the
    // palm shows a steady fizz of distinct pops instead of a white blob.
    const thin = 1 / (1 + POP_HEAT_K * this._popHeat);
    this._popHeat += 1;
    const full = this.time - this._popT >= POP_MIN_DT;
    if (special) {
      const gr = GOLD[0], gg = GOLD[1], gb = GOLD[2];
      if (this.time - this._starT >= STAR_MIN_DT) {
        this._starT = this.time;
        this._sprite(T_STAR, x, y, z, 0.022, 0.052, 0.4, 0.95, 0.82, 0.6, this._rand() * 1.5, 2.2);
        this._sprite(T_RING, x, y, z, POP_RING * 0.8, POP_RING * 2.0, POP_RING_LIFE * 1.5, gr, gg, gb, 0, 0);
        this._sprite(T_FLASH, x, y, z, 0.014, 0.034, 0.09, gr * 0.6, gg * 0.6, gb * 0.6, 0, 0);
      }
      const n0 = Math.max(3, Math.round(SPECIAL_SPARKS * thin)), n1 = Math.max(1, Math.round(6 * thin));
      this._burst(x, y, z, false, 0, 0, 0, 0.3, gr, gg, gb, n0, K_TWINKLE, 0, 0.8, 0.8, 3.5);
      this._burst(x, y, z, false, 0, 0, 0, 0.2, 1, 1, 1, n1, K_TWINKLE, 0, 0.6, 0.8, 3.5);
    } else {
      if (full) {
        this._popT = this.time;
        this._sprite(T_RING, x, y, z, POP_RING * 0.6, POP_RING * 1.5, POP_RING_LIFE, r * 0.7, g * 0.7, b * 0.7, 0, 0);
      }
      if (this.time - this._popFlashT >= POP_FLASH_DT) {
        this._popFlashT = this.time;
        this._sprite(T_FLASH, x, y, z, 0.009, 0.02, 0.07, r * 0.35, g * 0.35, b * 0.35, 0, 0);
      }
      const cnt = Math.max(1, Math.round((POP_SPARKS0 + this._rand() * (POP_SPARKS1 + 1)) * thin));
      this._burst(x, y, z, false, 0, 0, 0, 0, r, g, b, cnt, K_SPARK, 0, 0.6, POP_SPARK_SPEED, POP_SPARK_DRAG);
    }
  }

  /**
   * Inflow motes streaming into a hand core. Call once per frame per hand while it is sucking.
   * core = {x,y,z} where they converge (sim.core[i]); dir = unit vector from the core OUT toward where the
   * stuff comes from (the palm normal), or null for all around; rate = 0..1 (sim.inflow[i]).
   */
  inflow(core, dir, color = null, rate = 1) {
    if (!readVec(core, this._p)) return;
    const rt = clamp(num(rate, 0), 0, 1.5);
    if (rt <= 0) return;
    const hasDir = readVec(dir, this._d);
    readColor(color, this._c);
    const x = this._p[0], y = this._p[1], z = this._p[2];
    // find (or claim) the attractor that follows this core
    let best = -1, bd = 0.09, free = -1, oldest = 0, ot = Infinity;
    for (let a = 0; a < ATTRACTOR_CAP; a++) {
      const alive = this.time - this._aseen[a] < ATTRACTOR_TTL;
      if (!alive) { if (free < 0) free = a; continue; }
      const d2 = (this._ax[a] - x) ** 2 + (this._ay[a] - y) ** 2 + (this._az[a] - z) ** 2;
      if (d2 < bd && this._aseen[a] !== this.time) { bd = d2; best = a; }
      if (this._aseen[a] < ot) { ot = this._aseen[a]; oldest = a; }
    }
    const a = best >= 0 ? best : free >= 0 ? free : oldest;
    if (best < 0) this._aacc[a] = 0;
    this._ax[a] = x; this._ay[a] = y; this._az[a] = z;
    let dx = 0, dy = 0, dz = 0;
    if (hasDir) {
      dx = this._d[0]; dy = this._d[1]; dz = this._d[2];
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (l > 1e-6) { dx /= l; dy /= l; dz /= l; } else { dx = dy = dz = 0; }
    }
    this._adx[a] = dx; this._ady[a] = dy; this._adz[a] = dz;
    this._aseen[a] = this.time;
    this._aacc[a] += rt * MOTE_RATE * this._dt;
    let n = Math.min(12, this._aacc[a] | 0);
    this._aacc[a] -= n;
    const r = this._c[0], g = this._c[1], b = this._c[2];
    const cone = dx !== 0 || dy !== 0 || dz !== 0;
    while (n-- > 0) {
      const i = this._spark();
      // spawn position: in a cone around dir (or anywhere), MOTE_DIST from the core
      this._randDir(cone, dx, dy, dz, cone ? MOTE_CONE : Math.PI);
      const dist = MOTE_DIST0 + MOTE_DIST1 * this._rand();
      const ox = this._d[0] * dist, oy = this._d[1] * dist, oz = this._d[2] * dist;
      this._sx[i] = x + ox; this._sy[i] = y + oy; this._sz[i] = z + oz;
      const v0 = 0.25 + 0.3 * this._rand();
      this._svx[i] = -this._d[0] * v0; this._svy[i] = -this._d[1] * v0; this._svz[i] = -this._d[2] * v0;
      this._sage[i] = 0; this._slife[i] = MOTE_LIFE;
      this._ssize[i] = 0.0016 + 0.0016 * this._rand();
      const hot = this._rand() < 0.3 ? 0.9 : 0.35;
      const k = 0.9 + 0.5 * this._rand();
      this._sr[i] = r * k; this._sg[i] = g * k; this._sb[i] = b * k;
      this._shot[i] = hot; this._sdrag[i] = 0; this._sph[i] = this._rand() * 6.28;
      this._skind[i] = K_MOTE; this._satt[i] = a;
    }
  }

  /** Convenience: the full explosion look (flash + shockwave + coloured cone burst + white-hot sparks). */
  explode(pos, normal, power = 1, color = null, count = 150) {
    const pw = clamp(num(power, 1), 0, 1.5);
    const big = 0.65 + 0.35 * Math.min(1, num(count, 150) / 150);
    this.flash(pos, pw * big, color);
    this.shockwave(pos, normal, pw * big, color);
    this.burst(pos, normal, pw, color, Math.round(50 + 110 * pw * big));
    this.burst(pos, null, pw * 0.7, null, Math.round(10 + 18 * pw));
  }

  /** Mixed reality: flashes are toned down (additive light on a real room), everything else slightly. */
  setPassthrough(on) {
    this.passthrough = !!on;
    const k = this.passthrough ? PASS_OTHER : 1;
    this._uSpark.uGain.value = SPARK_GAIN * k;
    this._uSprite.uGain.value = k;
    this._uSprite.uFlashGain.value = this.passthrough ? PASS_FLASH : 1;
    this._uRing.uGain.value = k;
  }

  /** Number of live elements per pool (tests / stats). */
  get counts() { return { sparks: this._sn, sprites: this._pn, rings: this._rn }; }

  clear() {
    this._sn = this._pn = this._rn = 0; this._popHeat = 0; this._popT = this._popFlashT = this._starT = -1;
    this._aseen.fill(-1e9);
  }

  update(dt, camera) {
    if (!(dt > 0)) dt = 0; else if (dt > 0.1) dt = 0.1;
    this.time += dt;
    if (dt > 0) this._dt = dt;
    this._popHeat *= Math.exp(-POP_HEAT_DECAY * dt);
    if (camera && camera.matrixWorld) {
      const e = camera.matrixWorld.elements;
      if (Number.isFinite(e[12])) { this._camX = e[12]; this._camY = e[13]; this._camZ = e[14]; }
    }
    this._updateSparks(dt);
    this._updateSprites(dt);
    this._updateRings(dt);
  }

  dispose() {
    for (const m of [this.sparks, this.sprites, this.rings]) { m.geometry.dispose(); m.material.dispose(); }
  }

  /* ================= internals ================= */

  _rand() {
    // mulberry32
    let t = (this._rs = (this._rs + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Random unit vector into this._d: in a cone of half-angle `ang` around (dx,dy,dz), or uniform if !hasDir. */
  _randDir(hasDir, dx, dy, dz, ang) {
    const cmin = hasDir ? Math.cos(ang) : -1;
    const cz = 1 - this._rand() * (1 - cmin);
    const sz = Math.sqrt(Math.max(0, 1 - cz * cz));
    const ph = this._rand() * 6.283185307;
    const lx = Math.cos(ph) * sz, ly = Math.sin(ph) * sz;
    if (!hasDir) { this._d[0] = lx; this._d[1] = ly; this._d[2] = cz; return; }
    // basis around d
    let ux, uy, uz;
    if (Math.abs(dy) < 0.9) { ux = dz; uy = 0; uz = -dx; } else { ux = 0; uy = -dz; uz = dy; }
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
    this._d[0] = ux * lx + vx * ly + dx * cz;
    this._d[1] = uy * lx + vy * ly + dy * cz;
    this._d[2] = uz * lx + vz * ly + dz * cz;
  }

  /** Claim a spark slot (a random live one is recycled when the pool is full). */
  _spark() {
    if (this._sn < SPARK_CAP) return this._sn++;
    return (this._rand() * SPARK_CAP) | 0;
  }

  _burst(x, y, z, hasDir, dx, dy, dz, pw, r, g, b, count, kind, cone, sizeMul, speedMul = 1, drag = 0) {
    if (hasDir) {
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (l > 1e-6) { dx /= l; dy /= l; dz /= l; } else hasDir = false;
    }
    const ang = cone || SPARK_CONE;
    const pk = Math.max(r, g, b, 1e-3);
    for (let k = 0; k < count; k++) {
      const i = this._spark();
      this._randDir(hasDir, dx, dy, dz, ang);
      const u = this._rand();
      const sp = (SPARK_SPEED0 + SPARK_SPEED1 * pw) * (0.3 + 0.7 * Math.sqrt(u)) * speedMul;
      const off = 0.004 + 0.01 * this._rand();
      this._sx[i] = x + this._d[0] * off; this._sy[i] = y + this._d[1] * off; this._sz[i] = z + this._d[2] * off;
      this._svx[i] = this._d[0] * sp; this._svy[i] = this._d[1] * sp; this._svz[i] = this._d[2] * sp;
      this._sage[i] = 0;
      this._slife[i] = (SPARK_LIFE0 + SPARK_LIFE1 * this._rand()) * (0.75 + 0.35 * Math.min(pw, 1.2)) * (kind === K_TWINKLE ? 1.4 : 1);
      this._ssize[i] = (SPARK_SIZE0 + SPARK_SIZE1 * this._rand()) * (0.75 + 0.35 * Math.min(pw, 1.5)) * sizeMul;
      const hot = this._rand() < SPARK_HOT_FRAC ? 1 : 0.1 + 0.25 * this._rand();
      // brightness: faster sparks are brighter; hot ones push toward white (peak-normalised so dim colours still read)
      const kb = (0.8 + 0.6 * u) * (0.9 + 0.4 * Math.min(pw, 1.5));
      const w = hot * 0.35;
      this._sr[i] = (r + (pk - r) * w) * kb; this._sg[i] = (g + (pk - g) * w) * kb; this._sb[i] = (b + (pk - b) * w) * kb;
      this._shot[i] = hot;
      this._sdrag[i] = drag > 0 ? drag * (0.8 + 0.4 * this._rand()) : SPARK_DRAG0 + SPARK_DRAG1 * this._rand();
      this._sph[i] = this._rand() * 6.283;
      this._skind[i] = kind; this._satt[i] = -1;
    }
  }

  _sprite(type, x, y, z, s0, s1, life, r, g, b, rot, rotV) {
    const i = this._pn < SPRITE_CAP ? this._pn++ : this._oldest(this._page, this._plife, SPRITE_CAP);
    this._px[i] = x; this._py[i] = y; this._pz[i] = z;
    this._ps0[i] = s0; this._ps1[i] = s1; this._page[i] = 0; this._plife[i] = life;
    this._pr[i] = r; this._pg[i] = g; this._pb[i] = b;
    this._prot[i] = rot; this._prv[i] = rotV; this._ptype[i] = type;
  }

  _oldest(age, life, cap) {
    let best = 0, bu = -1;
    for (let i = 0; i < cap; i++) { const u = age[i] / life[i]; if (u > bu) { bu = u; best = i; } }
    return best;
  }

  _swap(fields, i, j) {
    for (let f = 0; f < fields.length; f++) { const a = fields[f]; a[i] = a[j]; }
  }

  _updateSparks(dt) {
    const pos = this._aSPos.array, vel = this._aSVel.array, col = this._aSCol.array;
    const sx = this._sx, sy = this._sy, sz = this._sz, svx = this._svx, svy = this._svy, svz = this._svz;
    const age = this._sage, life = this._slife, kind = this._skind, att = this._satt;
    const steer = 1 - Math.exp(-MOTE_STEER * dt);
    let n = this._sn;
    for (let i = 0; i < n;) {
      age[i] += dt;
      let dead = age[i] >= life[i];
      const k = kind[i];
      if (!dead && k === K_MOTE) {
        const a = att[i];
        if (a >= 0 && this.time - this._aseen[a] < ATTRACTOR_TTL) {
          const dx = this._ax[a] - sx[i], dy = this._ay[a] - sy[i], dz = this._az[a] - sz[i];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < MOTE_KILL) dead = true;
          else {
            const spd = Math.min(MOTE_VMAX, MOTE_V0 + MOTE_K / d), inv = spd / d;
            // swirl around the funnel axis (dir x toCore)
            const ax = this._adx[a], ay = this._ady[a], az = this._adz[a];
            let tx = ay * dz - az * dy, ty = az * dx - ax * dz, tz = ax * dy - ay * dx;
            const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
            const sw = tl > 1e-6 ? MOTE_SWIRL * Math.min(1, 0.08 / d) / tl : 0;
            tx *= sw; ty *= sw; tz *= sw;
            svx[i] += (dx * inv + tx - svx[i]) * steer;
            svy[i] += (dy * inv + ty - svy[i]) * steer;
            svz[i] += (dz * inv + tz - svz[i]) * steer;
            // never overshoot the core in one frame
            const step = Math.sqrt(svx[i] * svx[i] + svy[i] * svy[i] + svz[i] * svz[i]) * dt;
            if (step > d) dead = true;
          }
        } else {
          att[i] = -1; kind[i] = K_SPARK; this._sdrag[i] = 4;  // attractor gone: drift and fade
          if (life[i] - age[i] > 0.25) life[i] = age[i] + 0.25;
        }
      }
      if (dead) {
        n--;
        if (i !== n) this._swap(this._sparkFields, i, n);
        continue;
      }
      if (kind[i] !== K_MOTE) {
        const dr = Math.exp(-this._sdrag[i] * dt);
        svx[i] *= dr; svy[i] *= dr; svz[i] *= dr;
      }
      sx[i] += svx[i] * dt; sy[i] += svy[i] * dt; sz[i] += svz[i] * dt;
      // write instance data
      const u = age[i] / life[i];
      let fade = 1 - u;
      fade *= Math.sqrt(fade);
      const ki = kind[i];
      if (ki === K_MOTE) fade = Math.min(1, age[i] / 0.12) * (u < 0.7 ? 1 : (1 - u) / 0.3);
      else if (ki === K_TWINKLE) fade *= 0.45 + 0.55 * Math.abs(Math.sin(this._sph[i] + age[i] * 26));
      const i4 = i * 4;
      pos[i4] = sx[i]; pos[i4 + 1] = sy[i]; pos[i4 + 2] = sz[i];
      pos[i4 + 3] = this._ssize[i] * (0.55 + 0.45 * fade);
      vel[i4] = svx[i]; vel[i4 + 1] = svy[i]; vel[i4 + 2] = svz[i];
      vel[i4 + 3] = ki === K_MOTE ? MOTE_STRETCH : ki === K_TWINKLE ? 0.012 : SPARK_STRETCH;
      col[i4] = this._sr[i] * fade; col[i4 + 1] = this._sg[i] * fade; col[i4 + 2] = this._sb[i] * fade;
      col[i4 + 3] = this._shot[i];
      i++;
    }
    this._sn = n;
    this._commit(this.sparks, n, this._aSPos, this._aSVel, this._aSCol);
  }

  _updateSprites(dt) {
    const pos = this._aPPos.array, colA = this._aPCol.array, par = this._aPPar.array;
    let n = this._pn;
    for (let i = 0; i < n;) {
      this._page[i] += dt;
      const u = this._page[i] / this._plife[i];
      if (u >= 1) { n--; if (i !== n) this._swap(this._spriteFields, i, n); continue; }
      const t = this._ptype[i];
      let env, size, ringR = 0, ringW = 0;
      const s0 = this._ps0[i], s1 = this._ps1[i];
      if (t === T_FLASH) {
        const ua = this._page[i] / FLASH_ATTACK;
        env = ua < 1 ? ua * ua * (3 - 2 * ua) : Math.pow(1 - (this._page[i] - FLASH_ATTACK) / Math.max(1e-3, this._plife[i] - FLASH_ATTACK), 2.2);
        const e = 1 - (1 - u) * (1 - u);
        size = s0 + (s1 - s0) * e;
      } else if (t === T_RING) {
        const e = 1 - Math.pow(1 - u, 2.5);
        size = s0 + (s1 - s0) * e;
        ringR = 0.3 + 0.55 * e; ringW = 0.13 * (1 - 0.5 * u);
        env = Math.pow(1 - u, 1.6);
      } else if (t === T_STAR) {
        env = Math.pow(Math.max(0, Math.sin(Math.PI * u)), 1.2);
        size = s0 + (s1 - s0) * Math.sin(Math.PI * 0.5 * Math.min(1, u * 2));
      } else if (t === T_GLOW) {
        const ua = Math.min(1, this._page[i] / 0.05);
        env = ua * (1 - u) * (1 - u);
        size = s0 + (s1 - s0) * (1 - (1 - u) * (1 - u));
      } else {                                            // T_SHELL: fast out, slow settle
        size = s0 + (s1 - s0) * (1 - Math.pow(1 - u, 2.6));
        env = Math.min(1, u / 0.08) * (1 - u) * (1 - u);
      }
      this._prot[i] += this._prv[i] * dt;
      const i4 = i * 4;
      pos[i4] = this._px[i]; pos[i4 + 1] = this._py[i]; pos[i4 + 2] = this._pz[i]; pos[i4 + 3] = size;
      colA[i4] = this._pr[i] * env; colA[i4 + 1] = this._pg[i] * env; colA[i4 + 2] = this._pb[i] * env; colA[i4 + 3] = t;
      par[i4] = u; par[i4 + 1] = this._prot[i]; par[i4 + 2] = ringR; par[i4 + 3] = ringW;
      i++;
    }
    this._pn = n;
    this._commit(this.sprites, n, this._aPPos, this._aPCol, this._aPPar);
  }

  _updateRings(dt) {
    const C = this._aRC.array, U = this._aRU.array, V = this._aRV.array, col = this._aRCol.array;
    let n = this._rn;
    for (let i = 0; i < n;) {
      this._rage[i] += dt;
      const u = this._rage[i] / this._rlife[i];
      if (u >= 1) {
        n--;
        if (i !== n) {
          this._rx[i] = this._rx[n]; this._ry[i] = this._ry[n]; this._rz[i] = this._rz[n];
          this._rmax[i] = this._rmax[n]; this._rage[i] = this._rage[n]; this._rlife[i] = this._rlife[n];
          this._rr[i] = this._rr[n]; this._rg[i] = this._rg[n]; this._rb[i] = this._rb[n];
          for (let k = 0; k < 3; k++) { this._ru[i * 3 + k] = this._ru[n * 3 + k]; this._rv[i * 3 + k] = this._rv[n * 3 + k]; }
        }
        continue;
      }
      const e = 1 - Math.pow(1 - u, 3);                 // fast out, slow settle
      const env = Math.min(1, u / 0.06) * Math.pow(1 - u, 1.7);
      const i4 = i * 4, i3 = i * 3;
      C[i4] = this._rx[i]; C[i4 + 1] = this._ry[i]; C[i4 + 2] = this._rz[i];
      C[i4 + 3] = Math.max(0.01, this._rmax[i] * e) / 0.8;    // the band sits at 0.8 of the quad radius
      U[i3] = this._ru[i3]; U[i3 + 1] = this._ru[i3 + 1]; U[i3 + 2] = this._ru[i3 + 2];
      V[i3] = this._rv[i3]; V[i3 + 1] = this._rv[i3 + 1]; V[i3 + 2] = this._rv[i3 + 2];
      col[i4] = this._rr[i] * env; col[i4 + 1] = this._rg[i] * env; col[i4 + 2] = this._rb[i] * env;
      col[i4 + 3] = RING_WIDTH * (1.0 - 0.45 * u) + 0.02;
      i++;
    }
    this._rn = n;
    this._commit(this.rings, n, this._aRC, this._aRU, this._aRV, this._aRCol);
  }

  /** Upload only the live range of each attribute and skip the draw call entirely when empty. While warming up,
   *  an empty pool draws one all-zero instance instead (zero size: clipped in the vertex shader, no light). */
  _commit(mesh, n, a0, a1, a2, a3) {
    let draw = n;
    if (n === 0 && this._warm > 0) {
      a0.array.fill(0, 0, a0.itemSize); a1.array.fill(0, 0, a1.itemSize);
      if (a2) a2.array.fill(0, 0, a2.itemSize);
      if (a3) a3.array.fill(0, 0, a3.itemSize);
      draw = 1;
    }
    mesh.geometry.instanceCount = draw;
    mesh.visible = draw > 0;
    if (draw === 0) return;
    this._upload(a0, draw); this._upload(a1, draw);
    if (a2) this._upload(a2, draw);
    if (a3) this._upload(a3, draw);
  }

  _upload(a, n) {
    a.clearUpdateRanges();
    a.addUpdateRange(0, n * a.itemSize);
    a.needsUpdate = true;
  }
}
