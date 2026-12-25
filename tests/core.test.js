import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as dm from '../public/shared/dmath.js';
import { hashString, makeRng } from '../public/shared/rng.js';
import { EPOCH_UTC_MS, dayNumber, dayKey, daySeed, msUntilNextDay } from '../public/shared/day.js';
import { generateTrack, locate, features, KERB_IN, KERB_OUT } from '../public/shared/track.js';
import { createCar, stepCar, cornerSpeed, TUNE, SIM_VERSION, IN_LEFT, IN_RIGHT, IN_BRAKE, IN_DRIFT } from '../public/shared/sim.js';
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
      assert.ok(Math.abs(t.curv[i]) <= 1 / 18, `day ${d} radius at ${i}`);
      assert.ok(t.hw[i] >= 6 && t.hw[i] <= 7.5);
      assert.ok(Math.abs(t.tx[i] ** 2 + t.ty[i] ** 2 - 1) < 1e-9);
      assert.ok(t.nx[i] === t.ty[i] && t.ny[i] === -t.tx[i]);
    }
    for (let i = 0; i < n; i += 2) for (let j = i + 2; j < n; j += 2) {
      if (Math.min(j - i, n - j + i) * step < 60) continue; // same corner
      const need = t.hw[i] + t.hw[j] + 2 * t.shoulder + 6;
      const q = (cx[i] - cx[j]) ** 2 + (cy[i] - cy[j]) ** 2;
      if (q < need * need) assert.fail(`day ${d}: ${i} and ${j} too close`);
    }
    for (let i = -25; i <= 130; i++) assert.ok(Math.abs(t.curv[(i + n) % n]) < 1 / 200, `day ${d} start not straight`);
    assert.ok(t.pads.length === 0 && t.shoulder >= 8 && t.shoulder <= 12);
    // curvature of the inside wall stays finite: the infield never folds over itself
    for (let i = 0; i < n; i++) assert.ok(Math.abs(t.curv[i]) * (t.hw[i] + t.shoulder) < 0.95, `day ${d} infield at ${i}`);
    assert.ok(t.drs.length >= 1 && t.drs.length <= 2);
    for (const { from, to } of t.drs) {
      const len = (to - from + n) % n;
      assert.ok(len * step >= 160, `day ${d} DRS ${len}`);
      for (let k = 0; k <= len; k++) assert.ok(Math.abs(t.curv[(from + k) % n]) < 1 / 390);
    }
    assert.ok(t.drs.some(({ from, to }) => from > to || from === 0), `day ${d}: no DRS across the line`);
    const mask = new Uint8Array(n);
    for (const { from, to, side } of t.kerbs) {
      const len = (to - from + n) % n;
      assert.ok((side === 1 || side === -1) && len >= 5 && len < 330);
      for (let k = 0; k <= len; k++) mask[(from + k) % n] |= side > 0 ? 1 : 2;
    }
    assert.deepEqual(mask, t.kerbAt);
    const f = features(t);
    assert.ok(f.straight >= 220 && f.corners.length >= 6, `day ${d} ${f.hairpins} ${f.straight}`);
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
  const k = ['x', 'y', 'heading', 'vx', 'vy', 'av', 'speed', 'slip', 'steer', 'charge', 'lateral', 'progress', 's', 'throttle', 'gear', 'rpm'];
  for (const f of k) if (!Number.isFinite(car[f])) assert.fail(`${f} = ${car[f]}`);

  if (Math.abs(car.lateral) > t.hw[car.idx] + t.shoulder + 0.5) assert.fail(`escaped: ${car.lateral}`);
  if (car.speed > 94 || car.gear < 1 || car.gear > 8 || car.rpm < 0 || car.rpm > 1) assert.fail(`${car.speed} ${car.gear} ${car.rpm}`);
  if (car.charge || car.boost || car.chargeTier) assert.fail('v1 leftovers');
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
  for (const d of [1, 2, 3, 4, 5, 6]) for (const inp of [0, IN_LEFT, IN_RIGHT, IN_LEFT | IN_BRAKE, IN_BRAKE, 7]) {
    const t = trackOf(d), car = createCar(t);
    let hits = 0;
    for (let i = 0; i < 120 * 60; i++) stepCar(t, car, inp), sane(t, car);
    for (const e of car.events) if (e.t === 'scrape' || e.t === 'wreck') hits++;
    if (inp & IN_BRAKE) assert.ok(car.speed < 1 && !hits, `day ${d} input ${inp}`); // BRAKE from the grid: stays put
    else assert.ok(hits > 0, `day ${d} input ${inp}`);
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
  while (car.speed < 200 / 3.6) { stepCar(t, car, 0); ticks++; }
  assert.ok(ticks / 120 > 3 && ticks / 120 < 5, `0-200 in ${ticks / 120}`);
  const lat = car.lateral, h = car.heading;
  for (let i = 0; i < 30; i++) stepCar(t, car, IN_LEFT);
  assert.ok(car.lateral > lat && car.steer > 0 && dm.wrapAngle(car.heading - h) < 0);
});

