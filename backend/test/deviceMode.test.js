// Unit test logika murni mode perangkat & antrean perintah (alur v2).
// Tidak butuh database/MQTT. Jalankan: npm test (di folder backend).
const test = require('node:test');
const assert = require('node:assert/strict');

const m = require('../src/services/deviceMode');
const { TestReadingBuffer } = require('../src/services/testReadingBuffer');

const NOW = Date.UTC(2026, 10, 27, 3, 0, 0); // 2026-11-27T03:00:00Z
const sec = (ms) => Math.floor(ms / 1000);
const MIN = 60 * 1000;

function device(over = {}) {
  return {
    device_id: 'TF-AWLR-2610-001',
    sampling_interval_sec: 900,
    desired_mode: 'normal',
    desired_test_duration_sec: null,
    desired_expires_at: new Date(NOW + 7 * 86400 * 1000),
    desired_applied_at: null,
    reported_mode: null,
    reported_interval_sec: null,
    reported_at: null,
    last_seen: null,
    firmware_version: null,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Kedaluwarsa perintah
// ---------------------------------------------------------------------------
test('kedaluwarsa default: normal 7 hari, uji/restart/sensor_power 30 menit, calibrate/resend 7 hari', () => {
  assert.equal(m.commandTtlSec('set_mode', { mode: 'normal' }), 7 * 86400);
  assert.equal(m.commandTtlSec('set_mode', { mode: 'test' }), 1800);
  assert.equal(m.commandTtlSec('restart'), 1800);
  assert.equal(m.commandTtlSec('sensor_power'), 1800);
  assert.equal(m.commandTtlSec('calibrate'), 7 * 86400);
  assert.equal(m.commandTtlSec('resend'), 7 * 86400);
  assert.throws(() => m.commandTtlSec('sleep'));
});

test('commandExpiresAt dihitung dari waktu pembuatan', () => {
  assert.equal(m.commandExpiresAt('restart', {}, NOW).getTime(), NOW + 30 * MIN);
});

test('isExpired: batas tepat dianggap kedaluwarsa, null tidak pernah', () => {
  assert.equal(m.isExpired(new Date(NOW), NOW), true);
  assert.equal(m.isExpired(new Date(NOW + 1), NOW), false);
  assert.equal(m.isExpired(new Date(NOW - 1).toISOString(), NOW), true);
  assert.equal(m.isExpired(null, NOW), false);
});

test('generateCmdId: 8 karakter hex', () => {
  assert.match(m.generateCmdId(), /^[0-9a-f]{8}$/);
});

test('setModeCmdId deterministik dan 8 hex', () => {
  const a = m.setModeCmdId('X', 'normal', 900, 123);
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, m.setModeCmdId('X', 'normal', 900, 123));
  assert.notEqual(a, m.setModeCmdId('X', 'normal', 1800, 123));
});

// ---------------------------------------------------------------------------
// Validasi
// ---------------------------------------------------------------------------
test('validateModeRequest: normal 60..86400 detik', () => {
  assert.deepEqual(m.validateModeRequest({ mode: 'normal', interval_sec: 900 }), { ok: true, value: { mode: 'normal', interval_sec: 900 } });
  assert.deepEqual(m.validateModeRequest({ mode: 'normal', interval_sec: '60' }).value, { mode: 'normal', interval_sec: 60 });
  for (const bad of [59, 86401, 90.5, 'abc', null, undefined, true]) {
    assert.equal(m.validateModeRequest({ mode: 'normal', interval_sec: bad }).ok, false, `interval ${bad}`);
  }
});

test('validateModeRequest: test 30..1800 detik', () => {
  assert.deepEqual(m.validateModeRequest({ mode: 'test', duration_sec: 300 }).value, { mode: 'test', duration_sec: 300 });
  assert.equal(m.validateModeRequest({ mode: 'test', duration_sec: 29 }).ok, false);
  assert.equal(m.validateModeRequest({ mode: 'test', duration_sec: 1801 }).ok, false);
});

test('validateModeRequest: mode tidak dikenal ditolak', () => {
  assert.equal(m.validateModeRequest({ mode: 'sleep' }).ok, false);
  assert.equal(m.validateModeRequest({}).ok, false);
  assert.equal(m.validateModeRequest(null).ok, false);
});

test('hasSensorFields: minimal satu field sensor harus ada', () => {
  assert.equal(m.hasSensorFields({ raw_distance_cm: 123.4 }), true);
  assert.equal(m.hasSensorFields({ water_level_cm: -3 }), true);
  assert.equal(m.hasSensorFields({ raw_distance_cm: null, water_level_cm: null, sensor_error: 'NE' }), true);
  assert.equal(m.hasSensorFields({ sensor_error: null }), true);
  assert.equal(m.hasSensorFields({ timestamp: 1764228600, signal_quality: -60 }), false);
  assert.equal(m.hasSensorFields({}), false);
  assert.equal(m.hasSensorFields(null), false);
  assert.equal(m.hasSensorFields([1, 2]), false);
});

test('isTestPayload: source/mode baru & is_test lama', () => {
  assert.equal(m.isTestPayload({ source: 'test' }), true);
  assert.equal(m.isTestPayload({ mode: 'test' }), true);
  assert.equal(m.isTestPayload({ is_test: true }), true);
  assert.equal(m.isTestPayload({ source: 'live', mode: 'normal' }), false);
  assert.equal(m.isTestPayload({}), false);
});

test('parseReported: payload baru dan payload firmware lama', () => {
  assert.deepEqual(
    m.parseReported({ mode: 'normal', interval_sec: 900, fw: '2.0.0' }),
    { mode: 'normal', interval_sec: 900, fw: '2.0.0' }
  );
  assert.deepEqual(m.parseReported({ raw_distance_cm: 100 }), { mode: null, interval_sec: null, fw: null });
  assert.equal(m.parseReported({ mode: 'turbo' }).mode, null);
  assert.equal(m.parseReported({ interval_sec: -5 }).interval_sec, null);
});

test('normalizeAckStatus: nilai asing -> error', () => {
  assert.equal(m.normalizeAckStatus('applied'), 'applied');
  assert.equal(m.normalizeAckStatus('expired'), 'expired');
  assert.equal(m.normalizeAckStatus('ok'), 'error');
  assert.equal(m.normalizeAckStatus(undefined), 'error');
});

// ---------------------------------------------------------------------------
// Rekonsiliasi desired vs reported
// ---------------------------------------------------------------------------
test('reconcile: firmware lama (tanpa mode) tidak dikirimi perintah', () => {
  const r = m.reconcile(device({ sampling_interval_sec: 1800 }), { mode: null, interval_sec: null }, NOW);
  assert.deepEqual(r, { command: null, markApplied: false });
});

test('reconcile: interval berbeda -> set_mode normal dengan exp = desired_expires_at', () => {
  const dev = device({ sampling_interval_sec: 1800 });
  const r = m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW);
  assert.equal(r.markApplied, false);
  assert.equal(r.command.type, 'set_mode');
  assert.equal(r.command.mode, 'normal');
  assert.equal(r.command.interval_sec, 1800);
  assert.equal(r.command.exp, sec(NOW) + 7 * 86400);
  assert.match(r.command.id, /^[0-9a-f]{8}$/);
  assert.equal(r.command.duration_sec, undefined);
});

