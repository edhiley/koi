// All GLSL. Six programs share a few chunks:
//
//   RIPPLE     one step of the pointer-ripple grid
//   BED        baked once per resize: stones, gravel, moss -> albedo, height, normal
//   PRIM_*     the one ellipse primitive, drawn three ways:
//                GBUFFER  underwater objects -> colour + height + normal
//                SHADOW   every caster, slid along the light by its height
//                FORWARD  things above the water (pads, lilies), lit directly
//   COMPOSITE  one fullscreen pass that lights and tints the whole pond

const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

const NOISE = `
vec2 hash2(vec2 p) {
  uvec2 q = uvec2(ivec2(p));
  q = q * 1664525u + 1013904223u;
  q.x += q.y * 1664525u; q.y += q.x * 1664525u;
  q ^= q >> 16u;
  q.x += q.y * 1664525u; q.y += q.x * 1664525u;
  q ^= q >> 16u;
  return vec2(q) / 4294967295.0;
}
float hash1(vec2 p) { return hash2(p).x; }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash1(i), hash1(i + vec2(1, 0)), f.x),
             mix(hash1(i + vec2(0, 1)), hash1(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 5.3); a *= 0.5; }
  return s;
}
`;

// One sun, one ambient sky, one grade. Shared so the pads match the water.
const LIGHT = `
const vec3 SUN_DIR = normalize(vec3(-0.55, 0.42, 0.72));
const vec3 SUN_COL = vec3(1.0, 0.92, 0.76) * 2.3;
const vec3 AMB_COL = vec3(0.17, 0.25, 0.28);

// Slow dappled shade, as if through leaves, plus a broad falloff away from the sun.
float dapple(vec2 p, vec2 world, float t) {
  float n = fbm(p * 1.05 + vec2(t * 0.012, -t * 0.009));
  float leaves = mix(0.16, 1.0, smoothstep(0.41, 0.56, n));
  vec2 c = p / world - vec2(0.28, 0.72);
  float fall = 1.15 - 0.80 * smoothstep(0.0, 1.0, length(c * vec2(1.0, 1.1)));
  return leaves * fall;
}

vec3 grade(vec3 c, vec2 uv) {
  vec2 v = uv - 0.5;
  c *= 1.0 - 1.15 * dot(v, v);
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
}
`;

// The water surface, as far as both the lighting pass and the things floating
// on it need to know it.
const WATER = `
const int NW = 9;
const float RIPPLE = 0.0015;  // height of a pointer ripple, world units
uniform sampler2D uRipple;
uniform vec4 uWaves[NW];      // k.xy, angular speed, curvature
uniform float uTime;

// The ambient waves: a handful of drifting sines, longest first. Returns the
// slope and curvature (Hessian: xx, xy, yy) of the first n of them, both exact.
void swell(vec2 p, int n, out vec2 grad, out vec3 hess) {
  float t = uTime;
  p += 0.020 * vec2(sin(p.y * 7.3 + t * 0.21 + 1.3 * sin(p.x * 3.1 - t * 0.07)),
                    sin(p.x * 6.1 - t * 0.17 + 1.7 * sin(p.y * 2.3 + t * 0.05)));
  grad = vec2(0.0); hess = vec3(0.0);
  for (int i = 0; i < n; i++) {
    vec2 k = uWaves[i].xy;
    float ph = dot(k, p) + uWaves[i].z * t + float(i) * 1.7;
    float c = uWaves[i].w / dot(k, k);
    grad += c * k * cos(ph);
    hess -= c * sin(ph) * vec3(k.x * k.x, k.x * k.y, k.y * k.y);
  }
}
`;

// ---------------------------------------------------------------- fullscreen

export const FULLSCREEN_VS = HEAD + `
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

// -------------------------------------------------------------------- ripples

// Ripples from the pointer: a height for every cell of a coarse grid, stepped
// as a plain wave equation. Each cell keeps its height now and one step ago,
// plus a slow-moving record of how disturbed it has lately been, and a second
// record that trails the first. The trailing one is all that the things
// floating on the surface respond to: following it gives them inertia, a
// pause before they move and a slow drift back, without any state of their own.
export const RIPPLE_FS = HEAD + `
uniform sampler2D uState;  // r: height now, g: height one step ago, b: recent disturbance (0 to 1), a: b, delayed
uniform vec2 uWorld;
uniform vec4 uStroke;      // the pointer's path this frame: from xy to zw
uniform float uPress;      // 1 while the pointer is held in the water
uniform float uSpeed;      // wave speed squared, in cells per step; must stay below 0.5
const int ND = 4;
uniform vec3 uDabs[ND];    // where a fish is touching the surface: xy, and 1 if in use
const int NF = 8;
uniform vec3 uFish[NF];    // each fish: xy, and how much it stirs the water above it (0 to 1)
in vec2 vUv;
out vec4 o;

