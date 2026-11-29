// ORBHOLE audio: every sound is synthesized with Web Audio at runtime. No audio files.
//
// Graph
//   one-shot voices ─▶ nearest of 46 head-locked HRTF virtual speakers ─┐
//   per-hand hum + whoosh ─▶ per-hand HRTF PannerNode (head-local) ─────┼─▶ dry ─┐
//   UI blips (head-locked, not spatial) ─▶ ui bus ───────────────────────┘       │
//   ambient pad layers ─▶ pad bus ─▶ duck ───────────────────────────────────────┼─▶ master ─▶ DC block ─▶ compressor ─▶ soft clip ─▶ out
//   reverb sends ─▶ mono ─▶ HPF ─▶ Convolver (generated 2.4 s stereo IR) ─▶ wet ─┘
//
// Percussive sounds (marble ticks, glass clinks, tocks, bubbles, clay squishes) are rendered ONCE in
// init() into small AudioBuffers by modal synthesis (banks of decaying resonators), then replayed with
// pitch variety through playbackRate: one BufferSource + one Gain per hit, so 300 clinking orbs stay
// cheap on a Quest 2 (the vacuum bloop is baked too: its glide scales with playbackRate). Booms and UI
// tones use oscillators / filtered noise with envelopes that start and end on exactly zero, so no voice
// ever clicks; a boom's shimmer tail is queued and built two notes per frame, so a blast never hitches
// the frame it happens in. Continuous parameters only move with setTargetAtTime (no zipper noise).
//
// Spatialisation, the way ambisonic binaural renderers do it: the Web Audio listener stays at the origin
// and 46 HRTF PannerNodes sit at FIXED head-relative directions (5 rings + zenith/nadir, each ring with a
// speaker straight ahead). Each one-shot is rotated into head coordinates here and routed to the nearest
// speaker (measured: 11.5° off on average, 22° at worst, inside audio-visual capture; no amplitude panning,
// whose comb filtering between binaural speakers made pitched sounds swing ±3 dB). Measured reasons:
// Chrome's HRTF panner glitches whenever a sounding (or resuming) panner's direction jumps (its kernel
// crossfade steps the interaural delay), and creating a fresh HRTF panner per hit costs ~0.14 ms of main
// thread on a desktop. Fixed speakers never change direction, and idle ones cost no CPU. The two hand
// panners move continuously in head space, which is clean. Distance attenuation is our own gain.
//
// Every public method is a safe no-op before init() and while disabled; bad numbers never reach an
// AudioParam. init({ context }) can run the engine on any (Offline)AudioContext for tests.
//
// Startup: prebake() (main.js calls it after load) renders every sample buffer (reverb IR, noise, modal banks)
// into plain Float32Arrays in idle callbacks, at the usual 48 kHz, WITHOUT creating an AudioContext (that would
// log an autoplay warning). init(), on the first gesture, then only creates the context, copies the data into
// AudioBuffers and builds the node graph. A different hardware rate, an unfinished prebake (finished on the spot)
// or a test's own context / seed bake at init() as before; the sounds are identical either way.
//
// Wiring (main.js), each frame after sim.step():
//   click → audio.click(x,y,z,speed)   wall → audio.glass(x,y,z,speed)   touch → audio.touch(x,y,z,speed)
//   explode → audio.boom(x,y,z,power,count)   release → audio.release(x,y,z,count)
//   a hand's 'close' (black hole / vacuum) → audio.inhale(x,y,z)   ball held ≥ ~240 → audio.charged(x,y,z)
//   consume → audio.pop(x,y,z,combo,special)   spawn → audio.spawn(x,y,z)
//   grab / drop (no position in the event) → audio.grab / audio.drop(sim.core[e.hand].x, .y, .z)
//   audio.setHand(i, { active: hand.present && (hand.hold || hand.strength > 0.02), mode: sim.mode,
//     strength: hand.strength, held: sim.held[i], inflow: sim.inflow[i], ...sim.core[i] })   for i = 0, 1
//   audio.update(dt, head, headFwd, headUp)    every frame, also when nothing plays (it builds queued notes,
//                                              gates idle hands, recycles voices and drives the 3D audio)
//   audio.setSuspended(bool)                   page / XR session hidden: silence + suspend the context

import { THEMES, PENTA, BOX_H, midiToHz } from './config.js';

// ---- mix / output -------------------------------------------------------------------------------
const MASTER_LEVEL = 1.0;            // master gain (before the compressor) while enabled
const MUTE_TAU = 0.05;               // enable/disable fade time constant (s)
const REVERB_RETURN = 0.3;           // wet level of the shared reverb
const REVERB_SECONDS = 2.4;          // generated impulse response length
const REVERB_PREDELAY = 0.011;
const REVERB_TAU = 0.4;              // amplitude time constant of the tail (-60 dB at ~2.7 s)
const REVERB_HP = 220;               // keep sub / hum out of the reverb (no mud)
const COMP_THRESHOLD = -12, COMP_KNEE = 10, COMP_RATIO = 2.5, COMP_ATTACK = 0.003, COMP_RELEASE = 0.24;  // gentle glue
const CLIP_KNEE = 0.75, CLIP_CEIL = 0.94;  // final soft clipper: exactly linear below the knee, never above the ceiling
const DC_HP = 22;                    // master DC-blocking high-pass (Hz)
const UI_LEVEL = 0.45;

// ---- voices / scheduling ------------------------------------------------------------------------
const MAX_ONESHOTS = 28;             // concurrent one-shot cap (a voice counts for its first CAP_WINDOW s)
const LOW_CAP = 20;                  // ticks / clinks / tocks / blips may use at most this many of them
const CAP_WINDOW = 0.35;
const VOICE_POOL = 48;               // voice records (ringing tails stay tracked after they stop counting)
const VOICE_NODES = 96;              // max tracked nodes per voice (a big boom with its panned shimmer tail)
const REAP_PAD = 0.08;               // disconnect a voice this long after its last sample
const QUEUE_SIZE = 64;               // deferred notes (boom shimmer, chime tails): built a few per frame
const QUEUE_AHEAD = 0.09;            // build a queued note when it starts within this many seconds
const QUEUE_PER_FRAME = 2;           // ... at most this many per update(), so a blast never hitches a frame
// Head-locked virtual speakers: rings of [elevation°, count] (+ straight up and down) = 46 directions.
const SPK_RINGS = [[-62, 6], [-31, 10], [0, 12], [31, 10], [62, 6]];
// Distance attenuation is applied in our own gains (computed per voice, smoothed per hand), NOT by the
// PannerNode (rolloff 0): the panner's distance gain steps once per render quantum (clicks when moving).
const DIST_REF = 0.6, DIST_ROLLOFF = 0.6;   // inverse model: the far glass wall is ~-9 dB
const HAND_MOVE = 0.003;             // re-place a hand panner when its head-local position moved this far (m)
const RESUME_TIMEOUT_MS = 1500;      // init() never hangs on a stuck resume()
const KICK_FRAMES = 150;             // retry resume() this often (frames) if the context got suspended
const SUSPEND_DELAY_MS = 180;        // setSuspended(true): let the master fade render before the context stops
const PREBAKE_RATE = 48000;          // prebake() renders at this rate (Quest / most hardware); others bake in init()
const PREBAKE_SLICE_MS = 4;          // work per prebake slice when the idle callback timed out (or no rIC)
const IR_CHUNK = 16384, NOISE_CHUNK = 32768;   // samples per prebake step for the long buffers
const DEFAULT_SEED = 0x0b0e;

// Rate limiting (token bucket per type: events/s and burst) + density compensation (many hits at once
// each get quieter, so the texture stays balanced instead of piling up).
const T_CLICK = 0, T_GLASS = 1, T_TOUCH = 2, T_SPAWN = 3, T_POP = 4, T_BOOM = 5, T_REL = 6, T_CLAY = 7, T_HOVER = 8, T_UI = 9;
const T_INHALE = 10, T_CHARGE = 11;
const T_COUNT = 12;
const RATE = [30, 20, 18, 8, 26, 6, 6, 10, 10, 14, 5, 2];
const BURST = [4, 3, 3, 2, 4, 2, 2, 2, 1, 3, 2, 1];
const DENS_K = [0.22, 0.35, 0.2, 0.3, 0.07, 0, 0, 0, 0, 0, 0, 0];
const DENS_TAU = 0.35;

// ---- sounds ---------------------------------------------------------------------------------------
const CLICK_LEVEL = 0.4, CLICK_SEND = 0.1, CLICK_JITTER = 0.014;
const GLASS_LEVEL = 0.6, GLASS_SEND = 0.32, GLASS_JITTER = 0.008, GLASS_BASE = 24;  // notes from root + 2 octaves
const TOUCH_LEVEL = 0.24, TOUCH_SEND = 0.08;
const SPAWN_LEVEL = 0.04, SPAWN_SEND = 0.15;
const POP_LEVEL = 0.2, POP_SEND = 0.2, POP_BASE = 12, POP_TOP = 10, POP_CHIME = 1.0;
const BOOM_LEVEL = 0.4, BOOM_SEND = 0.42, BOOM_SHIMMER = 0.11;
const BOOM_FLOOR = 0.44;             // even a small snap (power 0.35, a few orbs) lands at ~-18 dBFS: it reads as a blast
const DUCK_DEPTH = 0.35, DUCK_HOLD = 0.35, DUCK_RECOVER = 0.7;
// right after a boom the glass clinks and marble ticks of its own debris step back (per-voice gain, no extra bus):
// -6 dB, held 0.2 s, back with a 0.5 s time constant, so the blast stays the loudest thing in the mix
const HIT_DUCK = 0.5, HIT_DUCK_HOLD = 0.2, HIT_DUCK_TAU = 0.5;
// gesture confirmations: a short inhale when a hand closes (black hole / vacuum), a soft bell when the ball is charged
const INHALE_LEVEL = 0.32, INHALE_SEND = 0.1;
const CHARGE_LEVEL = 0.14, CHARGE_SEND = 0.35;
const REL_LEVEL = 0.38, REL_SEND = 0.22;
const CLAY_LEVEL = 0.21, CLAY_SEND = 0.12;

// Ambient pad: per-voice level, filter, slow LFOs.
const PAD_LEVEL = 0.036, PAD_SEND = 0.55, PAD_CUTOFF = 760, PAD_FADE_TAU = 0.6;   // (still under a 40/s tick texture)
const PAD_FILTER_LFO_HZ = 0.023, PAD_FILTER_LFO_CENTS = 650;
const PAD_DETUNE = [5, 7, 4, 8, 6];          // cents between the two oscillators of each voice
const PAD_WEIGHT = [0.85, 1.0, 0.85, 0.65, 0.5];
const PAD_PAN = [-0.2, 0.35, -0.5, 0.55, -0.1];
const PAD_LFO_HZ = [0.047, 0.071, 0.058, 0.089, 0.113];
const PAD_TREMOLO = 0.5;