test('reconcile: sama -> tanpa perintah, tandai diterapkan sekali', () => {
  const r = m.reconcile(device(), { mode: 'normal', interval_sec: 900 }, NOW);
  assert.deepEqual(r, { command: null, markApplied: true });
  const r2 = m.reconcile(device({ desired_applied_at: new Date(NOW) }), { mode: 'normal', interval_sec: 900 }, NOW);
  assert.deepEqual(r2, { command: null, markApplied: false });
});

test('reconcile: desired normal kedaluwarsa -> tidak dikirim lagi', () => {
  const dev = device({ sampling_interval_sec: 1800, desired_expires_at: new Date(NOW - 1000) });
  assert.deepEqual(m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW), { command: null, markApplied: false });
});

test('reconcile: desired normal tanpa batas (null) tetap dikirim', () => {
  const dev = device({ sampling_interval_sec: 1800, desired_expires_at: null });
  const r = m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW);
  assert.equal(r.command.interval_sec, 1800);
  assert.equal(r.command.exp, sec(NOW) + 7 * 86400);
});

test('reconcile: perangkat masih mode uji padahal desired normal -> set_mode normal (akhiri uji)', () => {
  const r = m.reconcile(device(), { mode: 'test', interval_sec: 900 }, NOW);
  assert.equal(r.command.mode, 'normal');
  assert.equal(r.command.interval_sec, 900);
});

