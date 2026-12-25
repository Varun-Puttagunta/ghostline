// GHOSTLINE — boot and game flow: ties the day, the board, the race loop and the screens together.
import { dayNumber, dayKey, msUntilNextDay } from '../shared/day.js';
import { generateTrack, locate, TRACK_VERSION } from '../shared/track.js';
import { generateBots } from '../shared/bot.js';
import { decodeReplay, encodeReplay, analyzeReplay } from '../shared/replay.js';
import { SIM_VERSION } from '../shared/sim.js';
import { buildBoard, targetFor, rankOfTime, percentileLabel, sanitizeName } from '../shared/board.js';
import { createNet } from './net.js';
import { createAudio } from './audio.js';
import { createInput } from './input.js';
import { createGame } from './game.js';
import * as store from './storage.js';
import {
  $, renderTitle, renderNet, clockText, createHud, renderFinish, showStamp, hideStamp, toast,
  countryPicker, boardView, countriesView, settingsView, shareView,
} from './ui.js';

const CRASH_BATCH = 40;
const reducedMotion = (() => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } })();

/* ---------- optional subsystems never break the game ---------- */
const nullAudio = new Proxy({}, { get: () => () => {} });
let audio = nullAudio;
try { audio = createAudio(); } catch (err) { console.warn('audio off', err); }
const nullNet = (id) => ({
  kind: 'local', canWrite: false, myId: id, entries: [], crashes: [], onChange: () => () => {},
  submitRun: async () => {}, reportCrashes() {}, updateProfile() {}, reject() {}, dispose() {},
});

const { profile, isNew } = store.loadProfile();
const settings = store.loadSettings();
audio.setEnabled(settings.sfx, settings.music);

const S = {
  screen: 'title', // title | race | finish
  sheet: null,     // board | countries | settings | share | map
  ready: false,
  wantRace: false,
  dayNum: 0, key: '', track: null, bots: [], net: nullNet(profile.id), day: null,
  bestAnalysis: null,
  pin: null,        // entry picked by hand on the leaderboard
  current: null,    // ghost of the running attempt { entry, analysis, inputs, label, pinned }
  result: null,     // last finish, for returning from the track panel
  firstAttempt: true,
  welcome: isNew,
  dayOver: false,
  tips: store.load('tips', {}), // coaching already given: { lap, grass, drs }
  brakeTipAt: -1,
};

/* The 3D renderer is by far the biggest download, so it arrives after the first paint. Until then, and on
   devices where it cannot start at all, calls to it do nothing and the game runs on regardless. */
let view3d = null;
let frameFailed = false;
const renderer = {
  get impl() { return view3d; },
  get ghostColor() { return view3d?.ghostColor; },
  frame(f) {
    try { view3d?.frame(f); } catch (err) { if (!frameFailed) { frameFailed = true; console.error('render frame', err); } }
  },
};
for (const m of ['resize', 'setTrack', 'setDecals', 'addDecal', 'setGhostPath', 'resetRun']) renderer[m] = (...a) => view3d?.[m]?.(...a);
const rendererReady = import('./render.js')
  .then((m) => { view3d = m.createRenderer($('view')); if (view3d.backend === '2d') toast('3D graphics unavailable on this device. Using the flat view.', 6000); })
  .catch((err) => { console.warn('renderer off', err); toast('3D graphics unavailable on this device', 6000); });
const hud = createHud();
const input = createInput({
  layer: $('touch'),
  pads: { left: document.querySelector('.pad-l'), right: document.querySelector('.pad-r'), brake: document.querySelector('.pad-b') },
  isDriving: () => S.screen === 'race' && !S.sheet && !game.paused,
  onAction,
});
input.setLayout(settings.touch);

const vibrate = (p) => { try { navigator.vibrate?.(p); } catch { /* unsupported */ } };

/* ---------- board, targets, verification ---------- */

const verdicts = new Map(); // id|timeMs|replay length → { inputs, analysis } or null when the replay does not hold up
let boardMemo = null;

function verified(entry) {
  const k = `${entry.id}|${entry.timeMs}|${entry.replay.length}`;
  if (!verdicts.has(k)) {
    let v = null;
    try {
      const inputs = entry.v === undefined || entry.v === SIM_VERSION ? decodeReplay(entry.replay) : null;
      const analysis = inputs && analyzeReplay(S.track, inputs);
      if (analysis && analysis.ok && analysis.timeMs === entry.timeMs) v = { inputs, analysis };
    } catch { /* unusable replay */ }
    verdicts.set(k, v);
  }
  return verdicts.get(k);
}
const knownBad = (e) => verdicts.get(`${e.id}|${e.timeMs}|${e.replay.length}`) === null;

