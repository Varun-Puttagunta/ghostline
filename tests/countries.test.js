import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTRIES,
  flagEmoji,
  countryName,
  guessCountry,
} from '../public/shared/countries.js';

test('has 249 entries', () => {
  assert.equal(COUNTRIES.length, 249);
});

test('codes are unique and two uppercase letters', () => {
  const codes = COUNTRIES.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    assert.match(code, /^[A-Z]{2}$/);
  }
});

test('names are non-empty and unique', () => {
  const names = COUNTRIES.map((c) => c.name);
  for (const name of names) {
    assert.ok(name.length > 0);
  }
  assert.equal(new Set(names).size, names.length);
});

test('list is sorted by name', () => {
  const names = COUNTRIES.map((c) => c.name);
  const sorted = [...names].sort((a, b) => a.localeCompare(b, 'en'));
  assert.deepEqual(names, sorted);
});

test('spot-check common codes exist', () => {
  const codes = new Set(COUNTRIES.map((c) => c.code));
  for (const code of [
    'US', 'GB', 'DE', 'FR', 'JP', 'IN', 'BR', 'CN', 'KR', 'AU',
    'CA', 'MX', 'ZA', 'NG', 'EG', 'TR', 'UA', 'PL', 'SE', 'NZ',
  ]) {
    assert.ok(codes.has(code), `missing ${code}`);
  }
});

test('flagEmoji', () => {
  assert.equal(flagEmoji('US'), '🇺🇸');
  assert.equal(flagEmoji('us'), '');
  assert.equal(flagEmoji('USA'), '');
});

test('countryName', () => {
  assert.equal(countryName('JP'), 'Japan');
  assert.equal(countryName('ZZ'), 'ZZ');
  assert.equal(countryName(''), '');
  assert.equal(countryName(undefined), '');
});

test('guessCountry', () => {
  assert.equal(guessCountry(['en-US']), 'US');
  assert.equal(guessCountry(['es-419', 'pt-BR']), 'BR');
  assert.equal(guessCountry(['zh-Hant-TW']), 'TW');
  assert.equal(guessCountry(undefined), '');
  assert.equal(guessCountry(['en']), '');
});
