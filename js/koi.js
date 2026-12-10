// Koi: a head that wanders, a spine that follows it, and a body built from
// overlapping ellipses along that spine. No sprites, no outlines.

import { BODY, FIN, PLAIN, ZSCALE } from "./batch.js";

const TAU = Math.PI * 2;
const JOINTS = 18;
const SPINE = 0.9;  // fraction of body length covered by the spine (the rest is nose and tail fin)
const WIDTH = 0.132;  // widest half-width, as a fraction of body length
const REACH = 0.42;   // how far from a splash a fish still startles, world units
const TOP = 0.90;     // height a fish rises to when it comes up to the surface
const LINGER = 3.6;   // seconds it spends coming up and mouthing before it sinks

const WHITE = [0.93, 0.90, 0.84];
const RED = [0.86, 0.17, 0.04];
const ORANGE = [0.95, 0.38, 0.05];
const BLACK = [0.035, 0.035, 0.045];
const GOLD = [0.96, 0.60, 0.10];
const YELLOW = [0.96, 0.78, 0.22];

// base colour, first patch colour + threshold, second patch colour + threshold.
// A threshold above 1 means "no patches"; -1 means a single spot on the head.
const COLORWAYS = [
  { name: "kohaku", c0: WHITE, c1: RED, c2: BLACK, thA: 0.49, thB: 9 },
  { name: "sanke", c0: WHITE, c1: RED, c2: BLACK, thA: 0.52, thB: 0.62 },
  { name: "ogon", c0: GOLD, c1: YELLOW, c2: BLACK, thA: 0.60, thB: 9 },
  { name: "tancho", c0: WHITE, c1: RED, c2: BLACK, thA: -1, thB: 9 },
  { name: "utsuri", c0: WHITE, c1: BLACK, c2: BLACK, thA: 0.50, thB: 9 },
  { name: "orenji", c0: ORANGE, c1: WHITE, c2: BLACK, thA: 0.58, thB: 9 },
  { name: "kohaku", c0: WHITE, c1: ORANGE, c2: BLACK, thA: 0.46, thB: 9 },
  { name: "ki utsuri", c0: YELLOW, c1: BLACK, c2: BLACK, thA: 0.53, thB: 9 },
];

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const wrap = (a) => a - TAU * Math.round(a / TAU);
const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// Half-width of the body at s (0 = head, 1 = tail root), as a fraction of length.
function width(s) {
  return WIDTH * (0.56 + 0.44 * smooth(0, 0.3, s)) * (1 - 0.82 * smooth(0.3, 1, s));
}

class Koi {
  constructor(rand, index, aspect) {
    const cw = COLORWAYS[index % COLORWAYS.length];
    Object.assign(this, cw);
    this.seed = rand.range(0, 50);
    this.len = rand.range(0.17, 0.25);
    this.x = rand.range(0.15, aspect - 0.15);
    this.y = rand.range(0.15, 0.85);
    this.heading = rand.range(0, TAU);
    this.cruise = rand.range(0.035, 0.06);
    this.speed = this.cruise;
    this.zBase = rand.range(0.32, 0.66);
    this.z = this.zBase;
    this.phase = rand.range(0, TAU);
    this.w1 = rand.range(0.13, 0.22); this.p1 = rand.range(0, TAU);
    this.w2 = rand.range(0.31, 0.47); this.p2 = rand.range(0, TAU);
    this.w3 = rand.range(0.05, 0.09); this.p3 = rand.range(0, TAU);
    this.seg = (this.len * SPINE) / (JOINTS - 1);
    this.jx = new Float32Array(JOINTS);
    this.jy = new Float32Array(JOINTS);
    for (let i = 0; i < JOINTS; i++) {
      this.jx[i] = this.x - Math.cos(this.heading) * this.seg * i;
      this.jy[i] = this.y - Math.sin(this.heading) * this.seg * i;
    }
    // Scratch arrays for the posed spine.
    this.px = new Float32Array(JOINTS); this.py = new Float32Array(JOINTS);
    this.tx = new Float32Array(JOINTS); this.ty = new Float32Array(JOINTS);
    this.fin = mixc(cw.c0, [1, 1, 1], 0.35);
    // Fright: 0 calm, 1 bolting, and the direction it bolts in.
    this.fright = 0; this.fleeX = 0; this.fleeY = 0;
    // Surfacing: when the next visit starts, how far into it we are (-1 = not
    // visiting) and how much of the way up the fish is.
    this.rand = rand;
    this.riseAt = rand.range(5, 90); this.riseT = -1; this.rise = 0;
  }

