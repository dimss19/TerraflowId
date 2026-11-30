#include <Arduino.h>
#include <esp_sleep.h>
#include <esp_wifi.h>
#include <nvs_flash.h>
#include "config.h"
#include "sensor_a16.h"
#include "sdcard_logger.h"
#include "mqtt_client.h"
#include "watchdog_mgr.h"
#include "web_server_mgr.h"
#include "timekeeping.h"

// Subsystem Instances
SensorA16 sensor;
SdCardLogger sdLogger;
MqttManager mqttMgr;

// Runtime state di RTC Slow Memory (persisten melewati siklus Deep Sleep)
RTC_DATA_ATTR static int persistentReadingCount = 0;

// ------------------------------------------------------------
//  Cache koneksi WiFi terakhir yang sukses (koneksi cepat)
// ------------------------------------------------------------
//  Dengan BSSID + kanal + IP statis dari DHCP sebelumnya, asosiasi melewati
//  scan kanal dan DHCP (umumnya < 1 dtk vs 2-5 dtk). Dikunci ke hash
//  SSID+password agar perubahan WiFi lewat portal otomatis membatalkannya.
#define WIFI_CACHE_MAGIC 0x57494649UL  // "WIFI"
struct WifiCache {
  uint32_t magic;
  uint32_t credHash;
  uint8_t bssid[6];
  int32_t channel;
  uint32_t ip, gateway, subnet, dns;
};
RTC_DATA_ATTR static WifiCache rtcWifi = {};

// ------------------------------------------------------------
//  Status diagnostik terakhir yang terkirim (aturan kirim §2)
// ------------------------------------------------------------
#define DIAG_STATE_MAGIC 0x44494147UL  // "DIAG"
RTC_DATA_ATTR static uint32_t rtcDiagMagic = 0;
RTC_DATA_ATTR static uint32_t rtcDiagElapsedSec = 0;  // Perkiraan detik sejak kirim terakhir
RTC_DATA_ATTR static char rtcDiagSdStatus[12] = "";
RTC_DATA_ATTR static char rtcDiagSensorErr[3] = "";
// Troubleshooting: alasan gagal jaringan & lama menyala (lihat WakeStats)
RTC_DATA_ATTR static WakeStats rtcWake = {};

BootStats bootStats;
int readingCount = 0;
unsigned long lastHourlyDiagMs = 0;
unsigned long lastHealthPollMs = 0;

void enterDeepSleep();

// ==========================================
// HELPER BERSAMA (siklus tidur & mode portal)
// ==========================================
static uint32_t wifiCredHash(const DeviceSettings &s) {
  uint32_t h = 5381;
  for (const char *p = s.wifiSsid; *p; p++) h = h * 33 + (uint8_t)*p;
  h = h * 33;
  for (const char *p = s.wifiPass; *p; p++) h = h * 33 + (uint8_t)*p;
  return h;
}

static void saveWifiCache() {
  if (WiFi.status() != WL_CONNECTED) return;
  const uint8_t *bssid = WiFi.BSSID();
  if (!bssid) return;
  rtcWifi.credHash = wifiCredHash(webServerMgr.getSettings());
  memcpy(rtcWifi.bssid, bssid, 6);
  rtcWifi.channel = WiFi.channel();
  rtcWifi.ip = (uint32_t)WiFi.localIP();
  rtcWifi.gateway = (uint32_t)WiFi.gatewayIP();
  rtcWifi.subnet = (uint32_t)WiFi.subnetMask();
  rtcWifi.dns = (uint32_t)WiFi.dnsIP(0);
  rtcWifi.magic = WIFI_CACHE_MAGIC;
}

static bool waitWifi(unsigned long startMs, unsigned long limitMs) {
  while (WiFi.status() != WL_CONNECTED && millis() - startMs < limitMs) {
    delay(50);
    feedWatchdog();
  }
  return WiFi.status() == WL_CONNECTED;
}

