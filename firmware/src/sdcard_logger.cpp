#include "sdcard_logger.h"
#include <driver/rtc_io.h>
#include <driver/gpio.h>
#include <Preferences.h>
#include "config.h"
#include "timekeeping.h"

#include <algorithm>

// ============================================================================
//  Kursor sinkronisasi di RTC slow memory (bertahan melewati deep sleep)
// ============================================================================
//  Pada boot selain wake deep sleep isi RTC_DATA_ATTR diinisialisasi ulang,
//  sehingga magic tidak cocok dan kursor dimuat dari NVS (lihat loadSyncState).
#define SYNC_STATE_MAGIC 0x54463153UL  // "TF1S"
RTC_DATA_ATTR static uint32_t rtcSyncMagic = 0;
RTC_DATA_ATTR static uint32_t rtcSyncedUpTo = 0;     // Semua ts <= nilai ini sudah di server
RTC_DATA_ATTR static uint32_t rtcPersistedUpTo = 0;  // Nilai terakhir yang tertulis di NVS
RTC_DATA_ATTR static uint32_t rtcLastRecordTs = 0;   // ts record terakhir yang tertulis ke SD
RTC_DATA_ATTR static bool rtcBacklogUnknown = true;  // Setelah cold boot: wajib pindai sekali
RTC_DATA_ATTR static uint32_t rtcPendingEstimate = 0;

static const char *SYNC_NVS_NS = "terraflow";
static const char *SYNC_NVS_KEY = "sync_upto";
static const char *UNSYNCED_PATH = "/data/unsynced.txt";

// Tanggal WIB (YYYYMMDD) dari epoch. TZ "WIB-7" dipasang di setup().
static uint32_t wibDayCode(uint32_t epoch) {
  time_t t = (time_t)epoch;
  struct tm tmv;
  if (!localtime_r(&t, &tmv)) return 0;
  return (uint32_t)(tmv.tm_year + 1900) * 10000UL + (uint32_t)(tmv.tm_mon + 1) * 100UL +
         (uint32_t)tmv.tm_mday;
}

static String dayCodePath(uint32_t dayCode) {
  char buf[24];
  snprintf(buf, sizeof(buf), "/data/%04lu-%02lu-%02lu.txt",
    (unsigned long)(dayCode / 10000UL), (unsigned long)((dayCode / 100UL) % 100UL),
    (unsigned long)(dayCode % 100UL));
  return String(buf);
}

// "YYYY-MM-DD.txt" -> YYYYMMDD, 0 bila nama bukan berkas TF1 harian.
static uint32_t parseDayFileName(const String &fn) {
  if (fn.length() != 14 || !fn.endsWith(".txt") || fn[4] != '-' || fn[7] != '-') return 0;
  static const int digitPos[] = {0, 1, 2, 3, 5, 6, 8, 9};
  for (int i : digitPos) {
    if (!isdigit((unsigned char)fn[i])) return 0;
  }
  return (uint32_t)fn.substring(0, 4).toInt() * 10000UL +
         (uint32_t)fn.substring(5, 7).toInt() * 100UL + (uint32_t)fn.substring(8, 10).toInt();
}

// Kolom angka TF1: "-" = kosong
static bool parseTf1Value(const char *tok, int32_t &out) {
  if (strcmp(tok, "-") == 0) { out = TF1_NO_VALUE; return true; }
  char *end = nullptr;
  long v = strtol(tok, &end, 10);
  if (end == tok || *end != '\0') return false;
  out = (int32_t)v;
  return true;
}

// Parse satu baris "<ts> <raw_mm> <lvl_mm> <err>". Header '#', ts 0, atau
// baris rusak -> false.
static bool parseTf1Line(char *line, LogRecord &rec) {
  if (line[0] == '#' || line[0] == '\0') return false;
  char *save = nullptr;
  char *tTs = strtok_r(line, " \r", &save);
  char *tRaw = strtok_r(nullptr, " \r", &save);
  char *tLvl = strtok_r(nullptr, " \r", &save);
  char *tErr = strtok_r(nullptr, " \r", &save);
  if (!tTs || !tRaw || !tLvl || !tErr || strlen(tErr) > 2) return false;
  char *end = nullptr;
  unsigned long ts = strtoul(tTs, &end, 10);
  if (end == tTs || *end != '\0' || ts == 0) return false;
  rec.timestamp = (uint32_t)ts;
  if (!parseTf1Value(tRaw, rec.rawMm) || !parseTf1Value(tLvl, rec.levelMm)) return false;
  strncpy(rec.err, tErr, sizeof(rec.err) - 1);
  rec.err[sizeof(rec.err) - 1] = '\0';
  return true;
}

