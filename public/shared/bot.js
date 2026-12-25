// House drivers. They play the real simulation through the same three digital inputs as a
// human: follow a racing line, decide every few ticks, press keys, brake for the corners.
import { dsin, datan2, clamp, wrapAngle, lerp } from './dmath.js';
import { hashString, makeRng } from './rng.js';
import { createCar, stepCar, gripRadius, cornerSpeed, latGrip, brakeForce, steerBite, camber, TUNE, TICK_HZ, SIM_VERSION,
  IN_LEFT, IN_RIGHT, IN_BRAKE } from './sim.js';
import { features } from './track.js';
import { encodeReplay } from './replay.js';

const MAX_LAP_TICKS = 120 * 70; // literal: sim.js ↔ track.js ↔ bot.js import each other
const FIELD = 22;
const SPREAD = 0.45;
const ACE_RUNS = 27;

// ---------------------------------------------------------------- racing line

const lineCache = new WeakMap(); // track → { curve, short } lateral offsets per sample

function racingLines(track) {
  let r = lineCache.get(track);
  if (!r) {
    r = { curve: relax(track, 0.94), short: relax(track, 0.35) };
    lineCache.set(track, r);
  }
  return r;
}

// Relax lateral offsets toward minimum bending (mix → 1) or minimum length (mix → 0), coarse
// spacing first so that the line settles over whole corner sequences.
function relax(track, mix) {
  const { n, cx, cy, nx, ny, hw } = track;
  let out = new Float64Array(n);
  for (const [gap, rounds] of [[24, 70], [12, 90], [6, 90]]) {
    const m = Math.floor(n / gap), at = new Int32Array(m);
    const d = new Float64Array(m), X = new Float64Array(m), Y = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const k = at[i] = Math.floor(i * n / m);
      d[i] = out[k]; X[i] = cx[k] + nx[k] * d[i]; Y[i] = cy[k] + ny[k] * d[i];
    }
    for (let it = 0; it < rounds; it++) {
      for (let i = 0; i < m; i++) {
        const a = i >= 1 ? i - 1 : m - 1, b = i + 1 < m ? i + 1 : 0;
        const aa = a >= 1 ? a - 1 : m - 1, bb = b + 1 < m ? b + 1 : 0;
        const ex = (X[a] + X[b]) / 2, ey = (Y[a] + Y[b]) / 2;
        const gx = (4 * (X[a] + X[b]) - X[aa] - X[bb]) / 6, gy = (4 * (Y[a] + Y[b]) - Y[aa] - Y[bb]) / 6;
        const px = ex + (gx - ex) * mix, py = ey + (gy - ey) * mix;
        const k = at[i], lim = hw[k] - 0.9;
        d[i] = clamp((px - cx[k]) * nx[k] + (py - cy[k]) * ny[k], -lim, lim);
        X[i] = cx[k] + nx[k] * d[i]; Y[i] = cy[k] + ny[k] * d[i];
      }
    }
    out = new Float64Array(n);
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m, from = at[i], span = (j ? at[j] : n) - from;
      for (let k = 0; k < span; k++) out[from + k] = d[i] + (d[j] - d[i]) * k / span;
    }
  }
  return out;
}

// `styles` holds one style per segment of the lap (or a single one), `seg` maps samples to it.
function buildLine(track, styles, seg) {
  const { n, cx, cy, nx, ny, step } = track;
  const L = racingLines(track);
  const x = new Float64Array(n), y = new Float64Array(n), k = new Float64Array(n);
  let off = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const st = styles[seg ? seg[i] : 0];
    off[i] = (L.curve[i] + (L.short[i] - L.curve[i]) * st.short) * st.use;
  }
  if (styles.length > 1) off = smooth(off, 14); // no jumps where two styles meet
  for (let i = 0; i < n; i++) { x[i] = cx[i] + nx[i] * off[i]; y[i] = cy[i] + ny[i] * off[i]; }
  const W = 7;
  for (let i = 0; i < n; i++) {
    const a = (i + n - W) % n, b = (i + W) % n;
    const ux = x[i] - x[a], uy = y[i] - y[a], vx = x[b] - x[i], vy = y[b] - y[i];
    const len = (Math.sqrt(ux * ux + uy * uy) + Math.sqrt(vx * vx + vy * vy)) / 2;
    k[i] = -datan2(ux * vy - uy * vx, ux * vx + uy * vy) / Math.max(len, step);
  }
  return { x, y, k };
}

