// The car. One fixed 120 Hz tick; everything a run does follows from its input bitmasks.
//
// Screen convention: world y is drawn downward, heading 0 = +x and grows clockwise on screen.
// "Left" is always the driver's left as seen on screen, so a left turn DECREASES heading.
// Internally yaw rate, slip and steer are left-positive; car.av is d(heading)/dt.
import { dsin, dcos, datan2, clamp, wrapAngle } from './dmath.js';
import { locateInto } from './track.js';

export const SIM_VERSION = 2;
export const TICK_HZ = 120;
export const DT = 1 / 120;
export const IN_LEFT = 1, IN_RIGHT = 2, IN_DRIFT = 4;

export const TUNE = {
  topSpeed: 46, accel: 20.5,            // m/s, m/s²: 0→40 in about 3 s
  boostTop: 57, boostAccel: 36,
  shoulderTop: 25, shoulderMaxDecel: 26,
  steerRate: 9, steerReturn: 13,        // digital key → smoothed steer (1/s)
  gripR0: 7, gripA: 56,                 // grip turn radius = R0 + v²/A
  gripSnap: 14, snapA: 125,             // velocity re-aligning with heading (1/s, capped m/s²)
  selfAlign: 5,
  steerScrub: 0.48,
  driftA: 80, driftSat: 0.55,           // path-turning accel, slip angle at which it saturates
  driftAngle: 0.74, driftNeutral: 0.2,  // slip aimed for at full steer / no steer
  driftKp: 7, driftBleed: 0.5,
  driftMinSpeed: 16, driftFloor: 28,     // below driftFloor m/s the pivot stops getting quicker (no donuts)
  settleBrake: 20,                      // DRIFT held without steering
  tierTime: [0.5, 1.1, 1.9],
  tierBoost: [0, 0.4, 0.8, 1.3],        // seconds of boost
  tierKick: [0, 1.5, 2.5, 3.5],         // instant m/s
  padBoost: 0.75, padKick: 2,
  // Walls punish, they rarely kill: only a fast, nearly square hit ends the run. Anything else
  // bounces, costs speed in proportion to the impact and leaves the engine choking for a moment.
  wreckSpeed: 29, wreckAngle: 0.7,      // wall-normal m/s AND normal share of |v| needed to wreck
  wallBounce: 0.25, wallLoss: 0.9,      // restitution; |v| lost per m/s of normal speed
  wallFriction: 20, bodyRadius: 0.9,    // m/s² while touching
  dazePer: 0.05, dazeMax: 0.9, dazeAccel: 0.3, // seconds per normal m/s; share of throttle left
};
const T = TUNE;
const T3 = T.tierTime[2];

/** Tightest grip-mode path radius at speed v (full steer, no drift). */
export function gripRadius(v) {
  return T.gripR0 + v * v / T.gripA;
}

const loc = { idx: 0, lateral: 0, dist: 0, s: 0 };

export function createCar(track) {
  const { x, y, heading } = track.start;
  locateInto(track, x, y, 0, loc);
  let s = loc.s;
  if (s > track.length / 2) s -= track.length;
  return {
    x, y, heading, vx: 0, vy: 0, av: 0,
    speed: 0, slip: 0, steer: 0,
    drifting: false, charge: 0, chargeTier: 0, boost: 0, surface: 0,
    idx: loc.idx, lateral: loc.lateral, progress: 0, tick: 0, cp: 0,
    splits: [], finished: false, finishMs: 0, wrecked: false, wreckTick: -1,
    events: [],
    // internal
    s,                 // signed distance from the start line, un-wrapped (never clamped)
    driftDir: 0,       // +1 drifting left, -1 right
    driftIdle: 0,      // seconds spent holding DRIFT with almost no slip
    daze: 0,           // seconds of reduced throttle left after a wall hit
    lastScrape: -999,
    padOn: -1,
  };
}

