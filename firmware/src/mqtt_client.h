#ifndef MQTT_CLIENT_H
#define MQTT_CLIENT_H

#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include "sdcard_logger.h"
#include "web_server_mgr.h"
#include "watchdog_mgr.h"

// Kode gagal jaringan: kode PubSubClient state() (-4..5), atau NET_RC_WIFI_FAIL
// bila WiFi sendiri tidak tersambung.
#define NET_RC_WIFI_FAIL (-100)

// Ringkasan troubleshooting antar-bangun (disimpan di RTC oleh main.cpp)
struct WakeStats {
  int16_t netLastRc;     // Kode gagal terakhir (0 = belum pernah gagal)
  uint16_t netFailWakes; // Bangun berturut-turut tanpa broker sebelum kirim ini
  uint32_t awakeMs;      // Lama menyala bangun SEBELUMNYA (boot -> tidur)
  uint32_t awakeMaxMs;   // Terlama sejak diagnostik terakhir terkirim
};

struct CalibrationData {
  float sensorHeightCm;
  float offsetCm;
  float slope;
};

/**
 * Kontrak topik (prefix terraflow/<device_id>/):
 *   Perangkat -> server : data, data/bulk, diagnostics, cmd/ack, alert, status (LWT)
 *   Server -> perangkat : ack (QoS 1), cmd (QoS 1)
 *
 * Perintah tidak memakai retained / persistent session. Server menyimpan
 * desired state dan mengirim `cmd` SEBELUM `ack` setiap kali menerima `data`,
 * jadi perintah tiba selama perangkat menunggu ack di siklus bangunnya.
 */
class MqttManager {
public:
  MqttManager();
  void begin();
  void loop();
  bool isConnected();

  // Terapkan ulang konfigurasi broker (dipanggil bila pengaturan portal berubah)
  void reconfigure();

  // True bila kredensial broker tersedia (kosong = broker akan menolak koneksi)
  bool hasCredentials() const;

  // Satu bacaan ke topik `data`. testMode = source/mode "test" (tanpa ack server).
  bool publishData(const LogRecord &record, bool testMode);

  // Siklus normal: kirim backlog SD (urut naik, per BULK_CHUNK_SIZE, tunggu
  // ack tiap pesan), lalu bacaan live + tunggu ack, lalu loop singkat untuk
  // perintah susulan. Kursor syncedUpTo dimajukan & disimpan ke NVS.
  // `hadBacklog` WAJIB dihitung sebelum record live ditulis ke SD.
  void runSyncCycle(const LogRecord &live, bool hadBacklog);

  // Putar loop MQTT selama `ms` (memproses perintah yang masuk)
  void loopFor(uint32_t ms);

  bool publishCmdAck(const char *id, const char *status);
  bool publishAlert(const String &code, const String &severity, const String &message, const String &detailsJson = "{}");

  // Menerima BootStats utuh, bukan field satu per satu: panic_count dan
  // wake_count sebelumnya tidak pernah sampai ke payload.
  bool publishDiagnostics(const BootStats &stats, uint32_t pendingCount, const char *sensorError,
                          const WakeStats &wake);

  // Kode state() dari percobaan connect terakhir (0 = tersambung)
  int getLastConnectRc() const { return lastConnectRc; }

  CalibrationData getCalibration() const;

  // Perintah `restart` sudah di-ack; pemanggil me-restart setelah loop singkat.
  bool isRestartRequested() const { return restartRequested; }

private:
  WiFiClient wifiClient;
  PubSubClient client;
  unsigned long lastReconnectAttempt;
  SemaphoreHandle_t clientMux;  // PubSubClient tidak thread-safe (dua task di mode portal)

  // Ack terakhir dari server (diisi callback)
  volatile bool ackArrived;
  uint32_t ackUpto;
  bool ackOk;

  bool restartRequested;
  volatile int lastConnectRc = 0;
  bool syncRewound;  // `resend` diterima siklus ini -> kursor tidak boleh dimajukan

  bool lock(uint32_t waitMs = 2000);
  void unlock();
  bool publishRaw(const char *subtopic, const char *payload, bool retained = false);
  bool publishBulk(const LogRecord *records, int count, int chunkNo);
  // Tunggu ack dengan upto dalam [minTs, maxTs] (maxTs 0 = ack apa pun).
  bool waitAck(uint32_t minTs, uint32_t maxTs, uint32_t timeoutMs, bool &okOut);

  void reconnect();
  void handleMessage(char *topic, byte *payload, unsigned int length);
  void handleCommand(JsonDocument &doc);

  // Topic helpers
  String getTopic(const char *subtopic);
};

#endif // MQTT_CLIENT_H
