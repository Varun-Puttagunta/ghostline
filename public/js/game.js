// The race loop: fixed 120 Hz simulation, recording, ghost lockstep, and what the renderer shows
// in every mode. Knows nothing about the DOM or the leaderboard; main.js supplies hooks.
import { createCar, stepCar, TICK_HZ } from '../shared/sim.js';
import { decodeReplay, MAX_TICKS, PATH_EVERY } from '../shared/replay.js';

const TICK_MS = 1000 / TICK_HZ;
const MAX_TICKS_PER_FRAME = 8;
// five red lights come on one by one, then all go out; a retry starts with every light already on
const COUNT_FIRST = [[1, 0], [2, 160], [3, 320], [4, 480], [5, 640]]; // [lights on, at ms]
const COUNT_FIRST_MS = 950;
const COUNT_RETRY = [[5, 0]];
const COUNT_RETRY_MS = 450;
const WRECK_MS = 620;
const WRECK_SPEED = 0.35;
const COAST_MS = 950;
const TAU = Math.PI * 2;
/** Car events that make a sound. A finish is left out: main decides what that sounds like. */
const HEARD = new Set(['cp', 'wreck', 'scrape', 'offtrack', 'drs', 'lock', 'shift']);

const lerpAngle = (a, b, t) => {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU; else if (d < -Math.PI) d += TAU;
  return a + d * t;
};

/** A car that remembers its previous pose, so drawing can interpolate between ticks. */
function makeRunner(track, inputs = null) {
  const car = createCar(track);
  return { car, inputs, view: { ...car }, px: car.x, py: car.y, ph: car.heading };
}
function stepRunner(track, r, bits) {
  const c = r.car;
  r.px = c.x; r.py = c.y; r.ph = c.heading;
  stepCar(track, c, bits);
}
function viewOf(r, alpha) {
  const v = Object.assign(r.view, r.car);
  v.x = r.px + (r.car.x - r.px) * alpha;
  v.y = r.py + (r.car.y - r.py) * alpha;
  v.heading = lerpAngle(r.ph, r.car.heading, alpha);
  return v;
}

/**
 * hooks: onCount(lights 1..5), onGo(), onHud(car, timeMs, deltaMs|null, ghostCar), onEvent(ev), onWreck(), onWreckDone(),
 *        onFinish(inputs, liveMs), onOverview(), onTimeout()
 */
