const mqtt = require('mqtt');
const config = require('../config');
const { query } = require('../db/connection');
const { parseTelemetryTimestamp, alignToMinute, toDeviceEpochSec } = require('../utils/timestamp');
const { getActiveCalibration, calcWaterLevel } = require('../services/calibration');
const { evaluateReadingRules, evaluateDiagnosticsRules } = require('../services/alertRules');
const { hasSensorFields, isTestPayload, parseReported, buildAck } = require('../services/deviceMode');
const { touchDevice, deliverOnWake, handleCommandAck, emitModeState } = require('../services/deviceCommands');
const { testReadings } = require('../services/testReadingBuffer');
const { publishAck, clearRetainedInterval } = require('./publisher');

let mqttClient = null;
let ioInstance = null;
let retainedCleared = false;

function setSocketIO(io) {
  ioInstance = io;
}

function initSubscriber() {
  console.log('[MQTT Subscriber] Connecting to broker at:', config.mqtt.url);
  const connectOptions = {
    clientId: `terraflow_backend_${Math.random().toString(16).substring(2, 8)}`,
    clean: true,
    reconnectPeriod: 3000,
  };
  // Broker lokal memerlukan kredensial yang sama bila autentikasi diaktifkan
  if (config.mqtt.user) connectOptions.username = config.mqtt.user;
  if (config.mqtt.password) connectOptions.password = config.mqtt.password;

  mqttClient = mqtt.connect(config.mqtt.url, connectOptions);

  mqttClient.on('connect', () => {
    console.log('[MQTT Subscriber] Connected to broker successfully!');
    
    // Pola topik firmware: terraflow/<device_id>/<subtopic> (lihat firmware/src/mqtt_client.cpp)
    const topics = [
      'terraflow/+/data',
      'terraflow/+/data/bulk',
      'terraflow/+/cmd/ack',
      'terraflow/+/alert',
      'terraflow/+/diagnostics',
      'terraflow/+/status'
    ];

    mqttClient.subscribe(topics, (err) => {
      if (err) {
        console.error('[MQTT Subscriber] Subscription error:', err.message);
      } else {
        console.log('[MQTT Subscriber] Subscribed to:', topics.join(', '));
      }
    });

    // Sekali per proses: bersihkan pesan retained lama alur v1.
    if (!retainedCleared) {
      retainedCleared = true;
      clearLegacyRetained();
    }
  });

  mqttClient.on('message', async (topic, payload) => {
    try {
      const parts = topic.split('/');
      if (parts.length < 3 || parts[0] !== 'terraflow') return;

      const deviceId = parts[1];
      const subtopic = parts.slice(2).join('/');

      const data = JSON.parse(payload.toString());
      await handleMessage(deviceId, subtopic, data);
    } catch (err) {
      console.error(`[MQTT Subscriber Error] Topic: ${topic} | Error:`, err.message);
    }
  });

  mqttClient.on('error', (err) => {
    console.error('[MQTT Subscriber Client Error]', err.message);
  });

  return mqttClient;
}

// Alur v1 mengirim interval sebagai pesan retained di
// terraflow/<id>/config/interval. Broker menyimpannya selamanya, jadi
// dibersihkan dengan publish payload kosong retained untuk setiap perangkat
// terdaftar (MQTT tidak mendukung wildcard untuk publish).
async function clearLegacyRetained() {
  try {
    const res = await query('SELECT device_id FROM devices');
    let cleared = 0;
    for (const { device_id } of res.rows) {
      try {
        await clearRetainedInterval(device_id);
        cleared++;
      } catch (e) {
        console.warn(`[MQTT Subscriber] Gagal membersihkan retained ${device_id}:`, e.message);
      }
    }
    console.log(`[MQTT Subscriber] Retained config/interval lama dibersihkan untuk ${cleared} perangkat`);
  } catch (e) {
    console.warn('[MQTT Subscriber] Gagal membaca daftar perangkat untuk pembersihan retained:', e.message);
  }
}

// Kirim alert baru ke seluruh klien WebSocket.
function emitAlerts(alerts) {
  if (!ioInstance || !Array.isArray(alerts)) return;
  for (const alert of alerts) {
    ioInstance.emit('alert:new', alert);
  }
}

// Evaluasi rule alert berbasis pembacaan lalu broadcast hasilnya.
// Tidak pernah melempar error: kegagalan rule engine tidak boleh
// menggagalkan penyimpanan data.
async function runReadingRules(deviceId, row) {
  if (!row) return;
  try {
    emitAlerts(await evaluateReadingRules(deviceId, row));
  } catch (e) {
    console.warn('[Rule Engine] error:', e.message);
  }
}