// Hand: black-hole hum + inflow whoosh (vacuum: higher, airier).
const HUM_LEVEL = 0.065, HUM_F_MIN = 50, HUM_F_MAX = 110, HUM_HELD_SCALE = 110;
const HUM_FLOOR = 0.55;              // share of the hum an empty (just closed) black hole already has
const WHOOSH_BH = 0.06, WHOOSH_VAC = 0.5, HAND_SEND = 0.12;
const HAND_TAU_UP = 0.05, HAND_TAU_DOWN = 0.16;
const HAND_GATE = 1.5;               // a hand silent this long is disconnected (its oscillators stop costing CPU)

// ---- small helpers ----------------------------------------------------------------------------------
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
// Slow modulation only needs one value per 128-sample block: k-rate skips per-sample work (a-rate LFOs on
// filter/oscillator params are the most expensive thing in a Web Audio graph). Not every browser allows it.
const kRate = (param) => { try { param.automationRate = 'k-rate'; } catch (e) { /* stays a-rate */ } return param; };
const num = (v, d) => (Number.isFinite(v) ? v : d);
const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const pentaSemis = (deg) => 12 * Math.floor(deg / 5) + PENTA[((deg % 5) + 5) % 5];

function rng32(seed) {                // mulberry32: tiny deterministic PRNG (no allocation per call)
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Unit envelope curve: sine-squared attack over `attack` (fraction of the duration), then an exponential
// decay renormalised to land on exactly 0 at the end. Only used when baking (setValueCurveAtTime would
// cost ~130 µs per call in Chrome; live envelopes use plain automation, see _env()).
const CURVE_N = 512;
function envCurve(attack, k) {
  const c = new Float32Array(CURVE_N), tail = Math.exp(-k);
  for (let i = 0; i < CURVE_N; i++) {
    const x = i / (CURVE_N - 1);
    if (x < attack) { const s = Math.sin((x / attack) * Math.PI * 0.5); c[i] = s * s; }
    else { const d = (x - attack) / (1 - attack); c[i] = (Math.exp(-k * d) - tail) / (1 - tail); }
  }
  c[0] = 0; c[CURVE_N - 1] = 0;
  return c;
}
const C_POP = envCurve(0.02, 6.5);

// ---- offline synthesis (runs once in init) ------------------------------------------------------------
// Adds A·r^n·sin(ωn) from sample n0: an exactly exponential decaying partial (2-multiply recursion).
function addMode(buf, sr, n0, f, amp, tau) {
  if (!(f > 0) || f >= sr * 0.42 || !(tau > 0) || amp === 0 || n0 + 1 >= buf.length) return;
  const w = (2 * Math.PI * f) / sr, r = Math.exp(-1 / (tau * sr));
  const c = 2 * r * Math.cos(w), r2 = r * r;
  const end = Math.min(buf.length, n0 + Math.ceil(tau * sr * Math.log(Math.abs(amp) * 1e7 + 1)) + 2);
  let y2 = 0, y1 = amp * r * Math.sin(w);
  buf[n0 + 1] += y1;
  for (let n = n0 + 2; n < end; n++) { const y = c * y1 - r2 * y2; buf[n] += y; y2 = y1; y1 = y; }
}
// Adds a tiny decaying burst of 2-pole low-passed noise (the contact "tick" of an impact).
function addNoiseTick(buf, sr, n0, amp, tau, lpHz, rand) {
  const a = Math.exp((-2 * Math.PI * lpHz) / sr), dec = Math.exp(-1 / (tau * sr));
  const len = Math.min(buf.length - n0, Math.ceil(tau * sr * 9));
  let e = amp, l1 = 0, l2 = 0;
  for (let k = 0; k < len; k++) {
    l1 += (1 - a) * (rand() * 2 - 1 - l1); l2 += (1 - a) * (l1 - l2);
    buf[n0 + k] += e * l2; e *= dec;
  }
}
// Adds a Hann-windowed sine grain (a soft wet blip: no onset click).
function addBlip(buf, sr, n0, f, amp, dur) {
  const len = Math.min(buf.length - n0, Math.round(dur * sr)), w = (2 * Math.PI * f) / sr;
  for (let k = 0; k < len; k++) { const s = Math.sin((Math.PI * k) / len); buf[n0 + k] += amp * s * s * Math.sin(w * k); }
}
// Raised-cosine fade in / out so every baked buffer starts and ends on exactly 0.
function shapeEdges(buf, sr, att, tail) {
  const n = buf.length, A = Math.max(2, Math.round(att * sr)), T = Math.max(2, Math.round(tail * sr));
  for (let k = 0; k < A && k < n; k++) buf[k] *= 0.5 - 0.5 * Math.cos((Math.PI * k) / A);
  for (let k = 0; k < T && k < n; k++) buf[n - 1 - k] *= 0.5 - 0.5 * Math.cos((Math.PI * k) / T);
}
function normalize(buf, peak) {
  let m = 0;
  for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > m) m = a; }
  if (m > 1e-9) { const s = peak / m; for (let i = 0; i < buf.length; i++) buf[i] *= s; }
  return buf;
}

// Glassy marble tick: short bright inharmonic modes + a faint glassy ring + contact noise.
function bakeTick(sr, rand, bright) {
  const buf = new Float32Array(Math.ceil(0.09 * sr)), n0 = 1;
  const f1 = 2500 + 1100 * rand() + 500 * bright;
  addMode(buf, sr, n0, f1, 1.0, 0.0095 + 0.006 * rand());
  addMode(buf, sr, n0, f1 * (2.35 + 0.5 * rand()), 0.5, 0.0055 + 0.003 * rand());
  addMode(buf, sr, n0, f1 * (4.2 + 0.6 * rand()), 0.25 * (0.3 + bright), 0.0035);
  addMode(buf, sr, n0, 950 + 500 * rand(), 0.22, 0.006);                       // a little body
  addMode(buf, sr, n0, 5200 + 1500 * rand(), 0.09, 0.03 + 0.015 * rand());     // glassy ring tail
  addNoiseTick(buf, sr, n0, 0.5 * (0.6 + 0.6 * bright), 0.0004, 7500, rand);
  shapeEdges(buf, sr, 0.0004, 0.012);
  return normalize(buf, 1);
}
// Glass: free-free-bar-like partials (1 : 2.756 : 5.404), each a slightly detuned doublet so the ring
// shimmers (beats), plus the contact click. `ring` scales the decay (short clink vs long bell).
function bakeGlass(sr, rand, f0, ring, seconds, contact) {
  const buf = new Float32Array(Math.ceil(seconds * sr)), n0 = 1;
  const R = [1, 2.756, 5.404], A = [1, 0.36, 0.15], TAU = [1, 0.4, 0.15];
  for (let k = 0; k < 3; k++) {
    const f = f0 * R[k] * (1 + (rand() - 0.5) * 0.01), tau = ring * TAU[k] * (0.85 + 0.3 * rand());
    addMode(buf, sr, n0, f, A[k] * 0.6, tau);
    addMode(buf, sr, n0, f + (0.5 + 1.6 * rand()) * (k + 1), A[k] * 0.45, tau * 0.9);
  }
  addMode(buf, sr, n0, f0 * 0.5 * (1 + 0.02 * rand()), 0.08, ring * 0.25);    // faint pane body
  if (contact > 0) addNoiseTick(buf, sr, n0, contact, 0.0007, Math.min(7000, 4 * f0), rand);
  shapeEdges(buf, sr, contact > 0 ? 0.0007 : 0.0016, Math.min(0.25, seconds * 0.2));
  return normalize(buf, 1);
}
// Softer, lower tock (finger on marble): woody mid mode + low thump, slow-ish attack.
function bakeTock(sr, rand) {
  const buf = new Float32Array(Math.ceil(0.14 * sr)), n0 = 1;
  const f1 = 620 + 340 * rand();
  addMode(buf, sr, n0, f1, 1.0, 0.02 + 0.01 * rand());
  addMode(buf, sr, n0, f1 * 2.08, 0.3, 0.01);
  addMode(buf, sr, n0, f1 * 3.7, 0.1, 0.005);
  addMode(buf, sr, n0, 165 + 60 * rand(), 0.55, 0.026);
  addNoiseTick(buf, sr, n0, 0.16, 0.0012, 3500, rand);
  shapeEdges(buf, sr, 0.0012, 0.02);
  return normalize(buf, 1);
}
// Vacuum bloop at f0: a round tone (harmonics 1, .2, .06) gliding up from f0/2 in 28 ms, then sagging
// 2.5%, with the C_POP envelope. Replayed at playbackRate = note / f0, the whole glide scales with it.
function bakeBloop(sr, f0) {
  const dur = 0.25, buf = new Float32Array(Math.ceil(dur * sr));
  let ph = 0;
  for (let n = 0; n < buf.length; n++) {
    const t = n / sr, f = t < 0.028 ? f0 * Math.pow(2, t / 0.028 - 1) : f0 * Math.pow(0.975, (t - 0.028) / 0.212);
    ph += (2 * Math.PI * f) / sr;
    const x = Math.min(1, t / 0.24) * (CURVE_N - 1), i = Math.min(CURVE_N - 2, x | 0);
    const e = C_POP[i] + (C_POP[i + 1] - C_POP[i]) * (x - i);   // interpolated envelope (no steps)
    buf[n] = e * (Math.sin(ph) + 0.2 * Math.sin(2 * ph) + 0.06 * Math.sin(3 * ph));
  }
  shapeEdges(buf, sr, 0.001, 0.01);
  return normalize(buf, 1);
}
// Tiny rising bubble (Minnaert bubble: pitch rises as it closes).
function bakeBubble(sr, rand) {
  const buf = new Float32Array(Math.ceil(0.085 * sr));
  const f0 = 650 + 380 * rand(), rise = 0.7 + 0.6 * rand(), tau = 0.016 + 0.007 * rand();
  const dec = Math.exp(-1 / (tau * sr));
  let ph = 0, env = 1;
  for (let n = 0; n < buf.length; n++) {
    const t = n / sr, f = f0 * (1 + rise * Math.min(1, t / 0.05));
    ph += (2 * Math.PI * f) / sr;
    const sn = Math.sin(ph);
    buf[n] = env * sn * (1 + 0.24 * Math.cos(ph));   // sin + 0.12 sin(2ph), via sin2x = 2 sin cos
    env *= dec;
  }
  shapeEdges(buf, sr, 0.002, 0.02);
  return normalize(buf, 1);
}
// Squishy clay: noise through a sweeping resonant band-pass (TPT state-variable filter), gated by a
// sparse crackle train, plus little wet bubble blips and a soft low body. up = grab, else drop.
function bakeSquish(sr, rand, up) {
  const dur = up ? 0.3 : 0.26, buf = new Float32Array(Math.ceil(dur * sr));
  const f0 = up ? 300 + 80 * rand() : 1250 + 200 * rand(), f1 = up ? 1450 + 300 * rand() : 260 + 60 * rand();
  const sweep = up ? 0.16 : 0.12, att = up ? 0.03 : 0.008, tau = up ? 0.07 : 0.055, k = 1 / 3.2;
  let ic1 = 0, ic2 = 0, crack = 0, a1 = 0, a2 = 0, a3 = 0;
  const crackDec = Math.exp(-1 / (0.0016 * sr)), dens = (up ? 260 : 180) / sr;
  for (let n = 0; n < buf.length; n++) {
    const t = n / sr;
    if ((n & 7) === 0) {                          // the sweep is slow: new coefficients every 8 samples
      const fc = f0 * Math.pow(f1 / f0, Math.min(1, t / sweep)), g = Math.tan((Math.PI * fc) / sr);
      a1 = 1 / (1 + g * (g + k)); a2 = g * a1; a3 = g * a2;
    }
    if (rand() < dens) crack += 0.5 + 0.9 * rand();
    crack *= crackDec;
    const x = (rand() * 2 - 1) * (0.35 + crack);
    const v3 = x - ic2, v1 = a1 * ic1 + a2 * v3, v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1; ic2 = 2 * v2 - ic2;
    const env = t < att ? Math.sin((t / att) * Math.PI * 0.5) ** 2 : Math.exp(-(t - att) / tau);
    buf[n] = v1 * env * 1.6;
  }
  const blips = (up ? 6 : 4) + ((rand() * 4) | 0);
  for (let b = 0; b < blips; b++) {
    const n0 = Math.floor(rand() * dur * 0.6 * sr);
    addBlip(buf, sr, n0, 900 + 1700 * rand(), 0.06 + 0.08 * rand(), 0.004 + 0.005 * rand());
  }
  // low body: a short downward-gliding sine
  const bf0 = up ? 125 : 175, bf1 = up ? 80 : 85, btau = up ? 0.06 : 0.05;
  let ph = 0;
  for (let n = 0; n < buf.length; n++) {
    const t = n / sr, f = bf0 + (bf1 - bf0) * Math.min(1, t / 0.12);
    ph += (2 * Math.PI * f) / sr;
    const env = t < 0.006 ? t / 0.006 : Math.exp(-(t - 0.006) / btau);
    buf[n] += 0.35 * env * Math.sin(ph);
  }
  shapeEdges(buf, sr, 0.002, 0.03);
  return normalize(buf, 1);
}

