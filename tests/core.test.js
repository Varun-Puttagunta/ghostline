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

// Human stand-in: steers at a point on the centreline (or `aim(track, idx)` metres left of it),
// decides every `period` ticks and has each decision take effect `delay` ticks later.
function proxyLap(t, { period = 12, delay = 0, look, k, noise = 0, aim = () => 0, seed = 1 }) {
  const car = createCar(t), queue = [], rng = makeRng(seed);
  let inp = 0;
  while (!car.finished && !car.wrecked && car.tick < 120 * 85) {
    if (car.tick % period === 0) {
      const j = (car.idx + Math.round(look + car.speed * k)) % t.n, off = aim(t, j);
      const e = dm.wrapAngle(car.heading - Math.atan2(t.cy[j] + t.ny[j] * off - car.y, t.cx[j] + t.nx[j] * off - car.x));
      let out = e > 0.06 ? IN_LEFT : e < -0.06 ? IN_RIGHT : 0;
      if (rng.chance(noise)) out = [0, IN_LEFT, IN_RIGHT][rng.int(3)];
      queue.push([car.tick + delay, out]);
    }
    while (queue.length && queue[0][0] <= car.tick) inp = queue.shift()[1];
    stepCar(t, car, inp);
  }
  return car;
}
const finishers = (opt) => DAYS.map((d) => proxyLap(trackOf(d), { ...opt, seed: d })).filter((c) => c.finished);
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];

test('human-like drivers who never drift can finish, slow reactions and slips included', () => {
  const cases = [
    [38, { period: 8, look: 12, k: 0.25 }],
    [36, { delay: 18, look: 14, k: 0.45 }],
    [36, { delay: 18, look: 20, k: 0.6 }],
    [36, { delay: 18, look: 20, k: 0.6, noise: 0.05 }],
    [32, { delay: 24, look: 20, k: 0.7 }],
    [28, { delay: 30, look: 20, k: 0.7 }],
    [22, { delay: 18, look: 6, k: 0.2, noise: 0.05 }], // turns in far too late
  ];
  for (const [min, opt] of cases) {
    const done = finishers(opt);
    assert.ok(done.length >= min, `${JSON.stringify(opt)}: ${done.length}/40`);
    if (opt.delay === 18 && opt.look > 6) {
      const m = median(done.map((c) => c.finishMs));
      assert.ok(m > 36000 && m < 50000, `${JSON.stringify(opt)}: median ${m}`);
    }
  }
});

// A car dropped at sample i, `lat` metres left of centre, nose `rel` rad left of the lap direction.
function place(t, i, lat, rel, v = 0) {
  const c = createCar(t), h = dm.wrapAngle(Math.atan2(t.ty[i], t.tx[i]) - rel);
  return Object.assign(c, { idx: i, x: t.cx[i] + t.nx[i] * lat, y: t.cy[i] + t.ny[i] * lat, heading: h,
    vx: Math.cos(h) * v, vy: Math.sin(h) * v, speed: v, s: i * t.step, progress: i * t.step, cp: 2, lateral: lat });
}

test('anti-stall: a car nosed into a wall gets going whatever steering is held', () => {
  for (const d of [1, 2, 3, 4]) {
    const t = trackOf(d);
    for (let i = 0; i < t.n; i += 53) for (const side of [1, -1]) for (const rel of [0.6, 1.2, 1.57, 2, 2.6, 3.1]) {
      for (const inp of [0, IN_LEFT, IN_RIGHT, IN_LEFT | IN_DRIFT, IN_RIGHT | IN_DRIFT]) {
        const c = place(t, i, side * (t.hw[i] + t.shoulder - 0.9), side * rel);
        let k = 0;
        while (k < 180 && !(c.speed > 8 && c.vx * t.tx[c.idx] + c.vy * t.ty[c.idx] > 0)) { stepCar(t, c, inp); k++; }
        assert.ok(k < 180, `day ${d} idx ${i} side ${side} rel ${rel} input ${inp}: still stuck`);
      }
    }
  }
});

test('anti-stall: missing a hairpin and then holding one key', () => {
  let tried = 0;
  for (const d of DAYS) {
    const t = trackOf(d);
    let h = 60;
    while (h < t.n - 60 && Math.abs(t.curv[h]) < 1 / 22) h++;
    if (h >= t.n - 60) continue;
    for (const inp of [0, IN_LEFT, IN_RIGHT]) {
      const c = place(t, h - 12, 0, 0, 30);
      const hit = () => c.events.some((e) => e.t === 'scrape' || e.t === 'wreck');
      for (let k = 0; k < 360 && !hit(); k++) stepCar(t, c, 0);
      if (!hit() || c.wrecked) continue;
      tried++;
      let slow = 0, longest = 0;
      for (let k = 0; k < 480 && !c.wrecked; k++) {
        stepCar(t, c, inp);
        slow = c.speed < 7 ? slow + 1 : 0;
        longest = Math.max(longest, slow);
      }
      assert.ok(longest < 180, `day ${d} input ${inp}: crawled for ${longest} ticks`);
    }
  }
  assert.ok(tried > 60, `${tried}`);
});

test('walls: square hits wreck, the rest cost speed, charge and boost', () => {
  const t = trackOf(1);
  const hit = (v, rel) => { // from mid straight, straight at the left wall
    const c = place(t, 5, 3, rel, v);
    Object.assign(c, { boost: 0.05, charge: 0 });
    for (let k = 0; k < 240 && !c.events.length; k++) stepCar(t, c, 0);
    while (!c.wrecked && !c.events.some((e) => e.t === 'scrape')) stepCar(t, c, 0);
    return c;
  };
  assert.ok(hit(44, 1.3).wrecked && hit(40, 1.57).wrecked);
  let last = 99;
  for (const rel of [0.15, 0.3, 0.5, 0.65]) {
    const c = hit(44, rel), before = c.events.find((e) => e.t === 'scrape').sp;
    assert.ok(!c.wrecked && c.boost === 0 && c.charge === 0 && !c.drifting, `rel ${rel}`);
    assert.ok(before - c.speed > 40 * dm.dsin(rel) * 0.6, `rel ${rel}: ${before} → ${c.speed}`);
    assert.ok(c.speed < last); last = c.speed; // the squarer the hit, the slower the exit
  }
});

test('no wall-riding: leaning on the outer wall through bends is far slower', () => {
  const lean = (share) => (t, j) => {
    let c = 0;
    for (let q = -10; q <= 10; q++) c += t.curv[(j + q + t.n) % t.n] / 21;
    return Math.abs(c) < 1 / 70 ? 0 : (c > 0 ? -1 : 1) * share * (t.hw[j] + t.shoulder);
  };
  for (const d of DAYS.slice(0, 20)) {
    const t = trackOf(d), opt = { period: 4, look: 12, k: 0.25 };
    const line = proxyLap(t, opt);
    assert.ok(line.finished);
    for (const share of [1, 1.3]) {
      const wall = proxyLap(t, { ...opt, aim: lean(share) });
      assert.ok(!wall.finished || wall.finishMs > line.finishMs * 1.1, `day ${d}: ${wall.finishMs} vs ${line.finishMs}`);
    }
    const par = createCar(t); // and the day's best lap has no use for them either
    let scrapes = 0;
    for (const i of decodeReplay(botsOf(d)[0].replay)) stepCar(t, par, i);
    for (const e of par.events) if (e.t === 'scrape') scrapes++;
    assert.ok(scrapes <= 1, `day ${d}: best lap touches walls ${scrapes} times`);
  }
});
