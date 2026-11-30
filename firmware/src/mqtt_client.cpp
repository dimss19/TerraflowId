#include "mqtt_client.h"
#include "config.h"
#include "sensor_a16.h"
#include "timekeeping.h"
#include <esp_task_wdt.h>

// ============================================================================
//  ID perintah yang sudah diproses (RTC memory, bertahan melewati deep sleep)
// ============================================================================
//  Server mengirim ulang perintah setiap bangun sampai cmd/ack diterima, dan
//  QoS 1 bisa mengirim duplikat. ID yang sudah diproses TIDAK dieksekusi lagi
//  (penting untuk restart/calibrate/resend), tetapi tetap di-ack dengan
//  status yang sama seperti sebelumnya.
#define CMD_ID_RING   4
#define CMD_ID_MAXLEN 17
RTC_DATA_ATTR static char rtcDoneIds[CMD_ID_RING][CMD_ID_MAXLEN] = {};
RTC_DATA_ATTR static char rtcDoneStatus[CMD_ID_RING][9] = {};
RTC_DATA_ATTR static uint8_t rtcDoneNext = 0;

static int findDoneCmd(const char *id) {
  for (int i = 0; i < CMD_ID_RING; i++) {
    if (rtcDoneIds[i][0] && strcmp(rtcDoneIds[i], id) == 0) return i;
  }
  return -1;
}

static void rememberCmd(const char *id, const char *status) {
  uint8_t slot = rtcDoneNext % CMD_ID_RING;
  strncpy(rtcDoneIds[slot], id, CMD_ID_MAXLEN - 1);
  rtcDoneIds[slot][CMD_ID_MAXLEN - 1] = '\0';
  strncpy(rtcDoneStatus[slot], status, sizeof(rtcDoneStatus[slot]) - 1);
  rtcDoneStatus[slot][sizeof(rtcDoneStatus[slot]) - 1] = '\0';
  rtcDoneNext = (uint8_t)((slot + 1) % CMD_ID_RING);
}

// mm (int) -> cm satu desimal, atau null untuk kolom kosong TF1
static void setCm(JsonVariant dst, int32_t mm) {
  if (mm == TF1_NO_VALUE) {
    dst.set(nullptr);
    return;
  }
  char buf[16];
  snprintf(buf, sizeof(buf), "%.1f", mm / 10.0);
  dst.set(serialized(String(buf)));
}

static void setSensorError(JsonVariant dst, const char *err) {
  if (err[0] == '\0' || strcmp(err, "0") == 0) dst.set(nullptr);
  else dst.set(err);
}

MqttManager::MqttManager()
  : client(wifiClient), lastReconnectAttempt(0), clientMux(NULL),
    ackArrived(false), ackUpto(0), ackOk(false),
    restartRequested(false), syncRewound(false) {}

String MqttManager::getTopic(const char *subtopic) {
  String devId = webServerMgr.getEffectiveDeviceId();
  return "terraflow/" + devId + "/" + subtopic;
}

bool MqttManager::lock(uint32_t waitMs) {
  if (!clientMux) return true;
  return xSemaphoreTakeRecursive(clientMux, pdMS_TO_TICKS(waitMs)) == pdTRUE;
}

void MqttManager::unlock() {
  if (clientMux) xSemaphoreGiveRecursive(clientMux);
}

CalibrationData MqttManager::getCalibration() const {
  DeviceSettings &s = webServerMgr.getSettings();
  CalibrationData calib;
  calib.sensorHeightCm = s.sensorHeightCm;
  calib.offsetCm = s.offsetCm;
  calib.slope = s.slope;
  return calib;
}