const bestMs = () => (S.day?.best ? S.day.best.timeMs : null);

function humans() {
  const list = S.net.entries.filter((e) => e.id !== S.net.myId && !knownBad(e));
  if (S.day?.best) {
    const ts = S.net.entries.find((e) => e.id === S.net.myId)?.ts ?? 1;
    list.push({ id: S.net.myId, name: profile.name, country: profile.country, ts, ...S.day.best, v: SIM_VERSION });
  }
  return list;
}
function board() {
  return (boardMemo ||= buildBoard(humans(), S.bots));
}

/** My best on another device may be faster than the one stored here. */
function adoptOwnEntry() {
  const own = S.net.entries.find((e) => e.id === S.net.myId);
  if (!own || (S.day.best && own.timeMs >= S.day.best.timeMs)) return;
  const v = verified(own);
  if (!v) return;
  S.day.best = { timeMs: own.timeMs, replay: own.replay };
  S.bestAnalysis = v;
  store.saveDay(S.key, S.day);
  boardMemo = null;
}

/** The entry to hunt next, skipping anyone whose replay does not reproduce their time. */
function nextTarget() {
  for (let guard = 0; guard < 2000; guard++) {
    const t = targetFor(board(), S.net.myId, bestMs());
    if (!t) return null;
    if (verified(t)) return t;
    boardMemo = null;
    S.net.reject?.(t.id);
    if (t.bot) S.bots = S.bots.filter((b) => b.id !== t.id);
  }
  return null;
}

function ghostForAttempt() {
  let entry = S.pin && S.pin.id !== S.net.myId && verified(S.pin) ? S.pin : null;
  const pinned = !!entry;
  if (!entry && !(S.pin && S.pin.id === S.net.myId)) entry = nextTarget();
  if (entry) return { entry, ...verified(entry), label: entry.name, pinned };
  if (S.day.best && S.bestAnalysis) {
    return {
      entry: { id: S.net.myId, name: 'Your best', timeMs: S.day.best.timeMs }, ...S.bestAnalysis, label: 'YOUR BEST', pinned: false, self: true,
    };
  }
  return null;
}

/* ---------- crash memory ---------- */

const drawnCrashes = new Set();
const crashKey = (c) => `${c.x},${c.y},${c.k}`;
let myCrashes = [];

/** Marks far from the tarmac belong to an older version of the day's circuit (or to nobody). */
const onCircuit = new Map();
function belongs(c) {
  const k = crashKey(c);
  let ok = onCircuit.get(k);
  if (ok === undefined) {
    const t = S.track, at = locate(t, c.x / 10, c.y / 10);
    ok = Math.abs(at.lateral) <= t.hw[at.idx] + t.shoulder + 4 && Math.abs(at.dist) <= t.hw[at.idx] + t.shoulder + 4;
    onCircuit.set(k, ok);
  }
  return ok;
}

function allCrashes() {
  const seen = new Set();
  const out = [];
  for (const c of [...S.net.crashes, ...S.day.crashes]) {
    const k = crashKey(c);
    if (!seen.has(k)) { seen.add(k); if (belongs(c)) out.push(c); }
  }
  return out;
}
function syncDecals() {
  const fresh = allCrashes().filter((c) => !drawnCrashes.has(crashKey(c)));
  if (!fresh.length) return;
  if (fresh.length > CRASH_BATCH || !drawnCrashes.size) {
    const all = allCrashes();
    all.forEach((c) => drawnCrashes.add(crashKey(c)));
    renderer.setDecals(all);
  } else for (const c of fresh) { drawnCrashes.add(crashKey(c)); renderer.addDecal(c); }
}
let lastScrape = null;
function rememberCrash(ev) {
  if (ev.t === 'scrape') {
    // sliding along a wall fires repeatedly; one mark per stretch of wall is enough
    if (lastScrape && Math.hypot(ev.x - lastScrape.x, ev.y - lastScrape.y) < 8) return;
    lastScrape = ev;
  }
  const deg = ((Math.round((ev.h * 180) / Math.PI) % 360) + 360) % 360;
  const c = { x: Math.round(ev.x * 10), y: Math.round(ev.y * 10), h: deg, k: ev.t === 'wreck' ? 'w' : 's' };
  if (!drawnCrashes.has(crashKey(c))) { drawnCrashes.add(crashKey(c)); renderer.addDecal(c); }
  S.day.crashes.push(c);
  myCrashes.push(c);
}
/** Storage and network writes wait for the end of an attempt, so they can never hitch a lap. */
function flushAttempt() {
  if (myCrashes.length) { const batch = myCrashes; myCrashes = []; try { S.net.reportCrashes(batch); } catch { /* offline */ } }
  store.saveDay(S.key, S.day);
}