test('brakes, gears, DRS and events behave', () => {
  assert.equal(IN_DRIFT, IN_BRAKE);
  const t = trackOf(1), car = createCar(t), z = t.drs.find((d) => d.from > d.to);
  // flat out down the main straight: gears only go up, rpm is a sawtooth, the wing opens once
  let gear = 1;
  while (car.speed < 65) {
    stepCar(t, car, 0);
    assert.ok(car.gear >= gear && !car.braking && car.throttle > 0);
    if (car.gear === gear && car.speed > 5) assert.ok(car.rpm > 0.1);
    gear = car.gear;
  }
  assert.ok(gear >= 5 && car.drs);
  assert.equal(car.events.filter((e) => e.t === 'drs').length, 1);
  const ups = car.events.filter((e) => e.t === 'shift');
  assert.ok(ups.length === gear - 1 && ups.every((e, i) => e.up && e.gear === i + 2));
  stepCar(t, car, IN_BRAKE);
  assert.ok(!car.drs && car.braking && car.throttle === 0);
  stepCar(t, car, 0);
  assert.ok(!car.drs, 'one opening per zone');
  assert.ok(car.idx < z.to);

  // 300 → 100 km/h in a sane distance, straight ahead
  const c = place(t, 0, 0, 0, 300 / 3.6), x0 = c.x, y0 = c.y;
  gear = 9;
  while (c.speed > 100 / 3.6) { stepCar(t, c, IN_BRAKE); assert.ok(c.gear <= gear || c.tick < 60); if (c.tick >= 60) gear = c.gear; }
  const m = Math.sqrt((c.x - x0) ** 2 + (c.y - y0) ** 2);
  assert.ok(m > 70 && m < 120, `300-100 in ${m} m`);
  assert.ok(c.gear >= 2 && c.gear <= 4, `gear ${c.gear}`);
  assert.ok(!c.events.some((e) => e.t === 'lock'), 'no lock-up in a straight line');
  for (const [v, r] of [[25, 23], [50, 64], [80, 112]]) assert.ok(cornerSpeed(r) > v * 0.95 && cornerSpeed(r) < v * 1.15, `${r}: ${cornerSpeed(r)}`);

  // the wing only ever opens inside a zone, on tarmac, off the brakes; retired events never fire
  for (const d of [1, 2, 3, 4, 5, 6]) {
    const tr = trackOf(d), b = createCar(tr);
    for (const i of decodeReplay(botsOf(d)[0].replay)) {
      stepCar(tr, b, i);
      if (b.drs) assert.ok(!b.braking && b.surface !== 1 && tr.drs.some(({ from, to }) => (from <= to ? b.idx >= from && b.idx <= to : b.idx >= from || b.idx <= to)));
      const over = Math.abs(b.lateral) - tr.hw[b.idx];
      if (b.surface === 2) assert.ok(over > -KERB_IN && over <= KERB_OUT);
      if (b.surface === 0) assert.ok(over <= 0);
    }
    for (const e of b.events) assert.ok(['cp', 'finish', 'scrape', 'offtrack', 'drs', 'lock', 'shift'].includes(e.t), e.t);
    assert.ok(b.events.filter((e) => e.t === 'drs').length >= 1);
  }
});

