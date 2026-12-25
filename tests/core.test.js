import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as dm from '../public/shared/dmath.js';
import { hashString, makeRng } from '../public/shared/rng.js';
import { EPOCH_UTC_MS, dayNumber, dayKey, daySeed, msUntilNextDay } from '../public/shared/day.js';
import { generateTrack, locate, features } from '../public/shared/track.js';
import { createCar, stepCar, SIM_VERSION, IN_LEFT, IN_RIGHT, IN_DRIFT } from '../public/shared/sim.js';
import { encodeReplay, decodeReplay, analyzeReplay, MAX_TICKS, PATH_EVERY } from '../public/shared/replay.js';
import { driveBot, generateBots } from '../public/shared/bot.js';

const DAYS = Array.from({ length: 40 }, (_, i) => i + 1);
const tracks = new Map(), fields = new Map();
const trackOf = (d) => { if (!tracks.has(d)) tracks.set(d, generateTrack(d)); return tracks.get(d); };
const botsOf = (d) => { if (!fields.has(d)) fields.set(d, generateBots(trackOf(d))); return fields.get(d); };

test('shared core avoids engine-dependent math', () => {
  const allowed = new Set(['sqrt', 'abs', 'floor', 'ceil', 'round', 'min', 'max', 'sign', 'imul', 'fround', 'trunc']);
  for (const f of ['dmath', 'rng', 'day', 'track', 'sim', 'replay', 'bot']) {
    const src = readFileSync(new URL(`../public/shared/${f}.js`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    for (const [, fn] of src.matchAll(/\bMath\s*\.\s*(\w+)/g)) assert.ok(allowed.has(fn), `${f}.js uses Math.${fn}`);
    assert.ok(!/\bMath\s*\[|\*\*|\bperformance\b|\bBuffer\b|\bbtoa\b|\batob\b/.test(src), `${f}.js`);
    if (f !== 'day') assert.ok(!/\bDate\b/.test(src), `${f}.js uses Date`);
  }
});

test('dmath accuracy', () => {
  for (let i = -4000; i <= 4000; i++) {
    const x = i * 0.0113;
    assert.ok(Math.abs(dm.dsin(x) - Math.sin(x)) < 1e-7);
    assert.ok(Math.abs(dm.dcos(x) - Math.cos(x)) < 1e-7);
    const w = dm.wrapAngle(x);
    assert.ok(w > -dm.PI && w <= dm.PI && Math.abs(Math.sin(w) - Math.sin(x)) < 1e-9);
  }
  for (let a = -20; a <= 20; a++) for (let b = -20; b <= 20; b++) {
    if (a || b) assert.ok(Math.abs(dm.datan2(a / 3, b / 7) - Math.atan2(a / 3, b / 7)) < 1e-6, `${a},${b}`);
  }
  assert.equal(dm.wrapAngle(-dm.PI), dm.PI);
});

test('rng and day helpers', () => {
  const a = makeRng(7), b = makeRng(7);
  for (let i = 0; i < 1000; i++) { const v = a.next(); assert.equal(v, b.next()); assert.ok(v >= 0 && v < 1); }
  assert.notEqual(hashString('a'), hashString('b'));
  assert.equal(dayNumber(EPOCH_UTC_MS), 1);
  assert.equal(dayNumber(EPOCH_UTC_MS + 86400000 - 1), 1);
  assert.equal(dayNumber(EPOCH_UTC_MS + 86400000), 2);
  assert.equal(dayNumber(0), 1);
  assert.equal(dayKey(1), '2026-12-25');
  assert.equal(dayKey(8), '2027-01-01');
  assert.equal(msUntilNextDay(EPOCH_UTC_MS + 1000), 86399000);
  assert.notEqual(daySeed(1), daySeed(2));
});

test('days 1..40: geometry is valid', () => {
  for (const d of DAYS) {
    const t = trackOf(d), { n, step, cx, cy } = t;
    assert.ok(Math.abs(n * step - t.length) < 1e-6 && Math.abs(step - 1) < 0.01);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n; // includes the closing segment
      const s = Math.sqrt((cx[j] - cx[i]) ** 2 + (cy[j] - cy[i]) ** 2);
      assert.ok(Math.abs(s - step) < 0.02 * step, `day ${d} spacing at ${i}: ${s}`);
      assert.ok(Math.abs(t.curv[i]) <= 1 / 14, `day ${d} radius at ${i}`);
      assert.ok(t.hw[i] >= 5.5 && t.hw[i] <= 8);
      assert.ok(Math.abs(t.tx[i] ** 2 + t.ty[i] ** 2 - 1) < 1e-9);
      assert.ok(t.nx[i] === t.ty[i] && t.ny[i] === -t.tx[i]);
    }
    for (let i = 0; i < n; i += 2) for (let j = i + 2; j < n; j += 2) {
      if (Math.min(j - i, n - j + i) * step < 45) continue;
      const need = t.hw[i] + t.hw[j] + 2 * t.shoulder + 6;
      const q = (cx[i] - cx[j]) ** 2 + (cy[i] - cy[j]) ** 2;
      if (q < need * need) assert.fail(`day ${d}: ${i} and ${j} too close`);
    }
    for (let i = -20; i <= 40; i++) assert.ok(Math.abs(t.curv[(i + n) % n]) < 1 / 200, `day ${d} start not straight`);
    assert.ok(t.pads.length >= 2 && t.pads.length <= 4);
    for (const p of t.pads) assert.ok(Math.abs(p.lateral) + p.halfWid <= t.hw[p.idx]);
    const f = features(t);
    assert.ok(f.hairpins >= 1 && f.straight >= 90, `day ${d} ${f.hairpins} ${f.straight}`);
    assert.ok(t.name.split(' ').length === 2 && t.hue >= 0 && t.hue < 360);
  }
});

test('days 1..40: par window, field size and spread, replays verify exactly', () => {
  for (const d of DAYS) {
    const t = trackOf(d), bots = botsOf(d);
    assert.ok(t.parMs >= 28000 && t.parMs <= 32000, `day ${d} par ${t.parMs}`);
    assert.equal(bots[0].timeMs, t.parMs);
    assert.ok(bots.length >= 18, `day ${d} only ${bots.length} bots`);
    assert.ok(bots.at(-1).timeMs >= t.parMs * 1.35, `day ${d} spread`);
    assert.equal(new Set(bots.map((b) => b.name)).size, bots.length);
    bots.forEach((b, i) => {
      if (i) assert.ok(b.timeMs >= bots[i - 1].timeMs);
      const inputs = decodeReplay(b.replay);
      assert.equal(encodeReplay(inputs), b.replay);
      const a = analyzeReplay(t, inputs);
      assert.ok(a.ok);
      assert.equal(a.timeMs, b.timeMs);
      assert.equal(b.v, SIM_VERSION);
      assert.ok(a.splits.length === 2 && a.splits[0] < a.splits[1] && a.splits[1] < a.timeMs);
    });
  }
});

test('generation is deterministic', () => {
  for (const d of [1, 9, 33]) {
    const a = trackOf(d), b = generateTrack(d);
    assert.deepEqual(a, b);
    assert.deepEqual(botsOf(d), generateBots(b));
    assert.deepEqual(driveBot(a, 0.8, 5), driveBot(b, 0.8, 5));
  }
});

test('analyzeReplay output shape', () => {
  const t = trackOf(1), a = analyzeReplay(t, decodeReplay(botsOf(1)[0].replay));
  assert.equal(a.px.length, Math.floor(a.ticks / PATH_EVERY) + 1);
  assert.equal(a.px.length, a.pflag.length);
  assert.ok(Math.abs(a.px[0] - t.start.x) < 1e-3);
  for (let i = 1; i < t.n; i++) assert.ok(a.timeAtIdx[i] > a.timeAtIdx[i - 1], `idx ${i}`);
  assert.ok(a.timeAtIdx[t.n - 1] < a.timeMs);
  const short = analyzeReplay(t, new Uint8Array(100));
  assert.ok(!short.ok && short.timeMs === 0 && Number.isNaN(short.timeAtIdx[t.n - 1]));
});

test('replay codec rejects garbage', () => {
  const ok = Uint8Array.from([1, 1, 1, 0, 0, 5, 4, 4]);
  assert.deepEqual(decodeReplay(encodeReplay(ok)), ok);
  assert.equal(decodeReplay(encodeReplay(new Uint8Array(MAX_TICKS))).length, MAX_TICKS);
  assert.equal(decodeReplay(encodeReplay(new Uint8Array(MAX_TICKS + 1))), null);
  for (const bad of ['', 'A', 'AA', '!!!!', '____', 'gICAgICAgICA', 'x'.repeat(1e6), null, undefined, 5, {}, 'CA==', 'CB']) {
    assert.equal(decodeReplay(bad), null, String(bad).slice(0, 20));
  }
  const rng = makeRng(3), abc = 'ABCxyz019-_';
  for (let k = 0; k < 2000; k++) {
    let s = '';
    for (let i = rng.int(40); i >= 0; i--) s += rng.pick([...abc]);
    const r = decodeReplay(s);
    assert.ok(r === null || (r.length > 0 && r.length <= MAX_TICKS));
  }
});

function sane(t, car) {
  const k = ['x', 'y', 'heading', 'vx', 'vy', 'av', 'speed', 'slip', 'steer', 'charge', 'boost', 'lateral', 'progress', 's'];
  for (const f of k) if (!Number.isFinite(car[f])) assert.fail(`${f} = ${car[f]}`);

  if (Math.abs(car.lateral) > t.hw[car.idx] + t.shoulder + 0.5) assert.fail(`escaped: ${car.lateral}`);
}

test('fuzz: car stays inside the walls and finite', () => {
  for (let k = 0; k < 200; k++) {
    const d = 1 + (k % 12), t = trackOf(d), rng = makeRng(1000 + k), car = createCar(t);
    let inp = 0, left = 0, prog = 0;
    for (let i = 0; i < 120 * 25; i++) {
      if (left-- <= 0) { inp = rng.int(8); left = rng.int(k % 2 ? 90 : 12); }
      stepCar(t, car, inp);
      sane(t, car);
      assert.ok(car.progress >= prog); prog = car.progress;
      if (i % 20 === 0) {
        const g = locate(t, car.x, car.y);
        const gap = Math.abs(g.idx - car.idx);
        assert.ok(Math.min(gap, t.n - gap) <= 2, `lost track of position: ${g.idx} vs ${car.idx}`);
      }
      if (car.finished) assert.equal(car.splits.length, 2);
    }
  }
});

test('hands-off and stuck-key cars end up somewhere sensible', () => {
  for (const d of [1, 2, 3, 4, 5, 6]) for (const inp of [0, IN_LEFT, IN_RIGHT, IN_LEFT | IN_DRIFT, IN_DRIFT, 7]) {
    const t = trackOf(d), car = createCar(t);
    let hits = 0;
    for (let i = 0; i < 120 * 60; i++) stepCar(t, car, inp), sane(t, car);
    for (const e of car.events) if (e.t === 'scrape' || e.t === 'wreck') hits++;
    assert.ok(hits > 0, `day ${d} input ${inp}`);
  }
});

test('wrecked and finished cars never change their result', () => {
  const t = trackOf(1), car = createCar(t);
  for (const i of decodeReplay(botsOf(1)[3].replay)) stepCar(t, car, i);
  assert.ok(car.finished);
  const { finishMs, progress } = car;
  for (let i = 0; i < 6000; i++) { stepCar(t, car, i % 8); sane(t, car); }
  assert.ok(car.finishMs === finishMs && car.progress === progress && !car.wrecked);
});

test('LEFT turns to the driver\'s left with y drawn downward; launch is brisk', () => {
  const t = trackOf(1), car = createCar(t);
  let ticks = 0;
  while (car.speed < 30) { stepCar(t, car, 0); ticks++; }
  assert.ok(ticks / 120 < 2.2);
  const lat = car.lateral, h = car.heading;
  for (let i = 0; i < 30; i++) stepCar(t, car, IN_LEFT);
  assert.ok(car.lateral > lat && car.steer > 0 && dm.wrapAngle(car.heading - h) < 0);
});

test('a simple human-like driver who never drifts can finish', () => {
  let done = 0;
  for (const d of DAYS) {
    const t = trackOf(d), car = createCar(t);
    let inp = 0;
    while (!car.finished && !car.wrecked && car.tick < 120 * 50) {
      if (car.tick % 8 === 0) {
        const j = (car.idx + Math.round(12 + car.speed * 0.25)) % t.n;
        const e = dm.wrapAngle(car.heading - Math.atan2(t.cy[j] - car.y, t.cx[j] - car.x));
        inp = e > 0.06 ? IN_LEFT : e < -0.06 ? IN_RIGHT : 0;
      }
      stepCar(t, car, inp);
    }
    if (car.finished) done++;
  }
  assert.ok(done >= 34, `${done}/40`);
});