// Koneksi cepat dari cache RTC (maks WIFI_FAST_TIMEOUT_MS), fallback ke
// koneksi normal DHCP + scan. Total maks WIFI_TOTAL_TIMEOUT_MS.
static bool connectWifi(const DeviceSettings &s) {
  WiFi.persistent(false);  // Jangan tulis konfigurasi WiFi ke flash setiap bangun
  WiFi.mode(WIFI_STA);
  const unsigned long start = millis();
  bool up = false;

  if (rtcWifi.magic == WIFI_CACHE_MAGIC && rtcWifi.credHash == wifiCredHash(s)) {
    Serial.printf("[WiFi] Koneksi cepat ke %s (kanal %ld, IP %s)...\n", s.wifiSsid,
      (long)rtcWifi.channel, IPAddress(rtcWifi.ip).toString().c_str());
    WiFi.config(IPAddress(rtcWifi.ip), IPAddress(rtcWifi.gateway), IPAddress(rtcWifi.subnet),
                IPAddress(rtcWifi.dns));
    WiFi.begin(s.wifiSsid, s.wifiPass, rtcWifi.channel, rtcWifi.bssid);
    up = waitWifi(start, WIFI_FAST_TIMEOUT_MS);
    if (!up) {
      Serial.println("[WiFi] Koneksi cepat gagal - cache dihapus, kembali ke DHCP.");
      rtcWifi.magic = 0;
      WiFi.disconnect();
      // IP 0.0.0.0 = aktifkan kembali klien DHCP
      WiFi.config(IPAddress((uint32_t)0), IPAddress((uint32_t)0), IPAddress((uint32_t)0));
    }
  }

  if (!up) {
    Serial.printf("[WiFi] Menghubungkan ke %s...\n", s.wifiSsid);
    WiFi.begin(s.wifiSsid, s.wifiPass);
    up = waitWifi(start, WIFI_TOTAL_TIMEOUT_MS);
  }

  if (up) {
    saveWifiCache();
    Serial.printf("[WiFi] Terhubung dalam %lu ms. IP: %s\n", millis() - start,
      WiFi.localIP().toString().c_str());
  } else {
    Serial.println("[WiFi] Timeout koneksi. Data tetap tersimpan di MicroSD.");
  }
  return up;
}

// Bangun record TF1 dari satu pembacaan. alignMinute = mode normal (ts
// dibulatkan ke menit); mode uji memakai detik apa adanya.
static LogRecord makeRecord(const A16Reading &reading, bool alignMinute) {
  LogRecord rec;
  memset(&rec, 0, sizeof(rec));
  if (isSystemTimeValid()) {
    uint32_t now = (uint32_t)time(nullptr);
    rec.timestamp = alignMinute ? (now / 60) * 60 : now;
  }

  if (reading.isValid || reading.isBlindSpot) {
    // Zona buta: jarak dipatok 50 cm agar TMA tetap terhitung (sinyal banjir),
    // tetapi ditandai "OR" supaya tidak dianggap pengukuran normal.
    float distCm = reading.isBlindSpot ? 50.0f
                   : (reading.filteredDistanceCm > 0.0f ? reading.filteredDistanceCm : reading.rawDistanceCm);
    CalibrationData c = mqttMgr.getCalibration();
    float levelCm = c.sensorHeightCm - (distCm * c.slope + c.offsetCm);
    rec.rawMm = (int32_t)lroundf(reading.rawDistanceCm * 10.0f);
    rec.levelMm = (int32_t)lroundf(levelCm * 10.0f);
    strcpy(rec.err, reading.isBlindSpot ? "OR" : "0");
  } else {
    rec.rawMm = TF1_NO_VALUE;
    rec.levelMm = TF1_NO_VALUE;
    const char *code = a16ErrorCode(reading.errorMsg);
    strcpy(rec.err, strcmp(code, "0") == 0 ? "ER" : code);
  }
  return rec;
}

