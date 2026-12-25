import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const missing = ['dmath', 'rng', 'day', 'track', 'sim', 'replay', 'bot']
  .filter((m) => !existsSync(path.join(root, 'public/shared', `${m}.js`)));
const skip = missing.length ? `core modules not present yet: ${missing.join(', ')}` : false;

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
let clock = NOW;
let app; let tmp; let core; let bots; let today;

async function start() {
  const { createServer } = await import('../server/server.js');
  return createServer({
    port: 0,
    dataDir: path.join(tmp, 'data'),
    publicDir: path.join(tmp, 'public'),
    postsPerMinute: 1000,
    now: () => clock,
  });
}

before(async () => {
  if (skip) return;
  tmp = await mkdtemp(path.join(os.tmpdir(), 'ghostline-'));
  await mkdir(path.join(tmp, 'public/js'), { recursive: true });
  await writeFile(path.join(tmp, 'public/index.html'), '<!doctype html><title>t</title>');
  await writeFile(path.join(tmp, 'public/js/a.js'), 'export default 1;');
  await writeFile(path.join(tmp, 'secret.txt'), 'SECRET');
  const [day, track, bot, sim] = await Promise.all(['day', 'track', 'bot', 'sim']
    .map((m) => import(`../public/shared/${m}.js`)));
  core = { day, track, bot, sim };
  today = { num: day.dayNumber(NOW) };
  today.key = day.dayKey(today.num);
  bots = bot.generateBots(track.generateTrack(today.num));
  app = await start();
});

after(async () => {
  await app?.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

/** Raw request: the path is sent exactly as given (fetch would normalize '..'). */
function raw(method, urlPath, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function post(urlPath, value) {
  const res = await raw('POST', urlPath, {
    body: JSON.stringify(value), headers: { 'content-type': 'application/json' },
  });
  return { status: res.status, json: JSON.parse(res.text) };
}

const board = async (key = today.key) => JSON.parse((await raw('GET', `/api/board?day=${key}`)).text);

const run = (over = {}) => ({
  dayKey: today.key, id: 'test:player1', name: '  Tess  ', country: 'NZ', replay: bots[0].replay, ...over,
});

test('serves static files with the right types', { skip }, async () => {
  const index = await raw('GET', '/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html/);
  assert.equal(index.headers['cache-control'], 'no-cache');
  const js = await raw('GET', '/js/a.js');
  assert.match(js.headers['content-type'], /^text\/javascript/);
  const head = await raw('HEAD', '/js/a.js');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal((await raw('GET', '/nope.js')).status, 404);
  assert.equal((await raw('DELETE', '/js/a.js')).status, 405);
});

test('refuses path traversal', { skip }, async () => {
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt',
    '/js/..%2f..%2fsecret.txt', '/..%5csecret.txt', '/%00', '/%zz', '//secret.txt']) {
    const res = await raw('GET', p);
    assert.notEqual(res.status, 200, p);
    assert.doesNotMatch(res.text, /SECRET/, p);
  }
});

test('GET /api/day', { skip }, async () => {
  const info = JSON.parse((await raw('GET', '/api/day')).text);
  assert.deepEqual(info, {
    dayNum: today.num, dayKey: today.key, simVersion: core.sim.SIM_VERSION, serverNow: NOW,
  });
});

test('accepts a real replay and times it itself', { skip }, async () => {
  const res = await post('/api/run', run({ timeMs: 1 }));
  assert.deepEqual(res, { status: 200, json: { ok: true, timeMs: bots[0].timeMs } });
  const { entries } = await board();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].timeMs, bots[0].timeMs);
  assert.equal(entries[0].name, 'Tess');
  assert.equal(entries[0].country, 'NZ');
  assert.equal(entries[0].v, core.sim.SIM_VERSION);
});