void MqttManager::begin() {
  if (!clientMux) {
    clientMux = xSemaphoreCreateRecursiveMutex();
  }
  DeviceSettings &s = webServerMgr.getSettings();
  wifiClient.setTimeout(10000); // 10.000 ms (Stream::setTimeout menggunakan milidetik)
  client.setServer(s.mqttBroker, s.mqttPort);
  // 20 record backlog x ~95 byte + topik + header melewati 2048 byte
  client.setBufferSize(3072);
  client.setSocketTimeout(10); // 10 detik (PubSubClient::setSocketTimeout menggunakan detik)

  client.setCallback([this](char *topic, byte *payload, unsigned int length) {
    this->handleMessage(topic, payload, length);
  });
  Serial.printf("[MQTT] Initialized for Broker: %s:%d (Device ID: %s)\n",
    s.mqttBroker, s.mqttPort, webServerMgr.getEffectiveDeviceId().c_str());

  if (!hasCredentials()) {
    Serial.println("[MQTT] ==========================================================");
    Serial.println("[MQTT] PERINGATAN: kredensial broker MQTT KOSONG!");
    Serial.println("[MQTT] Broker TerraFlow mewajibkan username/password, jadi");
    Serial.println("[MQTT] koneksi AKAN DITOLAK. Perbaiki salah satu:");
    Serial.println("[MQTT]   1) firmware/src/config_secrets.h  (lalu build ulang)");
    Serial.println("[MQTT]   2) portal perangkat /settings -> mq_user & mq_pass");
    Serial.println("[MQTT] ==========================================================");
  }
}

bool MqttManager::hasCredentials() const {
  const DeviceSettings &s = webServerMgr.getSettings();
  return strlen(s.mqttUser) > 0 && strlen(s.mqttPass) > 0;
}

void MqttManager::reconfigure() {
  Serial.println("[MQTT] Menerapkan ulang konfigurasi broker (dari portal /settings)...");
  if (!lock(5000)) return;
  client.disconnect();
  begin();     // setServer() + setCallback() dengan nilai terbaru
  reconnect(); // langsung coba sambung, tanpa perlu restart perangkat
  unlock();
}

void MqttManager::loop() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (!lock(500)) return;
  if (!client.connected()) {
    unsigned long now = millis();
    if (lastReconnectAttempt == 0 || now - lastReconnectAttempt > 5000) {
      lastReconnectAttempt = (now == 0) ? 1 : now;
      reconnect();
    }
  } else {
    client.loop();
  }
  unlock();
}

void MqttManager::loopFor(uint32_t ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    loop();
    delay(10);
    feedWatchdog();
  }
}

bool MqttManager::isConnected() {
  return WiFi.status() == WL_CONNECTED && client.connected();
}

void MqttManager::reconnect() {
  if (client.connected()) return;

  DeviceSettings &s = webServerMgr.getSettings();
  String devId = webServerMgr.getEffectiveDeviceId();
  String clientId = String("ESP32S3_") + devId + "_" + String(random(0xffff), HEX);

  // LWT status topic
  String willTopic = getTopic("status");
  String willPayload = "{\"device_id\":\"" + devId + "\",\"status\":\"offline\"}";

  Serial.printf("[MQTT] Connecting as '%s' to %s:%d...\n", clientId.c_str(), s.mqttBroker, s.mqttPort);

  esp_task_wdt_reset();
  const char *u = (s.mqttUser[0] != '\0') ? s.mqttUser : nullptr;
  const char *p = (s.mqttPass[0] != '\0') ? s.mqttPass : nullptr;

  // Clean session (default PubSubClient): perintah tidak bergantung pada
  // sesi tersimpan di broker, lihat catatan kelas di mqtt_client.h.
  bool ok = client.connect(clientId.c_str(), u, p, willTopic.c_str(), 1, false, willPayload.c_str());
  esp_task_wdt_reset();
  lastConnectRc = ok ? 0 : client.state();

  if (ok) {
    Serial.println("[MQTT] Connected to broker successfully!");

    String onlinePayload = "{\"device_id\":\"" + devId + "\",\"status\":\"online\"}";
    client.publish(willTopic.c_str(), onlinePayload.c_str(), true);

    client.subscribe(getTopic("ack").c_str(), 1);
    client.subscribe(getTopic("cmd").c_str(), 1);
    Serial.printf("[MQTT] Subscribed ack & cmd (QoS 1) untuk '%s'\n", devId.c_str());
  } else {
    Serial.printf("[MQTT ERROR] Connect failed, rc=%d\n", client.state());
  }
}