async function handleMessage(deviceId, subtopic, data) {
  // last_seen untuk `data` diperbarui di handleSingleReading (setelah payload
  // divalidasi) dan untuk `cmd/ack` di handleCommandAck.
  if (subtopic === 'data/bulk' || subtopic === 'diagnostics' || (subtopic === 'status' && data?.status === 'online')) {
    const fw = subtopic === 'diagnostics' && data?.firmware_version
      ? String(data.firmware_version).slice(0, 20)
      : null;
    await query(
      'UPDATE devices SET last_seen = NOW(), firmware_version = COALESCE($2, firmware_version) WHERE device_id = $1',
      [deviceId, fw]
    ).catch(() => {});
  }

  if (subtopic === 'data') {
    await handleSingleReading(deviceId, data);
  } else if (subtopic === 'data/bulk') {
    await handleBulkReadings(deviceId, data);
  } else if (subtopic === 'cmd/ack') {
    await handleCmdAck(deviceId, data);
  } else if (subtopic === 'alert') {
    await handleAlert(deviceId, data);
  } else if (subtopic === 'diagnostics') {
    await handleDiagnostics(deviceId, data);
  } else if (subtopic === 'status') {
    const isOnline = data.status === 'online';
    // Status online: last_seen sudah diperbarui di awal handleMessage.
    if (!isOnline) {
      // Explicit offline status (e.g. LWT or disconnect) sets last_seen to past so it registers offline
      await query(
        "UPDATE devices SET last_seen = NOW() - INTERVAL '1 hour' WHERE device_id = $1",
        [deviceId]
      ).catch(() => {});
    }
    if (ioInstance) {
      ioInstance.emit('device:status', {
        device_id: deviceId,
        status: data.status,
        is_active: isOnline,
        last_seen: isOnline ? new Date().toISOString() : new Date(Date.now() - 3600000).toISOString()
      });
    }
  }
}

// Publish ack {upto, ok}. Tidak melempar: kegagalan publish berarti
// perangkat tidak menerima ack dan akan mengulang - aman karena idempoten.
async function sendAck(deviceId, ack) {
  try {
    await publishAck(deviceId, ack);
  } catch (e) {
    console.warn(`[MQTT ACK] Gagal publish ack ke ${deviceId}:`, e.message);
  }
}

// Rekonsiliasi + perintah antrean; emit device:mode bila state berubah.
async function deliverCommands(deviceId, deviceRow, reported) {
  try {
    const { stateChanged } = await deliverOnWake(deviceId, deviceRow, reported);
    if (stateChanged) await emitModeState(ioInstance, deviceId);
  } catch (e) {
    console.warn(`[Device Mode] Rekonsiliasi ${deviceId} gagal:`, e.message);
  }
}

// Bentuk payload socket `sensor:data` (dipakai data live & mode uji).
function buildLivePayload(row, data, rawDist, isTestMode) {
  return {
    ...row,
    raw_distance_mm: data.raw_distance_mm != null ? data.raw_distance_mm : (rawDist != null ? Math.round(rawDist * 10) : null),
    filtered_distance_cm: data.filtered_distance_cm != null ? Number(data.filtered_distance_cm) : (rawDist != null ? Number(rawDist) : null),
    valid_samples: data.valid_samples,
    is_blind_spot: data.is_blind_spot || (rawDist != null && rawDist <= 50.0),
    is_test: isTestMode
  };
}

const numOrNull = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const strOrNull = (v, max) => (v != null && v !== '' ? String(v).slice(0, max) : null);

// Rekonsiliasi saat mode uji dibatasi (data datang tiap 1 detik).
const TEST_RECONCILE_INTERVAL_MS = 10 * 1000;
const lastTestReconcile = new Map();