SdCardLogger::SdCardLogger()
  : ready(false), spiBus(FSPI), consecutiveErrors(0),
    writeFailCount(0), lastWriteError(nullptr), sdMutex(NULL),
    backlogDayIdx(0), backlogOffset(0), backlogAfterTs(0), backlogBeforeTs(0) {}

bool SdCardLogger::noteWriteFailure(const char *reasonCode, const char *detail) {
  writeFailCount++;
  lastWriteError = reasonCode;
  Serial.printf("[SD GAGAL TULIS] %s - %s (total gagal: %lu)\n",
    reasonCode, detail, (unsigned long)writeFailCount);
  return false;
}

const char *SdCardLogger::getSdStatus() const {
  if (!ready) return "no_card";              // 7 karakter
  if (lastWriteError) return lastWriteError; // dijamin <= 10 karakter di pemanggil
  return "ok";                               // 2 karakter
}

// ============================================================================
//  EKSPERIMENTAL - pelepasan pin SPI sebelum deep sleep
// ============================================================================
//  Diaktifkan lewat ENABLE_SD_POWERDOWN_ON_SLEEP di config.h (default false).
//
//  PROSEDUR UJI BENCH SEBELUM DIPAKAI DI LAPANGAN:
//   1. Set flag ke true, flash, pasang kartu MicroSD berisi data.
//   2. Biarkan melewati MINIMAL 10 siklus bangun-tidur berturut-turut
//      (turunkan sampling interval ke 15 detik agar cepat).
//   3. Pastikan SETIAP siklus menulis baris baru ke /data: periksa
//      write_fail_count TETAP 0 dan sd_status TETAP "ok" di payload MQTT.
//      Kegagalan remount akan muncul sebagai sd_status "no_card".
//   4. Ukur arus jalur baterai saat tidur dengan multimeter mode uA.
//      Harapan realistis: turun ~73 uA (kebocoran pull-up MISO hilang),
//      BUKAN turun ke bawah 150 uA - arus standby kartu tidak bisa
//      dihilangkan dari firmware, lihat catatan di config.h.
//   5. Bila ada satu saja siklus yang gagal remount, kembalikan flag ke
//      false. Kehilangan logging jauh lebih mahal daripada 73 uA.
void SdCardLogger::prepareForDeepSleep() {
#if defined(ENABLE_SD_POWERDOWN_ON_SLEEP) && ENABLE_SD_POWERDOWN_ON_SLEEP
  if (sdMutex) {
    // Jangan pernah melepas bus di tengah penulisan - tunggu sampai bebas.
    sdLock(2000);
  }

  SD.end();
  spiBus.end();

  // rtc_gpio_isolate() memutus pin sepenuhnya selama deep sleep: input dan
  // output dimatikan, pull-up/pull-down dilepas, lalu state itu di-hold.
  // Inilah cara yang didokumentasikan Espressif untuk menghilangkan
  // kebocoran pada pin yang punya pull-up - termasuk pull-up MISO yang
  // dipasang di begin() dan selama ini tetap aktif sepanjang tidur.
  const gpio_num_t spiPins[] = {
    (gpio_num_t)PIN_SD_CS, (gpio_num_t)PIN_SD_MOSI,
    (gpio_num_t)PIN_SD_SCK, (gpio_num_t)PIN_SD_MISO
  };
  for (gpio_num_t pin : spiPins) {
    if (rtc_gpio_is_valid_gpio(pin)) {
      rtc_gpio_isolate(pin);
    } else {
      // Fallback untuk pin non-RTC: minimal lepas pull-up/pull-down.
      gpio_pullup_dis(pin);
      gpio_pulldown_dis(pin);
    }
  }

  ready = false;  // Paksa begin() melakukan mount penuh di bangun berikutnya

  if (sdMutex) {
    sdUnlock();
  }
  Serial.println("[SD] Bus SPI dilepas & pin diisolasi untuk deep sleep (mode eksperimental).");
#endif
}

