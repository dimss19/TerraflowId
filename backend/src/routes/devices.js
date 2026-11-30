const express = require('express');
const router = express.Router();
const { query } = require('../db/connection');
const { authenticateToken, requireAdmin } = require('./auth');
const { requireDeviceAccess } = require('../middleware/deviceAccess');
const { getSocketIO } = require('../mqtt/subscriber');
const { validateModeRequest } = require('../services/deviceMode');
const { getModeState, emitModeState, setDesiredMode, enqueueCommand } = require('../services/deviceCommands');
const { testReadings, DEFAULT_CAPACITY: TEST_BUFFER_CAPACITY } = require('../services/testReadingBuffer');
const { parseTelemetryTimestamp } = require('../utils/timestamp');

// ==========================================
// 1. OPERATOR / ADMIN READ ROUTES
// ==========================================

// GET /api/devices - List AWLR devices based on user role (Admin: all, Operator: assigned only)
router.get('/', authenticateToken, async (req, res) => {
  try {
    const isOperator = req.user && req.user.role === 'operator';

    let sql = `
      SELECT d.*, 
             u.id AS assigned_operator_id,
             u.full_name AS assigned_operator_name,
             u.username AS assigned_operator_username,
             u.email AS assigned_operator_email,
             c.sensor_height_cm AS calibrated_height,
             c.offset_cm AS calibrated_offset,
             c.slope AS calibrated_slope,
             (SELECT COUNT(*) FROM device_alerts a WHERE a.device_id = d.device_id AND a.resolved = false) AS active_alerts_count,
             (SELECT json_build_object(
                'timestamp', r.timestamp,
                'water_level_cm', r.water_level_cm,
                'temperature_c', r.temperature_c,
                'signal_quality', r.signal_quality
              ) FROM readings r WHERE r.device_id = d.device_id ORDER BY r.timestamp DESC LIMIT 1) AS latest_reading
      FROM devices d
      LEFT JOIN users u ON u.id = d.assigned_to
      LEFT JOIN calibrations c ON c.device_id = d.device_id AND c.is_active = true
    `;
    const params = [];

    if (isOperator) {
      // Operators can view all devices assigned specifically to them
      sql += ` WHERE d.assigned_to = $1 `;
      params.push(req.user.id);
    }

    sql += ` ORDER BY d.created_at ASC `;
    const result = await query(sql, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[API Error GET /devices]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mengambil data perangkat' });
  }
});

// Helper: buat Serial Number unik berikutnya (format TF-AWLR-YYMM-NNN)
// Nomor seri diekstrak secara NUMERIK dari digit terakhir, bukan leksikografis,
// agar urutan tetap benar setelah 999 (mis. '...-1000' > '...-999').
async function generateNextSerialNumber() {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `TF-AWLR-${yy}${mm}-`;

  const result = await query(
    `SELECT COALESCE(MAX(substring(device_id FROM '[0-9]+$')::bigint), 0) AS max_seq
       FROM devices
      WHERE device_id LIKE $1 AND device_id ~ '[0-9]+$'`,
    [`${prefix}%`]
  );

  const nextSeq = (parseInt(result.rows[0]?.max_seq, 10) || 0) + 1;
  return `${prefix}${String(nextSeq).padStart(3, '0')}`;
}

// GET /api/devices/generate-sn - Generate recommended unique Serial Number (Admin Only)
router.get('/generate-sn', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const serialNumber = await generateNextSerialNumber();
    res.json({ success: true, serial_number: serialNumber });
  } catch (err) {
    console.error('[API Error GET /devices/generate-sn]', err.message);
    res.status(500).json({ success: false, error: 'Gagal membuat serial number' });
  }
});

