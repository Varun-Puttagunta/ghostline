// Zero-dependency GHOSTLINE server: static files from public/ plus the leaderboard REST API.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { dayNumber, dayKey as dayKeyOf } from '../public/shared/day.js';
import { generateTrack } from '../public/shared/track.js';
import { decodeReplay, analyzeReplay } from '../public/shared/replay.js';
import { SIM_VERSION } from '../public/shared/sim.js';
import {
  normalizeEntry, normalizeCrash, sanitizeName, isCountryCode, compareEntries, sampleEvenly,
  MAX_REPLAY_LENGTH,
} from '../public/shared/board.js';
import { createStore } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BODY_LIMIT = 64 * 1024;
const GRACE_MS = 10 * 60 * 1000;
const MAX_CRASHES_PER_PLAYER = 80;
const MAX_CRASHES_PER_DAY = 5000;
const MAX_CRASHES_SENT = 1500;
const MAX_ENTRIES_SENT = 2000;
const ID_PATTERN = /^[a-zA-Z0-9:_-]{6,64}$/;
const gzipAsync = promisify(gzip);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function send(req, res, status, type, body, headers = {}) {
  const all = {
    'content-type': type,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    ...headers,
  };
  let out = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (out.length > 1024 && /^(text|application\/(json|manifest))|svg/.test(type)
    && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    out = await gzipAsync(out);
    all['content-encoding'] = 'gzip';
    all.vary = 'accept-encoding';
  }
  all['content-length'] = out.length;
  res.writeHead(status, all);
  res.end(req.method === 'HEAD' ? undefined : out);
}

const sendJson = (req, res, status, value, headers) =>
  send(req, res, status, MIME['.json'], JSON.stringify(value), headers);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      reject(new HttpError(415, 'json_only'));
      return;
    }
    if (Number(req.headers['content-length']) > BODY_LIMIT) {
      reject(new HttpError(413, 'too_large'));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) reject(new HttpError(413, 'too_large'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        resolve(value);
      } catch {
        reject(new HttpError(400, 'bad_json'));
      }
    });
    req.on('error', reject);
  });
}

/** Fixed one-minute window per client address. */
function createRateLimit(perMinute, now) {
  const hits = new Map();
  let windowStart = now();
  return (key) => {
    if (now() - windowStart >= 60000) {
      hits.clear();
      windowStart = now();
    }
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= perMinute;
  };
}

/**
 * Start the server.
 * @param {{port?:number, host?:string, dataDir?:string, publicDir?:string,
 *          postsPerMinute?:number, now?:() => number}} [options]
 * @returns {Promise<{server:http.Server, port:number, url:string, close():Promise<void>}>}
 */