async function handleSingleReading(deviceId, data) {
  // Pesan tanpa satu pun field sensor bukan bacaan: jangan disimpan dan
  // jangan dianggap tanda perangkat online.
  if (!hasSensorFields(data)) {
    console.warn(`[MQTT Telemetry DITOLAK] Device: ${deviceId} | payload tanpa field sensor: ${JSON.stringify(data)}`);
    return;
  }

  const isTestMode = isTestPayload(data);
  // Firmware lama tidak mengirim mode/interval_sec/fw -> null (tetap diterima).
  const reported = parseReported(data);

  let deviceRow = null;
  try {
    deviceRow = await touchDevice(deviceId, reported);
  } catch (e) {
    console.warn(`[MQTT Telemetry] Gagal memperbarui last_seen ${deviceId}:`, e.message);
  }

  // Timestamp: field `timestamp` (epoch) menjadi sumber utama, fallback
  // date+jam diinterpretasi sebagai WIB. Timestamp 0/tidak valid (jam
  // perangkat belum sinkron) -> waktu server. Lihat utils/timestamp.js.
  let ts = parseTelemetryTimestamp(data) || new Date();

  // Aturan perhitungan muka air server-side dari data mentah sensor
  let waterLevel = numOrNull(data.water_level_cm);
  const rawDist = numOrNull(data.raw_distance_cm);

  if (rawDist != null) {
    try {
      // Hanya hitung ulang bila ada kalibrasi aktif; tanpa itu nilai dari perangkat dipakai.
      const calib = await getActiveCalibration(deviceId);
      if (calib) {
        waterLevel = calcWaterLevel(rawDist, calib);
      }
    } catch (e) {
      console.warn('[Calibration Rule Warning]', e.message);
    }
  }

  if (isTestMode) {
    // Mode uji: TIDAK disimpan ke tabel readings (merusak grafik). Detik
    // presisi dipertahankan; data hanya ke ring buffer memori + socket.
    const row = {
      id: null,
      device_id: deviceId,
      timestamp: ts.toISOString(),
      raw_distance_cm: rawDist,
      water_level_cm: waterLevel,
      temperature_c: numOrNull(data.temperature_c),
      signal_quality: numOrNull(data.signal_quality),
      sd_status: strOrNull(data.sd_status, 20),
      reading_count: numOrNull(data.reading_count),
      source: 'test',
      sensor_error: strOrNull(data.sensor_error, 20),
      write_fail_count: numOrNull(data.write_fail_count)
    };
    const livePayload = buildLivePayload(row, data, rawDist, true);
    testReadings.push(deviceId, livePayload);
    if (ioInstance) {
      ioInstance.emit('sensor:data', livePayload);
      ioInstance.emit('test:reading', { device_id: deviceId, data: livePayload });
    }

    // Perangkat dalam mode uji tidak menunggu ack, tetapi tetap memproses
    // `cmd` (mis. "Akhiri uji" yang terlewat). Dibatasi tiap 10 detik.
    const now = Date.now();
    if (now - (lastTestReconcile.get(deviceId) || 0) >= TEST_RECONCILE_INTERVAL_MS) {
      lastTestReconcile.set(deviceId, now);
      await deliverCommands(deviceId, deviceRow, reported);
    } else if (deviceRow && deviceRow.prev_reported_mode !== deviceRow.reported_mode) {
      await emitModeState(ioInstance, deviceId);
    }
    return;
  }

  // Align timestamp ke menit (:00) untuk mode sampling normal.
  ts = alignToMinute(ts);

  const insertSql = `
    INSERT INTO readings (
      device_id, timestamp, raw_distance_cm, water_level_cm,
      temperature_c, signal_quality, sd_status, reading_count, source,
      sensor_error, write_fail_count
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT (device_id, timestamp) DO UPDATE SET
      water_level_cm = EXCLUDED.water_level_cm,
      raw_distance_cm = EXCLUDED.raw_distance_cm,
      temperature_c = EXCLUDED.temperature_c,
      signal_quality = EXCLUDED.signal_quality,
      source = EXCLUDED.source,
      sd_status = EXCLUDED.sd_status,
      sensor_error = EXCLUDED.sensor_error,
      write_fail_count = EXCLUDED.write_fail_count
    RETURNING *
  `;

  const values = [
    deviceId,
    ts,
    rawDist,
    waterLevel,
    numOrNull(data.temperature_c),
    numOrNull(data.signal_quality),
    // JANGAN pasang fallback `|| 'ok'` di sini. Firmware kini mengirim status
    // MicroSD yang sebenarnya; mengubah nilai kosong/undefined menjadi 'ok'
    // berarti backend ikut memalsukan kesehatan perangkat - persis masalah
    // yang sedang kita hilangkan di sisi firmware.
    strOrNull(data.sd_status, 20),
    numOrNull(data.reading_count),
    'live',
    strOrNull(data.sensor_error, 20),
    numOrNull(data.write_fail_count)
  ];

  // Insert dibungkus try/catch lokal. Sebelumnya kegagalan DB hanya tertangkap
  // catch-all terluar yang mencetak err.message tanpa payload, sehingga satu
  // siklus telemetri bisa hilang total tanpa petunjuk penyebab - kasus nyata:
  // error 22001 (value too long) dari sd_status VARCHAR(10).
  // Kini kegagalan dilaporkan ke perangkat lewat ack ok=false sehingga
  // record di MicroSD dikirim ulang pada bangun berikutnya.
  let savedRow = null;
  let failed = 0;
  try {
    const res = await query(insertSql, values);
    savedRow = res.rows[0];
  } catch (err) {
    failed = 1;
    console.error(
      `[MQTT Telemetry GAGAL SIMPAN] Device: ${deviceId} | Kode: ${err.code || '-'} | ${err.message}\n` +
      `  Payload yang ditolak: ${JSON.stringify(data)}`
    );
  }

  if (savedRow) {
    console.log(`[MQTT Telemetry] Device: ${deviceId} | Raw: ${rawDist} cm | Level: ${waterLevel} cm | Mode: ${reported.mode || '-'} | Interval: ${reported.interval_sec || '-'}s`);

    // Broadcast to Web Dashboard via WebSocket
    if (ioInstance) {
      ioInstance.emit('sensor:data', buildLivePayload(savedRow, data, rawDist, false));
    }

    // Evaluasi rule alert (SENSOR_ANOMALY, dll.) terhadap pembacaan ini
    await runReadingRules(deviceId, savedRow);
  }

  // URUTAN PENTING: perintah (cmd) dikirim SEBELUM ack. Perangkat hanya
  // mendengarkan selama menunggu ack, lalu langsung deep sleep.
  await deliverCommands(deviceId, deviceRow, reported);
  await sendAck(deviceId, buildAck([toDeviceEpochSec(data.timestamp)], failed));
}

