// The car: a formula-style single-seater on downforce. One fixed 120 Hz tick; everything a run does
// follows from its input bitmasks. The throttle is automatic: flat out unless BRAKE is held.
//
// Screen convention: world y is drawn downward, heading 0 = +x and grows clockwise on screen.
// "Left" is always the driver's left as seen on screen, so a left turn DECREASES heading.
// Internally yaw rate, slip and steer are left-positive; car.av is d(heading)/dt.
import { dsin, dcos, datan2, clamp, wrapAngle } from './dmath.js';
import { locateInto, KERB_IN, KERB_OUT } from './track.js';

export const SIM_VERSION = 3;
export const TICK_HZ = 120;
export const DT = 1 / 120;
export const IN_LEFT = 1, IN_RIGHT = 2, IN_BRAKE = 4;
export const IN_DRIFT = IN_BRAKE; // v1 name of the third button

export const TUNE = {
  topSpeed: 88, drsTop: 93, accel: 15,       // m/s, m/s²: 0→200 km/h in about 4 s
  // cornering: lateral m/s² available = latBase + latAero·v² (3 g in a hairpin, 6 g flat out)
  latBase: 30, latAero: 0.0045, turnR0: 3.5, // turnR0: steering-lock limit at walking pace
  rearSpare: 1.12,                           // the rear holds this much more than the front asks for
  brakeBase: 16.5, brakeAero: 0.0043,        // m/s², same shape: ≈ 5 g at top speed
  brakeRise: 9, brakeFall: 14,               // pedal pressure (1/s)
  brakeSteer: 0.3, steerBrake: 0.25,        // turn-in lost to braking, braking lost to turning
  throttleRise: 8,
  steerSlow: 6.5, steerFast: 4,             // key → smoothed steer (1/s) at 15 and 80 m/s
  returnSlow: 13, returnFast: 9,
  yawRate: 13, snap: 15, selfAlign: 2.6,
  steerDrive: 0.9, steerScrub: 0.0016,      // throttle and speed used up by the front tyres
  // steering aid: compares the direction of travel with the lap direction aidTime ahead. Hands off on a
  // straight or sweeper the car settles parallel to it; a held key loses bite once the car already points
  // well past that direction (aidFrom..aidFrom+aidSpan rad) and never turns much tighter than the road
  // nearby asks (aidStraight + aidBend·need); both stop late key releases turning into weaving
  aidTime: 0.3, straighten: 3, aidFrom: 0.09, aidSpan: 0.22, aidFloor: 0.25, aidStraight: 0.35, aidBend: 1,
  // fast sweepers carry the car round most of the way (as if banked), so at 300 km/h the keys trim the
  // line instead of making it; fades out between bends of radius camberR1 and camberR0, slow corners get none
  camber: 0.75, camberR0: 70, camberR1: 130,
  runoffTop: 25, runoffDrive: 0.6, runoffDecel: 36, runoffGrip: 0.5, runoffBrake: 0.5,
  // grass and gravel stick to the tyres: leaving the road costs drive (and a little grip) for a while
  // after coming back, so short cuts do not pay
  dirtUp: 5, dirtDown: 0.5, dirtDrive: 0.85, dirtGrip: 0.14, // 1/s; share lost at dirt = 1
  kerbGrip: 0.95, kerbRear: 0.93,
  lockBrake: 0.88, lockGrip: 0.85,
  powerSlide: 0.38,                          // rear grip lost on kerb/run-off, full lock, full throttle
  drsMinSpeed: 25,
  slideAngle: 0.09,                          // |slip| that counts as visibly sliding
  gearTop: [17, 27, 37, 48, 59, 71, 83, 95], // speed at the limiter in each gear
  cruise: 26,                                // after the flag
  // Walls punish, they rarely kill: only a fast, nearly square hit ends the run. Anything else
  // bounces, costs speed in proportion to the impact and leaves the engine choking for a moment.
  wreckSpeed: 33, wreckAngle: 0.74,      // wall-normal m/s AND normal share of |v| needed to wreck
  wallBounce: 0.2, wallLoss: 1.2,       // restitution; |v| lost per m/s of normal speed
  wallFriction: 34, bodyRadius: 1,      // m/s² while touching (less at a crawl)
  dazePer: 0.08, dazeMax: 1.8, dazeAccel: 0.4, // seconds per normal m/s; share of throttle left
};
const T = TUNE;