static void updateWebSnapshot(const LogRecord &rec, const char *source, const A16Reading &reading) {
  static uint32_t seq = 0;
  TelemetrySnapshot snap;
  memset(&snap, 0, sizeof(snap));
  snap.hasValue = (rec.rawMm != TF1_NO_VALUE);
  snap.rawDistanceCm = snap.hasValue ? rec.rawMm / 10.0f : 0.0f;
  snap.waterLevelCm = (rec.levelMm != TF1_NO_VALUE) ? rec.levelMm / 10.0f : 0.0f;
  strncpy(snap.err, rec.err, sizeof(snap.err) - 1);
  strncpy(snap.source, source, sizeof(snap.source) - 1);
  snap.sampleEpoch = rec.timestamp;
  snap.sampleSeq = ++seq;
  snap.spreadCm = reading.spreadCm;
  snap.framesSeen = reading.framesSeen;
  snap.framesBlind = reading.framesBlind;
  snap.framesGood = reading.framesGood;
  snap.blindOverridden = reading.blindOverridden;
  webServerMgr.updateTelemetry(snap);
}

static void printRecord(const char *tag, const LogRecord &rec) {
  if (rec.rawMm != TF1_NO_VALUE) {
    Serial.printf("[%s] ts=%lu jarak=%ld mm TMA=%ld mm err=%s\n", tag, (unsigned long)rec.timestamp,
      (long)rec.rawMm, (long)rec.levelMm, rec.err);
  } else {
    Serial.printf("[%s] ts=%lu sensor gagal (err=%s)\n", tag, (unsigned long)rec.timestamp, rec.err);
  }
}

static void writeRecordToSd(const LogRecord &rec) {
  DeviceSettings &s = webServerMgr.getSettings();
  const int32_t hMm = (int32_t)lroundf(s.sensorHeightCm * 10.0f);
  // Nilai kembalian WAJIB diperiksa: sampel yang gagal ditulis harus terlihat.
  if (!sdLogger.appendRecord(rec, webServerMgr.getEffectiveDeviceId().c_str(), hMm)) {
    Serial.printf("[SD GAGAL] Record ts=%lu TIDAK tersimpan (status: %s, total gagal: %lu)\n",
      (unsigned long)rec.timestamp, sdLogger.getSdStatus(), (unsigned long)sdLogger.getWriteFailCount());
  }
}

static void noteNetFail(int rc) {
  // rc 0 saat tidak tersambung = connect belum sempat dicoba / timeout tunggu
  rtcWake.netLastRc = (int16_t)(rc != 0 ? rc : -4);
  if (rtcWake.netFailWakes < 0xFFFF) rtcWake.netFailWakes++;
}

// Diagnostik: wajib saat boot bukan wake deep sleep (force), saat sd_status /
// sensor_error berubah, saat jaringan pulih setelah gagal, atau bila
// >= DIAG_MAX_AGE_SEC sejak kirim terakhir.
static void maybePublishDiagnostics(bool force, const char *sensorErr) {
  const char *sd = sdLogger.getSdStatus();
  const char *err = sensorErr ? sensorErr : "0";
  bool due = force || rtcDiagMagic != DIAG_STATE_MAGIC ||
             strcmp(rtcDiagSdStatus, sd) != 0 || strcmp(rtcDiagSensorErr, err) != 0 ||
             rtcWake.netFailWakes > 0 || rtcDiagElapsedSec >= DIAG_MAX_AGE_SEC;
  if (!due) return;
  if (mqttMgr.publishDiagnostics(bootStats, sdLogger.getPendingEstimate(), err, rtcWake)) {
    rtcWake.netFailWakes = 0;
    rtcWake.netLastRc = 0;
    rtcWake.awakeMaxMs = rtcWake.awakeMs;
    strncpy(rtcDiagSdStatus, sd, sizeof(rtcDiagSdStatus) - 1);
    rtcDiagSdStatus[sizeof(rtcDiagSdStatus) - 1] = '\0';
    strncpy(rtcDiagSensorErr, err, sizeof(rtcDiagSensorErr) - 1);
    rtcDiagSensorErr[sizeof(rtcDiagSensorErr) - 1] = '\0';
    rtcDiagElapsedSec = 0;
    rtcDiagMagic = DIAG_STATE_MAGIC;
  }
}