test('reconcile: desired uji belum diterapkan -> set_mode test dengan duration_sec', () => {
  const dev = device({ desired_mode: 'test', desired_test_duration_sec: 300, desired_expires_at: new Date(NOW + 20 * MIN) });
  const r = m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW);
  assert.equal(r.command.mode, 'test');
  assert.equal(r.command.duration_sec, 300);
  assert.equal(r.command.exp, sec(NOW + 20 * MIN));
  assert.equal(r.command.interval_sec, undefined);
});

test('reconcile: perangkat melaporkan uji -> tandai diterapkan, tanpa perintah', () => {
  const dev = device({ desired_mode: 'test', desired_test_duration_sec: 300, desired_expires_at: new Date(NOW + 20 * MIN) });
  assert.deepEqual(m.reconcile(dev, { mode: 'test', interval_sec: 900 }, NOW), { command: null, markApplied: true });
});

test('reconcile: uji sudah diterapkan lalu perangkat selesai lebih awal -> tidak dimulai ulang', () => {
  const dev = device({
    desired_mode: 'test', desired_test_duration_sec: 300,
    desired_expires_at: new Date(NOW + 2 * MIN), desired_applied_at: new Date(NOW - 3 * MIN),
  });
  assert.deepEqual(m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW), { command: null, markApplied: false });
});

test('reconcile: batas kirim uji lewat -> kembali ke desired normal', () => {
  const dev = device({ desired_mode: 'test', desired_test_duration_sec: 300, desired_expires_at: new Date(NOW - 1) });
  assert.deepEqual(m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW), { command: null, markApplied: false });
  const r = m.reconcile(dev, { mode: 'test', interval_sec: 900 }, NOW);
  assert.equal(r.command.mode, 'normal');
});

test('reconcile: ID set_mode sama untuk desired yang sama (pengiriman ulang dikenali)', () => {
  const dev = device({ sampling_interval_sec: 1800 });
  const a = m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW).command.id;
  const b = m.reconcile(dev, { mode: 'normal', interval_sec: 900 }, NOW + 15 * MIN).command.id;
  assert.equal(a, b);
});

// ---------------------------------------------------------------------------
// Perintah sekali jalan
// ---------------------------------------------------------------------------
const cmdRow = (over = {}) => ({
  cmd_id: 'a1b2c3d4', type: 'calibrate',
  payload: { sensor_height_cm: 157, offset_cm: 0, slope: 1 },
  created_at: new Date(NOW - MIN), expires_at: new Date(NOW + 7 * 86400 * 1000),
  sent_at: null, acked_at: null, status: 'pending', ...over,
});

test('shouldSendCommand: terbuka & belum kedaluwarsa dikirim (ulang)', () => {
  assert.equal(m.shouldSendCommand(cmdRow(), NOW), true);
  assert.equal(m.shouldSendCommand(cmdRow({ status: 'sent', sent_at: new Date(NOW - MIN) }), NOW), true);
});

test('shouldSendCommand: acked / kedaluwarsa / dibatalkan tidak dikirim', () => {
  assert.equal(m.shouldSendCommand(cmdRow({ acked_at: new Date(NOW), status: 'applied' }), NOW), false);
  assert.equal(m.shouldSendCommand(cmdRow({ expires_at: new Date(NOW - 1) }), NOW), false);
  assert.equal(m.shouldSendCommand(cmdRow({ status: 'canceled' }), NOW), false);
});

test('shouldSendCommand: restart hanya dikirim sekali', () => {
  assert.equal(m.shouldSendCommand(cmdRow({ type: 'restart', payload: {} }), NOW), true);
  assert.equal(m.shouldSendCommand(cmdRow({ type: 'restart', payload: {}, status: 'sent', sent_at: new Date(NOW) }), NOW), false);
});

test('buildCommandMessage: {id, type, exp, ...payload}; payload tidak menimpa id/type/exp', () => {
  const msg = m.buildCommandMessage(cmdRow({ payload: { from: 1764228600, id: 'x', type: 'y', exp: 1 }, type: 'resend' }));
  assert.deepEqual(msg, { id: 'a1b2c3d4', type: 'resend', exp: sec(NOW) + 7 * 86400, from: 1764228600 });
});

