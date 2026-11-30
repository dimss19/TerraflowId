/**
 * Lapisan DB + MQTT untuk desired/reported state dan antrean perintah
 * perangkat. Logika keputusan ada di services/deviceMode.js (murni, dites).
 */

const { query } = require('../db/connection');
const { publishCommandMessage } = require('../mqtt/publisher');
const mode = require('./deviceMode');

const MODE_COLUMNS = `
  device_id, last_seen, sampling_interval_sec,
  desired_mode, desired_test_duration_sec, desired_expires_at, desired_applied_at,
  reported_mode, reported_interval_sec, reported_at, firmware_version
`;

// ---------------------------------------------------------------------------
// Baca state
// ---------------------------------------------------------------------------

async function getDeviceModeRow(deviceId) {
  const res = await query(`SELECT ${MODE_COLUMNS} FROM devices WHERE device_id = $1`, [deviceId]);
  return res.rows[0] || null;
}

/** Tandai perintah terbuka yang sudah lewat batas sebagai 'expired'. */
async function expireStaleCommands(deviceId) {
  await query(
    `UPDATE device_commands SET status = 'expired'
      WHERE device_id = $1 AND acked_at IS NULL
        AND status IN ('pending', 'sent') AND expires_at <= NOW()`,
    [deviceId]
  );
}

/** Perintah terbuka & belum kedaluwarsa, urut dari yang terlama. */
async function getOpenCommands(deviceId) {
  await expireStaleCommands(deviceId);
  const res = await query(
    `SELECT cmd_id, type, payload, created_at, expires_at, sent_at, acked_at, status
       FROM device_commands
      WHERE device_id = $1 AND acked_at IS NULL
        AND status IN ('pending', 'sent') AND expires_at > NOW()
      ORDER BY created_at ASC, id ASC`,
    [deviceId]
  );
  return res.rows;
}

/** State lengkap untuk GET /mode dan socket `device:mode`. null bila perangkat tidak ada. */
async function getModeState(deviceId) {
  const device = await getDeviceModeRow(deviceId);
  if (!device) return null;
  const pending = await getOpenCommands(deviceId);
  return mode.buildModeState(device, pending);
}

