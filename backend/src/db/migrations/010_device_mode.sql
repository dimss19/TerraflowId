-- Schema Migration: 010_device_mode.sql
-- Alur perintah v2: desired/reported state perangkat + antrean perintah.
--
-- Latar belakang:
--   Perangkat menghabiskan hampir seluruh waktunya dalam deep sleep dan
--   terhubung ke broker dengan clean session, sehingga perintah yang
--   di-publish saat perangkat tidur hilang. Sebelumnya interval dikirim
--   sebagai pesan retained (config/interval) dan status mode uji hanya
--   disimpan di memori proses (testModeRegistry) - hilang saat restart.
--
--   Kini backend menyimpan:
--   - desired state (mode yang DIINGINKAN dari web) dan reported state
--     (mode yang DILAPORKAN perangkat di setiap payload `data` / `cmd/ack`)
--     di tabel devices. `sampling_interval_sec` (migrasi 008) = interval
--     yang diinginkan.
--   - perintah sekali jalan (restart, calibrate, sensor_power, resend) di
--     tabel device_commands, dikirim saat perangkat bangun berikutnya dan
--     ditandai selesai saat `cmd/ack` datang.
--
-- Idempotent: aman dijalankan berulang kali.

-- ---------------------------------------------------------------------------
-- 1. Kolom desired/reported pada devices
-- ---------------------------------------------------------------------------
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS desired_mode              VARCHAR(10) DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS desired_test_duration_sec INTEGER,
  ADD COLUMN IF NOT EXISTS desired_expires_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS desired_applied_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reported_mode             VARCHAR(10),
  ADD COLUMN IF NOT EXISTS reported_interval_sec     INTEGER,
  ADD COLUMN IF NOT EXISTS reported_at               TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS firmware_version          VARCHAR(20);

-- Baris lama: desired_mode NULL dianggap 'normal'.
UPDATE devices SET desired_mode = 'normal' WHERE desired_mode IS NULL;

COMMENT ON COLUMN devices.desired_mode IS
  'Mode yang diinginkan dari web: normal / test. Interval yang diinginkan = sampling_interval_sec.';
COMMENT ON COLUMN devices.desired_test_duration_sec IS
  'Durasi mode uji yang diminta (detik). Hanya bermakna bila desired_mode = test.';
COMMENT ON COLUMN devices.desired_expires_at IS
  'Mode normal: batas pengiriman perintah set_mode. Mode uji: batas pengiriman sebelum diterapkan, lalu akhir jendela uji setelah diterapkan.';
COMMENT ON COLUMN devices.desired_applied_at IS
  'Waktu perangkat terkonfirmasi menerapkan desired state (dari data atau cmd/ack). NULL = belum diterapkan.';
COMMENT ON COLUMN devices.reported_mode IS
  'Mode yang terakhir dilaporkan perangkat (field mode pada payload data / cmd/ack). NULL untuk firmware lama.';
COMMENT ON COLUMN devices.reported_interval_sec IS
  'Interval deep sleep yang terakhir dilaporkan perangkat (detik).';

-- ---------------------------------------------------------------------------
-- 2. Antrean perintah sekali jalan
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_commands (
  id          SERIAL PRIMARY KEY,
  device_id   VARCHAR(50) NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  cmd_id      VARCHAR(16) NOT NULL UNIQUE,
  type        VARCHAR(20) NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ NOT NULL,
  sent_at     TIMESTAMPTZ,
  acked_at    TIMESTAMPTZ,
  status      VARCHAR(10) NOT NULL DEFAULT 'pending'
);

COMMENT ON COLUMN device_commands.status IS
  'pending / sent / applied / expired / error / canceled (digantikan perintah sejenis yang lebih baru).';

-- Pencarian perintah yang belum selesai per perangkat (dipanggil setiap
-- kali perangkat mengirim data live).
CREATE INDEX IF NOT EXISTS idx_device_commands_open
  ON device_commands (device_id, created_at)
  WHERE acked_at IS NULL;