// Stereo noise impulse response, one channel into d: pre-delay, a few early reflections, exponential tail that
// darkens over time (time-varying 1-pole low-pass), energy-normalised to 1. The two channels are decorrelated
// because they are drawn one after the other from the PRNG. Yields every IR_CHUNK samples (prebake slices).
function* bakeIRChannel(sr, rnd, d) {
  const len = d.length;
  const pre = Math.round(REVERB_PREDELAY * sr), dec = Math.exp(-1 / (REVERB_TAU * sr));
  const fade = Math.round(0.25 * sr), att = Math.round(0.004 * sr);
  let env = 1, lp = 0, fc = 9500, e2 = 0;
  const fDec = Math.exp(-1 / (0.8 * sr));
  let a = 0;
  for (let n0 = pre; n0 < len; n0 += IR_CHUNK) {
    const n1 = Math.min(len, n0 + IR_CHUNK);
    for (let n = n0; n < n1; n++) {
      if (((n - pre) & 31) === 0) a = Math.exp((-2 * Math.PI * (2000 + fc)) / sr);   // slow sweep: every 32 samples
      lp += (1 - a) * (rnd() * 2 - 1 - lp);
      let g = env;
      const k = n - pre;
      if (k < att) g *= k / att;
      if (n > len - fade) g *= 0.5 + 0.5 * Math.cos((Math.PI * (n - (len - fade))) / fade);
      d[n] = lp * g;
      env *= dec; fc *= fDec;   // (fc decays per sample; the coefficient follows every 32)
    }
    yield;
  }
  for (let k = 0; k < 7; k++) {                  // early reflections off the glass
    const at = pre + Math.round((0.004 + 0.05 * rnd()) * sr);
    if (at < len) d[at] += (rnd() < 0.5 ? -1 : 1) * (0.25 + 0.35 * rnd()) * Math.exp(-k * 0.25);
  }
  for (let n = 0; n < len; n++) e2 += d[n] * d[n];
  const s = e2 > 0 ? 1 / Math.sqrt(e2) : 0;
  for (let n = 0; n < len; n++) d[n] *= s;
}
function* bakeNoise(rnd, d) {                     // the shared white noise (booms, whooshes, hand air)
  for (let i0 = 0; i0 < d.length; i0 += NOISE_CHUNK) {
    const i1 = Math.min(d.length, i0 + NOISE_CHUNK);
    for (let i = i0; i < i1; i++) d[i] = rnd() * 2 - 1;
    yield;
  }
}
// The modal banks: [name, count, bake(sr, rnd, i, count)], in the order they draw from the PRNG.
const BANKS = [
  ['tick', 12, (sr, r, i, n) => bakeTick(sr, r, i / (n - 1))],
  ['clinkLo', 3, (sr, r) => bakeGlass(sr, r, 880, 0.26, 0.9, 0.3)], ['clinkHi', 3, (sr, r) => bakeGlass(sr, r, 1760, 0.2, 0.7, 0.3)],
  ['bellLo', 2, (sr, r) => bakeGlass(sr, r, 880, 0.6, 1.7, 0)], ['bellHi', 2, (sr, r) => bakeGlass(sr, r, 1760, 0.48, 1.4, 0)],
  ['tock', 6, (sr, r) => bakeTock(sr, r)],
  ['bubble', 4, (sr, r) => bakeBubble(sr, r)],
  ['grab', 3, (sr, r) => bakeSquish(sr, r, true)], ['drop', 3, (sr, r) => bakeSquish(sr, r, false)],
  ['bloopLo', 1, (sr) => bakeBloop(sr, 440)], ['bloopHi', 1, (sr) => bakeBloop(sr, 1100)],
];
// Every baked sample, in ONE fixed PRNG order (an idle-time prebake and an init-time bake are identical), into
// out = { sr, ir: [left, right], noise, banks: { name: [Float32Array] } }. One small piece of work per step.
function* bakeAll(sr, rnd, out) {
  out.sr = sr;
  const irLen = Math.ceil(REVERB_SECONDS * sr);
  out.ir = [new Float32Array(irLen), new Float32Array(irLen)];
  for (let ch = 0; ch < 2; ch++) yield* bakeIRChannel(sr, rnd, out.ir[ch]);
  out.noise = new Float32Array(Math.ceil(2.5 * sr));
  yield* bakeNoise(rnd, out.noise);
  out.banks = {};
  for (let b = 0; b < BANKS.length; b++) {
    const [name, count, fn] = BANKS[b], list = (out.banks[name] = []);
    for (let i = 0; i < count; i++) { list.push(fn(sr, rnd, i, count)); yield; }
  }
}

