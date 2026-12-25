import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBoard, targetFor, rankOfTime, percentileLabel, countryBattle, formatTime, formatDelta,
  sanitizeName, normalizeEntry, normalizeCrash, sampleEvenly,
} from '../public/shared/board.js';

const E = (id, timeMs, extra = {}) =>
  ({ id, name: id, country: '', timeMs, replay: 'AAAA', ...extra });
const ids = (list) => list.map((e) => e.id);

test('buildBoard sorts, ranks and merges humans with bots', () => {
  const board = buildBoard([E('b', 32000), E('a', 31000)], [E('bot:1', 31500, { bot: true })]);
  assert.deepEqual(ids(board), ['a', 'bot:1', 'b']);
  assert.deepEqual(board.map((e) => e.rank), [1, 2, 3]);
  assert.equal(board[1].bot, true);
});

test('buildBoard breaks ties by timestamp then id', () => {
  const board = buildBoard(
    [E('z', 30000, { ts: 1 }), E('b', 30000, { ts: 5 }), E('a', 30000, { ts: 5 })],
    [E('bot:1', 30000)],
  );
  assert.deepEqual(ids(board), ['z', 'a', 'b', 'bot:1']);
});

test('buildBoard drops invalid entries and does not mutate input', () => {
  const good = E('ok', 30000);
  const bad = [
    null, 7, E('', 30000), E('x'.repeat(65), 30000), E('fast', 4999), E('slow', 600001),
    E('frac', 30000.5), E('nan', NaN), E('str', '30000'), E('rep', 30000, { replay: 5 }),
    E('long', 30000, { replay: 'a'.repeat(20001) }), E('cc', 30000, { country: 'usa' }),
    E('cc2', 30000, { country: undefined }),
  ];
  assert.deepEqual(ids(buildBoard([good, ...bad], [])), ['ok']);
  assert.equal(good.rank, undefined);
  assert.equal(buildBoard([E('min', 5000), E('max', 600000)], []).length, 2);
});

test('buildBoard dedupes by id keeping the best time, and sanitizes names', () => {
  const board = buildBoard([E('a', 33000), E('a', 31000, { name: '  Jo \n Bo ' }), E('a', 32000)], []);
  assert.equal(board.length, 1);
  assert.equal(board[0].timeMs, 31000);
  assert.equal(board[0].name, 'Jo Bo');
});

test('buildBoard handles empty input', () => {
  assert.deepEqual(buildBoard([], []), []);
  assert.deepEqual(buildBoard(undefined, undefined), []);
});

test('targetFor picks the entry just above my best', () => {
  const board = buildBoard([E('a', 30000), E('me', 32000), E('b', 31000), E('c', 33000)], []);
  assert.equal(targetFor(board, 'me', 32000).id, 'b');
  assert.equal(targetFor(board, 'me', 31000).id, 'a');
  assert.equal(targetFor(board, 'me', 40000).id, 'c');
  assert.equal(targetFor(board, 'me', null).id, 'c');
  assert.equal(targetFor(board, 'c', null).id, 'me');
});

test('targetFor returns null for the leader, an empty board, or a board of only me', () => {
  const board = buildBoard([E('me', 29000), E('a', 30000)], []);
  assert.equal(targetFor(board, 'me', 29000), null);
  assert.equal(targetFor([], 'me', null), null);
  assert.equal(targetFor(buildBoard([E('me', 29000)], []), 'me', null), null);
});

test('targetFor requires a strictly faster time', () => {
  const board = buildBoard([E('a', 30000, { ts: 1 }), E('b', 30000, { ts: 2 })], []);
  assert.equal(targetFor(board, 'me', 30000), null);
  assert.equal(targetFor(board, 'me', 30001).id, 'b');
});

test('rankOfTime counts where a time would place', () => {
  const board = buildBoard([E('a', 30000), E('me', 32000), E('b', 31000)], []);
  assert.deepEqual(rankOfTime(board, 29000, 'me'), { rank: 1, total: 3 });
  assert.deepEqual(rankOfTime(board, 30500, 'me'), { rank: 2, total: 3 });
  assert.deepEqual(rankOfTime(board, 32000, 'me'), { rank: 3, total: 3 });
  assert.deepEqual(rankOfTime(board, 31000, 'new'), { rank: 3, total: 4 });
  assert.deepEqual(rankOfTime([], 31000, 'me'), { rank: 1, total: 1 });
  const tied = buildBoard([E('me', 30000, { ts: 1 }), E('a', 30000, { ts: 2 })], []);
  assert.deepEqual(rankOfTime(tied, 30000, 'me'), { rank: 1, total: 2 });
});