export function createGame({ renderer, audio, input, settings, hooks }) {
  let track = null;
  let mode = 'idle'; // idle | attract | count | race | wreck | coast | map | resume
  let me = null;
  let ghost = null;
  let ghostAnalysis = null;
  let ghostLabel = '';
  let rec = new Uint8Array(4096);
  let acc = 0;
  let clock = 0; // ms spent in the current mode
  let last = 0;
  let countStep = 0;
  let countPlan = COUNT_FIRST;
  let countMs = 0;
  let paused = false;
  let frozen = false; // a panel hides the canvas: stop drawing to save battery
  let redraw = false; // one still frame while paused or frozen (a resize clears the canvas)
  let safe = {};
  let attract = [];
  let attractBots = [];
  let mapMine = null;
  let mapGhost = null;
  let mapT = 0;
  let mapCallouts = true;
  let pilot = null;     // decoded inputs that replace the player for the next attempt
  let pilotNext = null;
  let timeScale = 1;
  const frameTimes = [];
  const NONE = [];

  function setTrack(t, bots) {
    track = t;
    attractBots = bots;
    me = ghost = null;
    attract = [];
    renderer.setTrack(t);
  }

  function enter(m) { mode = m; clock = 0; acc = 0; paused = false; }

  /* ---------- attract ---------- */
  function startAttract() {
    enter('attract');
    attract = attractBots.map((inputs) => makeRunner(track, inputs));
    // spread them out a little so the camera sees a chase rather than a clump
    attract.forEach((r, i) => { for (let k = 0; k < (attract.length - 1 - i) * 26; k++) stepRunner(track, r, r.inputs[r.car.tick] || 0); });
    renderer.resetRun();
    audio.update({ active: false });
  }

  /* ---------- racing ---------- */
  function start({ target, first }) {
    enter('count');
    me = makeRunner(track);
    ghost = target ? makeRunner(track, target.inputs) : null;
    ghostAnalysis = target ? target.analysis : null;
    ghostLabel = target ? target.label : '';
    pilot = pilotNext;
    pilotNext = null;
    countPlan = first ? COUNT_FIRST : COUNT_RETRY;
    countMs = first ? COUNT_FIRST_MS : COUNT_RETRY_MS;
    countStep = 0;
    renderer.resetRun();
    renderer.setGhostPath(ghostAnalysis);
    hooks.onHud(me.car, 0, null, null);
  }

  /** Signed gap to the ghost at the point of the lap I have reached (ms, negative = ahead). */
  function deltaNow() {
    if (!ghostAnalysis) return null;
    const c = me.car;
    if (c.progress < 12) return null;
    const f = c.progress / track.step;
    const i = Math.min(track.n - 1, Math.floor(f));
    const a = ghostAnalysis.timeAtIdx[i];
    const b = i + 1 < track.n ? ghostAnalysis.timeAtIdx[i + 1] : ghostAnalysis.timeMs;
    if (!(a >= 0) || !(b >= 0)) return null;
    return c.tick * TICK_MS - (a + (b - a) * (f - i));
  }

  function record(tick, bits) {
    if (tick >= rec.length) {
      const bigger = new Uint8Array(rec.length * 2);
      bigger.set(rec);
      rec = bigger;
    }
    rec[tick] = bits;
  }

  /** Advance the sim by dt ms of game time; returns this frame's car events. */
  function simulate(dt) {
    acc += dt * timeScale;
    const cap = MAX_TICKS_PER_FRAME * Math.max(1, timeScale);
    let n = Math.floor(acc / TICK_MS);
    if (n > cap) { n = Math.floor(cap); acc = n * TICK_MS; } // slow down rather than spiral
    acc -= n * TICK_MS;
    const c = me.car;
    for (let k = 0; k < n; k++) {
      let bits = 0;
      if (mode === 'race') {
        if (c.tick >= MAX_TICKS) { hooks.onTimeout(); return NONE; }
        bits = pilot ? pilot[c.tick] || 0 : input.getBits();
        record(c.tick, bits);
      }
      stepRunner(track, me, bits);
      if (ghost) {
        const g = ghost.car;
        stepRunner(track, ghost, ghost.inputs[g.tick] || 0);
        g.events.length = 0;
      }
      if (mode === 'race' && (c.finished || c.wrecked)) break;
    }
    if (!c.events.length) return NONE;
    const events = c.events.slice();
    c.events.length = 0;
    return events;
  }

  function raceFrame(dt) {
    let events = NONE;
    if (mode === 'count') {
      while (countStep < countPlan.length && clock >= countPlan[countStep][1]) {
        hooks.onCount(countPlan[countStep][0]);
        audio.event('count', { n: countPlan.length - countStep });
        countStep++;
      }
      if (clock >= countMs) {
        const over = clock - countMs;
        enter('race');
        audio.event('go');
        hooks.onGo();
        dt = Math.min(over, 17);
      }
    }
    if (mode !== 'count') events = simulate(mode === 'wreck' ? dt * WRECK_SPEED : dt);
    const c = me.car;

    for (const ev of events) {
      if (ev.t === 'finish') continue;
      if (HEARD.has(ev.t)) audio.event(ev.t, ev);
      hooks.onEvent(ev);
    }
    if (mode === 'race') {
      hooks.onHud(c, c.finished ? c.finishMs : (c.tick + acc / TICK_MS) * TICK_MS, deltaNow(), ghost && ghost.car);
      if (c.finished) {
        enter('coast');
        hooks.onFinish(rec.slice(0, c.tick), c.finishMs);
      } else if (c.wrecked) {
        enter('wreck');
        hooks.onWreck();
      }
    }
    audio.update({
      speed: c.speed, rpm: c.rpm ?? 0, gear: c.gear ?? 1, throttle: c.throttle ?? 1, braking: !!c.braking,
      slip: c.slip, drifting: c.drifting, surface: c.surface, drs: !!c.drs, lock: !!c.lock,
      active: mode === 'count' || mode === 'race',
    });
    const alpha = mode === 'count' ? 1 : acc / TICK_MS;
    renderer.frame({
      mode: 'race', car: viewOf(me, alpha), ghost: ghost && viewOf(ghost, alpha), ghostLabel, events,
      dtMs: mode === 'wreck' ? dt * 0.5 : dt, nowMs: last, cameraMode: settings.camera, safe,
      lights: countStep,
    });
    if (mode === 'wreck' && clock > WRECK_MS) hooks.onWreckDone();
    else if (mode === 'coast' && clock > COAST_MS) hooks.onOverview();
  }

  /* ---------- map (finish screen + track panel) ---------- */
  function showMap({ mine = null, other = null, callouts = true }) {
    enter('map');
    mapMine = mine; mapGhost = other; mapCallouts = callouts; mapT = 0;
    renderer.setGhostPath(other);
    audio.update({ active: false });
  }
  const dotAt = (an, t) => {
    if (!an) return null;
    const i = Math.min(an.px.length - 1, Math.floor((t / TICK_MS) / PATH_EVERY));
    return { x: an.px[i], y: an.py[i], heading: an.ph[i] };
  };

  /* ---------- frame ---------- */
  function frame(now) {
    requestAnimationFrame(frame);
    const raw = last ? now - last : 16;
    last = now;
    input.poll();
    const still = paused || frozen;
    if (!track || mode === 'idle' || (still && !redraw)) return;
    const dt = still ? 0 : Math.min(raw, 250);
    redraw = false;
    clock += dt;
    if (mode === 'attract') {
      acc += Math.min(dt, 60);
      while (acc >= TICK_MS) {
        acc -= TICK_MS;
        for (const r of attract) { stepRunner(track, r, r.inputs[r.car.tick] || 0); r.car.events.length = 0; }
      }
      if (attract.length && attract[0].car.tick > attract[0].inputs.length + 100) { startAttract(); }
      renderer.frame({
        mode: 'attract', car: null, ghost: null, extras: attract.map((r) => viewOf(r, acc / TICK_MS)),
        events: NONE, dtMs: dt, nowMs: now, cameraMode: 'chase',
      });
    } else if (mode === 'map') {
      const lap = Math.max(mapMine?.timeMs || 0, mapGhost?.timeMs || 0);
      mapT += dt * 3;
      if (mapT > lap + 1500) mapT = 0;
      renderer.frame({
        mode: 'overview', car: dotAt(mapMine, mapT), ghost: dotAt(mapGhost, mapT), playerPath: mapMine,
        events: NONE, dtMs: dt, nowMs: now, callouts: mapCallouts, safe,
      });
    } else {
      if (frameTimes.length < 4000) frameTimes.push(raw);
      raceFrame(dt);
    }
  }
  requestAnimationFrame(frame);

  return {
    setTrack, startAttract, start, showMap,
    setSafe(s) { safe = s; },
    pause() {
      if (mode !== 'count' && mode !== 'race') return false;
      paused = true;
      audio.update({ active: false });
      return true;
    },
    unpause() { paused = false; last = 0; },
    redraw() { redraw = true; },
    freeze(on) { frozen = on; last = 0; },
    stop() { enter('idle'); },
    autopilot(inputs) { pilotNext = inputs; },
    get paused() { return paused; },
    get mode() { return mode; },
    get modeMs() { return clock; },
    get car() { return me && me.car; },
    get ghost() { return ghost && ghost.car; },
    get recording() { return rec; },
    get timeScale() { return timeScale; },
    set timeScale(v) { timeScale = v; },
    frameTimes,
    decode: decodeReplay,
  };
}