bool MqttManager::publishRaw(const char *subtopic, const char *payload, bool retained) {
  if (!isConnected()) return false;
  if (!lock()) return false;
  bool ok = client.publish(getTopic(subtopic).c_str(), payload, retained);
  unlock();
  return ok;
}

void MqttManager::handleMessage(char *topic, byte *payload, unsigned int length) {
  char msg[length + 1];
  memcpy(msg, payload, length);
  msg[length] = '\0';

  Serial.printf("[MQTT RECV] %s : %s\n", topic, msg);

  JsonDocument doc;
  if (deserializeJson(doc, msg)) return;

  String topicStr(topic);
  if (topicStr == getTopic("ack")) {
    ackUpto = doc["upto"] | 0UL;
    ackOk = doc["ok"] | false;
    ackArrived = true;
    return;
  }
  if (topicStr == getTopic("cmd")) {
    handleCommand(doc);
  }
}

// ------------------------------------------------------------
//  Perintah server: {"id","type","exp", ...}
// ------------------------------------------------------------
void MqttManager::handleCommand(JsonDocument &doc) {
  const char *id = doc["id"] | "";
  const char *type = doc["type"] | "";
  uint32_t exp = doc["exp"] | 0UL;

  if (id[0] == '\0' || strlen(id) >= CMD_ID_MAXLEN) {
    Serial.println("[CMD] Perintah tanpa id yang sah - diabaikan.");
    return;
  }

  int done = findDoneCmd(id);
  if (done >= 0) {
    // Sudah pernah diproses: jangan eksekusi ulang, cukup ack ulang.
    Serial.printf("[CMD] %s (%s) sudah diproses sebelumnya - ack ulang.\n", id, type);
    publishCmdAck(id, rtcDoneStatus[done]);
    return;
  }

  const char *status = "applied";
  const bool timeOk = isSystemTimeValid();
  if (exp > 0 && timeOk && (uint32_t)time(nullptr) > exp) {
    // Jam belum valid -> kedaluwarsa tidak bisa dinilai, perintah dijalankan.
    status = "expired";
  } else if (strcmp(type, "set_mode") == 0) {
    const char *mode = doc["mode"] | "";
    if (strcmp(mode, "normal") == 0) {
      if (doc["interval_sec"].is<uint32_t>()) {
        uint32_t iv = doc["interval_sec"].as<uint32_t>();
        if (iv >= SAMPLING_INTERVAL_MIN_SEC && iv <= SAMPLING_INTERVAL_MAX_SEC) {
          webServerMgr.setSamplingInterval(iv);
        } else {
          status = "error";
        }
      }
      // Uji yang dimulai teknisi dari web lokal tidak dihentikan server
      // (server bisa saja belum tahu uji itu ada); interval tetap diterapkan
      // dan uji berakhir sendiri saat durasinya habis.
      if (strcmp(status, "applied") == 0) {
        if (webServerMgr.isLocalTest()) {
          Serial.println("[CMD] set_mode normal: uji lokal sedang berjalan - dibiarkan sampai selesai.");
        } else {
          webServerMgr.stopTestMode("server");
        }
      }
    } else if (strcmp(mode, "test") == 0) {
      uint32_t dur = doc["duration_sec"] | 0UL;
      if (dur >= TEST_DURATION_MIN_SEC && dur <= TEST_DURATION_MAX_SEC) {
        webServerMgr.startTestMode(dur, id);
        webServerMgr.extendPortalWindow();  // Efektif hanya di mode portal
      } else {
        status = "error";
      }
    } else {
      status = "error";
    }
  } else if (strcmp(type, "restart") == 0) {
    restartRequested = true;  // Dieksekusi pemanggil SETELAH ack terkirim
  } else if (strcmp(type, "calibrate") == 0) {
    DeviceSettings &s = webServerMgr.getSettings();
    float h = doc["sensor_height_cm"].is<float>() ? doc["sensor_height_cm"].as<float>() : s.sensorHeightCm;
    float off = doc["offset_cm"].is<float>() ? doc["offset_cm"].as<float>() : s.offsetCm;
    float sl = doc["slope"].is<float>() ? doc["slope"].as<float>() : s.slope;
    if (h > 0.0f && sl > 0.0f) {
      webServerMgr.updateCalibration(h, off, sl);
      Serial.printf("[CALIBRATION] Dari server: H=%.1f, Offset=%.2f, Slope=%.6f\n", h, off, sl);
    } else {
      status = "error";
    }
  } else if (strcmp(type, "sensor_power") == 0) {
    // Hanya bermakna saat perangkat tetap terjaga (mode uji / portal lapangan);
    // di siklus deep sleep biasa perangkat langsung tidur sehingga ditolak.
    const bool awake = webServerMgr.isTestModeActive() || webServerMgr.isPortalWindowActive();
    if (awake && doc["on"].is<bool>()) {
      const bool on = doc["on"].as<bool>();
      // Hanya flag: daya diubah oleh task pembaca sensor (lihat applySensorPower)
      webServerMgr.setSensorHeldOff(!on);
      Serial.printf("[CMD] Daya sensor diminta: %s\n", on ? "ON" : "OFF");
    } else {
      status = "error";
    }
  } else if (strcmp(type, "resend") == 0) {
    uint32_t from = doc["from"] | 0UL;
    sdLogger.rewindSyncedUpTo(from);
    syncRewound = true;
    Serial.printf("[CMD] Kirim ulang record SD dengan ts > %lu\n", (unsigned long)from);
  } else {
    status = "error";
  }

  Serial.printf("[CMD] %s (%s) -> %s\n", id, type, status);
  rememberCmd(id, status);
  publishCmdAck(id, status);
}