export function stepCar(track, car, input) {
  const live = !car.finished && !car.wrecked;
  if (!live) input = car.finished && !car.wrecked ? coastInput(track, car) : 0;
  car.tick++;

  // --- steer smoothing
  const want = (input & IN_LEFT ? 1 : 0) - (input & IN_RIGHT ? 1 : 0);
  const rate = (want === 0 || want * car.steer < 0 ? T.steerReturn : T.steerRate) * DT;
  car.steer += clamp(want - car.steer, -rate, rate);
  const steer = car.steer;

  let v = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  let cosH = dcos(car.heading), sinH = dsin(car.heading);
  // slip: how far the nose points left of the direction of travel
  let beta = v > 0.5
    ? datan2(car.vy * cosH - car.vx * sinH, car.vx * cosH + car.vy * sinH) : 0;

  let yaw = -car.av; // left-positive
  const held = (input & IN_DRIFT) !== 0;

  if (car.wrecked) {
    v = Math.max(0, v - 22 * DT);
    yaw *= 1 - 1.6 * DT;
    if (v < 0.5) yaw *= 1 - 6 * DT;
    scaleTo(car, v);
  } else {
    updateDrift(car, held, want, steer, v, beta);

    // --- yaw and path turning
    let path; // rad/s the velocity vector turns toward the nose
    const vSafe = Math.max(v, 4);
    if (car.drifting) {
      const f = clamp(beta / T.driftSat, -1, 1);
      path = f * T.driftA / Math.max(v, T.driftFloor);
      const aim = steer * T.driftAngle + car.driftDir * T.driftNeutral * (1 - Math.abs(steer));
      const yawWant = clamp(path + T.driftKp * (aim - beta), -5.5, 5.5);
      yaw += (yawWant - yaw) * 16 * DT;
    } else {
      const cap = T.snapA / vSafe;
      path = clamp(beta * T.gripSnap, -cap, cap);
      // leaving a slide the nose also swings back toward the direction of travel, so the exit
      // line is roughly half way between the two instead of wherever the nose happened to point
      const slide = beta > 0.12 ? beta - 0.12 : beta < -0.12 ? beta + 0.12 : 0;
      const yawWant = steer * v / gripRadius(v) - T.selfAlign * Math.min(1, v / 10) * slide;
      yaw += (yawWant - yaw) * 15 * DT;
    }
    // rotate velocity (left turn = decreasing angle)
    const da = -path * DT;
    const c = dcos(da), s = dsin(da);
    let vx = car.vx * c - car.vy * s, vy = car.vx * s + car.vy * c;

    // --- longitudinal
    const off = car.surface === 1;
    let top = T.topSpeed, acc = T.accel;
    if (car.boost > 0) { top = T.boostTop; acc = T.boostAccel; }
    if (off) { top = car.boost > 0 ? T.shoulderTop + 6 : T.shoulderTop; acc = T.accel; }
    if (car.finished) { top = 18; acc = 9; }
    if (car.daze > 0) { acc *= T.dazeAccel; car.daze -= DT; }
    let a = acc * (1 - (v * v) / (top * top));
    if (off) a = Math.max(a, -T.shoulderMaxDecel);
    else a = Math.max(a, -14);

    let loss = 0; // m/s² taken off |v|
    if (car.drifting) {
      const sb = dsin(beta);
      loss += T.driftBleed * v * sb * sb;
    } else {
      const q = v / T.topSpeed;
      loss += T.steerScrub * v * steer * steer * q * q;
      if (held && live && want === 0) {
        loss += T.settleBrake * clamp(v / 20, 0, 1);
        if (a > 0) a *= 0.35;
      }
    }
    if (beta > 1.57 || beta < -1.57) loss += 4 * v; // sliding backwards: kill it fast
    if (a >= 0) { vx += cosH * a * DT; vy += sinH * a * DT; } else loss -= a;
    v = Math.sqrt(vx * vx + vy * vy);
    if (v > 1e-6) {
      const k = Math.max(0, v - loss * DT) / v;
      vx *= k; vy *= k;
    }
    car.vx = vx; car.vy = vy;
  }

  car.heading = wrapAngle(car.heading - yaw * DT);
  car.av = -yaw;
  car.x += car.vx * DT;
  car.y += car.vy * DT;
  if (car.boost > 0) car.boost = Math.max(0, car.boost - DT);

  // --- where are we now?
  locateInto(track, car.x, car.y, car.idx, loc);
  collideWall(track, car, live);

  const L = track.length;
  const sPrev = car.s;
  let ds = loc.s - (sPrev - L * Math.floor(sPrev / L));
  if (ds > L / 2) ds -= L; else if (ds < -L / 2) ds += L;
  car.s = sPrev + ds;
  car.idx = loc.idx;
  car.lateral = loc.lateral;

  const surf = Math.abs(loc.lateral) > track.hw[loc.idx] ? 1 : 0;
  if (surf === 1 && car.surface === 0 && live) car.events.push({ t: 'offtrack' });
  car.surface = surf;

  if (live && !car.wrecked) {
    hitPads(track, car);
    advance(track, car, sPrev);
  }

  car.speed = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  if (car.speed > 0.5) {
    cosH = dcos(car.heading); sinH = dsin(car.heading);
    car.slip = datan2(car.vy * cosH - car.vx * sinH, car.vx * cosH + car.vy * sinH);
  } else car.slip = 0;
}

