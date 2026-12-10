// Flora: plants rooted in the bed (underwater batch) and lily pads with
// blossoms floating on the surface (surface batch). Positions are stored with
// x normalised to 0..1 so they survive a resize.

import { PLAIN, PAD, PETAL, BLOB } from "./batch.js";

const TAU = Math.PI * 2;

const PAD_LIGHT = [0.12, 0.30, 0.07];
const PAD_DARK = [0.035, 0.15, 0.045];
const BLADE_ROOT = [0.015, 0.07, 0.03];
const BLADE_TIP = [0.09, 0.22, 0.05];
const POLLEN = [0.98, 0.72, 0.10];
const BLOSSOMS = [
  { root: [0.90, 0.36, 0.55], tip: [1.0, 0.82, 0.88] },
  { root: [0.96, 0.84, 0.80], tip: [1.0, 0.98, 0.94] },
  { root: [0.86, 0.30, 0.50], tip: [0.99, 0.74, 0.84] },
];

// Each floating thing gets its own slow rhythms, so no two move alike.
const wander = (rand) => ({ wx: rand.range(0.25, 0.45), wy: rand.range(0.25, 0.45), wr: rand.range(0.10, 0.22) });

export function createFlora(rand) {
  // Pads gather in a few loose groups placed around the middle, which stays open.
  const groups = [];
  const turn = rand.range(0, TAU);
  for (let i = 0; i < 4; i++) {
    const a = turn + (i / 4) * TAU + rand.range(-0.5, 0.5), d = rand.range(0.30, 0.42);
    groups.push({ x: 0.5 + Math.cos(a) * d, y: 0.5 + Math.sin(a) * d });
  }
  const pads = [];
  let tries = 0;
  while (pads.length < 11 && tries++ < 400) {
    const g = groups[pads.length % groups.length];
    const r = rand.range(0.045, 0.085);
    const a = rand.range(0, TAU), d = rand.range(0, 0.19);
    const x = g.x + Math.cos(a) * d * 0.75, y = g.y + Math.sin(a) * d;
    if (x < 0.03 || x > 0.97 || y < 0.04 || y > 0.96) continue;
    if (pads.some((p) => Math.hypot((p.x - x) * 1.4, p.y - y) < (p.r + r) * 1.1)) continue;
    pads.push({
      x, y, r, rot: rand.range(0, TAU), phase: rand.range(0, TAU), seed: rand(),
      shade: rand.range(0.8, 1.15), ...wander(rand),
    });
  }

  // Blossoms sit beside pads, so they find their own spot the same way.
  const lilies = [];
  tries = 0;
  while (lilies.length < 3 && tries++ < 400) {
    const host = pads[Math.floor(rand() * pads.length)];
    const r = rand.range(0.036, 0.05);
    const a = rand.range(0, TAU);
    const x = host.x + Math.cos(a) * (host.r + r) * 0.72, y = host.y + Math.sin(a) * (host.r + r);
    if (x < 0.05 || x > 0.95 || y < 0.06 || y > 0.94) continue;
    if (lilies.some((l) => Math.hypot((l.x - x) * 1.4, l.y - y) < 0.2)) continue;
    lilies.push({
      x, y, r, rot: rand.range(0, TAU), phase: rand.range(0, TAU), ...wander(rand), ...BLOSSOMS[lilies.length],
    });
  }

  // Each pad has a note of its own: the bigger the pad, the lower the note.
  [...pads].sort((a, b) => b.r - a.r).forEach((p, i) => { p.note = i; });

  // One pad carries the sound switch: the biggest that is clear of the
  // blossoms and of the edges, judged for a narrow screen, where things crowd.
  // It goes last in the list, so it is drawn over any neighbour that overlaps.
  const NARROW = 0.45;
  const clear = (p) => Math.min(
    Math.min(p.x, 1 - p.x) * NARROW - p.r, Math.min(p.y, 1 - p.y) - p.r,
    ...lilies.map((l) => Math.hypot((l.x - p.x) * NARROW, l.y - p.y) - l.r * 1.3 - p.r * 0.8));
  const roomy = pads.filter((p) => clear(p) >= 0);
  const speaker = roomy.length
    ? roomy.reduce((a, b) => (b.r > a.r ? b : a))
    : pads.reduce((a, b) => (clear(b) > clear(a) ? b : a));
  pads.push(...pads.splice(pads.indexOf(speaker), 1));

  const tufts = [];
  for (let i = 0; i < 7; i++) {
    const blades = [];
    const count = 8 + Math.floor(rand() * 6);
    const lean = rand.range(0, TAU);
    for (let b = 0; b < count; b++) {
      blades.push({
        angle: lean + rand.range(-1.25, 1.25),
        len: rand.range(0.06, 0.13), hw: rand.range(0.006, 0.010),
        rise: rand.range(0.22, 0.46), phase: rand.range(0, TAU), tone: rand.range(0.75, 1.2),
        bx: 0, by: 0, vx: 0, vy: 0,  // how far a passing fish has pushed the tip, and how fast that is changing
      });
    }
    tufts.push({ x: rand.range(0.06, 0.94), y: rand.range(0.06, 0.94), blades });
  }
  return { pads, lilies, tufts, speaker };
}

