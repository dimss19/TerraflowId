// Helper bersama untuk status perangkat, waktu, dan perhitungan muka air.

// Perangkat dianggap online bila terlihat dalam 2 menit terakhir.
export const ONLINE_THRESHOLD_SEC = 120;

/**
 * @param {string|number|Date|null|undefined} lastSeen
 * @returns {boolean}
 */
export function isDeviceOnline(lastSeen) {
  if (!lastSeen) return false;
  const diffSeconds = (Date.now() - new Date(lastSeen).getTime()) / 1000;
  return diffSeconds < ONLINE_THRESHOLD_SEC;
}

/**
 * Ubah timestamp (epoch detik, epoch ms, atau string tanggal) ke ISO string.
 * Tanpa nilai -> waktu sekarang.
 */
export function toIsoTimestamp(ts) {
  if (!ts) return new Date().toISOString();
  const date = typeof ts === 'number' && ts < 1e11 ? new Date(ts * 1000) : new Date(ts);
  return isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * Rumus tinggi muka air (TMA):
 *   TMA = H - (jarak * slope + offset)
 * Harus identik dengan backend/src/services/calibration.js.
 * @param {number} distanceCm
 * @param {{height:number, offset:number, slope:number}} calib
 */
export function calcWaterLevel(distanceCm, { height, offset, slope }) {
  return height - (distanceCm * slope + offset);
}

// ===========================================================================
//  Mode operasi perangkat (GET /api/devices/:id/mode)
// ===========================================================================

const toNum = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/**
 * Normalisasi respons GET /mode (boleh dibungkus `{success, data:{...}}` atau
 * langsung `{success, desired, reported, ...}`) maupun payload socket `device:mode`.
 * Field yang tidak ada menjadi null.
 */
export function normalizeModeState(json) {
  const src = json && typeof json === 'object' && json.data && typeof json.data === 'object' && !Array.isArray(json.data)
    ? json.data
    : (json || {});
  const desired = src.desired || {};
  const reported = src.reported || {};
  return {
    desired: {
      mode: desired.mode || 'normal',
      interval_sec: toNum(desired.interval_sec),
      test_duration_sec: toNum(desired.test_duration_sec),
      expires_at: desired.expires_at || null,
      applied_at: desired.applied_at || null
    },
    reported: {
      mode: reported.mode || null,
      interval_sec: toNum(reported.interval_sec),
      at: reported.at || null
    },
    last_seen: src.last_seen || null,
    next_wake_estimate: src.next_wake_estimate || null,
    pending: Array.isArray(src.pending) ? src.pending : [],
    in_sync: typeof src.in_sync === 'boolean' ? src.in_sync : null,
    firmware_version: src.firmware_version || reported.firmware_version || null,
    test_until: src.test_until || reported.test_until || null
  };
}

/** True bila waktu (ISO/epoch) sudah lewat. */
export function isPast(ts) {
  if (!ts) return false;
  const t = new Date(toIsoTimestamp(ts)).getTime();
  return t < Date.now();
}

/**
 * Apakah mode yang diinginkan sudah dilaporkan perangkat.
 * Normal: mode & interval cocok. Uji: mode cocok.
 */
export function isModeApplied(desired, reported) {
  if (!reported?.mode || !desired?.mode) return false;
  if (desired.mode === 'test') return reported.mode === 'test';
  return reported.mode === 'normal'
    && (desired.interval_sec == null || reported.interval_sec === desired.interval_sec);
}

/** Format interval detik -> "15 menit" / "2 jam" / "1 jam 30 menit". */
export function formatInterval(sec) {
  const s = toNum(sec);
  if (s == null) return '--';
  if (s < 60) return `${s} detik`;
  const totalMin = Math.round(s / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} menit`;
  return m === 0 ? `${h} jam` : `${h} jam ${m} menit`;
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Jam WIB "HH:MM" dari ISO/epoch; diawali "DD/MM " bila bukan hari ini (WIB).
 * Tidak bergantung pada zona waktu browser.
 */
export function formatWibClock(ts) {
  if (!ts) return '--:--';
  const ms = new Date(toIsoTimestamp(ts)).getTime();
  const WIB = 7 * 3600 * 1000;
  const d = new Date(ms + WIB);
  const today = new Date(Date.now() + WIB);
  const hhmm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  const sameDay = d.getUTCFullYear() === today.getUTCFullYear()
    && d.getUTCMonth() === today.getUTCMonth()
    && d.getUTCDate() === today.getUTCDate();
  return sameDay ? hhmm : `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)} ${hhmm}`;
}