function scaleTo(car, v) {
  const cur = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  const k = cur > 1e-6 ? v / cur : 0;
  car.vx *= k; car.vy *= k;
}

function updateDrift(car, held, want, steer, v, beta) {
  if (!car.drifting) {
    // a key must be down: DRIFT pressed just after letting go of the wheel means brake
    if (held && want * steer > 0.3 && v > T.driftMinSpeed) {
      car.drifting = true;
      car.driftDir = steer > 0 ? 1 : -1;
      car.driftIdle = 0;
      car.charge = 0;
      car.chargeTier = 0;
    }
    return;
  }
  // counter-steering through zero slip swings the drift the other way; half the charge survives
  if (beta * car.driftDir < -0.06 && steer * car.driftDir < 0) {
    car.driftDir = -car.driftDir;
    car.charge *= 0.5;
    car.chargeTier = tierOf(car.charge * T3);
  }
  const ab = Math.abs(beta);
  car.driftIdle = ab < 0.1 && Math.abs(steer) < 0.3 ? car.driftIdle + DT : 0;

  if (!held || v < T.driftMinSpeed * 0.7 || car.driftIdle > 0.25) {
    const tier = car.chargeTier;
    endDrift(car);
    if (!held && tier > 0) {
      car.boost = Math.max(car.boost, T.tierBoost[tier]);
      kick(car, T.tierKick[tier]);
      car.events.push({ t: 'boost', tier });
    }
    return;
  }
  if (car.surface === 0) {
    const gain = clamp((ab - 0.12) / 0.3, 0, 1);
    car.charge = Math.min(1, car.charge + gain * DT / T3);
    const tier = tierOf(car.charge * T3);
    if (tier > car.chargeTier) car.events.push({ t: 'tier', tier });
    car.chargeTier = tier;
  }
}

function endDrift(car) {
  car.drifting = false; car.driftDir = 0; car.charge = 0; car.chargeTier = 0;
}

function tierOf(t) {
  t += 1e-9;
  return t >= T.tierTime[2] ? 3 : t >= T.tierTime[1] ? 2 : t >= T.tierTime[0] ? 1 : 0;
}

function kick(car, dv) {
  const v = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  if (v > 1) scaleTo(car, Math.max(v, Math.min(v + dv, T.boostTop)));
}

