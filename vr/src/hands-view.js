// hands-view.js — ORBHOLE hand rendering: luminous glass hands + the palm effects (black-hole accretion disc and
// event horizon, vacuum suction cone, sculpt grab bubble / pinch point), the desktop cursor ball and the
// controller fallback sphere.
//
//   const hv = new HandsView(theme); scene.add(hv.object);
//   hv.update(dt, hands /*[HandState, HandState]*/, sim, camera /*unused: everything camera-facing is per eye*/);
//   hv.setTheme(theme); hv.setPassthrough(bool);
//
// Draw calls (both hands together):
//   shell  — tapered capsules (26 per hand: finger bones + palm pieces), drawn twice: a depth-only prepass, then a
//            fresnel "glass" pass with depthFunc LEQUAL, so only the front-most surface of the union is lit
//            (one clean glass shell, no stacked layers at the joints). Hidden in passthrough.
//   sprites — one instanced quad batch for every small effect: core glows, the event horizon (dark impostor),
//            the accretion disc (oriented to the palm), fingertip dots, grab bubble, pinch point, cursor and
//            controller balls. Premultiplied blending: glows add, the event horizon darkens.
//   cone   — the vacuum suction funnel (instanced, 1 per hand), only while a hand vacuums.
//   occluder — mixed reality only: the same capsules (slightly thinner), depth only, drawn first in the opaque pass.
//            Orbs and effects behind the real hand fail the depth test, so the framebuffer keeps the clear alpha 0
//            there and the passthrough hand shows through.
// Nothing here allocates per frame: all instance data is written straight into preallocated typed arrays.

import * as THREE from 'three';
import { THEMES, themeById, hexToLinear } from './config.js';

/* ---- tunables: shell ---- */
const SHELL_SEG = 14;             // capsule segments around
const SHELL_CAP = 4;              // rings per hemisphere (+ pole)
const R_MIN = 0.0045, R_MAX = 0.03;
const RIM_POW = 2.4;
const SHELL_CORE = 0.03;          // dim core emission
const SHELL_RIM = 0.95;           // bright rim emission
const SHELL_ALPHA = 0.1, SHELL_ALPHA_RIM = 0.32;   // glass absorption (premultiplied alpha)
const KEY_DIR = [-0.38, 0.82, 0.43];               // same key light as the orbs
const WRIST_FADE0 = -0.055, WRIST_FADE1 = 0.012;    // m along the forearm: the shell dissolves toward the arm
const PRESENCE_MIN = 0.002;

/* ---- tunables: effects ---- */
const BH_FADE_IN = 16, BH_FADE_OUT = 9;   // 1/s smoothing of the black-hole effect intensity
const DISC_K = 2.2, DISC_PAD = 0.03;      // disc radius = ballR * K + PAD
const DISC_INNER = 1.04, DISC_INNER_PAD = 0.004;
const CORE_K = 0.35, CORE_MIN = 0.006;    // event horizon radius = ballR * K (+ a minimum while it forms)
const HELD_FULL = 150;                    // held count for "fully charged"
const SPIN0 = 1.4, SPIN_S = 4.5, SPIN_H = 6.5;   // rad/s disc spin: base + strength + charge
const BURST_T = 0.38;                     // s: the disc flares outward and fades after an explosion
const CONE_LEN = 0.35, CONE_MOUTH = 0.16, CONE_NOZZLE = 0.02;
const CONE_OFF = 0.03;                    // apex = palm + normal * this (sim.js VAC_OFF: the vacuum core)
const GRIP_OFF = 0.035, GRIP_R = 0.065;   // sculpt grab sphere (sim.js GRIP_OFF; drawn a little smaller than GRAB_R)
const CURSOR_R = 0.028, CONTROLLER_R = 0.02;
const TIP_DOT_VR = 0.16, TIP_DOT_PT = 0.85;
const TIP_PULL_PT = 0.012;                // m: passthrough fingertip / pinch dots move this much toward the eye
                                          // (same screen size and place) so the hand occluder never hides them
const OCC_SCALE = 0.85;                   // occluder capsules are thinner than the tracked hand (tracking error)
const OCC_PRESENCE = 0.5;                 // ... and only while the hand is solidly tracked (no hole at a stale pose)
const BH_GLOW = 1.5, BH_GLOW_K = 4.5;     // black-hole glow: half size (× disc radius), falloff sharpness
const BH_GLOW_CROP = 0.75;                // ... drawn on a quad cropped to this (the falloff is ~3.5 % there)
const BH_GLOW_EDGE = Math.exp(-BH_GLOW_CROP * BH_GLOW_CROP * BH_GLOW_K) * (1 - BH_GLOW_CROP * BH_GLOW_CROP);
const GULP_RATE_TAU = 0.25;               // s: consume-rate window (vacuum nozzle "gulp")
const GULP_FULL = 12;                     // consumes per second for a full gulp
const GULP_TAU = 0.12;                    // s: the gulp eases toward the rate (a stream glows steadily, no flicker)
const SPH = 0.8;                          // impostor sphere radius as a fraction of its quad
const MAX_SPRITES = 48;
const THEME_FADE = 0.6;
const WARM_DRAWS = 3;                     // first draws: sprites + cone drawn empty so their GL state exists up front

/* ---- render order (transparent pass): effects after the glass (-10) and orb halos (20); the shell LAST, because
   its depth prepass would otherwise hide transparent things drawn after it (e.g. a menu panel behind a finger).
   The passthrough occluder is opaque and goes before every other opaque object. ---- */
const RO_SPRITES = 30, RO_CONE = 31, RO_SHELL_DEPTH = 1000, RO_SHELL = 1001, RO_OCCLUDER = -1000;

/* ---- sprite types (must match the fragment shader) ---- */
const T_GLOW = 0, T_BALL = 1, T_CORE = 2, T_BUBBLE = 3, T_DISC = 4, T_DOT = 5, T_RING = 6;

/* ---- shell layout: [jointA, jointB (-1 = forearm stub), radius joint A, scale A, radius joint B, scale B,
        flatten (cross-section along the palm normal), glow A, glow B]
        A radius joint of -1 means an absolute radius (metres at a 0.095 m hand) given by the scale. ---- */