const float CALM = 0.995;    // share of its motion a ripple keeps each step
const float SMOOTH = 0.03;   // extra drag on the finest ripples, which otherwise show as speckle
const float RADIUS = 0.015;  // size of the dimple under the pointer, world units
const float DAB = 0.010;     // size of the dimple a fish's mouth makes
const float LINGER = 0.007;  // how quickly each record of disturbance follows what feeds it (per step)
const float ROUGH = 0.063;   // ripple height that already counts as fully disturbed
const float WAKE = 0.05;     // how far around a fish the water above it is stirred, world units

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(uState, 0) - 1;
  vec4 s4 = texelFetch(uState, c, 0);
  vec2 s = s4.rg;
  vec2 around =
    texelFetch(uState, clamp(c + ivec2(1, 0), ivec2(0), hi), 0).rg +
    texelFetch(uState, clamp(c - ivec2(1, 0), ivec2(0), hi), 0).rg +
    texelFetch(uState, clamp(c + ivec2(0, 1), ivec2(0), hi), 0).rg +
    texelFetch(uState, clamp(c - ivec2(0, 1), ivec2(0), hi), 0).rg;
  vec2 lap = around - 4.0 * s;
  float h = s.r + (s.r - s.g) * CALM + uSpeed * lap.r + SMOOTH * (lap.r - lap.g);

  // The pointer holds the surface down along its path, at rest: both heights
  // are pulled to the same depth, so it adds no motion of its own and the
  // ripples stay bounded however it is moved. Pressing in, moving and letting
  // go each send waves out; holding still sends none.
  vec2 p = vUv * uWorld;
  vec2 ab = uStroke.zw - uStroke.xy;
  float along = clamp(dot(p - uStroke.xy, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  vec2 d = p - uStroke.xy - ab * along;
  float hold = uPress * 0.5 * exp(-dot(d, d) / (RADIUS * RADIUS));
  h = mix(h, -1.0, hold);
  float before = mix(s.r, -1.0, hold);
  // A fish's mouth does the same, smaller.
  for (int i = 0; i < ND; i++) {
    vec2 m = p - uDabs[i].xy;
    hold = uDabs[i].z * 0.5 * exp(-dot(m, m) / (DAB * DAB));
    h = mix(h, -0.8, hold);
    before = mix(before, -0.8, hold);
  }

  // Ripples die away in a narrow band at the edges rather than bouncing
  // back, and everything settles flat in the end.
  vec2 e = min(vUv, 1.0 - vUv) * uWorld;
  h *= mix(0.93, 0.9995, smoothstep(0.0, 0.05, min(e.x, e.y)));
  // A fish passing underneath counts as disturbance too. It raises no ripple,
  // but whatever floats above it is eased aside and drifts back once it has gone.
  float stir = 0.0;
  for (int i = 0; i < NF; i++) {
    vec2 m = p - uFish[i].xy;
    stir = max(stir, uFish[i].z * exp(-dot(m, m) / (WAKE * WAKE)));
  }
  float rough = mix(s4.b, max(min(h * h / (ROUGH * ROUGH), 1.0), stir), LINGER);
  o = vec4(h, before, rough, mix(s4.a, rough, LINGER));
}
`;

// ----------------------------------------------------------------------- bed

export const BED_FS = HEAD + NOISE + `
uniform vec2 uWorld;
uniform vec2 uRes;
in vec2 vUv;
layout(location = 0) out vec4 oA;  // albedo (sqrt-encoded), height
layout(location = 1) out vec4 oB;  // normal.xy, occlusion

// Voronoi with distance to the cell border, so stones get clean edges.
void voro(vec2 x, out float bd, out vec2 toC, out vec2 id) {
  vec2 n = floor(x), f = fract(x);
  vec2 mg = vec2(0), mr = vec2(0);
  float md = 8.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(i, j);
    vec2 r = g + hash2(n + g) - f;
    float d = dot(r, r);
    if (d < md) { md = d; mr = r; mg = g; }
  }
  bd = 8.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    vec2 g = mg + vec2(i, j);
    vec2 r = g + hash2(n + g) - f;
    if (dot(mr - r, mr - r) > 1e-5) bd = min(bd, dot(0.5 * (mr + r), normalize(r - mr)));
  }
  toC = mr;
  id = hash2(n + mg + 71.0);
}

