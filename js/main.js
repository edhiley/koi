// Pond renderer. Each frame:
//   1. underwater objects -> G-buffer (colour, height, normal), depth-tested by height
//   2. every caster -> shadow map, slid along the light by its height
//   3. one fullscreen pass lights the bed and everything above it through the water
//   4. pads and blossoms are drawn on top, above the surface
// Pressing or dragging on the water sends ripples through a small grid, which
// step 3 adds to the surface.

import * as S from "./shaders.js";
import { Batch, STRIDE, rng } from "./batch.js";
import { createKoi } from "./koi.js";
import { createFlora, updatePlants, emitPlants, emitSurface, padAt, soundPads } from "./flora.js";
import { createSound } from "./sound.js";

const KOI_COUNT = 8;
const MAX_DPR = 2;
const LIGHT_OFF = [0.078, -0.060];  // where a shadow lands, per unit of height
const WAVE_HEIGHT = 0.62;  // one knob for the ambient waves: scales their refraction, caustics and sheen together
const RIPPLE_ROWS = 384;   // ripple grid cells from top to bottom
const RIPPLE_HZ = 120;     // ripple steps per second, whatever the display rate
const RIPPLE_SPEED = 0.156;  // how fast ripples travel, world units per second (at most 0.22 on this grid)
const MAX_DABS = 4;        // fish touching the surface in the same step (must match shaders.js)
const MAX_FISH = 8;        // fish whose passing the pads can feel (must match shaders.js)

const canvas = document.getElementById("pond");
const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
if (!gl) {
  const note = document.createElement("p");
  note.textContent = "This pond needs WebGL2, which this browser doesn't have switched on.";
  canvas.replaceWith(note);
  throw new Error("WebGL2 is required");
}
// If the graphics card drops us (sleep, a GPU switch), start afresh once it's back.
canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
canvas.addEventListener("webglcontextrestored", () => location.reload());

// ------------------------------------------------------------------ helpers

function program(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    gl.attachShader(p, sh);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(p, i).name.replace("[0]", "");
    u[name] = gl.getUniformLocation(p, name);
  }
  return { p, u };
}

function texture(w, h, format) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function target(w, h, colours, depth, format = gl.RGBA8) {
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  const tex = [];
  for (let i = 0; i < colours; i++) {
    tex.push(texture(w, h, format));
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, tex[i], 0);
  }
  gl.drawBuffers(tex.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  let rb = null;
  if (depth) {
    rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
  }
  return { fbo, tex, rb, w, h };
}

function dispose(t) {
  if (!t) return;
  t.tex.forEach((x) => gl.deleteTexture(x));
  if (t.rb) gl.deleteRenderbuffer(t.rb);
  gl.deleteFramebuffer(t.fbo);
}

// A batch on the GPU: one quad, instanced once per primitive.
const corners = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, corners);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

function gpuBatch(capacity) {
  const batch = new Batch(capacity);
  const vao = gl.createVertexArray();
  const buf = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, corners);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, batch.data.byteLength, gl.DYNAMIC_DRAW);
  let offset = 0;
  [4, 4, 4, 4, 3, 3, 3].forEach((size, i) => {
    gl.enableVertexAttribArray(i + 1);
    gl.vertexAttribPointer(i + 1, size, gl.FLOAT, false, STRIDE * 4, offset * 4);
    gl.vertexAttribDivisor(i + 1, 1);
    offset += size;
  });
  gl.bindVertexArray(null);
  return {
    batch,
    upload() {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.data, 0, batch.n * STRIDE);
    },
    draw() {
      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.n);
    },
  };
}

function bindTextures(prog, map) {
  let unit = 0;
  for (const name in map) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, map[name]);
    gl.uniform1i(prog.u[name], unit++);
  }
}

// -------------------------------------------------------------------- setup

const bedProg = program(S.FULLSCREEN_VS, S.BED_FS);
const gbufProg = program(S.PRIM_VS, S.GBUFFER_FS);
const shadowProg = program(S.PRIM_VS, S.SHADOW_FS);
const forwardProg = program(S.PRIM_VS, S.FORWARD_FS);
const compProg = program(S.FULLSCREEN_VS, S.COMPOSITE_FS);
const rippleProg = program(S.FULLSCREEN_VS, S.RIPPLE_FS);

// Ripples need a float texture to draw into (three values a cell): full
// floats where they can also be read smoothly, else half floats, which leave a
// little grain around the pointer. Where there is neither, the grid stays flat and the pond looks as
// it does untouched.
gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float");
const rippleFormat = [gl.getExtension("OES_texture_float_linear") && gl.RGBA32F, gl.RGBA16F].find((format) => {
  if (!format) return false;
  const probe = target(2, 2, 1, false, format);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  dispose(probe);
  return ok;
});
const canRipple = !!rippleFormat;

