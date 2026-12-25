// House drivers. They play the real simulation through the same three digital inputs as a
// human: look ahead on a racing line, decide, press keys.
import { dsin, datan2, clamp, wrapAngle, lerp } from './dmath.js';
import { hashString, makeRng } from './rng.js';
import { createCar, stepCar, gripRadius, TUNE, TICK_HZ, SIM_VERSION, IN_LEFT, IN_RIGHT, IN_DRIFT } from './sim.js';
import { encodeReplay } from './replay.js';

const MAX_LAP_TICKS = TICK_HZ * 65;
const FIELD = 22;
const SPREAD = 0.45;

// ---------------------------------------------------------------- racing line

const lineCache = new WeakMap(); // track → { curve, short } lateral offsets per sample

function racingLines(track) {
  let r = lineCache.get(track);
  if (!r) {
    r = { curve: relax(track, 0.9), short: relax(track, 0.15) };
    lineCache.set(track, r);
  }
  return r;
}

// Relax lateral offsets toward minimum bending (mix → 1) or minimum length (mix → 0).
function relax(track, mix) {
  const { n, cx, cy, nx, ny, hw } = track;
  const m = Math.floor(n / 5), at = new Int32Array(m);
  const d = new Float64Array(m), X = new Float64Array(m), Y = new Float64Array(m);
  for (let i = 0; i < m; i++) { at[i] = Math.floor(i * n / m); X[i] = cx[at[i]]; Y[i] = cy[at[i]]; }
  for (let it = 0; it < 420; it++) {
    for (let i = 0; i < m; i++) {
      const a = i >= 1 ? i - 1 : m - 1, b = i + 1 < m ? i + 1 : 0;
      const aa = a >= 1 ? a - 1 : m - 1, bb = b + 1 < m ? b + 1 : 0;
      const ex = (X[a] + X[b]) / 2, ey = (Y[a] + Y[b]) / 2;
      const gx = (4 * (X[a] + X[b]) - X[aa] - X[bb]) / 6, gy = (4 * (Y[a] + Y[b]) - Y[aa] - Y[bb]) / 6;
      const px = ex + (gx - ex) * mix, py = ey + (gy - ey) * mix;
      const k = at[i], lim = hw[k] - 1.3;
      d[i] = clamp((px - cx[k]) * nx[k] + (py - cy[k]) * ny[k], -lim, lim);
      X[i] = cx[k] + nx[k] * d[i]; Y[i] = cy[k] + ny[k] * d[i];
    }
  }
  const out = new Float64Array(n);
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m, from = at[i], span = (j ? at[j] : n) - from;
    for (let k = 0; k < span; k++) out[from + k] = d[i] + (d[j] - d[i]) * k / span;
  }
  return out;
}

function buildLine(track, use, shortness, padPull) {
  const { n, cx, cy, nx, ny, step } = track;
  const L = racingLines(track);
  const off = new Float64Array(n);
  for (let i = 0; i < n; i++) off[i] = (L.curve[i] + (L.short[i] - L.curve[i]) * shortness) * use;
  if (padPull > 0) {
    const R = 32;
    for (const p of track.pads) {
      for (let k = -R; k <= R; k++) {
        const i = (p.idx + k + n) % n, w = clamp((R - Math.abs(k)) / (R - 6), 0, 1);
        off[i] += (p.lateral - off[i]) * padPull * w * w * (3 - 2 * w);
      }
    }
  }
  const x = new Float64Array(n), y = new Float64Array(n), k = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = cx[i] + nx[i] * off[i]; y[i] = cy[i] + ny[i] * off[i]; }
  const W = 5;
  for (let i = 0; i < n; i++) {
    const a = (i + n - W) % n, b = (i + W) % n;
    const ux = x[i] - x[a], uy = y[i] - y[a], vx = x[b] - x[i], vy = y[b] - y[i];
    const len = (Math.sqrt(ux * ux + uy * uy) + Math.sqrt(vx * vx + vy * vy)) / 2;
    k[i] = -datan2(ux * vy - uy * vx, ux * vx + uy * vy) / Math.max(len, step);
  }
  return { x, y, k };
}

// ---------------------------------------------------------------- driver

