// Shared constants for ORBHOLE. Pure data: no three.js import, so Node tests can load it.

export const N = 300;              // number of orbs (fixed: the game is built around 300)
export const R = 0.013;            // orb radius in metres (blob of 300 is ~0.19 m across)
export const ACCENT_FRAC = 0.12;   // share of orbs drawn in the theme's accent colour
export const SUBSTEPS = 3;         // physics substeps per frame
export const MAX_DT = 1 / 30;      // frame dt is clamped to this before substepping

// Default blob anchor relative to the head when a session starts / on Recenter.
export const ANCHOR_FWD = 0.45;    // metres in front of the head (horizontal)
export const ANCHOR_DOWN = 0.30;   // metres below the eyes
export const ANCHOR_MIN_Y = 0.75;  // clamp for very short / seated players
export const ANCHOR_MAX_Y = 1.65;

// The glass box. Zero gravity: orbs float, and the box is the only thing that stops them.
// It stands on the floor, encloses the player and the blob, and is yawed to the player's facing at
// session start / Recenter. Its centre is the anchor moved BOX_Z_OFFSET metres back toward the player
// (in the facing frame), at y = BOX_H / 2. Hands pass through the glass; orbs never do.
export const BOX_W = 2.6;          // x size (m)
export const BOX_H = 2.4;          // y size (m), from the floor
export const BOX_D = 2.6;          // z size (m)
export const BOX_Z_OFFSET = 0.25;  // box centre sits this far from the anchor toward the player
export const WALL_RESTITUTION = 0.6;

export const MODES = [
  { id: 'blackhole', name: 'Black Hole', sub: 'Pull · Carry · Explode',
    hint: 'Close your hand to pull the orbs in.\nSnap it wide open to blow them up.' },
  { id: 'sculpt', name: 'Sculpt', sub: 'Push · Grab · Shape',
    hint: 'Push the orbs with your fingers.\nMake a fist to grab, pinch to pull strands.' },
  { id: 'vacuum', name: 'Vacuum', sub: 'Suck them all up',
    hint: 'Close your hand to vacuum the orbs.\nThey keep coming back. Accent orbs are worth 5.' },
];

// WebXR hand joint order (XRHand iteration order, WebXR Hand Input spec).
export const JOINT_NAMES = [
  'wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip',
];
export const J = {
  WRIST: 0,
  THUMB_MC: 1, THUMB_PROX: 2, THUMB_DIST: 3, THUMB_TIP: 4,
  INDEX_MC: 5, INDEX_PROX: 6, INDEX_INT: 7, INDEX_DIST: 8, INDEX_TIP: 9,
  MIDDLE_MC: 10, MIDDLE_PROX: 11, MIDDLE_INT: 12, MIDDLE_DIST: 13, MIDDLE_TIP: 14,
  RING_MC: 15, RING_PROX: 16, RING_INT: 17, RING_DIST: 18, RING_TIP: 19,
  PINKY_MC: 20, PINKY_PROX: 21, PINKY_INT: 22, PINKY_DIST: 23, PINKY_TIP: 24,
};
// Bones as [parent, child] joint index pairs (24 bones: wrist->each metacarpal, then each finger chain).
export const BONES = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8], [8, 9],
  [0, 10], [10, 11], [11, 12], [12, 13], [13, 14],
  [0, 15], [15, 16], [16, 17], [17, 18], [18, 19],
  [0, 20], [20, 21], [21, 22], [22, 23], [23, 24],
];
export const FINGERTIPS = [4, 9, 14, 19, 24];
export const MAX_COLLIDERS = 64;   // per hand; HandState.colliders is Float32Array(MAX_COLLIDERS * 7)

// Themes. Colours are sRGB hex. `chord` = MIDI notes for the ambient pad, `root` = MIDI root of the
// pentatonic scale used for pops / shimmer. `glow` scales orb emissive strength.
export const THEMES = [
  { id: 'nebula', name: 'Nebula', base: ['#38e1ff', '#5b7cff', '#2ab7ff'], accent: ['#ff3df0'], glow: 0.55,
    sky: { top: '#03030c', bottom: '#0a0f2e', neb1: '#3a2bff', neb2: '#ff2fd0' }, floor: '#3de8ff', hand: '#8fe9ff',
    chord: [45, 52, 57, 59, 64], root: 57 },
  { id: 'lava', name: 'Lava', base: ['#ff5a1f', '#ff2a14', '#ff8a1a'], accent: ['#ffe45c'], glow: 0.7,
    sky: { top: '#080201', bottom: '#260803', neb1: '#ff3b0f', neb2: '#ffb02e' }, floor: '#ff6a2a', hand: '#ffb27a',
    chord: [40, 47, 52, 55, 59], root: 52 },
  { id: 'toxic', name: 'Toxic', base: ['#7cff3a', '#2dff8c', '#b6ff2e'], accent: ['#b44dff'], glow: 0.6,
    sky: { top: '#010703', bottom: '#051d0d', neb1: '#1fff6a', neb2: '#8a2bff' }, floor: '#5dff6a', hand: '#b9ffb0',
    chord: [43, 50, 55, 57, 62], root: 55 },
  { id: 'candy', name: 'Candy', base: ['#ff8fd1', '#8fd3ff', '#fff08f', '#9fffcf'], accent: ['#ffffff'], glow: 0.45,
    sky: { top: '#0e0614', bottom: '#28133d', neb1: '#ff7ad1', neb2: '#7ad7ff' }, floor: '#ff9ad8', hand: '#ffd1ec',
    chord: [48, 55, 60, 64, 67], root: 60 },
  { id: 'ocean', name: 'Ocean', base: ['#1f6bff', '#00b7ff', '#2f8fff'], accent: ['#ff7a59'], glow: 0.55,
    sky: { top: '#01030a', bottom: '#03182f', neb1: '#0066ff', neb2: '#00ffd5' }, floor: '#29a8ff', hand: '#9ad8ff',
    chord: [38, 45, 50, 52, 57], root: 50 },
  { id: 'gold', name: 'Midas', base: ['#ffc93d', '#ffae1a', '#ffe08a'], accent: ['#f4f7ff'], glow: 0.5,
    sky: { top: '#060402', bottom: '#1a1205', neb1: '#ff9d00', neb2: '#fff1b8' }, floor: '#ffc24d', hand: '#ffe7a8',
    chord: [41, 48, 53, 57, 60], root: 53 },
  { id: 'pearl', name: 'Pearl', base: ['#eef2f8', '#d9e2ef', '#ffffff'], accent: ['#ff2b4a'], glow: 0.25,
    sky: { top: '#050608', bottom: '#151820', neb1: '#8aa0c8', neb2: '#ffffff' }, floor: '#dfe8ff', hand: '#ffffff',
    chord: [44, 51, 56, 58, 63], root: 56 },
  { id: 'prism', name: 'Prism', rainbow: true, base: ['#ff3d3d', '#ffd23d', '#3dff6e', '#3dd8ff', '#8a3dff', '#ff3dd0'],
    accent: ['#ffffff'], glow: 0.6,
    sky: { top: '#04030a', bottom: '#120b26', neb1: '#ff3dd0', neb2: '#3dfff0' }, floor: '#ffffff', hand: '#ffffff',
    chord: [47, 54, 59, 61, 66], root: 59 },
];

export const PENTA = [0, 2, 4, 7, 9]; // major pentatonic steps (semitones)

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
export function hexToLinear(hex) {
  return hexToRgb(hex).map(srgbToLinear);
}
export function midiToHz(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}
export function themeById(id) {
  return THEMES.find(t => t.id === id) || THEMES[0];
}