/* ---------- screens ---------- */

function setScreen(name) {
  S.screen = name;
  document.body.dataset.screen = name;
  $('finish').hidden = name !== 'finish';
  if (name !== 'race') { input.release(); }
  updateSafe();
}

const trackLine = () => `${S.track.name} · ${(S.track.length / 1000).toFixed(2)} km`;

function refreshTitle() {
  if (!S.ready) return;
  const best = bestMs();
  const target = nextTarget();
  const { rank, total } = best == null ? { rank: null, total: board().length } : rankOfTime(board(), best, S.net.myId);
  renderTitle({
    dayNum: S.dayNum, trackName: trackLine(), best, rank, total, target, holding: best != null && !target,
    board: board(), myId: S.net.myId, net: S.net,
  });
  $('t-status').hidden = S.welcome;
  $('welcome').hidden = !S.welcome;
}

function goTitle() {
  hideStamp(true);
  clearTimers();
  if (S.day) flushAttempt();
  S.pin = null;
  S.result = null;
  setScreen('title');
  audio.stopAll();
  if (S.dayOver) { rollover(); return; }
  syncDecals();
  refreshTitle();
  if (S.ready) game.startAttract();
}

function updateSafe() {
  const w = innerWidth, h = innerHeight;
  const s = { top: 12, right: 12, bottom: 12, left: 12 };
  if (S.sheet === 'map') {
    s.top = $('mapbar').getBoundingClientRect().height - 14;
  } else if (S.screen === 'race') {
    s.top = $('hud').querySelector('.hud-top').getBoundingClientRect().bottom + 24;
    const dash = $('dash').getBoundingClientRect();
    if (dash.left < w / 2) s.bottom = h - dash.top + 10; // centred under the car
    else {
      s.bottom = 24;
      if (input.touch) { s.left = 60; s.right = 60; if (settings.touch === 'sides') s.bottom += document.querySelector('.pad-b').offsetHeight; }
    }
  } else if (S.screen === 'finish') {
    const r = $('finish').getBoundingClientRect();
    if (r.width < w * 0.9) s.right = r.width + 12;
    else s.bottom = $('finish').offsetHeight + 4;
  }
  game?.setSafe(s);
}

/* ---------- attempts ---------- */

const timers = new Set();
function later(fn, ms) {
  const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
  timers.add(t);
}
function clearTimers() { timers.forEach(clearTimeout); timers.clear(); }

function startRace() {
  if (!S.ready) { S.wantRace = true; return; }
  if (S.dayOver) { rollover(); return; }
  clearTimers();
  hideStamp(true);
  closeSheet(true);
  if (S.welcome) finishWelcome();
  flushAttempt();
  syncDecals();
  S.result = null;
  adoptOwnEntry();
  S.current = ghostForAttempt();
  S.day.attempts++;
  lastScrape = null;
  hud.reset();
  if (S.current) {
    hud.setTarget(S.current.self ? 'RACING' : 'HUNTING', S.current.entry.name, S.current.entry.timeMs);
  } else hud.setTarget('', '', 0);
  document.activeElement?.blur?.();
  setScreen('race');
  game.start({ target: S.current, first: S.firstAttempt });
  S.firstAttempt = false;
  S.brakeTipAt = S.tips.lap ? -1 : brakeTipPoint(S.track);
  hud.tip('');
}