// Style:
//  use/short/pads  racing line shape      cap     speed the driver is happy with
//  bold            corner speed margin    look    look-ahead seconds
//  drift           0/1 may drift          enter   how much over grip before throwing it sideways
//  swing           how far past the target the release may point before letting go early (rad)
//  react           ticks between decisions wobble  steering noise     milk  s willing to hold for a tier
function drive(track, style, rng) {
  const line = buildLine(track, style.use, style.short, style.pads);
  const { n, step } = track;
  const car = createCar(track);
  const inputs = new Uint8Array(MAX_LAP_TICKS);
  let out = 0, noise = 0, settle = 0;
  const A = TUNE.driftA, G = TUNE.gripA, R0 = TUNE.gripR0;
  const brake = style.drift ? 13 : 8;
  let t = 0;
  for (; t < MAX_LAP_TICKS && !car.finished && !car.wrecked; t++) {
    if (t % style.react === 0) {
      const v = Math.max(car.speed, 5), i = car.idx;
      if (style.wobble) noise += (rng.range(-1, 1) * style.wobble - noise) * 0.12;

      const L = 5 + style.look * v;
      const j = (i + Math.round(L / step)) % n;
      const dx = line.x[j] - car.x, dy = line.y[j] - car.y;
      const travel = car.speed > 3 ? datan2(car.vy, car.vx) : car.heading;
      const bearing = datan2(dy, dx), exitDir = lerpAngle(travel, car.heading, 0.5);
      const e = wrapAngle((car.drifting ? travel : exitDir) - bearing) + noise;
      const want = 2 * dsin(clamp(e, -1.5, 1.5)) / Math.sqrt(dx * dx + dy * dy); // path curvature, left +

      // sharpest bend in the next stretch, and the speed we should be doing now
      let ahead = 0, limit = 99;
      const reach = Math.round((v * v / (2 * brake) + 8) / step);
      const near = Math.round((4 + v * style.antic) / step);
      for (let q = 0; q < reach; q += 2) {
        const c = Math.abs(line.k[(i + q) % n]);
        if (q <= near && c > Math.abs(ahead)) ahead = line.k[(i + q) % n];
        if (c > 0.004) {
          const r = 1 / c;
          const vc2 = style.drift ? A * r * 0.95 : G * Math.max(r - R0, 2);
          const lim = Math.sqrt(vc2 * style.bold + 2 * brake * q * step);
          if (lim < limit) limit = lim;
        }
      }
      limit = Math.min(limit, style.cap);

      out = 0;
      let u; // desired smoothed steer
      if (car.drifting) {
        const need = TUNE.driftSat * want * v * v / A;
        const dir = car.driftDir;
        const calm = Math.abs(want) * gripRadius(v) < style.exit && Math.abs(ahead) * gripRadius(v) < style.exit + 0.15;
        const tierLeft = nextTier(car.charge);
        const milk = tierLeft < style.milk && Math.abs(car.lateral) < track.hw[i] - 1.5;
        const swung = wrapAngle(exitDir - bearing) * dir < -style.swing; // letting go now would overshoot
        if (!swung && (!calm || milk)) out |= IN_DRIFT;
        u = clamp((need - dir * TUNE.driftNeutral) / (TUNE.driftAngle - TUNE.driftNeutral) * 1.0, -1, 1);
        if (need * dir < 0) u = -dir;
        settle = 0;
      } else {
        u = clamp(want * gripRadius(v), -1, 1);
        const over = Math.abs(ahead) * gripRadius(v);
        if (style.drift && over > style.enter && ahead * want > 0 && v > 17 && car.surface === 0) {
          out |= IN_DRIFT;
          u = ahead > 0 ? 1 : -1;
        } else if (v > limit + (settle ? -0.6 : 0.6) && Math.abs(u) < (style.drift ? 0.4 : 0.6)) {
          settle = 1; // brake: DRIFT with the wheel straight
          if (Math.abs(car.steer) < 0.28) out |= IN_DRIFT;
          u = 0;
        } else settle = 0;
      }
      const err = u - car.steer, dead = 0.5 * TUNE.steerRate * style.react / TICK_HZ;
      if (u > 0.97 || (err > dead && u > -0.05)) out |= IN_LEFT;
      else if (u < -0.97 || (err < -dead && u < 0.05)) out |= IN_RIGHT;
    }
    inputs[t] = out;
    stepCar(track, car, out);
    car.events.length = 0;
  }
  return { inputs: inputs.slice(0, t), timeMs: car.finished ? car.finishMs : 0 };
}

function lerpAngle(a, b, t) {
  return a + wrapAngle(b - a) * t;
}

function nextTier(charge) {
  const t = charge * TUNE.tierTime[2];
  for (const at of TUNE.tierTime) if (t < at) return at - t;
  return 99;
}

function styleFor(skill, rng) {
  const s = clamp(skill, 0, 1), drift = s > 0.52;
  const hi = drift ? (s - 0.52) / 0.48 : 0;
  return {
    use: lerp(0.1, 1, Math.min(1, s * 1.25)), short: rng.range(0, 0.45), pads: s > 0.35 ? 1 : 0,
    bold: drift ? lerp(0.62, 1.05, hi) : lerp(0.6, 0.95, s / 0.52),
    cap: s > 0.72 ? 99 : lerp(26.5, 47, s / 0.72),
    look: rng.range(0.2, 0.28), antic: rng.range(0.2, 0.34),
    drift, enter: lerp(1.25, 1.0, hi), exit: 0.7,
    milk: hi * 0.22, swing: 0.1, react: Math.round(lerp(12, 4, s)), wobble: lerp(0.05, 0, s),
  };
}

