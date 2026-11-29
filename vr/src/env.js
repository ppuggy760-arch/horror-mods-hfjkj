// env.js — ORBHOLE world: deep-space sky, floor platform + outer grid, stars + dust motes, and the glass box
// with impact ripples.
//
//   const env = new Environment(theme); scene.add(env.object);
//   env.update(dt, { sim, hands, head });   // once per frame (reads sim.box, centroid, cores; hands' strength)
//   env.setTheme(theme);                    // 0.8 s crossfade of every theme colour (uniforms only, no rebake)
//   env.setPassthrough(bool);               // MR: hide sky / floor / stars / motes, keep a lighter glass box
//   env.ripple(x, y, z, speed);             // an orb hit the glass here: expanding ring of light on the glass
//
// Draw calls: sky (1), floor + grid (1), stars + motes (1 Points), glass (1), ripples (1, only while alive).
// Cost notes (Quest 2): the player stands INSIDE the convex glass box, so every view ray crosses exactly one
// glass face: the glass is a single full-screen layer (overdraw 1), shaded by one cheap ALU-only shader.
// The sky is one texture fetch, drawn after the floor at the far plane (early-z rejects the floor half).
// Ripples are small additive decals on the glass, not a loop in the full-screen shader.
// The sky texture is baked off the main thread (sky-bake.js in a module Worker; if no Worker can run, on the main
// thread a few ms per frame) and fades in when done, so there is no hitch, in XR either. Fog is computed inside
// these shaders (nothing here relies on scene.fog).

import * as THREE from 'three';
import { THEMES, themeById, hexToLinear, BOX_W, BOX_H, BOX_D } from './config.js';
import { SkyBaker, GALAXY_N, mulberry32, norm3 } from './sky-bake.js';

/* ---- tunables: sky ---- */
const SKY_R = 80;                 // m (drawn at the far plane anyway: never clipped, never in front)
const SKY_TEX_W = 1024, SKY_TEX_H = 512;   // nebula texture (R = nebula 1, G = nebula 2, B = star haze)
const SKY_SEED = 7;
const BAKE_MS = 3.0;              // main-thread fallback only: CPU ms per frame spent baking the sky until done
const SKY_FADE_IN = 1.6;          // s fade-in of the nebula once baked
const NEB1_GAIN = 0.75, NEB2_GAIN = 0.55, HAZE_GAIN = 0.16;
// (the galactic band's orientation, GALAXY_N, lives in sky-bake.js: the stars follow the baked band)

/* ---- tunables: stars + motes ---- */
const STAR_COUNT = 2400;
const STAR_DIST = 50;             // m, drawn around the eye (at infinity) and pushed to the far plane
const STAR_GLINT_FRAC = 0.035;    // bright stars with tiny cross glints
const STAR_MIN_PX = 2.0;          // never smaller than this (sub-pixel stars shimmer in VR): dim instead
const MOTE_COUNT = 350;
const MOTE_VOL = [7.0, 3.4, 7.0]; // m, the drifting volume (centred on the box, wraps around)
const MOTE_FLOW = [0.012, 0.006, -0.009];  // m/s slow global drift
const MOTE_NEAR0 = 0.22, MOTE_NEAR1 = 0.7; // m from the eye: motes fade out up close (no floaters in your face)

/* ---- tunables: floor ---- */
const FLOOR_R = 40;               // m outer grid disc
const PLATFORM_R = 1.2;           // m platform radius (inside the 2.6 m box footprint)
const GRID_MAJOR = BOX_W / 2;     // m: major lines land exactly on the glass walls
const GRID_MINOR = GRID_MAJOR / 4;
const GRID_FADE = 0.3;            // 1/m distance fade of the grid
const FOG_DENSITY = 0.004;        // 1/m² (exp2 fog toward the horizon colour)
const SHADOW_STRENGTH = 0.55;
const PLATFORM_REACH = 0.35;      // m past the platform rim where its glow ends (the shader skips it beyond)
const GAUSS_CUT = 6.0;            // floor light / shadow gaussians are skipped where exp(-x) < exp(-GAUSS_CUT)
// The disc is a fan of 40 m triangles. A vertex exactly in the eye's plane (view-space z = 0, so clip w = 0) is
// mis-clipped by software rasterisers (SwiftShader: the floor then draws as flat fog over everything), and
// emulators start the head at round poses like (0, 1.6, 0) facing -Z, right above the fan centre with rim vertices
// on the x axis. So the fan centre sits a few mm off the origin and the rim is turned half a segment off the axes.
const FLOOR_SEGS = 96;
const FLOOR_FAN_OFFSET = [0.0137, -0.0119];  // m (x, z): harmless, the shader works in world space

/* ---- tunables: glass box ---- */
const FLOOR_LIFT = 0.004;         // m the glass floor face sits above the floor (no z-fight)
const EDGE_W = 0.0018;            // m half-width of the bright edge line
const EDGE_GLOW_K = 70;           // 1/m soft glow falloff beside the edge
const EDGE_HAZE_K = 9;            // 1/m wide faint haze
const GLASS_ALPHA0 = 0.012, GLASS_ALPHA_F = 0.085;   // absorption: base + fresnel (premultiplied alpha)
const GLASS_SHEEN = 0.2;          // fresnel tint
const BLOB_REFL = 0.025, BLOB_REFL_F = 0.2;          // fake reflection of the glowing blob in each face
const REFL_CUT_B = 4.5, REFL_CUT_L = 4.75;           // reflections end this many angular radii from their centre
const RIPPLE_MAX = 12;
const RIPPLE_LIFE0 = 0.55, RIPPLE_LIFE1 = 0.3;       // s: life = LIFE0 + LIFE1 * strength
const RIPPLE_R0 = 0.07, RIPPLE_R1 = 0.18;            // m: max radius = R0 + R1 * strength
const RIPPLE_MERGE_D = 0.06, RIPPLE_MERGE_T = 0.07;  // a hit this close to a fresh ripple boosts it instead
const WARM_DRAWS = 3;             // first draws: the ripple batch is drawn (empty) so its GL state exists up front

/* ---- tunables: theme ---- */
const THEME_FADE = 0.8;           // s
const PT_GLASS = 1;               // passthrough uniform target

/* ---- render order (transparent pass): stars/motes, then the glass, then its ripples, then everything else
   (orb halos 20, hand effects 30+). Opaque: floor then sky last so early-z rejects hidden sky pixels. ---- */
const RO_POINTS = -20, RO_GLASS = -10, RO_RIPPLE = -9, RO_FLOOR = 90, RO_SKY = 100;

/* ------------------------------------------------------------------ helpers ---- */

// Blend states. Both are correct over a passthrough camera feed (the XR compositor treats the layer as
// premultiplied: out = rgb + room * (1 - alpha)):
//   PREMULT  — rgb is light added, alpha is how much of what is behind gets absorbed (glass, dark cores);
//   ADDITIVE — pure light: rgb added, framebuffer alpha untouched (THREE.AdditiveBlending would write alpha).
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
const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mul3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/* ------------------------------------------------------------------ theme colours ---- */