function collideWall(track, car, live) {
  const i = loc.idx;
  const lim = track.hw[i] + track.shoulder - T.bodyRadius;
  if (Math.abs(loc.lateral) <= lim) return;
  const side = loc.lateral > 0 ? 1 : -1;
  const ox = track.nx[i] * side, oy = track.ny[i] * side; // into the wall
  const pen = Math.abs(loc.lateral) - lim;
  car.x -= ox * pen; car.y -= oy * pen;
  loc.lateral = side * lim;

  const vn = car.vx * ox + car.vy * oy;
  if (vn <= 0) return;
  const sp = Math.sqrt(car.vx * car.vx + car.vy * car.vy);

  if (live && vn > T.wreckSpeed && vn > sp * T.wreckAngle) {
    car.wrecked = true;
    car.wreckTick = car.tick;
    endDrift(car); car.boost = 0;
    car.events.push({ t: 'wreck', x: car.x, y: car.y, h: car.heading, sp });
    car.vx = (car.vx - ox * vn * 1.35) * 0.6;
    car.vy = (car.vy - oy * vn * 1.35) * 0.6;
    const along = car.vx * track.tx[i] + car.vy * track.ty[i];
    car.av = (along >= 0 ? 1 : -1) * side * Math.min(11, 4 + vn * 0.3);
    return;
  }

  endDrift(car); car.boost = 0;
  if (vn > 1.2) car.daze = Math.min(T.dazeMax, Math.max(car.daze, vn * T.dazePer));
  // slide along the wall: normal part reflected, the rest scrubbed by impact and friction, but
  // never below a crawl so that a car cannot be glued in place
  car.vx -= ox * vn; car.vy -= oy * vn;
  const vt = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  if (vt > 5) scaleTo(car, Math.max(5, vt - vn * T.wallLoss - T.wallFriction * DT));
  car.vx -= ox * vn * T.wallBounce; car.vy -= oy * vn * T.wallBounce;

  // swing the nose along the wall so the car slides instead of digging in; at a crawl it always
  // swings toward the lap direction, whatever is being held, so nobody ends up stuck
  const cosH = dcos(car.heading), sinH = dsin(car.heading);
  const into = cosH * ox + sinH * oy;
  const facing = cosH * track.tx[i] + sinH * track.ty[i];
  const crawl = sp < 12;
  if (into > 0 || (facing < 0 && crawl)) {
    const fwd = facing >= 0 || crawl ? 1 : -1;
    // left wall while facing forward → rotate right (+heading)
    car.heading = wrapAngle(car.heading + side * fwd * (Math.max(0, into) * 5 + (crawl ? 2 : 0.6)) * DT);
    if (crawl && facing < 0) scaleTo(car, Math.min(sp, 2)); // hold still while it comes round
  }

  if (live) {
    const since = car.tick - car.lastScrape;
    if ((vn > 1.2 && since >= 30) || (sp > 10 && since >= 60)) {
      car.lastScrape = car.tick;
      car.events.push({ t: 'scrape', x: car.x, y: car.y, h: car.heading, sp });
    }
  }
}

function hitPads(track, car) {
  let on = -1;
  for (let k = 0; k < track.pads.length; k++) {
    const p = track.pads[k];
    const i = p.idx;
    const dx = car.x - p.x, dy = car.y - p.y;
    const a = dx * track.tx[i] + dy * track.ty[i], b = dx * track.nx[i] + dy * track.ny[i];
    if (Math.abs(a) <= p.halfLen + 1 && Math.abs(b) <= p.halfWid + 0.6) on = k;
  }
  if (on >= 0 && on !== car.padOn) {
    car.boost = Math.max(car.boost, T.padBoost);
    kick(car, T.padKick);
    car.events.push({ t: 'pad' });
  }
  car.padOn = on;
}

function advance(track, car, sPrev) {
  const s = car.s;
  if (s > car.progress) car.progress = Math.min(s, track.length);
  const target = car.cp < 2 ? track.checkpoints[car.cp] * track.step : track.length;
  if (s < target || sPrev >= target) return;
  const frac = clamp((target - sPrev) / (s - sPrev), 0, 1);
  const ms = Math.round((car.tick - 1 + frac) * 1000 / TICK_HZ);
  if (car.cp < 2) {
    car.splits.push(ms);
    car.events.push({ t: 'cp', i: car.cp, ms });
    car.cp++;
  } else {
    car.finished = true;
    car.finishMs = ms;
    car.events.push({ t: 'finish', ms });
    endDrift(car);
  }
}

// After the flag the car cruises itself round the circuit, purely for show.
function coastInput(track, car) {
  const j = (car.idx + 14) % track.n;
  const e = wrapAngle(car.heading - datan2(track.cy[j] - car.y, track.cx[j] - car.x));
  return e > 0.06 ? IN_LEFT : e < -0.06 ? IN_RIGHT : 0;
}