bool MqttManager::publishCmdAck(const char *id, const char *status) {
  const bool test = webServerMgr.isTestModeActive();
  JsonDocument doc;
  doc["id"] = id;
  doc["status"] = status;
  doc["mode"] = test ? "test" : "normal";
  doc["interval_sec"] = webServerMgr.getSettings().samplingIntervalSec;
  doc["test_until"] = test ? webServerMgr.getTestUntilEpoch() : 0;
  char buf[192];
  serializeJson(doc, buf, sizeof(buf));
  return publishRaw("cmd/ack", buf);
}

bool MqttManager::publishData(const LogRecord &record, bool testMode) {
  if (!isConnected()) return false;

  JsonDocument doc;
  doc["timestamp"] = record.timestamp;
  setCm(doc["raw_distance_cm"].to<JsonVariant>(), record.rawMm);
  setCm(doc["water_level_cm"].to<JsonVariant>(), record.levelMm);
  setSensorError(doc["sensor_error"].to<JsonVariant>(), record.err);
  doc["signal_quality"] = WiFi.RSSI();
  // Status MicroSD yang SEBENARNYA, dijamin <= 10 karakter (VARCHAR(10)).
  doc["sd_status"] = sdLogger.getSdStatus();
  doc["source"] = testMode ? "test" : "live";
  // mode & interval_sec WAJIB selalu ada: server membandingkannya dengan
  // desired state untuk memutuskan apakah perlu mengirim `cmd`.
  doc["mode"] = testMode ? "test" : "normal";
  doc["interval_sec"] = webServerMgr.getSettings().samplingIntervalSec;
  doc["fw"] = FIRMWARE_VERSION;

  char buf[384];
  size_t len = serializeJson(doc, buf, sizeof(buf));
  if (len == 0 || len >= sizeof(buf) - 1) {
    Serial.printf("[MQTT PERINGATAN] Payload data terpotong (%u byte)!\n", (unsigned)len);
    return false;
  }
  return publishRaw("data", buf);
}