// ---- the engine ------------------------------------------------------------------------------------------
export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this._enabled = true;
    this._offline = false;
    this._ambient = true;
    this._initP = null;
    this._theme = THEMES[0];
    this._root = THEMES[0].root;
    this._padKey = '';
    this._rand = rng32(DEFAULT_SEED);
    this._frames = 0;
    this._suspended = false;                    // setSuspended(): page / XR session hidden
    this._susGen = 0;
    this._pre = null;                           // the idle-time prebake job (prebake())
    this._usePre = false;
    this._boomAt = -1e9;                        // context time of the last boom (ducks clinks and ticks after it)
    this._dg = 1;                               // scratch: distance gain of the current position (_place)
    this._spkI = 0;                             // scratch: speaker chosen by _place()
    this._lx = 0; this._ly = 0; this._lz = -1;  // scratch: head-local position from _local()
    // head pose: position + orthonormal basis (right, up, forward); desktop default until update(). Also
    // where sounds with bad coordinates are placed (just in front of the face).
    this._hx = 0; this._hy = 1.45; this._hz = 0.3;
    this._fx = 0; this._fy = 0; this._fz = -1; this._ux = 0; this._uy = 1; this._uz = 0; this._rx = 1; this._ry = 0; this._rz = 0;
    this._px = 0; this._py = 0; this._pz = 0;   // scratch: validated position of the current call
    this._rate = 1;                             // scratch: playbackRate chosen by _bell()
    // rate limiting + density
    this._tok = new Float64Array(T_COUNT);
    this._tokT = new Float64Array(T_COUNT);
    this._act = new Float64Array(T_COUNT);
    this._actT = new Float64Array(T_COUNT);
    this.stats = {
      bakeMs: 0, buildMs: 0, persistentNodes: 0, liveNodes: 0, peakLiveNodes: 0, voices: 0, peakVoices: 0,
      capVoices: 0, peakCapVoices: 0, played: 0, dropped: 0, limited: 0, stolen: 0, created: 0, panners: 0, padLayers: 0,
      queued: 0, queueBuilt: 0, queueDropped: 0, prebakeMs: 0, prebaked: false,
    };
  }

  get enabled() { return this._enabled; }
  get context() { return this.ctx; }
  get suspended() { return this._suspended; }
  // A suspended realtime context would play everything queued meanwhile in one burst on resume: skip.
  get _live() { return this.ready && this._enabled && !this._suspended && (this._offline || this.ctx.state === 'running'); }

  // Bake every sample buffer ahead of time, in idle callbacks (setTimeout where there are none), so the first
  // gesture's init() only creates buffers and nodes. Creates no AudioContext. Resolves true when the data is
  // ready (false if init() came first and baked on its own). Safe to call more than once.
  prebake() {
    if (this._pre) return this._pre.done;
    if (this._initP) return Promise.resolve(false);
    const job = { sr: PREBAKE_RATE, rnd: rng32(DEFAULT_SEED), out: {}, it: null, finished: false, ms: 0, done: null, resolve: null };
    job.it = bakeAll(job.sr, job.rnd, job.out);
    job.done = new Promise((res) => { job.resolve = res; });
    this._pre = job;
    const ric = typeof requestIdleCallback === 'function' ? requestIdleCallback : null;
    const slice = (deadline) => {
      if (job.finished || this._pre !== job) return;
      const t0 = nowMs();
      const budget = deadline && !deadline.didTimeout ? Math.max(1, deadline.timeRemaining() - 1) : PREBAKE_SLICE_MS;
      do { if (job.it.next().done) job.finished = true; } while (!job.finished && nowMs() - t0 < budget);
      job.ms += nowMs() - t0;
      if (job.finished) job.resolve(true);
      else if (ric) ric(slice, { timeout: 500 }); else setTimeout(slice, 16);
    };
    if (ric) ric(slice, { timeout: 500 }); else setTimeout(slice, 16);
    return job.done;
  }

  // Call from a user gesture. Builds the whole graph synchronously (so sounds triggered right after work),
  // then resumes the context. opts: { context, seed, ambient, prebake } (for tests; a test's own context or seed
  // bakes here unless prebake: true asks for the prebaked data).
  init(opts) {
    if (this._initP) { if (!this._suspended) this._kick(); return this._initP; }
    const o = opts || {};
    let ctx = o.context || null;
    if (!ctx) {
      const AC = typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;
      if (!AC) return (this._initP = Promise.resolve(false));
      try { ctx = new AC({ latencyHint: 'interactive' }); }
      catch (e) { try { ctx = new AC(); } catch (e2) { return (this._initP = Promise.resolve(false)); } }
    }
    this.ctx = ctx;
    this._offline = typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;
    const resumed = this._resume();               // first, while the user gesture is fresh
    if (Number.isFinite(o.seed)) this._rand = rng32(o.seed);
    this._usePre = o.prebake === true || (!o.context && !Number.isFinite(o.seed));
    this._ambient = o.ambient !== false;
    try { this._build(); this.ready = true; }
    catch (e) { console.warn('[audio] init failed:', e); this.ready = false; }
    this._initP = resumed.then(() => this.ready);
    return this._initP;
  }

  setEnabled(on) {
    on = !!on;
    if (on === this._enabled) return;
    this._enabled = on;
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    this._master.gain.setTargetAtTime(on && !this._suspended ? MASTER_LEVEL : 0, t, MUTE_TAU);
    if (on) { if (!this._suspended) this._kick(); }
    else for (let i = 0; i < 2; i++) this._handSilence(this._hands[i], t);
  }

  // The page or the XR session is hidden (headset off, system menu, another tab): silence the hand hums, fade
  // the master out and suspend the context (the audio thread sleeps, nothing hums on). Back: resume at once and
  // fade the master back to the enabled level. While suspended every sound call is a no-op.
  setSuspended(on) {
    on = !!on;
    if (on === this._suspended) return;
    this._suspended = on;
    const gen = ++this._susGen;
    if (!this.ready) return;
    const ctx = this.ctx, t = ctx.currentTime;
    if (on) {
      for (let i = 0; i < 2; i++) this._handSilence(this._hands[i], t);
      this._master.gain.setTargetAtTime(0, t, MUTE_TAU);
      if (!this._offline && typeof ctx.suspend === 'function') {
        setTimeout(() => {
          if (!this._suspended || this._susGen !== gen || ctx.state !== 'running') return;
          try { Promise.resolve(ctx.suspend()).catch(() => {}); } catch (e) { /* not suspendable */ }
        }, SUSPEND_DELAY_MS);
      }
    } else {
      this._resume();
      this._master.gain.setTargetAtTime(this._enabled ? MASTER_LEVEL : 0, t, MUTE_TAU);
    }
  }

  setTheme(theme) {
    const th = theme && Array.isArray(theme.chord) && theme.chord.length ? theme : THEMES[0];
    this._theme = th;
    this._root = clamp(Math.round(num(th.root, 57)), 30, 84);
    if (!this.ready || !this._ambient) return;
    const key = th.chord.join(',');
    if (key === this._padKey) return;
    this._padKey = key;
    const t = this.ctx.currentTime;
    // retire the playing layers (faster if the player is clicking through themes), fade the new one in
    const many = this._layers.length >= 2;
    for (let i = 0; i < this._layers.length; i++) {
      const L = this._layers[i];
      if (L.retired) continue;
      L.retired = true;
      const tau = many ? 0.15 : 0.55;
      L.gain.gain.setTargetAtTime(0, t, tau);
      L.end = t + tau * 8;
      for (let k = 0; k < L.srcs.length; k++) L.srcs[k].stop(L.end);
    }
    this._layers.push(this._padLayer(th.chord, t, PAD_FADE_TAU));
  }

  // Per frame: listener pose, voice cleanup, stats. head/headFwd/headUp: {x,y,z} (headUp optional).
  update(dt, head, headFwd, headUp) {
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    if (head && headFwd && this._pose(head, headFwd, headUp)) {
      for (let i = 0; i < 2; i++) this._handPos(this._hands[i]);   // keep hand sources world-locked
    }
    this._drain(now);
    for (let i = 0; i < 2; i++) {                 // long-silent hands leave the graph (not rendered at all)
      const H = this._hands[i];
      if (H.on && now > H.quietAt + HAND_GATE) { H.on = false; H.out.disconnect(); }
    }
    // reap finished voices and retired pad layers; count what is alive
    let voices = 0, cap = 0, nodes = this.stats.persistentNodes;
    for (let i = 0; i < VOICE_POOL; i++) {
      const v = this._voices[i];
      if (!v.busy) continue;
      if (now > v.end) { this._reap(v); continue; }
      voices++; nodes += v.nn;
      if (v.capEnd > now) cap++;
    }
    for (let i = this._layers.length - 1; i >= 0; i--) {
      const L = this._layers[i];
      if (L.retired && now > L.end + REAP_PAD) {
        for (let k = 0; k < L.nodes.length; k++) { try { L.nodes[k].disconnect(); } catch (e) { /* already gone */ } }
        this._layers.splice(i, 1);
      } else nodes += L.nodes.length;
    }
    const s = this.stats;
    s.voices = voices; s.capVoices = cap; s.liveNodes = nodes; s.padLayers = this._layers.length;
    if (voices > s.peakVoices) s.peakVoices = voices;
    if (cap > s.peakCapVoices) s.peakCapVoices = cap;
    if (nodes > s.peakLiveNodes) s.peakLiveNodes = nodes;
    // a context that got suspended behind our back (OS / XR transitions) is resumed again (not ours: setSuspended)
    if (++this._frames % KICK_FRAMES === 0 && this._enabled && !this._suspended) this._kick();
  }

  // Continuous per-hand sound. st: { active, mode, strength, held, inflow, x, y, z } (core position).
  setHand(i, st) {
    if (!this._live || !st) return;
    const H = this._hands[i === 1 ? 1 : 0], t = this.ctx.currentTime;
    const strength = clamp(num(st.strength, 0), 0, 1), held = Math.max(0, num(st.held, 0));
    const inflow = clamp(num(st.inflow, 0), 0, 1), heldN = 1 - Math.exp(-held / HUM_HELD_SCALE);
    let hum = 0, f = HUM_F_MIN + (HUM_F_MAX - HUM_F_MIN) * heldN, cut = 200, throbHz = 2, throbD = 0;
    let w = 0, wf = 600, wq = 0.8, swirl = 0.5, wlp = 2000;
    if (st.active && st.mode === 'blackhole') {
      hum = HUM_LEVEL * strength * (HUM_FLOOR + (1 - HUM_FLOOR) * heldN);   // audible from the first moment of a pull
      cut = 170 + 420 * strength + 1300 * heldN;
      throbHz = 1.5 + 5.5 * heldN; throbD = 0.1 + 0.3 * heldN;
      w = WHOOSH_BH * Math.pow(inflow, 0.8) * (0.35 + 0.65 * strength);
      wf = 380 + 950 * inflow; wq = 0.9; wlp = 1400 + 1600 * inflow; swirl = 0.35 + 1.3 * strength;
    } else if (st.active && st.mode === 'vacuum') {
      hum = HUM_LEVEL * 0.2 * strength;
      f = 120 + 50 * inflow; cut = 500 + 700 * strength;
      throbHz = 9 + 7 * inflow; throbD = 0.07;
      w = WHOOSH_VAC * (0.3 * strength + 0.7 * Math.pow(inflow, 0.7));
      wf = 1500 + 2700 * inflow; wq = 0.9 + 2.4 * inflow; wlp = 7000 + 4000 * inflow; swirl = 1.2;
    }
    const L = H.last;
    if (Number.isFinite(st.x) && Number.isFinite(st.y) && Number.isFinite(st.z)) {
      H.wx = st.x; H.wy = st.y; H.wz = st.z; H.has = true;
      H.dg = this._distGain(st.x, st.y, st.z);
      this._handPos(H);
    }
    hum *= H.dg; w *= H.dg;
    if (hum > 0 || w > 0) {
      H.quietAt = Infinity;
      if (!H.on) { H.on = true; H.out.connect(H.pan); H.out.connect(H.send); }   // levels are ~0 here: no click
    } else if (H.quietAt === Infinity) H.quietAt = t;
    this._tgt(H.level.gain, L, 0, hum, hum > L[0] ? HAND_TAU_UP : HAND_TAU_DOWN, 2e-4, t);
    this._tgt(H.wlevel.gain, L, 1, w, w > L[1] ? HAND_TAU_UP : HAND_TAU_DOWN, 2e-4, t);
    if (hum > 0 || w > 0) {                      // pitch/filter only move while audible
      this._tgt(H.sine.frequency, L, 2, f, 0.12, 0.15, t);
      this._tgt(H.saw.frequency, L, 3, f * 1.004, 0.12, 0.15, t);
      this._tgt(H.oct.frequency, L, 4, f * 2 + 0.37, 0.12, 0.3, t);
      this._tgt(H.lp.frequency, L, 5, cut, 0.1, 4, t);
      this._tgt(H.throb.frequency, L, 6, throbHz, 0.25, 0.05, t);
      this._tgt(H.throbD.gain, L, 7, throbD, 0.2, 0.005, t);
      this._tgt(H.wbp.frequency, L, 8, wf, 0.08, 6, t);
      this._tgt(H.wbp.Q, L, 9, wq, 0.15, 0.03, t);
      this._tgt(H.wlfo.frequency, L, 10, swirl, 0.3, 0.03, t);
      this._tgt(H.wlp.frequency, L, 14, wlp, 0.1, 20, t);
    }
  }

  // ---- one-shots ---------------------------------------------------------------------------------
  click(x, y, z, speed) {                       // orb–orb: glassy marble tick
    if (!this._live || !this._allow(T_CLICK)) return;
    const r = this._rand, now = this.ctx.currentTime;
    const v01 = clamp((num(speed, 1) - 0.4) / 3.2, 0, 1);
    const amp = CLICK_LEVEL * (0.18 + 0.82 * Math.pow(v01, 1.15)) * this._density(T_CLICK, now) * this._hitDuck(now);
    const bank = this._banks.tick, buf = bank[(r() * bank.length) | 0];
    const rate = 0.9 + 0.1 * v01 + 0.14 * r();
    this._hit(0, x, y, z, now + this._la + r() * CLICK_JITTER, buf, rate, amp, CLICK_SEND);
  }

  glass(x, y, z, speed) {                       // orb hits the glass box: bright resonant clink, in key
    if (!this._live || !this._allow(T_GLASS)) return;
    const r = this._rand, now = this.ctx.currentTime;
    const v01 = clamp((num(speed, 1) - 0.3) / 3.0, 0, 1);
    const amp = GLASS_LEVEL * (0.12 + 0.88 * Math.pow(v01, 1.25)) * this._density(T_GLASS, now) * this._hitDuck(now);
    // the box is an instrument: higher on the glass rings higher (pentatonic, theme key), a little random
    const yN = clamp(num(y, 1.2) / BOX_H, 0, 1);
    const deg = clamp(Math.round(yN * 7 + (r() - 0.5) * 2.2), 0, 9);
    const f = midiToHz(this._root + GLASS_BASE + pentaSemis(deg)) * (1 + (r() - 0.5) * 0.008);
    const buf = this._bell(this._banks.clinkLo, this._banks.clinkHi, f);
    this._hit(0, x, y, z, now + this._la + r() * GLASS_JITTER, buf, this._rate, amp, GLASS_SEND);
  }

  touch(x, y, z, speed) {                       // hand–orb: softer, lower tock
    if (!this._live || !this._allow(T_TOUCH)) return;
    const r = this._rand, now = this.ctx.currentTime;
    const v01 = clamp((num(speed, 1) - 0.3) / 2.5, 0, 1);
    const amp = TOUCH_LEVEL * (0.2 + 0.8 * v01) * this._density(T_TOUCH, now);
    const bank = this._banks.tock;
    this._hit(0, x, y, z, now + this._la + r() * 0.006, bank[(r() * bank.length) | 0], 0.88 + 0.24 * r(), amp, TOUCH_SEND);
  }

  spawn(x, y, z) {                              // vacuum respawn: very quiet bubble blip
    if (!this._live || !this._allow(T_SPAWN)) return;
    const r = this._rand, now = this.ctx.currentTime, bank = this._banks.bubble;
    this._hit(0, x, y, z, now + this._la + r() * 0.02, bank[(r() * bank.length) | 0], 0.9 + 0.35 * r(),
      SPAWN_LEVEL * this._density(T_SPAWN, now), SPAWN_SEND);
  }

  grab(x, y, z) { this._clay(x, y, z, true); }  // sculpt: squishy clay
  drop(x, y, z) { this._clay(x, y, z, false); }

  pop(x, y, z, combo, special) {                // vacuum bloop climbing a pentatonic scale; special = bell chime
    if (!this._live || !this._allow(T_POP)) return;
    const ctx = this.ctx, r = this._rand, now = ctx.currentTime;
    let deg = Math.max(1, Math.floor(num(combo, 1))) - 1;
    if (deg > POP_TOP) deg = POP_TOP - 2 + ((deg - POP_TOP - 1) % 3);   // trill on the top three notes
    const note = this._root + POP_BASE + pentaSemis(deg), f = midiToHz(note);
    const t0 = now + this._la + r() * 0.003, len = special ? 1.5 : 0.25;
    const v = this._alloc(1, t0, len, special ? 0.45 : 0.25);
    if (!v) return;
    this._place(x, y, z);
    const out = this._g(v, POP_LEVEL * this._density(T_POP, now) * this._dg);
    this._pan(v, out); v.out = out;
    this._send(v, out, special ? POP_SEND * 1.8 : POP_SEND);
    const lo = f < 700, b = this._banks;
    this._sample(v, out, t0, (lo ? b.bloopLo : b.bloopHi)[0], f / (lo ? 440 : 1100), 1);
    if (special) {                               // bell chime: octave, twelfth, two octaves (2nd/3rd deferred)
      for (let k = 0; k < 3; k++) {
        const buf = this._bell(b.bellLo, b.bellHi, midiToHz(note + (k === 0 ? 12 : k === 1 ? 19 : 24)));
        const at = t0 + 0.012 + k * 0.05, amp = POP_CHIME * (1 - k * 0.25);
        if (k === 0) this._sample(v, out, at, buf, this._rate, amp);
        else this._defer(at, buf, this._rate, amp, v, out, null);
      }
    }
    this.stats.played++;
  }

  boom(x, y, z, power, count) {                 // explosion: sub drop + filtered noise + pentatonic shimmer + duck
    if (!this._live || !this._allow(T_BOOM)) return;
    const ctx = this.ctx, r = this._rand, now = ctx.currentTime;
    const pw = clamp(num(power, 0.6), 0, 1.5) / 1.5;
    const size = 0.45 + 0.55 * clamp(num(count, 60) / 150, 0, 1);
    const L = Math.max(BOOM_FLOOR, (0.3 + 0.7 * pw * pw) * size);   // a small snap still reads as a blast .. 1
    const t0 = now + this._la, len = 2.9;
    const v = this._alloc(1, t0, len, 1.0);
    if (!v) return;
    this._boomAt = now;
    this._pos(x, y, z);
    const bx = this._px, by = this._py, bz = this._pz;
    this._place(bx, by, bz);
    const dg = this._dg, out = this._g(v, BOOM_LEVEL * L * dg);
    this._pan(v, out); v.out = out;
    this._send(v, out, BOOM_SEND);
    // 1) sub drop 90 -> 30 Hz, and a triangle thump with harmonics small speakers can play
    const sub = this._v(v, ctx.createOscillator());
    sub.type = 'sine';
    sub.frequency.setValueAtTime(90, t0);
    sub.frequency.exponentialRampToValueAtTime(30, t0 + 0.75);
    this._env(v, sub, out, t0, 1.7, 0.035, 0.32, 1.0);   // the sub swells in after the crack: no stacked peaks
    this._src(v, sub, t0, t0 + 1.75);
    const th = this._v(v, ctx.createOscillator());
    th.type = 'triangle';
    th.frequency.setValueAtTime(170, t0);
    th.frequency.exponentialRampToValueAtTime(52, t0 + 0.24);
    this._env(v, th, out, t0, 0.5, 0.006, 0.082, 0.42);
    this._src(v, th, t0, t0 + 0.52);
    // 2) noise burst through a low-pass that closes (bright crack -> dark rumble), never harsh
    const ns = this._v(v, ctx.createBufferSource());
    ns.buffer = this._noise;
    const lp = this._v(v, ctx.createBiquadFilter());
    lp.type = 'lowpass'; lp.Q.value = 0.6;
    lp.frequency.setValueAtTime(1100 + 3400 * pw, t0);
    lp.frequency.exponentialRampToValueAtTime(150, t0 + 1.4);
    ns.connect(lp);
    this._env(v, lp, out, t0, 1.9, 0.004, 0.28, 0.62);
    this._src(v, ns, t0, t0 + 1.95, r() * (this._noise.duration - 2.1));
    // 3) sparkly pentatonic shimmer tail in the theme key, falling like glitter, spread around the blast
    const n = Math.round(4 + 10 * pw * size);
    const shimSend = this._g(v, 0.75);           // shared reverb send of all shimmer notes
    shimSend.connect(this._revIn);
    let deg = 9 + ((r() * 3) | 0), tt = t0 + 0.05;
    for (let k = 0; k < n; k++) {                // queued: update() builds them a couple per frame
      const f = midiToHz(this._root + GLASS_BASE + pentaSemis(deg));
      const buf = this._bell(this._banks.bellLo, this._banks.bellHi, f);
      this._place(bx + (k % 3 === 0 ? -0.5 : k % 3 === 1 ? 0.5 : 0), by + 0.25 * (k % 2), bz);  // spread around the blast
      this._defer(tt, buf, this._rate, BOOM_SHIMMER * L * dg * (1 - 0.6 * (k / n)), v, this._spks[this._spkI], shimSend);
      deg -= 1 + ((r() * 2) | 0); if (deg < 2) deg += 5 + ((r() * 3) | 0);
      tt += 0.045 + 0.1 * r() * (0.5 + k / n);
    }
    // 4) duck the ambient bed briefly
    const duck = this._padDuck.gain;
    duck.setTargetAtTime(1 - DUCK_DEPTH * (0.5 + 0.5 * L), t0, 0.04);
    duck.setTargetAtTime(1, t0 + DUCK_HOLD, DUCK_RECOVER);
    this.stats.played++;
  }

  release(x, y, z, count) {                     // soft whoosh for a throw / release
    if (!this._live || !this._allow(T_REL)) return;
    const ctx = this.ctx, r = this._rand, now = ctx.currentTime;
    const c = clamp(num(count, 50) / 150, 0, 1), t0 = now + this._la, len = 0.62;
    const v = this._alloc(1, t0, len, 0.3);
    if (!v) return;
    this._place(x, y, z);
    const out = this._g(v, REL_LEVEL * (0.35 + 0.65 * c) * this._dg);
    this._pan(v, out); v.out = out;
    this._send(v, out, REL_SEND);
    const ns = this._v(v, ctx.createBufferSource());
    ns.buffer = this._noise;
    const bp = this._v(v, ctx.createBiquadFilter());
    bp.type = 'bandpass'; bp.Q.value = 1.3;
    bp.frequency.setValueAtTime(320, t0);
    bp.frequency.exponentialRampToValueAtTime(1300 + 500 * c, t0 + 0.16);
    bp.frequency.exponentialRampToValueAtTime(420, t0 + 0.6);
    ns.connect(bp);
    this._env(v, bp, out, t0, 0.6, 0.2, 0.12, 1);
    this._src(v, ns, t0, t0 + 0.62, r() * (this._noise.duration - 0.7));
    this.stats.played++;
  }

  inhale(x, y, z) {                             // a hand closes (black hole / vacuum): a quick breath in + a low note
    if (!this._live || !this._allow(T_INHALE)) return;
    const ctx = this.ctx, r = this._rand, now = ctx.currentTime, t0 = now + this._la, len = 0.11;
    const v = this._alloc(1, t0, len, len);
    if (!v) return;
    this._place(x, y, z);
    const out = this._g(v, INHALE_LEVEL * this._dg);
    this._pan(v, out); v.out = out;
    this._send(v, out, INHALE_SEND);
    // air drawn in: noise through a band-pass sweeping down toward the palm
    const ns = this._v(v, ctx.createBufferSource());
    ns.buffer = this._noise;
    const bp = this._v(v, ctx.createBiquadFilter());
    bp.type = 'bandpass'; bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(2800 + 400 * r(), t0);
    bp.frequency.exponentialRampToValueAtTime(480, t0 + 0.09);
    ns.connect(bp);
    this._env(v, bp, out, t0, 0.095, 0.022, 0.035, 1);
    this._src(v, ns, t0, t0 + 0.1, r() * (this._noise.duration - 0.2));
    // one low pentatonic note in the theme key under it
    this._tone(v, out, t0 + 0.006, midiToHz(this._root + pentaSemis((r() * 3) | 0)), 0.09, 0.42, 0.008, 0.035);
    this.stats.played++;
  }

  charged(x, y, z) {                            // the black-hole ball is full: a soft bell (root + fifth), in key
    if (!this._live || !this._allow(T_CHARGE)) return;
    const now = this.ctx.currentTime, t0 = now + this._la, b = this._banks, R = this._root;
    const v = this._alloc(1, t0, 1.6, 0.3);
    if (!v) return;
    this._place(x, y, z);
    const out = this._g(v, CHARGE_LEVEL * this._dg);
    this._pan(v, out); v.out = out;
    this._send(v, out, CHARGE_SEND);
    let buf = this._bell(b.bellLo, b.bellHi, midiToHz(R + 24));
    this._sample(v, out, t0, buf, this._rate, 1);
    buf = this._bell(b.bellLo, b.bellHi, midiToHz(R + 31));
    this._sample(v, out, t0 + 0.07, buf, this._rate, 0.75);
    this.stats.played++;
  }

  ui(type) {                                    // head-locked soft UI sounds in the theme key
    if (!this._live) return;
    if (!this._allow(type === 'hover' ? T_HOVER : T_UI)) return;
    const ctx = this.ctx, now = ctx.currentTime, t0 = now + this._la, R = this._root, b = this._banks;
    const len = type === 'hover' ? 0.08 : type === 'press' || type === 'toggle' ? 0.25 : 1.6;
    const v = this._alloc(1, t0, len, Math.min(len, 0.3));
    if (!v) return;
    const out = this._g(v, 1);
    out.connect(this._uiBus); v.out = out;
    const bell = (dt, midi, amp) => { const buf = this._bell(b.bellLo, b.bellHi, midiToHz(midi)); this._sample(v, out, t0 + dt, buf, this._rate, amp); };
    switch (type) {
      case 'hover': this._tone(v, out, t0, midiToHz(R + 43), 0.06, 0.09, 0.001, 0.01); break;
      case 'press':
        this._sample(v, out, t0, b.tock[0], 1.35, 0.32);
        this._tone(v, out, t0, midiToHz(R + 31), 0.14, 0.09, 0.003, 0.021);
        break;
      case 'toggle':
        this._sample(v, out, t0, b.tick[3], 0.8, 0.12);
        this._sample(v, out, t0 + 0.05, b.tick[9], 1.1, 0.1);
        this._tone(v, out, t0 + 0.05, midiToHz(R + 36), 0.12, 0.05, 0.003, 0.018);
        break;
      case 'open': this._send(v, out, 0.35); bell(0, R + 24, 0.2); bell(0.07, R + 31, 0.17); break;
      case 'close': this._send(v, out, 0.3); bell(0, R + 31, 0.16); bell(0.07, R + 24, 0.14); break;
      case 'mode':
        this._send(v, out, 0.35);
        bell(0, R + 24, 0.16); bell(0.055, R + 28, 0.15); bell(0.11, R + 31, 0.15); bell(0.165, R + 36, 0.17);
        break;
      case 'theme':
        this._send(v, out, 0.5);
        for (let k = 0; k < 7; k++) bell(k * 0.036, R + 24 + pentaSemis(k), 0.15 * (1 - k * 0.07));
        break;
      default: this._tone(v, out, t0, midiToHz(R + 31), 0.1, 0.06, 0.002, 0.015);
    }
    this.stats.played++;
  }

  // ---- internals: building -----------------------------------------------------------------------------
  _build() {
    const ctx = this.ctx, t = ctx.currentTime, tb = nowMs();
    this._la = clamp((ctx.baseLatency || 0) + 0.006, 0.012, 0.035);   // schedule-ahead (s)
    const P = (node) => { this.stats.persistentNodes++; return node; };
    const gain = (v) => { const g = P(ctx.createGain()); g.gain.value = v; return g; };

    // output: master -> DC block -> compressor -> soft clipper -> destination
    const shaper = P(ctx.createWaveShaper());
    const curve = new Float32Array(2049);
    for (let i = 0; i < curve.length; i++) {
      const x = ((i / (curve.length - 1)) * 2 - 1) * 2, ax = Math.abs(x);   // pre-gain 0.5: covers ±2 input
      const y = ax < CLIP_KNEE ? ax : CLIP_KNEE + (CLIP_CEIL - CLIP_KNEE) * Math.tanh((ax - CLIP_KNEE) / (CLIP_CEIL - CLIP_KNEE));
      curve[i] = x < 0 ? -y : y;
    }
    curve[1024] = 0;
    shaper.curve = curve; shaper.oversample = 'none';
    const clipIn = gain(0.5);
    clipIn.connect(shaper); shaper.connect(ctx.destination);
    const comp = P(ctx.createDynamicsCompressor());
    comp.threshold.value = COMP_THRESHOLD; comp.knee.value = COMP_KNEE; comp.ratio.value = COMP_RATIO;
    comp.attack.value = COMP_ATTACK; comp.release.value = COMP_RELEASE;
    comp.connect(clipIn);
    const dc = P(ctx.createBiquadFilter());
    dc.type = 'highpass'; dc.frequency.value = DC_HP; dc.Q.value = 0.707;
    dc.connect(comp);
    this._master = gain(this._enabled && !this._suspended ? MASTER_LEVEL : 0);
    this._master.connect(dc);
    this._dry = gain(1);
    this._dry.connect(this._master);
    this._uiBus = gain(UI_LEVEL);
    this._uiBus.connect(this._dry);

    // every sample buffer: from the idle-time prebake, or baked right here (see prebake())
    const sr = ctx.sampleRate, D = this._bake(sr);
    const B = (data) => { const b = ctx.createBuffer(1, data.length, sr); b.getChannelData(0).set(data); return b; };

    // reverb: mono send -> HPF -> convolver -> wet
    this._revIn = gain(1);
    this._revIn.channelCount = 1; this._revIn.channelCountMode = 'explicit'; this._revIn.channelInterpretation = 'speakers';
    const revHp = P(ctx.createBiquadFilter());
    revHp.type = 'highpass'; revHp.frequency.value = REVERB_HP; revHp.Q.value = 0.6;
    const conv = P(ctx.createConvolver());
    conv.normalize = false;
    const ir = ctx.createBuffer(2, D.ir[0].length, sr);
    ir.getChannelData(0).set(D.ir[0]); ir.getChannelData(1).set(D.ir[1]);
    conv.buffer = this._ir = ir;
    const revOut = gain(REVERB_RETURN);
    this._revIn.connect(revHp); revHp.connect(conv); conv.connect(revOut); revOut.connect(this._master);

    // shared noise + baked banks
    this._noise = B(D.noise);
    this._banks = {};
    for (const name in D.banks) this._banks[name] = D.banks[name].map(B);
    this._bankRef = [880, 1760];
    // deferred notes: a preallocated pool of reusable records (e.v === null means free)
    this._q = [];
    for (let i = 0; i < QUEUE_SIZE; i++) this._q.push({ t: 0, buf: null, rate: 1, amp: 0, v: null, gen: 0, a: null, b: null });
    this._qLen = 0;

    // waveforms: soft string-ish pad, round bloop
    const wave = (amps) => {
      const re = new Float32Array(amps.length + 1), im = new Float32Array(amps.length + 1);
      for (let k = 0; k < amps.length; k++) im[k + 1] = amps[k];
      return ctx.createPeriodicWave(re, im);
    };
    this._padWave = wave([1, 0.42, 0.22, 0.12, 0.07, 0.04, 0.025, 0.015]);

    // head-locked HRTF virtual speakers (fixed forever) + an identity listener
    const dirs = [0, 1, 0, 0, -1, 0];
    for (const [elDeg, n] of SPK_RINGS) {
      const e = (elDeg * Math.PI) / 180;
      for (let k = 0; k < n; k++) {                // every ring has a speaker straight ahead (azimuth 0)
        const az = (2 * Math.PI * k) / n;
        dirs.push(Math.sin(az) * Math.cos(e), Math.sin(e), -Math.cos(az) * Math.cos(e));
      }
    }
    this._spk = new Float64Array(dirs);
    this._spks = [];
    for (let i = 0; i < this._spk.length / 3; i++) {
      const pan = this._panner();
      this._setPos(pan, this._spk[i * 3], this._spk[i * 3 + 1], this._spk[i * 3 + 2]);
      pan.connect(this._dry);
      this._spks.push(pan);
    }
    const prime = ctx.createBufferSource();       // one silent block through every speaker: an HRTF panner
    prime.buffer = ctx.createBuffer(1, 128, ctx.sampleRate);   // that never had input keeps costing CPU
    for (let i = 0; i < this._spks.length; i++) prime.connect(this._spks[i]);
    prime.start(t);
    const Lr = ctx.listener;
    if (Lr.positionX) {
      Lr.positionX.value = 0; Lr.positionY.value = 0; Lr.positionZ.value = 0;
      Lr.forwardX.value = 0; Lr.forwardY.value = 0; Lr.forwardZ.value = -1; Lr.upX.value = 0; Lr.upY.value = 1; Lr.upZ.value = 0;
    } else if (Lr.setPosition) { Lr.setPosition(0, 0, 0); Lr.setOrientation(0, 0, -1, 0, 1, 0); }
    // voice records
    this._voices = [];
    for (let i = 0; i < VOICE_POOL; i++) {
      this._voices.push({ gen: 0, busy: false, prio: 0, start: 0, end: 0, capEnd: 0, out: null,
        nodes: new Array(VOICE_NODES).fill(null), nn: 0, srcs: new Array(VOICE_NODES).fill(null), ns: 0 });
    }
    // hands
    this._hands = [this._makeHand(0, t), this._makeHand(1, t)];

    // ambient pad
    this._padBus = gain(PAD_LEVEL);
    this._padDuck = gain(1);
    this._padBus.connect(this._padDuck); this._padDuck.connect(this._master);
    const padSend = gain(PAD_SEND);
    this._padBus.connect(padSend); padSend.connect(this._revIn);
    this._layers = [];
    if (this._ambient) {
      this._padKey = this._theme.chord.join(',');
      this._layers.push(this._padLayer(this._theme.chord, t, 1.1));
    }
    for (let k = 0; k < T_COUNT; k++) { this._tok[k] = BURST[k]; this._tokT[k] = t; this._actT[k] = t; }
    this.stats.buildMs = nowMs() - tb;
  }

  _panner() {
    const p = this.ctx.createPanner();
    this.stats.persistentNodes++; this.stats.panners++;
    p.panningModel = 'HRTF'; p.distanceModel = 'inverse';
    p.refDistance = 1; p.rolloffFactor = 0; p.maxDistance = 10000;   // distance gain is ours (see DIST_*)
    this._setPos(p, 0, 0, -1);
    return p;
  }

  // The sample data for a context at rate sr: the prebake's (finishing what is left of it right now) when it was
  // made at this rate and init() allows it, else baked here with this._rand. Either way the PRNG ends in the same
  // state, so later one-shot variety matches too. Sets stats.bakeMs (time spent baking inside init).
  _bake(sr) {
    const t0 = nowMs(), job = this._pre;
    this._pre = null;
    let out;
    if (job && this._usePre && job.sr === sr) {
      while (!job.finished) if (job.it.next().done) job.finished = true;
      job.resolve(true);
      this._rand = job.rnd;
      this.stats.prebakeMs = job.ms; this.stats.prebaked = true;
      out = job.out;
    } else {
      if (job) job.resolve(false);
      out = {};
      const it = bakeAll(sr, this._rand, out);
      while (!it.next().done) { /* bake it all now */ }
    }
    this.stats.bakeMs = nowMs() - t0;
    return out;
  }

  _makeHand(i, t) {
    const ctx = this.ctx, P = (n) => { this.stats.persistentNodes++; return n; };
    const gain = (v) => { const g = P(ctx.createGain()); g.gain.value = v; return g; };
    const osc = (type, f) => { const o = P(ctx.createOscillator()); o.type = type; o.frequency.value = f; o.start(t); return o; };
    const H = { last: new Float64Array(15).fill(NaN), dg: 1, has: false, wx: 0, wy: 0, wz: 0, px: NaN, py: NaN, pz: NaN };  // last targets set (skip redundant automation)
    H.pan = this._panner(); H.pan.connect(this._dry);
    H.out = gain(1); H.send = gain(HAND_SEND); H.send.connect(this._revIn);   // H.out is (dis)connected by the gate
    H.on = false; H.quietAt = Infinity;
    H.level = gain(0); H.level.connect(H.out);
    H.vca = gain(1); H.vca.connect(H.level);             // throb AM rides on top of a unit gain
    H.lp = P(ctx.createBiquadFilter()); H.lp.type = 'lowpass'; H.lp.frequency.value = 200; H.lp.Q.value = 0.9;
    H.lp.connect(H.vca);
    H.sine = osc('sine', HUM_F_MIN); const sm = gain(0.8); H.sine.connect(sm); sm.connect(H.vca);
    H.saw = osc('sawtooth', HUM_F_MIN * 1.004); const wm = gain(0.36); H.saw.connect(wm); wm.connect(H.lp);
    H.oct = osc('sine', HUM_F_MIN * 2); const om = gain(0.2); H.oct.connect(om); om.connect(H.vca);
    H.throb = osc('sine', 2); H.throbD = gain(0); H.throb.connect(H.throbD); H.throbD.connect(H.vca.gain);
    H.wsrc = P(ctx.createBufferSource()); H.wsrc.buffer = this._noise; H.wsrc.loop = true;
    H.wbp = P(ctx.createBiquadFilter()); H.wbp.type = 'bandpass'; H.wbp.frequency.value = 600; H.wbp.Q.value = 0.8;
    H.wlp = P(ctx.createBiquadFilter()); H.wlp.type = 'lowpass'; H.wlp.frequency.value = 2000; H.wlp.Q.value = 0.5;
    H.wlevel = gain(0);
    H.wsrc.connect(H.wbp); H.wbp.connect(H.wlp); H.wlp.connect(H.wlevel); H.wlevel.connect(H.out);
    H.wsrc.start(t, i * 1.1);
    H.wlfo = osc('sine', 0.5); const wd = gain(260); H.wlfo.connect(wd); wd.connect(kRate(H.wbp.detune));  // swirling
    return H;
  }

  _handSilence(H, t) {
    H.level.gain.setTargetAtTime(0, t, HAND_TAU_DOWN); H.last[0] = 0;
    H.wlevel.gain.setTargetAtTime(0, t, HAND_TAU_DOWN); H.last[1] = 0;
    if (H.quietAt === Infinity) H.quietAt = t;
  }

  // One pad layer: each chord note = 2 detuned oscillators (they beat slowly) -> voice gain (slow tremolo,
  // each note at its own rate, so the chord keeps evolving) -> stereo pan, all through a slowly breathing
  // low-pass. Fades in with time constant `tau`.
  _padLayer(chord, t, tau) {
    const ctx = this.ctx, L = { gain: null, nodes: [], srcs: [], retired: false, end: Infinity };
    const add = (n) => { L.nodes.push(n); this.stats.created++; return n; };
    const osc = (f) => { const o = add(ctx.createOscillator()); o.frequency.value = f; L.srcs.push(o); o.start(t); return o; };
    const gain = (v) => { const g = add(ctx.createGain()); g.gain.value = v; return g; };
    L.gain = gain(0);
    L.gain.gain.setTargetAtTime(1, t, tau);
    L.gain.connect(this._padBus);
    const lp = add(ctx.createBiquadFilter());
    lp.type = 'lowpass'; lp.frequency.value = PAD_CUTOFF; lp.Q.value = 0.5;
    lp.connect(L.gain);
    const fl = osc(PAD_FILTER_LFO_HZ), fd = gain(PAD_FILTER_LFO_CENTS);
    fl.connect(fd); fd.connect(kRate(lp.detune));
    const n = Math.min(5, chord.length);
    for (let k = 0; k < n; k++) {
      const f = midiToHz(clamp(num(chord[k], 48), 24, 96)), base = PAD_WEIGHT[k] / n;
      const vg = gain(base);
      let dest = lp;
      if (ctx.createStereoPanner) { const sp = add(ctx.createStereoPanner()); sp.pan.value = PAD_PAN[k]; sp.connect(lp); dest = sp; }
      vg.connect(dest);
      const a = osc(f), b = osc(f);
      a.setPeriodicWave(this._padWave); b.setPeriodicWave(this._padWave);
      a.detune.value = -PAD_DETUNE[k] * 0.5; b.detune.value = PAD_DETUNE[k] * 0.5;
      a.connect(vg); b.connect(vg);
      const lfo = osc(PAD_LFO_HZ[k]);
      const la = gain(base * PAD_TREMOLO);
      lfo.connect(la); la.connect(kRate(vg.gain));
    }
    return L;
  }

  // ---- internals: voices -------------------------------------------------------------------------------
  // Reserve a voice record. prio 0 = texture (dropped first), 1 = feedback the player caused.
  _alloc(prio, t0, len, capLen) {
    const now = this.ctx.currentTime;
    let free = null, nCap = 0, nLow = 0, victim = null;
    for (let i = 0; i < VOICE_POOL; i++) {
      const v = this._voices[i];
      if (v.busy && now > v.end) this._reap(v);
      if (!v.busy) { if (!free) free = v; continue; }
      if (v.capEnd > now) {
        nCap++;
        if (v.prio === 0) { nLow++; if (!victim || v.start < victim.start) victim = v; }
      }
    }
    if (!free) { this.stats.dropped++; return null; }
    if (prio === 0) {
      if (nLow >= LOW_CAP || nCap >= MAX_ONESHOTS) { this.stats.dropped++; return null; }
    } else if (nCap >= MAX_ONESHOTS) {
      if (!victim) { this.stats.dropped++; return null; }
      this._fade(victim, now);
      this.stats.stolen++;
    }
    free.gen++; free.busy = true; free.prio = prio; free.start = t0; free.end = t0 + len + REAP_PAD;
    free.capEnd = t0 + Math.min(len, capLen); free.nn = 0; free.ns = 0; free.out = null;
    return free;
  }

  _fade(v, now) {                               // steal: quick fade, then stop (never a hard cut)
    if (v.out) {
      const g = v.out.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, now + 0.015);
    }
    for (let k = 0; k < v.ns; k++) { try { v.srcs[k].stop(now + 0.02); } catch (e) { /* not started */ } }
    v.capEnd = now; v.end = Math.min(v.end, now + 0.03 + REAP_PAD);
  }

  _reap(v) {
    for (let k = 0; k < v.nn; k++) { try { v.nodes[k].disconnect(); } catch (e) { /* fine */ } v.nodes[k] = null; }
    for (let k = 0; k < v.ns; k++) v.srcs[k] = null;
    v.nn = 0; v.ns = 0; v.out = null; v.busy = false;
  }

  _v(v, node) { if (v.nn < VOICE_NODES) v.nodes[v.nn++] = node; this.stats.created++; return node; }
  _g(v, value) { const g = this._v(v, this.ctx.createGain()); g.gain.value = value; return g; }
  _src(v, s, t0, t1, offset) {
    if (v.ns < VOICE_NODES) v.srcs[v.ns++] = s;
    if (offset > 0) s.start(t0, offset); else s.start(t0);
    if (t1 > t0) { s.stop(t1); this._keep(v, t1); }
  }
  _keep(v, t) { if (t + REAP_PAD > v.end) v.end = t + REAP_PAD; }   // a voice lives until its last sound ends
  _send(v, from, amount) { if (amount > 0) { const s = this._g(v, amount); from.connect(s); s.connect(this._revIn); } }
  // node -> envelope gain -> dest. Linear attack to amp over `att` s, exponential decay (time constant
  // `tau`), and over the last 20 ms a linear ramp from the exactly computed decay value to 0: the voice
  // starts and ends on zero (no click) with five cheap automation events.
  _env(v, node, dest, t0, dur, att, tau, amp) {
    const e = this._v(v, this.ctx.createGain()), g = e.gain, tEnd = t0 + dur, tA = tEnd - Math.min(0.02, dur * 0.1);
    att = Math.min(att, (tA - t0) * 0.9);
    g.value = 0;
    g.setValueAtTime(0, t0);
    g.linearRampToValueAtTime(amp, t0 + att);
    g.setTargetAtTime(0, t0 + att, tau);
    g.setValueAtTime(amp * Math.exp(-(tA - t0 - att) / tau), tA);
    g.linearRampToValueAtTime(0, tEnd);
    node.connect(e); e.connect(dest);
    return e;
  }
  _tone(v, dest, t0, f, dur, amp, att, tau) {
    const o = this._v(v, this.ctx.createOscillator());
    o.type = 'sine'; o.frequency.value = f;
    this._env(v, o, dest, t0, dur, att, tau, amp);
    this._src(v, o, t0, t0 + dur + 0.02);
  }
  // baked buffer -> gain(amp) [-> dest]; returns the gain
  _sample(v, dest, t0, buf, rate, amp) {
    const s = this._v(v, this.ctx.createBufferSource());
    s.buffer = buf; s.playbackRate.value = rate;
    const g = this._g(v, amp);
    s.connect(g); if (dest) g.connect(dest);
    this._src(v, s, t0, 0);
    this._keep(v, t0 + buf.duration / rate);
    return g;
  }
  // Queue a baked note for later construction: buf at time t into node a (and b), owned by voice v.
  _defer(t, buf, rate, amp, v, a, b) {
    if (this._qLen >= QUEUE_SIZE) { this.stats.queueDropped++; return; }   // full: drop (only sparkle notes)
    for (let i = 0; i < QUEUE_SIZE; i++) {
      const e = this._q[i];
      if (e.v !== null) continue;
      e.t = t; e.buf = buf; e.rate = rate; e.amp = amp; e.v = v; e.gen = v.gen; e.a = a; e.b = b;
      this._qLen++; this.stats.queued++;
      this._keep(v, t + buf.duration / rate);   // keep the owner alive until this note has rung out
      return;
    }
  }
  // Build the queued notes that start within QUEUE_AHEAD, earliest first, at most QUEUE_PER_FRAME per call.
  // Notes already late (a late start would break the rhythm) or whose voice was recycled are dropped.
  _drain(now) {
    for (let k = 0; k < QUEUE_PER_FRAME && this._qLen > 0; k++) {
      let best = null;
      for (let i = 0; i < QUEUE_SIZE; i++) {
        const e = this._q[i];
        if (e.v === null) continue;
        if (e.t < now || !e.v.busy || e.v.gen !== e.gen) { this._unq(e); this.stats.queueDropped++; continue; }
        if (e.t <= now + QUEUE_AHEAD && (!best || e.t < best.t)) best = e;
      }
      if (!best) return;
      const g = this._sample(best.v, best.a, best.t, best.buf, best.rate, best.amp);
      if (best.b) g.connect(best.b);
      this._unq(best); this.stats.queueBuilt++;
    }
  }
  _unq(e) { e.v = null; e.buf = null; e.a = null; e.b = null; this._qLen--; }
  // A spatial one-shot from a baked buffer (ticks, clinks, tocks, bubbles, squishes).
  _hit(prio, x, y, z, t0, buf, rate, amp, send) {
    const len = buf.duration / rate;
    const v = this._alloc(prio, t0, len, CAP_WINDOW);
    if (!v) return;
    this._place(x, y, z);
    const g = this._sample(v, null, t0, buf, rate, amp * this._dg);
    this._pan(v, g);
    v.out = g;
    this._send(v, g, send);
    this.stats.played++;
  }
  _clay(x, y, z, up) {
    if (!this._live || !this._allow(T_CLAY)) return;
    const r = this._rand, bank = up ? this._banks.grab : this._banks.drop;
    this._hit(1, x, y, z, this.ctx.currentTime + this._la, bank[(r() * bank.length) | 0], 0.92 + 0.16 * r(),
      CLAY_LEVEL * (up ? 1 : 1.25), CLAY_SEND);
  }
  // Pick the clink/bell buffer whose reference pitch is nearest and set this._rate for frequency f.
  _bell(lo, hi, f) {
    const useHi = f > 1250, bank = useHi ? hi : lo;
    this._rate = clamp(f / this._bankRef[useHi ? 1 : 0], 0.25, 2.5);
    return bank[(this._rand() * bank.length) | 0];
  }

  // ---- internals: space ----------------------------------------------------------------------------------
  // Validated position into this._px/_py/_pz (bad numbers -> just in front of the listener).
  _pos(x, y, z) {
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) { this._px = x; this._py = y; this._pz = z; }
    else { this._px = this._hx + this._fx * 0.6; this._py = this._hy + this._fy * 0.6; this._pz = this._hz + this._fz * 0.6; }
  }
  // Where a sound at (x,y,z) goes: validated position, distance gain (this._dg) and the head-locked
  // speaker nearest to its direction in head space (this._spkI).
  _place(x, y, z) {
    this._pos(x, y, z);
    const d = this._local(this._px, this._py, this._pz);
    this._dg = d > DIST_REF ? DIST_REF / (DIST_REF + DIST_ROLLOFF * (d - DIST_REF)) : 1;
    let lx = this._lx, ly = this._ly, lz = this._lz;
    if (d > 1e-3) { lx /= d; ly /= d; lz /= d; } else { lx = 0; ly = 0; lz = -1; }
    const S = this._spk, n = S.length / 3;
    let best = 0, bc = -9;
    for (let i = 0; i < n; i++) {
      const c = lx * S[i * 3] + ly * S[i * 3 + 1] + lz * S[i * 3 + 2];
      if (c > bc) { bc = c; best = i; }
    }
    this._spkI = best;
  }
  _pan(v, node) { node.connect(this._spks[this._spkI]); }
  // World point -> head-local coordinates (x right, y up, z back: the Web Audio listener frame) in
  // this._lx/_ly/_lz; returns the distance to the head.
  _local(x, y, z) {
    const dx = x - this._hx, dy = y - this._hy, dz = z - this._hz;
    this._lx = dx * this._rx + dy * this._ry + dz * this._rz;
    this._ly = dx * this._ux + dy * this._uy + dz * this._uz;
    this._lz = -(dx * this._fx + dy * this._fy + dz * this._fz);
    return Math.hypot(dx, dy, dz);
  }
  _distGain(x, y, z) {
    const d = Math.hypot(x - this._hx, y - this._hy, z - this._hz);
    return d > DIST_REF ? DIST_REF / (DIST_REF + DIST_ROLLOFF * (d - DIST_REF)) : 1;
  }
  _handPos(H) {                                 // hand panner follows the hand in head space (continuous)
    if (!H.has) return;
    this._local(H.wx, H.wy, H.wz);
    if (Math.abs(this._lx - H.px) + Math.abs(this._ly - H.py) + Math.abs(this._lz - H.pz) <= HAND_MOVE) return;
    H.px = this._lx; H.py = this._ly; H.pz = this._lz;
    this._setPos(H.pan, H.px, H.py, H.pz);
  }
  _setPos(p, x, y, z) {
    if (p.positionX) { p.positionX.value = x; p.positionY.value = y; p.positionZ.value = z; }
    else p.setPosition(x, y, z);
  }
  // Store the head pose (orthonormal basis). Returns true if it changed.
  _pose(head, fwd, up) {
    const px = head.x, py = head.y, pz = head.z;
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return false;
    let fx = num(fwd.x, 0), fy = num(fwd.y, 0), fz = num(fwd.z, -1);
    let l = Math.hypot(fx, fy, fz);
    if (!(l > 1e-6)) return false;
    fx /= l; fy /= l; fz /= l;
    let ux = 0, uy = 1, uz = 0;
    if (up) { ux = num(up.x, 0); uy = num(up.y, 1); uz = num(up.z, 0); }
    const d = ux * fx + uy * fy + uz * fz;        // make up orthogonal to forward
    ux -= d * fx; uy -= d * fy; uz -= d * fz;
    l = Math.hypot(ux, uy, uz);
    if (l < 1e-4) {                               // up parallel to forward: pick any perpendicular
      ux = 0; uy = 0; uz = 1;
      const d2 = uz * fz; ux -= d2 * fx; uy -= d2 * fy; uz -= d2 * fz;
      l = Math.hypot(ux, uy, uz) || 1;
    }
    ux /= l; uy /= l; uz /= l;
    const rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux;   // right = forward × up
    const changed = Math.abs(px - this._hx) + Math.abs(py - this._hy) + Math.abs(pz - this._hz) +
      Math.abs(fx - this._fx) + Math.abs(fy - this._fy) + Math.abs(fz - this._fz) + Math.abs(ux - this._ux) + Math.abs(uy - this._uy) + Math.abs(uz - this._uz) > 1e-5;
    this._hx = px; this._hy = py; this._hz = pz; this._fx = fx; this._fy = fy; this._fz = fz;
    this._ux = ux; this._uy = uy; this._uz = uz; this._rx = rx; this._ry = ry; this._rz = rz;
    return changed;
  }

  // ---- internals: control ----------------------------------------------------------------------------------
  _tgt(param, last, i, v, tau, eps, t) {        // smooth move, only when the target really changed
    if (Math.abs(v - last[i]) <= eps) return;
    last[i] = v;
    param.setTargetAtTime(v, t, tau);
  }
  _allow(type) {                                // token bucket
    const now = this.ctx.currentTime;
    let tok = this._tok[type] + (now - this._tokT[type]) * RATE[type];
    if (tok > BURST[type]) tok = BURST[type];
    this._tokT[type] = now;
    if (tok < 1) { this._tok[type] = tok; this.stats.limited++; return false; }
    this._tok[type] = tok - 1;
    return true;
  }
  _hitDuck(now) {                               // gain for clinks / ticks just after a boom (1 = no duck)
    const s = now - this._boomAt;
    if (s <= HIT_DUCK_HOLD) return s < 0 ? 1 : HIT_DUCK;
    return 1 - (1 - HIT_DUCK) * Math.exp(-(s - HIT_DUCK_HOLD) / HIT_DUCK_TAU);
  }
  _density(type, now) {                         // 1 when alone, quieter when many of the same play at once
    const a = this._act[type] * Math.exp(-(now - this._actT[type]) / DENS_TAU);
    this._act[type] = a + 1; this._actT[type] = now;
    return 1 / Math.sqrt(1 + a * DENS_K[type]);
  }
  _resume() {
    const ctx = this.ctx;
    if (!ctx || this._offline || ctx.state === 'running' || typeof ctx.resume !== 'function') return Promise.resolve(true);
    let p;
    try { p = ctx.resume(); } catch (e) { return Promise.resolve(false); }
    return Promise.race([
      Promise.resolve(p).then(() => true, () => false),
      new Promise((res) => setTimeout(() => res(false), RESUME_TIMEOUT_MS)),
    ]);
  }
  _kick() {
    const c = this.ctx;
    if (c && !this._offline && c.state !== 'running' && c.state !== 'closed') this._resume();
  }
}