const SHELL = [];
for (let f = 0; f < 4; f++) {
  const b = 5 + f * 5;
  SHELL.push([b, b + 1, b + 1, 1.0, b + 1, 1.0, 0.7, 0.10, 0.2]);       // metacarpal (palm bone)
  SHELL.push([b + 1, b + 2, b + 1, 0.96, b + 2, 1.0, 0.92, 0.2, 0.3]);
  SHELL.push([b + 2, b + 3, b + 2, 1.0, b + 3, 1.0, 0.95, 0.3, 0.46]);
  SHELL.push([b + 3, b + 4, b + 3, 1.0, b + 4, 0.92, 0.97, 0.46, 1.0]); // fingertip: brightest
}
SHELL.push([1, 2, 2, 1.45, 2, 1.05, 0.8, 0.1, 0.24]);                     // thumb
SHELL.push([2, 3, 2, 1.0, 3, 1.0, 0.92, 0.24, 0.44]);
SHELL.push([3, 4, 3, 1.0, 4, 0.92, 0.96, 0.44, 1.0]);
SHELL.push([0, 6, -1, 0.0205, -1, 0.0135, 0.78, 0.06, 0.12]);             // palm: index side
SHELL.push([0, 16, -1, 0.0215, -1, 0.0135, 0.78, 0.06, 0.12]);            // palm: middle / ring
SHELL.push([0, 21, -1, 0.018, -1, 0.0105, 0.78, 0.06, 0.12]);             // palm: pinky edge
SHELL.push([6, 21, 6, 1.02, 21, 1.05, 0.74, 0.14, 0.14]);                 // knuckle bar
SHELL.push([1, 6, -1, 0.011, -1, 0.0085, 0.45, 0.1, 0.16]);               // thumb web
SHELL.push([0, 1, -1, 0.0185, -1, 0.0145, 0.66, 0.06, 0.1]);              // heel of the thumb
SHELL.push([0, -1, -1, 0.023, -1, 0.026, 0.72, 0.05, 0.0]);               // forearm stub (fades out)
const NSHELL = SHELL.length;              // 26 per hand
const FOREARM_LEN = 0.06;

/* ------------------------------------------------------------------ helpers ---- */

// Blend states (both correct over a passthrough feed, which the XR compositor blends as premultiplied):
//   PREMULT  — rgb is light added, alpha is how much of what is behind gets absorbed (glass, the event horizon);
//   ADDITIVE — pure light: rgb added, framebuffer alpha untouched.
const PREMULT = {
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
};
const ADDITIVE = {
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
  blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
};

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function fin(x, d) { return Number.isFinite(x) ? x : d; }
function finVec(p) { return !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z); }
function approach(cur, target, kUp, kDown, dt) {
  const k = target > cur ? kUp : kDown;
  const v = cur + (target - cur) * (1 - Math.exp(-k * dt));
  return Math.abs(v - target) < 1e-4 ? target : v;
}

/** Theme -> the linear colours the hands use. */
function handColors(theme, out) {
  const hand = hexToLinear(theme.hand || '#ffffff');
  const b0 = hexToLinear((theme.base && theme.base[0]) || '#ffffff');
  const b1 = hexToLinear((theme.base && (theme.base[1] || theme.base[0])) || '#ffffff');
  const ac = hexToLinear((theme.accent && theme.accent[0]) || '#ffffff');
  const set = (i, c) => { out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2]; };
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  set(0, hand);                                // shell
  set(1, mix(b0, [1, 1, 1], 0.2));             // effect colour (charge tint, glows, cone)
  set(2, mix(b0, [1, 0.97, 0.9], 0.72));       // disc: white-hot inner edge
  set(3, b0);                                  // disc: middle
  set(4, mix(b1, ac, 0.55));                   // disc: outer arms
  set(5, mix(hand, [1, 1, 1], 0.3));           // dots / cursor
  out[18] = theme.rainbow ? 1 : 0;
  return out;
}
/** Bright (pale) themes would blow the disc out to white: scale it by the base colour's luminance. */
function discGain(theme) {
  const b0 = hexToLinear((theme.base && theme.base[0]) || '#ffffff');
  const lum = 0.2126 * b0[0] + 0.7152 * b0[1] + 0.0722 * b0[2];
  return clamp(1.15 - 0.55 * lum, 0.6, 1);
}
const NCOL = 19;

/* ------------------------------------------------------------------ shaders ---- */

const SHELL_VS = /* glsl */`
attribute float aEnd;     // 0 = end A, 1 = end B
attribute vec4 aA;        // end A xyz, radius
attribute vec4 aB;        // end B xyz, radius
attribute vec4 aN;        // palm normal xyz, cross-section flatten
attribute vec4 aG;        // glow A, glow B, hand index, -
uniform vec4 uW0, uW1;    // wrist xyz, presence
uniform vec4 uF0, uF1;    // forward xyz, charge
uniform float uRScale;    // capsule radius scale (1 = glass shell; the passthrough occluder is thinner)
varying vec3 vW;
varying vec3 vNrm;
varying vec4 vInfo;       // x glow, y distance along the hand from the wrist (m), z presence, w charge
void main() {
  vec3 A = aA.xyz, B = aB.xyz;
  vec3 ax = B - A;
  float L = length(ax);
  vec3 Y = L > 1e-5 ? ax / L : vec3(0.0, 1.0, 0.0);
  vec3 X = cross(Y, aN.xyz);
  float xl = length(X);
  X = xl > 1e-4 ? X / xl : normalize(cross(Y, abs(Y.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 Z = cross(X, Y);
  float fl = max(aN.w, 0.2);
  float r = mix(aA.w, aB.w, aEnd) * uRScale;
  vec3 d = position;
  vec3 wp = mix(A, B, aEnd) + (X * d.x + Y * d.y + Z * (d.z * fl)) * r;
  vNrm = normalize(X * d.x + Y * d.y + Z * (d.z / fl));
  vW = wp;
  vec4 wr = mix(uW0, uW1, aG.z);
  vec4 fw = mix(uF0, uF1, aG.z);
  vInfo = vec4(mix(aG.x, aG.y, aEnd), dot(wp - wr.xyz, fw.xyz), wr.w, fw.w);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (r <= 0.0 || wr.w <= ${PRESENCE_MIN.toFixed(4)}) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);   // hidden: clipped
}`;

const SHELL_DEPTH_FS = /* glsl */`
varying vec4 vInfo;
void main() {
  // the dissolved forearm must not hide the rest of the hand's shell
  if (smoothstep(${WRIST_FADE0.toFixed(3)}, ${WRIST_FADE1.toFixed(3)}, vInfo.y) < 0.35) discard;
  gl_FragColor = vec4(0.0);
}`;

// Mixed-reality hand occluder: depth only (colour writes are off), the whole capsule set including the wrist.
const OCCLUDER_FS = /* glsl */`
void main() {
  gl_FragColor = vec4(0.0);
}`;

const SHELL_FS = /* glsl */`
uniform vec3 uHand, uFx, uKey;
uniform float uTime;
varying vec3 vW;
varying vec3 vNrm;
varying vec4 vInfo;
void main() {
  vec3 N = normalize(vNrm);
  vec3 V = normalize(cameraPosition - vW);
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fr = 1.0 - ndv;
  float rim = pow(fr, ${RIM_POW.toFixed(2)});
  float glow = vInfo.x, along = vInfo.y, pres = vInfo.z, charge = vInfo.w;
  float wf = smoothstep(${WRIST_FADE0.toFixed(3)}, ${WRIST_FADE1.toFixed(3)}, along);
  // glass: dim core, bright rim, a crisp key-light glint and a soft top light
  vec3 H = normalize(uKey + V);
  float nh = max(dot(N, H), 0.0);
  float spec = pow(nh, 90.0) * 0.35 + pow(nh, 14.0) * 0.04;
  float top = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 base = mix(uHand, uFx, clamp(charge * 0.65, 0.0, 1.0));
  // charging: bands of energy flow from the fingers into the palm, toward the black hole
  float band = 0.5 + 0.5 * sin(along * 95.0 + uTime * 10.0);
  band = band * band; band = band * band; band *= band;
  vec3 c = base * (${SHELL_CORE.toFixed(3)} + 0.03 * top + rim * ${SHELL_RIM.toFixed(3)} + glow * (0.16 + 0.55 * rim));
  c += uFx * band * charge * (0.12 + 0.4 * rim) * (0.4 + glow);
  c += vec3(1.0) * spec * (0.6 + 0.4 * top) * smoothstep(-0.01, 0.03, along);   // no chrome streak on the forearm
  float a = ${SHELL_ALPHA.toFixed(3)} + ${SHELL_ALPHA_RIM.toFixed(3)} * rim;
  float k = pres * wf;
  gl_FragColor = vec4(c * k, a * k);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SPRITE_VS = /* glsl */`