test('keeps only the best run per player, and allows renaming', { skip }, async () => {
  const slower = bots[bots.length - 1];
  assert.equal((await post('/api/run', run({ replay: slower.replay, name: 'Renamed' }))).status, 200);
  const { entries } = await board();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].timeMs, bots[0].timeMs);
  assert.equal(entries[0].name, 'Renamed');
});

test('rejects bad submissions', { skip }, async () => {
  const bad = [
    run({ replay: '!!!not-a-replay' }), run({ replay: '' }), run({ replay: 5 }),
    run({ dayKey: core.day.dayKey(today.num + 1) }), run({ dayKey: core.day.dayKey(today.num - 1) }),
    run({ dayKey: '../x' }), run({ id: 'bot:1234' }), run({ id: 'x' }), run({ country: 'nz' }),
  ];
  for (const body of bad) {
    const res = await post('/api/run', body);
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(body).slice(0, 80));
    assert.equal(res.json.ok, false);
  }
  const huge = await post('/api/run', run({ replay: 'A'.repeat(70000) }));
  assert.equal(huge.status, 413);
  assert.equal((await raw('POST', '/api/run', { body: 'x', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await raw('POST', '/api/run', { body: '{', headers: { 'content-type': 'application/json' } })).status, 400);
  assert.equal((await raw('GET', '/api/board?day=..%2F..%2Fx')).status, 400);
  assert.equal((await raw('GET', '/api/run')).status, 405);
  assert.equal((await raw('GET', '/api/constructor')).status, 404);
});

test("yesterday's run is accepted only during the grace period", { skip }, async () => {
  const midnight = Date.UTC(2026, 11, 28);
  try {
    clock = midnight + 9 * 60 * 1000;
    assert.equal((await post('/api/run', run({ id: 'late:player' }))).status, 200);
    clock = midnight + 11 * 60 * 1000;
    assert.equal((await post('/api/run', run({ id: 'late:player2' }))).json.error, 'wrong_day');
  } finally {
    clock = NOW;
  }
});

test('crashes round-trip, clamped and capped per player', { skip }, async () => {
  const res = await post('/api/crashes', {
    dayKey: today.key,
    id: '__proto__',
    crashes: [{ x: 10.2, y: -20, h: 370, k: 'w' }, { x: 1, y: 1, h: 1, k: 'nope' }, null],
  });
  assert.deepEqual(res.json, { ok: true });
  assert.deepEqual((await board()).crashes, [{ x: 10, y: -20, h: 10, k: 'w' }]);

  const many = Array.from({ length: 100 }, (_, i) => ({ x: i, y: 0, h: 0, k: 's' }));
  await post('/api/crashes', { dayKey: today.key, id: '__proto__', crashes: many });
  const { crashes } = await board();
  assert.equal(crashes.length, 80);
  assert.equal(crashes[79].x, 99);
});

test('data survives a restart', { skip }, async () => {
  await app.close();
  app = await start();
  const data = await board();
  // ids are credentials: other players only ever see a one-way alias
  assert.ok(!data.entries.some((e) => e.id === 'test:player1'));
  assert.ok(data.entries.every((e) => /^p:[0-9a-f]{16}$/.test(e.id)));
  const mine = JSON.parse((await raw('GET', `/api/board?day=${today.key}&me=test:player1`)).text);
  assert.ok(mine.entries.some((e) => e.id === 'test:player1'));
  assert.equal(data.crashes.length, 80);
  const files = await readdir(path.join(tmp, 'data'));
  assert.ok(files.includes(`day-${today.key}.json`));
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
});

test('rate limits POSTs', { skip }, async () => {
  const { createServer } = await import('../server/server.js');
  const limited = await createServer({ port: 0, dataDir: path.join(tmp, 'd2'), postsPerMinute: 2, now: () => clock });
  const prev = app;
  app = limited;
  try {
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await post('/api/crashes', { dayKey: today.key, id: 'abcdef', crashes: [] })).status);
    }
    assert.deepEqual(statuses, [200, 200, 429]);
  } finally {
    app = prev;
    await limited.close();
  }
});