function smooth(a, w) {
  const n = a.length, out = new Float64Array(n);
  let sum = 0;
  for (let k = -w; k <= w; k++) sum += a[(k + n) % n];
  for (let i = 0; i < n; i++) {
    out[i] = sum / (2 * w + 1);
    sum += a[(i + w + 1) % n] - a[(i - w + n) % n];
  }
  return out;
}

// Highest speed at every sample that still makes each coming corner.
function speedPlan(track, line, styles, seg) {
  const { n, step } = track, vp = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = Math.abs(line.k[i]), style = styles[seg ? seg[i] : 0];
    vp[i] = Math.min(style.cap, c > 0.002 ? cornerSpeed(1 / c) * style.bold : 200);
  }
  for (let i = 2 * n - 1; i >= 0; i--) {
    const a = i % n, v = vp[(a + 1) % n];
    // tyres busy turning have little left for braking
    const busy = v < 100 ? Math.abs(line.k[a]) * v * v / latGrip(v) : 0;
    const b = v < 100 ? brakeForce(v) * styles[seg ? seg[a] : 0].late * clamp((1 - busy) * 2.2, 0.1, 1) : 99;
    const lim = Math.sqrt(v * v + 2 * b * step);
    if (lim < vp[a]) vp[a] = lim;
  }
  return vp;
}

// ---------------------------------------------------------------- driver

// Style:
//  use/short  racing line shape             cap    speed the driver is happy with on the straights
//  bold       corner speed margin           late   share of the full braking power relied on
//  look       look-ahead seconds            lead   seconds the brake decision looks ahead
//  react      ticks between decisions       wobble steering noise
function drive(track, styles, rng, seg = null) {
  const line = buildLine(track, styles, seg), plan = speedPlan(track, line, styles, seg);
  const { n, step } = track;
  const car = createCar(track);
  const inputs = new Uint8Array(MAX_LAP_TICKS);
  const laps = seg ? new Float64Array(3 * styles.length) : null; // per segment: exit tick, exit speed, ticks off the road
  let out = 0, noise = 0, brake = false, t = 0;
  for (; t < MAX_LAP_TICKS && !car.finished && !car.wrecked; t++) {
    const style = styles[seg ? seg[car.idx] : 0];
    if (t % style.react === 0) {
      const v = Math.max(car.speed, 5), i = car.idx;
      if (style.wobble) noise += (rng.range(-1, 1) * style.wobble - noise) * 0.12;
      const j = (i + Math.round((6 + style.look * v) / step)) % n;
      const dx = line.x[j] - car.x, dy = line.y[j] - car.y;
      const travel = car.speed > 3 ? datan2(car.vy, car.vx) : car.heading;
      const e = wrapAngle(travel + wrapAngle(car.heading - travel) * 0.5 - datan2(dy, dx)) + noise;
      const want = 2 * dsin(clamp(e, -1.5, 1.5)) / Math.sqrt(dx * dx + dy * dy); // path curvature, left +
      const u = clamp(want * gripRadius(v) - (car.surface === 1 ? 0 : camber(track, i, v)), -1, 1);

      const over = v - plan[(i + Math.round(v * style.lead / step)) % n];
      brake = brake ? over > -style.ease : over > style.ease;
      out = brake ? IN_BRAKE : 0;
      const err = u - steerBite(car.steer), dead = 0.5 * TUNE.steerFast * style.react / TICK_HZ;
      if (u > 0.97 || (err > dead && u > -0.05)) out |= IN_LEFT;
      else if (u < -0.97 || (err < -dead && u < 0.05)) out |= IN_RIGHT;
    }
    inputs[t] = out;
    stepCar(track, car, out);
    car.events.length = 0;
    if (laps && car.s >= 0) { const q = 3 * seg[car.idx]; laps[q] = t; laps[q + 1] = car.speed; if (car.surface === 1) laps[q + 2]++; }
  }
  return { inputs: inputs.slice(0, t), timeMs: car.finished ? car.finishMs : 0, laps };
}