// Perintah `restart` dari server: ack sudah dipublish di handler perintah,
// beri waktu agar benar-benar terkirim, simpan kursor, baru restart.
static void doRemoteRestart() {
  Serial.println("[CMD] Restart atas perintah server...");
  mqttMgr.loopFor(300);
  sdLogger.persistSyncState();
  sensor.powerOff();
  Serial.flush();
  delay(100);
  ESP.restart();
}

// Mode uji inline dari siklus bangun (tanpa ESP.restart, tanpa web server):
// sensor tetap ON, baca tiap 1 dtk, publish `data` source test, TANPA tulis
// SD dan TANPA tunggu ack, sambil memproses `cmd`.
// Terapkan permintaan daya sensor (tombol web lokal / dashboard / serial).
// HANYA dipanggil dari task yang membaca sensor: tombol cuma mengubah flag,
// karena powerOn/powerOff memanggil end()/begin() UART - bila dijalankan dari
// task lain (core lain) di tengah readFastSample(), driver UART rusak dan
// pembacaan berikutnya timeout (TO) beruntun.
// keepOn = true (mode uji 1 Hz): sensor dibiarkan menyala. keepOn = false
// (pembacaan berinterval): sensor hanya menyala saat membaca, sama seperti
// siklus deep sleep, jadi di sela pembacaan tidak dinyalakan di sini.
static void applySensorPower(bool keepOn) {
  if (webServerMgr.isSensorHeldOff()) {
    if (sensor.isPowered()) {
      sensor.powerOff();
      Serial.println("[SENSOR] Daya OFF (permintaan manual)");
    }
    return;
  }
  if (keepOn && !sensor.isPowered()) sensor.powerOn();
}

// Mode uji: satu bacaan per detik dengan sensor menyala terus.
static A16Reading readTestSample() {
  applySensorPower(true);
  sensor.setMinGoodFrames(webServerMgr.getSettings().minGoodFrames);
  return sensor.readFastSample();
}

static void runInlineTestMode() {
  Serial.printf("[TEST MODE] Mulai stream 1 detik (%d dtk) dari perintah server.\n",
    webServerMgr.getRemainingTestSec());
  applySensorPower(true);
  unsigned long nextMs = millis();
  while (webServerMgr.isTestModeActive() && !mqttMgr.isRestartRequested()) {
    mqttMgr.loop();
    feedWatchdog();
    if ((long)(millis() - nextMs) >= 0) {
      // Tidak mengejar ketertinggalan: dua bacaan beruntun di detik yang sama
      // hanya menguras buffer UART dan menghasilkan TO palsu.
      nextMs = millis() + 1000;
      LogRecord rec = makeRecord(readTestSample(), false);
      mqttMgr.publishData(rec, true);
      printRecord("UJI", rec);
    }
    delay(10);
  }
  sensor.powerOff();
  // Berakhir karena waktu habis -> laporkan kembali ke mode normal. Bila
  // dihentikan `set_mode normal`, ack sudah dikirim oleh handler perintah.
  if (webServerMgr.consumeTestExpired()) {
    mqttMgr.publishCmdAck(webServerMgr.getTestCmdId(), "applied");
  }
  mqttMgr.loopFor(POST_ACK_LOOP_MS);
  Serial.println("[TEST MODE] Selesai.");
}