/** Metres into the lap at which to warn a newcomer about the first corner that is not flat out. */
function brakeTipPoint(track) {
  for (let i = 60; i < track.n; i++) if (Math.abs(track.curv[i]) > 1 / 95) return Math.max(5, i * track.step - 260);
  return -1;
}
/** Things worth saying once, at the moment they first matter. */
let tipUntil = 0;
function tipOnce(key, s, ms) {
  // braking matters most: nothing may talk over that tip, and the rest can wait for their next chance
  if (S.tips[key] || S.brakeTipAt >= 0 || performance.now() < tipUntil) return;
  tipUntil = performance.now() + ms;
  S.tips[key] = true;
  store.save('tips', S.tips);
  hud.tip(s, ms);
}

const hooks = {
  // in the 3D chase and cockpit views the gantry over the grid carries the start lights itself
  onCount(n) { if (view3d?.backend !== 'webgl' || settings.camera === 'top') hud.lights(n); },
  onGo() { hud.lights(0); hud.count('GO', 'go'); },
  onHud(car, ms, delta, ghost) {
    hud.update(car, ms, delta, ghost, S.track.length, performance.now());
    if (S.brakeTipAt >= 0 && car.progress >= S.brakeTipAt) {
      S.brakeTipAt = -1;
      tipUntil = performance.now() + 4500;
      hud.tip(`Brake before the slow corners — hold BRAKE${input.touch ? '' : ' (↓)'}`, 4500);
    }
  },
  onEvent(ev) {
    if (ev.t === 'wreck' || ev.t === 'scrape') rememberCrash(ev);
    if (ev.t === 'wreck') vibrate([30, 40, 60]);
    else if (ev.t === 'lock') vibrate(12);
    else if (ev.t === 'cp') {
      const ref = S.current?.analysis.splits[ev.i];
      hud.split(ev.i + 1, ref === undefined ? null : ev.ms - ref);
    } else if (ev.t === 'offtrack') tipOnce('grass', 'Kerbs are fair game. Grass is slow.', 3000);
    else if (ev.t === 'drs') tipOnce('drs', 'DRS open — free speed on this straight', 3000);
  },
  onWreck() { hud.count(''); },
  onWreckDone() { if (S.dayOver) goTitle(); else startRace(); },
  onTimeout() { toast('Lap abandoned after 90 seconds'); startRace(); },
  onFinish: finishLap,
  onOverview() { if (S.screen === 'finish' && !S.sheet) showResultMap(); },
};

function finishLap(inputs, liveMs) {
  adoptOwnEntry();
  const analysis = analyzeReplay(S.track, inputs);
  const valid = analysis.ok;
  const timeMs = valid ? analysis.timeMs : liveMs;
  if (valid && timeMs !== liveMs) console.warn('live time differs from replay', liveMs, timeMs);
  const cur = S.current;
  const prevBest = bestMs();
  const before = board();
  const prevRank = prevBest == null ? null : rankOfTime(before, prevBest, S.net.myId).rank;
  const isPB = valid && (prevBest == null || timeMs < prevBest);
  const passed = !isPB ? 0 : before.filter((e) => e.id !== S.net.myId && e.timeMs > timeMs && (prevBest == null || e.timeMs <= prevBest)).length;
  const beat = valid && !!cur && !cur.self && timeMs < cur.entry.timeMs;
  const busted = beat && passed > 0;

  if (isPB) {
    const replay = encodeReplay(inputs);
    S.day.best = { timeMs, replay };
    S.bestAnalysis = { inputs, analysis };
    boardMemo = null;
    if (busted) S.day.busted += passed;
    try { Promise.resolve(S.net.submitRun({ name: profile.name, country: profile.country, timeMs, replay })).catch(() => {}); } catch { /* offline */ }
  }
  if (cur?.pinned || cur?.self) S.pin = null;
  const next = nextTarget();
  const { rank, total } = bestMs() == null ? { rank: '–', total: board().length } : rankOfTime(board(), bestMs(), S.net.myId);
  S.result = {
    timeMs, isPB, prevBest, best: bestMs(), target: cur?.entry || null, beat, board: board(), myId: S.net.myId, rank, total,
    pct: rank === '–' ? '' : percentileLabel(rank, total), prevRank, next, passed, pinned: !!cur?.pinned, valid,
    analysis: valid ? analysis : null, ghostAnalysis: cur?.analysis || null,
  };
  flushAttempt();

  if (!S.tips.lap) { S.tips.lap = true; store.save('tips', S.tips); }
  audio.event('finish');
  if (busted) audio.event('busted', { count: passed });
  if (isPB) audio.event('pb');
  vibrate(busted ? [20, 40, 20, 40, 80] : 30);
  hud.tip('');

  const show = () => {
    renderFinish(S.result);
    setScreen('finish');
    const f = $('finish');
    f.classList.add('guard');
    f.style.animation = 'none'; void f.offsetWidth; f.style.animation = '';
    later(() => f.classList.remove('guard'), 260);
    updateSafe();
  };
  if (busted) {
    const names = before.filter((e) => e.id !== S.net.myId && e.timeMs > timeMs).slice(0, passed).map((e) => e.name);
    showStamp(names.length > 3 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', '), passed);
    later(() => { show(); hideStamp(); if (next) audio.event('newTarget'); }, reducedMotion ? 700 : 1150);
  } else later(show, 380);
}

