// sky-bake.js — ORBHOLE nebula sky bake: R = nebula 1, G = nebula 2, B = unresolved star haze (RGBA8, equirect).
//
// Pure typed-array math with no imports, because it also runs as a module Worker (an import map does not apply
// inside a worker). env.js starts it as a worker and falls back to baking on the main thread:
//
//   worker:      postMessage({ w, h, seed })  ->  message { w, h, seed, data }   (data's buffer is transferred)
//   main thread: const b = new SkyBaker(w, h, seed); b.step(ms) per frame until it returns true; b.data
//
// The output depends only on (w, h, seed): the worker and the fallback produce the same texture.

/** Normal of the galactic band's great circle: it rises across the view ahead (7° up straight ahead, behind the
 *  blob; 30° up on the left). env.js also uses it to place the stars. */
export const GALAXY_N = [0.5, 0.86, 0.1];
/** The richest nebula sits ahead of the player, behind the blob. */
export const FRONT_DIR = [0.0, 0.18, -1.0];

const SAMPLE_CHUNK = 16;          // samples between clock checks in step() (~0.04 ms on a desktop, ~0.1 ms on a Quest)

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function norm3(v) { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

/* ---- improved Perlin noise ---- */
const PERM = new Uint8Array(512);
function seedNoise(seed) {
  const r = mulberry32(seed), p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) { const j = (r() * (i + 1)) | 0; const t = p[i]; p[i] = p[j]; p[j] = t; }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
}
function grad(h, x, y, z) {
  const k = h & 15, u = k < 8 ? x : y, v = k < 4 ? y : (k === 12 || k === 14 ? x : z);
  return ((k & 1) ? -u : u) + ((k & 2) ? -v : v);
}
function noise3(x, y, z) {
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
  const X = fx & 255, Y = fy & 255, Z = fz & 255;
  x -= fx; y -= fy; z -= fz;
  const u = x * x * x * (x * (x * 6 - 15) + 10), v = y * y * y * (y * (y * 6 - 15) + 10), w = z * z * z * (z * (z * 6 - 15) + 10);
  const A = PERM[X] + Y, AA = PERM[A] + Z, AB = PERM[A + 1] + Z, B = PERM[X + 1] + Y, BA = PERM[B] + Z, BB = PERM[B + 1] + Z;
  const l1 = grad(PERM[AA], x, y, z) + u * (grad(PERM[BA], x - 1, y, z) - grad(PERM[AA], x, y, z));
  const l2 = grad(PERM[AB], x, y - 1, z) + u * (grad(PERM[BB], x - 1, y - 1, z) - grad(PERM[AB], x, y - 1, z));
  const l3 = grad(PERM[AA + 1], x, y, z - 1) + u * (grad(PERM[BA + 1], x - 1, y, z - 1) - grad(PERM[AA + 1], x, y, z - 1));
  const l4 = grad(PERM[AB + 1], x, y - 1, z - 1) + u * (grad(PERM[BB + 1], x - 1, y - 1, z - 1) - grad(PERM[AB + 1], x, y - 1, z - 1));
  const m1 = l1 + v * (l2 - l1), m2 = l3 + v * (l4 - l3);
  return m1 + w * (m2 - m1);   // ~[-1, 1]
}
function fbm(x, y, z, oct) {
  let s = 0, a = 0.5, n = 0;
  for (let i = 0; i < oct; i++) {
    s += a * noise3(x, y, z); n += a;
    // rotate-ish + scale between octaves (breaks lattice alignment)
    const nx = 1.7 * x + 1.1 * z + 3.1, ny = 1.9 * y - 0.6 * x + 1.7, nz = 1.8 * z - 0.9 * y + 5.3;
    x = nx; y = ny; z = nz; a *= 0.5;
  }
  return s / n;  // ~[-0.6, 0.6] typically
}

/* ---- the bake ---- */
export class SkyBaker {
  constructor(w, h, seed) {
    this.w = w; this.h = h; this.row = 0; this.done = false;
    this.data = new Uint8Array(w * h * 4);
    // one row of samples; rows are sampled at w * cos(latitude) azimuths (equirect rows oversample toward the
    // poles) and resampled to w texels, which saves about a third of the work
    this._ra = new Float32Array(w); this._rb = new Float32Array(w); this._rz = new Float32Array(w);
    this._n = 0; this._j = 0;                          // samples in the current row, next sample
    this._st = 0; this._dy = 0; this._horS = 0;        // the current row's latitude terms
    seedNoise(seed);
    this.gn = norm3(GALAXY_N); this.fd = norm3(FRONT_DIR);
  }

  /** Bake for up to about `ms` milliseconds (the clock is checked every SAMPLE_CHUNK samples, so a slice overruns
   *  by about 0.1 ms at most). Returns true when the whole texture is done. */
  step(ms) {
    if (this.done) return true;
    const t0 = performance.now();
    do {
      if (this._n === 0) this._beginRow();              // (a row with nothing to sample is written right here)
      if (this._n > 0) {
        const n = this._n, st = this._st, dy = this._dy;
        const end = Math.min(n, this._j + SAMPLE_CHUNK);
        for (let j = this._j; j < end; j++) {
          // SphereGeometry: x = -cos(phi) sin(theta), z = sin(phi) sin(theta)
          const phi = ((j + 0.5) / n) * Math.PI * 2;
          this._sample(-Math.cos(phi) * st, dy, Math.sin(phi) * st, j);
        }
        this._j = end;
        if (end >= n) this._endRow();
      }
    } while (this.row < this.h && performance.now() - t0 <= ms);
    if (this.row >= this.h) this.done = true;
    return this.done;
  }

