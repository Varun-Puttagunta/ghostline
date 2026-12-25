// Leaderboard + crash-memory networking. Starts instantly as a local (offline) board and
// upgrades to a shared backend if one answers: the artifact database or the Node REST API.

import {
  normalizeEntry, normalizeCrash, sanitizeName, isCountryCode, compareEntries, sampleEvenly,
} from '../shared/board.js';

const CACHE_PREFIX = 'gl1:net:';
const MAX_MY_CRASHES = 80;
const MAX_CRASHES = 1500;
const MAX_CACHED_ENTRIES = 300;
const POLL_MS = 20000;
const FLUSH_MS = 8000;
const PROBE_TIMEOUT_MS = 2500;
const REQUEST_TIMEOUT_MS = 8000;

/* ---------- storage (localStorage may throw) ---------- */

function readJson(key) {
  try { return JSON.parse(globalThis.localStorage.getItem(key)); } catch { return null; }
}

function writeJson(key, value) {
  try { globalThis.localStorage.setItem(key, JSON.stringify(value)); } catch { /* full or blocked */ }
}

/** Remove caches of other days so they do not eat the storage quota. */
function pruneCaches(keepKey) {
  try {
    const ls = globalThis.localStorage;
    const stale = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && k.startsWith(CACHE_PREFIX) && k !== keepKey) stale.push(k);
    }
    for (const k of stale) ls.removeItem(k);
  } catch { /* ignore */ }
}

/* ---------- validation of untrusted data ---------- */

const cleanCrashes = (list) =>
  (Array.isArray(list) ? list : []).map(normalizeCrash).filter(Boolean);

function cleanEntry(raw, simVersion) {
  const e = normalizeEntry(raw);
  // a replay recorded on another simulation version cannot be replayed
  if (!e || e.bot || e.id.startsWith('bot:') || (e.v !== undefined && e.v !== simVersion)) return null;
  return e;
}

const crashKey = (c) => `${c.x},${c.y},${c.h},${c.k}`;

/** Multiset union: `mine` plus whatever `theirs` holds beyond it, at most `max` long. */
function unionCrashes(mine, theirs, max) {
  const have = new Map();
  for (const c of mine) have.set(crashKey(c), (have.get(crashKey(c)) || 0) + 1);
  const extra = [];
  for (const c of theirs) {
    const n = have.get(crashKey(c)) || 0;
    if (n > 0) have.set(crashKey(c), n - 1);
    else extra.push(c);
  }
  return sampleEvenly(extra, Math.max(0, max - mine.length)).concat(mine);
}