struct Bed { float h; vec3 alb; float ao; };

Bed bed(vec2 p) {
  vec2 pw = p + 0.035 * vec2(fbm(p * 3.0 + 3.1), fbm(p * 3.0 + 9.7));

  // Large flat stones, each with its own tilt so they catch the light differently.
  float bd; vec2 toC, id;
  voro(pw * 8.5, bd, toC, id);
  float present = step(0.16, id.x);
  float edge = smoothstep(0.015, 0.11, bd);
  edge = 1.0 - (1.0 - edge) * (1.0 - edge);
  float tilt = dot(toC, (hash2(id * 91.0) - 0.5) * 0.9);
  float hStone = present * edge * (0.55 + 0.4 * id.y + tilt * 0.55);
  hStone += present * edge * 0.10 * (fbm(pw * 46.0) - 0.5);

  // Gravel between and beneath them.
  float bd2; vec2 c2, id2;
  voro(pw * 44.0, bd2, c2, id2);
  float hGrav = smoothstep(0.0, 0.28, bd2) * (0.35 + 0.65 * id2.x) * 0.20;

  Bed b;
  b.h = max(hStone, hGrav);
  float isStone = present * smoothstep(0.015, 0.05, bd);

  float tone = id.y * 5.0;
  vec3 stone = tone < 1.0 ? vec3(0.34, 0.37, 0.38)
             : tone < 2.0 ? vec3(0.44, 0.36, 0.27)
             : tone < 3.0 ? vec3(0.52, 0.47, 0.35)
             : tone < 4.0 ? vec3(0.20, 0.22, 0.23)
             :              vec3(0.30, 0.35, 0.25);
  stone *= 0.72 + 0.56 * fbm(pw * 21.0 + id * 40.0);
  stone *= 0.92 + 0.16 * step(0.72, vnoise(pw * 160.0));
  vec3 grav = mix(vec3(0.17, 0.16, 0.13), vec3(0.40, 0.35, 0.27), id2.y) * (0.6 + 0.6 * id2.x);
  b.alb = mix(grav, stone, isStone);

  float moss = smoothstep(0.46, 0.70, fbm(p * 2.3 + 5.0));
  b.alb = mix(b.alb, vec3(0.12, 0.20, 0.08) * (0.6 + 0.8 * fbm(p * 34.0)), moss * 0.62);

  b.ao = mix(0.42, 1.0, mix(smoothstep(0.0, 0.22, bd2), smoothstep(0.0, 0.16, bd), isStone));
  return b;
}

void main() {
  vec2 p = vUv * uWorld;
  float eps = uWorld.y / uRes.y;
  Bed b = bed(p);
  float hx = bed(p + vec2(eps, 0)).h - b.h;
  float hy = bed(p + vec2(0, eps)).h - b.h;
  vec3 n = normalize(vec3(-vec2(hx, hy) * 0.020 / eps, 1.0));
  oA = vec4(sqrt(b.alb), b.h);
  oB = vec4(n.xy * 0.5 + 0.5, b.ao, 1.0);
}
`;

// ----------------------------------------------------------------- primitive

export const PRIM_VS = HEAD + WATER + `
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPosAxis;  // centre.xy, half-axis.xy
layout(location = 2) in vec4 aShape;    // halfWidth, z, thick, taper
layout(location = 3) in vec4 aMisc;     // zSlope, kind, s0, ds (or, afloat, where it rides the water)
layout(location = 4) in vec4 aPat;      // p0, seed, thA, thB
layout(location = 5) in vec3 aCol0;
layout(location = 6) in vec3 aCol1;
layout(location = 7) in vec3 aCol2;
uniform vec2 uWorld;
uniform vec2 uLightOff;  // world offset per unit height; zero except for shadows
uniform float uGrow;     // extra quad size, so a shadow can fade beyond its caster
uniform float uFloat;    // 1 for things floating on the surface, which ride the water
out vec2 vLocal;
flat out vec4 vShape, vMisc, vPat, vFrame;
flat out vec3 vCol0, vCol1, vCol2;
flat out vec2 vTilt;     // which way, and how far, the water is tipping a floating thing

