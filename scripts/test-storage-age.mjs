#!/usr/bin/env node
import assert from 'node:assert/strict';
import { isStorageStale, storageAgeLabel, STORAGE_STALE_S } from '../lib/storage-age.ts';

const nowS = 1796800000;
assert.equal(STORAGE_STALE_S, 7200);
assert.equal(isStorageStale(nowS - 7199, nowS), false);
assert.equal(isStorageStale(nowS - 7200, nowS), false);
assert.equal(isStorageStale(nowS - 7201, nowS), true);
assert.equal(isStorageStale(null, nowS), true);
console.log('ok   storage is stale only after two hours or when there is no reading');

for (const [ageS, label] of [
  [59, 'just now'],
  [60, '1 min ago'],
  [59 * 60, '59 min ago'],
  [60 * 60, '1 h ago'],
  [47 * 3600, '47 h ago'],
  [48 * 3600, '2 d ago'],
  [60 * 3600, '3 d ago'],
]) {
  assert.equal(storageAgeLabel(nowS - ageS, nowS), label);
}
console.log('ok   storage age labels use the expected units and round days');