function showResultMap() {
  const r = S.result;
  if (!r) return;
  updateSafe();
  game.showMap({ mine: r.analysis, other: r.ghostAnalysis, callouts: false });
}

/* ---------- sheets ---------- */

let sheetReturn = null;
function openSheet(name) {
  if (!S.ready) return;
  audio.event('ui');
  sheetReturn = document.activeElement;
  S.sheet = name;
  if (name === 'map') { openMap(); return; }
  $('sheet-title').textContent = { board: 'Leaderboard', countries: 'Country battle', settings: 'Settings', share: 'Share your lap' }[name];
  fillSheet();
  $('sheet').hidden = false;
  $('title').inert = $('finish').inert = true;
  game.freeze(true);
  $('sheet-close').focus({ preventScroll: true });
}
function fillSheet() {
  const body = $('sheet-body');
  const n = S.sheet;
  const top = body.scrollTop;
  const fresh = $('sheet').hidden;
  if (n === 'board') {
    const target = nextTarget();
    body.replaceChildren(boardView({ board: board(), myId: S.net.myId, best: bestMs(), targetId: target?.id, onRace: raceEntry }));
    if (fresh) requestAnimationFrame(() => (body.querySelector('.row.me') || body.querySelector('.row.target'))?.scrollIntoView({ block: 'center' }));
    else body.scrollTop = top;
  } else if (n === 'countries') {
    body.replaceChildren(countriesView({ humans: humans(), myCountry: profile.country }));
  } else if (n === 'settings') {
    body.replaceChildren(settingsView({ profile, settings, touch: input.touch, onProfile: changeProfile, onSettings: changeSettings }));
  } else if (n === 'share') {
    const best = S.day.best;
    if (!best) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = 'Finish a lap first, then come back for your card.';
      body.replaceChildren(p);
      return;
    }
    const { rank, total } = rankOfTime(board(), best.timeMs, S.net.myId);
    const percentile = percentileLabel(rank, total);
    // inside an embedding host the frame URL is not a link anyone can open
    const url = typeof window.claude?.use === 'function' ? '' : location.href.split('#')[0];
    body.replaceChildren(shareView({
      dayNum: S.dayNum, url,
      text: shareTextSafe({ dayNum: S.dayNum, timeMs: best.timeMs, percentile, busted: S.day.busted, trackName: S.track.name }),
      render: () => shareModule.renderShareCard({
        track: S.track, analysis: S.bestAnalysis.analysis, ghostAnalysis: S.result?.ghostAnalysis || verifiedAnalysis(nextTarget()),
        dayNum: S.dayNum, timeMs: best.timeMs, rank, total, percentile, name: profile.name, country: profile.country,
        busted: S.day.busted, crashes: allCrashes(),
      }),
    }));
  }
}
const verifiedAnalysis = (e) => (e ? verified(e)?.analysis || null : null);

// the card is only needed after a lap, so it never delays the first paint
let shareModule = null;
const loadShare = () => import('./sharecard.js').then((m) => { shareModule = m; }).catch((err) => console.warn('share card off', err));
const shareTextSafe = (o) => (shareModule ? shareModule.shareText(o) : `GHOSTLINE Daily Lap #${o.dayNum}, ${o.percentile}`);

