// Circuit generator. A day's circuit starts life as the outline of a random blob of grid
// cells (which gives L's, combs, kidneys and infields for free), gets sheared and jittered,
// has hairpins / esses cut into it, and is then rounded, resampled and validated.
import { TAU, dsin, dcos, datan2, wrapAngle, clamp } from './dmath.js';
import { hashString, makeRng } from './rng.js';
import { daySeed } from './day.js';
import { calibrationLap, bestLap } from './bot.js';

export const TRACK_VERSION = 2;

const SHOULDER = 3;
const WALL_GAP = 6;       // clear space between walls of different stretches
const MIN_RADIUS = 14;
const KEEP = 8;           // valid layouts to choose the day's circuit from

export function generateTrack(dayNum) {
  const seed = daySeed(dayNum);
  const found = [];
  for (let k = 0; k < 900 && found.length < KEEP; k++) {
    const cand = layout(makeRng(hashString(seed + '/layout/' + k)));
    if (!cand) continue;
    const geo = build(cand, 1);
    if (!geo) continue;
    const f = features(geo);
    // the entry bar relaxes slowly so that every day is guaranteed a circuit
    if (k < 600 && !(f.hairpins >= 1 && f.esses >= 1 && f.straight >= 95)) continue;
    if (k < 800 && f.straight < 60) continue;
    found.push({ cand, k, score: score(f) + 1.5 * makeRng(hashString(seed + '/taste/' + k)).next() });
  }
  found.sort((a, b) => b.score - a.score || a.k - b.k);
  let fallback = null;
  for (const { cand, k } of found) {
    const t = calibrate(dayNum, seed, k, cand);
    if (t && t.parMs >= 28000 && t.parMs <= 32000) return t;
    if (t && !fallback) fallback = t;
  }
  if (fallback) return fallback;
  throw new Error('no circuit for day ' + dayNum);
}

function calibrate(dayNum, seed, k, cand) {
  const rng = makeRng(hashString(seed + '/tune/' + k));
  const goal = rng.range(29000, 31000);
  let scale = 1, best = null;
  for (let pass = 0; pass < 6; pass++) {
    const geo = build(cand, scale);
    if (!geo) return best;
    const track = dress(dayNum, seed, k, geo);
    const quick = pass < 2;
    const ms = quick ? calibrationLap(track) : bestLap(track).timeMs;
    if (!ms) { scale *= 1.03; continue; }
    const aim = quick ? goal * 1.03 : goal;
    if (!quick) {
      if (features(geo).hairpins < 1) return best;
      track.parMs = ms;
      if (!best || Math.abs(ms - goal) < Math.abs(best.parMs - goal)) best = track;
      if (Math.abs(ms - goal) < 900) return track;
    }
    scale *= 1 + (aim / ms - 1) * 1.05;
  }
  return best;
}

// ---------------------------------------------------------------- layout

function layout(rng) {
  const outline = blobOutline(rng, 4 + rng.int(6));
  if (!outline) return null;
  let pts = outline.pts;
  const cell = 1200 / outline.perimeter; // rough; the outline is normalised below

  const ax = rng.range(0.76, 1.3), ay = 1 / ax;
  const shear = rng.range(-0.4, 0.4);
  const rot = rng.range(0, TAU), c = dcos(rot), s = dsin(rot);
  const mirror = rng.chance(0.5) ? -1 : 1;
  const jit = rng.range(0.08, 0.24) * cell;
  pts = pts.map((p) => {
    const u = (p.x * ax + p.y * shear) * cell + rng.range(-jit, jit);
    const v = p.y * ay * cell * mirror + rng.range(-jit, jit);
    return { x: u * c - v * s, y: u * s + v * c, r: 0 };
  });
  if (rng.chance(0.5)) pts.reverse();

  if (rng.chance(0.65)) pts = cutFinger(rng, pts);
  let len = 0;
  for (let i = 0; i < pts.length; i++) len += dist(pts[i], pts[(i + 1) % pts.length]);
  const k = rng.range(1300, 1440) / len;
  for (const p of pts) { p.x *= k; p.y *= k; }

  pts = cutHairpin(rng, pts);
  if (!pts) return null;
  pts = cutEsses(rng, pts);
  if (!pts) return null;

  // corner radii: a mix of tight, medium and as-wide-as-fits sweepers
  for (const p of pts) {
    if (p.r) continue;
    const z = rng.next();
    p.r = z < 0.35 ? rng.range(17, 23) : z < 0.68 ? rng.range(25, 40) : rng.range(55, 130);
  }
  const phases = [];
  for (let i = 0; i < 6; i++) phases.push(rng.next());
  return { pts, phases, hwMid: rng.range(6.2, 7) };
}

