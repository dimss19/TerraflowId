/**
 * ==============================================================
 *  TerraFlow AWLR — Logika Murni Mode Perangkat & Antrean Perintah
 * ==============================================================
 *  Modul ini TIDAK menyentuh DB maupun MQTT agar bisa dites dengan
 *  node:test. Lapisan DB ada di services/deviceCommands.js.
 *
 *  Konsep (lihat spesifikasi alur v2 §2 & §6):
 *   - desired  : yang diinginkan dari web (devices.desired_mode,
 *                sampling_interval_sec, desired_test_duration_sec,
 *                desired_expires_at, desired_applied_at).
 *   - reported : yang dilaporkan perangkat (field `mode` & `interval_sec`
 *                pada payload `data`, atau `cmd/ack`).
 *   Setiap kali perangkat mengirim data live, desired dibandingkan dengan
 *   reported. Bila berbeda dan belum kedaluwarsa, backend mengirim `cmd`
 *   set_mode SEBELUM `ack`, sehingga perangkat yang sedang menunggu ack
 *   ikut menerimanya.
 * ==============================================================
 */

const crypto = require('crypto');

const MODES = Object.freeze(['normal', 'test']);
const INTERVAL_MIN_SEC = 60;
const INTERVAL_MAX_SEC = 86400;
const TEST_DURATION_MIN_SEC = 30;
const TEST_DURATION_MAX_SEC = 1800;
const DEFAULT_INTERVAL_SEC = 900;
const DEFAULT_TEST_DURATION_SEC = 300;

const DAY_SEC = 86400;
// Kedaluwarsa default perintah (detik sejak dibuat).
const COMMAND_TTL_SEC = Object.freeze({
  set_mode_normal: 7 * DAY_SEC,
  set_mode_test: 30 * 60,
  restart: 30 * 60,
  sensor_power: 30 * 60,
  calibrate: 7 * DAY_SEC,
  resend: 7 * DAY_SEC,
});

// Perintah sekali jalan yang disimpan di tabel device_commands.
const ONE_SHOT_TYPES = Object.freeze(['restart', 'calibrate', 'sensor_power', 'resend']);
// Status perintah yang masih "terbuka" (belum dibalas perangkat).
const OPEN_STATUSES = Object.freeze(['pending', 'sent']);
// Status yang boleh dilaporkan perangkat di cmd/ack.
const ACK_STATUSES = Object.freeze(['applied', 'expired', 'error']);

// Field sensor pada payload `data`; minimal satu harus ada.
const SENSOR_FIELDS = Object.freeze(['raw_distance_cm', 'water_level_cm', 'sensor_error']);

// ---------------------------------------------------------------------------
// Helper kecil
// ---------------------------------------------------------------------------
function toMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

function toEpochSec(value) {
  const t = toMs(value);
  return t == null ? 0 : Math.floor(t / 1000);
}

function toIso(value) {
  const t = toMs(value);
  return t == null ? null : new Date(t).toISOString();
}

/** Bilangan bulat positif, atau null. */
function toPosInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Bilangan bulat dalam rentang [min, max], atau null. */
function intInRange(value, min, max) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

// ---------------------------------------------------------------------------
// Kedaluwarsa & ID perintah
// ---------------------------------------------------------------------------

/**
 * Lama berlaku perintah (detik) sesuai tipe.
 * @param {string} type set_mode / restart / calibrate / sensor_power / resend
 * @param {object} [payload] untuk set_mode: { mode }
 */
function commandTtlSec(type, payload = {}) {
  if (type === 'set_mode') {
    return payload.mode === 'test' ? COMMAND_TTL_SEC.set_mode_test : COMMAND_TTL_SEC.set_mode_normal;
  }
  const ttl = COMMAND_TTL_SEC[type];
  if (!ttl) throw new Error(`Tipe perintah tidak dikenal: ${type}`);
  return ttl;
}

/** Waktu kedaluwarsa perintah yang dibuat pada `nowMs`. */
function commandExpiresAt(type, payload, nowMs = Date.now()) {
  return new Date(nowMs + commandTtlSec(type, payload) * 1000);
}

/** true bila `expiresAt` sudah lewat. null/undefined = tidak pernah kedaluwarsa. */
function isExpired(expiresAt, nowMs = Date.now()) {
  const t = toMs(expiresAt);
  return t != null && nowMs >= t;
}

/** ID perintah acak 8 karakter hex (sesuai kontrak `cmd`). */
function generateCmdId() {
  return crypto.randomBytes(4).toString('hex');
}