const ACE = { use: 1.16, short: 0.04, bold: 1.17, late: 0.78, cap: 200, look: 0.45, lead: 0.14, ease: 0.3, react: 3, wobble: 0 };

// The same driver at a given pace (1 = flat out): corner and straight-line speed scale together,
// and the slower the driver the lazier the line, the braking and the reactions.
function styleFor(pace, rng) {
  const s = clamp((pace - 0.6) / 0.4, 0, 1);
  return {
    use: lerp(0.35, 1, s), short: rng.range(0, 0.3),
    bold: pace * 0.97, late: lerp(0.45, 0.8, s), cap: s > 0.97 ? 200 : 94 * pace * pace,
    look: rng.range(0.24, 0.32), lead: rng.range(0.04, 0.1), ease: lerp(2.5, 0.8, s),
    react: Math.round(lerp(9, 4, s)), wobble: lerp(0.02, 0, s),
  };
}

export function driveBot(track, skill, seed) {
  const rng = makeRng(seed >>> 0);
  return drive(track, [styleFor(lerp(0.66, 1, clamp(skill, 0, 1)), rng)], rng).inputs;
}

// ---------------------------------------------------------------- the field

/** One representative fast lap (ms, 0 = failed) for the generator's first scale guesses. */
export function calibrationLap(track) {
  let best = 0;
  for (const bold of [ACE.bold, 1]) {
    const r = drive(track, [{ ...ACE, bold }], null);
    if (r.timeMs && (!best || r.timeMs < best)) best = r.timeMs;
  }
  return best;
}

// One segment per corner, meeting half way along the straights between them. Segment 0 starts at
// the line, so every segment is a contiguous stretch of the lap.
function segments(track) {
  const { n, step } = track, f = features(track), seg = new Uint8Array(n), cuts = [];
  const cs = f.corners.filter((c) => c.peak > 1 / 200).map((c) => (f.origin + c.apex) % n).sort((a, b) => a - b);
  for (let q = 1; q < cs.length; q++) if ((cs[q] - cs[q - 1]) * step > 45) cuts.push((cs[q] + cs[q - 1]) >> 1);
  for (let i = 0, q = 0; i < n; i++) { while (q < cuts.length && i >= cuts[q]) q++; seg[i] = q; }
  return { seg, count: cuts.length + 1 };
}

const bestCache = new WeakMap();

/** The day's benchmark: a short deterministic search over driving styles, corner by corner. */
export function bestLap(track) {
  const hit = bestCache.get(track);
  if (hit) return hit;
  const rng = makeRng(hashString('ace/' + track.seed)), { seg, count } = segments(track);
  let top = { inputs: new Uint8Array(0), timeMs: 0 };
  const runs = [], base = Array(count).fill(ACE), cost = new Float64Array(count).fill(1e9);
  for (let k = 0; k < ACE_RUNS; k++) {
    // explore, then refine around what each corner liked best; the last runs just drive that
    const w = k === 0 || k === ACE_RUNS - 1 ? 0 : 1.3 - k / ACE_RUNS;
    const trial = base.map((b) => {
      const j = (key, r, lo, hi) => (rng.chance(0.5) ? b[key] : clamp(b[key] + rng.range(-r, r) * w, lo, hi));
      return { ...b,
        short: j('short', 0.25, 0, 1), bold: j('bold', 0.16, 0.8, 1.4), late: j('late', 0.2, 0.5, 1.2),
        look: j('look', 0.1, 0.2, 0.6), lead: j('lead', 0.08, -0.05, 0.25), use: j('use', 0.08, 0.85, 1.25) };
    });
    const r = drive(track, trial, null, seg);
    if (!r.timeMs) continue;
    runs.push(r);
    if (!top.timeMs || r.timeMs < top.timeMs) {
      top = r;
      top.off = 0; // ticks off the road
      for (let q = 0; q < count; q++) top.off += r.laps[3 * q + 2];
    }
    for (let q = 0; q < count; q++) {
      const [out, v, off] = r.laps.subarray(3 * q), late = q + 1 < count ? r.laps[3 * q + 5] : 0;
      // seconds; exit speed is credited unless it threw the car off in the next segment
      const c = (out - (q ? r.laps[3 * q - 3] : 0) + 2 * off + 2 * late) / TICK_HZ - 0.04 * v;
      if (c < cost[q]) { cost[q] = c; base[q] = trial[q]; }
    }
  }
  top = { ...top, runs };
  bestCache.set(track, top);
  return top;
}

