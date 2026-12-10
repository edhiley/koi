// Sound: all of it made here, none of it recorded. A low rumble of water, small
// noises for things that move, and a plucked string for each lily pad.

const ROOT = 196;               // the lowest pad's note, Hz (the G below middle C)
const SCALE = [0, 2, 5, 7, 9];  // semitones above it; any two of these sit well together.
                                // [0, 2, 3, 7, 8] is the darker tuning of a koto.
const LEVEL = 0.8;              // overall volume, 0..1
const RING = 6;                 // seconds a plucked note takes to die away altogether; it is under the water's hush in about half that
const BRIGHT = 0.12;             // how quickly a note loses its brightness: 0.5 is a dull thud, 0.05 rings like wire
const PLUCK = 0.12;              // how hard the string is plucked: 1 is a sharp pick, 0.05 a soft thumb
const RUMBLE = 0.10;             // how loud the low rumble of the water is; 0 for none
const DRIPS = 0.5;              // small drips and bubbles in the background, per second

const dice = (lo, hi) => lo + Math.random() * (hi - lo);

function hiss(ctx, seconds) {
  const buffer = ctx.createBuffer(1, seconds * ctx.sampleRate, ctx.sampleRate);
  const d = buffer.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buffer;
}

// A room for the notes to ring in: a few seconds of fading noise.
function room(ctx) {
  const buffer = ctx.createBuffer(2, 2.4 * ctx.sampleRate, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
  }
  return buffer;
}

// A plucked string. A burst of noise goes round a loop one wavelength long,
// losing a little each time and its brightest part first, which is how a real
// string settles. `dull` is how fast the brightness goes: less for high notes,
// which would otherwise be gone in a moment. The loop is a whole number of
// samples, so the note comes out slightly off; `rate` is the playback speed
// that puts it right.
function pluck(ctx, hz) {
  const dull = BRIGHT * (ROOT / hz) ** 2;
  const sr = ctx.sampleRate, n = Math.round(sr / hz - dull);
  const buffer = ctx.createBuffer(1, Math.round(RING * 0.7 * sr), sr);
  const d = buffer.getChannelData(0);
  // The burst is smoothed twice over, like a string plucked with the pad of a
  // finger and not a pick.
  let soft = 0, softer = 0, mean = 0;
  for (let i = 0; i < n; i++) {
    soft += PLUCK * (Math.random() * 2 - 1 - soft);
    softer += PLUCK * (soft - softer);
    d[i] = softer; mean += softer / n;
  }
  for (let i = 0; i < n; i++) d[i] -= mean;
  const loss = Math.exp(-6.9 / (hz * RING));
  for (let i = n; i < d.length; i++) d[i] = loss * ((1 - dull) * d[i - n] + dull * (d[i - n - 1] || 0));
  // Every string is set to the same loudness over its first tenth of a second.
  const head = Math.round(0.1 * sr), fade = 0.2 * sr;
  let power = 0;
  for (let i = 0; i < head; i++) power += d[i] * d[i] / head;
  const level = 1 / Math.sqrt(power);
  for (let i = 0; i < d.length; i++) d[i] *= Math.min(1, (d.length - i) / fade) * level;
  return { buffer, rate: hz / (sr / (n + dull)) };
}