attribute vec4 aP;        // centre xyz, half size (m; 0 = hidden)
attribute vec4 aN;        // normal xyz, w > 0.5 = oriented quad (disc / ring), else camera-facing
attribute vec4 aC;        // linear rgb, intensity
attribute vec4 aT;        // type, p1, p2, p3
varying vec2 vUv;
varying vec4 vC;
varying vec4 vT;
varying vec3 vVD;         // oriented quads: view direction dotted with the quad's tangent axes, and the normal
void main() {
  vUv = position.xy;
  vC = aC;
  vT = aT;
  vVD = vec3(0.0, 0.0, 1.0);
  float s = aP.w;
  if (aN.w > 0.5) {
    vec3 n = aN.xyz / max(length(aN.xyz), 1e-5);
    vec3 t = cross(n, abs(n.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0));
    t /= max(length(t), 1e-5);
    vec3 b = cross(n, t);
    vec3 wp = aP.xyz + (t * position.x + b * position.y) * s;
    vec3 V = wp - cameraPosition;
    V /= max(length(V), 1e-5);
    vVD = vec3(dot(V, t), dot(V, b), abs(dot(V, n)));
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  } else {
    // camera-facing, built in view space (correct per eye). Glows are pulled toward the eye by half their size
    // so the sphere they surround never cuts them; the event horizon stays where it is; dots add p1 metres (the
    // passthrough fingertip dots clear the hand occluder). The pull scales position and size alike: same pixels.
    vec4 mv = viewMatrix * vec4(aP.xyz, 1.0);
    float dist = max(length(mv.xyz), 1e-4);
    float extra = aT.x > 4.5 && aT.x < 5.5 ? aT.y : 0.0;
    float pull = aT.x > 1.5 && aT.x < 2.5 ? 0.0 : min(s * 0.5 + extra, dist * 0.5);
    float k = (dist - pull) / dist;
    s = min(s, dist * 0.7);                 // fill-rate cap: a glow at the eye covers at most ~35° (half angle)
    mv.xyz *= k;
    mv.xy += position.xy * s * k;
    gl_Position = projectionMatrix * mv;
  }
  if (s <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

// Additive / premultiplied FX: fragment math at mediump (fp16 on Quest), after three's highp prefix (tone mapping
// and colour-space helpers stay highp). vT stays highp: it carries the disc spin phase, which grows without bound.
const SPRITE_FS = /* glsl */`
precision mediump float;
uniform vec3 uDiscIn, uDiscMid, uDiscOut;
uniform float uRainbow;
varying vec2 vUv;
varying vec4 vC;
varying highp vec4 vT;
varying vec3 vVD;
vec3 hue(highp float h) { return clamp(abs(fract(h + vec3(0.0, 0.6667, 0.3333)) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
void main() {
  float type = vT.x;
  float r = length(vUv);
  if (r > 1.0) discard;
  float r2 = r * r;
  vec3 col = vec3(0.0);
  float alpha = 0.0;
  float I = vC.a;
  if (type < 0.5) {                                   // GLOW: p1 sharpness; a cropped quad has p2 = crop, p3 = edge
    // value: the profile is evaluated at r × crop, minus its edge value weighted by r^4, so the inner glow is
    // unchanged and it still ends at 0 on the quad edge (p2 = p3 = 0: the plain profile)
    float cr = vT.z > 0.0 ? vT.z : 1.0;
    float q2 = r2 * cr * cr;
    float a = exp(-q2 * vT.y) * (1.0 - q2) - vT.w * r2 * r2;
    col = vC.rgb * a * I;
  } else if (type < 1.5) {                            // BALL: glass sphere impostor (cursor, controller)
    float rs = r / ${SPH.toFixed(2)};
    if (rs < 1.0) {
      float nz = sqrt(1.0 - rs * rs);
      float fr = 1.0 - nz;
      float rim = fr * fr * (0.5 + 0.5 * fr);
      vec2 hl = vUv / ${SPH.toFixed(2)} - vec2(-0.34, 0.38);
      float spec = exp(-dot(hl, hl) * 60.0) * 0.9 + exp(-dot(hl, hl) * 9.0) * 0.08;
      float edge = smoothstep(1.0, 0.94, rs);
      col = (vC.rgb * (vT.y * (0.25 + 0.75 * nz) + rim * 1.1) + vec3(spec)) * I * edge;
      alpha = (0.12 + 0.35 * rim) * edge * min(I, 1.0);
    }
    float o = max(rs - 1.0, 0.0);
    col += vC.rgb * exp(-o * 9.0) * (1.0 - r2) * 0.3 * I * step(1.0, rs);
  } else if (type < 2.5) {                            // CORE: event horizon — black, photon ring, faint lensing ring
    float rs = r / 0.7;
    float body = smoothstep(1.0, 0.9, rs);
    float q1 = (rs - 0.99) / 0.07, q2 = (rs - 1.24) / 0.06;
    float ring = exp(-q1 * q1) * vT.y;
    float lens = exp(-q2 * q2) * vT.y * 0.25;
    col = vC.rgb * (ring + lens) * I;
    alpha = body * 0.97 * min(I, 1.0);
  } else if (type < 3.5) {                            // BUBBLE: faint fresnel sphere (sculpt grab)
    float rs = r / ${SPH.toFixed(2)};
    if (rs < 1.0) {
      float nz = sqrt(1.0 - rs * rs);
      float fr = 1.0 - nz;
      col = vC.rgb * (fr * fr * fr * 0.9 + 0.025) * smoothstep(1.0, 0.96, rs) * I;
    }
  } else if (type < 4.5) {                            // DISC: accretion disc in the palm plane
    float inner = vT.y;
    float x = (r - inner) / max(1.0 - inner, 1e-3);   // 0 inner edge .. 1 outer edge
    if (x > 0.0) {
      float th = atan(vUv.y, vUv.x);
      float lr = log(max(r, 1e-3));
      highp float spin = vT.z;                       // (highp: unbounded phase)
      float arms = 0.5 + 0.5 * sin(th * 3.0 - lr * 7.5 + spin);
      arms *= arms; arms *= arms;
      float fine = 0.5 + 0.5 * sin(th * 13.0 - lr * 26.0 + spin * 1.7);
      fine *= fine;
      float prof = exp(-x * 2.6) * smoothstep(0.0, 0.07, x) * (1.0 - smoothstep(0.55, 1.0, x));
      vec3 dc = mix(uDiscIn, uDiscMid, smoothstep(0.0, 0.3, x));
      dc = mix(dc, uDiscOut, smoothstep(0.3, 1.0, x));
      dc = mix(dc, hue(th * 0.15915 + x * 0.35 - spin * 0.05) * (1.0 - 0.6 * smoothstep(0.2, 0.0, x)) + uDiscIn * smoothstep(0.15, 0.0, x), uRainbow * 0.75);
      // relativistic beaming: the side of the disc rotating toward the viewer is brighter
      vec2 tg = vec2(-vUv.y, vUv.x) / max(r, 1e-3);
      float beam = clamp(1.0 - 0.55 * dot(tg, vVD.xy), 0.4, 1.6);
      float charge = vT.w;
      float a = prof * (0.22 + 0.78 * mix(arms, 1.0, 0.2 * (1.0 - charge))) * (0.7 + 0.3 * fine) * beam;
      a += exp(-x * 30.0) * smoothstep(0.0, 0.025, x) * (0.35 + 0.5 * charge) * beam;   // hot inner rim
      col = dc * a * I;
    }
  } else if (type < 5.5) {                            // DOT: tight bright point with a small halo
    float a = exp(-r2 * 30.0) + exp(-r2 * 5.0) * 0.28;
    col = vC.rgb * a * (1.0 - r2) * I;
  } else {                                            // RING: oriented flare ring (disc burst)
    float q = (r - 0.82) / max(vT.y, 0.01);
    float a = exp(-q * q) * (1.0 - r2);
    col = vC.rgb * a * I;
  }
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const CONE_VS = /* glsl */`
attribute vec4 aApex;     // apex xyz, length
attribute vec4 aDir;      // axis xyz, mouth radius
attribute vec4 aCfg;      // intensity, scroll phase, inflow, nozzle radius
varying vec2 vUv;         // x around (0..1), y along (0 apex .. 1 mouth)
varying vec3 vW;
varying vec3 vNrm;
varying vec4 vCfg;
void main() {
  vec3 n = aDir.xyz / max(length(aDir.xyz), 1e-5);
  vec3 t = cross(n, abs(n.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0));
  t /= max(length(t), 1e-5);
  vec3 b = cross(n, t);
  float v = position.y;
  // a flared horn: narrow at the palm, opening toward the mouth
  float r = mix(aCfg.w, aDir.w, pow(v, 1.2));
  float slope = (aDir.w - aCfg.w) * 1.2 * pow(max(v, 1e-3), 0.2) / max(aApex.w, 1e-3);
  vec3 radial = t * position.x + b * position.z;
  vec3 wp = aApex.xyz + n * (v * aApex.w) + radial * r;
  vNrm = normalize(radial - n * slope);
  vW = wp;
  vUv = vec2(uv.x, v);
  vCfg = aCfg;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (aCfg.x <= 0.001) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

// mediump like the sprites; the world position (view vector) and the scroll phase (grows without bound) stay highp
const CONE_FS = /* glsl */`
precision mediump float;
uniform vec3 uFx, uHand;
varying vec2 vUv;
varying highp vec3 vW;
varying vec3 vNrm;
varying highp vec4 vCfg;
void main() {
  float I = vCfg.x, inflow = vCfg.z;
  highp float phase = vCfg.y;
  float v = vUv.y;
  vec3 V = normalize(cameraPosition - vW);
  float rim = 1.0 - abs(dot(normalize(vNrm), V));
  rim *= rim;
  // rings of suction travelling down the funnel into the palm, fine twisting flow lines, a glowing silhouette
  float rp = fract(v * 5.0 + phase);
  float ring = smoothstep(0.0, 0.06, rp) * (1.0 - smoothstep(0.06, 0.4, rp));
  float sp = fract(vUv.x * 12.0 + v * 2.6 + phase * 0.4);
  float line = 1.0 - smoothstep(0.0, 0.16, abs(sp - 0.5));
  float fade = smoothstep(0.0, 0.08, v) * (1.0 - smoothstep(0.4, 1.0, v));
  float nozzle = exp(-v * 10.0);
  float a = (ring * (0.3 + 0.7 * rim) * (0.6 + 0.6 * inflow) + line * (0.05 + 0.2 * rim) + rim * 0.38 + 0.025) * fade
          + nozzle * (0.25 + 0.6 * rim);
  vec3 c = mix(uFx, uHand, 0.2 + 0.35 * line) * a * I;
  gl_FragColor = vec4(c, 0.0);              // additive
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ------------------------------------------------------------------ geometry ---- */

function capsuleGeometry() {
  const pos = [], end = [], idx = [];
  const rings = [];
  for (let i = 0; i <= SHELL_CAP; i++) rings.push([(i / SHELL_CAP) * (Math.PI / 2), 0]);          // A cap
  for (let i = 0; i <= SHELL_CAP; i++) rings.push([Math.PI / 2 + (i / SHELL_CAP) * (Math.PI / 2), 1]); // B cap
  for (const [phi, e] of rings) {
    const y = -Math.cos(phi), rho = Math.sin(phi);
    for (let s = 0; s < SHELL_SEG; s++) {
      const a = (s / SHELL_SEG) * Math.PI * 2;
      pos.push(Math.cos(a) * rho, y, Math.sin(a) * rho);
      end.push(e);
    }
  }
  for (let r = 0; r < rings.length - 1; r++) {
    for (let s = 0; s < SHELL_SEG; s++) {
      const a = r * SHELL_SEG + s, b = r * SHELL_SEG + ((s + 1) % SHELL_SEG);
      const c = a + SHELL_SEG, d = b + SHELL_SEG;
      idx.push(a, c, b, b, c, d);
    }
  }
  return { pos: new Float32Array(pos), end: new Float32Array(end), idx };
}

function coneGeometry() {
  const SEG = 36, LEN = 14, pos = [], uv = [], idx = [];
  for (let j = 0; j <= LEN; j++) {
    const v = j / LEN;
    for (let s = 0; s <= SEG; s++) {
      const a = (s / SEG) * Math.PI * 2;
      pos.push(Math.cos(a), v, Math.sin(a));
      uv.push(s / SEG, v);
    }
  }
  for (let j = 0; j < LEN; j++) {
    for (let s = 0; s < SEG; s++) {
      const a = j * (SEG + 1) + s, b = a + 1, c = a + SEG + 1, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  return { pos: new Float32Array(pos), uv: new Float32Array(uv), idx };
}

/* ------------------------------------------------------------------ HandsView ---- */

export class HandsView {
  /** @param {object|string} theme a THEMES entry or its id */
  constructor(theme) {
    this.passthrough = false;
    this.time = 0;
    this.object = new THREE.Group();
    this.object.name = 'HandsView';

    // ---- theme colours ----
    this._col = new Float32Array(NCOL);
    this._from = new Float32Array(NCOL);
    this._to = new Float32Array(NCOL);
    this._fadeT = 1;
    const t0 = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    this.theme = t0;
    handColors(t0, this._to);
    this._col.set(this._to);
    this._discGain = discGain(t0);
    this._u = {
      hand: { value: new THREE.Vector3() }, fx: { value: new THREE.Vector3() }, discIn: { value: new THREE.Vector3() },
      discMid: { value: new THREE.Vector3() }, discOut: { value: new THREE.Vector3() }, dot: { value: new THREE.Vector3() },
      rainbow: { value: 0 }, time: { value: 0 },
    };
    this._writeColors();

    // ---- per-hand smoothed effect state ----
    this._st = [0, 1].map(() => ({
      bh: 0, vac: 0, grab: 0, pinch: 0, spin: Math.random() * 6, cone: 0, gulp: 0, cons: 0, rate: 0, grabPulse: 0,
      burst: 0, burstR: 0, bx: 0, by: 0, bz: 0, bnx: 0, bny: 0, bnz: -1, closed: 0, discR: 0,
    }));

    // ---- shell ----
    const cap = capsuleGeometry();
    const sg = new THREE.InstancedBufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(cap.pos, 3));
    sg.setAttribute('aEnd', new THREE.BufferAttribute(cap.end, 1));
    sg.setIndex(cap.idx);
    const NI = NSHELL * 2;
    this._sA = new Float32Array(NI * 4); this._sB = new Float32Array(NI * 4);
    this._sN = new Float32Array(NI * 4); this._sG = new Float32Array(NI * 4);
    this._aA = new THREE.InstancedBufferAttribute(this._sA, 4).setUsage(THREE.DynamicDrawUsage);
    this._aB = new THREE.InstancedBufferAttribute(this._sB, 4).setUsage(THREE.DynamicDrawUsage);
    this._aN = new THREE.InstancedBufferAttribute(this._sN, 4).setUsage(THREE.DynamicDrawUsage);
    this._aG = new THREE.InstancedBufferAttribute(this._sG, 4).setUsage(THREE.DynamicDrawUsage);
    sg.setAttribute('aA', this._aA); sg.setAttribute('aB', this._aB);
    sg.setAttribute('aN', this._aN); sg.setAttribute('aG', this._aG);
    sg.instanceCount = NI;
    sg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    for (let h = 0; h < 2; h++) for (let i = 0; i < NSHELL; i++) {
      const o = (h * NSHELL + i) * 4, s = SHELL[i];
      this._sG[o] = s[7]; this._sG[o + 1] = s[8]; this._sG[o + 2] = h; this._sG[o + 3] = 0;
    }
    this._hu = {
      uW0: { value: new THREE.Vector4() }, uW1: { value: new THREE.Vector4() },
      uF0: { value: new THREE.Vector4(0, 0, -1, 0) }, uF1: { value: new THREE.Vector4(0, 0, -1, 0) },
      uHand: this._u.hand, uFx: this._u.fx, uKey: { value: new THREE.Vector3().fromArray(KEY_DIR).normalize() },
      uTime: this._u.time, uRScale: { value: 1 },
    };
    this._shellDepthMat = new THREE.ShaderMaterial({
      name: 'HandShellDepth', vertexShader: SHELL_VS, fragmentShader: SHELL_DEPTH_FS, uniforms: this._hu,
      transparent: true, colorWrite: false, depthWrite: true, depthTest: true,
    });
    this._shellMat = new THREE.ShaderMaterial({
      name: 'HandShell', vertexShader: SHELL_VS, fragmentShader: SHELL_FS, uniforms: this._hu,
      transparent: true, depthWrite: false, depthTest: true, depthFunc: THREE.LessEqualDepth,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2, ...PREMULT,
    });
    this.shellDepth = new THREE.Mesh(sg, this._shellDepthMat);
    this.shellDepth.name = 'hands-shell-depth';
    this.shellDepth.frustumCulled = false;
    this.shellDepth.renderOrder = RO_SHELL_DEPTH;
    this.shell = new THREE.Mesh(sg, this._shellMat);
    this.shell.name = 'hands-shell';
    this.shell.frustumCulled = false;
    this.shell.renderOrder = RO_SHELL;

    // ---- passthrough hand occluder: same capsules, opaque depth-only, first in the opaque pass ----
    this._occMat = new THREE.ShaderMaterial({
      name: 'HandOccluder', vertexShader: SHELL_VS, fragmentShader: OCCLUDER_FS,
      uniforms: { ...this._hu, uRScale: { value: OCC_SCALE } },   // shares the hand uniforms, thinner capsules
      transparent: false, colorWrite: false, depthWrite: true, depthTest: true,
    });
    this.occluder = new THREE.Mesh(sg, this._occMat);
    this.occluder.name = 'hands-occluder';
    this.occluder.frustumCulled = false;
    this.occluder.renderOrder = RO_OCCLUDER;
    this.occluder.visible = false;

    // ---- sprites ----
    const pg = new THREE.InstancedBufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    pg.setIndex([0, 1, 2, 0, 2, 3]);
    this._pP = new Float32Array(MAX_SPRITES * 4); this._pN = new Float32Array(MAX_SPRITES * 4);
    this._pC = new Float32Array(MAX_SPRITES * 4); this._pT = new Float32Array(MAX_SPRITES * 4);
    this._apP = new THREE.InstancedBufferAttribute(this._pP, 4).setUsage(THREE.DynamicDrawUsage);
    this._apN = new THREE.InstancedBufferAttribute(this._pN, 4).setUsage(THREE.DynamicDrawUsage);
    this._apC = new THREE.InstancedBufferAttribute(this._pC, 4).setUsage(THREE.DynamicDrawUsage);
    this._apT = new THREE.InstancedBufferAttribute(this._pT, 4).setUsage(THREE.DynamicDrawUsage);
    pg.setAttribute('aP', this._apP); pg.setAttribute('aN', this._apN);
    pg.setAttribute('aC', this._apC); pg.setAttribute('aT', this._apT);
    pg.instanceCount = 0;
    pg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this._spriteGeo = pg;
    this._spriteMat = new THREE.ShaderMaterial({
      name: 'HandFx', vertexShader: SPRITE_VS, fragmentShader: SPRITE_FS,
      uniforms: { uDiscIn: this._u.discIn, uDiscMid: this._u.discMid, uDiscOut: this._u.discOut, uRainbow: this._u.rainbow },
      transparent: true, depthWrite: false, depthTest: true, ...PREMULT,
      side: THREE.DoubleSide, forceSinglePass: true,   // oriented quads (disc) face either way
    });
    this.sprites = new THREE.Mesh(pg, this._spriteMat);
    this.sprites.name = 'hands-fx';
    this.sprites.frustumCulled = false;
    this.sprites.renderOrder = RO_SPRITES;
    this._ns = 0;

    // ---- vacuum cone ----
    const cg0 = coneGeometry();
    const cg = new THREE.InstancedBufferGeometry();
    cg.setAttribute('position', new THREE.BufferAttribute(cg0.pos, 3));
    cg.setAttribute('uv', new THREE.BufferAttribute(cg0.uv, 2));
    cg.setIndex(cg0.idx);
    this._cA = new Float32Array(8); this._cD = new Float32Array(8); this._cC = new Float32Array(8);
    this._acA = new THREE.InstancedBufferAttribute(this._cA, 4).setUsage(THREE.DynamicDrawUsage);
    this._acD = new THREE.InstancedBufferAttribute(this._cD, 4).setUsage(THREE.DynamicDrawUsage);
    this._acC = new THREE.InstancedBufferAttribute(this._cC, 4).setUsage(THREE.DynamicDrawUsage);
    cg.setAttribute('aApex', this._acA); cg.setAttribute('aDir', this._acD); cg.setAttribute('aCfg', this._acC);
    cg.instanceCount = 2;
    cg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this._coneMat = new THREE.ShaderMaterial({
      name: 'HandVacuumCone', vertexShader: CONE_VS, fragmentShader: CONE_FS,
      uniforms: { uFx: this._u.fx, uHand: this._u.hand },
      transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true, ...ADDITIVE,
    });
    this.cone = new THREE.Mesh(cg, this._coneMat);
    this.cone.name = 'hands-vacuum-cone';
    this.cone.frustumCulled = false;
    this.cone.renderOrder = RO_CONE;
    this.cone.visible = false;

    // GPU warm-up: the sprite batch and the cone are first drawn empty (one clipped zero-size sprite; cones at
    // intensity 0, clipped in their vertex shader) on the landing page, so their GL buffers and vertex arrays
    // exist before the first hand effect or vacuum. Counted in real draws of the cone.
    this._warm = WARM_DRAWS;
    this.cone.onAfterRender = () => { if (this._warm > 0) this._warm--; };

    this.object.add(this.occluder, this.sprites, this.cone, this.shellDepth, this.shell);
  }

  /* ---------------------------------------------------------------- public API ---- */

  setTheme(theme) {
    const t = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    this.theme = t;
    this._from.set(this._col);
    handColors(t, this._to);
    this._discGain = discGain(t);
    this._fadeT = 0;
  }

  /** Mixed reality: the real hands are visible, so only fingertip dots and the palm effects are drawn, plus a
   *  depth-only occluder so orbs and effects behind the real hands are hidden by them. */
  setPassthrough(on) {
    this.passthrough = !!on;
  }

  /**
   * @param {number} dt
   * @param {Array} hands [HandState, HandState]
   * @param {object} sim OrbSim (reads mode, core, ballR, held, inflow, events)
   */
  update(dt, hands, sim, camera) { // eslint-disable-line no-unused-vars
    if (!(dt > 0)) dt = 0; else if (dt > 0.1) dt = 0.1;
    this.time += dt;
    this._u.time.value = this.time;
    if (this._fadeT < 1) {
      this._fadeT = Math.min(1, this._fadeT + dt / THEME_FADE);
      const e = this._fadeT * this._fadeT * (3 - 2 * this._fadeT);
      for (let i = 0; i < NCOL; i++) this._col[i] = this._from[i] + (this._to[i] - this._from[i]) * e;
      this._writeColors();
    }
    const mode = sim ? sim.mode : 'blackhole';

    // sim events this frame: explosion flares the disc, consumes make the nozzle gulp, grabs pulse the bubble
    const ev = sim && Array.isArray(sim.events) ? sim.events : null;
    if (ev) {
      for (let i = 0; i < ev.length; i++) {
        const e = ev[i], k = e && e.hand;
        if (k !== 0 && k !== 1) continue;
        const st = this._st[k];
        if (e.type === 'explode') {
          st.burst = 1; st.burstR = clamp(st.discR, 0.06, 0.3);
          if (finVec(e)) { st.bx = e.x; st.by = e.y; st.bz = e.z; }
          if (Number.isFinite(e.nx) && Number.isFinite(e.ny) && Number.isFinite(e.nz)) { st.bnx = e.nx; st.bny = e.ny; st.bnz = e.nz; }
        } else if (e.type === 'consume') st.cons += e.special ? 2 : 1;
        else if (e.type === 'grab') st.grabPulse = 1;
      }
    }

    this._ns = 0;
    let coneOn = false, shellOn = false, occOn = false;
    for (let k = 0; k < 2; k++) {
      const hs = hands && hands[k];
      const st = this._st[k];
      const ok = this._updateHand(k, hs, st, sim, mode, dt);
      if (ok & 1) shellOn = true;
      if (ok & 2) coneOn = true;
      if (ok & 4) occOn = true;
    }
    this._aA.needsUpdate = true; this._aB.needsUpdate = true; this._aN.needsUpdate = true;
    this.shell.visible = this.shellDepth.visible = shellOn;
    this.occluder.visible = occOn;
    const warm = this._warm > 0;
    this.cone.visible = coneOn || warm;          // (warm-up: both cones at intensity 0, clipped)
    if (coneOn || warm) { this._acA.needsUpdate = true; this._acD.needsUpdate = true; this._acC.needsUpdate = true; }
    let ns = this._ns;
    if (ns === 0 && warm) {                      // warm-up: one zero-size, zero-intensity sprite (clipped)
      this._pP.fill(0, 0, 4); this._pC.fill(0, 0, 4); this._pN.fill(0, 0, 4); this._pT.fill(0, 0, 4);
      ns = 1;
    }
    this._spriteGeo.instanceCount = ns;
    this.sprites.visible = ns > 0;
    if (ns > 0) {
      this._apP.needsUpdate = true; this._apN.needsUpdate = true; this._apC.needsUpdate = true; this._apT.needsUpdate = true;
    }
  }

  dispose() {
    this.shell.geometry.dispose(); this.sprites.geometry.dispose(); this.cone.geometry.dispose();
    this._shellMat.dispose(); this._shellDepthMat.dispose(); this._spriteMat.dispose(); this._coneMat.dispose();
    this._occMat.dispose();
  }

  /* ---------------------------------------------------------------- internals ---- */

  /** Returns bit 1 = shell drawn for this hand, bit 2 = cone drawn, bit 4 = occluder drawn (passthrough). */
  _updateHand(k, hs, st, sim, mode, dt) {
    const W = k === 0 ? this._hu.uW0.value : this._hu.uW1.value;
    const F = k === 0 ? this._hu.uF0.value : this._hu.uF1.value;
    let pres = hs ? clamp(fin(hs.presence, 0), 0, 1) : 0;
    const src = hs ? hs.source : 'none';
    const palm = hs && hs.palm, nrm = hs && hs.normal;
    if (!finVec(palm) || !finVec(nrm)) pres = 0;
    const strength = hs ? clamp(fin(hs.strength, 0), 0, 1) : 0;
    const hold = !!(hs && hs.hold);
    const held = sim && sim.held ? fin(sim.held[k], 0) : 0;
    const heldF = clamp(held / HELD_FULL, 0, 1);
    const ballR = sim && sim.ballR ? clamp(fin(sim.ballR[k], 0), 0, 0.5) : 0;
    const inflow = sim && sim.inflow ? clamp(fin(sim.inflow[k], 0), 0, 1) : 0;
    let core = sim && sim.core ? sim.core[k] : null;
    if (!finVec(core)) core = null;

    // ---- smoothed effect intensities ----
    const live = pres > PRESENCE_MIN;
    st.bh = approach(st.bh, live && mode === 'blackhole' ? strength : 0, BH_FADE_IN, BH_FADE_OUT, dt);
    st.vac = approach(st.vac, live && mode === 'vacuum' && hold ? Math.max(strength, 0.35) : 0, 12, 7, dt);
    st.grab = approach(st.grab, live && mode === 'sculpt' && hold ? 1 : 0, 14, 8, dt);
    st.pinch = approach(st.pinch, live && mode === 'sculpt' && hs.pinch && !hold ? 1 : 0, 20, 10, dt);
    st.closed = approach(st.closed, live ? 1 - clamp(fin(hs.openness, 1), 0, 1) : 0, 20, 20, dt);
    st.spin += dt * (SPIN0 + SPIN_S * st.bh + SPIN_H * heldF * st.bh);
    st.cone += dt * (1.2 + 3.8 * inflow + 1.5 * st.vac);
    // vacuum gulp: the consume rate (1/s, leaky count: each consume adds 1/window) drives a smoothed 0..1 level,
    // so a stream of pops glows steadily instead of flickering at 5-15 Hz
    st.rate = st.rate * Math.exp(-dt / GULP_RATE_TAU) + st.cons / GULP_RATE_TAU;
    st.cons = 0;
    st.gulp += (clamp(st.rate / GULP_FULL, 0, 1) - st.gulp) * (1 - Math.exp(-dt / GULP_TAU));
    st.grabPulse = Math.max(0, st.grabPulse - dt * 4);
    st.burst = Math.max(0, st.burst - dt / BURST_T);
    if (st.spin > 1e4) st.spin -= 1e4;
    if (st.cone > 1e4) st.cone -= 1e4;

    const fx = this._u.fx.value, dc = this._u.dot.value;
    const charge = Math.max(st.bh * (0.45 + 0.55 * heldF), st.vac * 0.7, st.grab * 0.35);

    // ---- shell (VR: glass) / occluder (passthrough: depth only, only while solidly tracked) ----
    let bits = 0;
    const isHand = src === 'hand' || src === 'synthetic';
    const draw = isHand && live && (!this.passthrough || pres >= OCC_PRESENCE) && this._writeShell(k, hs);
    if (!draw) this._hideShell(k);
    W.w = draw ? pres : 0;
    F.w = charge;
    if (draw) bits |= this.passthrough ? 4 : 1;

    if (!live && st.burst <= 0) return bits;
    const nx = live ? nrm.x : 0, ny = live ? nrm.y : 0, nz = live ? nrm.z : -1;

    // ---- black hole: glow, event horizon, accretion disc ----
    if (st.bh > 0.003 && core && live) {
      const s = st.bh;
      const discR = ballR * DISC_K + DISC_PAD;
      st.discR = discR;
      const inner = (ballR * DISC_INNER + DISC_INNER_PAD) / discR;
      // soft glow around the ball (cropped quad: the same falloff on 56 % of the pixels)
      this._sprite(core.x, core.y, core.z, discR * BH_GLOW * BH_GLOW_CROP, 0, 0, 0, 0, fx.x, fx.y, fx.z,
        s * (0.07 + 0.16 * heldF), T_GLOW, BH_GLOW_K, BH_GLOW_CROP, BH_GLOW_EDGE);
      const rc = (CORE_MIN + CORE_K * ballR) * (0.55 + 0.45 * s);
      this._sprite(core.x, core.y, core.z, rc / 0.7, 0, 0, 0, 0, fx.x, fx.y, fx.z, s, T_CORE, 0.9 + 0.8 * heldF, 0, 0);
      this._sprite(core.x, core.y, core.z, discR, nx, ny, nz, 1, 1, 1, 1, s * (0.42 + 0.5 * heldF) * this._discGain, T_DISC, inner, st.spin, heldF);
    }
    if (st.burst > 0 && st.burstR > 0) {
      // after a snap the disc flings outward and fades, led by a thin bright ring (FX adds shockwave + sparks)
      const u = 1 - st.burst, e = 1 - (1 - u) * (1 - u);
      const R = st.burstR * (1 + 0.6 * e);
      this._sprite(st.bx, st.by, st.bz, R, st.bnx, st.bny, st.bnz, 1, 1, 1, 1, st.burst * st.burst * 0.9 * this._discGain,
        T_DISC, 0.35 + 0.35 * e, st.spin, 1);
      this._sprite(st.bx, st.by, st.bz, R * (1.05 + 0.5 * e), st.bnx, st.bny, st.bnz, 1, fx.x, fx.y, fx.z, st.burst * 1.1,
        T_RING, 0.025 + 0.02 * e, 0, 0);
    }
    if (!live) return bits;

    // ---- vacuum: nozzle glow + suction cone ----
    if (st.vac > 0.003) {
      const ax = palm.x + nx * CONE_OFF, ay = palm.y + ny * CONE_OFF, az = palm.z + nz * CONE_OFF;
      const I = st.vac * (0.75 + 0.35 * st.gulp);
      const o = k * 4;
      this._cA[o] = ax; this._cA[o + 1] = ay; this._cA[o + 2] = az; this._cA[o + 3] = CONE_LEN * (0.55 + 0.45 * st.vac);
      this._cD[o] = nx; this._cD[o + 1] = ny; this._cD[o + 2] = nz; this._cD[o + 3] = CONE_MOUTH * (0.6 + 0.4 * st.vac);
      this._cC[o] = I; this._cC[o + 1] = st.cone; this._cC[o + 2] = inflow; this._cC[o + 3] = CONE_NOZZLE;
      bits |= 2;
      this._sprite(ax, ay, az, 0.045 + 0.015 * st.gulp, 0, 0, 0, 0, fx.x, fx.y, fx.z, st.vac * (0.3 + 0.45 * inflow + 0.3 * st.gulp), T_GLOW, 4, 0, 0);
    } else this._cC[k * 4] = 0;

    // ---- sculpt: grab bubble at the grip, bright pinch point ----
    if (st.grab > 0.003) {
      const gx = palm.x + nx * GRIP_OFF, gy = palm.y + ny * GRIP_OFF, gz = palm.z + nz * GRIP_OFF;
      const rr = GRIP_R * (0.9 + 0.1 * st.grab + 0.12 * st.grabPulse);
      this._sprite(gx, gy, gz, rr / SPH, 0, 0, 0, 0, fx.x, fx.y, fx.z, st.grab * (0.6 + 0.8 * st.grabPulse), T_BUBBLE, 0, 0, 0);
      this._sprite(gx, gy, gz, 0.03, 0, 0, 0, 0, fx.x, fx.y, fx.z, st.grab * 0.22, T_GLOW, 3, 0, 0);
    }
    if (st.pinch > 0.003 && finVec(hs.pinchPos)) {
      const p = hs.pinchPos;
      this._sprite(p.x, p.y, p.z, 0.028, 0, 0, 0, 0, fx.x, fx.y, fx.z, st.pinch * 0.35 * pres, T_GLOW, 5, 0, 0);
      this._sprite(p.x, p.y, p.z, 0.018, 0, 0, 0, 0, dc.x, dc.y, dc.z, st.pinch * 2.0 * pres, T_DOT,
        this.passthrough ? TIP_PULL_PT : 0, 0, 0);
    }

    // ---- cursor ball (mouse) / controller sphere ----
    if (src === 'mouse' || src === 'controller') {
      const base = src === 'mouse' ? CURSOR_R : CONTROLLER_R;
      // the ball contracts as the hand closes; in Black Hole it gives way to the black hole forming in front of it
      const r = base * (1 - 0.22 * st.closed) * (1 - 0.55 * st.bh);
      const cr = dc.x + (fx.x - dc.x) * st.closed, cg = dc.y + (fx.y - dc.y) * st.closed, cb = dc.z + (fx.z - dc.z) * st.closed;
      const I = pres * (0.75 + 0.5 * st.closed) * (1 - 0.35 * st.bh);
      this._sprite(palm.x, palm.y, palm.z, r * 2.2, 0, 0, 0, 0, cr, cg, cb, I * 0.22, T_GLOW, 3, 0, 0);
      this._sprite(palm.x, palm.y, palm.z, r / SPH, 0, 0, 0, 0, cr, cg, cb, I, T_BALL, 0.08 + 0.25 * st.closed, 0, 0);
    } else if (isHand) {
      // fingertip dots: a soft sparkle on the glass hand, the whole hand in passthrough
      const j = hs.joints;
      const I = (this.passthrough ? TIP_DOT_PT : TIP_DOT_VR * (1 + 0.8 * charge)) * pres;
      const sz = this.passthrough ? 0.0105 : 0.009;
      const pull = this.passthrough ? TIP_PULL_PT : 0;      // in front of the hand occluder
      if (j && j.length >= 75) {
        for (let t = 4; t <= 24; t += 5) {
          const o = t * 3;
          const x = j[o], y = j[o + 1], z = j[o + 2];
          if (x === x && y === y && z === z) this._sprite(x, y, z, sz, 0, 0, 0, 0, dc.x, dc.y, dc.z, I, T_DOT, pull, 0, 0);
        }
      }
    }
    return bits;
  }

  /** Write hand k's capsules (NSHELL) from its joints. Returns false (and draws nothing) on bad data. */
  _writeShell(k, hs) {
    const j = hs.joints, rad = hs.radii;
    if (!j || j.length < 75) return false;
    for (let i = 0; i < 75; i++) { const v = j[i]; if (v !== v || v > 1e4 || v < -1e4) return false; }
    // hand scale from wrist -> middle knuckle (0.095 m on an average adult hand)
    const sx = j[33] - j[0], sy = j[34] - j[1], sz = j[35] - j[2];
    const hsz = Math.sqrt(sx * sx + sy * sy + sz * sz);
    if (!(hsz > 0.03 && hsz < 0.3)) return false;
    const sc = hsz / 0.095;
    // forward (wrist -> middle knuckle) and palm normal
    let fx = sx / hsz, fy = sy / hsz, fz = sz / hsz;
    const f = hs.forward;
    if (finVec(f)) { const l = Math.hypot(f.x, f.y, f.z); if (l > 0.5) { fx = f.x / l; fy = f.y / l; fz = f.z / l; } }
    let nx = hs.normal.x, ny = hs.normal.y, nz = hs.normal.z;
    const nl = Math.hypot(nx, ny, nz);
    if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = -1; nz = 0; }
    const W = k === 0 ? this._hu.uW0.value : this._hu.uW1.value;
    const F = k === 0 ? this._hu.uF0.value : this._hu.uF1.value;
    W.set(j[0], j[1], j[2], W.w);
    F.set(fx, fy, fz, F.w);
    const A = this._sA, B = this._sB, N = this._sN;
    for (let i = 0; i < NSHELL; i++) {
      const s = SHELL[i], o = (k * NSHELL + i) * 4;
      const ja = s[0] * 3;
      A[o] = j[ja]; A[o + 1] = j[ja + 1]; A[o + 2] = j[ja + 2];
      if (s[1] >= 0) { const jb = s[1] * 3; B[o] = j[jb]; B[o + 1] = j[jb + 1]; B[o + 2] = j[jb + 2]; }
      else { const L = FOREARM_LEN * sc; B[o] = j[0] - fx * L; B[o + 1] = j[1] - fy * L; B[o + 2] = j[2] - fz * L; }
      A[o + 3] = this._radius(rad, s[2], s[3], sc);
      B[o + 3] = this._radius(rad, s[4], s[5], sc);
      N[o] = nx; N[o + 1] = ny; N[o + 2] = nz; N[o + 3] = s[6];
    }
    return true;
  }

  _radius(rad, ji, scale, sc) {
    let r;
    if (ji < 0) r = scale * sc;
    else {
      r = rad && rad.length > ji ? rad[ji] : 0;
      if (!(r > 0.002 && r < 0.05)) r = 0.009 * sc;     // missing / garbage radius: a plausible default
      r *= scale;
    }
    return clamp(r, R_MIN, R_MAX);
  }

  _hideShell(k) {
    const A = this._sA, B = this._sB;
    for (let i = 0; i < NSHELL; i++) { const o = (k * NSHELL + i) * 4; A[o + 3] = 0; B[o + 3] = 0; }
  }

  _sprite(x, y, z, size, nx, ny, nz, oriented, r, g, b, inten, type, p1, p2, p3) {
    if (this._ns >= MAX_SPRITES || !(size > 0) || !(inten > 0.0005)) return;
    if (x !== x || y !== y || z !== z) return;
    const o = this._ns * 4;
    const P = this._pP, N = this._pN, C = this._pC, T = this._pT;
    P[o] = x; P[o + 1] = y; P[o + 2] = z; P[o + 3] = size;
    N[o] = nx; N[o + 1] = ny; N[o + 2] = nz; N[o + 3] = oriented;
    C[o] = r; C[o + 1] = g; C[o + 2] = b; C[o + 3] = inten;
    T[o] = type; T[o + 1] = p1; T[o + 2] = p2; T[o + 3] = p3;
    this._ns++;
  }

  _writeColors() {
    const c = this._col, u = this._u;
    u.hand.value.set(c[0], c[1], c[2]);
    u.fx.value.set(c[3], c[4], c[5]);
    u.discIn.value.set(c[6], c[7], c[8]);
    u.discMid.value.set(c[9], c[10], c[11]);
    u.discOut.value.set(c[12], c[13], c[14]);
    u.dot.value.set(c[15], c[16], c[17]);
    u.rainbow.value = c[18];
  }
}