const emptyVao = gl.createVertexArray();
const under = gpuBatch(512);
const surface = gpuBatch(256);

// Surface waves: direction (degrees), wavenumber, angular speed, curvature.
const WAVES = [
  [20, 30, 0.50, 0.30], [100, 38, -0.60, 0.28], [160, 47, 0.70, 0.30],
  [55, 58, -0.85, 0.28], [130, 70, 1.00, 0.26], [80, 84, -1.15, 0.24],
  [10, 100, 1.30, 0.22], [145, 118, -1.45, 0.20], [65, 140, 1.60, 0.18],
];
const waveData = new Float32Array(WAVES.flatMap(([deg, k, w, c]) => {
  const a = (deg * Math.PI) / 180;
  return [Math.cos(a) * k, Math.sin(a) * k, w, c * WAVE_HEIGHT];
}));

// A fresh layout on every load; add ?seed=123 to the URL to get the same one back.
const seed = Number(new URLSearchParams(location.search).get("seed")) || (Math.random() * 2 ** 32) >>> 0;
const rand = rng(seed);
const flora = createFlora(rand);
const sound = createSound(flora.pads.length);
const pan = (x) => (x / aspect * 2 - 1) * 0.6;  // where a sound sits, left to right
let aspect = 1, koi = null;
let gbuf = null, shadow = null, bed = null, lip = null;
let ripples = [null, null];  // [0] holds the current state; the pair swaps each step

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  const w = Math.max(2, Math.floor(canvas.clientWidth * dpr));
  const h = Math.max(2, Math.floor(canvas.clientHeight * dpr));
  if (gbuf && w === canvas.width && h === canvas.height) return;
  canvas.width = w; canvas.height = h;
  aspect = w / h;
  if (!koi) koi = createKoi(rand, KOI_COUNT, aspect);

  dispose(gbuf); dispose(shadow); dispose(bed); dispose(lip);
  gbuf = target(w, h, 2, true);
  shadow = target(w >> 1, h >> 1, 1, false);
  lip = target(w, h, 1, false, gl.R8);
  bed = target(w, h, 2, false);
  ripples.forEach(dispose);
  ripples = [0, 1].map(() => target(Math.round(RIPPLE_ROWS * aspect), RIPPLE_ROWS, 1, false, rippleFormat || gl.RGBA8));

  // The bed never changes, so it is drawn once here and sampled thereafter.
  gl.bindFramebuffer(gl.FRAMEBUFFER, bed.fbo);
  gl.viewport(0, 0, w, h);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
  gl.useProgram(bedProg.p);
  gl.uniform2f(bedProg.u.uWorld, aspect, 1);
  gl.uniform2f(bedProg.u.uRes, w, h);
  gl.bindVertexArray(emptyVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ------------------------------------------------------------------ ripples

// One pointer at a time; a new press takes over from the last. Positions are
// in world units; (px, py) is where it was when the ripples last stepped, so a
// fast drag leaves a line, not dots.
const pointer = { id: null, x: 0, y: 0, px: 0, py: 0, down: false, lifted: false, steps: 0, splash: null };

// What the fish know about the surface. A splash is a place the pointer
// disturbed and how long ago, so a fish can startle as that ripple reaches it.
// A dab is a place where a fish is touching the surface from below.
const splashes = [], dabs = [];
const dabData = new Float32Array(MAX_DABS * 3);
const fishData = new Float32Array(MAX_FISH * 3);

function trackSplashes(dt) {
  for (const s of splashes) s.age += dt;
  while (splashes.length && splashes[0].age > 3) splashes.shift();
  if (!pointer.down || !canRipple) return;
  // One splash where the pointer goes in, then another every so often along a drag.
  const s = pointer.splash;
  if (s && Math.hypot(pointer.x - s.x, pointer.y - s.y) < 0.06) return;
  // Going in makes a plop, unless it landed on a pad, which has sounded its
  // note. Drawing along is silent.
  if (!s && !pointer.onPad) sound.splash(pan(pointer.x));
  pointer.splash = { x: pointer.x, y: pointer.y, age: 0 };
  splashes.push(pointer.splash);
}

function place(e) {
  const r = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - r.left) / r.width) * aspect;
  pointer.y = 1 - (e.clientY - r.top) / r.height;
}
canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  place(e);
  Object.assign(pointer, {
    id: e.pointerId, px: pointer.x, py: pointer.y, down: true, lifted: false, steps: 0, splash: null, onPad: false,
  });
  // Any press brings the sound in. A press on a pad sets it playing a rhythm
  // of its own, or stops it if it was playing.
  const pad = padAt(flora, pointer.x, pointer.y, time, aspect);
  pointer.onPad = !!pad;
  sound.start();
  showSound();
  if (pad) sound.press(pad.note, pan(pointer.x));
});
// The speaker in the corner turns the sound off, or back on. The arrow beside
// it stops every pad that is playing.
const mute = document.getElementById("mute"), reset = document.getElementById("reset");
const showSound = () => mute.classList.toggle("on", sound.on);
mute.hidden = reset.hidden = !window.AudioContext;
reset.addEventListener("click", () => sound.reset());
mute.addEventListener("click", () => {
  if (sound.on) sound.mute(); else sound.start();
  showSound();
});
// A move with no button held means the release was missed (a menu opened,
// say), so it counts as one.
addEventListener("pointermove", (e) => {
  if (!pointer.down || e.pointerId !== pointer.id) return;
  if (e.buttons) place(e); else pointer.lifted = true;
});
// A lift waits until the press has lasted a few steps, so even the quickest
// tap is felt, and felt the same at any frame rate.
const lift = (e) => { sound.wake(); if (e.pointerId === pointer.id) pointer.lifted = true; };
addEventListener("pointerup", lift);
addEventListener("pointercancel", lift);