// Everything that makes a noise, wired to one audio context. `pan` runs from
// -1 (left) to 1 (right); `strength` from 0 to 1.
export function build(ctx, pads) {
  const out = ctx.createGain();
  out.connect(ctx.destination);
  const echo = ctx.createConvolver();
  echo.buffer = room(ctx);
  echo.connect(out);
  const noise = hiss(ctx, 4);
  const strings = Array.from({ length: pads }, (_, i) =>
    pluck(ctx, ROOT * 2 ** ((SCALE[i % SCALE.length] + 12 * Math.floor(i / SCALE.length)) / 12)));

  // A sound's way out: where it sits left to right, and how much of the room it gets.
  const place = (pan, room) => {
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    p.connect(out);
    if (room) {
      const send = ctx.createGain();
      send.gain.value = room;
      p.connect(send).connect(echo);
    }
    return p;
  };
  // Loudness that rises quickly and dies away.
  const swell = (peak, rise, fall, to) => {
    const g = ctx.createGain(), t = ctx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + rise);
    g.gain.exponentialRampToValueAtTime(peak * 0.001, t + rise + fall);
    g.connect(to);
    return g;
  };
  // A bubble: a short tone that slides upward.
  const bubble = (pan, hz, peak, length = 0.09) => {
    const o = ctx.createOscillator(), t = ctx.currentTime;
    o.frequency.setValueAtTime(hz, t);
    o.frequency.exponentialRampToValueAtTime(hz * 1.7, t + length);
    o.connect(swell(peak, 0.006, length, place(pan, 0.3)));
    o.start(t); o.stop(t + length + 0.05);
  };
  // A breath of filtered noise.
  const wash = (pan, type, hz, peak, rise, fall) => {
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), t = ctx.currentTime;
    s.buffer = noise;
    f.type = type; f.frequency.value = hz; f.Q.value = 0.8;
    s.connect(f).connect(swell(peak, rise, fall, place(pan, 0.2)));
    s.start(t, dice(0, 3), rise + fall + 0.05);
  };

  // The bed: a low rumble that never stops, with nothing hissy in it.
  const water = ctx.createBufferSource(), deep = ctx.createBiquadFilter(), bed = ctx.createGain();
  water.buffer = noise; water.loop = true;
  deep.type = "lowpass"; deep.frequency.value = 260;
  bed.gain.value = RUMBLE;
  water.connect(deep).connect(bed).connect(out);
  water.start();

  return {
    out,
    // The pointer going into the water.
    splash(pan) {
      bubble(pan, dice(260, 340), 0.20, 0.13);
      wash(pan, "bandpass", 1800, 0.11, 0.004, 0.16);
    },
    // A fish mouthing at the surface.
    gulp(pan) { bubble(pan, dice(480, 760), 0.09); },
    // A fish passing under pad number i (0 is the lowest note).
    note(i, pan, strength) {
      const s = ctx.createBufferSource(), g = ctx.createGain(), t = ctx.currentTime;
      const string = strings[i % strings.length];
      s.buffer = string.buffer;
      // Struck a shade sharp, settling at once: the bend of a pressed string.
      s.playbackRate.setValueAtTime(string.rate * 1.004, t);
      s.playbackRate.exponentialRampToValueAtTime(string.rate, t + 0.15);
      // It comes in over a few thousandths of a second, so there is no click.
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.10 * strength, t + 0.008);
      s.connect(g).connect(place(pan, 0.5));
      s.start(t);
    },
    // Called every frame: the odd drip, somewhere.
    update(dt) {
      if (Math.random() < dt * DRIPS) bubble(dice(-0.8, 0.8), dice(600, 1500), dice(0.012, 0.035), 0.06);
    },
  };
}

// The pond's sound. A browser will not play anything before the visitor has
// clicked or tapped, so it stays silent until start() is called from a press.
export function createSound(pads) {
  let ctx = null, kit = null, on = false;
  const when = (name) => (...args) => { if (on && ctx.state === "running") kit[name](...args); };
  // A hidden tab has no fish moving, so its water goes quiet as well.
  document.addEventListener("visibilitychange", () => {
    if (on) document.hidden ? ctx.suspend() : ctx.resume();
  });
  return {
    get on() { return on; },
    get state() { return ctx ? ctx.state : "unused"; },  // "running" once the browser has let it play
    start() {
      if (on || !window.AudioContext) return;
      on = true;
      if (!ctx) {
        ctx = new AudioContext();
        kit = build(ctx, pads);
        kit.out.gain.value = 0;
      }
      ctx.resume();
      kit.out.gain.setTargetAtTime(LEVEL, ctx.currentTime, 0.02);
    },
    mute() {
      if (!on) return;
      on = false;
      kit.out.gain.setTargetAtTime(0, ctx.currentTime, 0.12);
      setTimeout(() => { if (!on) ctx.suspend(); }, 700);
    },
    // A touch only counts as permission to play once the finger lifts, so the
    // release asks again.
    wake() { if (on && ctx.state !== "running" && !document.hidden) ctx.resume(); },
    gulp: when("gulp"), update: when("update"),
    // What a press makes is kept even while the sound is still starting up, so
    // the press that starts the sound is answered by its own plunk or note.
    splash(...args) { if (on) kit.splash(...args); },
    note(...args) { if (on) kit.note(...args); },
  };
}