  /** Start row `this.row`: its latitude terms and sample count, or write it black and move on (below the haze). */
  _beginRow() {
    const y = this.row, w = this.w, d = this.data, row = y * w * 4;
    // DataTexture row 0 is uv.y = 0 = the bottom of SphereGeometry (theta measured from +Y)
    const theta = (1 - (y + 0.5) / this.h) * Math.PI;
    const st = Math.sin(theta), dy = Math.cos(theta);
    const hor = clamp((dy + 0.02) / 0.26, 0, 1);      // thins out toward the horizon haze (the floor hides below)
    const horS = hor * hor * (3 - 2 * hor);
    if (horS <= 0) {
      for (let x = 0; x < w; x++) { const o = row + x * 4; d[o] = d[o + 1] = d[o + 2] = 0; d[o + 3] = 255; }
      this.row++;
      return;
    }
    this._st = st; this._dy = dy; this._horS = horS;
    this._n = Math.min(w, Math.max(32, Math.ceil(w * st)));
    this._j = 0;
  }

  /** All samples of the current row are in: resample them to w texels and move to the next row. */
  _endRow() {
    const w = this.w, d = this.data, row = this.row * w * 4, n = this._n, horS = this._horS;
    const A = this._ra, B = this._rb, Z = this._rz;
    for (let x = 0; x < w; x++) {
      const f = ((x + 0.5) * n) / w - 0.5;
      const j0 = Math.floor(f), t = f - j0;
      const ja = (j0 + n) % n, jb = (j0 + 1) % n;
      const o = row + x * 4;
      d[o] = Math.min(255, (A[ja] + (A[jb] - A[ja]) * t) * horS * 255 + 0.5) | 0;
      d[o + 1] = Math.min(255, (B[ja] + (B[jb] - B[ja]) * t) * horS * 255 + 0.5) | 0;
      d[o + 2] = Math.min(255, (Z[ja] + (Z[jb] - Z[ja]) * t) * horS * 255 + 0.5) | 0;
      d[o + 3] = 255;
    }
    this.row++;
    this._n = 0; this._j = 0;
  }

  /** Nebula 1, nebula 2 and star haze for one sky direction, into sample slot j. */
  _sample(dx, dy, dz, j) {
    const gn = this.gn, fd = this.fd;
    const bl = dx * gn[0] + dy * gn[1] + dz * gn[2];
    const band = Math.exp(-(bl * bl) / (0.3 * 0.3));
    const core = Math.exp(-(bl * bl) / (0.09 * 0.09));
    const front = clamp((dx * fd[0] + dy * fd[1] + dz * fd[2] + 0.25) / 1.25, 0, 1);
    // gentle domain warp (enough to curl the clouds, not enough to marble them)
    const qx = fbm(dx * 1.3 + 11.3, dy * 1.3 + 2.1, dz * 1.3 - 4.7, 3);
    const qy = fbm(dx * 1.3 - 7.9, dy * 1.3 + 9.4, dz * 1.3 + 1.3, 3);
    const qz = fbm(dx * 1.3 + 3.3, dy * 1.3 - 5.2, dz * 1.3 + 7.7, 2);
    const wx = dx * 2.1 + qx * 0.85, wy = dy * 2.1 + qy * 0.85, wz = dz * 2.1 + qz * 0.85;
    // nebula 1: cloud density, biased toward the band and the view ahead; ridged filaments inside the clouds
    const n1 = fbm(wx, wy, wz, 6);
    let dens = clamp((n1 + 0.3 * band + 0.12 * front - 0.2) / 0.5, 0, 1);
    dens = dens * dens * (3 - 2 * dens);
    const rn = fbm(wx * 2.4 + 4.1, wy * 2.4 - 3.3, wz * 2.4 + 8.8, 4);
    let fil = 1 - Math.min(1, Math.abs(rn) * 3.4);
    fil = fil * fil; fil = fil * fil * fil;
    let a = (dens * dens * 0.62 + fil * (0.15 + dens) * 0.42) * (0.3 + 0.7 * band) * (0.5 + 0.5 * front);
    // nebula 2: separate patches of the second colour, strongest where nebula 1 is thin
    const n2 = fbm(wx * 1.35 - 13.1, wy * 1.35 + 6.6, wz * 1.35 + 2.2, 5);
    let dens2 = clamp((n2 + 0.22 * band - 0.17) / 0.45, 0, 1);
    dens2 = dens2 * dens2 * (3 - 2 * dens2);
    let b = (dens2 * dens2 * 0.75 + fil * dens2 * 0.25) * (0.25 + 0.75 * band) * (1 - 0.45 * dens) * (0.6 + 0.4 * front);
    // dark dust lanes down the middle of the band
    let lane = clamp((fbm(wx * 3.0 + 1.7, wy * 3.0 + 5.5, wz * 3.0 - 2.9, 4) + 0.06) / 0.28, 0, 1);
    lane = lane * lane * (3 - 2 * lane) * (0.35 * band + 0.65 * core);
    const keep = 1 - 0.85 * lane;
    a *= keep; b *= keep;
    // unresolved stars: the milky glow of the band, mottled by the clouds
    this._ra[j] = a;
    this._rb[j] = b;
    this._rz[j] = (0.22 * band + 0.75 * core) * (0.45 + 0.9 * clamp(n1 + 0.35, 0, 1)) * (1 - 0.7 * lane);
  }
}

/* ---- worker entry: only when this file runs as a (module) Worker; on the page it is a plain module ---- */
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {   // eslint-disable-line no-undef
  self.onmessage = (e) => {
    const { w, h, seed } = e.data || {};
    const b = new SkyBaker(w, h, seed);
    b.step(Infinity);
    self.postMessage({ w, h, seed, data: b.data }, [b.data.buffer]);
  };
}