// Human stand-in: steers at a point on the centreline (or `aim(track, idx)` metres left of it),
// decides every `period` ticks and has each decision take effect `delay` ticks later. With `brake`
// it brakes for the bends it sees up to 90 m ahead: brake = share of the true corner speed it
// thinks is safe, give or take `slop`; `lag` = how much of its own reaction time it allows for;
// `timid` = slows to corner speed as soon as a bend is in sight.
function proxyLap(t, { period = 12, delay = 0, look, k, noise = 0, aim = () => 0, seed = 1, brake = 0, slop = 0,
  power = 22, lag = 12, timid = false, watch = null, until = 1e9 }) {
  const car = createCar(t), queue = [], rng = makeRng(seed);
  let inp = 0, mood = 1, off = 0;
  while (!car.finished && !car.wrecked && car.tick < 120 * 85 && car.s < until) {
    if (car.tick % period === 0) {
      const v = car.speed, j = (car.idx + Math.round(look + v * k)) % t.n, to = aim(t, j);
      const e = dm.wrapAngle(car.heading - Math.atan2(t.cy[j] + t.ny[j] * to - car.y, t.cx[j] + t.nx[j] * to - car.x));
      let out = e > 0.05 ? IN_LEFT : e < -0.05 ? IN_RIGHT : 0;
      if (brake) {
        if (rng.chance(0.05)) mood = 1 + rng.range(-slop, slop);
        let safe = 999;
        for (let a = 0; a < 90; a += 3) {
          const c = Math.abs(t.curv[(car.idx + a) % t.n]);
          if (c < 1 / 250) continue;
          const vs = cornerSpeed(1 / c) * brake;
          safe = Math.min(safe, timid ? vs : Math.sqrt(vs * vs + 2 * power * Math.max(0, a - v * (delay + lag) / 120)));
        }
        if (v > safe * mood) out |= IN_BRAKE;
      }
      if (rng.chance(noise)) out = [0, IN_LEFT, IN_RIGHT, IN_BRAKE][rng.int(4)];
      queue.push([car.tick + delay, out]);
    }
    while (queue.length && queue[0][0] <= car.tick) inp = queue.shift()[1];
    stepCar(t, car, inp);
    if (car.surface === 1) off++;
    if (watch) watch(car);
  }
  car.offSeconds = off / 120;
  return car;
}
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
function field(opt) {
  const cars = DAYS.map((d) => proxyLap(trackOf(d), { ...opt, seed: d }));
  const done = cars.map((c, i) => [c, trackOf(DAYS[i])]).filter(([c]) => c.finished);
  return { n: done.length, rel: median(done.map(([c, t]) => c.finishMs / t.parMs)), gap: median(done.map(([c, t]) => c.finishMs - t.parMs)),
    off: median(cars.map((c) => c.offSeconds)) };
}
const NOVICE = { look: 12, k: 0.5, brake: 0.9, slop: 0.12 };

test('human-like drivers who brake for corners get round, slow reactions and slips included', () => {
  const cases = [ // [min finishers of 40, max median × par, driver]
    [40, 1.25, { period: 6, look: 10, k: 0.3, brake: 0.92 }],
    [38, 1.33, { ...NOVICE, delay: 18, look: 14, k: 0.65 }],
    [38, 1.45, { ...NOVICE, delay: 18 }],
    [38, 1.5, { ...NOVICE, delay: 18, noise: 0.05 }],
    [38, 1.6, { ...NOVICE, delay: 18, brake: 1.02, slop: 0.15, power: 30, lag: 0 }], // brakes too late
    [34, 1.6, { ...NOVICE, delay: 24 }],
    [34, 1.6, { ...NOVICE, delay: 24, noise: 0.05 }],
    [24, 1.7, { ...NOVICE, delay: 30 }],
  ];
  for (const [min, slowest, opt] of cases) {
    const r = field(opt);
    assert.ok(r.n >= min && r.rel < slowest && r.rel > 1.08, `${JSON.stringify(opt)}: ${JSON.stringify(r)}`);
    if (!opt.delay) assert.ok(r.off < 0.3, `tidy driver off the road for ${r.off} s`);
  }
});

test('never braking gets you round but is never competitive; braking far too early is safe', () => {
  for (const delay of [18, 24]) {
    const never = field({ look: 12, k: 0.5, delay }), brakes = field({ ...NOVICE, look: 14, k: 0.65, delay });
    assert.ok(never.n >= 28 && never.gap > 8000 && never.rel > brakes.rel + 0.08, `${JSON.stringify(never)} vs ${JSON.stringify(brakes)}`);
  }
  const never = field({ period: 6, look: 10, k: 0.3 }), tidy = field({ period: 6, look: 10, k: 0.3, brake: 0.92 });
  assert.ok(never.rel > tidy.rel + 0.08, `${never.rel} vs ${tidy.rel}`);
  const timid = field({ ...NOVICE, delay: 24, brake: 0.72, slop: 0.1, timid: true });
  assert.ok(timid.n === 40 && timid.rel > 1.35 && timid.rel < 1.75, JSON.stringify(timid));
});