// Every theme-driven colour (linear RGB) the environment uses, in one flat array so a crossfade is one lerp.
const SLOT = { zenith: 0, horizon: 1, fog: 2, neb1: 3, neb2: 4, haze: 5, star: 6, edge: 7, sheen: 8, blob: 9, fx: 10,
  base: 11, mote: 12, ring: 13, glow: 14 };
const NSLOT = 15;

function themeColors(theme, out) {
  const sky = theme.sky || {};
  const top = hexToLinear(sky.top || '#03030c'), bot = hexToLinear(sky.bottom || '#0a0f2e');
  const n1 = hexToLinear(sky.neb1 || '#3a2bff'), n2 = hexToLinear(sky.neb2 || '#ff2fd0');
  const fl = hexToLinear(theme.floor || '#3de8ff');
  const b0 = hexToLinear((theme.base && theme.base[0]) || '#ffffff');
  const set = (k, c) => { out[k * 3] = c[0]; out[k * 3 + 1] = c[1]; out[k * 3 + 2] = c[2]; };
  set(SLOT.zenith, mul3(top, 0.9));
  set(SLOT.horizon, add3(mul3(bot, 1.25), mul3(n1, 0.012)));
  set(SLOT.fog, add3(mul3(bot, 1.25), mul3(n1, 0.012)));   // = horizon: the floor dissolves into the sky
  set(SLOT.neb1, mul3(n1, NEB1_GAIN));
  set(SLOT.neb2, mul3(n2, NEB2_GAIN));
  set(SLOT.haze, mul3(mix3([1, 1, 1], n1, 0.35), HAZE_GAIN));
  set(SLOT.star, mix3([1, 1, 1], n2, 0.1));
  set(SLOT.edge, fl);
  set(SLOT.sheen, mix3(fl, n1, 0.35));
  set(SLOT.blob, mul3(b0, theme.rainbow ? 0.7 : 1));
  set(SLOT.fx, mix3(b0, [1, 1, 1], 0.25));
  set(SLOT.base, add3(mul3(bot, 0.22), mul3(fl, 0.0025)));
  set(SLOT.mote, mix3(fl, [1, 1, 1], 0.55));
  set(SLOT.ring, fl);
  set(SLOT.glow, add3(mul3(n1, 0.045), mul3(mix3(n2, fl, 0.5), 0.012)));   // horizon haze (sky + floor fog)
  return out;
}

/* ------------------------------------------------------------------ shaders ---- */

const SKY_VS = /* glsl */`
varying vec2 vUv;
varying float vY;
void main() {
  vUv = uv;
  vY = normalize(position).y;
  // centred on the eye (per eye in XR: cameraPosition is set per view) and pinned to the far plane
  vec4 p = projectionMatrix * viewMatrix * vec4(position + cameraPosition, 1.0);
  p.z = p.w * 0.99999;
  gl_Position = p;
}`;