// GET /api/devices/:device_id - Get specific device details
router.get('/:device_id', authenticateToken, async (req, res) => {
  const { device_id } = req.params;
  const normalizedId = (device_id || '').trim().replace(/\s+/g, '-');
  try {
    const result = await query(`
      SELECT d.*, 
             u.id AS assigned_operator_id,
             u.full_name AS assigned_operator_name,
             u.username AS assigned_operator_username,
             u.email AS assigned_operator_email,
             c.sensor_height_cm AS calibrated_height,
             c.offset_cm AS calibrated_offset,
             c.slope AS calibrated_slope,
             (SELECT COUNT(*) FROM device_alerts a WHERE a.device_id = d.device_id AND a.resolved = false) AS active_alerts_count
      FROM devices d
      LEFT JOIN users u ON u.id = d.assigned_to
      LEFT JOIN calibrations c ON c.device_id = d.device_id AND c.is_active = true
      WHERE (d.device_id = $1 OR d.device_id = $2)
      LIMIT 1
    `, [device_id, normalizedId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });
    }

    const device = result.rows[0];

    // Check operator assignment authorization
    if (req.user.role === 'operator' && device.assigned_to !== req.user.id) {
      return res.status(403).json({ 
        success: false, 
        error: 'Akses ditolak: Stasiun ini tidak ditugaskan kepada Anda' 
      });
    }

    res.json({ success: true, data: device });
  } catch (err) {
    console.error('[API Error GET /devices/:device_id]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mengambil detail perangkat' });
  }
});

// ==========================================
// 2. MODE OPERASI & PERINTAH JARAK JAUH (ADMIN & ASSIGNED OPERATOR)
// ==========================================
// Perangkat hampir selalu deep sleep, jadi perintah tidak langsung sampai.
// Desired state disimpan di DB dan perintah sekali jalan masuk antrean
// device_commands; keduanya dikirim saat perangkat bangun berikutnya (lihat
// services/deviceCommands.js). Setiap API juga mencoba publish langsung bila
// perangkat kebetulan sedang online (mode uji / portal).

const isAdmin = (req) => req.user?.role === 'admin';

// Format respons mode: field state di level atas (seperti endpoint lain di
// router ini) dan juga di `data`.
function modeResponse(state, extra = {}) {
  return { success: true, ...extra, ...state, data: state };
}

// GET /api/devices/:device_id/mode - Desired vs reported state + antrean perintah
router.get('/:device_id/mode', authenticateToken, requireDeviceAccess, async (req, res) => {
  try {
    const state = await getModeState(req.device.device_id);
    if (!state) return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });
    res.json(modeResponse(state));
  } catch (err) {
    console.error('[API Error GET /devices/:device_id/mode]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mengambil mode perangkat' });
  }
});

// POST /api/devices/:device_id/mode - Atur mode operasi
//   { mode: 'normal', interval_sec: 60..86400 }
//   { mode: 'test', duration_sec: 30..1800 }   (khusus admin)
router.post('/:device_id/mode', authenticateToken, requireDeviceAccess, async (req, res) => {
  const deviceId = req.device.device_id;
  const check = validateModeRequest(req.body);
  if (!check.ok) {
    return res.status(400).json({ success: false, error: check.error });
  }
  if (check.value.mode === 'test' && !isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Akses ditolak: mode uji hanya dapat diaktifkan oleh admin' });
  }

  try {
    const result = await setDesiredMode(deviceId, check.value);
    if (!result) return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });

    const state = await getModeState(deviceId);
    emitModeState(getSocketIO(), deviceId);

    const message = check.value.mode === 'test'
      ? `Mode uji ${Math.round(check.value.duration_sec / 60)} menit dijadwalkan untuk ${deviceId}. Perintah dikirim saat perangkat bangun berikutnya.`
      : `Interval baca ${formatInterval(check.value.interval_sec)} dijadwalkan untuk ${deviceId}. Perangkat menerapkannya saat bangun berikutnya.`;

    res.json(modeResponse(state, { message, command: result.command, published: result.published }));
  } catch (err) {
    console.error('[API Error POST /devices/:device_id/mode]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mengatur mode perangkat: ' + err.message });
  }
});

function formatInterval(sec) {
  if (sec % 3600 === 0) return `${sec / 3600} jam`;
  if (sec % 60 === 0) return `${sec / 60} menit`;
  return `${sec} detik`;
}

// Helper: enqueue perintah sekali jalan + respons standar.
async function respondEnqueue(req, res, type, payload, message) {
  const deviceId = req.device.device_id;
  try {
    const { command, published } = await enqueueCommand(deviceId, type, payload);
    emitModeState(getSocketIO(), deviceId);
    res.json({ success: true, message, command, published });
  } catch (err) {
    console.error(`[API Error POST /devices/:device_id/${type}]`, err.message);
    res.status(500).json({ success: false, error: `Gagal mengantrekan perintah ${type}: ${err.message}` });
  }
}