// Drive to a wanted lap time: adjust the pace over a few tries until the lap lands near it.
function pacedLap(track, q, want, best, slack, spare) {
  let bestR = null, bd = slack * 1.6, pace = 0.3 + 0.7 * best / want;
  for (let k = 0; k < 6; k++) {
    const rng = makeRng(hashString('paced/' + track.seed + '/' + q + '/' + k));
    const r = drive(track, [styleFor(pace, rng)], rng);
    if (!r.timeMs) { pace *= 0.97; continue; }
    spare.push(r);
    const d = Math.abs(r.timeMs - want);
    if (d < bd) { bd = d; bestR = r; }
    if (d < slack * 0.7) break;
    pace = clamp(pace * (1 + (r.timeMs / want - 1) * 0.8), 0.45, 1.02);
  }
  return bestR;
}

const NAMES = ['Vexa', 'Juno-9', 'Molt', 'Tarn', 'Pixel Kid', 'Oro', 'Slate', 'Nyx', 'Bramblo', 'Quill', 'Hexley',
  'Dusk', 'Fenn', 'Wattson', 'Mirka', 'Zig', 'Calyx', 'Rook', 'Sorrel', 'Blip', 'Tycho-4', 'Umber', 'Lumen', 'Pogo',
  'Ravel', 'Static Sue', 'Kip', 'Noctua', 'Ferro', 'Whisk', 'Yarrow', 'Glint', 'Moss', 'Echo-7', 'Drizzle', 'Knot',
  'Pylon', 'Sable', 'Tuck', 'Ohm', 'Vireo', 'Crumb', 'Isobar', 'Jinx', 'Lathe', 'Mica', 'Bex', 'Rivet'];

export function generateBots(track) {
  const best = bestLap(track);
  if (!best.timeMs) return [];
  const field = [best], pool = best.runs.filter((r) => r.timeMs > best.timeMs), used = new Set();
  const spare = pool.slice(), slack = best.timeMs * SPREAD / (FIELD - 1) * 0.5;
  for (let q = 1; q < FIELD; q++) {
    const want = best.timeMs * (1 + SPREAD * q / (FIELD - 1));
    let pick = null, bd = slack;
    for (const r of pool) {
      const d = Math.abs(r.timeMs - want);
      if (!used.has(r) && d < bd) { bd = d; pick = r; }
    }
    if (!pick) pick = pacedLap(track, q, want, best.timeMs, slack, spare);
    if (pick) { used.add(pick); field.push(pick); }
  }
  // Rungs nobody managed: use the near misses that best fill the gaps.
  while (field.length < FIELD) {
    let pick = null, bd = 60;
    for (const r of spare) {
      if (r.timeMs <= best.timeMs || r.timeMs > best.timeMs * (1 + SPREAD) + 300) continue;
      let d = Infinity;
      for (const f of field) d = Math.min(d, Math.abs(f.timeMs - r.timeMs));
      if (d > bd) { bd = d; pick = r; }
    }
    if (!pick) break;
    field.push(pick);
  }
  field.sort((a, b) => a.timeMs - b.timeMs);
  const names = NAMES.slice(), rng = makeRng(hashString('names/' + track.seed));
  return field.map((r, i) => ({
    id: 'bot:' + (i + 1), name: names.splice(rng.int(names.length), 1)[0], country: '',
    timeMs: r.timeMs, replay: encodeReplay(r.inputs), bot: true, v: SIM_VERSION,
  }));
}
