// orbs-view.js — ORBHOLE orb rendering: 300 glossy glowing marbles + additive halos / motion streaks.
//
// Three draw calls (two instanced ones share the same per-orb attributes):
//   1. spheres: opaque icosphere (welded, indexed) with a marble shader — wrapped key light, hemisphere
//      ambient, a sharp key highlight and a softbox reflection, fresnel rim, an inner caustic and an emissive
//      core that heats toward white with glow.
//   2. halos: one quad per orb, billboarded in VIEW space in the vertex shader (correct per eye in XR, nothing
//      depends on a CPU camera), stretched along the screen-plane velocity into a tapered motion streak.
//   3. aura: one soft quad behind the resting blob (hidden when the blob is scattered).
// Juice on top of the sim's own scale/glow: a quick swell + flash when an orb's glow jumps (hit, blast),
// the hue-wheel colour wave with a glow/scale pulse on setTheme, extra heat while an orb is being swallowed.
// Additive layers write alpha 0 with premultiplied (ONE, ONE) blending, so in MR passthrough they are pure light.
// Per-orb data lives in preallocated typed arrays; update() allocates nothing.
//
//   const view = new OrbsView(sim, theme); scene.add(view.object);
//   view.update(dt, camera); view.setTheme(theme, origin); view.setPassthrough(bool);

import * as THREE from 'three';
import { THEMES, themeById, hexToLinear, srgbToLinear } from './config.js';

/* ---- tunables: geometry ---- */
const SPHERE_DETAIL = 3;         // icosahedron detail: 320 faces, 162 shared vertices after welding
const HALO_R = 2.3;              // halo quad radius in orb radii (≈ 4.6 R across at rest)
const HALO_GROW = 0.25;          // halo radius grows by this × glow
const HALO_PULL = 1.06;          // halo plane sits this × radius in front of its orb (never cuts its own sphere)
const STREAK_T = 0.03;           // seconds of motion captured by a velocity streak
const STREAK_V0 = 0.42;          // m/s: streaks start above this speed
const STREAK_MAX = 0.1;          // m: longest streak
const NEAR_FADE0 = 0.09, NEAR_FADE1 = 0.3;    // m from the eye: halos fade out when an orb is this close
// Fill-rate caps (halos and streaks are sized in metres, so an orb right in front of the eye would cover a big
// part of the view at a fraction of its brightness): halo radius <= this × eye distance (but never below
// HALO_CAP_MIN orb radii), streak <= this × eye distance. No effect on orbs beyond ~0.5 m (streaks ~0.65 m).
const HALO_CAP = 0.06, HALO_CAP_MIN = 1.4, STREAK_CAP = 0.15;
const HELD_HALO = 0.7;           // halo radius of orbs in a held ball (the palm glow + disc already light it)

/* ---- tunables: shading ---- */
const KEY_DIR = [-0.38, 0.82, 0.43];   // world direction TO the key light (above, a bit left, behind the player)
const KEY_COL = [1.0, 0.97, 0.93];
const PALE_DIFFUSE = 0.42;       // extra key light on pale (low-saturation) orbs
const DIFFUSE = 0.14;            // key light diffuse strength (bodies stay dark-ish so the glow reads)
const EMIS_GLOW = 0.24;          // emissive added per unit of sim glow
const HOT_GLOW0 = 1.0, HOT_GAIN = 0.35;   // above this glow the core heats toward white
const ACCENT_EMIS = 1.28;        // accent orbs are a touch more emissive
const HALO_BASE = 0.2;           // halo intensity: theme glow share ...
const HALO_GLOW = 0.17;          // ... per unit of sim glow ...
const HALO_SPEED = 0.03, HALO_SPEED_MAX = 0.12; // ... and per m/s of speed
const TRAIL = 0.42, TRAIL_GLOW = 0.16;    // motion-trail body brightness (+ per glow), before the spread
const HALO_GAIN = 1.0;
const AURA_SIZE = 2.7;           // blob aura radius in blob radii
const AURA_GAIN = 0.3;           // aura brightness (× average orb colour × theme glow)
const AURA_N0 = 60, AURA_N1 = 220;      // the aura fades in with this many resting orbs in the blob
const AURA_R0 = 0.3, AURA_R1 = 0.16;    // ... and out when the blob is looser than this radius (m)
const AURA_OFF = 0.02;           // fading out (target 0) below this strength: hidden at once (it is invisible by then)
const WARM_DRAWS = 3;            // first draws: the aura is drawn as a degenerate quad so its GL state exists up front
const CROWD_HELD = 0.9;          // halo strength of orbs packed in a held ball (their halos are smaller: HELD_HALO) ...
const CROWD_SLOW = 0.8;          // ... of slow free orbs (resting blob) ...
const CROWD_CONSUMING = 0.7;     // ... of orbs being swallowed ...
const CROWD_V0 = 0.3, CROWD_V1 = 1.5;   // ... rising to 1 for orbs flying faster than CROWD_V1 m/s
const KICK_JUMP = 0.12;          // glow rise per frame that counts as a hit ...
const KICK_GAIN = 1.6;           // ... kick = rise * gain (<= 1)
const KICK_SCALE = 0.14, KICK_GLOW = 0.45, KICK_DECAY = 11;   // swell, extra glow, 1/s decay
const CONSUME_GLOW = 0.4;        // extra glow while an orb is being swallowed
const JITTER = 0.08;             // ±8 % brightness jitter by seed
const BLEND_MAX = 0.5;           // how far a base orb may blend toward the next base colour

