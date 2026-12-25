// Replay = run-length-encoded input bitmasks. Each run is a varint of (length * 8 + mask),
// the byte stream is base64url without padding.
import { createCar, stepCar, TICK_HZ } from './sim.js';

export const MAX_TICKS = 120 * 90;
export const PATH_EVERY = 2;

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function encodeReplay(inputs) {
  const bytes = [];
  for (let i = 0; i < inputs.length;) {
    const m = inputs[i] & 7;
    let j = i + 1;
    while (j < inputs.length && (inputs[j] & 7) === m) j++;
    let v = (j - i) * 8 + m;
    while (v > 127) { bytes.push((v & 127) | 128); v = Math.floor(v / 128); }
    bytes.push(v);
    i = j;
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const left = bytes.length - i;
    const w = (bytes[i] << 16) | ((left > 1 ? bytes[i + 1] : 0) << 8) | (left > 2 ? bytes[i + 2] : 0);
    out += ABC[w >> 18] + ABC[(w >> 12) & 63];
    if (left > 1) out += ABC[(w >> 6) & 63];
    if (left > 2) out += ABC[w & 63];
  }
  return out;
}

function sextet(c) {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  return c === 45 ? 62 : c === 95 ? 63 : -1;
}

export function decodeReplay(str) {
  // every run needs at most 4 bytes, so anything longer than this cannot be valid
  if (typeof str !== 'string' || str.length === 0 || str.length > MAX_TICKS * 2) return null;
  if (str.length % 4 === 1) return null;
  const out = new Uint8Array(MAX_TICKS);
  let n = 0, acc = 0, bits = 0, val = 0, mul = 1;
  for (let i = 0; i < str.length; i++) {
    const q = sextet(str.charCodeAt(i));
    if (q < 0) return null;
    acc = (acc << 6) | q;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    const b = (acc >> bits) & 255;
    acc &= (1 << bits) - 1;
    val += (b & 127) * mul;
    if (b & 128) {
      mul *= 128;
      if (mul > 2097152) return null;
      continue;
    }
    const run = Math.floor(val / 8), mask = val % 8;
    if (run === 0 || n + run > MAX_TICKS) return null;
    out.fill(mask, n, n + run);
    n += run;
    val = 0; mul = 1;
  }
  if (mul !== 1 || acc !== 0 || n === 0) return null; // truncated varint / stray bits
  return out.slice(0, n);
}

/** Re-simulate. Path sample k is the pose at tick k * PATH_EVERY (sample 0 = spawn).
 *  pflag: bit0 braking, bit1 DRS open, bit2 off the road (surface 1). */
export function analyzeReplay(track, inputs) {
  const car = createCar(track);
  const max = Math.min(inputs.length, MAX_TICKS);
  const cap = Math.floor(max / PATH_EVERY) + 1;
  const px = new Float32Array(cap), py = new Float32Array(cap), ph = new Float32Array(cap);
  const pflag = new Uint8Array(cap);
  const timeAtIdx = new Float32Array(track.n).fill(NaN);
  timeAtIdx[0] = 0;
  let k = 0, reached = 0;
  const sample = () => {
    px[k] = car.x; py[k] = car.y; ph[k] = car.heading;
    pflag[k] = (car.braking ? 1 : 0) | (car.drs ? 2 : 0) | (car.surface === 1 ? 4 : 0);
    k++;
  };
  sample();
  while (car.tick < max && !car.finished && !car.wrecked) {
    const before = car.progress;
    stepCar(track, car, inputs[car.tick]);
    if (car.tick % PATH_EVERY === 0) sample();
    if (car.progress > before) {
      while (reached + 1 < track.n && (reached + 1) * track.step <= car.progress) {
        reached++;
        const f = Math.min(1, Math.max(0, (reached * track.step - before) / (car.progress - before)));
        timeAtIdx[reached] = (car.tick - 1 + f) * 1000 / TICK_HZ;
      }
    }
    car.events.length = 0;
  }
  const ok = car.finished && !car.wrecked;
  return {
    ok, timeMs: ok ? car.finishMs : 0, splits: car.splits.slice(), ticks: car.tick,
    px: px.slice(0, k), py: py.slice(0, k), ph: ph.slice(0, k), pflag: pflag.slice(0, k),
    timeAtIdx, wrecked: car.wrecked,
  };
}