async function handleBulkReadings(deviceId, payload) {
  const records = Array.isArray(payload?.records) ? payload.records : [];
  let savedCount = 0;
  let duplicateCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const item of records) {
    // Timestamp: field `timestamp` (epoch) menjadi sumber utama, fallback
    // date+jam diinterpretasi sebagai WIB. Lihat utils/timestamp.js.
    let ts = parseTelemetryTimestamp(item);
    if (!ts || !hasSensorFields(item)) {
      // Jam perangkat belum sinkron saat record ini dicatat (timestamp =
      // 0/uptime) atau record kosong. Waktu aslinya tidak bisa dipulihkan;
      // jangan disimpan sebagai 1970. Dihitung "skipped" (ack tetap ok).
      skippedCount++;
      continue;
    }

    // Align timestamp to the exact minute (:00 seconds)
    ts = alignToMinute(ts);

    // ON CONFLICT DO NOTHING: record yang sudah ada (duplikat karena
    // perangkat mengirim ulang) dianggap berhasil.
    const insertSql = `
      INSERT INTO readings (
        device_id, timestamp, raw_distance_cm, water_level_cm,
        temperature_c, signal_quality, sd_status, reading_count, source,
        sensor_error
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sd_buffer', $9)
      ON CONFLICT (device_id, timestamp) DO NOTHING
      RETURNING *
    `;

    try {
      const inserted = await query(insertSql, [
        deviceId,
        ts,
        numOrNull(item.raw_distance_cm),
        numOrNull(item.water_level_cm),
        numOrNull(item.temperature_c),
        numOrNull(item.signal_quality),
        strOrNull(item.sd_status, 20),
        numOrNull(item.reading_count),
        strOrNull(item.sensor_error, 20)
      ]);
      if (inserted.rows[0]) {
        savedCount++;
        // Evaluasi rule alert untuk data offline yang disinkronkan
        await runReadingRules(deviceId, inserted.rows[0]);
      } else {
        duplicateCount++;
      }
    } catch (e) {
      console.warn('[Bulk Insert Warning]', e.message);
      failedCount++;
    }
  }

  // ack {upto, ok}: upto = timestamp terbesar di pesan ini (nilai mentah
  // perangkat), ok=false hanya bila ada kegagalan DB -> perangkat mengulang.
  const ack = buildAck(records.map((r) => toDeviceEpochSec(r?.timestamp)), failedCount);
  await sendAck(deviceId, ack);
  console.log(`[MQTT Bulk] ${deviceId} chunk ${payload?.chunk ?? '-'}: ${savedCount} baru, ${duplicateCount} duplikat, ${skippedCount} dilewati, ${failedCount} gagal -> ack upto=${ack.upto} ok=${ack.ok}`);

  if (ioInstance) {
    ioInstance.emit('sensor:sync_progress', {
      deviceId,
      chunk: payload?.chunk,
      totalChunks: payload?.total_chunks,
      recordsSaved: savedCount
    });
  }
}