function blobOutline(rng, cells) {
  const W = 6;
  const on = new Uint8Array(W * W);
  const list = [[2, 2]];
  on[2 * W + 2] = 1;
  for (let guard = 0; list.length < cells && guard < 80; guard++) {
    const [x, y] = rng.pick(list);
    const d = rng.int(4);
    const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
    if (nx < 0 || ny < 0 || nx >= W || ny >= W || on[ny * W + nx]) continue;
    let nb = 0;
    if (nx > 0) nb += on[ny * W + nx - 1];
    if (nx < W - 1) nb += on[ny * W + nx + 1];
    if (ny > 0) nb += on[ny * W - W + nx];
    if (ny < W - 1) nb += on[ny * W + W + nx];
    if (nb > 1 && rng.chance(0.7)) continue; // prefer stringy blobs
    on[ny * W + nx] = 1;
    list.push([nx, ny]);
  }
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= W ? 0 : on[y * W + x]);
  // walk the boundary keeping the blob on the right-hand side
  let sx = -1, sy = -1;
  for (let y = 0; y < W && sx < 0; y++) for (let x = 0; x < W; x++) if (at(x, y)) { sx = x; sy = y; break; }
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const filled = (x, y, d) => { // cell to the inside of the unit edge leaving (x,y) in direction d
    return d === 0 ? at(x, y) && !at(x, y - 1) : d === 1 ? at(x - 1, y) && !at(x, y)
      : d === 2 ? at(x - 1, y - 1) && !at(x - 1, y) : at(x, y - 1) && !at(x - 1, y - 1);
  };
  let x = sx, y = sy, d = 0, perimeter = 0;
  const seen = new Uint8Array((W + 1) * (W + 1));
  const pts = [];
  do {
    if (seen[y * (W + 1) + x]) return null; // cells touching at a corner
    seen[y * (W + 1) + x] = 1;
    x += DX[d]; y += DY[d];
    perimeter++;
    let nd = -1;
    for (const t of [3, 0, 1]) if (filled(x, y, (d + t) % 4)) { nd = (d + t) % 4; break; }
    if (nd < 0) return null;
    if (nd !== d) pts.push({ x, y });
    else if (rng.chance(0.3)) pts.push({ x, y }); // keep some mid-edge points as gentle kinks
    d = nd;
  } while (!(x === sx && y === sy) && perimeter < 60);
  // enclosed holes are never visited, so they are harmless
  return { pts, perimeter };
}

function turnAt(pts, i) {
  const n = pts.length, a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
  return wrapAngle(datan2(c.y - b.y, c.x - b.x) - datan2(b.y - a.y, b.x - a.x));
}

function dist(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

// Push a long narrow finger into (or out of) the longest edge: in, hairpin, back out.
function cutFinger(rng, pts) {
  const n = pts.length;
  let i = 0, len = 0;
  for (let k = 0; k < n; k++) {
    const d = dist(pts[k], pts[(k + 1) % n]) * rng.range(0.7, 1);
    if (d > len) { len = d; i = k; }
  }
  const a = pts[i], b = pts[(i + 1) % n];
  len = dist(a, b);
  if (len < 130) return pts;
  const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
  const side = rng.chance(0.5) ? 1 : -1, depth = rng.range(95, 165), base = rng.range(32, 48), tip = rng.range(20, 25);
  const mid = len * rng.range(0.42, 0.58), lean = rng.range(-35, 35);
  const at = (d, h, r) => ({ x: a.x + ux * d - uy * h * side, y: a.y + uy * d + ux * h * side, r });
  return pts.slice(0, i + 1).concat([
    at(mid - base, 0, rng.range(20, 32)), at(mid - tip + lean, depth, 18),
    at(mid + tip + lean, depth, 18), at(mid + base, 0, rng.range(20, 32))], pts.slice(i + 1));
}

// Pinch one or two U-shaped corner pairs into real hairpins.
function cutHairpin(rng, pts) {
  const want = rng.chance(0.6) ? 2 : 1;
  for (let k = 0; k < want; k++) {
    const n = pts.length, opts = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, a = turnAt(pts, i), b = turnAt(pts, j);
      if (pts[i].r || pts[j].r) continue;
      if (a * b > 0 && Math.abs(a) > 0.9 && Math.abs(b) > 0.9 && dist(pts[i], pts[j]) < 170) opts.push(i);
    }
    if (!opts.length) return k ? pts : null;
    const i = rng.pick(opts), j = (i + 1) % n;
    const p = pts[i], q = pts[j], mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    const r = rng.range(16, 19);
    if (rng.chance(0.6)) { // needle: both corners collapse into one
      pts = pts.slice();
      pts[i] = { x: mx, y: my, r };
      pts.splice(j, 1);
    } else {
      const half = r * rng.range(1.35, 1.75) / dist(p, q);
      pts = pts.slice();
      pts[i] = { x: mx + (p.x - q.x) * half, y: my + (p.y - q.y) * half, r };
      pts[j] = { x: mx + (q.x - p.x) * half, y: my + (q.y - p.y) * half, r };
    }
  }
  return pts;
}

