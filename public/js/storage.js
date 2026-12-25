// Safe localStorage wrapper. If storage is blocked the game stays fully playable for the session:
// everything falls back to an in-memory map.

import { guessCountry } from '../shared/countries.js';
import { sanitizeName, normalizeCrash } from '../shared/board.js';

const PREFIX = 'gl1:';
const memory = new Map();
const MAX_DAY_CRASHES = 200;

export function load(key, fallback) {
  try {
    const raw = globalThis.localStorage.getItem(PREFIX + key);
    if (raw !== null) return JSON.parse(raw);
  } catch { /* blocked or corrupt */ }
  return memory.has(key) ? memory.get(key) : fallback;
}

export function save(key, value) {
  memory.set(key, value);
  try { globalThis.localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* full or blocked */ }
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  try { crypto.getRandomValues(a); } catch { for (let i = 0; i < bytes; i++) a[i] = Math.random() * 256; }
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** @returns {{profile:{id:string,name:string,country:string}, isNew:boolean}} */
export function loadProfile() {
  const p = load('profile', null);
  if (p && typeof p.id === 'string' && /^[0-9a-f]{16}$/.test(p.id)) {
    return {
      profile: { id: p.id, name: sanitizeName(p.name), country: typeof p.country === 'string' ? p.country : '' },
      isNew: !load('welcomed', false),
    };
  }
  const id = randomHex(8);
  const profile = { id, name: `Driver-${id.slice(0, 4).toUpperCase()}`, country: '' };
  save('profile', profile);
  return { profile, isNew: true };
}

export function suggestedCountry() {
  try { return guessCountry([...(navigator.languages || [navigator.language])]); } catch { return ''; }
}

const SETTINGS = { sfx: true, music: true, camera: 'chase', touch: 'split' };
export function loadSettings() {
  const s = load('settings', null);
  const out = { ...SETTINGS };
  if (s && typeof s === 'object') {
    out.sfx = s.sfx !== false;
    out.music = s.music !== false;
    if (s.camera === 'cockpit') out.camera = 'cockpit';
    if (s.camera === 'top' || s.camera === 'north') out.camera = 'top'; // 'north' is the old name
    if (s.touch === 'mirror' || s.touch === 'sides') out.touch = s.touch;
  }
  return out;
}

/** Per-day state for one version of the track generator: { tv, best:{timeMs, replay}|null, attempts, busted, crashes:[Crash] } */
export function loadDay(key, trackVersion) {
  pruneDays(key);
  let d = load(`day:${key}`, null) || {};
  if (d.tv !== trackVersion) d = {}; // set on a circuit that no longer exists
  const b = d.best;
  return {
    tv: trackVersion,
    best: b && Number.isInteger(b.timeMs) && typeof b.replay === 'string' ? { timeMs: b.timeMs, replay: b.replay } : null,
    attempts: Number.isInteger(d.attempts) ? d.attempts : 0,
    busted: Number.isInteger(d.busted) ? d.busted : 0,
    crashes: (Array.isArray(d.crashes) ? d.crashes : []).map(normalizeCrash).filter(Boolean),
  };
}

export function saveDay(key, day) {
  if (day.crashes.length > MAX_DAY_CRASHES) day.crashes = day.crashes.slice(-MAX_DAY_CRASHES);
  save(`day:${key}`, day);
}

/** Old days are never shown again; keep the newest few and drop the rest. */
function pruneDays(keep) {
  try {
    const ls = globalThis.localStorage;
    const keys = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && k.startsWith(`${PREFIX}day:`) && k !== `${PREFIX}day:${keep}`) keys.push(k);
    }
    keys.sort().slice(0, -6).forEach((k) => ls.removeItem(k));
  } catch { /* ignore */ }
}
