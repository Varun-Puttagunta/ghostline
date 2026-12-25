// GHOSTLINE audio: everything is synthesised at runtime with the Web Audio API.
// createAudio() is safe before any user gesture and no method ever throws.
//
// Graph:
//   layers -> cont --\
//   one-shots/echo ---> sfxBus --\
//   music session -> duck -> musicBus -> master -> compressor -> soft ceiling -> destination

const MASTER_LEVEL = 0.8;
const SFX_LEVEL = 1;
const MUSIC_LEVEL = 0.6;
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
  let prevTier = 0;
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
  const loopNoise = (dest, offset) => {
    const s = ctx.createBufferSource();
    s.buffer = n.noise;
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
    n.duck = gainNode(1, n.musicBus);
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
    buildTyres();
    buildCharge();
  }

  function buildEngine() {
    const real = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const imag = new Float32Array([0, 1, 0.55, 0.38, 0.22, 0.16, 0.09, 0.05, 0.035]);
    const wave = ctx.createPeriodicWave(real, imag);

    const e = {};
    e.gain = gainNode(0, n.cont);
    e.lp = filterNode('lowpass', 500, 1.4, e.gain);
    const mix = gainNode(0.5, e.lp);
    e.a = oscNode(wave, 85, mix);
    e.b = oscNode(wave, 85, mix);
    e.a.detune.value = -8;
    e.b.detune.value = 9;
    e.subGain = gainNode(0.45, e.gain);
    e.sub = oscNode('sine', 42.5, e.subGain);
    // Turbine whine, well inside phone-speaker range.
    e.whineGain = gainNode(0, n.cont);
    e.whine = oscNode('sine', 500, e.whineGain);

    // Boost: airy whoosh plus a bright overtone pair.
    e.boost = gainNode(0, n.cont);
    e.boostBp = filterNode('bandpass', 2200, 0.9, e.boost);
    loopNoise(e.boostBp, 0.3);
    const over = gainNode(0.16, e.boost);
    e.o1 = oscNode('triangle', 600, over);
    e.o2 = oscNode('sine', 902, over);
    n.engine = e;
  }

  function buildTyres() {
    const t = {};
    const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (panner) panner.connect(n.cont);
    t.pan = panner ? panner.pan : null;
    t.gain = gainNode(0, panner || n.cont);
    // Flutter so the screech never sits still.
    const flutter = gainNode(1, t.gain);
    t.bp1 = filterNode('bandpass', 1500, 7, flutter);
    t.bp2 = filterNode('bandpass', 2450, 11, flutter);
    const src = gainNode(1);
    src.connect(t.bp1);
    src.connect(t.bp2);
    loopNoise(src, 0.9);
    const l1 = gainNode(170);
    oscNode('sine', 9.3, l1);
    l1.connect(t.bp1.frequency);
    l1.connect(t.bp2.frequency);
    const l2 = gainNode(0.22);
    oscNode('triangle', 23, l2);
    l2.connect(flutter.gain);
    n.tyres = t;

    // Shoulder: gritty rumble with a fast amplitude chop.
    const u = {};
    u.gain = gainNode(0, n.cont);
    const chop = gainNode(0.65, u.gain);
    const low = filterNode('lowpass', 260, 0.8, chop);
    const mid = filterNode('bandpass', 720, 1.2);
    mid.connect(gainNode(0.6, chop));
    const s = gainNode(1);
    s.connect(low);
    s.connect(mid);
    loopNoise(s, 1.4);
    const l3 = gainNode(0.35);
    oscNode('square', 27, l3);
    l3.connect(chop.gain);
    n.rumble = u;
  }

  function buildCharge() {
    const c = {};
    c.gain = gainNode(0, n.cont);
    const trem = gainNode(0.7, c.gain);
    c.a = oscNode('sine', 440, trem);
    const tri = gainNode(0.35, trem);
    c.b = oscNode('triangle', 661, tri);
    c.shimmerGain = gainNode(0, trem);
    c.shimmer = oscNode('sine', 1760, c.shimmerGain);
    const depth = gainNode(0.3);
    c.lfo = oscNode('sine', 6, depth);
    depth.connect(trem.gain);
    n.charge = c;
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

  const shots = {
    count(t) {
      tone({ t, f: 660, g: 0.26, dur: 0.16 });
      tone({ t, f: 1320, type: 'triangle', g: 0.07, dur: 0.08 });
    },
    go(t) {
      tone({ t, f: 1320, g: 0.24, dur: 0.55, echo: 0.3 });
      tone({ t, f: 660, type: 'triangle', g: 0.2, dur: 0.45 });
      tone({ t, f: 1980, g: 0.08, dur: 0.35 });
      noise({ t, f: 600, f2: 5000, g: 0.14, a: 0.05, dur: 0.4 });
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
      noise({ t, type: 'lowpass', f: 7000, f2: 250, q: 0.7, g: 0.7, a: 0.002, dur: 0.6 });
      noise({ t, f: 2100, q: 2, g: 0.35, dur: 0.14 });
      noise({ t: t + 0.09, f: 3400, f2: 1500, q: 5, g: 0.22, dur: 0.22, echo: 0.3 });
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
    boost(t, d) {
      const tier = Math.max(1, Math.min(3, Math.round(num(d && d.tier, 1))));
      const dur = 0.25 + 0.13 * tier;
      noise({ t, f: 500, f2: 2000 + 1100 * tier, q: 1.2, g: 0.2 + 0.08 * tier, a: 0.03, dur });
      tone({ t, f: 110 + 30 * tier, f2: 330 + 180 * tier, type: 'sawtooth', g: 0.04 + 0.02 * tier, a: 0.02, dur });
      tone({ t, f: 150, f2: 48, g: 0.18 + 0.08 * tier, dur: 0.22 });
      if (tier >= 2) tone({ t: t + 0.03, f: 1320, f2: 2640, g: 0.06, dur: 0.3, echo: 0.3 });
      if (tier >= 3) tone({ t: t + 0.08, f: 1980, f2: 3960, g: 0.055, dur: 0.35, echo: 0.5 });
    },
    pad(t) {
      tone({ t, f: 260, f2: 2100, type: 'square', g: 0.085, dur: 0.16 });
      tone({ t, f: 520, f2: 4200, g: 0.1, dur: 0.14, echo: 0.3 });
      noise({ t, type: 'highpass', f: 3000, g: 0.11, dur: 0.18 });
    },
    tier(t, d) {
      const tier = Math.max(1, Math.min(3, Math.round(num(d && d.tier, 1))));
      // One, two or three pips: countable by ear.
      const f = [1318.5, 1760, 2637][tier - 1];
      for (let i = 0; i < tier; i++) {
        tone({ t: t + i * 0.042, f, type: 'triangle', g: 0.25, a: 0.002, dur: 0.04 + (i === tier - 1 ? 0.05 : 0) });
      }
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
        contLive = false;
        to(n.cont.gain, 0, 0.08);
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
          contLive = false;
          to(n.cont.gain, 0, 0.01);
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

  function update(state) {
    if (!ctx || !n || !state) return;
    lastUpdate = nowMs();
    const active = !!state.active;
    if (active && musicHalted) { musicHalted = false; syncMusic(); }
    if (!active || !sfxOn || ctx.state !== 'running') {
      if (contLive) { contLive = false; to(n.cont.gain, 0, 0.08); }
      prevTier = 0;
      return;
    }
    if (!contLive) { contLive = true; to(n.cont.gain, 1, 0.05); }

    const speed = Math.max(0, Math.min(70, Math.abs(num(state.speed))));
    const v = clamp01(speed / 55);
    const slip = num(state.slip);
    const boost = clamp01(num(state.boost) / 0.3);
    const shoulder = state.surface === 1;

    // Engine: four soft "gears" on top of a steady rise.
    const gear = Math.min(3, Math.floor(speed / 14));
    const frac = speed / 14 - gear;
    const f = 82 + gear * 34 + frac * 66 + boost * 18;
    const e = n.engine;
    to(e.a.frequency, f, 0.045);
    to(e.b.frequency, f, 0.055);
    to(e.sub.frequency, f * 0.5, 0.05);
    to(e.lp.frequency, 420 + 1900 * v + 900 * boost, 0.08);
    to(e.gain.gain, 0.09 + 0.065 * v + 0.025 * boost, 0.08);
    to(e.whine.frequency, 380 + 1250 * v + 200 * boost, 0.07);
    to(e.whineGain.gain, 0.017 * v * v + 0.003 * v, 0.1);
    to(e.boost.gain, 0.24 * boost, boost > 0 ? 0.04 : 0.15);
    to(e.boostBp.frequency, 1500 + 1800 * v + 500 * boost, 0.2);
    to(e.o1.frequency, f * 6, 0.05);
    to(e.o2.frequency, f * 9.03, 0.05);

    // Tyres
    const mag = Math.abs(slip);
    const moving = clamp01((speed - 4) / 12);
    const skid = clamp01((mag - 0.07) / 0.45);
    const screech = moving * Math.min(1, skid * (state.drifting ? 1 : 0.65) + (state.drifting ? 0.18 : 0));
    const t = n.tyres;
    to(t.gain.gain, screech * 0.55 * (shoulder ? 0.35 : 1), 0.04);
    to(t.bp1.frequency, 1150 + 500 * skid + 350 * v, 0.06);
    to(t.bp2.frequency, 2150 + 600 * skid + 300 * v, 0.09);
    if (t.pan) to(t.pan, -Math.sign(slip) * 0.3 * skid, 0.12);
    to(n.rumble.gain.gain, shoulder ? 0.55 * clamp01(speed / 18) : 0, 0.05);

    // Charge: each tier is a new pitch, faster tremolo and louder.
    const charge = clamp01(num(state.charge));
    const tier = Math.max(0, Math.min(3, Math.round(num(state.chargeTier))));
    const charging = tier > 0 || charge > 0.01;
    const c = n.charge;
    const base = [392, 587.3, 880, 1318.5][tier] * (1 + 0.05 * charge);
    const snap = tier !== prevTier ? 0.008 : 0.04;
    prevTier = tier;
    to(c.gain.gain, charging ? [0.022, 0.048, 0.062, 0.075][tier] : 0, charging ? 0.03 : 0.02);
    if (charging) {
      to(c.a.frequency, base, snap);
      to(c.b.frequency, base * 1.502, snap);
      to(c.shimmer.frequency, base * 2.005, snap);
      to(c.shimmerGain.gain, [0, 0, 0.25, 0.55][tier], 0.03);
      to(c.lfo.frequency, [5, 8, 13, 21][tier], 0.02);
    }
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
    const key = name === 'tier' || name === 'boost' ? name + (data && data.tier) : name;
    const gap = name === 'scrape' ? 90 : 40;
    if (now - (lastShot.get(key) ?? -1e9) < gap) return;
    lastShot.set(key, now);
    shots[name](ctx.currentTime + 0.005, data);
  }

  function stopAll() {
    musicHalted = true;
    prevTier = 0;
    if (!ctx || !n) return;
    contLive = false;
    to(n.cont.gain, 0, 0.02);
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
