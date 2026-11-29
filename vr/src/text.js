// ORBHOLE — text.js: canvas text -> crisp textures for the in-VR UI (menu.js, hud.js).
//
//   FONT_DISPLAY, FONT_BODY            CSS font stacks (Unbounded / Space Grotesk, system fallbacks)
//   TEX_SCALE                          default texels per logical px (2). Pass a smaller `scale` where the texture
//                                      covers fewer headset pixels than 2x gives: the HUD hint / title use 1.25 and
//                                      the menu atlas 1.5 (each ~1.2-1.3x the Quest 3's pixels at their distance),
//                                      which cuts what a redraw uploads and what the textures hold by 44-61%.
//   makeCanvasTexture(w, h, scale?)    -> { canvas, ctx, texture, w, h, scale }: ctx is pre-scaled, so draw in
//                                      logical px. Mipmapped, max anisotropy, premultiplied upload (mipmaps +
//                                      anisotropy keep small text legible at 0.4-0.7 m whatever the scale).
//   onFontsReady(cb) -> unsubscribe    cb() once the UI fonts have loaded (and again if late fonts arrive)
//   font(weight, size, family)         canvas font string
//   roundRect(ctx, x, y, w, h, r)      rounded-rect path (no fill)
//   fitFont(ctx, text, maxW, weight, size, family, minSize)  largest size <= size that fits maxW
//   wrapText(ctx, text, maxW)          lines (respects '\n'); ctx.font must be set
//   drawSpaced(ctx, text, x, y, spacing, align)   text with letter-spacing (works where ctx.letterSpacing doesn't)
//   rgba(hex, a), mixHex(a, b, t), hexToRgb01 re-export
//   MASK_FILL / MASK_GLOW / MASK_SCRIM colour strings for "channel mask" canvases (see below)
//
// Textures here are uploaded PREMULTIPLIED (texture.premultiplyAlpha = true) and tagged NoColorSpace: the UI is
// authored in sRGB and composited by our own tiny shaders in sRGB space, exactly like the 2D canvas would, and
// written straight to the (sRGB-encoded RGBA8) framebuffer — both on desktop and in WebXR, where three.js renders
// into an RGBA8 projection layer and encodes in the shader. No dark fringes, no tone-mapping shift on white text.
//
// "Channel mask" canvases (hud.js): draw the crisp text fill in pure red, its blurred glow in pure green and a
// soft backdrop in pure blue with globalCompositeOperation 'lighter'. Uploaded premultiplied, R/G/B are then
// plain coverage masks, and the shader colours them with uniforms: a theme change never redraws a canvas.

import * as THREE from 'three';
import { hexToRgb } from './config.js';

export const FONT_DISPLAY = "'Unbounded', 'Space Grotesk', 'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', Arial, sans-serif";
export const FONT_BODY = "'Space Grotesk', 'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', Arial, sans-serif";
export const TEX_SCALE = 2;
export const MAX_ANISOTROPY = 16;   // three.js clamps this to the GPU's maximum

export const MASK_FILL = '#ff0000';
export const MASK_GLOW = '#00ff00';
export const MASK_SCRIM = '#0000ff';

// Fonts the UI canvases use (weights must match the Google Fonts request in index.html).
const FONT_FACES = [
  '800 64px "Unbounded"', '700 64px "Unbounded"', '500 64px "Unbounded"',
  '400 32px "Space Grotesk"', '500 32px "Space Grotesk"', '600 32px "Space Grotesk"', '700 32px "Space Grotesk"',
];

/* ---- fonts ---- */
const fontWaiters = new Set();
let fontsState = 0;            // 0 not started, 1 loading, 2 loaded
let fontRetry = 0;

function fireFonts() {
  for (const cb of fontWaiters) {
    try { cb(); } catch (e) { console.warn('[text] font redraw failed', e); }
  }
}