const float SWAY = 0.35;    // how far a floating thing slides per unit of ambient-wave slope
const float PUSH = 0.0045;  // how hard disturbed water eases it away
const float REACH = 0.012;  // the most it will slide, world units

void main() {
  float len = length(aPosAxis.zw);
  vec2 dir = aPosAxis.zw / len;
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 corner = aCorner * (1.0 + uGrow);
  vec2 w = aPosAxis.xy + dir * len * corner.x + perp * aShape.x * corner.y;
  w += uLightOff * (aShape.y + aMisc.x * (aCorner.x * 0.5 + 0.5));
  vTilt = vec2(0.0);
  if (uFloat > 0.5) {
    // Every part of one pad or blossom reads the water at the same point, so
    // it moves as one piece. Only the long waves count: a pad is too broad to
    // feel the short ones. For the same reason it does not follow ripples
    // crest by crest; it is eased away from water that has lately been
    // disturbed, after a pause, and drifts back as that settles.
    vec2 c = aMisc.zw;
    vec2 g; vec3 h;
    swell(c, 4, g, h);
    vec2 e = vec2(0.03, 0.0);
    float r = textureLod(uRipple, (c + e.xy) / uWorld, 0.0).a, l = textureLod(uRipple, (c - e.xy) / uWorld, 0.0).a;
    float u = textureLod(uRipple, (c + e.yx) / uWorld, 0.0).a, d = textureLod(uRipple, (c - e.yx) / uWorld, 0.0).a;
    vec2 slide = -(g * SWAY + vec2(r - l, u - d) / (2.0 * e.x) * PUSH);
    slide *= min(1.0, REACH / max(length(slide), 1e-6));
    vTilt = -slide;
    w += slide;
  }
  vLocal = corner;
  vShape = aShape; vMisc = aMisc; vPat = aPat;
  vFrame = vec4(dir, len, aShape.x);
  vCol0 = aCol0; vCol1 = aCol1; vCol2 = aCol2;
  gl_Position = vec4(w / uWorld * 2.0 - 1.0, 0.0, 1.0);
}
`;

// Shape shared by all three primitive passes. e > 0 inside, 1 at the centre.
const PRIM_SHAPE = `
in vec2 vLocal;
flat in vec4 vShape, vMisc, vPat, vFrame;
flat in vec3 vCol0, vCol1, vCol2;
flat in vec2 vTilt;

const float ZSCALE = 2.2;

struct Shape { float e; float vv; float tw; float px; float r; float ang; float notch; };

Shape shape() {
  Shape s;
  float u = vLocal.x, v = vLocal.y;
  s.tw = mix(1.0, vShape.w, u * 0.5 + 0.5);
  s.vv = v / s.tw;
  s.e = 1.0 - u * u - s.vv * s.vv;
  s.px = fwidth(u) + fwidth(v);
  s.r = length(vLocal);
  s.ang = atan(v, u);
  s.notch = 1.0;
  if (int(vMisc.y + 0.5) == 3) {
    // Lily pad: slightly wavy rim and a V notch toward +axis.
    s.e = 1.0 - s.r * s.r * (1.04 + 0.04 * sin(s.ang * 5.0 + vPat.y * 9.0));
    float nw = 0.24 * smoothstep(0.08, 0.3, s.r);
    s.notch = (abs(s.ang) - nw) * s.r;  // signed distance in local units
  }
  return s;
}
`;

export const GBUFFER_FS = HEAD + NOISE + PRIM_SHAPE + `
layout(location = 0) out vec4 oAlb;  // premultiplied albedo, coverage
layout(location = 1) out vec4 oDat;  // height, normal.xy, gloss

