/**
 * Ring buffer memori untuk data mode uji (source 'test').
 *
 * Data mode uji (1 sampel/detik) TIDAK disimpan ke tabel `readings` -
 * sebelumnya ikut masuk dan merusak grafik (60 sampel/menit, nilai negatif
 * saat sensor diuji). Cukup disimpan di memori untuk
 * GET /api/devices/:id/test-readings; hilang saat server restart, dan itu
 * memang disengaja.
 */

const DEFAULT_CAPACITY = 600; // 10 menit pada 1 sampel/detik

class TestReadingBuffer {
  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = capacity;
    this.buffers = new Map(); // device_id -> array (lama -> baru)
  }

  push(deviceId, row) {
    let buf = this.buffers.get(deviceId);
    if (!buf) {
      buf = [];
      this.buffers.set(deviceId, buf);
    }
    buf.push(row);
    if (buf.length > this.capacity) buf.splice(0, buf.length - this.capacity);
  }

  /** Record terbaru lebih dulu (sama seperti urutan query lama ORDER BY timestamp DESC). */
  list(deviceId, limit = this.capacity) {
    const buf = this.buffers.get(deviceId) || [];
    const n = Math.max(0, Math.min(limit, buf.length));
    return buf.slice(buf.length - n).reverse();
  }

  size(deviceId) {
    return (this.buffers.get(deviceId) || []).length;
  }

  clear(deviceId) {
    this.buffers.delete(deviceId);
  }
}

// Instans tunggal yang dipakai subscriber MQTT & route devices.
const testReadings = new TestReadingBuffer();

module.exports = { TestReadingBuffer, testReadings, DEFAULT_CAPACITY };