let rippleClock = 0;
function stepRipples(dt) {
  if (!canRipple) { dabs.length = 0; return; }
  rippleClock += dt;
  const steps = Math.floor(rippleClock * RIPPLE_HZ + 1e-6);
  if (!steps) return;
  rippleClock -= steps / RIPPLE_HZ;

  gl.viewport(0, 0, ripples[0].w, ripples[0].h);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
  gl.useProgram(rippleProg.p);
  gl.uniform2f(rippleProg.u.uWorld, aspect, 1);
  gl.uniform4f(rippleProg.u.uStroke, pointer.px, pointer.py, pointer.x, pointer.y);
  gl.uniform1f(rippleProg.u.uPress, pointer.down ? 1 : 0);
  gl.uniform1f(rippleProg.u.uSpeed, (RIPPLE_SPEED * RIPPLE_ROWS / RIPPLE_HZ) ** 2);
  dabData.fill(0);
  dabs.slice(0, MAX_DABS).forEach((d, i) => { dabData.set([d.x, d.y, 1], i * 3); d.steps -= steps; });
  for (let i = dabs.length - 1; i >= 0; i--) if (dabs[i].steps <= 0) dabs.splice(i, 1);
  gl.uniform3fv(rippleProg.u.uDabs, dabData);
  // Each fish stirs the water above its shoulders: more when it swims high or fast.
  fishData.fill(0);
  koi.slice(0, MAX_FISH).forEach((k, i) => {
    const high = Math.min(1, Math.max(0, (k.z - 0.25) / 0.45));
    fishData.set([k.jx[5], k.jy[5], 0.2 * high * Math.min(1.6, k.speed / k.cruise)], i * 3);
  });
  gl.uniform3fv(rippleProg.u.uFish, fishData);
  gl.bindVertexArray(emptyVao);
  for (let i = 0; i < steps; i++) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, ripples[1].fbo);
    bindTextures(rippleProg, { uState: ripples[0].tex[0] });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ripples.reverse();
  }
  pointer.px = pointer.x; pointer.py = pointer.y;
  pointer.steps += steps;
  if (pointer.lifted && pointer.steps >= 4) pointer.down = pointer.lifted = false;
}

// -------------------------------------------------------------------- frame