function kickFonts() {
  if (fontsState) return;
  fontsState = 1;
  const fs = typeof document !== 'undefined' ? document.fonts : null;
  if (!fs || !fs.load) { fontsState = 2; return; }
  const all = FONT_FACES.map((f) => fs.load(f).catch(() => null));
  Promise.all(all).then(() => fs.ready).catch(() => null).then(() => {
    fontsState = 2;
    fireFonts();
  });
  // The stylesheet may arrive after we asked (slow network): redraw when more faces finish loading.
  if (fs.addEventListener) {
    fs.addEventListener('loadingdone', () => {
      if (fontsState !== 2 || fontRetry > 6) return;
      fontRetry++;
      fireFonts();
    });
  }
}

/** Calls cb() once the UI fonts are ready (right away, async, if they already are). Returns an unsubscribe. */
export function onFontsReady(cb) {
  fontWaiters.add(cb);
  kickFonts();
  if (fontsState === 2) Promise.resolve().then(() => { if (fontWaiters.has(cb)) cb(); });
  return () => fontWaiters.delete(cb);
}

/* ---- canvas textures ---- */
export function makeCanvasTexture(w, h, scale = TEX_SCALE) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;   // sRGB values, composited in sRGB space by our shaders
  texture.premultiplyAlpha = true;
  texture.anisotropy = MAX_ANISOTROPY;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return { canvas, ctx, texture, w, h, scale };
}

/** Clears the whole canvas (ignores the current transform). */
export function clearCanvas(ct) {
  const { ctx, canvas, scale } = ct;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
}

/* ---- drawing helpers ---- */
export function font(weight, size, family = FONT_BODY) {
  return `${weight} ${size}px ${family}`;
}

export function roundRect(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Largest font size <= size (down to minSize) at which text fits in maxW. Leaves ctx.font set. */
export function fitFont(ctx, text, maxW, weight, size, family = FONT_BODY, minSize = 8) {
  let s = size;
  ctx.font = font(weight, s, family);
  while (s > minSize && ctx.measureText(text).width > maxW) {
    s -= 1;
    ctx.font = font(weight, s, family);
  }
  return s;
}

/** Word-wraps text (explicit '\n' always breaks) to lines no wider than maxW with the current ctx.font. */
export function wrapText(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) { out.push(''); continue; }
    let line = words[0];
    for (let i = 1; i < words.length; i++) {
      const t = line + ' ' + words[i];
      if (ctx.measureText(t).width <= maxW) line = t;
      else { out.push(line); line = words[i]; }
    }
    out.push(line);
  }
  return out;
}

/** Width of text drawn with extra letter spacing (px between glyphs). */
export function spacedWidth(ctx, text, spacing) {
  if (!spacing) return ctx.measureText(text).width;
  let w = 0;
  for (const ch of text) w += ctx.measureText(ch).width + spacing;
  return w - spacing;
}

/** fillText with letter spacing; align 'left' | 'center' | 'right'. Uses the current fill/shadow state. */
export function drawSpaced(ctx, text, x, y, spacing = 0, align = 'left') {
  const prev = ctx.textAlign;
  if (!spacing) {
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
    ctx.textAlign = prev;
    return;
  }
  const w = spacedWidth(ctx, text, spacing);
  let cx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
  ctx.textAlign = 'left';
  for (const ch of text) {
    ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + spacing;
  }
  ctx.textAlign = prev;
}

export function rgba(hex, a = 1) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
}

export function mixHex(a, b, t) {
  const A = hexToRgb(a), B = hexToRgb(b);
  const h = (i) => Math.round((A[i] + (B[i] - A[i]) * t) * 255).toString(16).padStart(2, '0');
  return '#' + h(0) + h(1) + h(2);
}

/** Relative luminance (0..1) of an sRGB hex colour. */
export function luma(hex) {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export { hexToRgb };

/* ---- shared GLSL ---- */
// Rounded-rectangle signed distance (negative inside). p, b (half size) and r in the same units.
export const GLSL_SDF = /* glsl */`
float sdRoundRect(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
`;
