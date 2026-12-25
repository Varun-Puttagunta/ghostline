// GHOSTLINE audio: everything is synthesised at runtime with the Web Audio API.
// createAudio() is safe before any user gesture and no method ever throws.
//
// Graph:
//   engine / air / tyres / surface / brakes -> cont --\
//   one-shots/echo ------------------------------------> sfxBus --\
//   music session -> duck -> raceDuck -> musicBus ----------------> master -> compressor
//                                                                   -> soft ceiling -> destination
// The continuous layers are a fixed node graph; update() only retargets AudioParams.

const MASTER_LEVEL = 0.8;
const SFX_LEVEL = 1;
const MUSIC_LEVEL = 0.5;
const MUSIC_RACING = 0.7;  // extra music trim while the engine is running
const TOP_SPEED = 93;      // m/s, DRS open
// Speed at the top of each of the 8 gears (only used when the caller sends no rpm/gear).
const GEAR_TOP = [19, 31, 42, 52, 61, 70, 80, TOP_SPEED];
const LOOKAHEAD = 0.15;   // seconds of music scheduled ahead
const TICK_MS = 30;
const STALE_MS = 300;     // continuous layers fade if update() stops arriving

const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0);
const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic per-day music recipe. */
function makeSong(seed) {
  const r = mulberry((seed ^ 0x9E3779B9) >>> 0);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const scale = pick([
    [0, 2, 3, 5, 7, 8, 10],  // aeolian
    [0, 2, 3, 5, 7, 9, 10],  // dorian
    [0, 1, 3, 5, 7, 8, 10],  // phrygian
  ]);
  return {
    bpm: 112 + Math.floor(r() * 13),
    root: 43 + Math.floor(r() * 7),   // G2..C#3
    scale,
    chords: pick([[0, 5, 2, 6], [0, 3, 5, 4], [0, 0, 5, 6], [0, 6, 5, 6], [0, 2, 3, 5]]),
    bass: pick([
      [1, 0, 1, 1, 0, 1, 1, 0],
      [1, 1, 1, 1, 1, 1, 1, 1],
      [1, 0, 1, 0, 1, 1, 0, 1],
      [1, 1, 0, 1, 1, 0, 1, 0],
    ]),
    arp: Array.from({ length: 16 }, (_, i) => (i % 4 === 0 || r() < 0.55 ? Math.floor(r() * 4) : -1)),
  };
}