test('percentileLabel', () => {
  assert.equal(percentileLabel(1, 1000), 'top 1%');
  assert.equal(percentileLabel(4, 100), 'top 4%');
  assert.equal(percentileLabel(7, 100), 'top 7%'); // 7/100*100 would ceil to 8
  assert.equal(percentileLabel(1, 3), 'top 34%');
  assert.equal(percentileLabel(5, 5), 'top 100%');
  assert.equal(percentileLabel(1, 0), 'top 100%');
});

test('countryBattle averages each country and ignores bots and blanks', () => {
  const rows = countryBattle([
    E('a', 30000, { country: 'US' }), E('b', 32000, { country: 'US' }),
    E('c', 30500, { country: 'FR' }), E('d', 10000), E('e', 10000, { country: 'DE', bot: true }),
    E('bot:2', 10000, { country: 'DE' }), E('a', 31000, { country: 'US' }),
  ]);
  assert.deepEqual(rows, [
    { country: 'FR', avgMs: 30500, count: 1, drivers: 1 },
    { country: 'US', avgMs: 31000, count: 2, drivers: 2 },
  ]);
  assert.deepEqual(countryBattle([]), []);
});

test('countryBattle only counts the best 100 per country', () => {
  const entries = [];
  for (let i = 0; i < 150; i++) entries.push(E(`p${i}`, 30000 + (149 - i) * 10, { country: 'JP' }));
  const [row] = countryBattle(entries);
  assert.equal(row.count, 100);
  assert.equal(row.drivers, 150);
  assert.equal(row.avgMs, 30495);
});

test('formatTime and formatDelta', () => {
  assert.equal(formatTime(31482), '0:31.482');
  assert.equal(formatTime(71482), '1:11.482');
  assert.equal(formatTime(5), '0:00.005');
  assert.equal(formatTime(600000), '10:00.000');
  assert.equal(formatDelta(213), '+0.213');
  assert.equal(formatDelta(-1004), '-1.004');
  assert.equal(formatDelta(0), '+0.000');
  assert.equal(formatDelta(-0), '+0.000');
  assert.equal(formatDelta(61200), '+61.200');
});

test('sanitizeName', () => {
  assert.equal(sanitizeName('  Ada   L  '), 'Ada L');
  assert.equal(sanitizeName('a\u0000b\u202Ec\u200B'), 'abc');
  assert.equal(sanitizeName('abcdefghijklmnopqrst'), 'abcdefghijklmn');
  assert.equal(Array.from(sanitizeName('🏁'.repeat(20))).length, 14);
  assert.equal(sanitizeName('abcdefghijklm nop'), 'abcdefghijklm');
  assert.equal(sanitizeName(''), 'ANON');
  assert.equal(sanitizeName(' \n\t '), 'ANON');
  assert.equal(sanitizeName(undefined), 'ANON');
  assert.ok(sanitizeName('e' + '\u0301'.repeat(50)).length <= 3);
});

test('normalizeCrash clamps and validates', () => {
  assert.deepEqual(normalizeCrash({ x: 1.4, y: -2e9, h: -90, k: 'w', extra: 1 }),
    { x: 1, y: -100000, h: 270, k: 'w' });
  assert.equal(normalizeCrash({ x: 0, y: 0, h: 359.7, k: 's' }).h, 0);
  assert.equal(normalizeCrash({ x: NaN, y: 0, h: 0, k: 'w' }), null);
  assert.equal(normalizeCrash({ x: 0, y: 0, h: 0, k: 'z' }), null);
  assert.equal(normalizeCrash(null), null);
});

test('normalizeEntry copies only known fields; sampleEvenly spreads', () => {
  assert.equal('rank' in normalizeEntry(E('a', 30000, { rank: 9, evil: 1 })), false);
  assert.deepEqual(sampleEvenly([0, 1, 2, 3, 4, 5], 3), [0, 2, 4]);
  assert.deepEqual(sampleEvenly([1, 2], 5), [1, 2]);
});