test('300 km/h is controllable: straights and flat sweepers without sawing', () => {
  // endless synthetic roads: straight, then a constant-radius bend
  const road = (R) => {
    const n = 2600, a = () => new Float64Array(n);
    const t = { n, step: 1, length: n, cx: a(), cy: a(), tx: a(), ty: a(), nx: a(), ny: a(), curv: a(), hw: a().fill(6.5), shoulder: 9,
      kerbAt: new Uint8Array(n), drs: [], pads: [], checkpoints: [2500, 2550], start: { x: 0, y: 0, heading: 0 } };
    let h = 0, x = 0, y = 0;
    for (let i = 0; i < n; i++) {
      t.curv[i] = Math.max(0, Math.min(1, (i - 900) / 30, (1500 - i) / 30)) / R;
      t.cx[i] = x; t.cy[i] = y; t.tx[i] = Math.cos(h); t.ty[i] = Math.sin(h); t.nx[i] = t.ty[i]; t.ny[i] = -t.tx[i];
      h -= t.curv[i]; x += Math.cos(h); y += Math.sin(h);
    }
    return t;
  };
  for (const delay of [18, 24, 30]) for (const R of [170, 250]) {
    const t = road(R), car = place(t, 5, 2.5, 0.03, 87), q = [];
    let inp = 0, wide = 0, bend = 0, slow = 99;
    while (car.s < 1700) {
      if (car.tick % 12 === 0) {
        const j = car.idx + Math.round(12 + car.speed * 0.5), e = dm.wrapAngle(car.heading - Math.atan2(t.cy[j] - car.y, t.cx[j] - car.x));
        q.push([car.tick + delay, e > 0.05 ? IN_LEFT : e < -0.05 ? IN_RIGHT : 0]);
      }
      while (q.length && q[0][0] <= car.tick) inp = q.shift()[1];
      stepCar(t, car, inp);
      if (car.s > 500 && car.s < 900) wide = Math.max(wide, Math.abs(car.lateral));
      if (car.s > 900) { bend = Math.max(bend, Math.abs(car.lateral)); slow = Math.min(slow, car.speed); }
    }
    assert.ok(wide < 3, `delay ${delay}: wanders ${wide} m on a straight`);
    assert.ok(bend < 7 && slow > 60, `delay ${delay} R ${R}: ${bend} m off centre, ${slow} m/s`);
  }
});