// POST /api/devices/:device_id/restart - Restart perangkat (dikirim saat bangun berikutnya)
router.post('/:device_id/restart', authenticateToken, requireDeviceAccess, (req, res) =>
  respondEnqueue(req, res, 'restart', {},
    `Perintah restart diantrekan untuk ${req.device.device_id} (berlaku 30 menit).`));

// POST /api/devices/:device_id/sensor-power - Daya sensor DYP-A16 { on: bool } (hanya berlaku saat mode uji)
router.post('/:device_id/sensor-power', authenticateToken, requireAdmin, requireDeviceAccess, (req, res) => {
  const raw = req.body?.on !== undefined ? req.body.on : req.body?.power;
  const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on';
  return respondEnqueue(req, res, 'sensor_power', { on },
    `Perintah daya sensor ${on ? 'ON' : 'OFF'} diantrekan untuk ${req.device.device_id}.`);
});

// POST /api/devices/:device_id/resend - Minta perangkat mengirim ulang record SD dengan ts > from
//   { from: <epoch detik> | <string tanggal ISO> }
router.post('/:device_id/resend', authenticateToken, requireDeviceAccess, (req, res) => {
  const fromDate = parseTelemetryTimestamp({ timestamp: req.body?.from });
  if (!fromDate || fromDate.getTime() > Date.now()) {
    return res.status(400).json({ success: false, error: 'Parameter from tidak valid (epoch detik atau tanggal ISO, tidak boleh di masa depan)' });
  }
  const from = Math.floor(fromDate.getTime() / 1000);
  return respondEnqueue(req, res, 'resend', { from },
    `Permintaan kirim ulang data sejak ${fromDate.toISOString()} diantrekan untuk ${req.device.device_id}.`);
});

// GET /api/devices/:device_id/test-readings - Data stream mode uji terbaru (ring buffer memori, terbaru dulu)
router.get('/:device_id/test-readings', authenticateToken, requireDeviceAccess, (req, res) => {
  const deviceId = req.device.device_id;
  const limit = Math.min(TEST_BUFFER_CAPACITY, Math.max(10, parseInt(req.query.limit, 10) || 50));
  res.json({
    success: true,
    device_id: deviceId,
    readings: testReadings.list(deviceId, limit)
  });
});

// ==========================================
// 3. ADMIN CRUD MANAGEMENT (STRICTLY ADMIN ONLY)
// ==========================================