function closeSheet(silent) {
  if (!S.sheet) return;
  const was = S.sheet;
  S.sheet = null;
  $('sheet').hidden = true;
  $('mapbar').hidden = true;
  $('title').inert = $('finish').inert = false;
  $('title').style.display = '';
  document.body.dataset.screen = S.screen;
  $('finish').hidden = S.screen !== 'finish';
  game.freeze(false);
  if (silent) return;
  audio.event('ui');
  updateSafe();
  if (S.screen === 'title') { refreshTitle(); if (was === 'map') game.startAttract(); } else if (S.screen === 'finish' && was === 'map') showResultMap();
  try { sheetReturn?.focus({ preventScroll: true }); } catch { /* gone */ }
}

function openMap() {
  document.body.dataset.screen = 'map';
  $('finish').hidden = true;
  const crashes = allCrashes();
  $('m-title').textContent = S.track.name;
  const b = document.createElement('b');
  b.textContent = String(crashes.length);
  $('m-count').replaceChildren(b, `${crashes.length === 1 ? ' crash' : ' crashes'} remembered on this circuit today`);
  $('mapbar').hidden = false;
  syncDecals();
  game.showMap({ mine: S.bestAnalysis?.analysis || null, other: null });
  updateSafe();
  $('m-close').focus({ preventScroll: true });
}

function raceEntry(entry) {
  if (entry.id !== S.net.myId && !verified(entry)) {
    toast('That ghost’s replay does not check out');
    S.net.reject?.(entry.id);
    boardMemo = null;
    fillSheet();
    return;
  }
  S.pin = entry;
  startRace();
}

function changeProfile(patch) {
  if ('name' in patch) profile.name = sanitizeName(patch.name);
  if ('country' in patch) profile.country = patch.country;
  store.save('profile', profile);
  try { S.net.updateProfile({ ...profile }); } catch { /* offline */ }
  boardMemo = null;
  return profile.name;
}
const CAMERAS = { chase: 'Chase', cockpit: 'Cockpit', top: 'Top' };
function changeSettings(patch) {
  Object.assign(settings, patch);
  store.save('settings', settings);
  audio.setEnabled(settings.sfx, settings.music);
  input.setLayout(settings.touch);
  audio.event('ui');
}

/* ---------- first run ---------- */

let welcomeCountry = '';
function setupWelcome() {
  if (!S.welcome) return;
  $('w-name').value = profile.name;
  welcomeCountry = profile.country || store.suggestedCountry();
  countryPicker($('w-country'), welcomeCountry, (c) => { welcomeCountry = c; }, 'w-country-l');
  $('welcome').hidden = false;
  $('t-status').hidden = true;
  $('w-name').addEventListener('focus', (e) => e.target.select());
  $('w-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); unlock(); startRace(); } });
}
function finishWelcome() {
  S.welcome = false;
  store.save('welcomed', true);
  changeProfile({ name: $('w-name').value.trim() || profile.name, country: welcomeCountry });
  $('welcome').hidden = true;
}

/* ---------- actions ---------- */

function onAction(name, e) {
  if (name === 'layout') { if (S.ready) updateSafe(); return; }
  if (name === 'mute') {
    const off = settings.sfx || settings.music;
    changeSettings({ sfx: !off, music: !off });
    toast(off ? 'Sound off' : 'Sound on', 1200);
    return;
  }
  if (name === 'camera') {
    if (S.screen !== 'race' || S.sheet || game.paused) return;
    const all = Object.keys(CAMERAS);
    changeSettings({ camera: all[(all.indexOf(settings.camera) + 1) % all.length] });
    toast(`${CAMERAS[settings.camera]} camera`, 1000);
    return;
  }
  if (game.paused) { if (name !== 'layout') resume(); return; }
  if (S.sheet) {
    if (name === 'menu') closeSheet();
    return;
  }
  if (S.screen === 'race') {
    const finished = game.mode === 'coast';
    if (name === 'menu') goTitle();
    else if (name === 'retry') { if (!finished || game.modeMs > 150) retry(); }
    // tapping on through the finish line must not skip the result
    else if (name === 'confirm' && finished && game.modeMs > 700) retry();
    else if (name === 'press' && game.mode === 'wreck' && game.modeMs > 130) hooks.onWreckDone();
    return;
  }
  if (name === 'menu') { if (S.screen === 'finish') goTitle(); return; }
  if (name === 'retry' && S.screen === 'finish') { retry(); return; }
  if (name === 'confirm') {
    const f = document.activeElement;
    if (f && f !== document.body && f.matches('button, input') && !f.classList.contains('race')) return; // native click
    if (S.screen === 'finish' && $('finish').classList.contains('guard')) return;
    e?.preventDefault?.();
    startRace();
  }
}
function retry() { if (S.dayOver) goTitle(); else startRace(); }

const click = (id, fn) => $(id).addEventListener('click', (e) => { e.preventDefault(); fn(); });
click('btn-race', () => { audio.event('ui'); startRace(); });
click('nav-board', () => openSheet('board'));
click('nav-countries', () => openSheet('countries'));
click('nav-track', () => openSheet('map'));
click('nav-settings', () => openSheet('settings'));
click('btn-retry', retry);
click('btn-menu', goTitle);
click('f-retry', retry);
click('f-share', () => openSheet('share'));
click('f-board', () => openSheet('board'));
click('f-track', () => openSheet('map'));
click('f-home', goTitle);
click('sheet-close', () => closeSheet());
click('m-close', () => closeSheet());
click('resume', resume);
$('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) closeSheet(); });

function unlock() { audio.unlock(); }
addEventListener('pointerdown', unlock, true);
addEventListener('pointerup', unlock, true); // iOS only counts the release as a gesture
addEventListener('keydown', unlock, true);

/* ---------- pause ---------- */

function pause() {
  if (S.screen === 'race' && game.pause()) { input.release(); $('resume').hidden = false; }
}
function resume() {
  if (!game.paused) return;
  $('resume').hidden = true;
  game.unpause();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { pause(); if (S.day) flushAttempt(); } });

let resizeQueued = false;
addEventListener('resize', () => {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => { resizeQueued = false; renderer.resize(); updateSafe(); game.redraw(); });
});