void main() {
  Shape s = shape();
  float aa = fwidth(s.e);
  if (s.e <= 0.0) discard;
  float cov = clamp(s.e / aa, 0.0, 1.0);
  float u = vLocal.x, v = vLocal.y;
  int kind = int(vMisc.y + 0.5);
  float se = sqrt(s.e);
  float thick = vShape.z;

  vec3 col; float alpha = 1.0; float gloss = 0.3; float alongN = 1.0;

  if (kind == 0) {
    // Koi body. (sB, lat) is a position on the fish, so markings bend with it.
    float sB = vMisc.z + u * vMisc.w;
    float lat = v * vPat.x;
    vec2 pc = vec2(sB * 2.4, lat * 0.75) + vPat.y * vec2(13.7, 7.3);
    float n1 = fbm(pc * 1.3);
    float n2 = fbm(pc * 1.9 + 41.3);
    float mA = vPat.z < 0.0
      ? 1.0 - smoothstep(0.85, 1.0, length(vec2((sB - 0.14) / 0.085, lat / 0.42)))
      : smoothstep(vPat.z - 0.02, vPat.z + 0.02, n1);
    float mB = smoothstep(vPat.w - 0.02, vPat.w + 0.02, n2);
    col = mix(vCol0, vCol1, mA);
    col = mix(col, vCol2, mB);
    // Scales behind the head, and a darker ridge along the back.
    float scaled = smoothstep(0.2, 0.3, sB);
    vec2 g = vec2(sB * 46.0, lat * 6.5);
    g.y += 0.5 * mod(floor(g.x), 2.0);
    float sc = smoothstep(0.55, 0.15, length(fract(g) - 0.5));
    col *= mix(1.0, 0.82 + 0.18 * sc, scaled);
    col *= 1.0 - 0.14 * exp(-lat * lat * 40.0) * scaled;
    gloss = 0.85;
    alongN = 0.35;  // segments overlap along the spine; hide the seams
  } else if (kind == 1) {
    // Fin: thin, translucent, with rays fanning out from the narrow base.
    float t = u * 0.5 + 0.5;
    float rays = 0.5 + 0.5 * sin(s.vv * 16.0);
    col = vCol0 * (0.72 + 0.28 * rays);
    alpha = mix(0.30, 0.82, t) * (0.8 + 0.2 * rays);
    gloss = 0.25;
  } else {
    col = mix(vCol0, vCol1, u * 0.5 + 0.5);
    col *= 1.0 + 0.25 * exp(-s.vv * s.vv * 30.0) * step(0.0, vMisc.x - 0.001);  // blade midrib
    gloss = vPat.x;
  }

  float z = vShape.y + vMisc.x * (u * 0.5 + 0.5) + thick * se * ZSCALE;
  vec2 nl = vec2(alongN * thick * u / vFrame.z, thick * s.vv / (vFrame.w * s.tw)) / max(se, 0.1);
  vec2 dir = vFrame.xy;
  vec3 n = normalize(vec3(dir * nl.x + vec2(-dir.y, dir.x) * nl.y, 1.0));

  float a = alpha * cov;
  oAlb = vec4(col * a, a);
  oDat = vec4(z, n.xy * 0.5 + 0.5, gloss);
  // Half-covered edge pixels sink, so whatever lies beneath wins there.
  gl_FragDepth = 1.0 - clamp(z - (1.0 - cov) * 0.3, 0.0, 1.0);
}
`;

export const SHADOW_FS = HEAD + PRIM_SHAPE + `
uniform vec2 uChan;  // (1,0) underwater casters, (0,1) surface casters
out vec4 o;
void main() {
  Shape s = shape();
  int kind = int(vMisc.y + 0.5);
  float zc = vShape.y + vMisc.x * (clamp(vLocal.x, -1.0, 1.0) * 0.5 + 0.5);
  // The higher the caster, the wider and fainter the blur around its outline.
  float k = clamp(0.35 + 0.65 * zc, 0.0, 1.0);
  float a = smoothstep(-0.18 * k, 0.40 * k, s.e) * smoothstep(-0.05 * k, 0.12 * k, s.notch);
  if (kind == 1) a *= 0.4;
  if (kind == 5) a = 0.0;
  if (a <= 0.0) discard;
  o = vec4(a * uChan, 0.0, 1.0);
}
`;

export const FORWARD_FS = HEAD + NOISE + LIGHT + PRIM_SHAPE + `
uniform vec2 uWorld;
uniform vec2 uRes;
uniform float uTime;
out vec4 o;