// POST /api/devices - Register new AWLR device (Admin Only)
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  let { device_id, name, location, latitude, longitude, sensor_height_cm, is_active, assigned_to } = req.body;

  if (!name || String(name).trim().length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Nama Perangkat wajib diisi'
    });
  }

  // If device_id is not provided or set to 'AUTO', generate next serial number automatically
  let cleanDeviceId = device_id ? String(device_id).trim().toUpperCase() : '';
  if (!cleanDeviceId || cleanDeviceId === 'AUTO') {
    try {
      cleanDeviceId = await generateNextSerialNumber();
    } catch (err) {
      // Query di sini sengaja dibungkus try: kegagalan DB tidak boleh menjadi
      // unhandled rejection (Express 4 tidak menangkap error async handler).
      console.error('[API Error POST /devices] Gagal generate serial number:', err.message);
      return res.status(500).json({ success: false, error: 'Gagal membuat serial number otomatis' });
    }
  }
  if (!/^[A-Z0-9_-]{3,50}$/.test(cleanDeviceId)) {
    return res.status(400).json({
      success: false,
      error: 'ID Perangkat harus berupa 3-50 karakter alfanumerik (huruf besar, angka, strip, underscore)'
    });
  }

  const cleanName = String(name).trim().slice(0, 100);
  const cleanLocation = location ? String(location).trim().slice(0, 200) : null;
  const parsedLat = latitude !== undefined && latitude !== '' && !isNaN(Number(latitude)) ? Number(latitude) : null;
  const parsedLng = longitude !== undefined && longitude !== '' && !isNaN(Number(longitude)) ? Number(longitude) : null;
  const parsedHeight = sensor_height_cm !== undefined && !isNaN(Number(sensor_height_cm)) ? Number(sensor_height_cm) : 600.00;
  const activeStatus = is_active !== undefined ? Boolean(is_active) : true;

  if (parsedHeight < 50 || parsedHeight > 2000) {
    return res.status(400).json({
      success: false,
      error: 'Tinggi sensor harus berada dalam rentang 50 cm sampai 2000 cm'
    });
  }

  try {
    // Check uniqueness
    const exists = await query('SELECT device_id FROM devices WHERE device_id = $1', [cleanDeviceId]);
    if (exists.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: `Perangkat dengan ID '${cleanDeviceId}' sudah terdaftar`
      });
    }

    // Verify assigned operator if specified
    let targetOperatorId = null;
    if (assigned_to !== undefined && assigned_to !== null && assigned_to !== '') {
      const opId = parseInt(assigned_to, 10);
      if (!isNaN(opId)) {
        const userCheck = await query('SELECT id, role FROM users WHERE id = $1', [opId]);
        if (userCheck.rows.length > 0) {
          targetOperatorId = opId;
        } else {
          return res.status(400).json({
            success: false,
            error: 'Operator yang dipilih tidak ditemukan dalam sistem'
          });
        }
      }
    }

    const insertResult = await query(`
      INSERT INTO devices (device_id, name, location, latitude, longitude, sensor_height_cm, is_active, assigned_to)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `, [cleanDeviceId, cleanName, cleanLocation, parsedLat, parsedLng, parsedHeight, activeStatus, targetOperatorId]);

    // Create initial calibration row
    await query(`
      INSERT INTO calibrations (device_id, sensor_height_cm, offset_cm, slope, applied_at, applied_by, notes, is_active)
      VALUES ($1, $2, 0.00, 1.000000, NOW(), $3, 'Inisialisasi perangkat baru', true)
    `, [cleanDeviceId, parsedHeight, req.user?.username || 'admin']);

    const activationGuide = {
      serial_number: cleanDeviceId,
      name: cleanName,
      setup_ssid: 'TerraFlow-Setup',
      portal_url: 'http://192.168.4.1',
      checklist: [
        'Nyalakan perangkat fisik ESP32 dalam jangkauan',
        'Hubungkan smartphone/laptop ke WiFi "TerraFlow-Setup" (tanpa password)',
        'Buka browser ke http://192.168.4.1 (langsung terbuka form aktivasi)',
        `Ketikkan Serial Number: ${cleanDeviceId}`,
        'Masukkan SSID dan Password WiFi lokasi stasiun',
        'Klik "Aktifkan & Simpan" (perangkat akan reboot)',
        `Setelah aktif, SSID berubah menjadi "TerraFlow-${cleanDeviceId}" dan Serial Number menjadi kunci login portal.`
      ]
    };

    res.status(201).json({
      success: true,
      message: `Perangkat ${cleanDeviceId} berhasil didaftarkan`,
      data: insertResult.rows[0],
      activation_guide: activationGuide
    });
  } catch (err) {
    console.error('[API Error POST /devices]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mendaftarkan perangkat baru' });
  }
});