// Replace the middle of one or two long edges with a chicane or a run of esses.
function cutEsses(rng, pts) {
  const want = rng.chance(0.3) ? 2 : 1;
  for (let k = 0; k < want; k++) {
    const n = pts.length, opts = [];
    for (let i = 0; i < n; i++) if (!pts[i].cut && dist(pts[i], pts[(i + 1) % n]) > 135) opts.push(i);
    if (!opts.length) return k ? pts : null;
    const i = rng.pick(opts), a = pts[i], b = pts[(i + 1) % n];
    const len = dist(a, b), ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
    const count = len > 175 && rng.chance(0.6) ? 3 : 2;
    const gap = rng.range(40, 50), span = gap * (count - 1);
    const room = len - span - 60;
    if (room < 0) { if (k) return pts; return null; }
    const from = 30 + room * rng.range(0.15, 0.85);
    const amp = rng.range(12, 18);
    let side = rng.chance(0.5) ? 1 : -1;
    const ins = [];
    for (let m = 0; m < count; m++) {
      const d = from + gap * m;
      ins.push({ x: a.x + ux * d - uy * amp * side, y: a.y + uy * d + ux * amp * side, r: rng.range(20, 34), cut: 1 });
      side = -side;
    }
    pts = pts.slice(0, i).concat([{ ...a, cut: 1 }], ins, pts.slice(i + 1));
  }
  return pts;
}

// ---------------------------------------------------------------- geometry

function build(cand, scale) {
  const pts = cand.pts, m = pts.length;
  const X = [], Y = [];
  // tangent length each corner would like, then squeeze to what its edges allow
  const half = [], T = [];
  for (let i = 0; i < m; i++) {
    const t = Math.abs(turnAt(pts, i));
    if (t > 2.85) return null;
    half.push(dsin(t / 2) / dcos(t / 2));
    T.push(Math.max(pts[i].r * scale, 16) * half[i]);
  }
  const fit = T.slice();
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m, len = dist(pts[i], pts[j]) * scale, sum = T[i] + T[j];
    if (sum > len) {
      const k = len / sum;
      fit[i] = Math.min(fit[i], T[i] * k);
      fit[j] = Math.min(fit[j], T[j] * k);
    }
  }
  for (let i = 0; i < m; i++) {
    const t = turnAt(pts, i), at = Math.abs(t);
    const a = pts[(i + m - 1) % m], b = pts[i];
    if (at < 0.02) { X.push(b.x * scale); Y.push(b.y * scale); continue; }
    const r = fit[i] / half[i];
    if (r < 15.5 && at > 0.25) return null;
    const h = datan2(b.y - a.y, b.x - a.x), sgn = t > 0 ? 1 : -1;
    const x0 = b.x * scale - dcos(h) * fit[i], y0 = b.y * scale - dsin(h) * fit[i];
    const ox = x0 - dsin(h) * r * sgn, oy = y0 + dcos(h) * r * sgn;
    const steps = Math.max(2, Math.ceil(r * at / 1.5));
    for (let k = 0; k <= steps; k++) {
      const g = h + t * k / steps;
      X.push(ox + dsin(g) * r * sgn); Y.push(oy - dcos(g) * r * sgn);
    }
  }
  let line = resample(X, Y);
  // ease corner entries/exits: repeated box blur of positions ≈ gaussian
  for (let k = 0; k < 3; k++) line = blur(line, 5);
  for (let k = 0; k < 3; k++) line = resample(line.x, line.y);
  const { x, y, n, step } = line;
  if (n * step < 700 || n * step > 1800) return null;

  const curv = curvature(x, y, step);
  let maxK = 0;
  for (let i = 0; i < n; i++) maxK = Math.max(maxK, Math.abs(curv[i]));
  if (maxK > 1 / (MIN_RADIUS + 0.3)) return null;

  const hw = new Float64Array(n);
  const [p0, p1, p2] = cand.phases;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const w = cand.hwMid + 0.75 * dsin(TAU * (2 * u + p0)) + 0.5 * dsin(TAU * (5 * u + p1)) + 0.25 * dsin(TAU * (9 * u + p2));
    hw[i] = clamp(w, 5.5, 8);
  }
  if (!clearOfItself(x, y, hw, n, step)) return null;
  return { x, y, n, step, curv, hw };
}