/* ---------- the day ---------- */

function wantedDay() {
  const m = /^#day-(\d{1,6})$/.exec(location.hash);
  return m && +m[1] >= 1 ? +m[1] : dayNumber(Date.now());
}
const isOverridden = () => /^#day-\d+$/.test(location.hash);

/** Bots cost a noticeable moment to drive, so a day's field is kept for the next visit. */
function botsFor(track) {
  const c = store.load('bots', null);
  try {
    if (c && c.day === track.day && c.tv === TRACK_VERSION && c.sv === SIM_VERSION && c.par === track.parMs && c.list[0]) {
      const a = analyzeReplay(track, decodeReplay(c.list[0].replay));
      if (a.ok && a.timeMs === c.list[0].timeMs) return c.list;
    }
  } catch { /* stale cache */ }
  const list = generateBots(track);
  store.save('bots', { day: track.day, tv: TRACK_VERSION, sv: SIM_VERSION, par: track.parMs, list });
  return list;
}

const breathe = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 120); });

let loadRun = 0;
async function loadDay(num) {
  const run = ++loadRun; // a newer load (midnight, #day- change) replaces this one at its next pause
  try { game.stop(); } catch { /* not started */ }
  clearTimers();
  { const r = $('resume'); if (r) r.hidden = true; }
  S.ready = false;
  S.dayOver = false;
  const race = $('btn-race');
  race.disabled = true;
  race.firstElementChild.textContent = 'Building today’s circuit…';
  $('t-day').textContent = `DAILY LAP #${num}`;
  $('t-track').textContent = '';
  await breathe();
  if (run !== loadRun) return;

  const track = generateTrack(num);
  const root = document.documentElement.style;
  root.setProperty('--accent', `hsl(${track.hue} 90% 62%)`);
  root.setProperty('--accent-dim', `hsl(${track.hue} 60% 30%)`);
  $('t-track').textContent = `${track.name} · ${(track.length / 1000).toFixed(2)} km`;
  await breathe();
  if (run !== loadRun) return;

  S.net.dispose?.();
  S.dayNum = num;
  S.key = dayKey(num);
  S.track = track;
  S.bots = botsFor(track);
  S.day = store.loadDay(S.key, TRACK_VERSION);
  S.bestAnalysis = null;
  S.pin = S.current = S.result = null;
  verdicts.clear();
  onCircuit.clear();
  drawnCrashes.clear();
  boardMemo = null;
  myCrashes = [];
  if (S.day.best) {
    S.bestAnalysis = verified({ id: 'me', v: SIM_VERSION, ...S.day.best });
    if (!S.bestAnalysis) S.day.best = null; // recorded on an older simulation
  }
  try { S.net = createNet({ dayKey: S.key, profile: { ...profile }, simVersion: SIM_VERSION }); } catch (err) { console.warn('net off', err); S.net = nullNet(profile.id); }
  audio.setSeed?.(track.seed);
  if (!view3d) race.firstElementChild.textContent = 'Warming up the engines…';
  await rendererReady;
  if (run !== loadRun) return;
  game.setTrack(track, S.bots.slice(0, 3).map((b) => decodeReplay(b.replay)));
  renderer.setDecals([]);
  // the HUD speaks the renderer's colours: the ghost turns mint on days whose accent is close to violet
  if (renderer.ghostColor) root.setProperty('--ghost', renderer.ghostColor);
  adoptOwnEntry();
  syncDecals();
  S.net.onChange(netChanged);

  S.ready = true;
  race.disabled = false;
  race.firstElementChild.textContent = 'RACE';
  refreshTitle();
  game.startAttract();
  performance.mark?.('gl-ready');
  setTimeout(() => { try { view3d?.prebake?.(); } catch { /* shaders compile when first seen */ } }, 400);
  if (S.wantRace) { S.wantRace = false; startRace(); }
  if (!shareModule) setTimeout(loadShare, 1200);
}