bool SdCardLogger::sdLock(uint32_t waitMs) {
  if (!sdMutex) return true;
  // Mutex REKURSIF: autoRecover() dapat dipanggil dari jalur yang sudah
  // memegang mutex. Dengan mutex biasa pemanggilan kedua akan timeout.
  return xSemaphoreTakeRecursive(sdMutex, pdMS_TO_TICKS(waitMs)) == pdTRUE;
}

void SdCardLogger::sdUnlock() {
  if (sdMutex) {
    xSemaphoreGiveRecursive(sdMutex);
  }
}

bool SdCardLogger::begin() {
  if (!sdMutex) {
    sdMutex = xSemaphoreCreateRecursiveMutex();
  }

  // WAJIB PERTAMA: lepaskan hold RTC pada pin SPI.
  //
  // prepareForDeepSleep() memakai rtc_gpio_isolate() yang mengunci (hold)
  // state pin. Tanpa pelepasan di sini, pinMode()/SPI.begin() di bawah tidak
  // akan berefek dan kartu GAGAL MOUNT SECARA SENYAP di setiap bangun.
  // Dijalankan tanpa syarat flag: aman dipanggil pada pin yang tidak di-hold,
  // dan menjaga agar mematikan flag tetap memulihkan perangkat yang sudah
  // sempat tidur dengan pin terisolasi.
  const gpio_num_t spiPins[] = {
    (gpio_num_t)PIN_SD_CS, (gpio_num_t)PIN_SD_MOSI,
    (gpio_num_t)PIN_SD_SCK, (gpio_num_t)PIN_SD_MISO
  };
  for (gpio_num_t pin : spiPins) {
    if (rtc_gpio_is_valid_gpio(pin)) {
      rtc_gpio_hold_dis(pin);
      rtc_gpio_deinit(pin);
    }
    gpio_hold_dis(pin);
  }

  // Siapkan pin CS dan pull-up MISO untuk kestabilan transmisi SPI
  pinMode(PIN_SD_CS, OUTPUT);
  digitalWrite(PIN_SD_CS, HIGH);
  pinMode(PIN_SD_MISO, INPUT_PULLUP);
  delay(10);

  // Initialize dedicated SPI bus with specified GPIOs (10 CS, 11 MOSI, 12 SCK, 13 MISO)
  // Gunakan -1 pada argumen SS hardware agar SD library mengendalikan pin CS secara mandiri
  spiBus.begin(PIN_SD_SCK, PIN_SD_MISO, PIN_SD_MOSI, -1);
  delay(20);

  // Percobaan 1: Kecepatan standar 10 MHz
  bool mounted = SD.begin(PIN_SD_CS, spiBus, 10000000);
  if (!mounted) {
    // Percobaan 2 (Fallback): Kecepatan aman 4 MHz jika kartu SD lambat / sinyal panjang
    Serial.println("[SD] Mount 10MHz gagal, mencoba fallback ke 4MHz...");
    delay(50);
    mounted = SD.begin(PIN_SD_CS, spiBus, 4000000);
  }

  if (!mounted) {
    Serial.println("[SD ERROR] Gagal mount MicroSD Card! Periksa slot/format FAT32 (Fallback ke RAM).");
    ready = false;
    return false;
  }

  uint8_t cardType = SD.cardType();
  if (cardType == CARD_NONE) {
    Serial.println("[SD ERROR] Kartu MicroSD tidak terdeteksi dalam slot (CARD_NONE).");
    ready = false;
    return false;
  }

  const char *typeStr = "UNKNOWN";
  if (cardType == CARD_MMC) typeStr = "MMC";
  else if (cardType == CARD_SD) typeStr = "SDSC";
  else if (cardType == CARD_SDHC) typeStr = "SDHC/SDXC";

  Serial.printf("[SD] MicroSD Card mounted successfully (%s). Size: %llu MB\n",
    typeStr, SD.cardSize() / (1024 * 1024));
  ready = true;
  consecutiveErrors = 0;
  initDirectories();
  return true;
}

