-- Schema Migration: 011_net_awake_diagnostics.sql
-- Data troubleshooting di paket diagnostik (firmware 1.4.0):
--   net_fail_wakes : bangun berturut-turut tanpa broker sebelum laporan ini
--   net_last_rc    : kode gagal terakhir (PubSubClient state() -4..5,
--                    -100 = WiFi tidak tersambung)
--   awake_ms       : lama menyala bangun sebelumnya (boot -> deep sleep)
--   awake_max_ms   : lama menyala terlama sejak diagnostik sebelumnya
--
-- Idempotent: aman dijalankan berulang kali.

ALTER TABLE device_diagnostics
  ADD COLUMN IF NOT EXISTS net_fail_wakes INTEGER,
  ADD COLUMN IF NOT EXISTS net_last_rc    SMALLINT,
  ADD COLUMN IF NOT EXISTS awake_ms       INTEGER,
  ADD COLUMN IF NOT EXISTS awake_max_ms   INTEGER;