let netTimer = 0;
/** Other players' replays are unverified on some backends: check them a few at a time while idle. */
let sweepTimer = 0;
function sweep() {
  if (sweepTimer || !S.ready || S.screen === 'race') return;
  const e = board().find((x) => !x.bot && x.id !== S.net.myId && !verdicts.has(`${x.id}|${x.timeMs}|${x.replay.length}`));
  if (!e) return;
  if (!verified(e)) { boardMemo = null; S.net.reject?.(e.id); }
  sweepTimer = setTimeout(() => {
    sweepTimer = 0;
    const before = boardMemo;
    sweep();
    if (!sweepTimer && before !== boardMemo && S.screen === 'title') refreshTitle();
  }, 30);
}

function netChanged() {
  boardMemo = null;
  if (netTimer) return;
  netTimer = setTimeout(() => {
    netTimer = 0;
    if (!S.ready || S.screen === 'race') return; // the lap comes first; caught up at the next start
    adoptOwnEntry();
    sweep();
    syncDecals();
    if (S.sheet === 'board' || S.sheet === 'countries') {
      if (!document.querySelector('.row-act')) fillSheet();
    } else if (S.screen === 'title') refreshTitle();
  }, 400);
  renderNet(S.net);
}

function rollover() {
  toast('A new circuit is up', 4000);
  S.firstAttempt = true;
  loadDay(wantedDay()).catch(fail);
}

let ticking = 0;
function everySecond() {
  clearTimeout(ticking);
  ticking = setTimeout(everySecond, 1000 - (Date.now() % 1000) + 5);
  $('t-next').textContent = clockText(msUntilNextDay(Date.now()));
  if (S.ready && !S.dayOver && wantedDay() !== S.dayNum && !isOverridden()) {
    S.dayOver = true;
    if (S.screen === 'race') toast('Midnight UTC. Finish this lap, then a new circuit is up.', 4000);
    else if (S.screen === 'finish') { toast('A new circuit is up', 4000); } else { closeSheet(true); goTitle(); }
  }
  $('f-retry').firstElementChild.textContent = S.dayOver ? 'NEW CIRCUIT' : 'RETRY';
}
addEventListener('hashchange', () => { if (wantedDay() !== S.dayNum) { closeSheet(true); setScreen('title'); loadDay(wantedDay()).catch(fail); } });

function fail(err) {
  console.error(err);
  $('t-track').textContent = 'The circuit failed to load. Reload the page to try again.';
}

/* ---------- boot ---------- */

const game = createGame({ renderer, audio, input, settings, hooks });

window.__gl = {
  state: S, game, renderer, audio, profile, settings, input,
  get track() { return S.track; },
  get net() { return S.net; },
  get board() { return board(); },
  target: nextTarget,
  start: startRace,
  title: goTitle,
  pick: (e) => { S.pin = e; },
  crashes: allCrashes,
  /** The next attempt is driven by bot number `i` of today's field (0 = fastest) instead of the player. */
  autopilot(i) { const b = S.bots[i]; game.autopilot(decodeReplay(b.replay)); return b; },
};

document.querySelectorAll('link[media=print]').forEach((l) => { l.media = 'all'; });
setupWelcome();
everySecond();
loadDay(wantedDay()).catch(fail);
