#ifndef SDCARD_LOGGER_H
#define SDCARD_LOGGER_H

#include <stdint.h>
#include <Arduino.h>
#include <FS.h>
#include <SD.h>
#include <SPI.h>
#include <vector>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

// Penanda kolom kosong ("-") pada file TF1 / null pada payload MQTT
#define TF1_NO_VALUE INT32_MIN

/**
 * Satu record pengukuran, persis kolom satu baris file TF1:
 *   <ts> <raw_mm> <lvl_mm> <err>
 *
 * Suhu die ESP32 sengaja TIDAK ada di sini: nilainya 10-25 C di atas suhu
 * lingkungan saat radio aktif dan bukan suhu air, jadi tidak boleh ikut
 * tercatat sebagai data hidrologi.
 */
struct LogRecord {
  uint32_t timestamp;   // Epoch UTC (detik). 0 = jam belum sinkron.
  int32_t rawMm;        // Jarak mentah sensor (mm) atau TF1_NO_VALUE
  int32_t levelMm;      // TMA hasil kalibrasi perangkat (mm, boleh negatif) atau TF1_NO_VALUE
  char err[3];          // "0", "NE", "TO", "CK", "OR", "ER"
};

struct SdFileInfo {
  char name[48];
  size_t size;
  bool isDirectory;
};

class SdCardLogger {
public:
  SdCardLogger();
  bool begin();
  bool isReady() const { return ready; }

  // FreeRTOS Mutex synchronization for thread-safe SD access
  bool sdLock(uint32_t waitMs = 1500);
  void sdUnlock();

  // Autonomous Self-Healing SPI / Card Re-mount
  bool autoRecover();

  // Tulis satu baris TF1 (satu kali buka-tulis-tutup). Berkas dipilih dari
  // timestamp record: /data/YYYY-MM-DD.txt (tanggal WIB), atau
  // /data/unsynced.txt bila timestamp 0. Berkas baru diawali header
  // "#TF1 <device_id> H=<sensor_height_mm>".
  bool appendRecord(const LogRecord &record, const char *deviceId, int32_t sensorHeightMm);

  void logCrash(const String &reason, const String &details);

  // ------------------------------------------------------------
  //  Kursor sinkronisasi `syncedUpTo` (RTC memory + NVS)
  // ------------------------------------------------------------
  //  Semua record dengan ts <= syncedUpTo dianggap sudah tersimpan di server.
  //  Menggantikan pendingCount (RAM, reset tiap bangun) + ledger "sent" yang
  //  hanya memindai file hari ini - penyebab data offline tidak pernah
  //  tersinkron otomatis.
  void loadSyncState();                 // Panggil sekali di awal setiap boot/bangun
  uint32_t getSyncedUpTo() const;
  void advanceSyncedUpTo(uint32_t ts);  // Maju saja, tidak pernah mundur
  void rewindSyncedUpTo(uint32_t ts);   // Perintah `resend` - mundur & pindai ulang
  void persistSyncState();              // Tulis ke NVS bila berubah (maks 1x per siklus)
  // True bila ada record di SD yang mungkin belum di server. Dipanggil
  // SEBELUM record siklus ini ditulis (record live tidak dihitung backlog).
  bool hasBacklog() const;
  void markBacklogDone();               // Pemindaian habis tanpa sisa
  uint32_t getPendingEstimate() const;  // Perkiraan record belum terkonfirmasi (untuk tampilan)
  void notePendingConfirmed(uint32_t count);

  // Pembaca backlog berurutan dari berkas TF1: semua record dengan
  // afterTs < ts < beforeTs (ts 0 dilewati), urut naik per tanggal berkas.
  void beginBacklog(uint32_t afterTs, uint32_t beforeTs);
  int readBacklog(LogRecord *out, int maxCount);  // 0 = backlog habis

  // ------------------------------------------------------------
  //  Pelaporan kegagalan tulis (untuk troubleshooting lapangan)
  // ------------------------------------------------------------
  uint32_t getWriteFailCount() const { return writeFailCount; }
  int getConsecutiveErrors() const { return consecutiveErrors; }

  // Kode status singkat untuk payload MQTT. WAJIB <= 10 karakter:
  // kolom readings.sd_status di Postgres adalah VARCHAR(10) dan insert-nya
  // tidak di-try/catch, sehingga string lebih panjang memicu error 22001
  // yang MENGHAPUS seluruh baris telemetri siklus itu tanpa jejak.
  const char *getSdStatus() const;

  // EKSPERIMENTAL (lihat ENABLE_SD_POWERDOWN_ON_SLEEP di config.h).
  // Lepaskan bus SPI & isolasi pin kartu sebelum esp_deep_sleep_start().
  // No-op bila flag di config.h masih false.
  void prepareForDeepSleep();

  float getFreeSpaceMB();
  float getTotalSpaceMB();

  // Daftar berkas /data (TF1 .txt dan CSV lama) untuk halaman Pengaturan
  std::vector<SdFileInfo> listDataFiles();

private:
  bool ready;
  SPIClass spiBus;
  int consecutiveErrors;
  uint32_t writeFailCount;      // Akumulasi sampel yang gagal ditulis ke MicroSD
  const char *lastWriteError;   // Kode penyebab kegagalan terakhir (<= 10 karakter)
  SemaphoreHandle_t sdMutex;
  void initDirectories();

  // Catat satu kegagalan tulis + alasannya, lalu kembalikan false agar
  // bisa dipakai langsung sebagai `return noteWriteFailure("...")`.
  bool noteWriteFailure(const char *reasonCode, const char *detail);

  // Status pembaca backlog
  std::vector<uint32_t> backlogDays;  // Tanggal berkas (YYYYMMDD), urut naik
  size_t backlogDayIdx;
  uint32_t backlogOffset;             // Posisi byte di berkas aktif
  uint32_t backlogAfterTs;
  uint32_t backlogBeforeTs;
};

// Instance global (didefinisikan di main.cpp), mengikuti pola yang sudah
// dipakai `sensor` (sensor_a16.h) dan `webServerMgr` (web_server_mgr.h).
extern SdCardLogger sdLogger;

#endif // SDCARD_LOGGER_H