bool MqttManager::publishBulk(const LogRecord *records, int count, int chunkNo) {
  JsonDocument doc;
  doc["chunk"] = chunkNo;
  JsonArray arr = doc["records"].to<JsonArray>();
  for (int i = 0; i < count; i++) {
    JsonObject o = arr.add<JsonObject>();
    o["timestamp"] = records[i].timestamp;
    setCm(o["raw_distance_cm"].to<JsonVariant>(), records[i].rawMm);
    setCm(o["water_level_cm"].to<JsonVariant>(), records[i].levelMm);
    setSensorError(o["sensor_error"].to<JsonVariant>(), records[i].err);
  }
  String out;
  serializeJson(doc, out);
  return publishRaw("data/bulk", out.c_str());
}

bool MqttManager::waitAck(uint32_t minTs, uint32_t maxTs, uint32_t timeoutMs, bool &okOut) {
  unsigned long start = millis();
  while (millis() - start < timeoutMs) {
    loop();
    if (ackArrived) {
      ackArrived = false;
      // Ack terlambat milik pesan sebelumnya (upto di luar rentang) diabaikan
      if (maxTs == 0 || (ackUpto >= minTs && ackUpto <= maxTs)) {
        okOut = ackOk;
        return true;
      }
    }
    if (!isConnected()) return false;
    delay(10);
    feedWatchdog();
  }
  return false;
}

// ------------------------------------------------------------
//  Siklus sinkron: backlog -> live -> perintah susulan
// ------------------------------------------------------------
void MqttManager::runSyncCycle(const LogRecord &live, bool hadBacklog) {
  syncRewound = false;
  bool backlogLeft = hadBacklog;

  if (hadBacklog && isConnected()) {
    const uint32_t after = sdLogger.getSyncedUpTo();
    // Record live siklus ini (sudah tertulis ke SD) dikecualikan dari backlog
    sdLogger.beginBacklog(after, live.timestamp > 0 ? live.timestamp : UINT32_MAX);
    Serial.printf("[SYNC] Backlog: kirim record SD dengan ts > %lu\n", (unsigned long)after);

    LogRecord chunk[BULK_CHUNK_SIZE];
    int chunkNo = 0;
    unsigned long start = millis();
    while (isConnected() && !syncRewound && millis() - start < SYNC_BUDGET_MS) {
      int n = sdLogger.readBacklog(chunk, BULK_CHUNK_SIZE);
      if (n < 0) {
        Serial.println("[SYNC] Gagal membaca MicroSD - backlog dicoba lagi siklus berikutnya.");
        break;
      }
      if (n == 0) {
        sdLogger.markBacklogDone();
        backlogLeft = false;
        break;
      }
      uint32_t minTs = UINT32_MAX, maxTs = 0;
      for (int i = 0; i < n; i++) {
        minTs = min(minTs, chunk[i].timestamp);
        maxTs = max(maxTs, chunk[i].timestamp);
      }
      ackArrived = false;
      if (!publishBulk(chunk, n, ++chunkNo)) break;
      bool ok = false;
      if (!waitAck(minTs, maxTs, ACK_TIMEOUT_MS, ok) || !ok) {
        Serial.printf("[SYNC] Chunk %d (%d record) belum dikonfirmasi server - diulang nanti.\n",
          chunkNo, n);
        break;
      }
      if (syncRewound) break;  // `resend` tiba di tengah: kursor jangan dimajukan
      sdLogger.advanceSyncedUpTo(maxTs);
      sdLogger.notePendingConfirmed((uint32_t)n);
      Serial.printf("[SYNC] Chunk %d OK, syncedUpTo=%lu\n", chunkNo, (unsigned long)maxTs);
    }
  }

  // Bacaan live
  ackArrived = false;
  if (publishData(live, false)) {
    bool ok = false;
    bool got = waitAck(live.timestamp, live.timestamp, ACK_TIMEOUT_MS, ok);
    Serial.printf("[MQTT] Data live terkirim (ts %lu), ack: %s\n", (unsigned long)live.timestamp,
      got ? (ok ? "ok" : "gagal") : "tidak ada");
    // Kursor hanya dimajukan bila tidak ada backlog tersisa, agar celah yang
    // belum terkirim tidak terlompati. Duplikat aman: server idempoten.
    if (got && ok && !backlogLeft && !syncRewound && live.timestamp > 0) {
      sdLogger.advanceSyncedUpTo(live.timestamp);
    }
  }

  // Perintah yang menyusul ack terakhir
  loopFor(POST_ACK_LOOP_MS);
  sdLogger.persistSyncState();
}