function resample(X, Y) {
  const m = X.length, cum = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m, dx = X[j] - X[i], dy = Y[j] - Y[i];
    cum[i + 1] = cum[i] + Math.sqrt(dx * dx + dy * dy);
  }
  const L = cum[m], n = Math.round(L), step = L / n;
  const x = new Float64Array(n), y = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const d = i * step;
    while (j < m - 1 && cum[j + 1] <= d) j++;
    const seg = cum[j + 1] - cum[j], f = seg > 0 ? (d - cum[j]) / seg : 0, k = (j + 1) % m;
    x[i] = X[j] + (X[k] - X[j]) * f;
    y[i] = Y[j] + (Y[k] - Y[j]) * f;
  }
  return { x, y, n, step };
}

function blurArr(a, w) {
  const n = a.length, out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = -w; k <= w; k++) s += a[(i + k + n) % n];
    out[i] = s / (2 * w + 1);
  }
  return out;
}

function blur(l, w) {
  return { x: blurArr(l.x, w), y: blurArr(l.y, w), n: l.n, step: l.step };
}

// left-positive: heading decreases when turning left (y is down)
function curvature(x, y, step) {
  const n = x.length, k = new Float64Array(n), W = 2;
  for (let i = 0; i < n; i++) {
    const a = (i + n - W) % n, b = (i + W) % n;
    const ux = x[i] - x[a], uy = y[i] - y[a], vx = x[b] - x[i], vy = y[b] - y[i];
    k[i] = -datan2(ux * vy - uy * vx, ux * vx + uy * vy) / (W * step);
  }
  return k;
}

function clearOfItself(x, y, hw, n, step) {
  const S = 3;
  for (let i = 0; i < n; i += S) {
    for (let j = i + S; j < n; j += S) {
      const along = Math.min(j - i, n - (j - i)) * step;
      if (along < 45) continue;
      const need = hw[i] + hw[j] + 2 * SHOULDER + WALL_GAP + 1.5;
      const dx = x[i] - x[j], dy = y[i] - y[j];
      if (dx * dx + dy * dy < need * need) return false;
    }
  }
  return true;
}

/** Corner census used to accept and rank layouts. */
export function features(geo) {
  const { curv, n, step } = geo;
  // rotate the scan to begin on a straight so that no corner is split
  const straightAt = longestStraight(geo);
  const o = straightAt.from;
  const corners = [];
  let cur = null;
  for (let k = 0; k < n; k++) {
    const c = curv[(o + k) % n], sg = Math.abs(c) < 1 / 260 ? 0 : c > 0 ? 1 : -1;
    if (cur && sg !== cur.sign) { corners.push(cur); cur = null; }
    if (sg) {
      if (!cur) cur = { sign: sg, from: k, to: k, angle: 0, peak: 0 };
      cur.to = k; cur.angle += Math.abs(c) * step; cur.peak = Math.max(cur.peak, Math.abs(c));
    }
  }
  if (cur) corners.push(cur);
  const real = corners.filter((c) => c.angle > 0.22);
  let hairpins = 0, sweepers = 0, esses = 0, flips = 0;
  for (let i = 0; i < real.length; i++) {
    const c = real[i];
    if (c.angle > 1.9 && c.peak > 1 / 24) hairpins++;
    if (c.angle > 0.6 && c.peak < 1 / 38) sweepers++;
    const p = real[i - 1], q = real[i + 1];
    if (p && p.sign !== c.sign) flips++;
    if (p && q && p.sign !== c.sign && q.sign !== c.sign && c.angle > 0.5 &&
        p.angle > 0.35 && q.angle > 0.35 && (q.from - p.to) * step < 95) esses++;
  }
  return { corners: real, hairpins, sweepers, esses, flips, density: densityOf(geo), straight: straightAt.len * step };
}