/**
 * ID deterministik untuk set_mode: desired state yang sama selalu
 * menghasilkan ID yang sama, sehingga pengiriman ulang di setiap bangun
 * dapat dikenali perangkat sebagai perintah yang sama.
 */
function setModeCmdId(deviceId, mode, value, expSec) {
  return crypto
    .createHash('sha1')
    .update(`${deviceId}|set_mode|${mode}|${value}|${expSec}`)
    .digest('hex')
    .slice(0, 8);
}

// ---------------------------------------------------------------------------
// Validasi
// ---------------------------------------------------------------------------

/**
 * Validasi body POST /api/devices/:id/mode.
 *   { mode: 'normal', interval_sec: 60..86400 }
 *   { mode: 'test',   duration_sec: 30..1800 }
 * @returns {{ok:true, value:object} | {ok:false, error:string}}
 */
function validateModeRequest(body) {
  const mode = body && typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : null;
  if (!MODES.includes(mode)) {
    return { ok: false, error: "Mode tidak valid (harus 'normal' atau 'test')" };
  }
  if (mode === 'normal') {
    const interval = intInRange(body.interval_sec, INTERVAL_MIN_SEC, INTERVAL_MAX_SEC);
    if (interval == null) {
      return {
        ok: false,
        error: `Interval tidak valid (bilangan bulat ${INTERVAL_MIN_SEC}-${INTERVAL_MAX_SEC} detik / 1 menit - 24 jam)`,
      };
    }
    return { ok: true, value: { mode, interval_sec: interval } };
  }
  const duration = intInRange(body.duration_sec, TEST_DURATION_MIN_SEC, TEST_DURATION_MAX_SEC);
  if (duration == null) {
    return {
      ok: false,
      error: `Durasi mode uji tidak valid (bilangan bulat ${TEST_DURATION_MIN_SEC}-${TEST_DURATION_MAX_SEC} detik)`,
    };
  }
  return { ok: true, value: { mode, duration_sec: duration } };
}

/**
 * Payload `data` wajib memuat minimal satu field sensor
 * (raw_distance_cm / water_level_cm / sensor_error). Payload tanpa field
 * sensor sama sekali bukan bacaan: tidak disimpan & tidak memperbarui last_seen.
 */
function hasSensorFields(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return SENSOR_FIELDS.some((k) => data[k] !== undefined);
}

/** Payload data/bulk mode uji? (format baru `source`/`mode`, format lama `is_test`). */
function isTestPayload(data) {
  return Boolean(data) && (data.source === 'test' || data.mode === 'test' || data.is_test === true);
}

/**
 * Ambil reported state dari payload `data` atau `cmd/ack`.
 * Firmware lama tidak mengirim `mode`/`interval_sec`/`fw` -> null.
 */
function parseReported(data) {
  if (!data || typeof data !== 'object') return { mode: null, interval_sec: null, fw: null };
  const mode = MODES.includes(data.mode) ? data.mode : null;
  const fwRaw = data.fw != null ? data.fw : data.firmware_version;
  return {
    mode,
    interval_sec: toPosInt(data.interval_sec),
    fw: fwRaw != null && fwRaw !== '' ? String(fwRaw).slice(0, 20) : null,
  };
}

/** Normalisasi status di cmd/ack; nilai asing dianggap 'error'. */
function normalizeAckStatus(status) {
  return ACK_STATUSES.includes(status) ? status : 'error';
}

// ---------------------------------------------------------------------------
// Desired vs reported
// ---------------------------------------------------------------------------

/**
 * Desired state yang BERLAKU saat ini.
 * - desired_mode 'test' belum diterapkan: berlaku sampai desired_expires_at
 *   (batas pengiriman). Setelah diterapkan: desired_expires_at = akhir jendela
 *   uji. Lewat dari itu -> kembali 'normal'.
 * - desired_mode 'normal': interval = sampling_interval_sec; perintah hanya
 *   dikirim sampai desired_expires_at (null = tanpa batas).
 * @returns {{mode, interval_sec, duration_sec, expires_at:number|null, applied:boolean, deliverable:boolean}}
 */