const float PAD_VEIN = 0.35;    // how proud the veins of a pad stand
const float PAD_RIM = 0.55;     // how far its rim curls up
const float PAD_UNEVEN = 0.10;  // how uneven its surface is
const float PAD_SHEEN = 0.60;   // how waxy it is: the strength of the sun's sheen on it

float toLine(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}

// Distance to the strokes of a small speaker drawn within -1..1: its outline,
// then two arcs of sound if it is on, or a cross if it is off.
float speaker(vec2 q, bool on) {
  vec2 h = vec2(q.x, abs(q.y));
  float d = min(min(toLine(h, vec2(-0.95, 0.0), vec2(-0.95, 0.27)), toLine(h, vec2(-0.95, 0.27), vec2(-0.58, 0.27))),
                min(toLine(h, vec2(-0.58, 0.27), vec2(-0.12, 0.68)), toLine(h, vec2(-0.12, 0.68), vec2(-0.12, 0.0))));
  if (on) {
    vec2 c = q - vec2(-0.05, 0.0);
    float r = length(c);
    float arcs = min(abs(r - 0.42), abs(r - 0.82));
    d = min(d, max(arcs, (0.70 * r - c.x) * 0.9));  // only the part fanning out to the right
  } else {
    vec2 c = q - vec2(0.48, 0.0);
    d = min(d, max(min(abs(c.x - c.y), abs(c.x + c.y)) * 0.7071, max(abs(c.x), abs(c.y)) - 0.27));
  }
  return d;
}

void main() {
  Shape s = shape();
  float aa = fwidth(s.e);
  if (s.e <= 0.0) discard;
  float cov = clamp(s.e / aa, 0.0, 1.0);
  float u = vLocal.x, v = vLocal.y;
  int kind = int(vMisc.y + 0.5);

  if (kind == 5) { o = vec4(0.0, 0.0, 0.0, vPat.x * smoothstep(0.0, 0.9, s.e)); return; }

  vec3 col; vec2 nl; float gloss; float shine;
  if (kind == 3) {
    cov *= clamp(s.notch / s.px, 0.0, 1.0);
    col = mix(vCol0, vCol1, s.r * s.r);
    col *= 0.84 + 0.32 * fbm(vLocal * 4.0 + vPat.y * 31.0);
    float side = fract(s.ang / 6.2832 * 15.0 + 0.5) - 0.5;  // which side of the nearest vein
    float va = abs(side) * (6.2832 / 15.0) * s.r;
    float vein = (1.0 - smoothstep(0.004, 0.016, va)) * smoothstep(1.0, 0.75, s.r);
    // The leaf is not flat. Each vein stands a little proud, so it has a lit
    // side and a shaded one; the rim curls up; and the whole surface is
    // slightly uneven, which breaks the sheen into soft patches.
    vec2 out2 = vLocal / max(s.r, 0.001), round2 = vec2(-out2.y, out2.x);
    float flank = (1.0 - smoothstep(0.004, 0.030, va)) * smoothstep(1.0, 0.75, s.r) * smoothstep(0.05, 0.25, s.r);
    nl = round2 * sign(side) * flank * PAD_VEIN
       - out2 * smoothstep(0.62, 1.0, s.r) * PAD_RIM
       + vec2(sin(vLocal.y * 5.3 + vPat.y * 40.0), cos(vLocal.x * 4.6 + vPat.y * 23.0)) * PAD_UNEVEN;
    if (vPat.x > 0.5) {
      // The mute: a small speaker grown into the leaf. It is drawn as
      // more vein, as fine and as pale as the rest, and the veins nearest thin
      // out to leave it room. It sits on the side away from the notch.
      const float SIZE = 0.21;
      float ca = cos(vPat.z), sa = sin(vPat.z);
      vec2 q = mat2(ca, sa, -sa, ca) * (vLocal - vec2(-0.44, 0.0)) / SIZE;
      vein *= smoothstep(0.7, 1.6, length(q));
      vein = max(vein, 1.0 - smoothstep(0.004, 0.016, speaker(q, vPat.x > 1.5) * SIZE));
    }
    col = mix(col, col * 1.45 + 0.015, vein * 0.55);
    col = mix(col, vec3(0.30, 0.24, 0.07), smoothstep(0.86, 1.0, s.r * s.r) * 0.45);
    gloss = PAD_SHEEN; shine = 26.0;
  } else if (kind == 4) {
    float t = u * 0.5 + 0.5;
    col = mix(vCol0, vCol1, smoothstep(0.0, 1.0, t));
    col *= 1.0 - 0.16 * exp(-s.vv * s.vv * 26.0) * (1.0 - t);
    nl = vec2(0.42, -s.vv * 0.75);  // cupped, tip raised
    gloss = 0.12; shine = 10.0;
  } else {
    col = mix(vCol0, vCol1, u * 0.5 + 0.5);
    nl = vec2(u, s.vv) * 0.8;
    gloss = vPat.x; shine = 24.0;
  }

  // Lean with the water underneath (much exaggerated), so a passing wave
  // shows as light moving across the leaf.
  vec2 lean = -vTilt * 10.0;
  vec2 dir = vFrame.xy;
  vec3 n = normalize(vec3(dir * nl.x + vec2(-dir.y, dir.x) * nl.y + lean, 1.0));
  vec2 p = gl_FragCoord.xy / uRes * uWorld;
  float sun = dapple(p, uWorld, uTime);
  float diff = max(dot(n, SUN_DIR), 0.0);
  vec3 h = normalize(SUN_DIR + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(n, h), 0.0), shine) * gloss;
  vec3 lit = col * (AMB_COL * 0.95 + SUN_COL * diff * sun) + SUN_COL * spec * sun * 0.35;
  o = vec4(grade(lit, gl_FragCoord.xy / uRes), cov);
}
`;

// ----------------------------------------------------------------- composite

export const COMPOSITE_FS = HEAD + NOISE + LIGHT + WATER + `
uniform sampler2D uAlb, uDat, uBedA, uBedB, uShadow;
uniform vec2 uWorld;
uniform vec2 uLightOff;
in vec2 vUv;
out vec4 o;