bool SdCardLogger::autoRecover() {
  if (!sdLock(2000)) return false;
  Serial.println("[SD AUTO-HEAL] Attempting MicroSD re-mount & SPI bus recovery...");
  SD.end();
  delay(100);
  spiBus.end();
  delay(50);

  pinMode(PIN_SD_CS, OUTPUT);
  digitalWrite(PIN_SD_CS, HIGH);
  pinMode(PIN_SD_MISO, INPUT_PULLUP);
  delay(10);

  spiBus.begin(PIN_SD_SCK, PIN_SD_MISO, PIN_SD_MOSI, -1);
  delay(50);

  bool mounted = SD.begin(PIN_SD_CS, spiBus, 10000000);
  if (!mounted) {
    delay(50);
    mounted = SD.begin(PIN_SD_CS, spiBus, 4000000);
  }

  if (mounted) {
    uint8_t cardType = SD.cardType();
    if (cardType != CARD_NONE) {
      ready = true;
      consecutiveErrors = 0;
      initDirectories();
      Serial.println("[SD AUTO-HEAL] MicroSD Card successfully recovered & re-mounted!");
      sdUnlock();
      return true;
    }
  }

  ready = false;
  Serial.println("[SD AUTO-HEAL] Card recovery failed. Slot may be unseated.");
  sdUnlock();
  return false;
}

void SdCardLogger::initDirectories() {
  if (!ready) return;
  if (!SD.exists("/data")) SD.mkdir("/data");
  if (!SD.exists("/logs")) SD.mkdir("/logs");
}

bool SdCardLogger::appendRecord(const LogRecord &record, const char *deviceId, int32_t sensorHeightMm) {
  if (!ready) {
    autoRecover();
    if (!ready) {
      return noteWriteFailure("no_card", "Kartu MicroSD tidak termount & auto-recover gagal");
    }
  }

  if (!sdLock(1500)) {
    return noteWriteFailure("lock_busy", "Timeout menunggu mutex SD (1500 ms)");
  }

  const String path = (record.timestamp > 0) ? dayCodePath(wibDayCode(record.timestamp))
                                             : String(UNSYNCED_PATH);

  File file = SD.open(path, FILE_APPEND);
  if (!file) {
    consecutiveErrors++;
    Serial.printf("[SD ERROR] Failed to open %s. Errors: %d\n", path.c_str(), consecutiveErrors);
    sdUnlock();

    // Attempt auto-recovery
    if (autoRecover()) {
      if (!sdLock(1500)) {
        return noteWriteFailure("lock_busy", "Timeout mutex SD setelah auto-recover");
      }
      file = SD.open(path, FILE_APPEND);
      if (!file) {
        sdUnlock();
        return noteWriteFailure("open_fail", "SD.open gagal meski remount berhasil");
      }
    } else {
      return noteWriteFailure("open_fail", "SD.open gagal & auto-recover gagal");
    }
  }

  consecutiveErrors = 0;

  // Dihitung SETELAH remount: bila kartu baru saja di-remount, berkasnya bisa
  // benar-benar baru dan header wajib ditulis.
  char line[112];
  int n = 0;
  if (file.size() == 0) {
    n = snprintf(line, sizeof(line), "#TF1 %s H=%ld\n", deviceId, (long)sensorHeightMm);
    if (n < 0 || n >= (int)sizeof(line)) n = 0;
  }

  char rawBuf[12], lvlBuf[12];
  if (record.rawMm == TF1_NO_VALUE) strcpy(rawBuf, "-");
  else snprintf(rawBuf, sizeof(rawBuf), "%ld", (long)record.rawMm);
  if (record.levelMm == TF1_NO_VALUE) strcpy(lvlBuf, "-");
  else snprintf(lvlBuf, sizeof(lvlBuf), "%ld", (long)record.levelMm);

  n += snprintf(line + n, sizeof(line) - n, "%lu %s %s %s\n",
    (unsigned long)record.timestamp, rawBuf, lvlBuf, record.err);

  // Satu kali tulis per siklus: header (bila berkas baru) + baris record
  size_t written = file.write((const uint8_t *)line, n);
  file.close();
  sdUnlock();

  if (written != (size_t)n) {
    return noteWriteFailure("write_fail", "Jumlah byte tertulis tidak sesuai");
  }
  lastWriteError = nullptr;  // Tulis berhasil -> status kembali "ok"

  if (record.timestamp > 0) {
    rtcLastRecordTs = record.timestamp;
    rtcPendingEstimate++;
  }
  return true;
}

