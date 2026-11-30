#ifndef WEB_SERVER_MGR_H
#define WEB_SERVER_MGR_H

#include <Arduino.h>
#include <WiFi.h>
#include <DNSServer.h>
#include <ESPAsyncWebServer.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include "config.h"
#include "sdcard_logger.h"

// Struct for complete device configuration persisted in NVS
struct DeviceSettings {
  char deviceId[33];
  char deviceName[65];
  char wifiSsid[33];
  char wifiPass[65];
  char mqttBroker[65];
  uint16_t mqttPort;
  char mqttUser[33];
  char mqttPass[65];
  float sensorHeightCm;
  float offsetCm;
  float slope;
  uint32_t samplingIntervalSec;
  uint8_t minGoodFrames;  // Mode uji: frame normal minimal per detik agar blind spot diabaikan
  char passHash[65];
  bool isProvisioned;
};

// Pembacaan sensor terakhir untuk halaman Lapangan. Status WiFi/MQTT/SD
// tidak disalin ke sini - /api/status membacanya langsung saat diminta.
struct TelemetrySnapshot {
  bool hasValue;        // false = sensor gagal (lihat err)
  float rawDistanceCm;
  float waterLevelCm;
  char err[3];          // Kode TF1: "0", "NE", "TO", "CK", "OR", "ER"
  char source[12];      // "standby", "live", "test"
  uint32_t sampleEpoch; // 0 = jam belum sinkron
  uint32_t sampleSeq;   // Naik tiap pembacaan; JS memakai ini agar sampel tidak dobel
  float spreadCm;
  uint8_t framesSeen, framesBlind, framesGood;  // Mode uji: isi frame detik ini
  bool blindOverridden;
};

class WebServerManager {
public:
  WebServerManager();
  void begin(SdCardLogger *logger);
  void loop();

  // Thread-safe telemetry updates
  void updateTelemetry(const TelemetrySnapshot &snapshot);
  TelemetrySnapshot getTelemetry();

  // Settings & Calibration accessors
  DeviceSettings& getSettings() { return settings; }
  void updateCalibration(float height, float offset, float slope);
  // Dibatasi SAMPLING_INTERVAL_MIN_SEC..MAX_SEC. Menulis NVS hanya bila berubah.
  void setSamplingInterval(uint32_t sec);

  void loadSettings();
  void saveSettings();
  void factoryReset();
  bool isProvisioned() const { return settings.isProvisioned; }
  String getEffectiveDeviceId();
  String getSoftApSsid();

  // Kontrol SoftAP & Mode Tidur
  void startSoftAP();
  void stopSoftAP();
  bool isApActive() const { return apActive; }
  bool isSleepRequested() const { return sleepRequested; }
  void requestSleep() { sleepRequested = true; }
  int getRemainingPortalSec();
  void extendPortalWindow(uint32_t seconds = PORTAL_WINDOW_SEC);
  bool isPortalWindowActive() const { return portalWindowActive; }

  // Daya sensor manual (troubleshooting): bila dimatikan dari web lokal,
  // dashboard, atau serial, sensor TETAP mati sampai dinyalakan lagi atau
  // perangkat tidur (flag di RAM biasa, hilang saat deep sleep).
  void setSensorHeldOff(bool off) { sensorHeldOff = off; }
  bool isSensorHeldOff() const { return sensorHeldOff; }

  // ------------------------------------------------------------
  //  Mode uji: stream 1 detik tanpa tulis SD, tanpa tunggu ack
  // ------------------------------------------------------------
  //  `cmdId` = id perintah MQTT pemicu ("" bila dari tombol web / serial),
  //  dipakai untuk cmd/ack saat mode uji berakhir karena waktunya habis.
  void startTestMode(uint32_t durationSec, const char *cmdId);
  // why: "web" / "server" / "serial" / "sleep" - ditampilkan di portal.
  void stopTestMode(const char *why);
  // Uji dimulai dari web lokal / Serial (bukan perintah server).
  bool isLocalTest() { return isTestModeActive() && testCmdId[0] == 0; }
  const char *getTestEndReason() const { return testEndWhy; }
  uint8_t getBlindLevel() const { return settings.minGoodFrames; }
  void setBlindLevel(uint8_t level);
  bool isTestModeActive();
  // True SEKALI ketika mode uji berakhir karena waktunya habis (bukan dihentikan).
  bool consumeTestExpired();
  int getRemainingTestSec();
  uint32_t getTestUntilEpoch();  // 0 bila tidak aktif / jam belum sinkron
  const char *getTestCmdId() const { return testCmdId; }

  // Dipanggil true bila pengaturan broker MQTT berubah lewat portal.
  // Main loop mengambil flag ini lalu meminta MqttManager menerapkan
  // ulang konfigurasi, sehingga tidak perlu restart perangkat.
  bool consumeMqttConfigDirty() {
    bool v = mqttConfigDirty;
    mqttConfigDirty = false;
    return v;
  }

private:
  DNSServer dnsServer;
  AsyncWebServer server;
  Preferences prefs;
  DeviceSettings settings;
  TelemetrySnapshot telemetry;
  portMUX_TYPE telemetryMux;
  SdCardLogger *sdLoggerRef;

  char sessionToken[65];
  unsigned long sessionStart;
  bool apActive;
  unsigned long lastStaRetryMs;
  bool ntpConfigured;
  bool mqttConfigDirty;

  bool sleepRequested;
  unsigned long portalStartMs;
  bool portalWindowActive;

  // Mode uji. Batas waktu memakai millis() agar tetap benar walau jam
  // belum sinkron; epoch-nya (RTC memory) dipakai untuk laporan test_until.
  bool testModeActive;
  bool testExpired;
  unsigned long testEndMs;
  char testCmdId[17];
  const char *testEndWhy = "";
  volatile bool sensorHeldOff = false;

  void setupRoutes();
  bool isSessionValid(AsyncWebServerRequest *req);
  void generateSession();
  void clearSession();
  void loadSession();
  void saveSession();
  static void sha256Hex(const char *input, char *output);
  void syncNtp();
};

extern WebServerManager webServerMgr;

#endif // WEB_SERVER_MGR_H