// ---------------------------------------------------------------------------
// Ack
// ---------------------------------------------------------------------------
test('buildAck: upto = ts terbesar, ok=false hanya bila ada kegagalan', () => {
  assert.deepEqual(m.buildAck([1764228600, 1764229500, 0], 0), { upto: 1764229500, ok: true });
  assert.deepEqual(m.buildAck([1764228600], 1), { upto: 1764228600, ok: false });
  assert.deepEqual(m.buildAck([], 0), { upto: 0, ok: true });
  assert.deepEqual(m.buildAck([0], 0), { upto: 0, ok: true });
});

// ---------------------------------------------------------------------------
// next_wake_estimate & state
// ---------------------------------------------------------------------------
test('nextWakeEstimate: last_seen + interval dilaporkan, fallback sampling_interval_sec', () => {
  const seen = new Date(NOW);
  assert.equal(m.nextWakeEstimate(seen, 600, 900).getTime(), NOW + 600 * 1000);
  assert.equal(m.nextWakeEstimate(seen, null, 900).getTime(), NOW + 900 * 1000);
  assert.equal(m.nextWakeEstimate(seen.toISOString(), undefined, 1800).getTime(), NOW + 1800 * 1000);
  assert.equal(m.nextWakeEstimate(null, 600, 900), null);
  assert.equal(m.nextWakeEstimate(seen, null, null), null);
});

test('buildModeState: bentuk respons GET /mode', () => {
  const dev = device({
    sampling_interval_sec: 1800, reported_mode: 'normal', reported_interval_sec: 900,
    reported_at: new Date(NOW - MIN), last_seen: new Date(NOW - MIN), firmware_version: '2.0.0',
  });
  const s = m.buildModeState(dev, [cmdRow(), cmdRow({ cmd_id: 'deadbeef', expires_at: new Date(NOW - 1) })], NOW);
  assert.deepEqual(s.desired, {
    mode: 'normal', interval_sec: 1800, test_duration_sec: null,
    expires_at: new Date(NOW + 7 * 86400 * 1000).toISOString(), applied_at: null,
  });
  assert.deepEqual(s.reported, { mode: 'normal', interval_sec: 900, at: new Date(NOW - MIN).toISOString() });
  assert.equal(s.last_seen, new Date(NOW - MIN).toISOString());
  assert.equal(s.next_wake_estimate, new Date(NOW - MIN + 900 * 1000).toISOString());
  assert.equal(s.in_sync, false);
  assert.equal(s.firmware_version, '2.0.0');
  assert.equal(s.pending.length, 1);
  assert.deepEqual(Object.keys(s.pending[0]).sort(), ['cmd_id', 'created_at', 'expires_at', 'payload', 'sent_at', 'status', 'type']);
});

test('buildModeState: mode uji aktif', () => {
  const dev = device({
    desired_mode: 'test', desired_test_duration_sec: 300,
    desired_expires_at: new Date(NOW + 4 * MIN), desired_applied_at: new Date(NOW - MIN),
    reported_mode: 'test', reported_interval_sec: 900,
  });
  const s = m.buildModeState(dev, [], NOW);
  assert.equal(s.desired.mode, 'test');
  assert.equal(s.desired.test_duration_sec, 300);
  assert.equal(s.desired.applied_at, new Date(NOW - MIN).toISOString());
  assert.equal(s.in_sync, true);
});

// ---------------------------------------------------------------------------
// Ring buffer data mode uji
// ---------------------------------------------------------------------------
test('TestReadingBuffer: maksimal kapasitas, terbaru dulu, per perangkat', () => {
  const buf = new TestReadingBuffer(600);
  for (let i = 0; i < 650; i++) buf.push('A', { i });
  buf.push('B', { i: 'b' });
  assert.equal(buf.size('A'), 600);
  const latest = buf.list('A', 3);
  assert.deepEqual(latest.map((r) => r.i), [649, 648, 647]);
  assert.equal(buf.list('A').at(-1).i, 50);
  assert.deepEqual(buf.list('B', 50), [{ i: 'b' }]);
  assert.deepEqual(buf.list('C', 50), []);
});

test('reconcile: uji dari web lokal (desired normal sudah diterapkan) tidak dihentikan server', () => {
  const dev = device({ desired_applied_at: new Date(NOW - 60000) });
  assert.deepEqual(m.reconcile(dev, { mode: 'test', interval_sec: 900 }, NOW), { command: null, markApplied: false });
});

test('reconcile: "Akhiri uji" dari web (desired normal baru) tetap menghentikan uji', () => {
  const r = m.reconcile(device(), { mode: 'test', interval_sec: 900 }, NOW);
  assert.equal(r.command.mode, 'normal');
});