export async function createServer({
  port = 8787,
  host,
  dataDir = path.join(ROOT, 'data'),
  publicDir = path.join(ROOT, 'public'),
  postsPerMinute = 30,
  now = Date.now,
} = {}) {
  const publicRoot = path.resolve(publicDir);
  const store = createStore(path.resolve(dataDir));
  const tracks = new Map(); // dayNum -> Track
  const allow = createRateLimit(postsPerMinute, now);

  function trackFor(dayNum) {
    let track = tracks.get(dayNum);
    if (!track) {
      track = generateTrack(dayNum);
      tracks.set(dayNum, track);
      if (tracks.size > 3) tracks.delete(tracks.keys().next().value);
    }
    return track;
  }

  /** The day number for a submission: today's, or yesterday's shortly after midnight. */
  function openDay(key) {
    for (const at of [now(), now() - GRACE_MS]) {
      const n = dayNumber(at);
      if (dayKeyOf(n) === key) return n;
    }
    throw new HttpError(400, 'wrong_day');
  }

  function playerId(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id) || id.startsWith('bot:')) {
      throw new HttpError(400, 'bad_id');
    }
    return id;
  }

  async function getBoard(url) {
    const key = url.searchParams.get('day') ?? '';
    const parsed = Date.parse(`${key}T00:00:00Z`);
    // the round trip rejects impossible dates and anything that is not YYYY-MM-DD
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== key) {
      throw new HttpError(400, 'bad_day');
    }
    const day = await store.load(key);
    let entries = [...day.entries.values()].filter((e) => e.v === SIM_VERSION).sort(compareEntries);
    if (entries.length > MAX_ENTRIES_SENT) {
      // the leaders in full, the field sampled evenly so every pace has someone to hunt
      entries = entries.slice(0, 200)
        .concat(sampleEvenly(entries.slice(200), MAX_ENTRIES_SENT - 200));
    }
    // a player's id is their only credential: everyone else sees a one-way alias
    const me = url.searchParams.get('me');
    entries = entries.map((e) => (e.id === me ? e
      : { ...e, id: 'p:' + createHash('sha256').update(e.id).digest('hex').slice(0, 16) }));
    const crashes = sampleEvenly([...day.crashes.values()].flat(), MAX_CRASHES_SENT);
    return { entries, crashes };
  }

  async function postRun(body) {
    const num = openDay(body.dayKey);
    const id = playerId(body.id);
    if (typeof body.replay !== 'string' || body.replay.length > MAX_REPLAY_LENGTH) {
      throw new HttpError(400, 'bad_replay');
    }
    const country = body.country ?? '';
    if (!isCountryCode(country)) throw new HttpError(400, 'bad_country');

    const inputs = decodeReplay(body.replay);
    if (!inputs) throw new HttpError(400, 'bad_replay');
    const result = analyzeReplay(trackFor(num), inputs);
    if (!result.ok) throw new HttpError(422, 'not_finished');

    const entry = normalizeEntry({
      id,
      name: sanitizeName(body.name),
      country,
      timeMs: Math.round(result.timeMs),
      replay: body.replay,
      ts: now(),
      v: SIM_VERSION,
    });
    if (!entry) throw new HttpError(422, 'bad_time');

    const day = await store.load(body.dayKey);
    const best = day.entries.get(id);
    if (!best || best.v !== SIM_VERSION || entry.timeMs < best.timeMs) {
      day.entries.set(id, entry);
      await store.save(body.dayKey);
    } else if (best.name !== entry.name || best.country !== entry.country) {
      day.entries.set(id, { ...best, name: entry.name, country: entry.country });
      await store.save(body.dayKey);
    }
    return { ok: true, timeMs: entry.timeMs };
  }

  async function postCrashes(body) {
    openDay(body.dayKey);
    const id = playerId(body.id);
    if (!Array.isArray(body.crashes)) throw new HttpError(400, 'bad_crashes');
    const fresh = body.crashes.slice(-MAX_CRASHES_PER_PLAYER).map(normalizeCrash).filter(Boolean);
    if (!fresh.length) return { ok: true };

    const day = await store.load(body.dayKey);
    const old = day.crashes.get(id) ?? [];
    const room = MAX_CRASHES_PER_DAY - (day.crashCount - old.length);
    const limit = Math.min(MAX_CRASHES_PER_PLAYER, Math.max(old.length, room));
    if (limit <= 0) return { ok: true };
    const list = old.concat(fresh).slice(-limit);
    day.crashes.set(id, list);
    day.crashCount += list.length - old.length;
    await store.save(body.dayKey);
    return { ok: true };
  }

  async function api(req, res, url) {
    const route = url.pathname.slice('/api/'.length);
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && route === 'day') {
      const t = now();
      const num = dayNumber(t);
      return sendJson(req, res, 200, {
        dayNum: num, dayKey: dayKeyOf(num), simVersion: SIM_VERSION, serverNow: t,
      });
    }
    if (reading && route === 'board') return sendJson(req, res, 200, await getBoard(url));
    const post = route === 'run' ? postRun : route === 'crashes' ? postCrashes : null;
    if (post) {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      if (!allow(req.socket.remoteAddress)) throw new HttpError(429, 'rate_limited');
      return sendJson(req, res, 200, await post(await readJsonBody(req)));
    }
    throw new HttpError(404, 'not_found');
  }

  async function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'bad_path');
    }
    if (pathname.includes('\0') || pathname.includes('\\')) throw new HttpError(400, 'bad_path');
    // no dot segments or hidden files
    if (pathname.split('/').some((part) => part.startsWith('.'))) throw new HttpError(404, 'not_found');
    let file = path.join(publicRoot, pathname);
    if (file !== publicRoot && !file.startsWith(publicRoot + path.sep)) {
      throw new HttpError(404, 'not_found');
    }
    let data;
    try {
      if ((await stat(file)).isDirectory()) {
        // relative URLs on the page need the trailing slash
        if (!pathname.endsWith('/')) {
          // built from the resolved path so it can never point at another host
          const rel = path.relative(publicRoot, file).split(path.sep).map(encodeURIComponent);
          res.writeHead(301, { location: `/${rel.join('/')}/`, 'content-length': 0 });
          return res.end();
        }
        file = path.join(file, 'index.html');
      }
      data = await readFile(file);
    } catch {
      throw new HttpError(404, 'not_found');
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    return send(req, res, 200, type, data);
  }

  const server = http.createServer(async (req, res) => {
    let isApi = false;
    try {
      // prefixing a host keeps paths such as '//x' from being read as one
      const url = new URL(`http://localhost${req.url.startsWith('/') ? '' : '/'}${req.url}`);
      isApi = url.pathname.startsWith('/api/');
      await (isApi ? api(req, res, url) : serveStatic(req, res, url));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) return res.destroy();
      const code = err instanceof HttpError ? err.code : 'server_error';
      const headers = status === 413 ? { connection: 'close' } : undefined;
      if (isApi) await sendJson(req, res, status, { ok: false, error: code }, headers);
      else await send(req, res, status, MIME['.txt'], code, headers);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const actual = server.address().port;

  return {
    server,
    port: actual,
    url: `http://localhost:${actual}/`,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await store.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createServer({
    port: Number(process.env.PORT || 8787),
    dataDir: path.resolve(process.env.DATA_DIR || './data'),
  });
  console.log(`GHOSTLINE running at ${app.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => app.close().then(() => process.exit(0)));
  }
}