const SKY_FS = /* glsl */`
uniform sampler2D uTex;
uniform vec3 uZenith, uHorizon, uFog, uNeb1, uNeb2, uHaze, uGlow;
uniform float uNeb;        // nebula fade-in (0 until baked)
varying vec2 vUv;
varying float vY;
void main() {
  vec3 t = texture2D(uTex, vUv).rgb;
  float h = clamp(vY, -1.0, 1.0);
  vec3 c = mix(uHorizon, uZenith, smoothstep(0.0, 0.55, h));
  c = mix(uFog, c, smoothstep(-0.03, 0.025, h));                  // below the horizon: fog (floor edge)
  c += (t.r * uNeb1 + t.g * uNeb2 + t.b * uHaze) * uNeb;
  c += uGlow * exp(-abs(h) * 9.0);                                // luminous horizon haze (matches the floor fog)
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const POINTS_VS = /* glsl */`
attribute vec4 aCfg;     // x kind (0 star, 1 mote), y size (stars px @1080 / motes m), z intensity, w seed
attribute vec3 aCol;
uniform float uTime, uPxH, uMotes;
uniform vec3 uVol, uVolC, uFlow;
uniform vec3 uStarTint, uMoteCol;
varying vec3 vCol;
varying float vGlint;
varying float vSoft;
void main() {
  float seed = aCfg.w;
  if (aCfg.x < 0.5) {
    // star at infinity
    vec4 p = projectionMatrix * viewMatrix * vec4(cameraPosition + position * ${STAR_DIST.toFixed(1)}, 1.0);
    p.z = p.w * 0.99998;
    gl_Position = p;
    float px = aCfg.y * uPxH;
    float tw = 0.88 + 0.12 * sin(uTime * (0.9 + 2.3 * seed) + seed * 61.0);
    float inten = aCfg.z * tw;
    float sz = max(px, ${STAR_MIN_PX.toFixed(2)});
    inten *= clamp(px / sz, 0.35, 1.0);                  // enlarged to the minimum size: dimmer instead
    float hor = smoothstep(-0.02, 0.09, position.y);     // horizon haze
    vGlint = step(2.2, aCfg.z);
    gl_PointSize = sz * (1.0 + 2.2 * vGlint);
    vCol = aCol * uStarTint * inten * hor;
    vSoft = 0.0;
  } else {
    // dust mote drifting in a wrapping volume around the box
    vec3 q = position * uVol + uFlow * uTime;
    q += vec3(sin(uTime * (0.11 + 0.07 * seed) + seed * 17.0), sin(uTime * (0.09 + 0.05 * seed) + seed * 29.0),
              sin(uTime * (0.10 + 0.06 * seed) + seed * 41.0)) * 0.12;
    vec3 f = fract(q / uVol);
    vec3 wp = (f - 0.5) * uVol + uVolC;
    vec3 e = min(f, 1.0 - f);
    float edge = smoothstep(0.0, 0.08, min(e.x, min(e.y, e.z)));   // no pop when a mote wraps
    vec4 mv = viewMatrix * vec4(wp, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.05);
    float near = smoothstep(${MOTE_NEAR0.toFixed(2)}, ${MOTE_NEAR1.toFixed(2)}, length(wp - cameraPosition));
    float far = exp(-dist * 0.16);
    float px = aCfg.y * projectionMatrix[1][1] * uPxH * 540.0 / dist;
    float sz = clamp(px, 1.5, 9.0);
    float inten = aCfg.z * edge * near * far * uMotes * min(1.0, (px * px) / (sz * sz) + 0.25);
    inten *= 0.7 + 0.3 * sin(uTime * (0.5 + seed) + seed * 9.0);
    gl_PointSize = sz;
    vCol = uMoteCol * inten;
    vGlint = 0.0;
    vSoft = 1.0;
  }
}`;

// Additive layers (stars + motes, ripples) shade at mediump (fp16 on Quest); the statement follows three's highp
// prefix, so tone mapping and colour-space helpers stay highp. Floor, glass and sky stay highp.
const POINTS_FS = /* glsl */`
precision mediump float;
varying vec3 vCol;
varying float vGlint;
varying float vSoft;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(q, q);
  if (r2 > 1.0) discard;
  float a;
  if (vSoft > 0.5) {
    a = exp(-r2 * 4.0) * (1.0 - r2);
  } else if (vGlint > 0.5) {
    // bright star: tight core + faint cross glint
    vec2 aq = abs(q);
    float core = exp(-r2 * 26.0);
    float spike = exp(-aq.x * 22.0) * (1.0 - aq.y) + exp(-aq.y * 22.0) * (1.0 - aq.x);
    a = core * 1.6 + spike * 0.32 + exp(-r2 * 7.0) * 0.18;
  } else {
    a = (1.0 - r2) * (1.0 - r2) * 1.6;               // flat-ish: a 2 px star still lands on its pixels
  }
  gl_FragColor = vec4(vCol * a, 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const FLOOR_VS = /* glsl */`
varying vec3 vW;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FLOOR_FS = /* glsl */`
uniform vec4 uBox;          // centre x, z, cos(yaw), sin(yaw)
uniform vec3 uHalf;
uniform vec3 uBase, uFog, uHorizon, uRing, uBlobCol, uFx, uGlow;
uniform vec4 uBlob;         // centroid x, z, radius, height above the floor
uniform vec4 uL0, uL1;      // hand light pools: x, z, intensity, height
varying vec3 vW;

// fw = fwidth(p), taken by the caller (outside any branch)
float gridLine(vec2 p, vec2 fw, float cell, float w) {
  vec2 g = abs(fract(p / cell + 0.5) - 0.5) * cell;     // metres to the nearest line, per axis
  vec2 l = (1.0 - smoothstep(vec2(w), vec2(w) + fw * 1.25, g)) * min(vec2(1.0), vec2(w) * 2.2 / fw);
  return max(l.x, l.y);
}

void main() {
  vec2 d = vW.xz - uBox.xy;
  vec2 l = vec2(uBox.z * d.x - uBox.w * d.y, uBox.w * d.x + uBox.z * d.y);   // box-local floor coords
  float r = length(l);
  vec2 a = abs(l);
  vec2 o = vec2(max(a.x, a.y), min(a.x, a.y));       // fold into the first octant
  float sp = min(o.y, abs(o.x - o.y) * 0.70711);     // distance to a platform spoke (0° or 45°)
  // screen-space derivatives first, unconditionally: the branches below (coherent regions on screen: outside the
  // box, near the platform, under the blob / hand lights) contain none, so they skip the work where it adds nothing
  vec2 fwl = max(fwidth(l), vec2(1e-5));
  float fwr = max(fwidth(r), 1e-5);
  float fws = max(fwidth(sp), 1e-5);
  vec3 V = cameraPosition - vW;
  float dist = length(V);
  float vy = V.y / max(dist, 1e-4);

  vec3 c = uBase;
  // glossy: the floor reflects the horizon glow at grazing angles
  float fr = 1.0 - clamp(vy, 0.0, 1.0);
  float fr2 = fr * fr;
  c += uHorizon * (fr2 * fr2 * fr * 0.9);

  // outer grid (box aligned; major lines land on the glass walls), only outside the box footprint
  vec2 inBox = uHalf.xz - abs(l);
  if (min(inBox.x, inBox.y) < 0.0) {
    float gfade = exp(-max(dist - 1.5, 0.0) * ${GRID_FADE.toFixed(3)});
    float major = gridLine(l, fwl, ${GRID_MAJOR.toFixed(4)}, 0.0045);
    float minor = gridLine(l, fwl, ${GRID_MINOR.toFixed(4)}, 0.0018);
    c += uRing * (major * 0.2 + minor * 0.045 * gfade) * gfade;
  }

  // platform: two faint rings, 8 hairline spokes (by folding, no atan), a thin glowing rim (+ its soft glow, which
  // is below 1/255 beyond the branch radius)
  if (r < ${(PLATFORM_R + PLATFORM_REACH).toFixed(3)}) {
    float plat = 1.0 - smoothstep(${PLATFORM_R.toFixed(3)} - 0.004, ${PLATFORM_R.toFixed(3)} + 0.004, r);
    float rg = abs(fract(r / 0.4 + 0.5) - 0.5) * 0.4;
    float rings = (1.0 - smoothstep(0.0011, 0.0011 + fwr * 1.25, rg)) * min(1.0, 0.0026 / fwr) * smoothstep(0.2, 0.35, r);
    float spokes = (1.0 - smoothstep(0.0008, 0.0008 + fws * 1.25, sp)) * min(1.0, 0.002 / fws) * smoothstep(0.25, 0.6, r);
    c += uRing * (rings * 0.07 + spokes * 0.025 + 0.004 * (1.0 - r / ${PLATFORM_R.toFixed(3)})) * plat;
    float rimD = abs(r - ${PLATFORM_R.toFixed(3)});
    float rim = (1.0 - smoothstep(0.0022, 0.0022 + fwr * 1.3, rimD)) * min(1.0, 0.0045 / fwr);
    c += uRing * (rim * 0.45 + exp(-rimD * 45.0) * 0.05 + exp(-rimD * 10.0) * 0.01);
  }

  // blob: soft contact shadow under the centroid, ringed by the light its glow throws down (both gaussians are
  // below 1/255 past GAUSS_CUT: skipped there)
  vec2 bd = vW.xz - uBlob.xy;
  float b2 = dot(bd, bd);
  float sig = uBlob.z * 1.25 + 0.04 + 0.06 * uBlob.w;
  float sig2 = 0.35 + 0.45 * uBlob.w;
  if (b2 < ${GAUSS_CUT.toFixed(2)} * max(sig * sig, sig2 * sig2)) {
    float sh = exp(-b2 / (sig * sig));
    c *= 1.0 - ${SHADOW_STRENGTH.toFixed(2)} * sh;
    c += uBlobCol * (exp(-b2 / (sig2 * sig2)) * (0.05 / (1.0 + uBlob.w)) * (1.0 - 0.7 * sh));
  }

  // coloured light pools under active hand cores (uniform test: off when the hand effect is off)
  vec2 h0 = vW.xz - uL0.xy, h1 = vW.xz - uL1.xy;
  float s0 = 0.12 + 0.22 * uL0.w, s1 = 0.12 + 0.22 * uL1.w;
  float q0 = dot(h0, h0) / (s0 * s0), q1 = dot(h1, h1) / (s1 * s1);
  if (uL0.z > 0.0 && q0 < ${GAUSS_CUT.toFixed(2)}) c += uFx * (uL0.z * exp(-q0) / (1.0 + 2.5 * uL0.w) * 0.22);
  if (uL1.z > 0.0 && q1 < ${GAUSS_CUT.toFixed(2)}) c += uFx * (uL1.z * exp(-q1) / (1.0 + 2.5 * uL1.w) * 0.22);

  // fog into the horizon colour (matches the sky below the horizon: the disc edge never shows)
  float fog = 1.0 - exp(-dist * dist * ${FOG_DENSITY.toFixed(5)});
  c = mix(c, uFog + uGlow * exp(-vy * 9.0), fog);
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const GLASS_VS = /* glsl */`
attribute vec3 aNormal;       // inward face normal (box-local axis)
uniform vec3 uHalf;
uniform vec3 uBlob;           // world: glowing blob centre
uniform vec3 uLightP;         // world: brightest hand effect
uniform vec2 uBlobR;          // blob radius, light radius
varying vec3 vLocal;
varying vec3 vN;
varying vec3 vW;
varying vec3 vWN;
varying vec4 vRefB;           // blob's mirror image in this face: unit direction from the eye, angular radius
varying vec4 vRefL;           // the same for the brightest hand effect
void main() {
  vec3 lp = position * uHalf;
  lp.y += step(0.5, aNormal.y) * ${FLOOR_LIFT.toFixed(4)};
  vLocal = lp;
  vN = aNormal;
  vec4 w = modelMatrix * vec4(lp, 1.0);
  vW = w.xyz;
  vWN = normalize(mat3(modelMatrix) * aNormal);
  // mirror images of the lights across this face's plane, seen from the eye: constant over a face (a planar mirror),
  // so computing them per vertex is exact under interpolation and saves the per-pixel length + divides
  vec3 mb = uBlob - 2.0 * dot(uBlob - vW, vWN) * vWN - cameraPosition;
  vec3 ml = uLightP - 2.0 * dot(uLightP - vW, vWN) * vWN - cameraPosition;
  float lb = length(mb), ll = length(ml);
  vRefB = vec4(mb / max(lb, 1e-4), (uBlobR.x + 0.012) / max(lb, 0.1));
  vRefL = vec4(ml / max(ll, 1e-4), (uBlobR.y + 0.02) / max(ll, 0.1));
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const GLASS_FS = /* glsl */`
uniform vec3 uHalf;
uniform vec3 uEdge, uSheen, uBlobCol, uLightCol, uHorizon;
uniform float uLightI;
uniform float uPass;          // 0 VR .. 1 passthrough
uniform float uTime;
varying vec3 vLocal;
varying vec3 vN;
varying vec3 vW;
varying vec3 vWN;
varying vec4 vRefB;
varying vec4 vRefL;
void main() {
  // distances (m) to this face's four borders; the normal axis is pushed out of the way
  vec3 m = uHalf - abs(vLocal) + abs(vN) * 1e3;
  float d1 = min(m.x, min(m.y, m.z));
  float d2 = min(max(m.x, m.y), min(max(m.y, m.z), max(m.x, m.z)));   // second smallest
  vec3 toP = vW - cameraPosition;
  float dist = length(toP);
  toP /= max(dist, 1e-4);
  float ndv = abs(dot(vWN, toP));
  float fr = 1.0 - ndv;
  float fr2 = fr * fr;
  float fr4 = fr2 * fr2;
  float floorFace = step(0.5, vN.y);

  // edges: a thin bright line (pixel-width aware: thinner than a pixel = dimmer, never aliased),
  // a soft glow beside it and a wide faint haze; corners where two edges meet glint
  float fw = max(fwidth(d1), 1e-5);
  float line = (1.0 - smoothstep(${EDGE_W.toFixed(4)}, ${EDGE_W.toFixed(4)} + fw * 1.5, d1)) * min(1.0, ${(EDGE_W * 2.4).toFixed(4)} / fw);
  float glow = exp(-d1 * ${EDGE_GLOW_K.toFixed(1)});
  float haze = exp(-d1 * ${EDGE_HAZE_K.toFixed(1)});
  float corner = exp(-(d1 + d2) * 16.0);
  // a slow highlight gliding along the frame, like light catching a bevel
  float sweep = 0.5 + 0.5 * sin(dot(vLocal, vec3(1.7, 1.1, 1.3)) * 1.6 - uTime * 0.45);
  sweep = sweep * sweep; sweep *= sweep;
  float edgeI = line * (0.55 + 0.6 * sweep) + glow * 0.13 + haze * 0.02 + corner * 0.4;

  // fake reflections: the glowing blob and the active hand effect, mirrored in this pane (soft, glossy). Each is
  // only evaluated near its mirror image (angle / angular radius < REFL_CUT, tested on the cosine): further out it
  // is below 1/255, and the glass covers nearly the whole view.
  // The blob's mirror image: a soft glow of about the blob's own angular size, no rim (a hard-edged disc read
  // as a dark floating object above the blob instead of a reflection)
  float cb = dot(toP, vRefB.xyz), ab = vRefB.w;
  float reflB = 0.0;
  if (cb > 1.0 - ${(0.5 * REFL_CUT_B * REFL_CUT_B).toFixed(4)} * ab * ab) {
    float angB = sqrt(max(2.0 * (1.0 - cb), 0.0)) / max(ab, 1e-4);
    reflB = exp(-angB * angB * 1.4) * 0.55 + exp(-angB * angB * 0.3) * 0.2;
  }
  float reflL = 0.0;
  if (uLightI > 0.001) {                          // uniform branch: free when no hand effect is active
    float cl = dot(toP, vRefL.xyz), al = vRefL.w;
    if (cl > 1.0 - ${(0.5 * REFL_CUT_L * REFL_CUT_L).toFixed(4)} * al * al) {
      float angL = sqrt(max(2.0 * (1.0 - cl), 0.0)) / max(al, 1e-4);
      reflL = ((1.0 - smoothstep(0.4, 1.1, angL)) * 0.7 + exp(-angL * angL * 0.3) * 0.35) * uLightI;
    }
  }
  float rk = (${BLOB_REFL.toFixed(3)} + ${BLOB_REFL_F.toFixed(3)} * fr2) * (1.0 - 0.6 * floorFace);

  // faint environment streaks: soft bands in the reflected direction (they slide as you move your head)
  vec3 R = reflect(toP, vWN);
  float s1 = 1.0 - abs(dot(R, vec3(0.58, 0.42, 0.70)));
  float s2 = 1.0 - abs(dot(R, vec3(-0.66, 0.35, 0.66)));
  s1 *= s1; s1 *= s1 * s1;
  s2 *= s2; s2 *= s2 * s2;
  float hor = exp(-abs(R.y) * 16.0);
  float streak = (s1 * 0.6 + s2 * 0.4) * (0.2 + 0.8 * fr) + hor * 0.3 * (0.3 + fr);

  vec3 col = uEdge * edgeI * (1.0 + 0.25 * uPass);
  col += uSheen * (0.005 + 0.05 * fr2 + ${GLASS_SHEEN.toFixed(3)} * fr4) * (1.0 - 0.5 * floorFace);
  col += (uBlobCol * reflB + uLightCol * reflL) * rk;
  col += mix(uSheen, vec3(1.0), 0.45) * streak * 0.045 * (1.0 - 0.7 * floorFace) * (1.0 + uPass);
  col += uHorizon * hor * fr * 0.5;
  float alpha = (${GLASS_ALPHA0.toFixed(3)} + ${GLASS_ALPHA_F.toFixed(3)} * fr4) * (1.0 - 0.5 * uPass) * (1.0 - 0.5 * floorFace);
  alpha += line * 0.25 + glow * 0.04;
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.6));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const RIPPLE_VS = /* glsl */`
attribute vec4 aHit;      // xyz box-local hit point (on the face plane), w start time
attribute vec4 aInfo;     // x face (0..5: +x -x +y -y +z -z), y strength 0..1, z max radius (m), w life (s)
uniform vec3 uHalf;
uniform float uTime;
varying vec2 vQ;          // metres from the hit point, in the face plane
varying vec2 vB;          // metres to the face borders (u, v)
varying vec4 vS;          // x age 0..1, y strength, z max radius, w alive
void main() {
  float f = aInfo.x;
  vec3 n, tu, tv;
  if (f < 1.5)      { n = vec3(f < 0.5 ? -1.0 : 1.0, 0.0, 0.0); tu = vec3(0.0, 1.0, 0.0); tv = vec3(0.0, 0.0, 1.0); }
  else if (f < 3.5) { n = vec3(0.0, f < 2.5 ? -1.0 : 1.0, 0.0); tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 0.0, 1.0); }
  else              { n = vec3(0.0, 0.0, f < 4.5 ? -1.0 : 1.0); tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 1.0, 0.0); }
  float age = (uTime - aHit.w) / max(aInfo.w, 1e-3);
  float alive = step(0.0, age) * step(age, 1.0);
  float rad = aInfo.z * 1.15 * alive;
  vec3 lp = aHit.xyz + (tu * position.x + tv * position.y) * rad - n * 0.0015;   // a hair inside the glass
  vQ = position.xy * rad;
  vec3 hu = abs(vec3(dot(lp, tu), dot(lp, tv), 0.0));
  vB = vec2(dot(uHalf, tu), dot(uHalf, tv)) - hu.xy;
  vS = vec4(clamp(age, 0.0, 1.0), aInfo.y, aInfo.z, alive);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(lp, 1.0);
}`;

const RIPPLE_FS = /* glsl */`
precision mediump float;
uniform vec3 uRing;
uniform float uPass;
varying vec2 vQ;
varying vec2 vB;
varying vec4 vS;
void main() {
  if (vS.w < 0.5) discard;
  float t = vS.x, s = vS.y, R = vS.z;
  float r = length(vQ);
  float e = 1.0 - (1.0 - t) * (1.0 - t) * (1.0 - t);          // ease-out expansion
  float rr = R * e;
  float w = 0.0028 + 0.011 * t + 0.002 * s;
  float fade = (1.0 - t) * sqrt(1.0 - t);
  // main ring with a whisper of dispersion (red outside, blue inside), a faint delayed echo
  vec3 q = (vec3(r) - rr * vec3(1.04, 1.0, 0.96)) / w;          // (pow() of a negative base is undefined in GLSL)
  vec3 ring = exp(-q * q);
  float t2 = clamp((t - 0.14) / 0.86, 0.0, 1.0);
  float rr2 = R * 0.6 * (1.0 - (1.0 - t2) * (1.0 - t2) * (1.0 - t2));
  float qe = (r - rr2) / (w * 0.7), qb = (r - rr) / (w * 5.0);
  float echo = exp(-qe * qe) * step(0.001, t2) * 0.28;
  float bloom = exp(-qb * qb) * 0.12;
  float inner = (1.0 - smoothstep(0.0, rr, r)) * 0.05 * (1.0 - t);   // the pane shimmers inside the wave
  // the clink: a tiny four-point glint along the pane's axes, gone in ~0.15 s
  vec2 aq = abs(vQ);
  float gl = max(0.0, 1.0 - t * 6.0);
  float rg = r * 129.1;                                         // = r / sqrt(0.00006): r * r would underflow fp16
  float glint = (exp(-rg * rg) * 1.4 + (exp(-aq.x * 260.0) * exp(-aq.y * 32.0) + exp(-aq.y * 260.0) * exp(-aq.x * 32.0)) * 0.7) * gl * gl;
  float clip = smoothstep(0.0, 0.01, min(vB.x, vB.y));          // never spill past the pane's border
  vec3 c = (uRing * (ring * 1.05 + vec3(echo + inner + bloom)) + mix(uRing, vec3(1.0), 0.65) * ring.g * 0.3) * fade * (0.3 + 0.7 * s)
         + mix(uRing, vec3(1.0), 0.75) * glint * (0.5 + 0.5 * s);
  c *= clip * (1.0 + 0.2 * uPass);
  gl_FragColor = vec4(c, 0.0);              // additive
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ------------------------------------------------------------------ geometry builders ---- */

/** Unit cube [-1,1]^3 as 6 separate quads with inward normals (the player stands inside). */
function glassGeometry() {
  const pos = [], nrm = [], idx = [];
  const faces = [
    // inward normal, u axis, v axis (face at -normal * 1)
    [[-1, 0, 0], [0, 1, 0], [0, 0, 1]], [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]], [[0, 1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, -1], [1, 0, 0], [0, 1, 0]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, v] of faces) {
    const b = pos.length / 3;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      pos.push(-n[0] + u[0] * su + v[0] * sv, -n[1] + u[1] * su + v[1] * sv, -n[2] + u[2] * su + v[2] * sv);
      nrm.push(n[0], n[1], n[2]);
    }
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aNormal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
  return g;
}

function pointsGeometry(seed) {
  const r = mulberry32(seed * 31 + 5);
  const n = STAR_COUNT + MOTE_COUNT;
  const pos = new Float32Array(n * 3), cfg = new Float32Array(n * 4), col = new Float32Array(n * 3);
  const gn = norm3(GALAXY_N);
  let k = 0;
  // stars: uniform on the upper sphere, denser along the galactic band
  while (k < STAR_COUNT) {
    const z = r() * 2 - 1, a = r() * Math.PI * 2, s = Math.sqrt(1 - z * z);
    const x = s * Math.cos(a), y = z, w = s * Math.sin(a);
    if (y < -0.06) continue;
    const bl = x * gn[0] + y * gn[1] + w * gn[2];
    if (r() > 0.3 + 0.7 * Math.exp(-(bl * bl) / 0.06)) continue;
    pos[k * 3] = x; pos[k * 3 + 1] = y; pos[k * 3 + 2] = w;
    const m = Math.pow(r(), 5.5);                  // magnitude distribution: mostly faint
    const glint = r() < STAR_GLINT_FRAC;
    const inten = glint ? 2.4 + 1.8 * r() : 0.18 + 1.9 * m;
    // size in px at a 1080 px tall viewport
    cfg[k * 4] = 0; cfg[k * 4 + 1] = glint ? 2.6 : 1.1 + 2.2 * m; cfg[k * 4 + 2] = inten; cfg[k * 4 + 3] = r();
    // colour temperature: blue-white .. white .. warm
    const t = r();
    const c = t < 0.55 ? mix3([0.75, 0.85, 1.0], [1, 1, 1], t / 0.55) : mix3([1, 1, 1], [1.0, 0.82, 0.62], (t - 0.55) / 0.45);
    col[k * 3] = c[0]; col[k * 3 + 1] = c[1]; col[k * 3 + 2] = c[2];
    k++;
  }
  for (let i = 0; i < MOTE_COUNT; i++, k++) {
    pos[k * 3] = r(); pos[k * 3 + 1] = r(); pos[k * 3 + 2] = r();
    cfg[k * 4] = 1; cfg[k * 4 + 1] = 0.0022 + 0.004 * r(); cfg[k * 4 + 2] = 0.05 + 0.12 * Math.pow(r(), 2); cfg[k * 4 + 3] = r();
    col[k * 3] = 1; col[k * 3 + 1] = 1; col[k * 3 + 2] = 1;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aCfg', new THREE.BufferAttribute(cfg, 4));
  g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
  return g;
}

/* ------------------------------------------------------------------ Environment ---- */

const _vp = new THREE.Vector4();

export class Environment {
  /** @param {object|string} theme a THEMES entry or its id */
  constructor(theme) {
    this.time = 0;
    this.passthrough = false;
    this.ready = false;                    // sky texture baked
    this.object = new THREE.Group();
    this.object.name = 'Environment';

    // ---- theme colour uniforms (shared objects across materials) ----
    this._col = new Float32Array(NSLOT * 3);
    this._from = new Float32Array(NSLOT * 3);
    this._to = new Float32Array(NSLOT * 3);
    this._fadeT = 1;
    const c = {};
    this._slotVec = [];
    for (const k of Object.keys(SLOT)) { c[k] = { value: new THREE.Vector3() }; this._slotVec[SLOT[k]] = c[k].value; }
    this._c = c;
    const t0 = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    this.theme = t0;
    themeColors(t0, this._to);
    this._col.set(this._to); this._from.set(this._to);
    this._writeColors();

    this._time = { value: 0 };
    this._half = { value: new THREE.Vector3(BOX_W / 2, BOX_H / 2, BOX_D / 2) };
    this._pass = { value: 0 };

    // ---- sky ----
    // The texture's data arrives from the bake (worker or main-thread fallback); until then the nebula is faded out.
    this._baker = null;                    // main-thread fallback bake, if any
    this._worker = null;
    this._skyTex = new THREE.DataTexture(null, SKY_TEX_W, SKY_TEX_H, THREE.RGBAFormat, THREE.UnsignedByteType);
    this._skyTex.colorSpace = THREE.NoColorSpace;
    this._skyTex.wrapS = THREE.RepeatWrapping;
    this._skyTex.wrapT = THREE.ClampToEdgeWrapping;
    this._skyTex.magFilter = THREE.LinearFilter;
    this._skyTex.minFilter = THREE.LinearMipmapLinearFilter;
    this._skyTex.generateMipmaps = true;
    this._skyTex.anisotropy = 1;
    this._neb = { value: 0 };
    this._skyMat = new THREE.ShaderMaterial({
      name: 'EnvSky', vertexShader: SKY_VS, fragmentShader: SKY_FS,
      uniforms: { uTex: { value: this._skyTex }, uZenith: c.zenith, uHorizon: c.horizon, uFog: c.fog,
        uNeb1: c.neb1, uNeb2: c.neb2, uHaze: c.haze, uGlow: c.glow, uNeb: this._neb },
      side: THREE.BackSide, depthWrite: false, depthTest: true,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(SKY_R, 64, 32), this._skyMat);
    this.sky.name = 'env-sky';
    this.sky.frustumCulled = false;
    this.sky.renderOrder = RO_SKY;

    // ---- floor: platform + grid in one shader ----
    this._fu = {
      uBox: { value: new THREE.Vector4(0, -0.2, 1, 0) }, uHalf: this._half,
      uBase: c.base, uFog: c.fog, uHorizon: c.horizon, uRing: c.ring, uBlobCol: c.blob, uFx: c.fx, uGlow: c.glow,
      uBlob: { value: new THREE.Vector4(0, -0.45, 0.1, 1.1) },
      uL0: { value: new THREE.Vector4(0, 0, 0, 1) }, uL1: { value: new THREE.Vector4(0, 0, 0, 1) },
    };
    this._floorMat = new THREE.ShaderMaterial({
      name: 'EnvFloor', vertexShader: FLOOR_VS, fragmentShader: FLOOR_FS, uniforms: this._fu,
    });
    const fg = new THREE.CircleGeometry(FLOOR_R, FLOOR_SEGS, Math.PI / FLOOR_SEGS);   // see FLOOR_FAN_OFFSET
    fg.rotateX(-Math.PI / 2);
    fg.translate(FLOOR_FAN_OFFSET[0], 0, FLOOR_FAN_OFFSET[1]);
    this.floor = new THREE.Mesh(fg, this._floorMat);
    this.floor.name = 'env-floor';
    this.floor.frustumCulled = false;
    this.floor.renderOrder = RO_FLOOR;

    // ---- stars + dust motes (one Points draw) ----
    this._pu = {
      uTime: this._time, uPxH: { value: 1 }, uMotes: { value: 1 },
      uVol: { value: new THREE.Vector3().fromArray(MOTE_VOL) }, uVolC: { value: new THREE.Vector3(0, 1.4, -0.2) },
      uFlow: { value: new THREE.Vector3().fromArray(MOTE_FLOW) },
      uStarTint: c.star, uMoteCol: c.mote,
    };
    this._pointsMat = new THREE.ShaderMaterial({
      name: 'EnvPoints', vertexShader: POINTS_VS, fragmentShader: POINTS_FS, uniforms: this._pu,
      transparent: true, depthWrite: false, ...ADDITIVE,
    });
    this.points = new THREE.Points(pointsGeometry(SKY_SEED), this._pointsMat);
    this.points.name = 'env-stars-motes';
    this.points.frustumCulled = false;
    this.points.renderOrder = RO_POINTS;
    // point sizes are in pixels: read the viewport of the eye being drawn (per eye in XR)
    const pxH = this._pu.uPxH;
    this.points.onBeforeRender = (renderer) => {
      renderer.getCurrentViewport(_vp);
      pxH.value = Math.max(1, _vp.w) / 1080;
    };

    // ---- glass box ----
    this.box = new THREE.Group();
    this.box.name = 'env-glass-box';
    this._gu = {
      uHalf: this._half, uEdge: c.edge, uSheen: c.sheen, uBlobCol: c.blob, uHorizon: c.horizon,
      uLightCol: { value: new THREE.Vector3(1, 1, 1) },
      uBlob: { value: new THREE.Vector3(0, 1.15, -0.45) }, uLightP: { value: new THREE.Vector3(0, -10, 0) },
      uBlobR: { value: new THREE.Vector2(0.1, 0.05) }, uLightI: { value: 0 },
      uPass: this._pass, uTime: this._time,
    };
    this._glassMat = new THREE.ShaderMaterial({
      name: 'EnvGlass', vertexShader: GLASS_VS, fragmentShader: GLASS_FS, uniforms: this._gu,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
      ...PREMULT,   // rgb: sheen + edges added; alpha: the little light the glass absorbs
    });
    this.glass = new THREE.Mesh(glassGeometry(), this._glassMat);
    this.glass.name = 'env-glass';
    this.glass.frustumCulled = false;
    this.glass.renderOrder = RO_GLASS;
    this.box.add(this.glass);

    // ---- ripples: instanced decals on the glass ----
    this._rHit = new Float32Array(RIPPLE_MAX * 4).fill(0);
    this._rInfo = new Float32Array(RIPPLE_MAX * 4).fill(0);
    for (let i = 0; i < RIPPLE_MAX; i++) { this._rHit[i * 4 + 3] = -1e4; this._rInfo[i * 4 + 3] = 1; }
    const rg = new THREE.InstancedBufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    rg.setIndex([0, 1, 2, 0, 2, 3]);
    this._aHit = new THREE.InstancedBufferAttribute(this._rHit, 4).setUsage(THREE.DynamicDrawUsage);
    this._aInfo = new THREE.InstancedBufferAttribute(this._rInfo, 4).setUsage(THREE.DynamicDrawUsage);
    rg.setAttribute('aHit', this._aHit);
    rg.setAttribute('aInfo', this._aInfo);
    rg.instanceCount = RIPPLE_MAX;
    rg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this._rippleMat = new THREE.ShaderMaterial({
      name: 'EnvRipple', vertexShader: RIPPLE_VS, fragmentShader: RIPPLE_FS,
      uniforms: { uHalf: this._half, uTime: this._time, uRing: c.ring, uPass: this._pass },
      transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true, ...ADDITIVE,
    });
    this.ripples = new THREE.Mesh(rg, this._rippleMat);
    this.ripples.name = 'env-ripples';
    this.ripples.frustumCulled = false;
    this.ripples.renderOrder = RO_RIPPLE;
    this.ripples.visible = false;
    this.box.add(this.ripples);
    this._rNext = 0;
    this._rAliveUntil = -1;
    // GPU warm-up: the (all dead) ripple batch is drawn for the first few frames so its GL buffers and vertex array
    // exist before the first orb hits the glass. Counted in real draws.
    this._warm = WARM_DRAWS;
    this.ripples.onAfterRender = () => { if (this._warm > 0) this._warm--; };

    this.object.add(this.sky, this.floor, this.points, this.box);

    // box placement cache (sim.box is the single source of truth)
    this._bx = { cx: 0, cy: BOX_H / 2, cz: -0.2, hx: BOX_W / 2, hy: BOX_H / 2, hz: BOX_D / 2, yaw: 0, cos: 1, sin: 0 };
    this._placeBox(this._bx);
    // smoothed light-pool intensities
    this._pool = new Float32Array(2);
    this._lightI = 0;

    this._startBake();
  }

  /* ---------------------------------------------------------------- public API ---- */

  /** Crossfade every theme colour over 0.8 s. */
  setTheme(theme) {
    const t = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    this.theme = t;
    this._from.set(this._col);
    themeColors(t, this._to);
    this._fadeT = 0;
  }

  /** Mixed reality: hide everything opaque (sky, floor) plus stars and motes; keep a lighter glass box. */
  setPassthrough(on) {
    this.passthrough = !!on;
    this.sky.visible = !this.passthrough;
    this.floor.visible = !this.passthrough;
    this.points.visible = !this.passthrough;
    this._pass.value = this.passthrough ? PT_GLASS : 0;
  }

  /** An orb hit the glass at world (x, y, z) with `speed` m/s: start an expanding ring on that pane. */
  ripple(x, y, z, speed) {
    x = fin(x, NaN); y = fin(y, NaN); z = fin(z, NaN);
    if (x !== x || y !== y || z !== z) return;
    const b = this._bx;
    const dx = x - b.cx, dz = z - b.cz;
    let lx = b.cos * dx - b.sin * dz, ly = y - b.cy, lz = b.sin * dx + b.cos * dz;
    // the pane it hit: the axis where the point is relatively closest to the border
    const ax = Math.abs(lx) / b.hx, ay = Math.abs(ly) / b.hy, az = Math.abs(lz) / b.hz;
    let face;
    if (ax >= ay && ax >= az) { face = lx > 0 ? 1 : 0; lx = lx > 0 ? b.hx : -b.hx; }
    else if (ay >= az) { face = ly > 0 ? 3 : 2; ly = ly > 0 ? b.hy : -b.hy + FLOOR_LIFT; }
    else { face = lz > 0 ? 5 : 4; lz = lz > 0 ? b.hz : -b.hz; }
    lx = clamp(lx, -b.hx, b.hx); ly = clamp(ly, -b.hy, b.hy); lz = clamp(lz, -b.hz, b.hz);
    const s = clamp((fin(speed, 1) - 0.3) / 2.2, 0.12, 1);
    const now = this.time, H = this._rHit, I = this._rInfo;
    // merge into a fresh ripple close by (a cluster of hits reads as one bigger clink)
    for (let i = 0; i < RIPPLE_MAX; i++) {
      const o = i * 4;
      if (I[o] !== face || now - H[o + 3] > RIPPLE_MERGE_T) continue;
      const ddx = H[o] - lx, ddy = H[o + 1] - ly, ddz = H[o + 2] - lz;
      if (ddx * ddx + ddy * ddy + ddz * ddz < RIPPLE_MERGE_D * RIPPLE_MERGE_D) {
        const ns = Math.min(1, Math.max(I[o + 1], s) + 0.12);
        I[o + 1] = ns; I[o + 2] = RIPPLE_R0 + RIPPLE_R1 * ns; I[o + 3] = RIPPLE_LIFE0 + RIPPLE_LIFE1 * ns;
        this._aInfo.needsUpdate = true;
        return;
      }
    }
    // ring buffer: take the oldest slot
    let k = this._rNext, oldest = Infinity;
    for (let i = 0; i < RIPPLE_MAX; i++) { const st = H[i * 4 + 3]; if (st < oldest) { oldest = st; k = i; } }
    const o = k * 4;
    H[o] = lx; H[o + 1] = ly; H[o + 2] = lz; H[o + 3] = now;
    I[o] = face; I[o + 1] = s; I[o + 2] = RIPPLE_R0 + RIPPLE_R1 * s; I[o + 3] = RIPPLE_LIFE0 + RIPPLE_LIFE1 * s;
    this._rNext = (k + 1) % RIPPLE_MAX;
    this._aHit.needsUpdate = true;
    this._aInfo.needsUpdate = true;
    this._rAliveUntil = Math.max(this._rAliveUntil, now + I[o + 3]);
    this.ripples.visible = true;
  }

  /** Per frame. ctx = { sim, hands, head } (all optional). */
  update(dt, ctx) {
    if (!(dt > 0)) dt = 0; else if (dt > 0.1) dt = 0.1;
    this.time += dt;
    this._time.value = this.time;
    const sim = ctx && ctx.sim, hands = ctx && ctx.hands;

    // sky: the worker's result arrives as a message (see _startBake); the main-thread fallback bakes a slice per
    // frame. Then a single upload and a fade-in.
    if (!this.ready) {
      if (this._baker && this._baker.step(BAKE_MS)) this._finishSky(this._baker.data);
    } else if (this._neb.value < 1) this._neb.value = Math.min(1, this._neb.value + dt / SKY_FADE_IN);

    // theme crossfade
    if (this._fadeT < 1) {
      this._fadeT = Math.min(1, this._fadeT + dt / THEME_FADE);
      const e = this._fadeT * this._fadeT * (3 - 2 * this._fadeT);
      const a = this._col, f = this._from, t = this._to;
      for (let i = 0; i < a.length; i++) a[i] = f[i] + (t[i] - f[i]) * e;
      this._writeColors();
    }

    if (!sim) { this._ripplesVisible(); return; }

    // follow the glass box
    const b = sim.box;
    if (b && (b.cx !== this._bx.cx || b.cy !== this._bx.cy || b.cz !== this._bx.cz || b.yaw !== this._bx.yaw ||
        b.hx !== this._bx.hx || b.hy !== this._bx.hy || b.hz !== this._bx.hz)) this._placeBox(b);

    // blob: floor shadow / light and its reflection in the glass
    const C = sim.centroid;
    const br = fin(sim.blobRadius, 0);
    if (C && Number.isFinite(C.x) && Number.isFinite(C.y) && Number.isFinite(C.z)) {
      const fb = this._fu.uBlob.value;
      const h = Math.max(0, C.y);
      fb.set(C.x, C.z, br > 0 ? br : 0.02, h);
      this._gu.uBlob.value.set(C.x, C.y, C.z);
      this._gu.uBlobR.value.x = br > 0 ? br : 0.02;
    }

    // light pools under the active hand cores; the brightest one also reflects in the glass
    const mode = sim.mode;
    let bestI = 0, bestK = -1;
    for (let k = 0; k < 2; k++) {
      const hs = hands && hands[k];
      const core = sim.core && sim.core[k];
      let target = 0;
      if (hs && hs.present !== false && mode !== 'sculpt') target = clamp(fin(hs.strength, 0), 0, 1);
      if (mode === 'blackhole' && sim.held) target *= 0.6 + 0.4 * Math.min(1, fin(sim.held[k], 0) / 120);
      const p = this._pool;
      p[k] += (target - p[k]) * (1 - Math.exp(-dt * 10));
      if (p[k] < 1e-3) p[k] = 0;
      const L = k === 0 ? this._fu.uL0.value : this._fu.uL1.value;
      if (core && Number.isFinite(core.x) && Number.isFinite(core.y) && Number.isFinite(core.z)) {
        L.set(core.x, core.z, p[k], Math.max(0, core.y));
        if (p[k] > bestI) { bestI = p[k]; bestK = k; }
      } else L.z = 0;
    }
    this._lightI += (bestI - this._lightI) * (1 - Math.exp(-dt * 12));
    this._gu.uLightI.value = this._lightI;
    if (bestK >= 0) {
      const core = sim.core[bestK];
      this._gu.uLightP.value.set(core.x, core.y, core.z);
      this._gu.uBlobR.value.y = 0.03 + 1.6 * fin(sim.ballR && sim.ballR[bestK], 0);
    }
    this._gu.uLightCol.value.copy(this._c.fx.value);

    this._ripplesVisible();
  }

  /** Finish the sky bake synchronously (tests / screenshots). A pending worker result is dropped. */
  bakeNow() {
    if (!this.ready) {
      this._stopWorker();
      if (!this._baker) this._baker = new SkyBaker(SKY_TEX_W, SKY_TEX_H, SKY_SEED);
      this._baker.step(Infinity);
      this._finishSky(this._baker.data);
    }
    this._neb.value = 1;
  }

  dispose() {
    this._stopWorker();
    this.sky.geometry.dispose(); this.floor.geometry.dispose(); this.points.geometry.dispose();
    this.glass.geometry.dispose(); this.ripples.geometry.dispose();
    this._skyMat.dispose(); this._floorMat.dispose(); this._pointsMat.dispose(); this._glassMat.dispose();
    this._rippleMat.dispose(); this._skyTex.dispose();
  }

  /* ---------------------------------------------------------------- internals ---- */

  /** Ripples draw while one is alive, and during the warm-up (all dead then: degenerate quads, discarded). */
  _ripplesVisible() {
    this.ripples.visible = this.time <= this._rAliveUntil || this._warm > 0;
  }

  /** Bake the sky in a module Worker (sky-bake.js; nothing on the main thread, in XR either). Where no Worker can
   *  run (blocked, file://, an old browser) it is baked on the main thread instead, BAKE_MS per frame. */
  _startBake() {
    if (typeof Worker === 'function') {
      try {
        const w = new Worker(new URL('./sky-bake.js', import.meta.url), { type: 'module' });
        w.onmessage = (e) => this._onBaked(e.data);
        w.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); this._bakeOnMainThread(); };
        w.postMessage({ w: SKY_TEX_W, h: SKY_TEX_H, seed: SKY_SEED });
        this._worker = w;
        return;
      } catch (e) { /* fall through */ }
    }
    this._bakeOnMainThread();
  }

  _bakeOnMainThread() {
    this._stopWorker();
    if (!this.ready && !this._baker) this._baker = new SkyBaker(SKY_TEX_W, SKY_TEX_H, SKY_SEED);
  }

  _stopWorker() {
    if (!this._worker) return;
    this._worker.onmessage = this._worker.onerror = null;
    this._worker.terminate();
    this._worker = null;
  }

  _onBaked(msg) {
    this._stopWorker();
    if (this.ready) return;                // bakeNow() got there first
    const d = msg && msg.data;
    if (d instanceof Uint8Array && d.length === SKY_TEX_W * SKY_TEX_H * 4) this._finishSky(d);
    else this._bakeOnMainThread();
  }

  _finishSky(data) {
    this.ready = true;
    this._baker = null;
    this._skyTex.image.data = data;
    this._skyTex.needsUpdate = true;     // one upload (+ mipmaps)
  }

  _writeColors() {
    const a = this._col, v = this._slotVec;
    for (let s = 0; s < NSLOT; s++) v[s].set(a[s * 3], a[s * 3 + 1], a[s * 3 + 2]);
  }

  _placeBox(b) {
    const B = this._bx;
    B.cx = fin(b.cx, B.cx); B.cy = fin(b.cy, B.cy); B.cz = fin(b.cz, B.cz);
    B.hx = fin(b.hx, B.hx) || BOX_W / 2; B.hy = fin(b.hy, B.hy) || BOX_H / 2; B.hz = fin(b.hz, B.hz) || BOX_D / 2;
    B.yaw = fin(b.yaw, B.yaw);
    B.cos = Math.cos(B.yaw); B.sin = Math.sin(B.yaw);
    this.box.position.set(B.cx, B.cy, B.cz);
    this.box.rotation.set(0, B.yaw, 0);
    this.box.updateMatrixWorld(true);
    this._half.value.set(B.hx, B.hy, B.hz);
    this._fu.uBox.value.set(B.cx, B.cz, B.cos, B.sin);
    this._pu.uVolC.value.set(B.cx, 1.4, B.cz);
  }
}