const float REFRACT = 0.5;      // how far the surface bends what lies beneath
const float FOCUS = 2.4;        // caustic focus at the bed
const float CAUSTIC = 0.85;      // caustic contrast
const float SHADOW_BLUR = 0.004; // blur radius of shadows on the bed, world units
const float FISH_CAUSTIC = 0.45; // how much of the bed's dancing light also shows on things swimming above it
const float FISH_SHEEN = 0.40;   // the wet highlight along a fish's back
const vec3 ABSORB = vec3(1.25, 0.45, 0.62);
const vec3 SCATTER = vec3(0.010, 0.050, 0.046);

// Slope and curvature of the pointer ripples, by differences between
// neighbouring cells of the ripple grid.
void ripple(vec2 p, out vec2 grad, out vec3 hess) {
  vec2 px = 1.0 / vec2(textureSize(uRipple, 0));
  vec2 uv = p / uWorld;
  vec2 cell = px * uWorld;
  float c = texture(uRipple, uv).r;
  float l = texture(uRipple, uv - vec2(px.x, 0.0)).r, r = texture(uRipple, uv + vec2(px.x, 0.0)).r;
  float d = texture(uRipple, uv - vec2(0.0, px.y)).r, u = texture(uRipple, uv + vec2(0.0, px.y)).r;
  float ld = texture(uRipple, uv - px).r, ru = texture(uRipple, uv + px).r;
  float lu = texture(uRipple, uv + vec2(-px.x, px.y)).r, rd = texture(uRipple, uv + vec2(px.x, -px.y)).r;
  grad = RIPPLE * vec2(r - l, u - d) / (2.0 * cell);
  hess = RIPPLE * vec3((l + r - 2.0 * c) / (cell.x * cell.x),
                       (ru + ld - lu - rd) / (4.0 * cell.x * cell.y),
                       (d + u - 2.0 * c) / (cell.y * cell.y));
}

// The water surface: a handful of drifting sine waves, plus the ripples. Returns
// its slope and its curvature (Hessian: xx, xy, yy), so refraction and caustics
// come from the same surface.
void wave(vec2 p, out vec2 grad, out vec3 hess) {
  vec2 g; vec3 h;
  ripple(p, grad, hess);
  swell(p, NW, g, h);
  grad += g; hess += h;
}