/** Lateral acceleration the tyres can give on tarmac at speed v. */
export function latGrip(v) {
  return T.latBase + T.latAero * v * v;
}

/** Straight-line braking on tarmac at speed v, without drag. */
export function brakeForce(v) {
  return T.brakeBase + T.brakeAero * v * v;
}

/** Tightest path radius at speed v (full steer, off the brakes). */
export function gripRadius(v) {
  return T.turnR0 + v * v / latGrip(v);
}

/** Speed at which full steer just holds radius r (capped at 200 for bends that are flat out). */
export function cornerSpeed(r) {
  const q = Math.max(r - T.turnR0, 1), d = 1 - T.latAero * q;
  return d < 0.01 ? 200 : Math.min(200, Math.sqrt(T.latBase * q / d));
}

/** The wheel is progressive: a brief tap moves the car much less than holding the key. */
export function steerBite(s) {
  return s * (0.55 + 0.45 * Math.abs(s));
}

/** Steering a sweeper does by itself at sample i, as a share of full steer at speed v (+ = left). */
export function camber(track, i, v) {
  const k = track.curv[(i + Math.round(v * 0.08 / track.step)) % track.n], r = 1 / Math.max(Math.abs(k), 1e-4);
  const w = clamp((r - T.camberR0) / (T.camberR1 - T.camberR0), 0, 1);
  return k * gripRadius(v) * T.camber * w * clamp((v - 20) / 20, 0, 1);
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
    throttle: 0, braking: false, gear: 1, rpm: IDLE, drs: false, lock: false,
    idx: loc.idx, lateral: loc.lateral, progress: 0, tick: 0, cp: 0,
    splits: [], finished: false, finishMs: 0, wrecked: false, wreckTick: -1,
    events: [],
    // internal
    s,                 // signed distance from the start line, un-wrapped (never clamped)
    dirt: 0,           // 0..1 muck on the tyres after leaving the road
    pedal: 0,          // smoothed brake pressure 0..1
    drsZone: -1,       // zone the wing was last opened in: one opening per pass
    daze: 0,           // seconds of reduced throttle left after a wall hit
    lastScrape: -999, lastLock: -999, lastShift: -999, lastOff: -999,
  };
}

