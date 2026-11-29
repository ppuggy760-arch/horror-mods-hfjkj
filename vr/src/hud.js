// ORBHOLE — hud.js: floating text stacked above the blob, so it never covers the ball or your hands: the vacuum
// score just above it, a soft hint above and behind it (~0.65 m away, a few degrees below eye level) and a big
// mode title that flashes above that. The title fades while a vacuum stream runs, and the hint and title dim
// while a held ball is between them and your eyes.
//
//   const hud = new HUD(); scene.add(hud.object);
//   hud.update(dt, head, headFwd, sim)   every frame (sim may be null: uses the default anchor)
//   hud.hint(text, secs = 6)             '' / null hides; secs = Infinity keeps it until replaced
//   hud.title(text, sub)                 flashes for ~2.4 s
//   hud.setScore(score, combo)           the number pops when it changes; combo >= 2 shows "×N"
//   hud.showScore(bool)
//   hud.setTheme(theme)                  colour crossfade only (no canvas redraw)
//
// Text canvases are "channel masks" (see text.js): crisp fill in R, blurred glow in G, a soft dark backdrop in
// B, coloured by uniforms. They are redrawn only when the text changes (and once when the web fonts arrive).
// The score is a batch of glyph quads over a pre-rendered digit atlas: score changes never redraw anything.
// Draw calls: hint, title, score (each only while visible). Depth test is off (always readable).

import * as THREE from 'three';
import { THEMES, themeById, hexToRgb } from './config.js';
import {
  makeCanvasTexture, clearCanvas, onFontsReady, font, roundRect, fitFont, wrapText, drawSpaced, spacedWidth,
  FONT_DISPLAY, FONT_BODY, MASK_FILL, MASK_GLOW, MASK_SCRIM,
} from './text.js';

/* ---- tunables: placement (relative to the blob anchor; depth test is off, so nothing may sit in front of it) ---- */
const DEFAULT_ANCHOR = { x: 0, y: 1.15, z: -0.45 };
const BLOB_R_DEFAULT = 0.1, BLOB_R_MIN = 0.06, BLOB_R_MAX = 0.28;
const SCORE_UP = 0.095;           // m above the blob's top (in its plane)
const HINT_UP = 0.16;             // m above the blob's top ...
const HINT_TOWARD = -0.20;        // ... and this far behind it (away from the player): ~0.65 m from the eyes
const TITLE_UP = 0.27;            // m above the blob's top: above the hint, never overlapping it or the score
const TITLE_TOWARD = -0.20;       // behind the blob, like the hint
const FOLLOW_TAU = 0.3;           // s position smoothing (no jitter when the blob breathes)
const COLOR_TAU = 0.35;           // s theme crossfade
const RO_HUD = 940;               // after world effects, before the menu (950) and hands (1000)
const HUD_TEX_SCALE = 1.25;       // texels per logical px for the hint and title (the hint spans ~37°, ~900 px on a
                                  // Quest 3: 1225 texels is plenty with mipmaps; a mode change uploads 2.7 MB, not 6.9)
const SCRIM_K = 0.7;              // dark backdrop behind hint + title: white text stays legible over a bright room (MR)
const OCCLUDE_R = 0.2;            // m: a held ball this close to the eye -> text line dims the text ...
const OCCLUDE_DIM = 0.25;         // ... to this
const VAC_STREAM_MIN = 0.05;      // sim.inflow above this = a vacuum stream is running (the title fades out)
/* ---- tunables: hint ---- */
const HINT_PX_W = 980, HINT_PX_H = 220, HINT_W = 0.44;   // canvas logical px, plane width (m)
const HINT_FONT = 40, HINT_LINE = 52;     // ≈ 1.8 cm text at ~0.6 m: comfortably legible on a Quest 2
const HINT_IN = 0.5, HINT_OUT = 0.8, HINT_SWAP_OUT = 0.16;
/* ---- tunables: title ---- */
const TITLE_PX_W = 820, TITLE_PX_H = 260, TITLE_W = 0.4;
const TITLE_GLOW = 0.75, TITLE_GLOW_FLASH = 0.6;           // glow bloom (steady, extra at the start)
const TITLE_IN = 0.22, TITLE_HOLD = 1.55, TITLE_OUT = 0.65;
const TITLE_RISE = 0.016;
/* ---- tunables: score ---- */
const GLYPHS = '0123456789×';
const CELL_W = 124, CELL_H = 164, ATLAS_COLS = 6;         // digit atlas cells (logical px)
const DIGIT_FONT = 108;
const SCORE_H = 0.062;            // m: digit cell height
const COMBO_H = 0.036;
const MAX_DIGITS = 7, MAX_COMBO = 4;                     // "9999999", "×999"
const GROUP_GAP = 0.22;           // extra advance (in cell heights) between thousands groups
const POP_DECAY = 4.5, GROUP_POP = 0.16;
const SCORE_FADE = 5;             // 1/s
const COMBO_HOLD = 0.25;          // s the combo stays after the sim resets it

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const fin = (x) => Number.isFinite(x);
const finVec = (p) => p && fin(p.x) && fin(p.y) && fin(p.z);
const easeOutBack = (t) => { const c = 1.7; const u = t - 1; return 1 + (c + 1) * u * u * u + c * u * u; };
const easeOutCubic = (t) => 1 - (1 - t) * (1 - t) * (1 - t);