const scale = (c, k) => [c[0] * k, c[1] * k, c[2] * k];

// Which way a blade points when nothing disturbs it: it leans with a slow current.
const lean = (b, x, t) => b.angle + 0.16 * Math.sin(t * 0.55 + b.phase + x * 4) + 0.06 * Math.sin(t * 1.3 + b.phase * 2);

const BRUSH = 0.045;  // how far a fish pushes a blade tip aside, world units
const NEAR = 0.05;    // how close the fish has to pass
const SPRING = 3.0;   // how quickly a blade follows the push and springs back (higher is quicker)
const DAMPING = 0.8;  // 1 settles with no overshoot; lower lets the blade sway past and back

// Fish brush the plants aside. A blade's tip is pushed away from any fish
// passing through or just over it, and dragged a little the way the fish is
// going. It follows the push on a damped spring, so it lags, then sways back.
export function updatePlants(flora, koi, dt, t, aspect) {
  for (const tuft of flora.tufts) {
    const x = tuft.x * aspect, y = tuft.y;
    for (const b of tuft.blades) {
      const a = lean(b, x, t);
      const tx = x + Math.cos(a) * b.len, ty = y + Math.sin(a) * b.len;
      let px = 0, py = 0;
      for (const k of koi) {
        // A fish well above the top of the blade does not touch it.
        const over = Math.min(1, Math.max(0, 1 - (k.z - (0.03 + b.rise)) / 0.3));
        if (!over) continue;
        const force = BRUSH * over * Math.min(1.5, k.speed / k.cruise) / 4;
        const hx = Math.cos(k.heading), hy = Math.sin(k.heading);
        for (let j = 0; j < k.jx.length; j += 5) {  // a few points along the body
          const dx = tx - k.jx[j], dy = ty - k.jy[j];
          const d2 = dx * dx + dy * dy;
          if (d2 > NEAR * NEAR * 9) continue;
          const w = force * Math.exp(-d2 / (NEAR * NEAR));
          const d = Math.sqrt(d2) || 1;
          px += w * (dx / d + 0.4 * hx); py += w * (dy / d + 0.4 * hy);
        }
      }
      b.vx += (SPRING * SPRING * (px - b.bx) - 2 * DAMPING * SPRING * b.vx) * dt;
      b.vy += (SPRING * SPRING * (py - b.by) - 2 * DAMPING * SPRING * b.vy) * dt;
      b.bx += b.vx * dt; b.by += b.vy * dt;
    }
  }
}

export function emitPlants(flora, batch, t, aspect) {
  for (const tuft of flora.tufts) {
    const x = tuft.x * aspect, y = tuft.y;
    for (const b of tuft.blades) {
      // Blades lean with a slow current, bend where a fish has pushed them,
      // and rise toward the surface at the tip.
      const a = lean(b, x, t);
      const tx = Math.cos(a) * b.len + b.bx, ty = Math.sin(a) * b.len + b.by;
      const n = Math.hypot(tx, ty) || 1;
      const dx = tx / n, dy = ty / n;
      batch.add({
        kind: PLAIN, x: x + dx * b.len * 0.5, y: y + dy * b.len * 0.5,
        ax: dx * b.len * 0.5, ay: dy * b.len * 0.5, hw: b.hw,
        z: 0.03, zSlope: b.rise, thick: b.hw * 0.5, taper: 0.18, p0: 0.25,
        c0: scale(BLADE_ROOT, b.tone), c1: scale(BLADE_TIP, b.tone),
      });
    }
  }
}