export function stepCar(track, car, input) {
  const live = !car.finished && !car.wrecked;
  if (!live) input = car.finished && !car.wrecked ? coastInput(track, car) : 0;
  car.tick++;

  let v = Math.sqrt(car.vx * car.vx + car.vy * car.vy);

  // --- controls. The wheel gets slower with speed so that a tap at 300 km/h is a nudge
  const want = (input & IN_LEFT ? 1 : 0) - (input & IN_RIGHT ? 1 : 0);
  const fast = clamp((v - 15) / 65, 0, 1);
  const rate = (want === 0 || want * car.steer < 0
    ? T.returnSlow + (T.returnFast - T.returnSlow) * fast
    : T.steerSlow + (T.steerFast - T.steerSlow) * fast) * DT;
  car.steer += clamp(want - car.steer, -rate, rate);
  const held = (input & IN_BRAKE) !== 0;
  car.braking = held;
  car.pedal = clamp(car.pedal + (held ? T.brakeRise : -T.brakeFall) * DT, 0, 1);
  car.throttle = held || car.wrecked ? 0 : Math.min(car.throttle + T.throttleRise * DT, car.daze > 0 ? T.dazeAccel : 1);

  let cosH = dcos(car.heading), sinH = dsin(car.heading);
  // slip: how far the nose points left of the direction of travel
  const beta = v > 0.5
    ? datan2(car.vy * cosH - car.vx * sinH, car.vx * cosH + car.vy * sinH) : 0;
  let yaw = -car.av; // left-positive

  // steering aid, see TUNE
  const ahead = (car.idx + Math.round(v * T.aidTime / track.step)) % track.n;
  const past = v > 5 ? datan2(car.vx * track.nx[ahead] + car.vy * track.ny[ahead],
    car.vx * track.tx[ahead] + car.vy * track.ty[ahead]) : 0; // rad left of the lap direction
  let bite = steerBite(car.steer);
  if (bite * past > 0) bite *= clamp(1 - (Math.abs(past) - T.aidFrom) / T.aidSpan, T.aidFloor, 1);
  const later = (car.idx + Math.round(v * T.aidTime * 2 / track.step)) % track.n;
  const bend = Math.max(Math.abs(track.curv[car.idx]), Math.abs(track.curv[ahead]), Math.abs(track.curv[later]));
  if (car.surface !== 1) {
    const lean = Math.abs(past) < 0.3 ? camber(track, car.idx, v) : 0;
    bite = clamp(bite * Math.min(1, T.aidStraight + T.aidBend * Math.max(0, bend * gripRadius(v) - Math.abs(lean))) + lean, -1, 1);
  }
  const use = Math.abs(bite);

  if (car.wrecked) {
    v = Math.max(0, v - 24 * DT);
    yaw *= 1 - 1.6 * DT;
    if (v < 0.5) yaw *= 1 - 6 * DT;
    scaleTo(car, v);
    car.drs = false; car.lock = false; car.drifting = false;
  } else {
    const off = car.surface === 1, kerb = car.surface === 2;
    const lock = car.pedal > 0.6 && v > 20 && (use > 0.75 || off || (kerb && use > 0.25));
    if (lock && !car.lock && live && car.tick - car.lastLock >= 60) {
      car.lastLock = car.tick;
      car.events.push({ t: 'lock' });
    }
    car.lock = lock;

    // --- grip
    const lat = latGrip(v);
    let front = off ? T.runoffGrip : kerb ? T.kerbGrip : 1, rear = off ? T.runoffGrip : kerb ? T.kerbRear : 1;
    // full power on a kerb or loose ground in a slow corner lets the tail step out a little
    if (off || kerb) rear *= 1 - T.powerSlide * use * car.throttle * clamp((62 - v) / 20, 0, 1);
    car.dirt = clamp(car.dirt + (off ? T.dirtUp : -T.dirtDown) * DT, 0, 1);
    const foul = off ? 0 : car.dirt;
    front *= 1 - T.dirtGrip * foul; rear *= 1 - T.dirtGrip * foul;
    front *= 1 - T.brakeSteer * car.pedal;
    if (lock) front *= T.lockGrip;

    const vSafe = Math.max(v, 4), cap = T.rearSpare * rear * lat / vSafe;
    const path = clamp(beta * T.snap, -cap, cap); // rad/s the velocity turns toward the nose
    const slide = beta > 0.05 ? beta - 0.05 : beta < -0.05 ? beta + 0.05 : 0;
    let yawWant = bite * front * v / gripRadius(v) - T.selfAlign * Math.min(1, v / 10) * slide;
    if (want === 0 && !off && v > 15 && bend < 1 / T.camberR0) {
      const i = (car.idx + Math.round(v * 0.08 / track.step)) % track.n;
      const th = datan2(car.vx * track.nx[i] + car.vy * track.ny[i], car.vx * track.tx[i] + car.vy * track.ty[i]);
      const flat = clamp((1 / Math.max(bend, 1e-4) - T.camberR0) / (T.camberR1 - T.camberR0), 0, 1);
      if (Math.abs(th) < 0.25) yawWant -= T.straighten * th * flat * (1 - Math.abs(car.steer));
    }
    yaw += (yawWant - yaw) * T.yawRate * DT;
    // rotate velocity (left turn = decreasing angle)
    const da = -path * DT;
    const c = dcos(da), s = dsin(da);
    let vx = car.vx * c - car.vy * s, vy = car.vx * s + car.vy * c;

    // --- longitudinal
    const top = car.finished ? T.cruise : off ? T.runoffTop : car.drs ? T.drsTop : T.topSpeed;
    const q = v / top;
    const drag = T.accel * q * q * (off ? T.runoffDrive * q : car.finished ? 1 : q * q);
    const traction = off ? 1 - (1 - T.runoffDrive) * clamp((v - 8) / 12, 0, 1) : 1 - T.dirtDrive * foul;
    let push = T.accel * car.throttle * (1 - T.steerDrive * use * use * clamp((v - 8) / 16, 0, 1)) * traction;
    let loss = Math.min(drag, off ? T.runoffDecel : car.finished ? 16 : T.accel * 1.3);
    loss += T.steerScrub * v * v * use * use;
    if (car.pedal > 0) {
      let b = brakeForce(v) * car.pedal * (1 - T.steerBrake * use);
      if (off) b *= T.runoffBrake; else if (lock) b *= T.lockBrake;
      loss += b;
    }
    if (beta > 1.57 || beta < -1.57) loss += 4 * v; // sliding backwards: kill it fast
    if (car.daze > 0) car.daze -= DT;
    if (push >= loss) { push -= loss; loss = 0; } else { loss -= push; push = 0; }
    vx += cosH * push * DT; vy += sinH * push * DT;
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

  const surf = surfaceAt(track, loc.idx, loc.lateral);
  if (surf === 1 && car.surface !== 1 && live && car.tick - car.lastOff >= 30) {
    car.lastOff = car.tick;
    car.events.push({ t: 'offtrack' });
  }
  car.surface = surf;

  if (live && !car.wrecked) {
    advance(track, car, sPrev);
  }

  car.speed = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  if (car.speed > 0.5) {
    cosH = dcos(car.heading); sinH = dsin(car.heading);
    car.slip = datan2(car.vy * cosH - car.vx * sinH, car.vx * cosH + car.vy * sinH);
  } else car.slip = 0;
  car.drifting = !car.wrecked && car.speed > 10 && Math.abs(car.slip) > T.slideAngle;
  wing(track, car, live);
  gearbox(car, live);
}

/** 0 tarmac, 1 run-off, 2 kerb. */
export function surfaceAt(track, i, lateral) {
  const over = Math.abs(lateral) - track.hw[i];
  if (over <= -KERB_IN) return 0;
  if (over <= KERB_OUT && track.kerbAt[i] & (lateral > 0 ? 1 : 2)) return 2;
  return over > 0 ? 1 : 0;
}

function wing(track, car, live) {
  let zone = -1;
  for (let k = 0; k < track.drs.length; k++) {
    const { from, to } = track.drs[k], i = car.idx;
    if (from <= to ? i >= from && i <= to : i >= from || i <= to) { zone = k; break; }
  }
  if (zone < 0) { car.drsZone = -1; car.drs = false; return; }
  if (!live || car.braking || car.surface === 1 || car.daze > 0) { car.drs = false; return; }
  if (car.drs || car.drsZone === zone || car.speed < T.drsMinSpeed) return;
  car.drs = true;
  car.drsZone = zone;
  car.events.push({ t: 'drs' });
}

const IDLE = 0.18;

function gearbox(car, live) {
  const G = T.gearTop, v = car.speed;
  let g = car.gear;
  if (car.tick - car.lastShift >= 7) {
    if (g < G.length && v > G[g - 1] * 0.985) g++;
    else if (g > 1 && v < G[g - 2] * 0.86) g--;
    if (g !== car.gear) {
      if (live) car.events.push({ t: 'shift', gear: g, up: g > car.gear });
      car.gear = g;
      car.lastShift = car.tick;
    }
  }
  car.rpm = clamp(Math.max(IDLE, v / G[g - 1]), 0, 1);
}

function scaleTo(car, v) {
  const cur = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  const k = cur > 1e-6 ? v / cur : 0;
  car.vx *= k; car.vy *= k;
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
    car.events.push({ t: 'wreck', x: car.x, y: car.y, h: car.heading, sp });
    car.vx = (car.vx - ox * vn * 1.35) * 0.6;
    car.vy = (car.vy - oy * vn * 1.35) * 0.6;
    const along = car.vx * track.tx[i] + car.vy * track.ty[i];
    car.av = (along >= 0 ? 1 : -1) * side * Math.min(11, 4 + vn * 0.3);
    return;
  }

  if (vn > 1.2) car.daze = Math.min(T.dazeMax, Math.max(car.daze, vn * T.dazePer));
  // slide along the wall: normal part reflected, the rest scrubbed by impact and friction, but
  // never below a crawl so that a car cannot be glued in place
  car.vx -= ox * vn; car.vy -= oy * vn;
  const vt = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
  if (vt > 5) scaleTo(car, Math.max(5, vt - vn * T.wallLoss - T.wallFriction * clamp((vt - 5) / 25, 0, 1) * DT));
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
  }
}

// After the flag the car cruises itself round the circuit, purely for show.
function coastInput(track, car) {
  const j = (car.idx + 12 + Math.round(car.speed * 0.3)) % track.n;
  const e = wrapAngle(car.heading - datan2(track.cy[j] - car.y, track.cx[j] - car.x));
  return e > 0.06 ? IN_LEFT : e < -0.06 ? IN_RIGHT : 0;
}