/** Take crashes round-robin (newest first) so every player is represented equally. */
function fairShare(lists, max) {
  const out = [];
  for (let depth = 1; out.length < max; depth++) {
    let any = false;
    for (const list of lists) {
      if (depth > list.length || out.length >= max) continue;
      out.push(list[list.length - depth]);
      any = true;
    }
    if (!any) break;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- net ---------- */

/**
 * @param {{dayKey:string, profile:{id:string,name:string,country:string}, simVersion:number}} opts
 */
export function createNet({ dayKey, profile, simVersion }) {
  const cacheKey = `${CACHE_PREFIX}${dayKey}`;
  const listeners = new Set();
  const rejected = new Set();
  let me = copyProfile(profile);
  let disposed = false;
  let backend = null; // { pushRun(), pushCrashes(), dispose() }

  pruneCaches(cacheKey);
  const cache = readJson(cacheKey) || {};

  /** My own best of the day, as recorded on this device (or recovered from the backend). */
  let mine = cleanEntry(cache.mine, simVersion);
  let myCrashes = cleanCrashes(cache.myCrashes).slice(-MAX_MY_CRASHES);
  let unsent = cleanCrashes(cache.unsent).slice(-MAX_MY_CRASHES); // not yet POSTed (server mode)
  let remoteEntries = (Array.isArray(cache.entries) ? cache.entries : [])
    .map((e) => cleanEntry(e, simVersion)).filter(Boolean);
  let remoteCrashes = cleanCrashes(cache.crashes).slice(0, MAX_CRASHES);

  const net = {
    kind: 'local',
    canWrite: false,
    myId: me.id,
    entries: [],
    crashes: [],
    onChange,
    submitRun,
    reportCrashes,
    updateProfile,
    reject,
    dispose,
  };

  function copyProfile(p) {
    return {
      id: String(p?.id ?? ''),
      name: sanitizeName(p?.name),
      country: isCountryCode(p?.country) ? p.country : '',
    };
  }

  function onChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  function emit() {
    if (disposed) return;
    for (const cb of [...listeners]) {
      try { cb(net); } catch (err) { console.error(err); }
    }
  }

  /** Is this remote entry me? (by id, or by carrying exactly my replay) */
  const isMe = (e) =>
    e.id === net.myId || e.id === me.id || (!!mine && mine.replay !== '' && e.replay === mine.replay);

  /** Recompute the public views, notify, and persist. */
  function refresh() {
    let own = mine ? { ...mine, id: net.myId } : null;
    const others = [];
    for (const e of remoteEntries) {
      if (rejected.has(e.id)) continue;
      if (!isMe(e)) others.push(e);
      else if (!own || e.timeMs < own.timeMs) own = { ...e, id: net.myId };
    }
    net.entries = own ? [...others, own] : others;
    net.crashes = unionCrashes(myCrashes, remoteCrashes, MAX_CRASHES);
    persist(others);
    emit();
  }

  function persist(others) {
    let cached = others;
    if (cached.length > MAX_CACHED_ENTRIES) {
      // the leaders, plus the ghosts around my own time
      const sorted = cached.slice().sort(compareEntries);
      const at = mine ? sorted.findIndex((e) => e.timeMs >= mine.timeMs) : sorted.length - 1;
      const from = Math.max(50, Math.min(sorted.length - 250, (at < 0 ? sorted.length : at) - 200));
      cached = sorted.slice(0, 50).concat(sorted.slice(from, from + 250));
    }
    writeJson(cacheKey, { mine, myCrashes, unsent, entries: cached, crashes: remoteCrashes });
  }

  /** Keep `entry` as my best if it beats what I have. */
  function adoptMine(entry) {
    if (!mine || entry.timeMs < mine.timeMs) mine = { ...entry, id: me.id };
  }

  function submitRun({ name, country, timeMs, replay }) {
    const entry = cleanEntry({
      id: me.id,
      name,
      country: isCountryCode(country) ? country : '',
      timeMs: Math.round(timeMs),
      replay,
      ts: Date.now(),
      v: simVersion,
    }, simVersion);
    if (!entry || disposed) return Promise.resolve();
    me = { ...me, name: entry.name, country: entry.country };
    adoptMine(entry);
    refresh();
    return backend ? backend.pushRun().catch(() => {}) : Promise.resolve();
  }

  function reportCrashes(crashList) {
    const list = cleanCrashes(crashList);
    if (!list.length || disposed) return;
    myCrashes = myCrashes.concat(list).slice(-MAX_MY_CRASHES);
    unsent = unsent.concat(list).slice(-MAX_MY_CRASHES);
    refresh();
    backend?.pushCrashes();
  }

  function updateProfile(p) {
    me = copyProfile(p);
    if (net.kind !== 'artifact' || !net.myId.startsWith('u:')) net.myId = me.id;
    if (mine) mine = { ...mine, id: me.id, name: me.name, country: me.country };
    refresh();
    if (mine) backend?.pushRun().catch(() => {});
  }

  /** Hide a remote entry that failed verification (e.g. its replay does not reproduce its time). */
  function reject(id) {
    if (id === net.myId || rejected.has(id)) return;
    rejected.add(id);
    refresh();
  }

  function dispose() {
    if (disposed) return;
    backend?.dispose();
    disposed = true;
    listeners.clear();
  }

  /* ----- shared plumbing ----- */

  /** Coalesce calls into at most one `run` every FLUSH_MS, plus immediately when the page hides. */
  function throttled(run) {
    let timer = null;
    let last = 0;
    const flush = (leaving) => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      last = Date.now();
      run(leaving);
    };
    return {
      schedule() {
        if (timer !== null) return;
        timer = setTimeout(flush, Math.max(1000, last + FLUSH_MS - Date.now()));
      },
      flush,
      cancel() { clearTimeout(timer); timer = null; },
    };
  }

  /** Listen for the page being hidden / shown. Returns a remover. */
  function watchVisibility(onHidden, onVisible) {
    const doc = globalThis.document;
    if (!doc?.addEventListener) return () => {};
    const change = () => (doc.visibilityState === 'hidden' ? onHidden() : onVisible?.());
    doc.addEventListener('visibilitychange', change);
    globalThis.addEventListener?.('pagehide', onHidden);
    return () => {
      doc.removeEventListener('visibilitychange', change);
      globalThis.removeEventListener?.('pagehide', onHidden);
    };
  }

  /* ----- (a) artifact database ----- */

  async function startArtifact(claude) {
    const userPromise = Promise.resolve().then(() => claude.use('user')).catch(() => null);
    const db = await claude.use('db');
    if (!db || disposed) return false;

    let uid = null;
    let denied = false;
    const unsubscribes = [];
    const chains = new Map(); // doc path -> tail of its write queue
    const written = new Map(); // doc path -> JSON of its last known content

    /** Run a db verb; retry once on transient errors; undefined on failure. */
    async function attempt(verb) {
      for (let i = 0; i < 2; i++) {
        try {
          return await verb();
        } catch (err) {
          if (err?.code === 'invalid_argument') {
            denied = true;
            net.canWrite = false;
            emit();
            return undefined;
          }
          if (i === 0) await sleep(400 + Math.random() * 1600);
        }
      }
      return undefined;
    }

    /** One operation at a time per document. */
    function queue(path, job) {
      const next = (chains.get(path) || Promise.resolve()).then(job).catch(() => {});
      chains.set(path, next);
      return next;
    }

    async function write(path, data) {
      const json = JSON.stringify(data);
      if (written.get(path) === json) return;
      const ok = await attempt(async () => { await db.doc(path).set(data); return true; });
      if (ok) written.set(path, json);
    }

    // not tied to `disposed`: the last flush of a disposed net must still go out
    const writable = () => uid && !denied;

    /** My stored doc for today: {...data} / null when none / undefined when unreadable. */
    async function readOwn(path) {
      const snap = await attempt(() => db.doc(path).get());
      if (!snap) return undefined;
      const data = snap.exists ? snap.data() : null;
      return data && data.day === dayKey ? data : null;
    }

    function syncRun() {
      if (!writable()) return Promise.resolve();
      const path = `runs/${uid}`;
      return queue(path, async () => {
        if (!writable()) return;
        const data = await readOwn(path);
        if (data === undefined) return; // never overwrite what we could not read
        const stored = data && cleanEntry({ ...data, id: me.id }, simVersion);
        if (stored) {
          // a faster time from another device wins over this one
          if (!mine || stored.timeMs < mine.timeMs) {
            adoptMine(stored);
            refresh();
          }
          written.set(path, JSON.stringify(runDoc(stored)));
        }
        if (mine) await write(path, runDoc({ ...mine, name: me.name, country: me.country }));
      });
    }

    const runDoc = (e) => ({
      day: dayKey, name: e.name, country: e.country, timeMs: e.timeMs,
      replay: e.replay, ts: e.ts ?? 0, v: simVersion,
    });

    const crashDoc = () => ({ day: dayKey, list: myCrashes.map((c) => [c.x, c.y, c.h, c.k]) });

    const unpack = (list) => cleanCrashes(
      (Array.isArray(list) ? list.slice(-MAX_MY_CRASHES) : [])
        .map((a) => (Array.isArray(a) ? { x: a[0], y: a[1], h: a[2], k: a[3] } : null)),
    );

    let crashesLoaded = false; // my stored marks have been merged, so writing cannot lose them
    const crashWriter = throttled(() => {
      if (!writable() || !myCrashes.length) return;
      const path = `crashes/${uid}`;
      queue(path, async () => {
        if (!crashesLoaded) {
          const data = await readOwn(path);
          if (data === undefined) return;
          if (data) {
            myCrashes = unionCrashes(myCrashes, unpack(data.list), MAX_MY_CRASHES);
            refresh();
          }
          crashesLoaded = true;
        }
        if (writable()) await write(path, crashDoc());
      });
    });

    function watch(name, apply) {
      const unsubscribe = db.collection(name).where('day', '==', dayKey).limit(1000).onSnapshot(
        (snapshot) => {
          if (disposed) return;
          try {
            apply(snapshot.docs);
            refresh();
          } catch (err) {
            console.warn('net: bad snapshot', err);
          }
        },
        (err) => console.warn('net: live updates stopped', err?.code),
      );
      unsubscribes.push(unsubscribe);
    }

    const stopVisibility = watchVisibility(() => crashWriter.flush());
    backend = {
      pushRun: syncRun,
      pushCrashes: () => { if (uid) crashWriter.schedule(); },
      dispose() {
        crashWriter.flush();
        crashWriter.cancel();
        stopVisibility();
        for (const u of unsubscribes) {
          try { u(); } catch { /* already dead */ }
        }
      },
    };
    net.kind = 'artifact';
    emit();

    watch('runs', (docs) => {
      remoteEntries = docs.map((d) => {
        const data = d.data();
        return data?.day === dayKey ? cleanEntry({ ...data, id: `u:${d.id}` }, simVersion) : null;
      }).filter(Boolean);
    });
    watch('crashes', (docs) => {
      const lists = [];
      for (const d of docs.slice().sort((a, b) => (a.id < b.id ? -1 : 1))) {
        const data = d.data();
        if (d.id !== uid && data?.day === dayKey) lists.push(unpack(data.list));
      }
      remoteCrashes = fairShare(lists, MAX_CRASHES);
    });

    // identity may arrive much later, or never (then this view is read-only)
    userPromise.then(async (user) => {
      const id = user ? await user.id() : null;
      if (!id || disposed) return;
      uid = String(id);
      net.myId = `u:${uid}`;
      net.canWrite = !denied;
      unsent = [];
      refresh();
      syncRun();
      if (myCrashes.length) crashWriter.schedule();
    }).catch(() => {});

    return true;
  }

  /* ----- (b) Node REST server ----- */

  async function request(url, { timeout = REQUEST_TIMEOUT_MS, body, keepalive } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        cache: 'no-store',
        ...(body && {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          keepalive,
        }),
      });
      let json = null;
      try { json = await res.json(); } catch { /* not JSON */ }
      return { status: res.status, json };
    } finally {
      clearTimeout(timer);
    }
  }

  async function startServer() {
    const probe = await request('./api/day', { timeout: PROBE_TIMEOUT_MS });
    const info = probe.status === 200 ? probe.json : null;
    if (!info || info.simVersion !== simVersion || disposed) return;

    let pollTimer = null;
    let polling = false;
    let lastPoll = 0;
    let runChain = Promise.resolve();
    let sentRun = ''; // signature of the last run the server answered
    const hidden = () => globalThis.document?.visibilityState === 'hidden';

    async function poll() {
      if (polling || disposed) return;
      polling = true;
      try {
        const res = await request(`./api/board?day=${encodeURIComponent(dayKey)}&me=${encodeURIComponent(me.id)}`);
        if (res.status === 200 && res.json && !disposed) {
          lastPoll = Date.now();
          remoteEntries = (Array.isArray(res.json.entries) ? res.json.entries : [])
            .map((e) => cleanEntry(e, simVersion)).filter(Boolean);
          remoteCrashes = cleanCrashes(res.json.crashes).slice(0, MAX_CRASHES);
          refresh();
          // catch the server up on anything driven while offline
          pushRun();
          if (unsent.length) crashWriter.schedule();
        }
      } catch { /* offline: keep what we have */ }
      polling = false;
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      if (disposed) return;
      pollTimer = setTimeout(async () => {
        if (!hidden()) await poll();
        schedulePoll();
      }, POLL_MS);
    }

    function pushRun() {
      runChain = runChain.then(async () => {
        if (!mine || disposed) return;
        const body = {
          dayKey, id: me.id, name: me.name, country: me.country, replay: mine.replay,
        };
        const signature = JSON.stringify(body);
        if (signature === sentRun) return;
        const known = remoteEntries.find((e) => e.id === me.id);
        if (known && known.timeMs <= mine.timeMs
          && known.name === me.name && known.country === me.country) return;
        const res = await request('./api/run', { body });
        if (res.status === 429 || res.status >= 500) return; // try again on a later poll
        sentRun = signature;
        if (res.json?.error === 'wrong_day') {
          net.canWrite = false;
          emit();
        }
      }).catch(() => {});
      return runChain;
    }

    const crashWriter = throttled(async (leaving) => {
      if (!unsent.length) return;
      const batch = unsent;
      unsent = [];
      refresh(); // persist, so a page closing mid-request does not send these twice
      try {
        const res = await request('./api/crashes', {
          body: { dayKey, id: me.id, crashes: batch }, keepalive: leaving === true,
        });
        if (res.status === 429 || res.status >= 500) throw new Error('retry later');
      } catch {
        unsent = batch.concat(unsent).slice(-MAX_MY_CRASHES);
      }
      if (!disposed) refresh();
    });

    const stopVisibility = watchVisibility(
      () => crashWriter.flush(true),
      () => { if (Date.now() - lastPoll > 5000) poll(); },
    );

    backend = {
      pushRun,
      pushCrashes: () => crashWriter.schedule(),
      dispose() {
        crashWriter.flush(true);
        crashWriter.cancel();
        clearTimeout(pollTimer);
        stopVisibility();
      },
    };
    net.kind = 'server';
    net.canWrite = info.dayKey === dayKey;
    emit();
    await poll();
    schedulePoll();
  }

  /* ----- probe, without blocking the caller ----- */

  async function probeBackends() {
    const claude = globalThis.window?.claude;
    if (claude && typeof claude.use === 'function') {
      try {
        if (await startArtifact(claude)) return;
      } catch (err) {
        console.warn('net: shared database unavailable', err?.code || err);
      }
    }
    if (!disposed && typeof fetch === 'function') await startServer();
  }

  refresh();
  probeBackends().catch(() => { /* stay local */ });
  return net;
}
