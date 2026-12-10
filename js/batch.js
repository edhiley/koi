// Every visible object is built from one primitive: an oriented, optionally
// tapered ellipse with a height. A Batch is a flat instance buffer of them.

export const STRIDE = 25;

// Primitive kinds (must match shaders.js).
export const BODY = 0;   // koi body segment, patterned in body space
export const FIN = 1;    // translucent fin with rays
export const PLAIN = 2;  // colour gradient along the long axis (plants, eyes)
export const PAD = 3;    // lily pad: notched disc with veins
export const PETAL = 4;  // lily petal
export const BLOB = 5;   // soft dark blob, a cheap contact shadow

// One unit of primitive thickness (world units) raises height by this much.
export const ZSCALE = 2.2;

export class Batch {
  constructor(capacity) {
    this.data = new Float32Array(capacity * STRIDE);
    this.capacity = capacity;
    this.n = 0;
  }

  reset() { this.n = 0; }

  // x, y      centre (world units: y in 0..1, x in 0..aspect)
  // ax, ay    half-length vector of the long axis
  // hw        half-width across the axis
  // z         height of the centre, 0 = bed, 1 = water surface
  // thick     bulge above z, in world units
  // taper     width multiplier at the +axis end (1 = plain ellipse)
  // zSlope    extra height gained from the -axis end to the +axis end
  // s0, ds    body-space position and extent (koi pattern lookup); for things
  //           afloat, the point (x, y) where they ride the water
  // p0        lateral scale for BODY, gloss for PLAIN, strength for BLOB, speaker icon for PAD
  // seed, thA, thB   pattern seed and patch thresholds
  // c0, c1, c2       colours
  add(o) {
    if (this.n >= this.capacity) return;
    const d = this.data;
    let i = this.n++ * STRIDE;
    const c0 = o.c0, c1 = o.c1 || c0, c2 = o.c2 || c0;
    d[i++] = o.x; d[i++] = o.y; d[i++] = o.ax; d[i++] = o.ay;
    d[i++] = o.hw; d[i++] = o.z; d[i++] = o.thick || 0; d[i++] = o.taper ?? 1;
    d[i++] = o.zSlope || 0; d[i++] = o.kind; d[i++] = o.s0 || 0; d[i++] = o.ds || 0;
    d[i++] = o.p0 || 0; d[i++] = o.seed || 0; d[i++] = o.thA ?? 9; d[i++] = o.thB ?? 9;
    d[i++] = c0[0]; d[i++] = c0[1]; d[i++] = c0[2];
    d[i++] = c1[0]; d[i++] = c1[1]; d[i++] = c1[2];
    d[i++] = c2[0]; d[i++] = c2[1]; d[i++] = c2[2];
  }
}

// Small seeded RNG, so any one layout can be reproduced from its seed.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.range = (lo, hi) => lo + next() * (hi - lo);
  return next;
}