  update(dt, t, pond) {
    const { aspect, koi: all } = pond;
    // Lazy wandering.
    let turn = 0.42 * Math.sin(t * this.w1 + this.p1) + 0.30 * Math.sin(t * this.w2 + this.p2);

    // Startle as the ripple from a splash arrives: harder the nearer the splash.
    for (const s of pond.splashes) {
      const dx = this.x - s.x, dy = this.y - s.y;
      const d = Math.hypot(dx, dy);
      const k = 1 - d / REACH;
      if (k > this.fright && Math.abs(d - s.age * pond.rippleSpeed) < 0.03) {
        this.fright = k; this.fleeX = dx / (d || 1); this.fleeY = dy / (d || 1);
      }
    }
    // Turn back toward open water near the edges. A fish going faster than
    // its cruise starts the turn sooner, since it needs more room.
    const m = 0.14 + 0.6 * Math.max(0, this.speed - this.cruise);
    let fx = 0, fy = 0;
    if (this.x < m) fx += (m - this.x) / m;
    if (this.x > aspect - m) fx -= (this.x - (aspect - m)) / m;
    if (this.y < m) fy += (m - this.y) / m;
    if (this.y > 1 - m) fy -= (this.y - (1 - m)) / m;
    const edge = Math.min(1, Math.hypot(fx, fy));
    // Keep a little distance from the others.
    for (const o of all) {
      if (o === this) continue;
      const dx = this.x - o.x, dy = this.y - o.y;
      const d = Math.hypot(dx, dy);
      const reach = (this.len + o.len) * 0.5;
      if (d < reach && d > 1e-4) {
        const k = (1 - d / reach) * 0.8;
        fx += (dx / d) * k; fy += (dy / d) * k;
      }
    }
    const f = Math.hypot(fx, fy);
    if (f > 1e-3) {
      const want = wrap(Math.atan2(fy, fx) - this.heading);
      // A bolting fish is moving fast, so it has to turn back harder too.
      turn += Math.max(-1.1, Math.min(1.1, want * 1.3)) * Math.min(1, f * 1.4) * (1 + 3 * this.fright);
    }
    // Bolt away from the splash, but never out of the pond: the edges win.
    if (this.fright > 0.02) {
      const away = wrap(Math.atan2(this.fleeY, this.fleeX) - this.heading);
      turn += Math.max(-4, Math.min(4, away * 5)) * this.fright * (1 - edge);
    }

    // A fish cannot turn tighter than about half its own length, or it would curl up.
    const maxTurn = this.speed / (0.5 * this.len);
    turn = Math.max(-maxTurn, Math.min(maxTurn, turn));
    this.heading += turn * dt;

    // Now and then a fish drifts up, mouths at the surface a couple of times
    // and sinks again. A fright sends it straight back down.
    if (this.riseT < 0 && t > this.riseAt) this.riseT = 0;
    if (this.riseT >= 0) {
      const was = this.riseT;
      this.riseT += dt;
      if (this.fright > 0.3) this.riseT = Math.max(this.riseT, LINGER);
      for (const gulp of [2.5, 3.2]) {
        if (was < gulp && this.riseT >= gulp && this.rise > 0.8) {
          const nose = this.len * 0.05;
          pond.dabs.push({ x: this.x + Math.cos(this.heading) * nose, y: this.y + Math.sin(this.heading) * nose, steps: 6 });
        }
      }
      if (this.riseT > LINGER && this.rise < 0.02) {
        this.riseT = -1;
        this.riseAt = t + this.rand.range(50, 130);
      }
    }
    const up = this.riseT >= 0 && this.riseT < LINGER ? 1 : 0;
    this.rise += (up - this.rise) * Math.min(1, dt * (1.3 + 4 * this.fright));

    // Bolt when frightened, dawdle at the surface.
    const target = this.cruise * (1 + 0.35 * Math.sin(t * this.w3 * 2 + this.p3)) * (1 + 0.5 * Math.min(1, f))
      * (1 + 3 * this.fright * (1 - 0.7 * edge)) * (1 - 0.55 * this.rise);
    this.speed += (target - this.speed) * Math.min(1, dt * (0.8 + 9 * this.fright));
    this.fright *= Math.exp(-dt * (1 + 4 * edge) / 0.9);  // calms sooner near an edge
    this.x += Math.cos(this.heading) * this.speed * dt;
    this.y += Math.sin(this.heading) * this.speed * dt;
    const deep = this.zBase + 0.09 * Math.sin(t * this.w3 + this.p3);
    this.z = Math.max(0.2, deep + (TOP - deep) * this.rise - 0.12 * this.fright);
    this.phase += dt * (1.6 + this.speed * 55);

    // The spine is dragged behind the head, one fixed-length link at a time.
    this.jx[0] = this.x; this.jy[0] = this.y;
    for (let i = 1; i < JOINTS; i++) {
      let dx = this.jx[i] - this.jx[i - 1], dy = this.jy[i] - this.jy[i - 1];
      const d = Math.hypot(dx, dy) || 1;
      this.jx[i] = this.jx[i - 1] + (dx / d) * this.seg;
      this.jy[i] = this.jy[i - 1] + (dy / d) * this.seg;
    }
  }

