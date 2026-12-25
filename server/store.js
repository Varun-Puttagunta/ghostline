// JSON-file persistence, one file per day, written atomically (temp file + rename).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DAYS_IN_MEMORY = 4;

/** @typedef {{entries: Map<string, object>, crashes: Map<string, object[]>, crashCount: number}} Day */

/**
 * @param {string} dataDir
 * @returns {{load(dayKey:string):Promise<Day>, save(dayKey:string):Promise<void>, close():Promise<void>}}
 */
export function createStore(dataDir) {
  const days = new Map(); // dayKey -> Promise<Day>
  const loaded = new Map(); // dayKey -> Day
  const tails = new Map(); // dayKey -> last write
  const waiting = new Map(); // dayKey -> write that has not started yet
  let tmpSeq = 0;

  const fileFor = (dayKey) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) throw new Error('bad day key');
    return path.join(dataDir, `day-${dayKey}.json`);
  };

  async function read(dayKey) {
    const file = fileFor(dayKey);
    let raw = null;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`store: cannot read ${file}: ${err.message}`);
        // keep the unreadable file for inspection rather than overwriting it
        if (err instanceof SyntaxError) await rename(file, `${file}.corrupt-${process.pid}`);
        else throw err;
      }
    }
    const day = {
      entries: new Map((raw?.entries ?? []).map((e) => [e.id, e])),
      crashes: new Map(raw?.crashes ?? []),
      crashCount: 0,
    };
    for (const list of day.crashes.values()) day.crashCount += list.length;
    loaded.set(dayKey, day);
    return day;
  }

  function load(dayKey) {
    let day = days.get(dayKey);
    if (!day) {
      day = read(dayKey);
      day.catch(() => days.delete(dayKey));
      days.set(dayKey, day);
      for (const old of days.keys()) {
        if (days.size <= DAYS_IN_MEMORY) break;
        if (old !== dayKey && !waiting.has(old)) {
          days.delete(old);
          loaded.delete(old);
        }
      }
    }
    return day;
  }

  /** Persist a loaded day. Calls made while a write is pending share the next one. */
  function save(dayKey) {
    if (waiting.has(dayKey)) return waiting.get(dayKey);
    const day = loaded.get(dayKey);
    if (!day) return Promise.resolve();
    const next = (tails.get(dayKey) ?? Promise.resolve()).catch(() => {}).then(async () => {
      waiting.delete(dayKey);
      const file = fileFor(dayKey);
      const tmp = `${file}.${process.pid}.${tmpSeq++}.tmp`;
      await mkdir(dataDir, { recursive: true });
      await writeFile(tmp, JSON.stringify({
        entries: [...day.entries.values()],
        crashes: [...day.crashes],
      }));
      await rename(tmp, file);
    });
    waiting.set(dayKey, next);
    tails.set(dayKey, next);
    return next;
  }

  async function close() {
    await Promise.allSettled([...tails.values()]);
  }

  return { load, save, close };
}