// PATCH /api/devices/:device_id - Update device configuration & operator assignment (Admin Only)
router.patch('/:device_id', authenticateToken, requireAdmin, async (req, res) => {
  const { device_id } = req.params;
  const { name, location, latitude, longitude, sensor_height_cm, is_active, assigned_to } = req.body;

  try {
    const existing = await query('SELECT * FROM devices WHERE device_id = $1', [device_id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });
    }

    const updateClauses = [];
    const params = [device_id];
    let paramIdx = 2;

    if (name !== undefined) {
      if (!name || String(name).trim().length === 0) {
        return res.status(400).json({ success: false, error: 'Nama perangkat tidak boleh kosong' });
      }
      updateClauses.push(`name = $${paramIdx++}`);
      params.push(String(name).trim().slice(0, 100));
    }

    if (location !== undefined) {
      updateClauses.push(`location = $${paramIdx++}`);
      params.push(location ? String(location).trim().slice(0, 200) : null);
    }

    if (latitude !== undefined) {
      const lat = latitude !== '' && !isNaN(Number(latitude)) ? Number(latitude) : null;
      updateClauses.push(`latitude = $${paramIdx++}`);
      params.push(lat);
    }

    if (longitude !== undefined) {
      const lng = longitude !== '' && !isNaN(Number(longitude)) ? Number(longitude) : null;
      updateClauses.push(`longitude = $${paramIdx++}`);
      params.push(lng);
    }

    if (sensor_height_cm !== undefined) {
      const height = Number(sensor_height_cm);
      if (isNaN(height) || height < 50 || height > 2000) {
        return res.status(400).json({ success: false, error: 'Tinggi sensor harus antara 50 dan 2000 cm' });
      }
      updateClauses.push(`sensor_height_cm = $${paramIdx++}`);
      params.push(height);

      // Also update active calibration record
      await query(`
        UPDATE calibrations 
        SET sensor_height_cm = $1, applied_at = NOW(), applied_by = $2
        WHERE device_id = $3 AND is_active = true
      `, [height, req.user?.username || 'admin', device_id]);
    }

    if (is_active !== undefined) {
      updateClauses.push(`is_active = $${paramIdx++}`);
      params.push(Boolean(is_active));
    }

    if (assigned_to !== undefined) {
      if (assigned_to === null || assigned_to === '' || assigned_to === 'null') {
        updateClauses.push(`assigned_to = $${paramIdx++}`);
        params.push(null);
      } else {
        const opId = parseInt(assigned_to, 10);
        if (!isNaN(opId)) {
          const userCheck = await query('SELECT id, role FROM users WHERE id = $1', [opId]);
          if (userCheck.rows.length > 0) {
            updateClauses.push(`assigned_to = $${paramIdx++}`);
            params.push(opId);
          } else {
            return res.status(400).json({ success: false, error: 'Operator yang dipilih tidak ditemukan dalam sistem' });
          }
        }
      }
    }

    if (updateClauses.length === 0) {
      return res.status(400).json({ success: false, error: 'Tidak ada data perangkat yang diperbarui' });
    }

    updateClauses.push('updated_at = NOW()');

    const updateSql = `
      UPDATE devices
      SET ${updateClauses.join(', ')}
      WHERE device_id = $1
      RETURNING *
    `;

    const updated = await query(updateSql, params);
    res.json({
      success: true,
      message: 'Perangkat berhasil diperbarui',
      data: updated.rows[0]
    });
  } catch (err) {
    console.error('[API Error PATCH /devices/:device_id]', err.message);
    res.status(500).json({ success: false, error: 'Gagal memperbarui perangkat' });
  }
});

// PATCH /api/devices/:device_id/toggle - Toggle active status (Admin Only)
router.patch('/:device_id/toggle', authenticateToken, requireAdmin, async (req, res) => {
  const { device_id } = req.params;
  try {
    const result = await query(`
      UPDATE devices
      SET is_active = NOT is_active, updated_at = NOW()
      WHERE device_id = $1
      RETURNING *
    `, [device_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });
    }

    const device = result.rows[0];
    res.json({
      success: true,
      message: `Status perangkat ${device_id} diubah menjadi ${device.is_active ? 'Aktif' : 'Nonaktif'}`,
      data: device
    });
  } catch (err) {
    console.error('[API Error PATCH /devices/:device_id/toggle]', err.message);
    res.status(500).json({ success: false, error: 'Gagal mengubah status perangkat' });
  }
});

// DELETE /api/devices/:device_id - Remove device and related data (Admin Only)
router.delete('/:device_id', authenticateToken, requireAdmin, async (req, res) => {
  const { device_id } = req.params;
  try {
    // Delete readings for this device (readings partition doesn't have FK constraint)
    await query('DELETE FROM readings WHERE device_id = $1', [device_id]);

    // Deleting from devices will CASCADE to calibrations, device_alerts, device_diagnostics, alert_rules
    const result = await query('DELETE FROM devices WHERE device_id = $1 RETURNING device_id, name', [device_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Perangkat tidak ditemukan' });
    }

    res.json({
      success: true,
      message: `Perangkat '${result.rows[0].name}' (${device_id}) berhasil dihapus beserta seluruh riwayat datanya`
    });
  } catch (err) {
    console.error('[API Error DELETE /devices/:device_id]', err.message);
    res.status(500).json({ success: false, error: 'Gagal menghapus perangkat' });
  }
});

module.exports = router;