void SdCardLogger::logCrash(const String &reason, const String &details) {
  if (!ready) {
    autoRecover();
    if (!ready) return;
  }
  if (!sdLock(1500)) return;
  File logFile = SD.open("/logs/crash.log", FILE_APPEND);
  if (logFile) {
    logFile.printf("[%lu] CRASH_EVENT: %s | %s\n", (unsigned long)(millis() / 1000), reason.c_str(), details.c_str());
    logFile.close();
    Serial.println("[SD] Crash event recorded to /logs/crash.log");
  }
  sdUnlock();
}

// ==============================================================
//  Kursor sinkronisasi
// ==============================================================
void SdCardLogger::loadSyncState() {
  if (rtcSyncMagic == SYNC_STATE_MAGIC) return;  // Wake deep sleep: RTC masih utuh

  Preferences prefs;
  uint32_t upto = 0;
  if (prefs.begin(SYNC_NVS_NS, true)) {
    upto = prefs.getUInt(SYNC_NVS_KEY, 0);
    prefs.end();
  }
  rtcSyncedUpTo = upto;
  rtcPersistedUpTo = upto;
  rtcLastRecordTs = 0;
  // Cold boot: ts record terakhir tidak diketahui, jadi berkas TF1 wajib
  // dipindai sekali agar data yang tertulis sebelum padam tetap terkirim.
  rtcBacklogUnknown = true;
  rtcPendingEstimate = 0;
  rtcSyncMagic = SYNC_STATE_MAGIC;
  Serial.printf("[SYNC] Kursor dimuat dari NVS: syncedUpTo=%lu\n", (unsigned long)upto);
}

uint32_t SdCardLogger::getSyncedUpTo() const {
  return rtcSyncedUpTo;
}

void SdCardLogger::advanceSyncedUpTo(uint32_t ts) {
  if (ts > rtcSyncedUpTo) rtcSyncedUpTo = ts;
  if (rtcSyncedUpTo >= rtcLastRecordTs) rtcPendingEstimate = 0;
}

void SdCardLogger::rewindSyncedUpTo(uint32_t ts) {
  if (ts < rtcSyncedUpTo) rtcSyncedUpTo = ts;
  rtcBacklogUnknown = true;
}

void SdCardLogger::persistSyncState() {
  if (rtcSyncedUpTo == rtcPersistedUpTo) return;
  Preferences prefs;
  if (!prefs.begin(SYNC_NVS_NS, false)) {
    Serial.println("[SYNC] Gagal membuka NVS untuk menyimpan kursor.");
    return;
  }
  if (prefs.putUInt(SYNC_NVS_KEY, rtcSyncedUpTo) > 0) {
    rtcPersistedUpTo = rtcSyncedUpTo;
  }
  prefs.end();
}

bool SdCardLogger::hasBacklog() const {
  return rtcBacklogUnknown || rtcSyncedUpTo < rtcLastRecordTs;
}

void SdCardLogger::markBacklogDone() {
  rtcBacklogUnknown = false;
}

uint32_t SdCardLogger::getPendingEstimate() const {
  return rtcPendingEstimate;
}

void SdCardLogger::notePendingConfirmed(uint32_t count) {
  rtcPendingEstimate = (count >= rtcPendingEstimate) ? 0 : rtcPendingEstimate - count;
}

// ==============================================================
//  Pembaca backlog TF1
// ==============================================================
void SdCardLogger::beginBacklog(uint32_t afterTs, uint32_t beforeTs) {
  backlogDays.clear();
  backlogDayIdx = 0;
  backlogOffset = 0;
  backlogAfterTs = afterTs;
  backlogBeforeTs = beforeTs;

  if (!ready || !sdLock(2000)) return;
  // Berkas dari tanggal(syncedUpTo) s.d. terbaru. syncedUpTo = 0 (belum
  // pernah sinkron) -> semua berkas TF1 di kartu.
  const uint32_t minDay = (afterTs >= TIME_SYNCED_EPOCH_MIN) ? wibDayCode(afterTs) : 0;
  File dir = SD.open("/data");
  if (dir && dir.isDirectory()) {
    File entry = dir.openNextFile();
    while (entry) {
      String fn = String(entry.name());
      int sl = fn.lastIndexOf('/');
      if (sl >= 0) fn = fn.substring(sl + 1);
      uint32_t day = entry.isDirectory() ? 0 : parseDayFileName(fn);
      if (day > 0 && day >= minDay) backlogDays.push_back(day);
      entry.close();
      entry = dir.openNextFile();
    }
  }
  if (dir) dir.close();
  sdUnlock();
  std::sort(backlogDays.begin(), backlogDays.end());
}