/** Broadcast state terbaru ke frontend. Tidak pernah melempar. */
async function emitModeState(io, deviceId) {
  if (!io) return;
  try {
    const state = await getModeState(deviceId);
    if (state) io.emit('device:mode', state);
  } catch (e) {
    console.warn('[Device Mode] Gagal emit device:mode:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Tulis desired state & antrean
// ---------------------------------------------------------------------------

/**
 * Simpan desired mode dari web, lalu langsung publish set_mode (perangkat
 * mungkin sedang online, mis. mode uji/portal). Bila perangkat tidur,
 * perintah dikirim saat ia bangun berikutnya (lihat deliverOnWake).
 * @param {{mode:'normal', interval_sec:number}|{mode:'test', duration_sec:number}} value
 * @returns {Promise<{device:object, command:object, published:boolean}|null>}
 */
async function setDesiredMode(deviceId, value) {
  const nowMs = Date.now();
  const expiresAt = mode.commandExpiresAt('set_mode', { mode: value.mode }, nowMs);
  let res;
  if (value.mode === 'normal') {
    res = await query(
      `UPDATE devices
          SET desired_mode = 'normal', sampling_interval_sec = $2,
              desired_test_duration_sec = NULL, desired_expires_at = $3,
              desired_applied_at = NULL, updated_at = NOW()
        WHERE device_id = $1
      RETURNING ${MODE_COLUMNS}`,
      [deviceId, value.interval_sec, expiresAt]
    );
  } else {
    res = await query(
      `UPDATE devices
          SET desired_mode = 'test', desired_test_duration_sec = $2,
              desired_expires_at = $3, desired_applied_at = NULL, updated_at = NOW()
        WHERE device_id = $1
      RETURNING ${MODE_COLUMNS}`,
      [deviceId, value.duration_sec, expiresAt]
    );
  }
  const device = res.rows[0];
  if (!device) return null;

  const command = mode.buildSetModeCommand(deviceId, mode.effectiveDesired(device, nowMs), nowMs);
  let published = false;
  try {
    await publishCommandMessage(deviceId, command);
    published = true;
  } catch (e) {
    console.warn(`[Device Mode] Publish langsung set_mode ke ${deviceId} gagal (akan dikirim saat bangun):`, e.message);
  }
  return { device, command, published };
}

/**
 * Masukkan perintah sekali jalan ke antrean lalu coba publish langsung.
 * Perintah sejenis yang masih terbuka ditandai 'canceled' (digantikan).
 * @returns {Promise<{command:object, published:boolean}>}
 */
async function enqueueCommand(deviceId, type, payload = {}) {
  if (!mode.ONE_SHOT_TYPES.includes(type)) {
    throw new Error(`Tipe perintah tidak dikenal: ${type}`);
  }
  const expiresAt = mode.commandExpiresAt(type, payload);

  await query(
    `UPDATE device_commands SET status = 'canceled'
      WHERE device_id = $1 AND type = $2 AND acked_at IS NULL AND status IN ('pending', 'sent')`,
    [deviceId, type]
  );

  let row = null;
  for (let attempt = 0; attempt < 3 && !row; attempt++) {
    try {
      const res = await query(
        `INSERT INTO device_commands (device_id, cmd_id, type, payload, expires_at, status)
         VALUES ($1, $2, $3, $4, $5, 'pending')
         RETURNING cmd_id, type, payload, created_at, expires_at, sent_at, acked_at, status`,
        [deviceId, mode.generateCmdId(), type, JSON.stringify(payload), expiresAt]
      );
      row = res.rows[0];
    } catch (e) {
      // 23505 = cmd_id bentrok (sangat jarang, 8 hex acak) -> coba ID lain
      if (e.code !== '23505' || attempt === 2) throw e;
    }
  }

  const published = await publishCommandRow(deviceId, row);
  return { command: mode.formatPendingCommand({ ...row, sent_at: published ? new Date() : null, status: published ? 'sent' : 'pending' }), published };
}

/** Publish satu baris device_commands dan tandai terkirim. Tidak melempar. */
async function publishCommandRow(deviceId, row) {
  try {
    await publishCommandMessage(deviceId, mode.buildCommandMessage(row));
  } catch (e) {
    console.warn(`[Device Command] Publish ${row.type} (${row.cmd_id}) ke ${deviceId} gagal, menunggu perangkat bangun:`, e.message);
    return false;
  }
  await query(
    `UPDATE device_commands SET sent_at = NOW(), status = 'sent'
      WHERE cmd_id = $1 AND acked_at IS NULL AND status IN ('pending', 'sent')`,
    [row.cmd_id]
  ).catch((e) => console.warn('[Device Command] Gagal menandai sent:', e.message));
  return true;
}

// ---------------------------------------------------------------------------
// Dipanggil subscriber MQTT
// ---------------------------------------------------------------------------

/**
 * Perbarui last_seen + reported state dari payload `data`.
 * Mengembalikan baris devices terbaru beserta reported sebelumnya
 * (prev_reported_mode / prev_reported_interval_sec), atau null bila
 * perangkat belum terdaftar.
 */
async function touchDevice(deviceId, reported) {
  const res = await query(
    `WITH prev AS (
       SELECT device_id, reported_mode, reported_interval_sec FROM devices WHERE device_id = $1
     )
     UPDATE devices d
        SET last_seen = NOW(),
            reported_mode = COALESCE($2::varchar, d.reported_mode),
            reported_interval_sec = COALESCE($3::int, d.reported_interval_sec),
            reported_at = CASE WHEN $2::varchar IS NOT NULL THEN NOW() ELSE d.reported_at END,
            firmware_version = COALESCE($4::varchar, d.firmware_version)
       FROM prev
      WHERE d.device_id = prev.device_id
  RETURNING d.device_id, d.last_seen, d.sampling_interval_sec,
            d.desired_mode, d.desired_test_duration_sec, d.desired_expires_at, d.desired_applied_at,
            d.reported_mode, d.reported_interval_sec, d.reported_at, d.firmware_version,
            prev.reported_mode AS prev_reported_mode,
            prev.reported_interval_sec AS prev_reported_interval_sec`,
    [deviceId, reported.mode, reported.interval_sec, reported.fw]
  );
  return res.rows[0] || null;
}

/**
 * Tandai desired state sudah diterapkan perangkat. Untuk mode uji,
 * desired_expires_at diganti menjadi akhir jendela uji (test_until dari
 * cmd/ack, atau sekarang + durasi).
 * @param {number} [testUntilSec] epoch detik dari cmd/ack
 */
async function markDesiredApplied(deviceId, testUntilSec) {
  const testUntil = testUntilSec > 0 ? new Date(testUntilSec * 1000) : null;
  await query(
    `UPDATE devices
        SET desired_applied_at = NOW(),
            desired_expires_at = CASE
              WHEN desired_mode = 'test'
                THEN COALESCE($2::timestamptz, NOW() + make_interval(secs => COALESCE(desired_test_duration_sec, $3::int)::double precision))
              ELSE desired_expires_at END
      WHERE device_id = $1 AND desired_applied_at IS NULL`,
    [deviceId, testUntil, mode.DEFAULT_TEST_DURATION_SEC]
  );
}

/**
 * Titik pengiriman perintah saat perangkat bangun: dipanggil setelah
 * `data` diproses dan SEBELUM `ack` di-publish (urutan penting - perangkat
 * hanya mendengarkan selama menunggu ack).
 *  1. rekonsiliasi desired vs reported -> publish set_mode bila perlu
 *  2. publish perintah sekali jalan yang masih terbuka
 * @param {object} device hasil touchDevice()
 * @param {{mode, interval_sec}} reported
 * @param {{includeOneShot?: boolean}} [opts]
 * @returns {Promise<{stateChanged: boolean}>} true bila desired/reported berubah
 */
async function deliverOnWake(deviceId, device, reported, { includeOneShot = true } = {}) {
  if (!device) return { stateChanged: false };
  let stateChanged = device.prev_reported_mode !== device.reported_mode
    || device.prev_reported_interval_sec !== device.reported_interval_sec;

  const { command, markApplied } = mode.reconcile(device, reported);
  if (markApplied) {
    await markDesiredApplied(deviceId);
    stateChanged = true;
  }
  if (command) {
    try {
      await publishCommandMessage(deviceId, command);
    } catch (e) {
      console.warn(`[Device Mode] Publish set_mode ke ${deviceId} gagal:`, e.message);
    }
  }

  // Perintah sekali jalan hanya bermakna untuk firmware baru (melaporkan mode).
  if (includeOneShot && reported.mode) {
    const rows = await getOpenCommands(deviceId);
    for (const row of rows) {
      if (mode.shouldSendCommand(row)) await publishCommandRow(deviceId, row);
    }
  }
  return { stateChanged };
}

/**
 * Handler `cmd/ack`: perbarui reported, tandai device_commands, dan
 * konfirmasi desired state.
 * @param {{id, status, mode, interval_sec, test_until}} ack
 */
async function handleCommandAck(deviceId, ack) {
  const reported = mode.parseReported(ack);
  const status = mode.normalizeAckStatus(ack && ack.status);

  const device = await touchDevice(deviceId, reported);
  if (!device) return null;

  if (ack && ack.id) {
    await query(
      `UPDATE device_commands SET acked_at = NOW(), status = $3
        WHERE device_id = $1 AND cmd_id = $2 AND acked_at IS NULL`,
      [deviceId, String(ack.id).slice(0, 16), status]
    );
  }

  if (status === 'applied') {
    const { markApplied } = mode.reconcile(device, reported);
    if (markApplied) {
      const testUntil = reported.mode === 'test' ? Number(ack.test_until) || 0 : 0;
      await markDesiredApplied(deviceId, testUntil);
    }
  }
  return device;
}

module.exports = {
  getDeviceModeRow,
  getOpenCommands,
  getModeState,
  emitModeState,
  setDesiredMode,
  enqueueCommand,
  touchDevice,
  markDesiredApplied,
  deliverOnWake,
  handleCommandAck,
};