export function driveBot(track, skill, seed) {
  const rng = makeRng(seed >>> 0);
  return drive(track, styleFor(skill, rng), rng).inputs;
}

// ---------------------------------------------------------------- the field

const ACE = { use: 1, short: 0.2, pads: 1, bold: 1.05, cap: 99, look: 0.22, antic: 0.26, drift: true,
  enter: 1.05, exit: 0.75, milk: 0.2, swing: 0.1, react: 3, wobble: 0 };

/** One representative fast lap (ms, 0 = failed) for the generator's first scale guesses. */
export function calibrationLap(track) {
  let best = 0;
  for (const bold of [1.05, 0.8]) {
    const r = drive(track, { ...ACE, bold }, null);
    if (r.timeMs && (!best || r.timeMs < best)) best = r.timeMs;
  }
  return best;
}

const bestCache = new WeakMap();

/** The day's benchmark: a short deterministic search over driving styles. */
export function bestLap(track) {
  const hit = bestCache.get(track);
  if (hit) return hit;
  const rng = makeRng(hashString('ace/' + track.seed));
  let top = { inputs: new Uint8Array(0), timeMs: 0 }, base = ACE;
  const runs = [];
  for (let k = 0; k < 26; k++) {
    const w = k < 14 ? 1 : 0.4; // explore, then refine around the leader
    const j = (key, r, lo, hi) => clamp(base[key] + rng.range(-r, r) * w, lo, hi);
    const st = k === 0 ? ACE : { ...base,
      short: j('short', 0.4, 0, 1), bold: j('bold', 0.3, 0.6, 1.6), look: j('look', 0.07, 0.13, 0.36),
      antic: j('antic', 0.1, 0.1, 0.45), enter: j('enter', 0.25, 0.7, 1.5), exit: j('exit', 0.2, 0.4, 1),
      milk: j('milk', 0.25, 0, 0.6), swing: j('swing', 0.12, -0.05, 0.4), pads: rng.chance(0.75) ? 1 : 0, use: j('use', 0.12, 0.8, 1) };
    const r = drive(track, st, null);
    if (r.timeMs) runs.push(r);
    if (r.timeMs && (!top.timeMs || r.timeMs < top.timeMs)) { top = r; base = st; }
  }
  top = { ...top, runs };
  bestCache.set(track, top);
  return top;
}

// Everyone else drives to a comfort speed, tapping DRIFT to stay under it, which is adjusted
// over a few tries until the lap lands near the wanted time. The slow half never drifts unless
// the circuit defeats them that way.
function pacedLap(track, q, want, slack, drifts, spare) {
  let bestR = null, bd = slack * 1.6, cap = track.length / (want / 1000 - 1.6) * 1.06;
  for (let k = 0; k < 7; k++) {
    const rng = makeRng(hashString((drifts ? 'paced/' : 'timid/') + track.seed + '/' + q + '/' + k));
    const skill = clamp(0.95 - q / FIELD, 0, 1);
    const style = drifts
      ? { ...ACE, cap, bold: 0.9 - 0.1 * (k % 3), look: rng.range(0.19, 0.27), use: lerp(0.6, 1, skill), react: 5, milk: 0 }
      : { ...styleFor(0.5 * skill, rng), cap, bold: 0.9 - 0.12 * (k % 3), look: rng.range(0.24, 0.34), use: lerp(0.3, 0.95, skill) };
    const r = drive(track, style, rng);
    if (!r.timeMs) { cap *= 0.97; continue; }
    spare.push(r);
    const d = Math.abs(r.timeMs - want);
    if (d < bd) { bd = d; bestR = r; }
    if (d < slack * 0.6) break;
    cap = clamp(cap * (1 + (r.timeMs / want - 1) * 1.1), 20, 60);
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
  const goal = (q) => best.timeMs * (1 + SPREAD * q / (FIELD - 1));
  const field = [best];
  // Quick half: drivers who drift, less and less convincingly.
  const pool = best.runs.filter((r) => r.timeMs > best.timeMs).map((r, k) => ({ r, k, used: false }));
  for (let k = 0; k < 22; k++) {
    const rng = makeRng(hashString('bot/' + track.seed + '/' + k));
    const r = drive(track, styleFor(0.55 + 0.44 * k / 21, rng), rng);
    if (r.timeMs > best.timeMs) pool.push({ r, k: 100 + k, used: false });
  }
  const spare = pool.map((c) => c.r);
  for (let q = 1; q < FIELD; q++) {
    const want = goal(q), slack = best.timeMs * SPREAD / (FIELD - 1) * 0.5;
    let pick = null, bd = slack;
    for (const c of pool) {
      const d = Math.abs(c.r.timeMs - want);
      if (!c.used && d < bd) { bd = d; pick = c; }
    }
    if (pick) { pick.used = true; field.push(pick.r); continue; }
    const r = (q > 8 && pacedLap(track, q, want, slack, false, spare)) || pacedLap(track, q, want, slack, true, spare);
    if (r) field.push(r);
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