// Where a floating thing is now, and which way it is turned. A slow swell
// carries neighbours along together, and each adds a small wander and turn of
// its own on top.
function afloat(o, t, aspect) {
  const x = o.x * aspect, y = o.y;
  return [
    x + 0.013 * Math.sin(t * 0.21 + x * 2.6 + y * 1.9) + 0.005 * Math.sin(t * o.wx + o.phase),
    y + 0.011 * Math.cos(t * 0.17 + y * 2.8 - x * 1.7) + 0.005 * Math.cos(t * o.wy + o.phase * 1.7),
    o.rot + 0.11 * Math.sin(t * o.wr + o.phase) + 0.05 * Math.sin(t * o.wr * 2.3 + o.phase * 2.1),
  ];
}

// The pad at (x, y), if there is one: the topmost where two overlap.
export function padAt(flora, x, y, t, aspect) {
  return flora.pads.findLast((p) => {
    const [px, py] = afloat(p, t, aspect);
    return Math.hypot(x - px, y - py) < p.r;
  });
}

const UNDER = 0.4;  // how near a pad's middle a fish must pass to sound it, as a fraction of the pad's radius
const REST = 20;    // seconds before the same pad will sound for a fish again
const GAP = 3;      // seconds of quiet after any pad has sounded for a fish

// A pad sounds its note as a fish noses in underneath: louder for a fish
// swimming high. play(pad, x, strength) is called for each one that sounds.
export function soundPads(flora, koi, t, aspect, play) {
  for (const p of flora.pads) {
    const [x, y] = afloat(p, t, aspect);
    let top = 0;
    for (const k of koi) if (Math.hypot(k.x - x, k.y - y) < p.r * UNDER) top = Math.max(top, k.z);
    if (top && !p.under && t >= (p.rested || 0) && t >= (flora.quiet || 0)) {
      play(p, x, 0.45 + 0.55 * Math.min(1, Math.max(0, (top - 0.25) / 0.45)));
      p.rested = t + REST;
      flora.quiet = t + GAP;
    }
    p.under = top > 0;
  }
}

export function emitSurface(flora, batch, t, aspect, soundOn) {
  // Each part of a floating thing also carries the centre of the thing it
  // belongs to (s0, ds), which is where the renderer reads the waves and
  // ripples that nudge it.
  const bob = (o) => afloat(o, t, aspect);

  for (const p of flora.pads) {
    const [x, y, rot] = bob(p);
    batch.add({
      kind: PAD, x, y, ax: Math.cos(rot) * p.r, ay: Math.sin(rot) * p.r, hw: p.r,
      z: 1, s0: x, ds: y, seed: p.seed, c0: scale(PAD_LIGHT, p.shade), c1: scale(PAD_DARK, p.shade),
      // The switch pad shows a speaker (1 silent, 2 sounding), kept upright by undoing the pad's own turn.
      p0: p === flora.speaker ? (soundOn ? 2 : 1) : 0, thA: p.rot,
    });
  }

  for (const l of flora.lilies) {
    const [x, y, rot] = bob(l);
    const blob = (r, strength) => batch.add({
      kind: BLOB, x: x + 0.006, y: y - 0.005, ax: r, ay: 0, hw: r, z: 1, s0: x, ds: y, p0: strength, c0: [0, 0, 0],
    });
    const ring = (count, length, twist, lift) => {
      for (let i = 0; i < count; i++) {
        const a = rot + twist + (i / count) * TAU;
        const dx = Math.cos(a), dy = Math.sin(a);
        batch.add({
          kind: PETAL, x: x + dx * length * 0.52, y: y + dy * length * 0.52,
          ax: dx * length * 0.5, ay: dy * length * 0.5, hw: length * 0.21, z: 1, taper: 0.5, s0: x, ds: y,
          c0: scale(l.root, lift), c1: scale(l.tip, lift),
        });
      }
    };
    blob(l.r * 1.25, 0.42);
    ring(9, l.r, 0, 0.86);
    blob(l.r * 0.78, 0.22);
    ring(8, l.r * 0.74, 0.37, 0.95);
    blob(l.r * 0.5, 0.20);
    ring(6, l.r * 0.48, 0.15, 1.05);
    batch.add({
      kind: PLAIN, x, y, ax: l.r * 0.15, ay: 0, hw: l.r * 0.15, z: 1, s0: x, ds: y, p0: 0.3,
      c0: POLLEN, c1: POLLEN,
    });
  }
}