bool MqttManager::publishAlert(const String &code, const String &severity, const String &message, const String &detailsJson) {
  if (!isConnected()) return false;

  String devId = webServerMgr.getEffectiveDeviceId();
  JsonDocument doc;
  doc["device_id"] = devId;
  doc["timestamp"] = millis() / 1000;
  doc["alert_code"] = code;
  doc["severity"] = severity;
  doc["message"] = message;

  JsonDocument detailsDoc;
  deserializeJson(detailsDoc, detailsJson);
  doc["details"] = detailsDoc;

  char buf[512];
  serializeJson(doc, buf);
  return publishRaw("alert", buf);
}

bool MqttManager::publishDiagnostics(const BootStats &stats, uint32_t pendingCount, const char *sensorError,
                                     const WakeStats &wake) {
  if (!isConnected()) return false;

  String devId = webServerMgr.getEffectiveDeviceId();
  JsonDocument doc;
  doc["device_id"] = devId;

  // Epoch sebenarnya, bukan millis()/1000 (millis reset setiap bangun).
  time_t now = time(nullptr);
  doc["timestamp"] = (now > TIME_SYNCED_EPOCH_MIN) ? (uint32_t)now : 0;
  doc["uptime_sec"] = millis() / 1000;

  doc["boot_reason"] = stats.reasonStr;
  doc["boot_count"] = stats.bootCount;   // Boot sebenarnya (tidak lagi dinaikkan tiap wake)
  doc["wake_count"] = stats.wakeCount;   // Bangun normal dari deep sleep
  doc["watchdog_count"] = stats.watchdogCount;
  doc["brownout_count"] = stats.brownoutCount;
  doc["panic_count"] = stats.panicCount;

  doc["free_heap_bytes"] = esp_get_free_heap_size();
  doc["wifi_rssi"] = WiFi.RSSI();

  doc["sd_card_ok"] = sdLogger.isReady();
  doc["sd_status"] = sdLogger.getSdStatus();
  doc["write_fail_count"] = sdLogger.getWriteFailCount();
  doc["sensor_ok"] = (sensor.getConsecutiveFailures() == 0);
  doc["sensor_fail_streak"] = sensor.getConsecutiveFailures();
  doc["sensor_power_on"] = !webServerMgr.isSensorHeldOff();  // Pilihan pengguna, bukan pin sesaat
  if (sensorError && sensorError[0] && strcmp(sensorError, "0") != 0) {
    doc["sensor_error"] = sensorError;
  }

  // Suhu die ESP32 - BUKAN suhu ambient. Saat radio aktif nilainya 10-25 C
  // di atas suhu lingkungan, jadi jangan dipakai untuk analisa hidrologi.
  doc["esp_temp_c"] = temperatureRead();
  // Perkiraan record SD yang belum dikonfirmasi server (kursor syncedUpTo)
  doc["pending_unsent"] = pendingCount;
  // Troubleshooting: alasan gagal jaringan & lama menyala per bangun
  doc["net_fail_wakes"] = wake.netFailWakes;
  if (wake.netLastRc != 0) doc["net_last_rc"] = wake.netLastRc;
  if (wake.awakeMs > 0) {
    doc["awake_ms"] = wake.awakeMs;
    doc["awake_max_ms"] = wake.awakeMaxMs;
  }
  doc["firmware_version"] = FIRMWARE_VERSION;

  char buf[1024];
  size_t len = serializeJson(doc, buf, sizeof(buf));
  if (len == 0 || len >= sizeof(buf) - 1) {
    Serial.printf("[MQTT PERINGATAN] Payload diagnostik terpotong (%u byte)!\n", (unsigned)len);
    return false;
  }
  return publishRaw("diagnostics", buf);
}