/* ---- shaders ---- */
const MASK_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const MASK_FRAG = /* glsl */`
uniform sampler2D uMap;
uniform vec3 uFill;
uniform vec3 uGlow;
uniform float uGlowK;
uniform float uScrimK;
uniform float uOpacity;
uniform float uSweep;      // -1 = off, else 0..1 position of a light sweep across the text
varying vec2 vUv;
void main() {
  vec4 m = texture2D(uMap, vUv, -0.3);         // premultiplied masks: r fill, g glow, b backdrop
  vec4 col = vec4(0.0, 0.0, 0.0, m.b * uScrimK);
  col = vec4(uFill * m.r, m.r) + col * (1.0 - m.r);
  col.rgb += uGlow * m.g * uGlowK;
  float band = exp(-pow((vUv.x - uSweep) * 7.0, 2.0)) * step(-0.5, uSweep);
  col.rgb += mix(uGlow, vec3(1.0), 0.6) * m.r * band * 0.9;
  gl_FragColor = col * uOpacity;
}`;

const DIGIT_VERT = /* glsl */`
attribute vec4 aGlyph;     // atlas uv: u0, v0 (top), u1, v1 (bottom)
attribute vec4 aPos;       // x, y (m, cell centre), cell height (m), colour mix (0 fill, 1 combo colour)
attribute vec4 aFx;        // alpha, pop, flash, unused
uniform float uAspect;     // cell width / height
varying vec2 vUv;
varying float vMix;
varying float vA;
varying float vFlash;
void main() {
  float s = aPos.z * (1.0 + 0.4 * aFx.y);
  vec2 p = aPos.xy + position.xy * vec2(s * uAspect, s);
  vUv = vec2(mix(aGlyph.x, aGlyph.z, uv.x), mix(aGlyph.w, aGlyph.y, uv.y));
  vMix = aPos.w; vA = aFx.x; vFlash = aFx.z;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 0.0, 1.0);
}`;

const DIGIT_FRAG = /* glsl */`
uniform sampler2D uMap;
uniform vec3 uFill;
uniform vec3 uGlow;
uniform vec3 uCombo;
uniform float uOpacity;
varying vec2 vUv;
varying float vMix;
varying float vA;
varying float vFlash;
void main() {
  vec4 m = texture2D(uMap, vUv, -0.3);
  vec3 fillC = mix(mix(uFill, uCombo, vMix), vec3(1.0), vFlash * 0.5);
  vec3 glowC = mix(uGlow, uCombo, vMix * 0.7);
  vec4 col = vec4(0.0, 0.0, 0.0, m.b * 0.5);
  col = vec4(fillC * m.r, m.r) + col * (1.0 - m.r);
  col.rgb += glowC * m.g * (0.75 + 0.9 * vFlash);
  gl_FragColor = col * (uOpacity * vA);
}`;

function hudMaterial(vert, frag, uniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: vert, fragmentShader: frag, uniforms,
    transparent: true, depthWrite: false, depthTest: false,
    premultipliedAlpha: true, blending: THREE.NormalBlending,
    toneMapped: false,
  });
}

// Soft dark backdrop behind text (blue mask channel), drawn as a blurred shadow of an off-canvas shape.
function scrim(ctx, x, y, w, h, r, blur) {
  ctx.save();
  ctx.shadowColor = MASK_SCRIM;
  ctx.shadowBlur = blur;
  ctx.shadowOffsetX = 10000;
  ctx.fillStyle = MASK_SCRIM;
  roundRect(ctx, x - 10000, y, w, h, r);
  ctx.fill();
  ctx.restore();
}

