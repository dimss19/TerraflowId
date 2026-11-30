// Tes sederhana parser TF1. Jalankan: `node src/lib/tf1.test.js` (atau `npm test`).
import assert from 'node:assert/strict';
import { isTf1Text, parseTf1, tf1RowsToCsv, epochToWib } from './tf1.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`GAGAL - ${name}`);
    throw err;
  }
}

const sample = [
  '#TF1 TF-AWLR-2610-001 H=1570',
  '1764228600 1234 336 0',
  '1764229500 - - NE',
  '',
  '0 1200 370 0',
  'baris rusak',
  '1764228540 1240 -12 0'
].join('\r\n');

test('deteksi header TF1', () => {
  assert.equal(isTf1Text(sample), true);
  assert.equal(isTf1Text('﻿#TF1 X H=1'), true);
  assert.equal(isTf1Text('date,time,raw\n'), false);
  assert.equal(isTf1Text('#TF10 x'), false);
});

test('header: device_id & H', () => {
  const r = parseTf1(sample);
  assert.equal(r.deviceId, 'TF-AWLR-2610-001');
  assert.equal(r.sensorHeightMm, 1570);
});

test('baris data, null, unsynced, invalid, urutan naik', () => {
  const r = parseTf1(sample);
  assert.equal(r.rows.length, 3);
  assert.equal(r.unsyncedCount, 1);
  assert.deepEqual(r.invalidLines, [6]);
  assert.deepEqual(r.rows.map((x) => x.ts), [1764228540, 1764228600, 1764229500]);

  const [neg, ok, ne] = r.rows;
  assert.equal(neg.tmaCm, -1.2);
  assert.equal(ok.distanceCm, 123.4);
  assert.equal(ok.tmaCm, 33.6);
  assert.equal(ok.err, null);
  assert.equal(ne.rawMm, null);
  assert.equal(ne.lvlMm, null);
  assert.equal(ne.err, 'NE');
});

test('konversi WIB (UTC+7)', () => {
  // 1764228600 = 2025-11-27 07:30:00 UTC -> 14:30:00 WIB
  assert.deepEqual(epochToWib(1764228600), { date: '2025-11-27', time: '14:30:00' });
  // 17:00 UTC -> 00:00 WIB hari berikutnya
  assert.deepEqual(epochToWib(1764262800), { date: '2025-11-28', time: '00:00:00' });
});

test('CSV keluaran', () => {
  const csv = tf1RowsToCsv(parseTf1(sample).rows);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'tanggal,jam_wib,jarak_cm,tma_cm,error');
  assert.equal(lines[2], '2025-11-27,14:30:00,123.4,33.6,OK');
  assert.equal(lines[3], '2025-11-27,14:45:00,,,NE');
});

test('menolak berkas non-TF1', () => {
  assert.throws(() => parseTf1('timestamp,raw\n1,2'));
});

console.log(`\n${passed} tes lulus`);