/* ---- tunables: theme wave ---- */
const WAVE_S_PER_M = 1.4;        // colour-change delay per metre from the wave origin
const WAVE_MAX_DELAY = 2.6;
const WAVE_DUR = 0.35;           // seconds per orb
const WAVE_GLOW = 0.65;          // glow pulse as an orb changes colour
const WAVE_POP = 0.12;           // scale pulse as an orb changes colour
const AMBIENT_FADE = 0.8;        // s crossfade of the theme-wide uniforms (ambient, rim tint)

const ST_HELD = 1, ST_CONSUMING = 3, ST_DEAD = 4;

/* ---------------------------------------------------------------- palettes ---- */

// Deterministic 0..1 hash of a byte seed (so colour variation never depends on Math.random).
function hash01(s, k) {
  let x = Math.imul((s + 1) | 0, 0x9e3779b1) ^ Math.imul((k + 7) | 0, 0x85ebca77);
  x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d);
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39);
  x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}

// Prism: full-saturation hue wheel (the same mapping sim.js uses for its consume colours), sRGB -> linear.
function hueToLinear(h, out, o) {
  const hh = ((h % 1) + 1) % 1 * 6, x = 1 - Math.abs((hh % 2) - 1);
  let r = 0, g = 0, b = 0;
  if (hh < 1) { r = 1; g = x; } else if (hh < 2) { r = x; g = 1; } else if (hh < 3) { g = 1; b = x; }
  else if (hh < 4) { g = x; b = 1; } else if (hh < 5) { r = x; b = 1; } else { r = 1; b = x; }
  out[o] = srgbToLinear(r); out[o + 1] = srgbToLinear(g); out[o + 2] = srgbToLinear(b);
}

// RGB <-> HSV (on linear values; only used to interpolate the theme wave along the hue wheel)
function rgbToHsv(r, g, b, out, o) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 1e-6) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6; if (h < 0) h += 1;
  }
  out[o] = h; out[o + 1] = mx > 1e-6 ? d / mx : 0; out[o + 2] = mx;
}
function hsvToRgb(h, s, v, out, o) {
  h = ((h % 1) + 1) % 1 * 6;
  const i = h | 0, f = h - i, p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
  let r, g, b;
  switch (i) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q;
  }
  out[o] = r; out[o + 1] = g; out[o + 2] = b;
}

function smoothstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