// Fill (R) + glow (G) for one text run with the current font.
function maskText(ctx, text, x, y, spacing, align, glowBlur) {
  ctx.save();
  ctx.fillStyle = MASK_GLOW;
  ctx.shadowColor = MASK_GLOW;
  ctx.shadowBlur = glowBlur;
  drawSpaced(ctx, text, x, y, spacing, align);
  ctx.restore();
  ctx.fillStyle = MASK_FILL;
  drawSpaced(ctx, text, x, y, spacing, align);
}

/* =============================================================================================== HUD */
export class HUD {
  constructor() {
    this.object = new THREE.Group();
    this.object.name = 'hud';
    this.time = 0;
    this.anchor = { x: DEFAULT_ANCHOR.x, y: DEFAULT_ANCHOR.y, z: DEFAULT_ANCHOR.z };
    this.blobR = BLOB_R_DEFAULT;
    this.placed = false;

    const t0 = THEMES[0];
    this.fill = new THREE.Vector3(1, 1, 1); this.fillT = new THREE.Vector3(1, 1, 1);
    this.glow = new THREE.Vector3(); this.glowT = new THREE.Vector3();
    this.combo = new THREE.Vector3(); this.comboT = new THREE.Vector3();
    this.setTheme(t0);
    this.fill.copy(this.fillT); this.glow.copy(this.glowT); this.combo.copy(this.comboT);

    // ---- hint
    this.hintC = makeCanvasTexture(HINT_PX_W, HINT_PX_H, HUD_TEX_SCALE);
    this.hintMat = hudMaterial(MASK_VERT, MASK_FRAG, {
      uMap: { value: this.hintC.texture }, uFill: { value: this.fill }, uGlow: { value: this.glow },
      uGlowK: { value: 0.5 }, uScrimK: { value: SCRIM_K }, uOpacity: { value: 0 }, uSweep: { value: -1 },
    });
    this.hintMesh = new THREE.Mesh(new THREE.PlaneGeometry(HINT_W, HINT_W * HINT_PX_H / HINT_PX_W), this.hintMat);
    this.hintMesh.renderOrder = RO_HUD;
    this.hintMesh.frustumCulled = false;
    this.hintMesh.visible = false;
    this.object.add(this.hintMesh);
    this._hint = { text: '', next: null, nextSecs: 0, a: 0, t: 0, secs: 0, phase: 'off' };

    // ---- title
    this.titleC = makeCanvasTexture(TITLE_PX_W, TITLE_PX_H, HUD_TEX_SCALE);
    this.titleMat = hudMaterial(MASK_VERT, MASK_FRAG, {
      uMap: { value: this.titleC.texture }, uFill: { value: this.fill }, uGlow: { value: this.glow },
      uGlowK: { value: TITLE_GLOW }, uScrimK: { value: SCRIM_K }, uOpacity: { value: 0 }, uSweep: { value: -1 },
    });
    this.titleMesh = new THREE.Mesh(new THREE.PlaneGeometry(TITLE_W, TITLE_W * TITLE_PX_H / TITLE_PX_W), this.titleMat);
    this.titleMesh.renderOrder = RO_HUD + 1;
    this.titleMesh.frustumCulled = false;
    this.titleMesh.visible = false;
    this.titleGroup = new THREE.Group();
    this.titleGroup.add(this.titleMesh);
    this.object.add(this.titleGroup);
    this._title = { text: '', sub: '', t: 99, on: false };
    // getting out of the way: title fade for a vacuum stream, dimming while a held ball is in the line of sight
    this.titleVac = 1; this.hintDim = 1; this.titleDim = 1;

    // ---- score
    this.digitC = makeCanvasTexture(CELL_W * ATLAS_COLS, CELL_H * Math.ceil(GLYPHS.length / ATLAS_COLS));
    this.adv = new Float32Array(GLYPHS.length);     // advance per glyph, in cell heights
    this.glyphUV = new Float32Array(GLYPHS.length * 4);
    const NI = MAX_DIGITS + MAX_COMBO;
    const g = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('uv', quad.getAttribute('uv'));
    this.gArr = new Float32Array(NI * 4);
    this.pArr = new Float32Array(NI * 4);
    this.fArr = new Float32Array(NI * 4);
    this.gAttr = new THREE.InstancedBufferAttribute(this.gArr, 4).setUsage(THREE.DynamicDrawUsage);
    this.pAttr = new THREE.InstancedBufferAttribute(this.pArr, 4).setUsage(THREE.DynamicDrawUsage);
    this.fAttr = new THREE.InstancedBufferAttribute(this.fArr, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aGlyph', this.gAttr);
    g.setAttribute('aPos', this.pAttr);
    g.setAttribute('aFx', this.fAttr);
    g.instanceCount = NI;
    this.digitMat = hudMaterial(DIGIT_VERT, DIGIT_FRAG, {
      uMap: { value: this.digitC.texture }, uFill: { value: this.fill }, uGlow: { value: this.glow },
      uCombo: { value: this.combo }, uOpacity: { value: 0 }, uAspect: { value: CELL_W / CELL_H },
    });
    this.scoreMesh = new THREE.Mesh(g, this.digitMat);
    this.scoreMesh.renderOrder = RO_HUD + 2;
    this.scoreMesh.frustumCulled = false;
    this.scoreMesh.visible = false;
    this.scoreGroup = new THREE.Group();
    this.scoreGroup.add(this.scoreMesh);
    this.object.add(this.scoreGroup);
    // per-slot state: glyph index (-1 empty), pop, flash
    this.sGlyph = new Int8Array(NI).fill(-1);
    this.sPop = new Float32Array(NI);
    this.sFlash = new Float32Array(NI);
    this.digits = new Int8Array(MAX_DIGITS);
    this._score = { value: 0, combo: 0, shown: false, a: 0, pop: 0, comboA: 0, comboT: 0, comboShown: 0, dirty: true };

    this._drawDigits();
    this._unfont = onFontsReady(() => { this._drawDigits(); this._redrawHint(); this._redrawTitle(); });
  }

  /* ---------------------------------------------------------------- public API */
  hint(text, secs = 6) {
    const H = this._hint;
    const s = text == null ? '' : String(text);
    const dur = fin(secs) || secs === Infinity ? Math.max(0, secs) : 6;
    if (!s || dur <= 0) { if (H.phase !== 'off') H.phase = 'out'; H.next = null; return; }
    if (s === H.text && (H.phase === 'in' || H.phase === 'hold')) { H.secs = dur; H.t = 0; return; }
    if (H.phase === 'off' || H.a < 0.02) { this._showHint(s, dur); return; }
    H.next = s; H.nextSecs = dur; H.phase = 'swap';
  }

  title(text, sub = '') {
    const T = this._title;
    T.text = text == null ? '' : String(text);
    T.sub = sub == null ? '' : String(sub);
    if (!T.text) { T.on = false; T.t = 99; return; }
    this._redrawTitle();
    T.t = 0; T.on = true;
  }

  setScore(score, combo = 0) {
    const S = this._score;
    const v = fin(score) ? clamp(Math.floor(score), 0, 9999999) : 0;
    const c = fin(combo) ? clamp(Math.floor(combo), 0, 999) : 0;
    if (v !== S.value) {
      if (v > S.value) S.pop = 1;
      this._setDigits(v);
      S.value = v;
      S.dirty = true;
    }
    if (c !== S.combo) {
      if (c >= 2) {
        S.comboShown = c; S.comboT = COMBO_HOLD;
        this.sPop[MAX_DIGITS] = 1;
        for (let k = 1; k < MAX_COMBO; k++) this.sPop[MAX_DIGITS + k] = 0.8;
      }
      S.combo = c;
      S.dirty = true;
    }
  }

  showScore(on) { this._score.shown = !!on; }

  setTheme(theme) {
    const t = typeof theme === 'string' ? themeById(theme) : theme || THEMES[0];
    const g = hexToRgb(t.floor || '#ffffff'), hnd = hexToRgb(t.hand || '#ffffff');
    const acc = hexToRgb((t.accent && t.accent[0]) || t.floor || '#ffffff');
    this.glowT.set(g[0], g[1], g[2]);
    this.fillT.set(0.93 + 0.07 * hnd[0], 0.93 + 0.07 * hnd[1], 0.93 + 0.07 * hnd[2]);
    // the combo uses the accent orb colour; very dark or near-white accents fall back to the glow colour
    const lum = 0.2126 * acc[0] + 0.7152 * acc[1] + 0.0722 * acc[2];
    const c = lum > 0.92 || lum < 0.12 ? g : acc;
    this.comboT.set(c[0], c[1], c[2]);
  }

  dispose() {
    if (this._unfont) this._unfont();
    for (const m of [this.hintMesh, this.titleMesh, this.scoreMesh]) { m.geometry.dispose(); m.material.dispose(); }
    this.hintC.texture.dispose(); this.titleC.texture.dispose(); this.digitC.texture.dispose();
  }

  /* ---------------------------------------------------------------- frame */
  update(dt, head, headFwd, sim) {
    dt = fin(dt) ? clamp(dt, 0, 0.1) : 0;
    this.time += dt;
    const kc = 1 - Math.exp(-dt / COLOR_TAU);
    this.fill.lerp(this.fillT, kc); this.glow.lerp(this.glowT, kc); this.combo.lerp(this.comboT, kc);

    // follow the blob anchor
    const an = sim && finVec(sim.anchor) ? sim.anchor : DEFAULT_ANCHOR;
    const br = sim && fin(sim.blobRadius) ? clamp(sim.blobRadius, BLOB_R_MIN, BLOB_R_MAX) : BLOB_R_DEFAULT;
    const kf = this.placed ? 1 - Math.exp(-dt / FOLLOW_TAU) : 1;
    this.anchor.x += (an.x - this.anchor.x) * kf;
    this.anchor.y += (an.y - this.anchor.y) * kf;
    this.anchor.z += (an.z - this.anchor.z) * kf;
    this.blobR += (br - this.blobR) * kf;
    this.placed = true;
    const A = this.anchor;
    const hd = finVec(head) ? head : { x: A.x, y: A.y + 0.3, z: A.z + 0.45 };
    let tx = hd.x - A.x, tz = hd.z - A.z;
    const tl = Math.hypot(tx, tz);
    if (tl > 1e-4) { tx /= tl; tz /= tl; } else { tx = 0; tz = 1; }

    // the title makes way for a vacuum stream (it would sit right in its path)
    const inf = sim && sim.inflow ? Math.max(fin(sim.inflow[0]) ? sim.inflow[0] : 0, fin(sim.inflow[1]) ? sim.inflow[1] : 0) : 0;
    const vac = !!sim && sim.mode === 'vacuum' && inf > VAC_STREAM_MIN;
    this.titleVac += ((vac ? 0 : 1) - this.titleVac) * (1 - Math.exp(-dt * (vac ? 10 : 3)));

    this._updateHint(dt, A, tx, tz, hd, sim);
    this._updateTitle(dt, A, tx, tz, hd, sim);
    this._updateScore(dt, A, hd);
  }

  // Is a held ball (a core with orbs held) within OCCLUDE_R of the segment from the eyes to p?
  _occluded(hd, p, sim) {
    if (!sim || !sim.core || !sim.held) return false;
    const sx = p.x - hd.x, sy = p.y - hd.y, sz = p.z - hd.z;
    const L2 = sx * sx + sy * sy + sz * sz;
    if (!(L2 > 1e-8)) return false;
    for (let k = 0; k < 2; k++) {
      const c = sim.core[k];
      if (!(sim.held[k] > 0) || !finVec(c)) continue;
      const cx = c.x - hd.x, cy = c.y - hd.y, cz = c.z - hd.z;
      const t = clamp01((cx * sx + cy * sy + cz * sz) / L2);
      const dx = cx - sx * t, dy = cy - sy * t, dz = cz - sz * t;
      if (dx * dx + dy * dy + dz * dz < OCCLUDE_R * OCCLUDE_R) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------- hint */
  _showHint(text, secs) {
    const H = this._hint;
    H.text = text; H.secs = secs; H.t = 0; H.phase = 'in'; H.next = null;
    this._redrawHint();
  }

  _redrawHint() {
    const H = this._hint, ct = this.hintC, ctx = ct.ctx;
    clearCanvas(ct);
    if (!H.text) { ct.texture.needsUpdate = true; return; }
    ctx.globalCompositeOperation = 'lighter';
    ctx.textBaseline = 'middle';
    // shrink long lines a little (down to 80%) before wrapping them
    let size = HINT_FONT;
    for (const l of H.text.split('\n')) size = Math.min(size, fitFont(ctx, l, HINT_PX_W - 110, 500, HINT_FONT, FONT_BODY, Math.round(HINT_FONT * 0.8)));
    ctx.font = font(500, size, FONT_BODY);
    let lines = wrapText(ctx, H.text, HINT_PX_W - 110);
    if (lines.length > 3) lines = lines.slice(0, 3);
    let w = 0;
    for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
    const lh = HINT_LINE * size / HINT_FONT, th = lines.length * lh;
    const cy = HINT_PX_H / 2;
    scrim(ctx, (HINT_PX_W - w) / 2 - 36, cy - th / 2 - 16, w + 72, th + 32, 40, 30);
    lines.forEach((l, k) => maskText(ctx, l, HINT_PX_W / 2, cy - th / 2 + lh * (k + 0.5) + 1, 0, 'center', 16));
    ct.texture.needsUpdate = true;
  }

  _updateHint(dt, A, tx, tz, hd, sim) {
    const H = this._hint;
    H.t += dt;
    switch (H.phase) {
      case 'in': H.a = Math.min(1, H.a + dt / HINT_IN); if (H.a >= 1) { H.phase = 'hold'; H.t = 0; } break;
      case 'hold': if (H.secs !== Infinity && H.t >= H.secs) H.phase = 'out'; break;
      case 'out': H.a = Math.max(0, H.a - dt / HINT_OUT); if (H.a <= 0) { H.phase = 'off'; H.text = ''; } break;
      case 'swap':
        H.a = Math.max(0, H.a - dt / HINT_SWAP_OUT);
        if (H.a <= 0) { if (H.next) this._showHint(H.next, H.nextSecs); else H.phase = 'off'; }
        break;
      default: H.a = 0;
    }
    const m = this.hintMesh;
    m.visible = H.a > 0.002;
    if (!m.visible) { this.hintDim = 1; return; }
    const e = easeOutCubic(H.a);
    m.position.set(A.x + tx * HINT_TOWARD, A.y + this.blobR + HINT_UP - 0.01 * (1 - e), A.z + tz * HINT_TOWARD);
    m.lookAt(hd.x, hd.y, hd.z);
    const dim = this._occluded(hd, m.position, sim) ? OCCLUDE_DIM : 1;
    this.hintDim += (dim - this.hintDim) * (1 - Math.exp(-dt * 8));
    this.hintMat.uniforms.uOpacity.value = e * this.hintDim;
  }

  /* ---------------------------------------------------------------- title */
  _redrawTitle() {
    const T = this._title, ct = this.titleC, ctx = ct.ctx;
    clearCanvas(ct);
    if (!T.text) { ct.texture.needsUpdate = true; return; }
    ctx.globalCompositeOperation = 'lighter';
    ctx.textBaseline = 'alphabetic';
    const title = T.text.toUpperCase();
    const size = fitFont(ctx, title, TITLE_PX_W - 120, 800, 76, FONT_DISPLAY, 30);
    const sp = size * 0.06;
    const tw = spacedWidth(ctx, title, sp);
    ctx.font = font(500, 30, FONT_BODY);
    const sub = T.sub ? T.sub.toUpperCase() : '';
    const sw = sub ? spacedWidth(ctx, sub, 4) : 0;
    const w = Math.max(tw, sw);
    const base = sub ? 128 : 150;
    scrim(ctx, (TITLE_PX_W - w) / 2 - 40, base - size * 0.95, w + 80, sub ? size + 74 : size + 30, 44, 36);
    ctx.font = font(800, size, FONT_DISPLAY);
    maskText(ctx, title, TITLE_PX_W / 2, base, sp, 'center', 22);
    if (sub) {
      ctx.font = font(500, 30, FONT_BODY);
      maskText(ctx, sub, TITLE_PX_W / 2, base + 56, 4, 'center', 10);
    }
    ct.texture.needsUpdate = true;
  }

  _updateTitle(dt, A, tx, tz, hd, sim) {
    const T = this._title;
    T.t += dt;
    const m = this.titleMesh;
    const end = TITLE_IN + TITLE_HOLD + TITLE_OUT;
    if (!T.on || T.t >= end) { T.on = false; m.visible = false; this.titleDim = 1; return; }
    m.visible = this.titleVac > 0.003;
    let a, s, rise = 0;
    if (T.t < TITLE_IN) {
      const k = T.t / TITLE_IN;
      a = easeOutCubic(k); s = 0.86 + 0.14 * easeOutBack(k);
    } else if (T.t < TITLE_IN + TITLE_HOLD) { a = 1; s = 1; }
    else {
      const k = (T.t - TITLE_IN - TITLE_HOLD) / TITLE_OUT;
      a = 1 - easeOutCubic(k); s = 1 + 0.04 * k; rise = TITLE_RISE * easeOutCubic(k);
    }
    const u = this.titleMat.uniforms;
    const sweepK = (T.t - 0.08) / 0.75;
    u.uSweep.value = sweepK > 0 && sweepK < 1 ? -0.2 + 1.4 * sweepK : -1;
    u.uGlowK.value = TITLE_GLOW + TITLE_GLOW_FLASH * Math.max(0, 1 - T.t / 0.6);
    const G = this.titleGroup;
    G.position.set(A.x + tx * TITLE_TOWARD, A.y + this.blobR + TITLE_UP + rise, A.z + tz * TITLE_TOWARD);
    G.lookAt(hd.x, hd.y, hd.z);
    G.scale.setScalar(s);
    const dim = this._occluded(hd, G.position, sim) ? OCCLUDE_DIM : 1;
    this.titleDim += (dim - this.titleDim) * (1 - Math.exp(-dt * 8));
    u.uOpacity.value = a * this.titleVac * this.titleDim;
  }

  /* ---------------------------------------------------------------- score */
  _drawDigits() {
    const ct = this.digitC, ctx = ct.ctx;
    clearCanvas(ct);
    ctx.globalCompositeOperation = 'lighter';
    ctx.textBaseline = 'middle';
    const W = ct.w, H = ct.h;
    for (let k = 0; k < GLYPHS.length; k++) {
      const ch = GLYPHS[k];
      const cx = (k % ATLAS_COLS) * CELL_W, cy = Math.floor(k / ATLAS_COLS) * CELL_H;
      ctx.save();
      ctx.beginPath(); ctx.rect(cx, cy, CELL_W, CELL_H); ctx.clip();
      const isX = ch === '×';
      ctx.font = font(isX ? 600 : 700, isX ? DIGIT_FONT * 0.78 : DIGIT_FONT, FONT_DISPLAY);
      scrim(ctx, cx + 18, cy + 34, CELL_W - 36, CELL_H - 68, 30, 22);
      maskText(ctx, ch, cx + CELL_W / 2, cy + CELL_H / 2 + 4, 0, 'center', 18);
      const w = ctx.measureText(ch).width;
      ctx.restore();
      this.adv[k] = (w + (isX ? 4 : 2)) / CELL_H;
      const o = k * 4;
      this.glyphUV[o] = cx / W; this.glyphUV[o + 1] = 1 - cy / H;
      this.glyphUV[o + 2] = (cx + CELL_W) / W; this.glyphUV[o + 3] = 1 - (cy + CELL_H) / H;
    }
    ct.texture.needsUpdate = true;
    this._score.dirty = true;
  }

  // Splits v into digits (most significant first) in this.digits; returns the count. Marks changed digits.
  _setDigits(v) {
    const d = this.digits;
    let n = 0, x = v;
    const tmp = this._tmpDigits || (this._tmpDigits = new Int8Array(MAX_DIGITS));
    do { tmp[n++] = x % 10; x = Math.floor(x / 10); } while (x > 0 && n < MAX_DIGITS);
    for (let k = 0; k < MAX_DIGITS; k++) {
      const nd = k < n ? tmp[n - 1 - k] : -1;
      if (nd !== d[k]) { this.sPop[k] = nd >= 0 ? 1 : 0; this.sFlash[k] = 1; }
      d[k] = nd;
    }
    this.nDigits = n;
    return n;
  }

  _glyphTo(gi, o) {
    const u = this.glyphUV, g = this.gArr, k = gi * 4;
    g[o] = u[k]; g[o + 1] = u[k + 1]; g[o + 2] = u[k + 2]; g[o + 3] = u[k + 3];
  }

  _layoutScore() {
    const S = this._score;
    if (this.nDigits === undefined) this._setDigits(S.value);
    const n = this.nDigits;
    // total width of the score (in metres) with a small gap between thousands groups
    let w = 0;
    for (let k = 0; k < n; k++) {
      w += this.adv[this.digits[k]] * SCORE_H;
      const fromEnd = n - 1 - k;
      if (fromEnd > 0 && fromEnd % 3 === 0) w += GROUP_GAP * SCORE_H * 0.35;
    }
    let x = -w / 2;
    for (let k = 0; k < MAX_DIGITS; k++) {
      const o = k * 4;
      const gi = k < n ? this.digits[k] : -1;
      this.sGlyph[k] = gi;
      if (gi < 0) { this.fArr[o] = 0; continue; }
      const a = this.adv[gi] * SCORE_H;
      this._glyphTo(gi, o);
      this.pArr[o] = x + a / 2; this.pArr[o + 1] = 0; this.pArr[o + 2] = SCORE_H; this.pArr[o + 3] = 0;
      x += a;
      const fromEnd = n - 1 - k;
      if (fromEnd > 0 && fromEnd % 3 === 0) x += GROUP_GAP * SCORE_H * 0.35;
    }
    // combo "×N" to the right, sitting low
    const c = S.comboShown;
    let cn = 0;
    const cd = this._comboDigits || (this._comboDigits = new Int8Array(MAX_COMBO));
    if (c >= 2) {
      cd[cn++] = 10;
      let t = c, m = 0;
      const tmp = this._tmpDigits;
      do { tmp[m++] = t % 10; t = Math.floor(t / 10); } while (t > 0 && m < MAX_COMBO - 1);
      for (let k = m - 1; k >= 0; k--) cd[cn++] = tmp[k];
    }
    let cx = w / 2 + COMBO_H * 0.25;
    for (let k = 0; k < MAX_COMBO; k++) {
      const s = MAX_DIGITS + k, o = s * 4;
      const gi = k < cn ? cd[k] : -1;
      this.sGlyph[s] = gi;
      if (gi < 0) { this.fArr[o] = 0; continue; }
      const a = this.adv[gi] * COMBO_H * (gi === 10 ? 0.9 : 1);
      this._glyphTo(gi, o);
      this.pArr[o] = cx + a / 2; this.pArr[o + 1] = -(SCORE_H - COMBO_H) * 0.28; this.pArr[o + 2] = COMBO_H; this.pArr[o + 3] = 1;
      cx += a;
    }
    this.gAttr.needsUpdate = true;
    this.pAttr.needsUpdate = true;
    S.dirty = false;
  }

  _updateScore(dt, A, hd) {
    const S = this._score;
    S.a += ((S.shown ? 1 : 0) - S.a) * (1 - Math.exp(-dt * SCORE_FADE));
    if (!S.shown && S.a < 0.003) S.a = 0;
    const m = this.scoreMesh;
    m.visible = S.a > 0.003;
    if (!m.visible) return;
    // the combo fades out a moment after it stops (the sim resets it 1.2 s after the last pop)
    if (S.combo < 2) S.comboT = Math.max(0, S.comboT - dt);
    const comboTarget = S.combo >= 2 || S.comboT > 0 ? 1 : 0;
    S.comboA += (comboTarget - S.comboA) * (1 - Math.exp(-dt * (comboTarget ? 14 : 6)));
    if (S.comboA < 0.01 && comboTarget === 0 && S.comboShown) { S.comboShown = 0; S.dirty = true; }
    if (S.dirty) this._layoutScore();
    S.pop = Math.max(0, S.pop - dt * POP_DECAY);
    for (let k = 0; k < MAX_DIGITS + MAX_COMBO; k++) {
      this.sPop[k] = Math.max(0, this.sPop[k] - dt * POP_DECAY);
      this.sFlash[k] = Math.max(0, this.sFlash[k] - dt * 3);
      const o = k * 4;
      if (this.sGlyph[k] < 0) { this.fArr[o] = 0; continue; }
      const isCombo = k >= MAX_DIGITS;
      this.fArr[o] = isCombo ? S.comboA : 1;
      this.fArr[o + 1] = easeOutCubic(this.sPop[k]) * (isCombo ? 0.45 : 0.22);
      this.fArr[o + 2] = this.sFlash[k];
    }
    this.fAttr.needsUpdate = true;
    this.digitMat.uniforms.uOpacity.value = S.a;
    const G = this.scoreGroup;
    G.position.set(A.x, A.y + this.blobR + SCORE_UP, A.z);
    G.lookAt(hd.x, hd.y, hd.z);
    G.scale.setScalar(1 + GROUP_POP * easeOutCubic(S.pop));
  }
}
