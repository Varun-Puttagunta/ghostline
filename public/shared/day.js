import { hashString } from './rng.js';

const DAY_MS = 86400000;
export const EPOCH_UTC_MS = Date.UTC(2026, 11, 25); // Daily Lap #1

export function dayNumber(nowMs) {
  return Math.max(1, Math.floor((nowMs - EPOCH_UTC_MS) / DAY_MS) + 1);
}

export function dayKey(dayNum) {
  return new Date(EPOCH_UTC_MS + (dayNum - 1) * DAY_MS).toISOString().slice(0, 10);
}

export function daySeed(dayNum) {
  return hashString('ghostline/day/' + dayNum);
}

export function msUntilNextDay(nowMs) {
  return (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS - nowMs;
}