// Light gathers where the surface focuses it: brightness is the inverse of
// how much a patch of rays has been stretched by the time it lands. Three
// slightly different focal depths give the lines a faint colour fringe.
vec3 caustic(vec3 h, float depth) {
  vec3 d = FOCUS * depth * vec3(0.955, 1.0, 1.05);
  vec3 det = (1.0 + d * h.x) * (1.0 + d * h.z) - d * d * h.y * h.y;
  vec3 i = min(1.0 / (abs(det) + 0.05), 10.0);
  i = 0.42 + 0.055 * i * i;
  return mix(vec3(1.0), i, CAUSTIC);
}

// Water eats red first and adds its own murk with distance. cover is the
// alpha of what is being tinted (colours here are premultiplied).
vec3 absorb(vec3 c, float depth, float cover) {
  return c * exp(-ABSORB * depth) + SCATTER * (1.0 - exp(-1.5 * depth)) * cover;
}

void main() {
  vec2 p = vUv * uWorld;
  vec2 g; vec3 hs;
  wave(p, g, hs);
  vec2 q = p + g * REFRACT;
  vec2 uv = q / uWorld;

  vec4 alb = texture(uAlb, uv);
  vec4 dat = texture(uDat, uv);
  vec4 bedA = texture(uBedA, uv);
  vec4 bedB = texture(uBedB, uv);
  float sun = dapple(q, uWorld, uTime);

  // Bed.
  vec3 nb = vec3(bedB.xy * 2.0 - 1.0, 0.0);
  nb.z = sqrt(max(1.0 - dot(nb.xy, nb.xy), 0.0));
  // Nine spread taps blur the shadow map, so even thin casters land soft.
  vec2 sh = vec2(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++)
    sh += texture(uShadow, uv + vec2(i, j) * SHADOW_BLUR / uWorld).rg;
  sh /= 9.0;
  float shadeBed = (1.0 - 0.78 * sh.r) * (1.0 - 0.72 * sh.g);
  // A fish or a pad overhead hides some of the sky as well as the sun.
  float skyBed = (1.0 - 0.35 * sh.r) * (1.0 - 0.35 * sh.g);
  vec3 bedAlb = bedA.rgb * bedA.rgb;
  vec3 bedLit = bedAlb * bedB.z *
    (AMB_COL * skyBed + SUN_COL * max(dot(nb, SUN_DIR), 0.0) * shadeBed * sun * caustic(hs, 1.0));
  vec3 col = absorb(bedLit, 1.0 - bedA.a * 0.05, 1.0);

  // Anything swimming or growing above it.
  if (alb.a > 0.004) {
    float z = dat.r;
    vec3 n = vec3(dat.gb * 2.0 - 1.0, 0.0);
    n.z = sqrt(max(1.0 - dot(n.xy, n.xy), 0.0));
    vec2 qo = q + z * uLightOff;  // where this point's light ray meets the bed
    float shade = 1.0 - 0.58 * texture(uShadow, qo / uWorld).g;
    vec2 g3; vec3 h3;
    wave(qo, g3, h3);
    // The light on a fish has come through the same surface, so the bright
    // lines play over its back as they do over the bed: fainter the nearer it
    // swims to the top, but never gone.
    vec3 light = SUN_COL * shade * sun * caustic(h3, mix(1.0 - z, 1.0, FISH_CAUSTIC));
    float diff = max((dot(n, SUN_DIR) + 0.08) / 1.08, 0.0);
    vec3 hv = normalize(SUN_DIR + vec3(0.0, 0.0, 1.0));
    float spec = pow(max(dot(n, hv), 0.0), 20.0) * dat.a;
    // A round body's flanks see less of the sky than its back does.
    vec3 obj = alb.rgb * (AMB_COL * (0.3 + 0.7 * n.z * n.z) + light * diff) + light * spec * FISH_SHEEN * alb.a;
    col = col * (1.0 - alb.a) + absorb(obj, 1.0 - z, alb.a);
  }

  // The surface itself: wave faces tilted toward the light pick up a little sky.
  vec3 ns = normalize(vec3(-g * 22.0, 1.0));
  float sky = smoothstep(0.02, 0.40, dot(ns.xy, normalize(SUN_DIR.xy)));
  col += vec3(0.55, 0.72, 0.78) * sky * 0.10 * (0.4 + 0.6 * sun);

  vec3 outc = grade(col, vUv);
  outc += (hash1(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5) / 255.0;
  o = vec4(outc, 1.0);
}
`;