// lap length over the perimeter of its bounding box: 0.8 = plain ring, 1.3+ = folded infield
function densityOf({ curv, n, step }) {
  let h = 0, x = 0, y = 0, a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < n; i++) {
    h += curv[i] * step; x += dcos(h) * step; y += dsin(h) * step;
    a = Math.min(a, x); b = Math.max(b, x); c = Math.min(c, y); d = Math.max(d, y);
  }
  return n * step / (2 * (b - a + d - c));
}

function longestStraight({ curv, n }) {
  let bestLen = 0, best = 0, run = 0;
  for (let k = 0; k < 2 * n; k++) {
    if (Math.abs(curv[k % n]) < 1 / 350) {
      run++;
      if (run > bestLen && run <= n) { bestLen = run; best = k - run + 1; }
    } else run = 0;
  }
  return { from: best % n, len: bestLen };
}

function score(f) {
  return Math.min(f.hairpins, 2) * 1.2 + Math.min(f.sweepers, 3) * 0.9 + Math.min(f.esses, 2) * 0.6 +
    Math.min(f.flips, 6) * 0.35 + Math.min(f.straight, 170) / 85 -
    Math.max(0, f.corners.length - 14) * 0.5 - Math.max(0, 9 - f.corners.length) * 0.6 +
    Math.min(f.density, 1.6) * 6;
}

// ---------------------------------------------------------------- finished track

function dress(dayNum, seed, k, geo) {
  const { n, step } = geo;
  const st = longestStraight(geo);
  const rng = makeRng(hashString(seed + '/dress/' + k));
  // line roughly a third of the way down the straight, leaving a run-up to turn one
  const o = (st.from + Math.floor(clamp(st.len * 0.35, 8, 60))) % n;
  const rotArr = (a) => { const r = new Float64Array(n); for (let i = 0; i < n; i++) r[i] = a[(i + o) % n]; return r; };
  const cx = rotArr(geo.x), cy = rotArr(geo.y), hw = rotArr(geo.hw), curv = rotArr(geo.curv);
  const tx = new Float64Array(n), ty = new Float64Array(n), nx = new Float64Array(n), ny = new Float64Array(n);
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (let i = 0; i < n; i++) {
    const a = (i + n - 1) % n, b = (i + 1) % n;
    const dx = cx[b] - cx[a], dy = cy[b] - cy[a], d = Math.sqrt(dx * dx + dy * dy);
    tx[i] = dx / d; ty[i] = dy / d;
    nx[i] = ty[i]; ny[i] = -tx[i];
    const w = hw[i] + SHOULDER;
    minX = Math.min(minX, cx[i] - Math.abs(nx[i]) * w); maxX = Math.max(maxX, cx[i] + Math.abs(nx[i]) * w);
    minY = Math.min(minY, cy[i] - Math.abs(ny[i]) * w); maxY = Math.max(maxY, cy[i] + Math.abs(ny[i]) * w);
  }
  const back = 3; // nose of the car sits on the line
  const track = {
    day: dayNum, seed, version: TRACK_VERSION, name: nameOf(dayNum, rng),
    hue: Math.floor((dayNum * 137.508 + 172) % 360),
    n, step, length: n * step,
    cx, cy, tx, ty, nx, ny, curv, hw, shoulder: SHOULDER,
    start: { x: cx[0] - tx[0] * back, y: cy[0] - ty[0] * back, heading: datan2(ty[0], tx[0]) },
    checkpoints: [Math.round(n / 3), Math.round(2 * n / 3)],
    pads: [],
    bounds: { minX, minY, maxX, maxY },
    parMs: 0,
  };
  track.pads = placePads(rng, track);
  return track;
}