function mixLin(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
function scaleLin(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }

// Thin-film rim tint per theme (Pearl is pearlescent; a hint on the pastel themes).
const IRID = { pearl: 0.85, candy: 0.3, prism: 0.25 };

/** Per-theme lookup: 256 base + 256 accent colours (linear), indexed by orb seed, plus theme-wide shading colours. */
const _palettes = new Map();
function paletteOf(theme) {
  const key = theme.id || 'custom';
  let p = _palettes.get(key);
  if (p && p.theme === theme) return p;
  const base = new Float32Array(256 * 3), accent = new Float32Array(256 * 3);
  const bl = (theme.base && theme.base.length ? theme.base : ['#ffffff']).map(hexToLinear);
  const al = (theme.accent && theme.accent.length ? theme.accent : ['#ffffff']).map(hexToLinear);
  for (let s = 0; s < 256; s++) {
    const j = 1 + JITTER * (2 * hash01(s, 2) - 1);
    if (theme.rainbow) {
      hueToLinear(s / 256 + (hash01(s, 4) - 0.5) * 0.02, base, s * 3);
      for (let c = 0; c < 3; c++) base[s * 3 + c] *= j;
    } else {
      const i0 = s % bl.length, i1 = (i0 + 1) % bl.length;
      const w = Math.pow(hash01(s, 1), 3) * BLEND_MAX;   // most orbs stay close to their base colour
      const c = mixLin(bl[i0], bl[i1], w);
      base[s * 3] = c[0] * j; base[s * 3 + 1] = c[1] * j; base[s * 3 + 2] = c[2] * j;
    }
    const ja = 1 + 0.5 * JITTER * (2 * hash01(s, 3) - 1);
    const a = al[s % al.length];
    accent[s * 3] = a[0] * ja; accent[s * 3 + 1] = a[1] * ja; accent[s * 3 + 2] = a[2] * ja;
  }
  // Theme-wide shading colours (linear). Ambient sky from the nebula, ground bounce from the floor glow.
  const sky = theme.sky || {};
  const skyBottom = hexToLinear(sky.bottom || '#0a0f2e'), neb1 = hexToLinear(sky.neb1 || '#3a2bff');
  const neb2 = hexToLinear(sky.neb2 || '#ff2fd0');
  const floor = hexToLinear(theme.floor || '#3de8ff');
  p = {
    theme, base, accent,
    glow: Number.isFinite(theme.glow) ? theme.glow : 0.5,
    sky: mixLin(scaleLin(skyBottom, 1.6), scaleLin(neb1, 0.16), 0.5),
    ground: scaleLin(floor, 0.075),
    refl: mixLin(scaleLin(neb1, 0.5), scaleLin(neb2, 0.35), 0.35),
    rim: mixLin(scaleLin(neb1, 1), [1, 1, 1], 0.5),
    irid: IRID[theme.id] || 0,
  };
  _palettes.set(key, p);
  return p;
}

/* ---------------------------------------------------------------- shaders ---- */

const SPHERE_VS = /* glsl */`
attribute vec4 aOffset;   // xyz centre, w = world radius (scale * R; 0 hides the orb)
attribute vec4 aColor;    // rgb linear colour, a = emissive base (theme glow, x accent boost)
attribute float aGlow;    // sim glow 0..2 (+ view-side pulses)
uniform vec3 uKeyDir;
varying vec3 vN;          // view-space normal
varying vec3 vP;          // view-space position
varying vec3 vL;          // view-space direction to the key light
varying vec3 vCol;
varying vec3 vE;          // x = emissive, y = white-hot amount, z = world-space normal y
void main() {
  vec3 wp = aOffset.xyz + position * aOffset.w;
  vec4 mv = modelViewMatrix * vec4(wp, 1.0);
  vP = mv.xyz;
  vN = normalMatrix * position;
  vL = mat3(viewMatrix) * uKeyDir;
  vCol = aColor.rgb;
  float g = clamp(aGlow, 0.0, 3.0);
  vE = vec3(aColor.a + g * ${EMIS_GLOW.toFixed(3)}, clamp(g - ${HOT_GLOW0.toFixed(3)}, 0.0, 1.4) * ${HOT_GAIN.toFixed(3)}, (modelMatrix * vec4(position, 0.0)).y);
  gl_Position = projectionMatrix * mv;
}`;

const SPHERE_FS = /* glsl */`
uniform vec3 uKeyCol;
uniform vec3 uSky;        // hemisphere ambient, upper
uniform vec3 uGround;     // hemisphere ambient, lower (floor glow bounce)
uniform vec3 uRefl;       // tint of the reflected environment
uniform vec3 uRimTint;
uniform float uIrid;      // thin-film rim amount (Pearl)
uniform float uDiffuse;
varying vec3 vN;
varying vec3 vP;
varying vec3 vL;
varying vec3 vCol;
varying vec3 vE;
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(-vP);
  vec3 L = normalize(vL);
  float NdV = clamp(dot(N, V), 0.0, 1.0);
  float NdL = dot(N, L);
  float fr = 1.0 - NdV;
  float fr2 = fr * fr;
  float fr3 = fr2 * fr;
  float fr5 = fr2 * fr3;
  vec3 col = vCol;
  float em = vE.x;

  // body: wrapped key diffuse + hemisphere ambient (kept dim so the inner glow and colour carry the look)
  float wrap = clamp((NdL + 0.45) / 1.45, 0.0, 1.0);
  float hemi = clamp(vE.z * 0.5 + 0.5, 0.0, 1.0);
  // pale colours (Pearl, Candy pastels) read as grey if they only glow: light them more like real pearls
  float mx = max(col.r, max(col.g, col.b));
  float pale = 1.0 - (mx - min(col.r, min(col.g, col.b))) / max(mx, 1e-4);
  vec3 c = col * (uKeyCol * (wrap * wrap * (uDiffuse + pale * ${PALE_DIFFUSE.toFixed(3)})) + mix(uGround, uSky, hemi));

  // emissive: luminous core fading to a deep, saturated edge (light scattering inside the glass)
  float sss = NdV * NdV;
  c += col * (em * (0.06 + 0.52 * sss));
  // energised orbs heat up: the centre whitens
  c += mix(col, vec3(1.0), 0.5) * (vE.y * sss * sss);

  // inner caustic: key light focused on the far inside of the glass (bottom, away from the light)
  float caus = clamp(dot(N, normalize(V * 0.6 - L)), 0.0, 1.0);
  caus *= caus; caus *= caus;
  c += col * (caus * (0.2 + 0.22 * em));

  // thin fresnel rim in the orb colour (thin-film tint for pearlescent themes)
  vec3 irid = 0.5 + 0.5 * cos(6.2832 * (vec3(0.0, 0.33, 0.67) + NdV * 1.3 + 0.15));
  vec3 rimCol = mix(col, irid * 0.7 + col * 0.3, uIrid);
  c += rimCol * (fr2 * fr2 * (0.5 + 0.35 * em));
  c += irid * (uIrid * fr2 * 0.22);                   // pearlescent sheen

  // glossy glass reflection: a crisp overhead softbox window + faint env + sharp key highlight
  vec3 Rv = reflect(-V, N);
  vec3 Rw = (vec4(Rv, 0.0) * viewMatrix).xyz;         // to world (view matrix is orthonormal)
  float box = smoothstep(0.6, 0.7, Rw.y) * (1.0 - smoothstep(0.3, 0.42, abs(Rw.x)));
  float F = 0.04 + 0.96 * fr5;
  c += uKeyCol * (box * (0.07 + 0.8 * F));
  c += uRefl * (F * 0.35) * smoothstep(-0.4, 0.6, Rw.y);
  vec3 H = normalize(L + V);
  float NdH = clamp(dot(N, H), 0.0, 1.0);
  float s1 = pow(NdH, 300.0), s2 = pow(NdH, 40.0);
  c += uKeyCol * (s1 * 3.0 + s2 * 0.05);
  // tiny secondary glint from a fill light below/right (sells the "two-light studio" marble look)
  vec3 L2 = normalize(vec3(-L.x, -0.4, L.z * 0.5 + 0.3));
  float s3 = pow(clamp(dot(N, normalize(L2 + V)), 0.0, 1.0), 140.0);
  c += uRimTint * (s3 * 0.35);

  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const HALO_VS = /* glsl */`
attribute vec4 aOffset;
attribute vec4 aColor;
attribute float aGlow;
attribute vec4 aVel;      // xyz velocity (m/s), w = per-orb halo strength (crowding; negative = held orb)
uniform float uGain;
varying vec3 vQ;          // quad-local metres: x along the streak axis (0 = orb, < 0 = trail), y across
varying vec4 vShape;      // x halo radius, y orb radius, z streak length, w trail brightness
varying vec3 vCol;
void main() {
  float rad = aOffset.w;
  vec3 c = (modelViewMatrix * vec4(aOffset.xyz, 1.0)).xyz;
  float dist = length(c);
  vec3 dir = c / max(dist, 1e-4);
  // screen-plane part of the velocity -> streak axis (fallback: any axis perpendicular to the view ray)
  vec3 v = mat3(modelViewMatrix) * aVel.xyz;
  vec3 vp = v - dir * dot(v, dir);
  float sp = length(vp);
  vec3 right = cross(dir, vec3(0.0, 1.0, 0.0));
  float rl = length(right);
  right = rl > 1e-4 ? right / rl : vec3(1.0, 0.0, 0.0);
  vec3 ax = sp > 1e-4 ? vp / sp : right;
  vec3 bx = cross(ax, dir);           // (ax, bx) is counter-clockwise as seen from the eye
  float g = clamp(aGlow, 0.0, 3.0);
  float hr = rad * (${HALO_R.toFixed(3)} + ${HALO_GROW.toFixed(3)} * g);
  float len = clamp((sp - ${STREAK_V0.toFixed(3)}) * ${STREAK_T.toFixed(4)}, 0.0, ${STREAK_MAX.toFixed(3)});
  float crowd = abs(aVel.w);
  if (aVel.w < 0.0) hr *= ${HELD_HALO.toFixed(3)};                 // held ball: smaller halos
  // fill-rate cap relative to the eye distance (only orbs closer than ~0.5 m, streaks ~0.65 m, are affected)
  hr = min(hr, max(rad * ${HALO_CAP_MIN.toFixed(3)}, dist * ${HALO_CAP.toFixed(3)}));
  len = min(len, dist * ${STREAK_CAP.toFixed(3)});
  float lx = position.x > 0.0 ? hr : -(hr + len);
  float ly = position.y * hr;
  vec3 p = c - dir * (rad * ${HALO_PULL.toFixed(3)}) + ax * lx + bx * ly;
  vQ = vec3(lx, ly, 0.0);
  float near = smoothstep(${NEAR_FADE0.toFixed(3)}, ${NEAR_FADE1.toFixed(3)}, dist);
  float speedGlow = min(sp * ${HALO_SPEED.toFixed(3)}, ${HALO_SPEED_MAX.toFixed(3)});
  float gh = g / (1.0 + 0.3 * g);                   // soft-compress high glow: many hot halos must not sum to white
  float inten = (aColor.a * ${HALO_BASE.toFixed(3)} + gh * ${HALO_GLOW.toFixed(3)} * 1.3 + speedGlow) * near * uGain * crowd;
  // trail body ~ the orb's own brightness spread over the streak (motion-blur energy), relative to inten
  float spread = pow((2.0 * rad) / max(2.0 * rad + len, 1e-6), 0.7);
  float body = (${TRAIL.toFixed(3)} * aColor.a + ${TRAIL_GLOW.toFixed(3)} * g) * spread * near * uGain;
  vShape = vec4(hr, max(rad, 1e-4), len, body / max(inten, 1e-4));   // (1e-4: still a normal fp16 number)
  vCol = aColor.rgb * inten;
  // hidden orb, or one already dimmed to nothing (near fade, crowding): degenerate quad, no fill cost
  if (rad <= 0.0 || inten + body < 0.002) p = c;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;

// Additive FX layers shade at mediump (fp16 on Quest): this math works on quad-local metres (<= ~0.25) and
// normalised radii. The statement follows three's highp prefix, so tone mapping / colour-space helpers stay highp.
const HALO_FS = /* glsl */`
precision mediump float;
varying vec3 vQ;
varying vec4 vShape;
varying vec3 vCol;
void main() {
  float hr = vShape.x, rad = vShape.y, len = vShape.z;
  float cx = clamp(vQ.x, -len, 0.0);
  float d = length(vec2(vQ.x - cx, vQ.y));            // distance to the streak segment
  float tail = len > 1e-5 ? -cx / len : 0.0;          // 0 at the orb .. 1 at the end of the trail
  float f = clamp(1.0 - d / hr, 0.0, 1.0);
  float halo = f * f;
  // keep the halo light off the orb's own face (it has its emissive core) so highlights stay crisp
  float s = length(vec2(vQ.x, vQ.y)) / rad;
  halo *= mix(0.22, 1.0, smoothstep(0.5, 1.15, s));
  // motion-blur body of the trail: an orb-wide core behind the orb
  float body = (1.0 - smoothstep(0.35 * rad, 1.05 * rad, d)) * smoothstep(0.4 * rad, 1.6 * rad, -vQ.x);
  float fade = 1.0 - tail;
  vec3 c = vCol * (halo * (0.3 + 0.7 * fade * fade) + body * vShape.w * fade);
  gl_FragColor = vec4(c, 0.0);                        // additive light only: alpha untouched (MR passthrough)
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// Blob aura: one soft billboard behind the resting blob (light bleeding into space around the cluster).
// Placed behind the blob's centre, so the orbs themselves occlude it and it only shows around the silhouette.
const AURA_VS = /* glsl */`
uniform vec4 uAura;       // xyz centre, w = blob radius
uniform float uAuraGain;
varying vec2 vUv;
void main() {
  vec3 c = (modelViewMatrix * vec4(uAura.xyz, 1.0)).xyz;
  float dist = length(c);
  vec3 dir = c / max(dist, 1e-4);
  vec3 right = cross(dir, vec3(0.0, 1.0, 0.0));
  float rl = length(right);
  right = rl > 1e-4 ? right / rl : vec3(1.0, 0.0, 0.0);
  vec3 up = cross(right, dir);
  float size = uAura.w * ${AURA_SIZE.toFixed(3)} + 0.03;
  vec3 p = c + dir * (uAura.w * 0.8) + (right * position.x + up * position.y) * size;
  vUv = position.xy;
  gl_Position = projectionMatrix * vec4(uAuraGain > 0.0 && dist > uAura.w * 1.5 ? p : c, 1.0);
}`;
const AURA_FS = /* glsl */`
precision mediump float;
uniform vec3 uAuraCol;
varying vec2 vUv;
void main() {
  float r = length(vUv);
  float f = clamp(1.0 - r, 0.0, 1.0);
  gl_FragColor = vec4(uAuraCol * (f * f * f), 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ---------------------------------------------------------------- geometry ---- */

/** Unit icosphere with shared vertices (IcosahedronGeometry is non-indexed: welding cuts vertex work ~6x). */
function weldedIcosphere(detail) {
  const src = new THREE.IcosahedronGeometry(1, detail);
  const pos = src.getAttribute('position');
  const map = new Map();
  const verts = [];
  const index = new Uint16Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const l = Math.hypot(x, y, z) || 1;
    x /= l; y /= l; z /= l;
    const k = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
    let id = map.get(k);
    if (id === undefined) { id = verts.length / 3; map.set(k, id); verts.push(x, y, z); }
    index[i] = id;
  }
  src.dispose();
  return { position: new Float32Array(verts), index };
}

const _cScratch = new Float32Array(3);

/* ---------------------------------------------------------------- view ---- */

export class OrbsView {
  /**
   * @param {object} sim   OrbSim (reads n, r, px/py/pz, vx/vy/vz, scale, glow, state, kind, seed, centroid)
   * @param {object|string} theme  a THEMES entry (or its id)
   */
  constructor(sim, theme) {
    this.sim = sim;
    const n = this.n = sim.n;
    this.r = sim.r;
    this.time = 0;
    this.passthrough = false;

    // ---- shared per-orb instanced attributes ----
    this._off = new Float32Array(n * 4);
    this._col = new Float32Array(n * 4);
    this._glow = new Float32Array(n);
    this._vel = new Float32Array(n * 4);           // xyz velocity, w = halo strength
    const aOffset = new THREE.InstancedBufferAttribute(this._off, 4).setUsage(THREE.DynamicDrawUsage);
    const aColor = new THREE.InstancedBufferAttribute(this._col, 4).setUsage(THREE.DynamicDrawUsage);
    const aGlow = new THREE.InstancedBufferAttribute(this._glow, 1).setUsage(THREE.DynamicDrawUsage);
    const aVel = new THREE.InstancedBufferAttribute(this._vel, 4).setUsage(THREE.DynamicDrawUsage);
    this._aOffset = aOffset; this._aColor = aColor; this._aGlow = aGlow; this._aVel = aVel;

    // ---- theme wave state ----
    this._from = new Float32Array(n * 4);           // rgb + emissive at the start of an orb's change
    this._to = new Float32Array(n * 4);             // target rgb + emissive
    this._hf = new Float32Array(n * 3);             // the same as HSV: the wave sweeps along the hue wheel
    this._ht = new Float32Array(n * 3);             // (cyan -> red goes via blue and magenta, never via grey)
    this._wStart = new Float32Array(n).fill(-1e9);   // time each orb starts its colour change
    this._waving = false;
    this._kind = new Uint8Array(n);                   // last seen kind/seed (vacuum re-rolls kinds on respawn)
    this._seed = new Uint8Array(n);
    this._gPrev = new Float32Array(n);              // last frame's sim glow (to detect sudden hits)
    this._kick = new Float32Array(n);               // 0..1 short "pop" after a sudden glow rise

    // ---- spheres ----
    const ico = weldedIcosphere(SPHERE_DETAIL);
    const sg = new THREE.InstancedBufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(ico.position, 3));
    sg.setIndex(new THREE.BufferAttribute(ico.index, 1));
    sg.setAttribute('aOffset', aOffset);
    sg.setAttribute('aColor', aColor);
    sg.setAttribute('aGlow', aGlow);
    sg.instanceCount = n;
    sg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this._u = {
      uKeyDir: { value: new THREE.Vector3().fromArray(KEY_DIR).normalize() },
      uKeyCol: { value: new THREE.Vector3().fromArray(KEY_COL) },
      uSky: { value: new THREE.Vector3() },
      uGround: { value: new THREE.Vector3() },
      uRefl: { value: new THREE.Vector3() },
      uRimTint: { value: new THREE.Vector3() },
      uIrid: { value: 0 },
      uDiffuse: { value: DIFFUSE },
    };
    this.sphereMaterial = new THREE.ShaderMaterial({
      name: 'OrbSphere', uniforms: this._u, vertexShader: SPHERE_VS, fragmentShader: SPHERE_FS,
    });
    this.spheres = new THREE.Mesh(sg, this.sphereMaterial);
    this.spheres.name = 'orbs';
    this.spheres.frustumCulled = false;

    // ---- halos / streaks ----
    const hg = new THREE.InstancedBufferGeometry();
    hg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    hg.setIndex([0, 1, 2, 0, 2, 3]);
    hg.setAttribute('aOffset', aOffset);
    hg.setAttribute('aColor', aColor);
    hg.setAttribute('aGlow', aGlow);
    hg.setAttribute('aVel', aVel);
    hg.instanceCount = n;
    hg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this._hu = { uGain: { value: HALO_GAIN } };
    this.haloMaterial = new THREE.ShaderMaterial({
      name: 'OrbHalo', uniforms: this._hu, vertexShader: HALO_VS, fragmentShader: HALO_FS,
      // premultiplied additive = blendFunc(ONE, ONE): adds light and leaves the framebuffer alpha alone, so in
      // passthrough (transparent background) a halo is pure light over the room, never a dark veil
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true, side: THREE.DoubleSide,
    });
    this.halos = new THREE.Mesh(hg, this.haloMaterial);
    this.halos.name = 'orb-halos';
    this.halos.frustumCulled = false;
    this.halos.renderOrder = 20;           // after the glass (env) and other transparent surfaces

    // ---- blob aura ----
    this._au = {
      uAura: { value: new THREE.Vector4(0, 1.15, -0.45, 0.1) },
      uAuraGain: { value: 0 },
      uAuraCol: { value: new THREE.Vector3() },
    };
    const ag = new THREE.BufferGeometry();
    ag.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    ag.setIndex([0, 1, 2, 0, 2, 3]);
    ag.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
    this.auraMaterial = new THREE.ShaderMaterial({
      name: 'OrbAura', uniforms: this._au, vertexShader: AURA_VS, fragmentShader: AURA_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, premultipliedAlpha: true, side: THREE.DoubleSide,
    });
    this.aura = new THREE.Mesh(ag, this.auraMaterial);
    this.aura.name = 'orb-aura';
    this.aura.frustumCulled = false;
    this.aura.renderOrder = 19;
    this.aura.visible = false;
    this._auraK = 0;
    // GPU warm-up: the aura's first draws happen on the landing page (as a degenerate quad, gain 0), not in the
    // middle of play. Counted in real draws, so frames stepped without rendering do not use it up.
    this._warm = WARM_DRAWS;
    this.aura.onAfterRender = () => { if (this._warm > 0) this._warm--; };

    this.object = new THREE.Group();
    this.object.name = 'OrbsView';
    this.object.add(this.spheres, this.halos, this.aura);

    // ---- theme-wide uniforms crossfade ----
    this._amb = { from: new Float32Array(13), to: new Float32Array(13), t: 1 };
    this._theme = null;
    this._pal = null;
    this._applyTheme(typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]), true);
  }

  /** Change the colour theme with a wave that starts at `origin` ({x,y,z}; default: blob centroid). */
  setTheme(theme, origin) {
    const t = typeof theme === 'string' ? themeById(theme) : (theme || THEMES[0]);
    let ox, oy, oz;
    const o = origin || this.sim.centroid || this.sim.anchor;
    if (o && Number.isFinite(o.x) && Number.isFinite(o.y) && Number.isFinite(o.z)) { ox = o.x; oy = o.y; oz = o.z; }
    else { ox = 0; oy = 1.15; oz = -0.45; }
    this._applyTheme(t, false, ox, oy, oz);
  }

  /** Mixed reality: neutral room-like ambient, slightly softer halos (additive light over a real room washes out). */
  setPassthrough(on) {
    this.passthrough = !!on;
    this._hu.uGain.value = HALO_GAIN * (this.passthrough ? 0.8 : 1);
    this._setAmbientTarget(false);
  }

  _applyTheme(theme, instant, ox = 0, oy = 0, oz = 0) {
    this._theme = theme;
    this._pal = paletteOf(theme);
    const s = this.sim, n = this.n, col = this._col, from = this._from, to = this._to, ws = this._wStart;
    const now = this.time;
    for (let i = 0; i < n; i++) {
      const k4 = i * 4;
      this._kind[i] = s.kind[i]; this._seed[i] = s.seed[i];
      this._targetColor(i, to, k4);
      if (instant) {
        col[k4] = to[k4]; col[k4 + 1] = to[k4 + 1]; col[k4 + 2] = to[k4 + 2]; col[k4 + 3] = to[k4 + 3];
        ws[i] = -1e9;
      } else {
        // start from what is on screen now, so a second theme change mid-wave stays smooth
        from[k4] = col[k4]; from[k4 + 1] = col[k4 + 1]; from[k4 + 2] = col[k4 + 2]; from[k4 + 3] = col[k4 + 3];
        this._waveHsv(i);
        let d = Math.hypot(s.px[i] - ox, s.py[i] - oy, s.pz[i] - oz);
        if (!Number.isFinite(d)) d = 0;
        ws[i] = now + Math.min(WAVE_MAX_DELAY, d * WAVE_S_PER_M);
      }
    }
    this._waving = !instant;
    this._aColor.needsUpdate = true;
    this._setAmbientTarget(instant);
  }

  /** HSV endpoints for orb i's colour change (grey ends borrow the other end's hue; shortest hue arc). */
  _waveHsv(i) {
    const k4 = i * 4, k3 = i * 3, f = this._from, t = this._to, hf = this._hf, ht = this._ht;
    rgbToHsv(f[k4], f[k4 + 1], f[k4 + 2], hf, k3);
    rgbToHsv(t[k4], t[k4 + 1], t[k4 + 2], ht, k3);
    if (hf[k3 + 1] < 0.08) hf[k3] = ht[k3];
    else if (ht[k3 + 1] < 0.08) ht[k3] = hf[k3];
    let dh = ht[k3] - hf[k3];
    if (dh > 0.5) dh -= 1; else if (dh <= -0.5) dh += 1;
    ht[k3] = hf[k3] + dh;
  }

  _targetColor(i, out, o) {
    const p = this._pal, sd = this.sim.seed[i] * 3, acc = this.sim.kind[i] === 1;
    const tab = acc ? p.accent : p.base;
    out[o] = tab[sd]; out[o + 1] = tab[sd + 1]; out[o + 2] = tab[sd + 2];
    out[o + 3] = p.glow * (acc ? ACCENT_EMIS : 1);
  }

  _setAmbientTarget(instant) {
    const p = this._pal, a = this._amb;
    // current -> from
    this._writeAmbient(a.from);
    const to = a.to;
    if (this.passthrough) {
      to.set([0.30, 0.31, 0.34, 0.10, 0.095, 0.09, 0.32, 0.33, 0.36], 0);
    } else {
      to.set(p.sky, 0); to.set(p.ground, 3); to.set(p.refl, 6);
    }
    to.set(p.rim, 9); to[12] = p.irid;
    a.t = instant ? 1 : 0;
    if (instant) this._ambientLerp(1);
  }

  _writeAmbient(out) {
    const u = this._u;
    u.uSky.value.toArray(out, 0); u.uGround.value.toArray(out, 3); u.uRefl.value.toArray(out, 6);
    u.uRimTint.value.toArray(out, 9); out[12] = u.uIrid.value;
  }

  _ambientLerp(k) {
    const a = this._amb, f = a.from, t = a.to, u = this._u;
    const e = k * k * (3 - 2 * k);
    u.uSky.value.set(f[0] + (t[0] - f[0]) * e, f[1] + (t[1] - f[1]) * e, f[2] + (t[2] - f[2]) * e);
    u.uGround.value.set(f[3] + (t[3] - f[3]) * e, f[4] + (t[4] - f[4]) * e, f[5] + (t[5] - f[5]) * e);
    u.uRefl.value.set(f[6] + (t[6] - f[6]) * e, f[7] + (t[7] - f[7]) * e, f[8] + (t[8] - f[8]) * e);
    u.uRimTint.value.set(f[9] + (t[9] - f[9]) * e, f[10] + (t[10] - f[10]) * e, f[11] + (t[11] - f[11]) * e);
    u.uIrid.value = f[12] + (t[12] - f[12]) * e;
  }

  /** Per frame: copy the sim state into the instanced attributes. `camera` is unused (billboards are per-eye in the GPU). */
  update(dt, camera) { // eslint-disable-line no-unused-vars
    if (!(dt > 0)) dt = 0; else if (dt > 0.1) dt = 0.1;
    this.time += dt;
    const now = this.time;
    const s = this.sim, n = this.n, R = this.r;
    const px = s.px, py = s.py, pz = s.pz, vx = s.vx, vy = s.vy, vz = s.vz;
    const scale = s.scale, glow = s.glow, state = s.state, kind = s.kind, seed = s.seed;
    const off = this._off, col = this._col, gl = this._glow, vel = this._vel;
    const from = this._from, to = this._to, ws = this._wStart;

    // theme-wide uniforms
    const a = this._amb;
    if (a.t < 1) { a.t = Math.min(1, a.t + dt / AMBIENT_FADE); this._ambientLerp(a.t); }

    let colorDirty = false, waving = false;
    const kickDecay = Math.exp(-KICK_DECAY * dt);
    for (let i = 0; i < n; i++) {
      const k4 = i * 4;
      // vacuum respawns re-roll kinds: snap the colour (the orb is popping in from scale 0)
      if (kind[i] !== this._kind[i] || seed[i] !== this._seed[i]) {
        this._kind[i] = kind[i]; this._seed[i] = seed[i];
        this._targetColor(i, to, k4);
        col[k4] = from[k4] = to[k4]; col[k4 + 1] = from[k4 + 1] = to[k4 + 1];
        col[k4 + 2] = from[k4 + 2] = to[k4 + 2]; col[k4 + 3] = from[k4 + 3] = to[k4 + 3];
        if (this._waving) this._waveHsv(i);
        colorDirty = true;
      }
      let pulse = 0;
      if (this._waving) {
        const w0 = ws[i];
        if (w0 > -1e8) {
          const u = (now - w0) / WAVE_DUR;
          if (u >= 1) {
            col[k4] = to[k4]; col[k4 + 1] = to[k4 + 1]; col[k4 + 2] = to[k4 + 2]; col[k4 + 3] = to[k4 + 3];
            ws[i] = -1e9;                       // done
            colorDirty = true;
          } else {
            waving = true;
            if (u > 0) {
              const e = u * u * (3 - 2 * u);
              const k3 = i * 3, hf = this._hf, ht = this._ht;
              hsvToRgb(hf[k3] + (ht[k3] - hf[k3]) * e, hf[k3 + 1] + (ht[k3 + 1] - hf[k3 + 1]) * e,
                hf[k3 + 2] + (ht[k3 + 2] - hf[k3 + 2]) * e, col, k4);
              col[k4 + 3] = from[k4 + 3] + (to[k4 + 3] - from[k4 + 3]) * e;
              pulse = Math.sin(Math.PI * u);
              colorDirty = true;
            }
          }
        }
      }
      const st = state[i];
      let sc = st === ST_DEAD ? 0 : scale[i];
      const x = px[i], y = py[i], z = pz[i];
      if (!(sc > 0) || x - x !== 0 || y - y !== 0 || z - z !== 0) sc = 0;   // NaN/Inf guard: hide, never draw garbage
      else if (sc > 4) sc = 4;
      off[k4] = sc > 0 ? x : 0; off[k4 + 1] = sc > 0 ? y : 0; off[k4 + 2] = sc > 0 ? z : 0;
      let g = glow[i];
      if (!(g >= 0)) g = 0; else if (g > 4) g = 4;
      // a sudden glow rise (touched, hit hard, blasted) gives a quick tactile pop: swell + flash, ~0.2 s
      const jump = g - this._gPrev[i];
      this._gPrev[i] = g;
      let kick = this._kick[i] * kickDecay;
      if (jump > KICK_JUMP) { const kk = Math.min(1, jump * KICK_GAIN); if (kk > kick) kick = kk; }
      this._kick[i] = kick;
      off[k4 + 3] = sc * R * (1 + WAVE_POP * pulse + KICK_SCALE * kick);
      if (st === ST_CONSUMING) g += CONSUME_GLOW;
      gl[i] = g + WAVE_GLOW * pulse + KICK_GLOW * kick;
      let ux = vx[i], uy = vy[i], uz = vz[i];
      if (ux - ux !== 0 || uy - uy !== 0 || uz - uz !== 0) { ux = 0; uy = 0; uz = 0; }   // NaN/Inf
      // Halo strength per orb: packed orbs (held ball, resting blob) overlap many halos, so each one is
      // dimmer; fast, scattered orbs get the full glow (comets after a blast).
      let crowd;
      if (st === ST_HELD) {
        crowd = -CROWD_HELD;                    // (the sign tells the halo shader: held, smaller halo)
        // held balls spin fast; streak them less so the ball reads as a solid glowing mass
        ux *= 0.6; uy *= 0.6; uz *= 0.6;
      } else {
        const sp = Math.sqrt(ux * ux + uy * uy + uz * uz);
        const t = sp <= CROWD_V0 ? 0 : sp >= CROWD_V1 ? 1 : (sp - CROWD_V0) / (CROWD_V1 - CROWD_V0);
        crowd = CROWD_SLOW + (1 - CROWD_SLOW) * t * t * (3 - 2 * t);
        if (st === ST_CONSUMING) crowd = CROWD_CONSUMING;
      }
      vel[k4] = ux; vel[k4 + 1] = uy; vel[k4 + 2] = uz; vel[k4 + 3] = crowd;
    }
    if (this._waving && !waving) this._waving = false;
    this._updateAura(dt);
    this._aOffset.needsUpdate = true;
    this._aGlow.needsUpdate = true;
    this._aVel.needsUpdate = true;
    if (colorDirty) this._aColor.needsUpdate = true;
  }

  /** Soft aura behind the resting blob: strength from how many free orbs sit packed around the centroid. */
  _updateAura(dt) {
    const s = this.sim, C = s.centroid;
    let rb = s.blobRadius;
    if (!C || !(rb > 0) || !Number.isFinite(C.x + C.y + C.z)) { this._hideAura(); return; }
    rb = Math.min(rb, 0.4);                             // orbs within 1.25 × this count toward the aura
    const r2 = (rb * 1.25) * (rb * 1.25), n = this.n, col = this._col, st = s.state;
    let cnt = 0, cr = 0, cg = 0, cb = 0;
    for (let i = 0; i < n; i++) {
      const t = st[i];
      if (t !== 0 && t !== 5) continue;                 // FREE or SPAWNING
      const dx = s.px[i] - C.x, dy = s.py[i] - C.y, dz = s.pz[i] - C.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      cnt++;
      const k4 = i * 4, e = col[k4 + 3];
      cr += col[k4] * e; cg += col[k4 + 1] * e; cb += col[k4 + 2] * e;
    }
    const target = cnt > 0 ? smoothstep(AURA_N0, AURA_N1, cnt) * smoothstep(AURA_R0, AURA_R1, rb) : 0;
    this._auraK += (target - this._auraK) * (1 - Math.exp(-4 * dt));   // ease, never pops
    // fading out and almost gone: stop drawing now, not after another 1-2 s of a big, nearly black quad
    if (target === 0 && this._auraK < AURA_OFF) this._auraK = 0;
    const k = this._auraK * AURA_GAIN * this._hu.uGain.value;
    if (!(k > 0.002 && cnt > 0)) { this._hideAura(); return; }   // (no orbs counted = black: nothing to draw)
    this.aura.visible = true;
    const inv = k / cnt;
    // the aura only exists for blobs tighter than AURA_R0 (target 0 beyond), so size it from at most that
    this._au.uAura.value.set(C.x, C.y, C.z, Math.min(rb, AURA_R0));
    this._au.uAuraCol.value.set(cr * inv, cg * inv, cb * inv);
    this._au.uAuraGain.value = 1;
  }

  /** Aura off; during the first draws it stays in the draw list as a degenerate quad (gain 0) to warm up. */
  _hideAura() {
    const warm = this._warm > 0;
    this.aura.visible = warm;
    if (warm) this._au.uAuraGain.value = 0;
  }

  /** Displayed linear colour of orb i (for FX that want to match an orb), written into `out` (array-like). */
  colorOf(i, out = _cScratch) {
    const k4 = i * 4;
    out[0] = this._col[k4]; out[1] = this._col[k4 + 1]; out[2] = this._col[k4 + 2];
    return out;
  }

  dispose() {
    this.spheres.geometry.dispose(); this.halos.geometry.dispose();
    this.sphereMaterial.dispose(); this.haloMaterial.dispose();
    this.aura.geometry.dispose(); this.auraMaterial.dispose();
  }
}