// ==========================================
// FREERTOS TASK 1: SAMPLING (CORE 1) - MODE PORTAL
// ==========================================
void samplingTask(void *pvParameters) {
  TickType_t lastWakeTime = xTaskGetTickCount();

  while (true) {
    const bool inTestMode = webServerMgr.isTestModeActive();
    const uint32_t intervalSec = webServerMgr.getSettings().samplingIntervalSec;
    readingCount++;

    A16Reading reading;
    if (inTestMode) {
      reading = readTestSample();
    } else {
      // Sama seperti siklus lapangan: ON -> baca -> OFF. Versi sebelumnya
      // membiarkan sensor menyala terus di mode portal, sehingga A16 bisa
      // tertahan di zona buta setelah penghalang diangkat.
      Serial.printf("\n[SIKLUS #%d] Sampling sensor (interval %lu dtk)...\n",
        readingCount, (unsigned long)intervalSec);
      applySensorPower(false);
      const bool manualOff = webServerMgr.isSensorHeldOff();
      if (!manualOff) sensor.powerOn();
      reading = sensor.readFilteredDistance(9);
      if (!manualOff) sensor.powerOff();
    }
    LogRecord rec = makeRecord(reading, !inTestMode);

    if (inTestMode) {
      // Mode uji: tanpa tulis SD, tanpa tunggu ack
      mqttMgr.publishData(rec, true);
      printRecord("UJI", rec);
    } else {
      if (reading.isBlindSpot) {
        Serial.println("[PERINGATAN AWLR] Blind Spot! Muka air <= 50 cm dari sensor (potensi luapan).");
        mqttMgr.publishAlert("BLIND_SPOT", "CRITICAL", "Muka air terdeteksi masuk ke zona buta (<= 50 cm). Sensor hampir terendam!");
      }
      writeRecordToSd(rec);
      // Di mode portal ack server tidak ditunggu; record ini ikut terkirim
      // sebagai backlog pada siklus bangun berikutnya (server idempoten).
      mqttMgr.publishData(rec, false);
      printRecord("SIKLUS", rec);
    }
    updateWebSnapshot(rec, inTestMode ? "test" : "live", reading);

    if (inTestMode) {
      vTaskDelayUntil(&lastWakeTime, pdMS_TO_TICKS(1000));
    } else {
      // Tunggu batas interval berikutnya; dipotong 200 ms agar mode uji
      // yang diaktifkan di tengah jeda langsung berjalan.
      int secUntilNext = intervalSec;
      if (isSystemTimeValid()) {
        time_t curNow = time(nullptr);
        time_t nextAligned = ((curNow / intervalSec) + 1) * intervalSec;
        secUntilNext = (int)(nextAligned - curNow);
        if (secUntilNext <= 0 || secUntilNext > (int)intervalSec) secUntilNext = intervalSec;
      }
      int waitMs = secUntilNext * 1000;
      while (waitMs > 0 && !webServerMgr.isTestModeActive()) {
        int chunk = (waitMs > 200) ? 200 : waitMs;
        vTaskDelay(pdMS_TO_TICKS(chunk));
        applySensorPower(webServerMgr.isTestModeActive());  // Tombol daya langsung terasa
        waitMs -= chunk;
      }
      lastWakeTime = xTaskGetTickCount();
    }
  }
}