async function handleCmdAck(deviceId, data) {
  console.log(`[MQTT cmd/ack] Device ${deviceId}:`, JSON.stringify(data));
  const device = await handleCommandAck(deviceId, data);
  if (device) await emitModeState(ioInstance, deviceId);
}

async function handleAlert(deviceId, data) {
  // Waktu terima server dipakai bila jam perangkat belum sinkron (uptime).
  const ts = parseTelemetryTimestamp(data) || new Date();
  
  const insertSql = `
    INSERT INTO device_alerts (
      device_id, timestamp, alert_code, severity, message, details, resolved
    )
    VALUES ($1, $2, $3, $4, $5, $6, false)
    RETURNING *
  `;

  const res = await query(insertSql, [
    deviceId,
    ts,
    data.alert_code || 'UNKNOWN_ALERT',
    data.severity || 'WARNING',
    data.message || 'No description provided',
    JSON.stringify(data.details || {})
  ]);

  const newAlert = res.rows[0];
  console.warn(`[Device Alert] [${newAlert.severity}] ${deviceId}: ${newAlert.message}`);

  if (ioInstance && newAlert) {
    ioInstance.emit('alert:new', newAlert);
  }
}

async function handleDiagnostics(deviceId, data) {
  // Waktu terima server dipakai bila jam perangkat belum sinkron (uptime).
  const ts = parseTelemetryTimestamp(data) || new Date();
  
  // Helper: hanya mengubah nilai yang BENAR-BENAR ada. Nilai yang tidak
  // dikirim perangkat disimpan sebagai NULL, bukan ditebak dengan default
  // optimistis. Versi lama memakai `data.wifi_rssi || -70` (sinyal palsu),
  // `data.sd_card_ok !== false` (undefined dianggap sehat), dan
  // `data.boot_reason || 'NORMAL'` - semuanya menyembunyikan data yang hilang.
  const num = (v) => (v != null && v !== '' ? Number(v) : null);
  const bool = (v) => (typeof v === 'boolean' ? v : null);
  const str = (v, max) => (v != null && v !== '' ? String(v).slice(0, max) : null);

  const insertSql = `
    INSERT INTO device_diagnostics (
      device_id, timestamp, boot_reason, uptime_sec, boot_count,
      watchdog_count, brownout_count, panic_count, free_heap_bytes,
      wifi_rssi, sd_card_ok, sensor_ok, esp_temp_c,
      pending_unsent, firmware_version,
      wake_count, sd_status, sensor_error, sensor_fail_streak,
      sensor_power_on, write_fail_count,
      net_fail_wakes, net_last_rc, awake_ms, awake_max_ms
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
    RETURNING *
  `;

  const res = await query(insertSql, [
    deviceId,
    ts,
    str(data.boot_reason, 30),
    num(data.uptime_sec),
    num(data.boot_count),
    num(data.watchdog_count),
    num(data.brownout_count),
    num(data.panic_count),
    num(data.free_heap_bytes),
    num(data.wifi_rssi),
    bool(data.sd_card_ok),
    bool(data.sensor_ok),
    num(data.esp_temp_c),
    num(data.pending_unsent),
    str(data.firmware_version, 20),
    num(data.wake_count),
    str(data.sd_status, 20),
    str(data.sensor_error, 20),
    num(data.sensor_fail_streak),
    bool(data.sensor_power_on),
    num(data.write_fail_count),
    num(data.net_fail_wakes),
    num(data.net_last_rc),
    num(data.awake_ms),
    num(data.awake_max_ms)
  ]);

  const diag = res.rows[0];
  if (ioInstance && diag) {
    ioInstance.emit('diagnostics:update', diag);
  }

  // Evaluasi rule alert berbasis diagnostik (TEMP_HIGH, dll.)
  if (diag) {
    try {
      emitAlerts(await evaluateDiagnosticsRules(deviceId, diag));
    } catch (e) {
      console.warn('[Rule Engine] error:', e.message);
    }
  }
}

module.exports = {
  initSubscriber,
  setSocketIO,
  getMqttClient: () => mqttClient,
  getSocketIO: () => ioInstance,
  runReadingRules,
};