export function createAudio() {
  let ctx = null;
  let dead = false;          // AudioContext unavailable or graph construction failed
  let sfxOn = true;
  let musicOn = true;
  let seed = 1;
  let song = makeSong(seed);
  let n = null;              // persistent nodes
  let timer = 0;
  let music = null;          // active music session
  let musicHalted = false;   // set by stopAll()
  let lastUpdate = 0;
  let contLive = false;
  let resumeAt = -1e9;
  let prevGear = 0;          // 0 = unknown
  let lastShift = -1e9;
  let lastShiftUp = null;
  const lastShot = new Map();
  const lastTarget = new Map();

  const hidden = () => typeof document !== 'undefined' && document.hidden;

  /** Smoothly retarget an AudioParam, skipping redundant automation events. */
  function to(param, value, tc = 0.05) {
    const prev = lastTarget.get(param);
    if (prev !== undefined && Math.abs(prev - value) <= 1e-4 * Math.max(1, Math.abs(value))) return;
    lastTarget.set(param, value);
    param.setTargetAtTime(value, ctx.currentTime, tc);
  }

  // ---------------------------------------------------------------- graph

  const gainNode = (value, dest) => {
    const g = ctx.createGain();
    g.gain.value = value;
    if (dest) g.connect(dest);
    return g;
  };
  const filterNode = (type, freq, q, dest) => {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    if (dest) f.connect(dest);
    return f;
  };
  const oscNode = (type, freq, dest) => {
    const o = ctx.createOscillator();
    if (typeof type === 'string') o.type = type;
    else o.setPeriodicWave(type);
    o.frequency.value = freq;
    if (dest) o.connect(dest);
    o.start();
    return o;
  };
  const loopNoise = (dest, offset, buffer = n.noise) => {
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.loop = true;
    s.connect(dest);
    s.start(0, offset);
    return s;
  };

  function ceilingCurve() {
    // Linear up to 0.7, then bends smoothly towards 0.97: a hard guarantee against clipping.
    const len = 2049;
    const c = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const x = (i / (len - 1)) * 2 - 1;
      const a = Math.abs(x);
      const y = a <= 0.7 ? a : 0.7 + 0.27 * Math.tanh((a - 0.7) / 0.27);
      c[i] = Math.sign(x) * y;
    }
    return c;
  }

  function build() {
    n = {};
    const shaper = ctx.createWaveShaper();
    shaper.curve = ceilingCurve();
    shaper.connect(ctx.destination);
    n.out = shaper;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12;
    comp.knee.value = 12;
    comp.ratio.value = 6;
    comp.attack.value = 0.004;
    comp.release.value = 0.22;
    // The node applies automatic make-up gain; trim it back.
    const trim = gainNode(0.75, shaper);
    comp.connect(trim);

    n.master = gainNode(MASTER_LEVEL, comp);
    n.sfxBus = gainNode(sfxOn ? SFX_LEVEL : 0, n.master);
    n.musicBus = gainNode(musicOn ? MUSIC_LEVEL : 0, n.master);
    n.raceDuck = gainNode(1, n.musicBus);
    n.duck = gainNode(1, n.raceDuck);
    n.cont = gainNode(0, n.sfxBus);

    // Shared noise buffer (2 s), created once.
    const len = Math.floor(ctx.sampleRate * 2);
    n.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = n.noise.getChannelData(0);
    const r = mulberry(1234);
    for (let i = 0; i < len; i++) d[i] = r() * 2 - 1;

    // Spectral echo used by the ghost sounds.
    n.echo = gainNode(1);
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.19;
    const damp = filterNode('lowpass', 2600, 0.5);
    const fb = gainNode(0.4);
    n.echo.connect(delay);
    delay.connect(damp);
    damp.connect(fb);
    fb.connect(delay);
    damp.connect(gainNode(0.6, n.sfxBus));

    buildEngine();
    buildAir();
    buildTyres();
    buildSurface();
    buildBrakes();
  }

  function driveCurve() {
    // Slightly asymmetric soft clipper: adds the even harmonics that make it rasp.
    const len = 2049;
    const c = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const x = (i / (len - 1)) * 2 - 1;
      c[i] = Math.tanh(2.6 * (x + 0.12)) - Math.tanh(2.6 * 0.12);
    }
    return c;
  }

  /** Sparse random pops: the overrun crackle, looped. */
  function popBuffer() {
    const rate = ctx.sampleRate;
    const buf = ctx.createBuffer(1, Math.floor(rate * 2), rate);
    const d = buf.getChannelData(0);
    const r = mulberry(99);
    for (let at = 0.01; at < 1.98; at += 0.012 + r() * r() * 0.11) {
      const start = Math.floor(at * rate);
      const amp = 0.3 + 0.7 * r();
      const decay = rate * (0.0012 + r() * 0.004);
      for (let i = 0; i < decay * 5 && start + i < d.length; i++) {
        d[start + i] += amp * Math.exp(-i / decay) * (r() * 2 - 1);
      }
    }
    return buf;
  }

  function buildEngine() {
    const e = {};
    const count = 24;
    const real = new Float32Array(count);
    const imag = new Float32Array(count);
    // Saw-like stack with the 2nd, 3rd and 6th partials pushed up.
    for (let k = 1; k < count; k++) imag[k] = (1 / Math.pow(k, 0.85)) * (k === 2 || k === 3 || k === 6 ? 1.5 : 1);
    const wave = ctx.createPeriodicWave(real, imag);

    e.level = gainNode(0, n.cont);                 // throttle / speed loudness
    e.cut = gainNode(1, e.level);                  // gear-change torque cut (scheduled, never via to())
    e.lp = filterNode('lowpass', 1800, 0.8, e.cut); // brightness follows throttle
    const hp = filterNode('highpass', 110, 0.6, e.lp);

    const shaper = ctx.createWaveShaper();
    shaper.curve = driveCurve();
    shaper.oversample = '2x';
    shaper.connect(gainNode(0.42, hp));            // body
    e.f1 = filterNode('bandpass', 950, 2.2);       // exhaust formant
    e.f2 = filterNode('bandpass', 2300, 3.2);      // bark: what a phone speaker reproduces best
    shaper.connect(e.f1);
    shaper.connect(e.f2);
    e.f1.connect(gainNode(0.75, hp));
    e.f2.connect(gainNode(0.6, hp));

    const drive = gainNode(0.6, shaper);
    e.a = oscNode(wave, 130, gainNode(0.4, drive));
    e.b = oscNode(wave, 130, gainNode(0.3, drive));
    e.half = oscNode('sawtooth', 65, gainNode(0.22, drive));   // half order: V-engine growl
    e.top = oscNode('square', 260, gainNode(0.08, drive));     // octave scream
    e.a.detune.value = -7;
    e.b.detune.value = 9;
    // Roughness: a fast wobble on the pitch so it never sounds like a test tone.
    const jitter = gainNode(14);
    loopNoise(filterNode('lowpass', 45, 0.7, gainNode(9, jitter)), 0.7);
    for (const o of [e.a, e.b, e.half, e.top]) jitter.connect(o.detune);
    // Rev-match blip, in cents, summed into every engine oscillator.
    if (ctx.createConstantSource) {
      e.blip = ctx.createConstantSource();
      e.blip.offset.value = 0;
      for (const o of [e.a, e.b, e.half, e.top]) e.blip.connect(o.detune);
      e.blip.start();
    }

    // Turbo / hybrid whine.
    e.whineGain = gainNode(0, n.cont);
    e.whine = oscNode('sine', 900, e.whineGain);
    e.whine2 = oscNode('sine', 1356, gainNode(0.4, e.whineGain));

    // Overrun crackle.
    e.popGain = gainNode(0, n.cont);
    const popBp = filterNode('bandpass', 1100, 0.8, e.popGain);
    filterNode('lowpass', 320, 0.7, e.popGain);
    const popSrc = gainNode(1);
    popSrc.connect(popBp);
    e.pops = loopNoise(popSrc, 0, popBuffer());
    n.engine = e;
  }

  function buildAir() {
    const a = {};
    a.gain = gainNode(0, n.cont);
    a.lp = filterNode('lowpass', 900, 0.5, a.gain);
    loopNoise(filterNode('highpass', 220, 0.5, a.lp), 0.2);
    a.roadGain = gainNode(0, n.cont);
    loopNoise(filterNode('lowpass', 190, 0.7, a.roadGain), 1.1);
    // DRS: a narrow airy band that appears when the wing opens.
    a.drsGain = gainNode(0, n.cont);
    a.drsBp = filterNode('bandpass', 3200, 2.4, a.drsGain);
    loopNoise(a.drsBp, 0.55);
    n.air = a;
  }

  function buildTyres() {
    const t = {};
    const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (panner) panner.connect(n.cont);
    t.pan = panner ? panner.pan : null;
    const dest = panner || n.cont;

    // Scrub: broad hiss that follows slip angle.
    t.scrubGain = gainNode(0, dest);
    t.scrubBp = filterNode('bandpass', 800, 1.3, t.scrubGain);
    loopNoise(t.scrubBp, 0.45);

    // Rear slide: the singing screech, with flutter so it never sits still.
    t.gain = gainNode(0, dest);
    const flutter = gainNode(1, t.gain);
    t.bp1 = filterNode('bandpass', 1300, 8, flutter);
    t.bp2 = filterNode('bandpass', 2150, 11, flutter);
    const src = gainNode(1);
    src.connect(t.bp1);
    src.connect(t.bp2);
    loopNoise(src, 0.9);
    const l1 = gainNode(150);
    oscNode('sine', 9.3, l1);
    l1.connect(t.bp1.frequency);
    l1.connect(t.bp2.frequency);
    const l2 = gainNode(0.22);
    oscNode('triangle', 23, l2);
    l2.connect(flutter.gain);

    // Front lock-up: a harsher, pitched squeal plus grit.
    t.lockGain = gainNode(0, n.cont);
    const stutter = gainNode(0.75, t.lockGain);
    const lockLp = filterNode('lowpass', 3400, 0.7, stutter);
    t.lock1 = oscNode('sawtooth', 1020, gainNode(0.2, lockLp));
    t.lock2 = oscNode('sawtooth', 1083, gainNode(0.16, lockLp));
    loopNoise(filterNode('bandpass', 1750, 5, gainNode(1.4, stutter)), 1.7);
    const l3 = gainNode(38);
    oscNode('sine', 13, l3);
    l3.connect(t.lock1.frequency);
    l3.connect(t.lock2.frequency);
    const l4 = gainNode(0.25);
    oscNode('square', 31, l4);
    l4.connect(stutter.gain);
    n.tyres = t;
  }

  function buildSurface() {
    // Kerb: low thumps at the rate the car crosses the kerb teeth.
    const k = {};
    k.gain = gainNode(0, n.cont);
    const am = gainNode(0.5, k.gain);
    k.thud = oscNode('triangle', 92, gainNode(0.75, am));
    const knock = filterNode('bandpass', 430, 1.4, gainNode(0.9, am));
    loopNoise(filterNode('lowpass', 700, 0.7, am), 0.15);
    loopNoise(knock, 1.25);
    const depth = gainNode(0.5);
    k.rate = oscNode('square', 20, depth);
    depth.connect(am.gain);
    n.kerb = k;

    // Run-off: grass / gravel rumble and hiss, chopped irregularly.
    const g = {};
    g.gain = gainNode(0, n.cont);
    const chop = gainNode(0.7, g.gain);
    const low = filterNode('lowpass', 300, 0.8, chop);
    const mid = filterNode('bandpass', 750, 1.1, gainNode(0.7, chop));
    const hiss = filterNode('highpass', 2800, 0.6, gainNode(0.2, chop));
    const s = gainNode(1);
    s.connect(low);
    s.connect(mid);
    s.connect(hiss);
    loopNoise(s, 1.4);
    loopNoise(filterNode('lowpass', 32, 0.7, gainNode(13, chop.gain)), 0.33);
    n.gravel = g;
  }

  function buildBrakes() {
    const b = {};
    b.gain = gainNode(0, n.cont);
    b.bp = filterNode('bandpass', 4200, 2.5, b.gain);
    loopNoise(b.bp, 0.8);
    b.whistle = oscNode('sine', 2900, gainNode(0.1, b.gain));
    n.brakes = b;
  }

  // ---------------------------------------------------------------- one-shot voices

  function envelope(t, peak, attack, dur, dest) {
    const g = ctx.createGain();
    g.gain.value = 0;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(Math.max(peak * 0.001, 1e-5), t + dur);
    g.gain.linearRampToValueAtTime(0, t + dur + 0.02);
    g.connect(dest);
    return g;
  }

  function tone({ t, f, f2, type = 'sine', g = 0.2, a = 0.004, dur = 0.2, dest = n.sfxBus, echo = 0,
                  vib = 0, vibRate = 7, glide }) {
    const env = envelope(t, g, a, dur, dest);
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + (glide || dur));
    o.connect(env);
    const extra = [env];
    let lfo = null;
    if (vib) {
      lfo = ctx.createOscillator();
      lfo.frequency.value = vibRate;
      const depth = gainNode(vib);
      lfo.connect(depth);
      depth.connect(o.frequency);
      lfo.start(t);
      lfo.stop(t + dur + 0.05);
      extra.push(lfo, depth);
    }
    if (echo) {
      const send = gainNode(echo, n.echo);
      env.connect(send);
      extra.push(send);
    }
    o.onended = () => { o.disconnect(); for (const x of extra) x.disconnect(); };
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  function noise({ t, f, f2, type = 'bandpass', q = 1, g = 0.2, a = 0.003, dur = 0.2, dest = n.sfxBus, echo = 0 }) {
    const env = envelope(t, g, a, dur, dest);
    const flt = filterNode(type, f, q, env);
    flt.frequency.setValueAtTime(f, t);
    if (f2) flt.frequency.exponentialRampToValueAtTime(f2, t + dur);
    const s = ctx.createBufferSource();
    s.buffer = n.noise;
    s.loop = true;
    s.connect(flt);
    let send = null;
    if (echo) {
      send = gainNode(echo, n.echo);
      env.connect(send);
    }
    s.onended = () => { s.disconnect(); flt.disconnect(); env.disconnect(); if (send) send.disconnect(); };
    s.start(t, Math.random() * 1.8);
    s.stop(t + dur + 0.05);
  }

  function duck(amount, seconds) {
    const p = n.duck.gain;
    const t = ctx.currentTime;
    p.cancelScheduledValues(t);
    p.setTargetAtTime(amount, t, 0.02);
    p.setTargetAtTime(1, t + seconds, 0.25);
  }

  /** Gear change: torque cut on the way up, throttle blip on the way down. */
  function shiftFx(up) {
    const e = n.engine;
    const t = ctx.currentTime;
    const now = nowMs();
    if (up === lastShiftUp && now - lastShift < 90) return;   // event + gear detection: once
    lastShift = now;
    lastShiftUp = up;
    const cut = e.cut.gain;
    cut.cancelScheduledValues(t);
    if (up) {
      cut.setTargetAtTime(0.08, t, 0.004);
      cut.setTargetAtTime(1, t + 0.048, 0.008);
      noise({ t: t + 0.045, type: 'lowpass', f: 2600, f2: 500, g: 0.2, a: 0.002, dur: 0.07 });
      tone({ t: t + 0.045, f: 190, f2: 80, g: 0.13, a: 0.002, dur: 0.06 });
    } else {
      cut.setTargetAtTime(1.35, t, 0.008);
      cut.setTargetAtTime(1, t + 0.08, 0.035);
      if (e.blip) {
        const p = e.blip.offset;
        p.cancelScheduledValues(t);
        p.setTargetAtTime(300, t, 0.012);
        p.setTargetAtTime(0, t + 0.055, 0.04);
      }
      noise({ t: t + 0.07, f: 900, q: 1.4, g: 0.12, a: 0.002, dur: 0.05 });
    }
  }

  const shots = {
    count(t) {
      // One start light coming on.
      tone({ t, f: 523.3, g: 0.27, dur: 0.2 });
      tone({ t, f: 1046.5, type: 'triangle', g: 0.09, dur: 0.14 });
    },
    go(t) {
      // Lights out.
      tone({ t, f: 1046.5, g: 0.27, dur: 0.7, echo: 0.3 });
      tone({ t, f: 2093, type: 'triangle', g: 0.11, dur: 0.55 });
      tone({ t, f: 523.3, type: 'triangle', g: 0.15, dur: 0.5 });
      noise({ t, f: 600, f2: 5000, g: 0.12, a: 0.05, dur: 0.4 });
    },
    drs(t) {
      tone({ t, f: 1760, type: 'square', g: 0.055, a: 0.002, dur: 0.05 });
      tone({ t: t + 0.065, f: 2349, f2: 2637, type: 'square', g: 0.055, a: 0.002, dur: 0.08 });
      noise({ t: t + 0.03, f: 1800, f2: 5200, q: 2, g: 0.07, a: 0.08, dur: 0.3 });
    },
    lock(t) {
      noise({ t, f: 1900, f2: 1400, q: 7, g: 0.42, a: 0.006, dur: 0.17 });
      tone({ t, f: 1150, f2: 880, type: 'sawtooth', g: 0.07, a: 0.006, dur: 0.15 });
    },
    shift(t, d) {
      if (d && typeof d.up === 'boolean') shiftFx(d.up);
    },
    cp(t, d) {
      if (d && d.ahead === true) {
        tone({ t, f: 1318.5, g: 0.23, dur: 0.14, echo: 0.3 });
        tone({ t: t + 0.07, f: 1975.5, g: 0.23, dur: 0.3, echo: 0.4 });
        tone({ t: t + 0.07, f: 3951, g: 0.035, dur: 0.18 });
      } else if (d && d.ahead === false) {
        tone({ t, f: 587.3, type: 'triangle', g: 0.27, dur: 0.14 });
        tone({ t: t + 0.08, f: 466.2, type: 'triangle', g: 0.25, dur: 0.24 });
      } else {
        tone({ t, f: 987.8, g: 0.26, dur: 0.22, echo: 0.25 });
      }
    },
    finish(t) {
      duck(0.4, 0.8);
      [523.3, 784, 1046.5].forEach((f, i) => {
        tone({ t: t + i * 0.06, f, type: 'triangle', g: 0.17, dur: 0.75 - i * 0.06, echo: 0.3 });
      });
      tone({ t, f: 130.8, f2: 98, g: 0.25, dur: 0.4 });
      noise({ t, f: 5000, f2: 500, g: 0.14, dur: 0.55 });
    },
    pb(t) {
      duck(0.3, 1.0);
      // Starts a beat late so it can follow 'finish' or 'busted' fired on the same frame.
      [659.3, 830.6, 987.8, 1318.5].forEach((f, i) => {
        const s = t + 0.25 + i * 0.085;
        const dur = i === 3 ? 0.6 : 0.2;
        tone({ t: s, f, type: 'triangle', g: 0.29, dur, echo: 0.3 });
        tone({ t: s, f: f * 2, g: 0.05, dur: dur * 0.7 });
      });
    },
    busted(t) {
      duck(0.15, 1.3);
      // 1. breath sucked backwards
      noise({ t, f: 400, f2: 3600, q: 3, g: 0.3, a: 0.2, dur: 0.24, echo: 0.4 });
      tone({ t, f: 220, f2: 587.3, g: 0.14, a: 0.2, dur: 0.24 });
      // 2. the strike
      const h = t + 0.22;
      tone({ t: h, f: 150, f2: 55, g: 0.4, dur: 0.4 });
      noise({ t: h, type: 'highpass', f: 2500, g: 0.12, dur: 0.12, echo: 0.5 });
      // 3. open, hopeful chord with glassy inharmonic partials
      [293.7, 440, 659.3, 740].forEach((f, i) => {
        tone({ t: h + i * 0.018, f, type: 'triangle', g: 0.12, dur: 0.8, echo: 0.35 });
        tone({ t: h + i * 0.018, f: f * 2.756, g: 0.028, dur: 0.45, echo: 0.5 });
      });
      // 4. the ghost's wail, rising an octave as it lets go
      tone({ t: h + 0.04, f: 587.3, f2: 1174.7, glide: 0.45, g: 0.13, a: 0.12, dur: 0.8, vib: 14,
             vibRate: 6.5, echo: 0.6 });
      tone({ t: h + 0.04, f: 593, f2: 1186, glide: 0.45, g: 0.06, a: 0.15, dur: 0.8, vib: 18,
             vibRate: 5.2, echo: 0.6 });
      // 5. sparks falling away
      [2349, 1760, 1480].forEach((f, i) => {
        tone({ t: h + 0.34 + i * 0.09, f, g: 0.055, dur: 0.18, echo: 0.7 });
      });
    },
    newTarget(t) {
      [220, 223.5, 329.6, 493.9].forEach((f, i) => {
        tone({ t: t + i * 0.03, f, f2: f * 1.03, g: 0.085, a: 0.42, dur: 0.95, vib: 3, vibRate: 4 + i, echo: 0.45 });
      });
      noise({ t, f: 900, f2: 2800, q: 6, g: 0.14, a: 0.5, dur: 0.9, echo: 0.5 });
    },
    wreck(t) {
      duck(0.3, 0.6);
      const cut = n.engine.cut.gain;   // the engine dies under the impact
      cut.cancelScheduledValues(ctx.currentTime);
      cut.setTargetAtTime(0.12, ctx.currentTime, 0.02);
      cut.setTargetAtTime(1, ctx.currentTime + 0.8, 0.15);
      noise({ t, type: 'lowpass', f: 7000, f2: 250, q: 0.7, g: 0.75, a: 0.002, dur: 0.6 });
      noise({ t, f: 2100, q: 2, g: 0.38, dur: 0.14 });
      noise({ t: t + 0.09, f: 3400, f2: 1500, q: 5, g: 0.24, dur: 0.22, echo: 0.3 });   // carbon shards
      noise({ t: t + 0.21, f: 5200, f2: 2600, q: 6, g: 0.14, dur: 0.16, echo: 0.4 });
      tone({ t, f: 140, f2: 34, g: 0.6, a: 0.002, dur: 0.42 });
      tone({ t, f: 330, f2: 52, type: 'sawtooth', g: 0.16, dur: 0.5 });
      tone({ t, f: 611, f2: 420, type: 'square', g: 0.07, dur: 0.18 });
    },
    scrape(t, d) {
      const k = clamp01(num(d && d.sp, 20) / 40);
      const dur = 0.11 + 0.14 * k;
      noise({ t, f: 2300 + 900 * Math.random(), f2: 1500, q: 2.5, g: 0.2 + 0.45 * k, dur });
      tone({ t, f: 190 + 60 * Math.random(), f2: 120, type: 'sawtooth', g: 0.05 + 0.11 * k, dur });
      tone({ t, f: 1730 + 200 * Math.random(), type: 'square', g: 0.012 + 0.025 * k, dur: dur * 0.6 });
    },
    offtrack(t) {
      tone({ t, f: 130, f2: 60, g: 0.3, dur: 0.16 });
      noise({ t, type: 'lowpass', f: 1100, f2: 300, g: 0.3, dur: 0.22 });
    },
    ui(t) {
      tone({ t, f: 880, f2: 660, g: 0.13, a: 0.002, dur: 0.05 });
    },
  };

  // ---------------------------------------------------------------- music

  function startMusic() {
    if (music || !ctx || !n) return;
    const s = {};
    s.gain = gainNode(0, n.duck);
    s.gain.gain.setTargetAtTime(1, ctx.currentTime, 0.4);
    s.bassLp = filterNode('lowpass', 620, 4, s.gain);
    s.padLp = filterNode('lowpass', 1100, 0.6, s.gain);
    s.arp = gainNode(1, s.gain);
    s.delay = ctx.createDelay(1);
    s.fb = gainNode(0.34);
    s.wet = gainNode(0.45, s.gain);
    s.arp.connect(s.delay);
    s.delay.connect(s.fb);
    s.fb.connect(s.delay);
    s.delay.connect(s.wet);
    s.song = song;
    s.delay.delayTime.value = (60 / s.song.bpm) * 0.75;
    s.step = 0;
    s.next = ctx.currentTime + 0.08;
    music = s;
  }

  function stopMusic() {
    const s = music;
    if (!s) return;
    music = null;
    const t = ctx.currentTime;
    s.gain.gain.cancelScheduledValues(t);
    s.gain.gain.setTargetAtTime(0, t, 0.03);
    setTimeout(() => {
      try {
        for (const x of [s.gain, s.bassLp, s.padLp, s.arp, s.delay, s.fb, s.wet]) x.disconnect();
      } catch { /* already gone */ }
    }, 400);
  }

  const degreeMidi = (sg, degree) => {
    const len = sg.scale.length;
    return sg.root + sg.scale[((degree % len) + len) % len] + 12 * Math.floor(degree / len);
  };

  function scheduleStep(s, t) {
    const i = s.step % 16;
    const bar = Math.floor(s.step / 16);
    if (i === 0 && s.song !== song) {
      s.song = song;
      s.delay.delayTime.setTargetAtTime((60 / song.bpm) * 0.75, t, 0.1);
    }
    const sg = s.song;
    const sixteenth = 15 / sg.bpm;
    const chord = sg.chords[bar % sg.chords.length];
    const section = Math.floor(bar / 8) % 4;   // 32-bar arc keeps it from grating

    if (i === 0) {
      const barLen = sixteenth * 16;
      for (const [k, deg] of [chord, chord + 2, chord + 4].entries()) {
        const f = midiHz(degreeMidi(sg, deg) + 12);
        tone({ t, f: f * (1 + (k - 1) * 0.003), type: k === 0 ? 'sawtooth' : 'triangle',
               g: k === 0 ? 0.028 : 0.042, a: barLen * 0.35, dur: barLen * 1.05, dest: s.padLp });
      }
      s.bassLp.frequency.setTargetAtTime(section === 2 ? 950 : 560, t, 0.8);
    }
    if (i % 2 === 0 && sg.bass[i / 2]) {
      const f = midiHz(degreeMidi(sg, chord) - (i === 14 ? -12 : 0));
      tone({ t, f, type: 'sawtooth', g: i % 8 === 0 ? 0.13 : 0.095, a: 0.006, dur: sixteenth * 1.8, dest: s.bassLp });
    }
    const a = sg.arp[i];
    if (a >= 0 && section !== 0) {
      const deg = chord + [0, 2, 4, 7][a];
      const f = midiHz(degreeMidi(sg, deg) + (section === 3 ? 36 : 24));
      tone({ t, f, type: 'triangle', g: i % 4 === 0 ? 0.06 : 0.04, a: 0.004, dur: sixteenth * 1.4, dest: s.arp });
    }
    if (i === 0 || i === 8 || (section >= 2 && (i === 4 || i === 12))) {
      tone({ t, f: 120, f2: 45, g: 0.17, a: 0.003, dur: 0.2, dest: s.gain });
    }
    if (i % 4 === 2) noise({ t, type: 'highpass', f: 7500, g: 0.03, dur: 0.05, dest: s.gain });
  }

  function syncMusic() {
    if (!ctx || !n) return;
    if (musicOn && !musicHalted && !hidden()) startMusic();
    else stopMusic();
  }

  function tick() {
    try {
      if (!ctx || ctx.state !== 'running') return;
      if (contLive && nowMs() - lastUpdate > STALE_MS) {
        silence(0.08);
      }
      const s = music;
      if (!s) return;
      const sixteenth = 15 / s.song.bpm;
      // After a stall, skip ahead rather than firing a burst of late notes.
      if (s.next < ctx.currentTime - 0.05) s.next = ctx.currentTime + 0.05;
      while (s.next < ctx.currentTime + LOOKAHEAD) {
        scheduleStep(s, s.next);
        s.next += sixteenth;
        s.step++;
      }
    } catch { /* never let audio break the game */ }
  }

  // ---------------------------------------------------------------- lifecycle

  /** Fade out every continuous layer and forget the gear. */
  function silence(tc) {
    contLive = false;
    prevGear = 0;
    to(n.cont.gain, 0, tc);
    to(n.raceDuck.gain, 1, 0.3);
  }

  const quiet = (p) => { if (p && typeof p.catch === 'function') p.catch(() => {}); };

  function resume() {
    if (!ctx || hidden() || ctx.state === 'running' || ctx.state === 'closed') return;
    resumeAt = nowMs();
    quiet(ctx.resume());
  }

  function watchPage() {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      try {
        if (!ctx) return;
        if (document.hidden) {
          silence(0.01);
          stopMusic();
          quiet(ctx.suspend());
        } else {
          resume();
          syncMusic();
        }
      } catch { /* ignore */ }
    });
    // iOS can drop into 'interrupted' (calls, Siri, app switch); any later gesture revives it.
    for (const type of ['pointerdown', 'pointerup', 'touchend', 'keydown']) {
      document.addEventListener(type, () => { try { resume(); } catch { /* ignore */ } }, { capture: true, passive: true });
    }
  }

  function unlock() {
    if (dead) return;
    if (!ctx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) { dead = true; return; }
      try {
        ctx = new AC({ latencyHint: 'interactive' });
      } catch {
        try { ctx = new AC(); } catch { dead = true; return; }
      }
      try {
        build();
      } catch {
        dead = true;
        try { quiet(ctx.close()); } catch { /* ignore */ }
        ctx = null;
        return;
      }
      watchPage();
      timer = setInterval(tick, TICK_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    resume();
    // A silent buffer started inside the gesture is what actually opens audio on old iOS.
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    s.connect(ctx.destination);
    s.start(0);
    musicHalted = false;
    syncMusic();
  }

  function setEnabled(sfx, mus) {
    sfxOn = !!sfx;
    musicOn = !!mus;
    musicHalted = false;
    if (!ctx) return;
    to(n.sfxBus.gain, sfxOn ? SFX_LEVEL : 0, 0.03);
    to(n.musicBus.gain, musicOn ? MUSIC_LEVEL : 0, 0.03);
    syncMusic();
  }

  function derivedDrive(speed) {
    let g = 0;
    while (g < 7 && speed >= GEAR_TOP[g]) g++;
    const lo = g ? GEAR_TOP[g - 1] : 0;
    const k = clamp01((speed - lo) / (GEAR_TOP[g] - lo));
    return { gear: g + 1, rpm: g ? 0.48 + 0.52 * k : k };
  }

  function update(state) {
    if (!ctx || !n || !state) return;
    lastUpdate = nowMs();
    const active = !!state.active;
    if (active && musicHalted) { musicHalted = false; syncMusic(); }
    if (!active || !sfxOn || ctx.state !== 'running') {
      if (contLive) silence(0.08);
      return;
    }
    if (!contLive) {
      contLive = true;
      to(n.cont.gain, 1, 0.05);
      to(n.raceDuck.gain, MUSIC_RACING, 0.3);
    }

    const speed = Math.max(0, Math.min(TOP_SPEED + 7, Math.abs(num(state.speed))));
    const v = clamp01(speed / TOP_SPEED);
    const braking = !!state.braking;
    const throttle = clamp01(num(state.throttle, braking ? 0 : 1));
    const guess = derivedDrive(speed);
    const rpm = clamp01(num(state.rpm, guess.rpm));
    const known = Number.isFinite(state.gear) || !Number.isFinite(state.rpm);
    const gear = known ? Math.max(1, Math.min(8, Math.round(num(state.gear, guess.gear)))) : 0;
    if (gear && prevGear && gear !== prevGear) shiftFx(gear > prevGear);
    prevGear = gear;

    // Engine
    const e = n.engine;
    const f = 130 + 290 * rpm;
    to(e.a.frequency, f, 0.012);
    to(e.b.frequency, f, 0.014);
    to(e.half.frequency, f * 0.5, 0.012);
    to(e.top.frequency, f * 2, 0.012);
    to(e.f1.frequency, 760 + 520 * rpm, 0.04);
    to(e.f2.frequency, 1900 + 1100 * rpm, 0.04);
    to(e.lp.frequency, 850 + 500 * rpm + throttle * (1500 + 2300 * rpm), 0.035);
    // Quieter at the very top of the range so long straights don't tire the ear.
    to(e.level.gain, (0.245 + 0.075 * rpm - 0.03 * v * v) * (0.45 + 0.55 * throttle), 0.03);

    // Turbo spools up and down more slowly than the engine.
    const spool = 0.35 * v + 0.65 * v * throttle;
    to(e.whine.frequency, 700 + 2100 * spool, 0.18);
    to(e.whine2.frequency, (700 + 2100 * spool) * 1.507, 0.18);
    to(e.whineGain.gain, 0.02 * spool * spool + 0.003 * v, 0.2);

    const overrun = clamp01((0.35 - throttle) / 0.35) * clamp01((speed - 15) / 25) * clamp01(rpm * 1.6);
    to(e.popGain.gain, 0.42 * overrun, overrun > 0 ? 0.04 : 0.015);
    to(e.pops.playbackRate, 0.8 + 0.7 * rpm, 0.1);

    // Air and road
    const drs = !!state.drs;
    const a = n.air;
    to(a.gain.gain, 0.15 * v * v * (drs ? 1.2 : 1), 0.12);
    to(a.lp.frequency, 500 + 2600 * v + (drs ? 1500 : 0), 0.15);
    to(a.roadGain.gain, 0.16 * v, 0.1);
    to(a.drsGain.gain, drs ? 0.11 * v : 0, drs ? 0.08 : 0.05);
    to(a.drsBp.frequency, drs ? 3600 : 2200, 0.25);

    // Tyres
    const surface = num(state.surface);
    const tarmac = surface !== 1;
    const slip = num(state.slip);
    const mag = Math.abs(slip);
    const moving = clamp01((speed - 4) / 14);
    const drifting = !!state.drifting;
    const scrub = tarmac ? moving * clamp01((mag - 0.015) / 0.16) : 0;
    const slide = tarmac ? moving * Math.min(1, clamp01((mag - 0.08) / 0.3) * 0.8 + (drifting ? 0.35 : 0)) : 0;
    const lock = state.lock && tarmac ? clamp01((speed - 6) / 14) : 0;
    const t = n.tyres;
    to(t.scrubGain.gain, 0.2 * scrub, 0.05);
    to(t.scrubBp.frequency, 650 + 500 * v + 250 * scrub, 0.07);
    to(t.gain.gain, 0.42 * slide * (drifting ? 1 : 0.65), 0.04);
    to(t.bp1.frequency, 1100 + 400 * slide + 300 * v, 0.06);
    to(t.bp2.frequency, 1950 + 500 * slide + 300 * v, 0.09);
    to(t.lockGain.gain, 0.2 * lock, lock > 0 ? 0.012 : 0.04);
    if (lock) {
      to(t.lock1.frequency, 880 + 260 * v, 0.08);
      to(t.lock2.frequency, (880 + 260 * v) * 1.062, 0.08);
    }
    if (t.pan) to(t.pan, -Math.sign(slip) * 0.35 * clamp01(mag / 0.3), 0.12);

    // Surfaces
    const roll = clamp01(speed / 20);
    to(n.kerb.gain.gain, surface === 2 ? 0.27 * roll : 0, surface === 2 ? 0.012 : 0.04);
    to(n.kerb.rate.frequency, Math.max(7, Math.min(42, speed / 2)), 0.05);
    to(n.gravel.gain.gain, surface === 1 ? 0.45 * roll : 0, 0.05);

    // Brakes
    const bite = braking ? clamp01((speed - 12) / 45) : 0;
    const b = n.brakes;
    to(b.gain.gain, 0.1 * bite, bite > 0 ? 0.035 : 0.05);
    to(b.bp.frequency, 3000 + 2200 * v, 0.08);
    to(b.whistle.frequency, 2000 + 1500 * v, 0.08);
  }

  function event(name, data) {
    if (!ctx || !n || !Object.prototype.hasOwnProperty.call(shots, name)) return;
    if ((name === 'count' || name === 'go' || name === 'ui') && musicHalted) {
      musicHalted = false;
      syncMusic();
    }
    if (!sfxOn || hidden()) return;
    const now = nowMs();
    // Don't queue sounds on a frozen context (they would all burst out on resume).
    if (ctx.state !== 'running' && now - resumeAt > 500) return;
    if (name !== 'shift') {   // shiftFx does its own de-duplication
      const gap = name === 'scrape' ? 90 : name === 'lock' || name === 'drs' ? 180 : 40;
      if (now - (lastShot.get(name) ?? -1e9) < gap) return;
      lastShot.set(name, now);
    }
    shots[name](ctx.currentTime + 0.005, data);
  }

  function stopAll() {
    musicHalted = true;
    prevGear = 0;
    if (!ctx || !n) return;
    silence(0.02);
    stopMusic();
  }

  function setSeed(value) {
    const v = num(Number(value), 1) >>> 0;
    if (v === seed) return;
    seed = v;
    song = makeSong(seed);
  }

  // ---------------------------------------------------------------- debug

  let meters = null;
  /** Peak |sample| over the analyser window (~0.7 s): at the output, or ('pre') at the master input. */
  function debugPeak(where) {
    if (!ctx || !n) return 0;
    if (!meters) {
      meters = {};
      for (const [k, node] of [['out', n.out], ['pre', n.master]]) {
        const an = ctx.createAnalyser();
        an.fftSize = 32768;
        node.connect(an);
        meters[k] = { an, buf: new Float32Array(an.fftSize) };
      }
    }
    const m = meters[where === 'pre' ? 'pre' : 'out'];
    m.an.getFloatTimeDomainData(m.buf);
    let peak = 0;
    for (let i = 0; i < m.buf.length; i++) {
      const a = Math.abs(m.buf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }

  const safe = (fn, fallback) => (...args) => {
    try { return fn(...args); } catch (err) {
      if (globalThis.__GL_AUDIO_DEBUG) console.error(err);
      return fallback;
    }
  };

  return {
    unlock: safe(unlock),
    setEnabled: safe(setEnabled),
    update: safe(update),
    event: safe(event),
    stopAll: safe(stopAll),
    setSeed: safe(setSeed),
    _debugPeak: safe(debugPeak, 0),
    _debugState: safe(() => ({ state: ctx ? ctx.state : 'none', music: !!music, step: music ? music.step : 0 })),
  };
}