test('cutting across the grass does not pay', () => {
  // For every slow or medium corner: drivers told to go 2.5-8.5 m beyond the edge at the apex, in many
  // variations, against the best bot, from one speed peak of the best lap to the next.
  const margins = [];
  for (const d of DAYS.slice(0, 10)) {
    const t = trackOf(d), f = features(t);
    const log = () => ({ time: new Float64Array(t.n).fill(NaN), v: new Float64Array(t.n), deep: new Uint8Array(t.n), grass: new Uint8Array(t.n), s: 0 });
    const note = (l, c) => {
      const i = c.idx;
      if (!c.wrecked && !c.finished) l.s = c.s;
      if (l.time[i] > 0) return;
      l.time[i] = c.tick / 120; l.v[i] = c.speed; l.grass[i] = c.surface === 1 ? 1 : 0;
      l.deep[i] = Math.abs(c.lateral) > t.hw[i] + 2 ? 1 : 0;
    };
    const fill = (l) => { for (let i = 1; i < t.n; i++) if (!(l.time[i] > 0)) { l.time[i] = l.time[i - 1]; l.v[i] = l.v[i - 1]; } return l; };
    const ace = log(), car = createCar(t);
    for (const i of decodeReplay(botsOf(d)[0].replay)) { stepCar(t, car, i); note(ace, car); }
    fill(ace);
    const peak = (i) => { for (let k = -12; k <= 12; k++) if (ace.v[i + k] > ace.v[i]) return false; return true; };
    for (const c of f.corners) {
      if (c.peak < 1 / 130) continue;
      const m = (f.origin + c.apex) % t.n, half = (c.to - c.from) >> 1;
      let a = m - 8, b = m + half + 30, best = 1e9;
      while (a > 20 && !peak(a)) a--;
      while (b < t.n - 14 && !peak(b)) b++;
      if (a < 30 || b >= t.n - 14) continue;
      for (const reach of [2.5, 5.5, 8.5]) for (const pad of [10, 30]) for (const look of [8, 14]) for (const brake of [0.95, 1.2, 0]) {
        const off = new Float64Array(t.n), l = log();
        for (let k = c.from - pad; k <= c.to + pad; k++) {
          const i = ((f.origin + k) % t.n + t.n) % t.n;
          off[i] = c.sign * Math.min(1, (k - c.from + pad) / pad, (c.to + pad - k) / pad) * (t.hw[i] + reach);
        }
        proxyLap(t, { period: 4, look, k: 0.2, brake, aim: (_, j) => off[j], watch: (x) => note(l, x), until: b + 6 });
        fill(l);
        if (l.s < b + 5 || l.grass[b] || l.deep.subarray(a, b).reduce((x, y) => x + y, 0) < 4) continue;
        best = Math.min(best, l.time[b] - l.time[a] - ace.time[b] + ace.time[a] + Math.max(0, ace.v[b] - l.v[b]) * 0.03);
      }
      margins.push(best);
    }
  }
  margins.sort((x, y) => x - y);
  const wins = margins.filter((x) => x < 0).length, info = `${margins.length} corners, ${wins} quicker cut, best ${margins[0].toFixed(2)} s, median ${median(margins).toFixed(2)} s`;
  assert.ok(margins.length > 60 && wins <= margins.length * 0.06 && margins[0] > -0.4 && median(margins) > 0.7, info);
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
      for (const inp of [0, IN_LEFT, IN_RIGHT]) {
        const c = place(t, i, side * (t.hw[i] + t.shoulder - 1), side * rel);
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
    while (h < t.n - 60 && Math.abs(t.curv[h]) < 1 / 30) h++;
    if (h >= t.n - 60) continue;
    for (const inp of [0, IN_LEFT, IN_RIGHT]) {
      const c = place(t, h - 12, 0, 0, 34);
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
  assert.ok(tried > 45, `${tried}`);
});

test('walls: square hits wreck, the rest cost speed', () => {
  const t = trackOf(1);
  const hit = (v, rel) => { // from mid straight, straight at the left wall
    const c = place(t, 5, 5, rel, v);
    for (let k = 0; k < 600 && !c.events.some((e) => e.t === 'scrape' || e.t === 'wreck'); k++) stepCar(t, c, 0);
    return c;
  };
  assert.ok(hit(75, 1.3).wrecked && hit(70, 1.57).wrecked);
  assert.ok(!hit(30, 1.57).wrecked);
  let last = 99;
  for (const rel of [0.3, 0.5, 0.65]) {
    const c = hit(70, rel), before = c.events.find((e) => e.t === 'scrape').sp;
    assert.ok(!c.wrecked, `rel ${rel}`);
    assert.ok(before - c.speed > before * dm.dsin(rel) * 0.5, `rel ${rel}: ${before} → ${c.speed}`);
    assert.ok(c.speed < last); last = c.speed; // the squarer the hit, the slower the exit
  }
});

test('no wall-riding: leaning on the outer wall through bends is far slower', () => {
  const lean = (share) => (t, j) => {
    let c = 0;
    for (let q = -10; q <= 10; q++) c += t.curv[(j + q + t.n) % t.n] / 21;
    return Math.abs(c) < 1 / 100 ? 0 : (c > 0 ? -1 : 1) * share * (t.hw[j] + t.shoulder);
  };
  for (const d of DAYS.slice(0, 20)) {
    const t = trackOf(d), opt = { period: 4, look: 10, k: 0.3, brake: 0.92 };
    const line = proxyLap(t, opt);
    const flat = { ...opt, brake: 0 };
    assert.ok(line.finished);
    for (const share of [1, 1.3]) {
      for (const o of [opt, flat]) {
        const wall = proxyLap(t, { ...o, aim: lean(share) });
        assert.ok(!wall.finished || wall.finishMs > line.finishMs * 1.1, `day ${d}: ${wall.finishMs} vs ${line.finishMs}`);
      }
    }
    const par = createCar(t); // and the day's best lap has no use for them either
    let scrapes = 0;
    for (const i of decodeReplay(botsOf(d)[0].replay)) stepCar(t, par, i);
    for (const e of par.events) if (e.t === 'scrape') scrapes++;
    assert.ok(scrapes <= 1, `day ${d}: best lap touches walls ${scrapes} times`);
  }
});
