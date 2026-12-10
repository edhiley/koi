// Sound: all of it made here, none of it recorded. A low rumble of water, small
// noises for things that move, and a voice for each lily pad: a plucked string
// for most and a triangle for one. A pad that is pressed keeps a rhythm until
// it is pressed again, except for one, which holds a slow bass line instead.

const ROOT = 196;               // the lowest pad's note, Hz (the G below middle C)
const SCALE = [0, 2, 5, 7, 9];  // semitones above it; any two of these sit well together.
                                // [0, 2, 3, 7, 8] is the darker tuning of a koto.
const LEVEL = 0.8;              // overall volume, 0..1
const RING = 6;                 // seconds a plucked note takes to die away altogether; it is under the water's hush in about half that
const BRIGHT = 0.12;             // how quickly a note loses its brightness: 0.5 is a dull thud, 0.05 rings like wire
const PLUCK = 0.12;              // how hard the string is plucked: 1 is a sharp pick, 0.05 a soft thumb
const RUMBLE = 0.10;             // how loud the low rumble of the water is; 0 for none
const DRIPS = 0.5;              // small drips and bubbles in the background, per second
const BPM = 54;                 // the pulse every pad keeps time to, in beats a minute; slow
const STEPS = 2;                // steps to a beat: a pad's rhythm moves on one step at a time
const BEAT = 0.55;              // how hard a pad plays in its rhythm, against 1 for a pad pressed by hand
const TING = 0.3;               // how loud the triangle is beside a string
const BAR = 4;                  // beats to a bar: the bass moves to its next note at each one
const BASS = 0.05;              // how loud the held bass note is

const TAU = Math.PI * 2;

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
  even(d, sr);
  return { buffer, rate: hz / (sr / (n + dull)), gain: 1 };
}

// Every voice is set to the same loudness over its first tenth of a second,
// and fades out at its very end.
function even(d, sr) {
  const head = Math.round(0.1 * sr), fade = 0.2 * sr;
  let power = 0;
  for (let i = 0; i < head; i++) power += d[i] * d[i] / head;
  const level = 1 / Math.sqrt(power);
  for (let i = 0; i < d.length; i++) d[i] *= Math.min(1, (d.length - i) / fade) * level;
}

// A triangle: the tones of a struck steel bar, which are not in tune with one
// another, ringing on. Three octaves over the lowest string, and quiet. Each
// tone is [pitch, loudness, seconds it takes to fade to about a third].
function ting(ctx) {
  const sr = ctx.sampleRate, hz = ROOT * 8;
  const buffer = ctx.createBuffer(1, 3 * sr, sr);
  const d = buffer.getChannelData(0);
  for (let i = 0; i < d.length; i++) {
    const t = i / sr;
    for (const [pitch, loud, fade] of [[1, 1, 0.8], [2.76, 0.3, 0.45], [5.4, 0.07, 0.2]]) {
      d[i] += loud * Math.sin(TAU * hz * pitch * t) * Math.exp(-t / fade);
    }
    d[i] *= Math.min(1, t / 0.003);
  }
  even(d, sr);
  return { buffer, rate: 1, gain: TING };
}