function render(t) {
  const w = canvas.width, h = canvas.height;

  under.batch.reset();
  emitPlants(flora, under.batch, t, aspect);
  for (const k of koi) k.emit(under.batch);
  under.upload();

  surface.batch.reset();
  emitSurface(flora, surface.batch, t, aspect);
  surface.upload();

  // 1. G-buffer. Height doubles as depth, so the higher thing always wins.
  gl.bindFramebuffer(gl.FRAMEBUFFER, gbuf.fbo);
  gl.viewport(0, 0, w, h);
  gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
  gl.clearBufferfv(gl.COLOR, 1, [0, 0.5, 0.5, 0]);
  gl.clearBufferfv(gl.DEPTH, 0, [1]);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.disable(gl.BLEND);
  gl.useProgram(gbufProg.p);
  gl.uniform2f(gbufProg.u.uWorld, aspect, 1);
  gl.uniform2f(gbufProg.u.uLightOff, 0, 0);
  bindTextures(gbufProg, { uRipple: ripples[0].tex[0] });
  under.draw();

  // 2. Shadows. Red: underwater casters. Green: things floating on the surface.
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
  gl.viewport(0, 0, shadow.w, shadow.h);
  gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND); gl.blendEquation(gl.MAX); gl.blendFunc(gl.ONE, gl.ONE);
  gl.useProgram(shadowProg.p);
  gl.uniform2f(shadowProg.u.uWorld, aspect, 1);
  gl.uniform2f(shadowProg.u.uLightOff, LIGHT_OFF[0], LIGHT_OFF[1]);
  gl.uniform1f(shadowProg.u.uGrow, 0.10);
  gl.uniform1f(shadowProg.u.uLip, 0);
  gl.uniform1f(shadowProg.u.uTime, t);
  gl.uniform4fv(shadowProg.u.uWaves, waveData);
  bindTextures(shadowProg, { uRipple: ripples[0].tex[0] });
  gl.uniform2f(shadowProg.u.uChan, 1, 0);
  under.draw();
  gl.uniform2f(shadowProg.u.uChan, 0, 1);
  gl.uniform1f(shadowProg.u.uFloat, 1);  // pads and blossoms ride the water, and so do their shadows
  surface.draw();
  // The pads once more, straight down and at full sharpness, as the curve of
  // water at their edges.
  gl.bindFramebuffer(gl.FRAMEBUFFER, lip.fbo);
  gl.viewport(0, 0, w, h);
  gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
  gl.uniform2f(shadowProg.u.uLightOff, 0, 0);
  gl.uniform1f(shadowProg.u.uGrow, 0.20);
  gl.uniform1f(shadowProg.u.uLip, 1);
  surface.draw();
  gl.uniform1f(shadowProg.u.uFloat, 0);

  // 3. Light the pond.
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, w, h);
  gl.disable(gl.BLEND);
  gl.useProgram(compProg.p);
  gl.uniform2f(compProg.u.uWorld, aspect, 1);
  gl.uniform2f(compProg.u.uLightOff, LIGHT_OFF[0], LIGHT_OFF[1]);
  gl.uniform1f(compProg.u.uTime, t);
  gl.uniform4fv(compProg.u.uWaves, waveData);
  bindTextures(compProg, {
    uAlb: gbuf.tex[0], uDat: gbuf.tex[1], uBedA: bed.tex[0], uBedB: bed.tex[1], uShadow: shadow.tex[0], uLip: lip.tex[0],
    uRipple: ripples[0].tex[0],
  });
  gl.bindVertexArray(emptyVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  // 4. What floats on top.
  gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(forwardProg.p);
  gl.uniform2f(forwardProg.u.uWorld, aspect, 1);
  gl.uniform2f(forwardProg.u.uLightOff, 0, 0);
  gl.uniform2f(forwardProg.u.uRes, w, h);
  gl.uniform1f(forwardProg.u.uTime, t);
  gl.uniform4fv(forwardProg.u.uWaves, waveData);
  gl.uniform1f(forwardProg.u.uFloat, 1);
  bindTextures(forwardProg, { uRipple: ripples[0].tex[0] });
  surface.draw();
  gl.bindVertexArray(null);
}

let last = 0, time = 0;
function tick(dt) {
  time += dt;
  resize();
  trackSplashes(dt);
  const pond = { aspect, koi, splashes, dabs, rippleSpeed: RIPPLE_SPEED };
  for (const k of koi) {
    const mouthed = dabs.length;
    k.update(dt, time, pond);
    if (dabs.length > mouthed) sound.gulp(pan(k.x));
  }
  updatePlants(flora, koi, dt, time, aspect);
  soundPads(flora, koi, time, aspect, (p, x, strength) => sound.note(p.note, pan(x), strength));
  sound.update(dt);
  stepRipples(dt);
  render(time);
}
function frame(now) {
  tick(Math.min(0.05, (now - last) / 1000 || 0));
  last = now;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// For poking at from the console: step the simulation, or time the renderer.
window.__pond = {
  gl, tick, seed, flora, sound, koi: () => koi, ripples: () => ripples[0], rippleFormat, now: () => time,
  step(seconds) { for (let i = 0; i < seconds * 60; i++) tick(1 / 60); },
  bench(frames = 120) {
    const px = new Uint8Array(4);
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      render(time + i / 60);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);  // forces the GPU to finish
    }
    return { msPerFrame: (performance.now() - t0) / frames, width: canvas.width, height: canvas.height };
  },
};