function placePads(rng, t) {
  const { n, step, curv } = t, cand = [];
  for (let i = Math.round(35 / step); i < n - 25; i += 3) {
    let calm = true;
    for (let k = -4; k < 34 && calm; k++) if (Math.abs(curv[(i + k + n) % n]) > 1 / 170) calm = false;
    if (!calm) continue;
    // corner exits make the most satisfying pads: reward turning in the 45 m before
    let turn = 0;
    for (let k = 5; k < 50; k++) turn += Math.abs(curv[(i - k + n) % n]) * step;
    cand.push({ i, w: Math.min(turn, 1.6) + rng.next() * 0.8 });
  }
  cand.sort((a, b) => b.w - a.w || a.i - b.i);
  const want = 2 + rng.int(3), pick = [];
  for (let gap = 130; pick.length < want && gap >= 40; gap -= 30) {
    for (const c of cand) {
      if (pick.length >= want) break;
      if (pick.every((p) => { const d = Math.abs(p - c.i); return Math.min(d, n - d) * step >= gap; })) pick.push(c.i);
    }
    if (pick.length >= 2) break;
  }
  if (pick.length < 2) { // very twisty day: take the straightest free spots
    const all = [];
    for (let i = 40; i < n - 25; i += 5) {
      let k = 0;
      for (let j = -5; j < 20; j++) k = Math.max(k, Math.abs(curv[(i + j + n) % n]));
      all.push({ i, k });
    }
    all.sort((a, b) => a.k - b.k || a.i - b.i);
    for (const c of all) if (pick.length < 2 && pick.every((p) => Math.abs(p - c.i) * step > 60)) pick.push(c.i);
  }
  pick.sort((a, b) => a - b);
  return pick.map((i) => {
    const room = t.hw[i] - 2.6;
    const lateral = rng.range(0.35, 1) * room * (rng.chance(0.5) ? 1 : -1);
    return { idx: i, lateral, x: t.cx[i] + t.nx[i] * lateral, y: t.cy[i] + t.ny[i] * lateral,
      heading: datan2(t.ty[i], t.tx[i]), halfLen: 3.5, halfWid: 1.7 };
  });
}

const FIRST = ['Kestrel', 'Sodium', 'Halogen', 'Cinder', 'Marrow', 'Velvet', 'Copper', 'Static', 'Juniper', 'Obsidian',
  'Paper', 'Lantern', 'Magnet', 'Hollow', 'Quarry', 'Saffron', 'Tungsten', 'Midnight', 'Orchard', 'Signal', 'Vesper',
  'Granite', 'Phosphor', 'Harbour', 'Mercury', 'Thistle', 'Ember', 'Falcon', 'Indigo', 'Wicker', 'Salt', 'Nocturne',
  'Cobalt', 'Bramble', 'Prism', 'Tidal', 'Amber', 'Zephyr', 'Lunar', 'Rust'];
const SECOND = ['Bend', 'Loop', 'Ring', 'Circuit', 'Run', 'Mile', 'Hairpin', 'Heights', 'Cut', 'Drift', 'Crossing',
  'Hollow', 'Spur', 'Parade', 'Works', 'Basin', 'Ridge', 'Yard', 'Arc', 'Quarter', 'Reach', 'Sweep', 'Pass', 'Row'];
function nameOf(day, rng) {
  const a = FIRST[(day * 17) % FIRST.length]; // no repeats for 40 days
  let b = rng.pick(SECOND);
  if (b === a) b = 'Loop';
  return a + ' ' + b;
}

// ---------------------------------------------------------------- lookup

const WINDOW = 14;

/** Allocation-free locate; also fills out.s = metres along the lap [0, length). */
export function locateInto(track, x, y, hint, out) {
  const { n, cx, cy } = track;
  let best = -1, bd = Infinity;
  if (hint >= 0 && hint < n) {
    for (let k = -WINDOW; k <= WINDOW; k++) {
      let i = hint + k;
      if (i < 0) i += n; else if (i >= n) i -= n;
      const dx = x - cx[i], dy = y - cy[i], d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = i; }
    }
  } else {
    for (let i = 0; i < n; i++) {
      const dx = x - cx[i], dy = y - cy[i], d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = i; }
    }
  }
  const dx = x - cx[best], dy = y - cy[best];
  out.idx = best;
  out.lateral = dx * track.nx[best] + dy * track.ny[best];
  out.dist = Math.sqrt(bd);
  let s = best * track.step + dx * track.tx[best] + dy * track.ty[best];
  if (s < 0) s += track.length; else if (s >= track.length) s -= track.length;
  out.s = s;
  return out;
}

/** Nearest centreline sample near hintIdx (omit / negative hint = search the whole lap). */
export function locate(track, x, y, hintIdx = -1) {
  return locateInto(track, x, y, hintIdx, { idx: 0, lateral: 0, dist: 0, s: 0 });
}