// A rhythm of some hits spread as evenly as they will go over some steps: the
// shape of a great many of the world's rhythms. `turn` is where in it to begin.
function rhythm() {
  const steps = [5, 6, 7, 8, 8, 9, 12, 16][Math.floor(Math.random() * 8)];
  const hits = 1 + Math.floor(Math.random() * Math.floor(steps * 0.4));
  return { steps, hits, turn: Math.floor(Math.random() * steps) };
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
  const voices = Array.from({ length: pads }, (_, i) =>
    pluck(ctx, ROOT * 2 ** ((SCALE[i % SCALE.length] + 12 * Math.floor(i / SCALE.length)) / 12)));
  // Two pads are unlike the rest: one is a triangle, and one, when pressed,
  // holds the bass. Which two is different on every visit, and nothing in the
  // pond says.
  const low = Math.floor(Math.random() * pads);
  if (pads > 1) voices[(low + 1 + Math.floor(Math.random() * (pads - 1))) % pads] = ting(ctx);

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
  // A drop: a tone that slides from one pitch to another, dying away slowly
  // enough for the slide to be heard.
  const drop = (pan, from, to, peak, rise, fall, room = 0.15) => {
    const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
    o.frequency.setValueAtTime(from, t);
    o.frequency.exponentialRampToValueAtTime(to, t + rise + fall);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + rise);
    g.gain.exponentialRampToValueAtTime(peak * 0.03, t + rise + fall);
    g.gain.linearRampToValueAtTime(0, t + rise + fall + 0.02);
    o.connect(g).connect(place(pan, room));
    o.start(t); o.stop(t + rise + fall + 0.03);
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

  // Pad number i sounding (0 is the lowest note), now or at a time to come.
  // A pad sounded again while it still rings is stilled first, as a string is
  // when it is plucked again; left to ring on, the two would add up.
  const ringing = [];
  const note = (i, pan, strength, at = ctx.currentTime) => {
    const s = ctx.createBufferSource(), g = ctx.createGain();
    const voice = voices[i % voices.length];
    s.buffer = voice.buffer;
    // Struck a shade sharp, settling at once: the bend of a pressed string.
    s.playbackRate.setValueAtTime(voice.rate * 1.004, at);
    s.playbackRate.exponentialRampToValueAtTime(voice.rate, at + 0.15);
    // It comes in over a few thousandths of a second, so there is no click.
    // It is silent from the outset too: a note set down ahead of time can
    // start a sample before its fade-in does.
    g.gain.value = 0;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.10 * strength * voice.gain, at + 0.008);
    s.connect(g).connect(place(pan, 0.5));
    s.start(at);
    // Of this note and the pad's last, the earlier is stilled as the later
    // begins. The last is usually the earlier, but not when it was set down
    // ahead of time and this one is played now.
    const mine = { s, g, at }, last = ringing[i];
    const [first, second] = !last || last.at <= at ? [last, mine] : [mine, last];
    if (first) {
      first.g.gain.setTargetAtTime(0, Math.max(second.at, first.at + 0.008), 0.03);
      first.s.stop(second.at + 0.3);
    }
    ringing[i] = second;
  };

  // The bass: one low note held under everything, moving at each bar to the
  // next of four. It is a plain tone with a few overtones, which are what a
  // small speaker lets through. It sounds all the time, turned right down
  // until its pad is pressed.
  const hum = ctx.createOscillator(), held = ctx.createGain();
  hum.setPeriodicWave(ctx.createPeriodicWave(new Float32Array(5), new Float32Array([0, 1, 0.45, 0.2, 0.08])));
  held.gain.value = 0;
  hum.connect(held).connect(out);
  hum.start();
  let line = null, bars = 0;  // the four notes it goes round, and how many bars it has played
  const hush = () => {
    line = null;
    // A stopped clock (the pond silenced) would hold a fade over until the sound came back.
    if (ctx.state === "running") held.gain.setTargetAtTime(0, ctx.currentTime, 0.25);
    else { held.gain.cancelScheduledValues(0); held.gain.value = 0; }
  };

  // The pulse. Steps go by at a steady rate whether or not anything is
  // playing, so pads started at different moments still keep time together.
  const stride = 60 / BPM / STEPS;
  const beats = [], last = [];
  let step = 0, due = 0;

  return {
    out,
    // The pointer going into the water: low and round, coming in slowly, with
    // a breath of dull noise under it. It fades slowly enough for its upward
    // slide to be heard, which is what makes it water and not a drum.
    splash(pan) {
      const hz = dice(225, 265);
      drop(pan, hz, hz * 1.4, 0.15, 0.014, 0.18);
      wash(pan, "lowpass", 420, 0.04, 0.015, 0.09);
    },
    // A fish mouthing at the surface.
    gulp(pan) { bubble(pan, dice(480, 760), 0.09); },
    note,
    // A press on pad i. It takes up a rhythm, a different one each time, and
    // sounds once straight away; or it stops, if it was keeping one. The bass
    // pad swells in on four of the scale's notes, in a new order each time.
    toggle(i, pan) {
      if (i === low) {
        if (line) return hush();
        line = SCALE.map((n) => [Math.random(), ROOT / 2 * 2 ** (n / 12)]).sort((a, b) => a[0] - b[0]).slice(0, 4).map((n) => n[1]);
        bars = 0;
        hum.frequency.setValueAtTime(line[0], ctx.currentTime);
        held.gain.setTargetAtTime(BASS, ctx.currentTime, 0.15);
      } else if (beats[i]) {
        beats[i] = null;
      } else {
        let r;
        do r = rhythm(); while (`${r.hits}/${r.steps}` === last[i]);
        last[i] = `${r.hits}/${r.steps}`;
        beats[i] = { ...r, pan };
        note(i, pan, 1);
      }
    },
    // Stop every pad. Notes already sounding ring out.
    reset() {
      beats.length = 0;
      if (line) hush();
    },
    // Called every frame: the odd drip, somewhere, and the next step of the
    // pulse, set down a little ahead of time so that it lands exactly.
    update(dt) {
      if (Math.random() < dt * DRIPS) bubble(dice(-0.8, 0.8), dice(600, 1500), dice(0.012, 0.035), 0.06);
      const now = ctx.currentTime;
      if (due < now) {
        // Steps that went by unplayed (the pond was silenced, or out of sight) are let go, not played late.
        const missed = Math.ceil((now - due) / stride);
        step += missed; due += missed * stride;
      }
      for (; due < now + 0.15; step++, due += stride) {
        // The bass slides to its next note on the first step of each bar.
        if (line && step % (STEPS * BAR) === 0) hum.frequency.setTargetAtTime(line[++bars % 4], due, 0.03);
        beats.forEach((b, i) => {
          if (b && ((step + b.turn) * b.hits) % b.steps < b.hits) note(i, b.pan, BEAT * dice(0.85, 1), due);
        });
      }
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
    splash(pan) { if (on) kit.splash(pan); },
    note(...args) { if (on) kit.note(...args); },
    press(i, pan) { if (on) kit.toggle(i, pan); },
    // Stop every pad. It works while silenced, and does not bring the sound in.
    reset() { if (kit) kit.reset(); },
  };
}