  emit(batch) {
    const { jx, jy, px, py, tx, ty, len: L } = this;
    const n = JOINTS;
    const swim = Math.min(1.7, 0.55 + this.speed * 9);

    // Pose: add a wave that travels head to tail and grows toward the tail.
    for (let i = 0; i < n; i++) {
      const a = Math.max(i - 1, 0), b = Math.min(i + 1, n - 1);
      let dx = jx[a] - jx[b], dy = jy[a] - jy[b];
      const d = Math.hypot(dx, dy) || 1;
      dx /= d; dy /= d;
      const s = i / (n - 1);
      const amp = L * (0.006 + 0.05 * s * s) * swim;
      const off = amp * Math.sin(this.phase - s * 5.4);
      px[i] = jx[i] - dy * off;
      py[i] = jy[i] + dx * off;
    }
    for (let i = 0; i < n; i++) {
      const a = Math.max(i - 1, 0), b = Math.min(i + 1, n - 1);
      let dx = px[a] - px[b], dy = py[a] - py[b];
      const d = Math.hypot(dx, dy) || 1;
      tx[i] = dx / d; ty[i] = dy / d;  // unit tangent, pointing toward the head
    }

    const z = this.z;
    const wMax = WIDTH * L;
    const common = { seed: this.seed, thA: this.thA, thB: this.thB, c0: this.c0, c1: this.c1, c2: this.c2 };

    // Paired fins: a tapered ellipse hinged at the body, swept back and out.
    const fin = (i, side, angle, length, half) => {
      const s = i / (n - 1);
      const w = width(s) * L;
      const nx = -ty[i] * side, ny = tx[i] * side;
      const ax = px[i] + nx * w * 0.72, ay = py[i] + ny * w * 0.72;
      const c = Math.cos(angle), sn = Math.sin(angle);
      const dx = -tx[i] * c + nx * sn, dy = -ty[i] * c + ny * sn;
      batch.add({
        kind: FIN, x: ax + dx * length * 0.5, y: ay + dy * length * 0.5,
        ax: -dx * length * 0.5, ay: -dy * length * 0.5, hw: half,
        z: z - 0.03, thick: 0.002, taper: 0.32, c0: this.fin,
      });
    };
    const flap = Math.sin(this.phase * 0.5);
    for (const side of [-1, 1]) {
      fin(4, side, 0.95 + 0.16 * flap * side, 0.20 * L, 0.062 * L);
      fin(10, side, 0.62 - 0.08 * flap * side, 0.11 * L, 0.034 * L);
    }

    // Tail fin: two long lobes and a short web between them, swinging late.
    {
      const i = n - 1;
      const swing = 0.42 * swim * Math.sin(this.phase - 6.3);
      const base = Math.atan2(-ty[i], -tx[i]) + swing;
      const lobe = (da, length, half) => {
        const dx = Math.cos(base + da), dy = Math.sin(base + da);
        batch.add({
          kind: FIN, x: px[i] + dx * length * 0.46, y: py[i] + dy * length * 0.46,
          ax: -dx * length * 0.5, ay: -dy * length * 0.5, hw: half,
          z: z - 0.01, thick: 0.002, taper: 0.22, c0: this.fin,
        });
      };
      lobe(0.38, 0.27 * L, 0.062 * L);
      lobe(-0.38, 0.27 * L, 0.062 * L);
      lobe(0, 0.18 * L, 0.055 * L);
    }

    // Body: one ellipse per joint, each a little longer than the gap to the next.
    for (let i = 0; i < n; i++) {
      const s = i / (n - 1);
      const w = width(s) * L;
      const half = i === 0 ? w * 1.3 : Math.max(this.seg * 1.3, Math.min(this.seg * 2.2, w * 1.6));
      batch.add({
        kind: BODY, x: px[i], y: py[i], ax: tx[i] * half, ay: ty[i] * half, hw: w,
        z, thick: w * 0.85, s0: s, ds: -half / (L * SPINE), p0: w / wMax, ...common,
      });
    }

    // Eyes: two small dark beads on the sides of the head.
    for (const side of [-1, 1]) {
      const i = 2, w = width(i / (n - 1)) * L;
      batch.add({
        kind: PLAIN, x: px[i] - ty[i] * side * w * 0.66 + tx[i] * w * 0.2,
        y: py[i] + tx[i] * side * w * 0.66 + ty[i] * w * 0.2,
        ax: tx[i] * L * 0.014, ay: ty[i] * L * 0.014, hw: L * 0.014,
        z: z + w * 0.85 * 0.62 * ZSCALE, thick: L * 0.008, p0: 1, c0: BLACK,
      });
    }
  }
}

export function createKoi(rand, count, aspect) {
  const koi = [];
  for (let i = 0; i < count; i++) koi.push(new Koi(rand, i, aspect));
  return koi;
}