// ==========================================
// FREERTOS TASK 2: HEALTH & NETWORK MONITOR (CORE 0) - MODE PORTAL
// ==========================================
void healthTask(void *pvParameters) {
  esp_task_wdt_add(NULL);
  unsigned long lastWdtFeedMs = 0;
  bool portalDiagSent = false;

  while (true) {
    unsigned long now = millis();

    if (now - lastWdtFeedMs >= 1000) {
      feedWatchdog();
      lastWdtFeedMs = now;
    }

    // MQTT network loop (memproses ack & cmd)
    mqttMgr.loop();

    // Terapkan ulang konfigurasi broker bila diubah lewat portal /settings
    if (webServerMgr.consumeMqttConfigDirty()) {
      mqttMgr.reconfigure();
    }

    // Web Server background & DNS
    webServerMgr.loop();

    // Mode uji dari perintah server habis waktunya -> laporkan mode normal
    if (webServerMgr.consumeTestExpired() && webServerMgr.getTestCmdId()[0]) {
      mqttMgr.publishCmdAck(webServerMgr.getTestCmdId(), "applied");
    }

    if (mqttMgr.isRestartRequested()) {
      doRemoteRestart();
    }

    // Evaluasi kesehatan periodik (setiap 30 detik)
    if (now - lastHealthPollMs >= 30000) {
      lastHealthPollMs = now;
      if (sensor.getConsecutiveFailures() >= 5) {
        mqttMgr.publishAlert(
          "SENSOR_DISCONNECTED", "CRITICAL",
          "Sensor A16 tidak merespons 5 siklus berturut-turut. Periksa koneksi kabel TX/RX dan power sensor."
        );
      }
      if (esp_get_free_heap_size() < 20480) {
        mqttMgr.publishAlert("HEAP_LOW", "WARNING", "Sisa heap memory ESP32 rendah (<20KB).");
      }
    }

    if (webServerMgr.isSleepRequested()) {
      enterDeepSleep();
    }

    // Diagnostik: boot portal bukan wake deep sleep -> kirim segera setelah
    // MQTT tersambung, lalu berkala selama portal masih hidup.
    if (mqttMgr.isConnected() &&
        (!portalDiagSent || now - lastHourlyDiagMs > DIAGNOSTICS_MS)) {
      maybePublishDiagnostics(true, nullptr);
      portalDiagSent = true;
      lastHourlyDiagMs = now;
    }

    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

// ==========================================
// DEEP SLEEP & DUTY CYCLE ROUTINES
// ==========================================
void enterDeepSleep() {
  static bool sleepInProgress = false;
  if (sleepInProgress) return;

  // PENTING: validasi dilakukan SEBELUM memasang latch. Versi lama memasang
  // latch lebih dulu lalu `return` dari cabang mode uji tanpa meresetnya,
  // sehingga enterDeepSleep() menjadi no-op PERMANEN dan baterai terkuras.
  if (webServerMgr.isTestModeActive()) {
    Serial.println("[SLEEP DITOLAK] Mode uji sedang aktif. Deep sleep ditunda.");
    return;
  }

  sleepInProgress = true;
  feedWatchdog();
  const uint32_t intervalSec = webServerMgr.getSettings().samplingIntervalSec;

  Serial.printf("\n[SLEEP] Deep Sleep selama %lu detik (%lu menit)...\n",
    (unsigned long)intervalSec, (unsigned long)(intervalSec / 60));
  Serial.println("   (Tekan tombol BOOT pada GPIO 0 atau reset untuk membuka kembali Web Portal)");
  Serial.flush();

  // Matikan daya sensor A16 dan kunci pin power LOW selama Deep Sleep (idempoten).
  sensor.powerOff();

  sdLogger.persistSyncState();
  saveWifiCache();  // Jalur portal: koneksi STA yang sedang hidup jadi cache koneksi cepat
  if (rtcDiagMagic == DIAG_STATE_MAGIC) {
    rtcDiagElapsedSec += intervalSec + millis() / 1000;
  }

  // Lepaskan bus SPI MicroSD & isolasi pinnya. No-op kecuali
  // ENABLE_SD_POWERDOWN_ON_SLEEP di config.h di-set true.
  sdLogger.prepareForDeepSleep();

  if (webServerMgr.isApActive()) {
    webServerMgr.stopSoftAP();
  }
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  esp_wifi_stop();

  esp_sleep_enable_timer_wakeup((uint64_t)intervalSec * 1000000ULL);
  esp_sleep_enable_ext0_wakeup((gpio_num_t)PIN_BOOT_BTN, 0); // Active LOW on GPIO 0

  esp_deep_sleep_start();
}

void executeScheduledSamplingCycle() {
  persistentReadingCount++;
  DeviceSettings &s = webServerMgr.getSettings();

  Serial.printf("\n==================================================\n");
  Serial.printf("[DUTY CYCLE #%d] Bangun dari Deep Sleep (Interval: %lu dtk)\n",
    persistentReadingCount, (unsigned long)s.samplingIntervalSec);
  Serial.printf("==================================================\n");

  feedWatchdog();
  sdLogger.begin();

  // 1-2. Jaringan & waktu, SEBELUM sensor dinyalakan: sensor hanya bertenaga
  // ~2 detik, timestamp memakai jam yang sudah dikoreksi NTP, dan puncak arus
  // asosiasi radio tidak bertumpuk dengan arus sensor. Kegagalan WiFi TIDAK
  // menghalangi pembacaan - record tetap dicatat offline ke MicroSD.
  bool wifiUp = (strlen(s.wifiSsid) > 0) && connectWifi(s);
  if (wifiUp) {
    // Non-blocking setiap bangun; tunggu HANYA bila jam belum valid.
    configTime(7 * 3600, 0, "pool.ntp.org", "time.google.com");
    if (!isSystemTimeValid()) {
      unsigned long ntpStart = millis();
      while (!isSystemTimeValid() && millis() - ntpStart < NTP_WAIT_MS) {
        delay(50);
        feedWatchdog();
      }
      Serial.printf("[NTP] Jam %s\n", isSystemTimeValid() ? "tersinkron" : "belum sinkron (record ts 0)");
    }
  }

  // 3. Sensor ON -> baca (median 9) -> sensor OFF
  sensor.powerOn();
  A16Reading reading = sensor.readFilteredDistance(9);
  sensor.powerOff();

  // 4. Record -> satu baris TF1. Backlog dihitung SEBELUM record ini ditulis.
  LogRecord rec = makeRecord(reading, true);
  const bool hadBacklog = sdLogger.hasBacklog();
  writeRecordToSd(rec);
  printRecord("SIKLUS", rec);

  // 5-9. MQTT: backlog -> live -> perintah -> (mode uji) -> diagnostik
  if (wifiUp) {
    mqttMgr.begin();
    unsigned long mqttStart = millis();
    while (!mqttMgr.isConnected() && millis() - mqttStart < MQTT_CONNECT_WAIT_MS) {
      mqttMgr.loop();
      delay(100);
      feedWatchdog();
    }

    if (mqttMgr.isConnected()) {
      mqttMgr.runSyncCycle(rec, hadBacklog);
      if (mqttMgr.isRestartRequested()) doRemoteRestart();

      if (webServerMgr.isTestModeActive()) {
        runInlineTestMode();
        if (mqttMgr.isRestartRequested()) doRemoteRestart();
      }

      maybePublishDiagnostics(bootStats.reasonStr != "DEEPSLEEP_WAKE", rec.err);
      mqttMgr.loopFor(50);  // Beri kesempatan paket terakhir keluar sebelum radio mati
    } else {
      noteNetFail(mqttMgr.getLastConnectRc());
      Serial.printf("[MQTT] Broker tidak terjangkau (rc=%d). Record menunggu sebagai backlog.\n",
        mqttMgr.getLastConnectRc());
    }
  } else if (strlen(s.wifiSsid) > 0) {
    noteNetFail(NET_RC_WIFI_FAIL);
  }

  // Lama menyala bangun ini (boot -> tidur), dilaporkan di diagnostik berikutnya
  rtcWake.awakeMs = millis();
  if (rtcWake.awakeMs > rtcWake.awakeMaxMs) rtcWake.awakeMaxMs = rtcWake.awakeMs;
  enterDeepSleep();
}

// ==========================================
// SETUP & INITIALIZATION
// ==========================================
void setup() {
  Serial.begin(115200);
  delay(500);

  // 0. Konfigurasi Timezone WIB (UTC+7)
  setenv("TZ", "WIB-7", 1);
  tzset();

  // 1. Inisialisasi Watchdog & Analisis Boot Reason
  bootStats = handleBootReason();
  initWatchdog();

  // Inisialisasi NVS Flash (Self-healing bila partition corrupt / full)
  esp_err_t nvs_err = nvs_flash_init();
  if (nvs_err == ESP_ERR_NVS_NO_FREE_PAGES || nvs_err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    ESP_ERROR_CHECK(nvs_flash_erase());
    nvs_flash_init();
  }

  // Jika tombol BOOT (GPIO 0) ditahan saat menyalakan alat (Cold boot/Power-on):
  // Bersihkan seluruh NVS (Factory Reset Clean State)
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);
  if (digitalRead(PIN_BOOT_BTN) == LOW) {
    Serial.println("\n[NVS CLEAN DETECTED] Tombol BOOT ditahan saat startup!");
    Serial.println("   Membersihkan seluruh NVS & Serial Number...");
    nvs_flash_erase();
    nvs_flash_init();
    Serial.println("   NVS Bersih total. Masuk ke Setup Mode murni.\n");
    delay(500);
  }

  // 2. Load settings NVS awal + kursor sinkronisasi (RTC, atau NVS setelah cold boot)
  webServerMgr.loadSettings();
  sdLogger.loadSyncState();

  // 3. Evaluasi penyebab bangun (Wake Reason)
  esp_sleep_wakeup_cause_t wakeup_reason = esp_sleep_get_wakeup_cause();

  // Jika bangun murni karena timer Deep Sleep DAN tombol BOOT tidak sedang ditahan:
  if (wakeup_reason == ESP_SLEEP_WAKEUP_TIMER && digitalRead(PIN_BOOT_BTN) == HIGH) {
    executeScheduledSamplingCycle();
    return; // Tidak pernah tercapai karena langsung deep sleep di dalam fungsi
  }

  // Jika sampai sini: Mode Captive Portal Aktif (Cold Boot / Reset / Tombol BOOT ditekan)
  Serial.println("==================================================");
  Serial.println("" SYSTEM_NAME);
  Serial.println("" COMPANY_NAME);
  Serial.println("[MODE PORTAL AKTIF] Membuka Captive Portal selama 3 Menit (Window Period)...");
  Serial.println("==================================================");

  sdLogger.begin();
  if (bootStats.isCrashReset) {
    sdLogger.logCrash(bootStats.reasonStr, "Watchdog/Brownout reset detected at startup");
  }
  sensor.begin();

  webServerMgr.begin(&sdLogger);
  mqttMgr.begin();

  xTaskCreatePinnedToCore(
    samplingTask,
    "SamplingTask",
    8192,
    NULL,
    2,
    NULL,
    1 // Pin to Core 1 (Sensor & Sampling)
  );

  xTaskCreatePinnedToCore(
    healthTask,
    "HealthTask",
    8192,
    NULL,
    1,
    NULL,
    0 // Pin to Core 0 (Network & WDT)
  );

  Serial.printf("[SYSTEM] TerraFlow AWLR running for Device '%s' with Multi-Device Unified Firmware.\n",
    webServerMgr.getEffectiveDeviceId().c_str());
  Serial.println("[TIPS] Tekan 't' di Serial Monitor untuk mode uji 1 detik (60 dtk), '?' untuk bantuan.");
}

void loop() {
  feedWatchdog();

  // Monitor perintah serial interaktif (seperti tools/sensor_test.cpp)
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == 't' || c == 'T') {
      Serial.println("\n[SERIAL CMD] Mode uji 1 detik selama 60 detik...");
      webServerMgr.startTestMode(TEST_DURATION_DEFAULT_SEC, "");
      webServerMgr.extendPortalWindow();
    } else if (c == 'q' || c == 'Q') {
      Serial.println("\n[SERIAL CMD] Menghentikan mode uji...");
      webServerMgr.stopTestMode("serial");
    } else if (c == '1' || c == 'p' || c == 'P') {
      webServerMgr.setSensorHeldOff(false);  // Diterapkan task sampling
      Serial.println("\n[SERIAL CMD] Sakelar Daya Sensor: ON (Aktif)");
    } else if (c == '0' || c == 'o' || c == 'O') {
      webServerMgr.setSensorHeldOff(true);
      Serial.println("\n[SERIAL CMD] Sakelar Daya Sensor: OFF (Mati)");
    } else if (c == '?' || c == 'h' || c == 'H') {
      Serial.println("\n--- BANTUAN PERINTAH SERIAL TERRAFLOW ---");
      Serial.println("  't'     : Mulai mode uji 1 detik (60 dtk)");
      Serial.println("  'q'     : Hentikan mode uji");
      Serial.println("  '1'/'p' : Nyalakan daya sensor manual (GPIO 9 HIGH)");
      Serial.println("  '0'/'o' : Matikan daya sensor manual (GPIO 9 LOW)");
      Serial.println("----------------------------------------");
    }
  }

  if (webServerMgr.isSleepRequested()) {
    enterDeepSleep();
  }
  vTaskDelay(pdMS_TO_TICKS(50));
}
