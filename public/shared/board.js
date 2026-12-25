// Pure leaderboard logic, shared by the browser and the server.
// No clock, no randomness, total-order sorts only.

export const MIN_TIME_MS = 5000;
export const MAX_TIME_MS = 600000;
export const MAX_ID_LENGTH = 64;
export const MAX_REPLAY_LENGTH = 20000;
export const MAX_NAME_LENGTH = 14;
export const MAX_CRASH_COORD = 100000;
export const COUNTRY_TOP_N = 100;

/**
 * @typedef {{id:string, name:string, country:string, timeMs:number, replay:string,
 *            bot?:boolean, ts?:number, v?:number, rank?:number}} Entry
 * @typedef {{x:number, y:number, h:number, k:'w'|'s'}} Crash  x,y in decimetres, h in degrees
 */

/**
 * Make an untrusted display name safe: single-spaced, no control/format characters,
 * 1..14 characters, 'ANON' when nothing is left.
 * @param {unknown} str
 * @returns {string}
 */
export function sanitizeName(str) {
  if (typeof str !== 'string') return 'ANON';
  const cleaned = str
    .slice(0, 200)
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1') // no towering stacks of accents
    .replace(/ {2,}/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('').trim() || 'ANON';
}

/** @returns {boolean} true for '' or a two-letter upper-case code */
export function isCountryCode(code) {
  return code === '' || (typeof code === 'string' && /^[A-Z]{2}$/.test(code));
}

/**
 * Validate an untrusted entry and return a clean copy, or null if unusable.
 * @param {unknown} raw
 * @returns {Entry|null}
 */
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { id, timeMs, replay, country } = raw;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) return null;
  if (!Number.isInteger(timeMs) || timeMs < MIN_TIME_MS || timeMs > MAX_TIME_MS) return null;
  if (typeof replay !== 'string' || replay.length > MAX_REPLAY_LENGTH) return null;
  if (!isCountryCode(country)) return null;
  const entry = { id, name: sanitizeName(raw.name), country, timeMs, replay };
  if (raw.bot === true) entry.bot = true;
  if (Number.isFinite(raw.ts)) entry.ts = raw.ts;
  if (Number.isFinite(raw.v)) entry.v = raw.v;
  return entry;
}

/**
 * Validate an untrusted crash mark. Numbers are rounded and clamped into range.
 * @param {unknown} raw
 * @returns {Crash|null}
 */
export function normalizeCrash(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y, h, k } = raw;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(h)) return null;
  if (k !== 'w' && k !== 's') return null;
  const clampCoord = (v) => Math.max(-MAX_CRASH_COORD, Math.min(MAX_CRASH_COORD, Math.round(v)));
  return { x: clampCoord(x), y: clampCoord(y), h: ((Math.round(h) % 360) + 360) % 360, k };
}

/**
 * Keep at most `max` items, spread evenly over the list.
 * @template T @param {T[]} list @param {number} max @returns {T[]}
 */
export function sampleEvenly(list, max) {
  if (list.length <= max) return list.slice();
  const out = [];
  for (let i = 0; i < max; i++) out.push(list[Math.floor((i * list.length) / max)]);
  return out;
}

/** Total order: time, then earlier timestamp (entries without one go last), then id. */
export function compareEntries(a, b) {
  if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
  const ta = a.ts ?? Infinity;
  const tb = b.ts ?? Infinity;
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Drop invalid entries and keep each id's best one. */
function bestPerId(lists) {
  const best = new Map();
  for (const list of lists) {
    for (const raw of list || []) {
      const entry = normalizeEntry(raw);
      if (!entry) continue;
      const prev = best.get(entry.id);
      if (!prev || compareEntries(entry, prev) < 0) best.set(entry.id, entry);
    }
  }
  return [...best.values()];
}

/**
 * Merge humans and bots into a ranked leaderboard (fastest first).
 * @param {Entry[]} humanEntries @param {Entry[]} botEntries @returns {Entry[]} copies with `.rank`
 */
export function buildBoard(humanEntries, botEntries) {
  const board = bestPerId([humanEntries, botEntries]).sort(compareEntries);
  board.forEach((e, i) => { e.rank = i + 1; });
  return board;
}

/**
 * The ghost to hunt: the entry immediately above my best, or the slowest entry if I have none.
 * @param {Entry[]} board output of buildBoard
 * @param {string} myId @param {number|null} myBestMs
 * @returns {Entry|null} null when there is nobody left to beat
 */
export function targetFor(board, myId, myBestMs) {
  for (let i = board.length - 1; i >= 0; i--) {
    const e = board[i];
    if (e.id === myId) continue;
    if (myBestMs == null || e.timeMs < myBestMs) return e;
  }
  return null;
}

/**
 * Where `timeMs` places me. A new time ranks behind existing equal times.
 * @returns {{rank:number, total:number}} total includes me
 */
export function rankOfTime(board, timeMs, myId) {
  let others = 0;
  let ahead = 0;
  let mine = null;
  for (const e of board) {
    if (e.id === myId) { mine = e; continue; }
    others++;
    if (e.timeMs <= timeMs) ahead++;
  }
  const rank = mine && mine.timeMs === timeMs && mine.rank ? mine.rank : ahead + 1;
  return { rank, total: others + 1 };
}

/** @returns {string} e.g. 'top 4%' */
export function percentileLabel(rank, total) {
  // multiply first so that exact percentages do not round up through float error
  const pct = total > 0 ? Math.ceil((rank * 100) / total) : 100;
  return `top ${Math.max(1, Math.min(100, pct))}%`;
}

/**
 * Average of each country's best 100 human times, fastest country first.
 * @param {Entry[]} humanEntries
 * @returns {{country:string, avgMs:number, count:number, drivers:number}[]}
 *   count = times averaged (≤100), drivers = all of that country's drivers
 */
export function countryBattle(humanEntries) {
  const byCountry = new Map();
  for (const e of bestPerId([humanEntries])) {
    if (e.bot || e.id.startsWith('bot:') || e.country === '') continue;
    if (!byCountry.has(e.country)) byCountry.set(e.country, []);
    byCountry.get(e.country).push(e.timeMs);
  }
  const rows = [];
  for (const [country, times] of byCountry) {
    times.sort((a, b) => a - b);
    const top = times.slice(0, COUNTRY_TOP_N);
    const sum = top.reduce((acc, t) => acc + t, 0);
    rows.push({ country, avgMs: Math.round(sum / top.length), count: top.length, drivers: times.length });
  }
  return rows.sort((a, b) => a.avgMs - b.avgMs || (a.country < b.country ? -1 : 1));
}

/** @returns {string} 'm:ss.mmm' */
export function formatTime(ms) {
  const t = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const min = Math.floor(t / 60000);
  const sec = Math.floor(t / 1000) % 60;
  return `${min}:${String(sec).padStart(2, '0')}.${String(t % 1000).padStart(3, '0')}`;
}

/** @returns {string} signed seconds: '+0.213' / '-1.004' */
export function formatDelta(ms) {
  const t = Number.isFinite(ms) ? Math.round(ms) : 0;
  const a = Math.abs(t);
  return `${t < 0 ? '-' : '+'}${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, '0')}`;
}