int SdCardLogger::readBacklog(LogRecord *out, int maxCount) {
  int count = 0;
  if (!ready) return -1;

  while (backlogDayIdx < backlogDays.size() && count < maxCount) {
    if (!sdLock(2000)) return count > 0 ? count : -1;
    const String path = dayCodePath(backlogDays[backlogDayIdx]);
    File file = SD.open(path, FILE_READ);
    if (!file) {
      sdUnlock();
      Serial.printf("[SYNC] Gagal membuka %s untuk backlog.\n", path.c_str());
      return count > 0 ? count : -1;
    }
    if (backlogOffset > 0) file.seek(backlogOffset);

    uint8_t buf[512];
    char line[64];
    size_t lineLen = 0;
    bool lineOverflow = false;
    uint32_t pos = backlogOffset;  // Posisi byte setelah karakter terakhir yang diproses
    bool full = false;

    while (!full) {
      int got = file.read(buf, sizeof(buf));
      if (got <= 0) break;
      for (int i = 0; i < got; i++) {
        char c = (char)buf[i];
        pos++;
        if (c != '\n') {
          if (lineLen < sizeof(line) - 1) line[lineLen++] = c;
          else lineOverflow = true;
          continue;
        }
        line[lineLen] = '\0';
        LogRecord rec;
        if (!lineOverflow && parseTf1Line(line, rec) &&
            rec.timestamp > backlogAfterTs && rec.timestamp < backlogBeforeTs) {
          out[count++] = rec;
        }
        lineLen = 0;
        lineOverflow = false;
        if (count >= maxCount) {
          full = true;
          break;
        }
      }
    }
    file.close();
    sdUnlock();

    if (full) {
      backlogOffset = pos;  // Lanjutkan dari baris berikutnya pada panggilan berikut
    } else {
      // EOF. Sisa baris tanpa '\n' (tulisan terpotong saat padam) diabaikan.
      backlogDayIdx++;
      backlogOffset = 0;
    }
  }
  return count;
}

float SdCardLogger::getFreeSpaceMB() {
  if (!ready) return 0.0f;
  return (float)(SD.totalBytes() - SD.usedBytes()) / (1024.0f * 1024.0f);
}

float SdCardLogger::getTotalSpaceMB() {
  if (!ready) return 0.0f;
  return (float)(SD.totalBytes()) / (1024.0f * 1024.0f);
}

std::vector<SdFileInfo> SdCardLogger::listDataFiles() {
  std::vector<SdFileInfo> result;
  if (!ready) return result;
  if (!sdLock(2000)) return result;

  File dir = SD.open("/data");
  if (dir && dir.isDirectory()) {
    File entry = dir.openNextFile();
    while (entry && result.size() < 64) {
      String fn = String(entry.name());
      int sl = fn.lastIndexOf('/');
      if (sl >= 0) fn = fn.substring(sl + 1);
      // TF1 (.txt) dan CSV lama; berkas tersembunyi (ledger .sent_* lama) dilewati
      if (entry.isDirectory() || fn.startsWith(".") ||
          !(fn.endsWith(".txt") || fn.endsWith(".csv"))) {
        entry.close();
        entry = dir.openNextFile();
        continue;
      }
      SdFileInfo info;
      strncpy(info.name, fn.c_str(), sizeof(info.name) - 1);
      info.name[sizeof(info.name) - 1] = '\0';
      info.size = entry.size();
      info.isDirectory = false;
      result.push_back(info);
      entry.close();
      entry = dir.openNextFile();
    }
  }
  if (dir) dir.close();
  sdUnlock();
  // Urut nama = urut tanggal; terbaru di atas
  std::sort(result.begin(), result.end(), [](const SdFileInfo &a, const SdFileInfo &b) {
    return strcmp(a.name, b.name) > 0;
  });
  return result;
}