function effectiveDesired(device, nowMs = Date.now()) {
  const d = device || {};
  const interval = toPosInt(d.sampling_interval_sec) || DEFAULT_INTERVAL_SEC;
  const expMs = toMs(d.desired_expires_at);
  const applied = d.desired_applied_at != null;

  if (d.desired_mode === 'test') {
    if (expMs != null && nowMs < expMs) {
      return {
        mode: 'test',
        interval_sec: interval,
        duration_sec: toPosInt(d.desired_test_duration_sec) || DEFAULT_TEST_DURATION_SEC,
        expires_at: expMs,
        applied,
        // Sudah diterapkan: jangan dikirim ulang (perangkat mungkin
        // mengakhiri uji lebih awal dari web lokal).
        deliverable: !applied,
      };
    }
    // Jendela uji / batas kirim lewat: kembali normal, tanpa batas kirim.
    return { mode: 'normal', interval_sec: interval, duration_sec: null, expires_at: null, applied: false, deliverable: true };
  }

  return {
    mode: 'normal',
    interval_sec: interval,
    duration_sec: null,
    expires_at: expMs,
    applied,
    deliverable: expMs == null || nowMs < expMs,
  };
}

/** Pesan `cmd` set_mode untuk desired state yang berlaku. */
function buildSetModeCommand(deviceId, eff, nowMs = Date.now()) {
  const expMs = eff.expires_at != null
    ? eff.expires_at
    : nowMs + commandTtlSec('set_mode', { mode: eff.mode }) * 1000;
  const exp = Math.floor(expMs / 1000);
  if (eff.mode === 'test') {
    return {
      id: setModeCmdId(deviceId, 'test', eff.duration_sec, exp),
      type: 'set_mode',
      exp,
      mode: 'test',
      duration_sec: eff.duration_sec,
    };
  }
  return {
    id: setModeCmdId(deviceId, 'normal', eff.interval_sec, exp),
    type: 'set_mode',
    exp,
    mode: 'normal',
    interval_sec: eff.interval_sec,
  };
}

/** Apakah reported sudah sama dengan desired yang berlaku. */
function isInSync(eff, reported) {
  if (!reported || !reported.mode || reported.mode !== eff.mode) return false;
  return eff.mode === 'test' || reported.interval_sec === eff.interval_sec;
}

/**
 * Rekonsiliasi desired vs reported.
 * @param {object} device baris devices (kolom desired_*, sampling_interval_sec, device_id)
 * @param {{mode, interval_sec}} reported
 * @returns {{command: object|null, markApplied: boolean}}
 *   command     : pesan `cmd` set_mode yang harus dikirim (null = tidak perlu)
 *   markApplied : desired kini terkonfirmasi diterapkan (set desired_applied_at)
 */
function reconcile(device, reported, nowMs = Date.now()) {
  const none = { command: null, markApplied: false };
  // Firmware lama tidak melaporkan mode -> tidak bisa dibandingkan dan
  // tidak mengerti `cmd`.
  if (!device || !reported || !reported.mode) return none;

  const eff = effectiveDesired(device, nowMs);
  const deviceId = device.device_id;

  if (eff.mode === 'test') {
    if (reported.mode === 'test') return { command: null, markApplied: !eff.applied };
    if (!eff.deliverable) return none;
    return { command: buildSetModeCommand(deviceId, eff, nowMs), markApplied: false };
  }

  // Uji dimulai dari web lokal perangkat (desired 'normal' sudah diterapkan
  // sebelumnya): biarkan berjalan, perangkat kembali normal sendiri saat
  // durasinya habis. Hanya desired normal yang BARU (tombol "Akhiri uji" /
  // ganti interval dari web) yang boleh menghentikannya.
  if (reported.mode === 'test' && eff.applied) return none;

  if (isInSync(eff, reported)) {
    return { command: null, markApplied: device.desired_mode !== 'test' && !eff.applied };
  }
  if (!eff.deliverable) return none;
  return { command: buildSetModeCommand(deviceId, eff, nowMs), markApplied: false };
}

// ---------------------------------------------------------------------------
// Perintah sekali jalan
// ---------------------------------------------------------------------------

/**
 * Apakah baris device_commands perlu dikirim (lagi) ke perangkat.
 * Perintah terbuka & belum kedaluwarsa dikirim di setiap bangun sampai
 * dibalas cmd/ack - kecuali `restart`: hanya dikirim sekali agar perangkat
 * tidak terjebak restart berulang bila ack tidak sempat terkirim.
 */
function shouldSendCommand(row, nowMs = Date.now()) {
  if (!row || row.acked_at != null) return false;
  if (!OPEN_STATUSES.includes(row.status || 'pending')) return false;
  if (isExpired(row.expires_at, nowMs)) return false;
  if (row.type === 'restart' && row.sent_at != null) return false;
  return true;
}

/** Pesan `cmd` dari baris device_commands: {id, type, exp, ...payload}. */
function buildCommandMessage(row) {
  const { id: _i, type: _t, exp: _e, ...rest } = (row && row.payload) || {};
  return { id: row.cmd_id, type: row.type, exp: toEpochSec(row.expires_at), ...rest };
}

// ---------------------------------------------------------------------------
// Ack
// ---------------------------------------------------------------------------

/**
 * Pesan `ack` untuk `data` / `data/bulk`.
 * @param {number[]} timestamps epoch detik mentah dari perangkat
 * @param {number} failedCount jumlah record yang gagal disimpan (error DB)
 */
function buildAck(timestamps, failedCount) {
  const upto = (timestamps || []).reduce((m, t) => (Number.isFinite(t) && t > m ? t : m), 0);
  return { upto, ok: !(failedCount > 0) };
}

// ---------------------------------------------------------------------------
// State untuk API & socket
// ---------------------------------------------------------------------------

/** Perkiraan bangun berikutnya = last_seen + interval (dilaporkan, atau desired). */
function nextWakeEstimate(lastSeen, reportedIntervalSec, samplingIntervalSec) {
  const t = toMs(lastSeen);
  if (t == null) return null;
  const interval = toPosInt(reportedIntervalSec) || toPosInt(samplingIntervalSec);
  if (!interval) return null;
  return new Date(t + interval * 1000);
}

/** Bentuk satu perintah pada daftar `pending`. */
function formatPendingCommand(row) {
  return {
    cmd_id: row.cmd_id,
    type: row.type,
    payload: row.payload || {},
    status: row.status,
    created_at: toIso(row.created_at),
    expires_at: toIso(row.expires_at),
    sent_at: toIso(row.sent_at),
  };
}

/**
 * Respons GET /api/devices/:id/mode (juga payload socket `device:mode`).
 * @param {object} device baris devices
 * @param {object[]} pendingRows baris device_commands yang masih terbuka
 */
function buildModeState(device, pendingRows = [], nowMs = Date.now()) {
  const eff = effectiveDesired(device, nowMs);
  const reported = { mode: device.reported_mode || null, interval_sec: toPosInt(device.reported_interval_sec) };
  const wake = nextWakeEstimate(device.last_seen, device.reported_interval_sec, device.sampling_interval_sec);
  return {
    device_id: device.device_id,
    desired: {
      mode: eff.mode,
      interval_sec: eff.interval_sec,
      test_duration_sec: eff.mode === 'test' ? eff.duration_sec : null,
      expires_at: eff.expires_at != null ? new Date(eff.expires_at).toISOString() : null,
      applied_at: eff.mode === (device.desired_mode || 'normal') ? toIso(device.desired_applied_at) : null,
    },
    reported: {
      mode: reported.mode,
      interval_sec: reported.interval_sec,
      at: toIso(device.reported_at),
    },
    in_sync: isInSync(eff, reported),
    firmware_version: device.firmware_version || null,
    last_seen: toIso(device.last_seen),
    next_wake_estimate: wake ? wake.toISOString() : null,
    // Semua perintah terbuka & belum kedaluwarsa (termasuk restart yang
    // sudah terkirim tetapi belum dibalas).
    pending: pendingRows
      .filter((r) => r.acked_at == null && OPEN_STATUSES.includes(r.status) && !isExpired(r.expires_at, nowMs))
      .map(formatPendingCommand),
  };
}

module.exports = {
  MODES,
  INTERVAL_MIN_SEC,
  INTERVAL_MAX_SEC,
  TEST_DURATION_MIN_SEC,
  TEST_DURATION_MAX_SEC,
  DEFAULT_INTERVAL_SEC,
  DEFAULT_TEST_DURATION_SEC,
  COMMAND_TTL_SEC,
  ONE_SHOT_TYPES,
  OPEN_STATUSES,
  commandTtlSec,
  commandExpiresAt,
  isExpired,
  generateCmdId,
  setModeCmdId,
  validateModeRequest,
  hasSensorFields,
  isTestPayload,
  parseReported,
  normalizeAckStatus,
  effectiveDesired,
  buildSetModeCommand,
  isInSync,
  reconcile,
  shouldSendCommand,
  buildCommandMessage,
  buildAck,
  nextWakeEstimate,
  formatPendingCommand,
  buildModeState,
};
