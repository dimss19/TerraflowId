#include "sensor_a16.h"
#include "config.h"
#include "timekeeping.h"
#include <algorithm>
#include <vector>

// Hardware Serial2 untuk sensor DYP-A1611AU (UART Auto, listen-only)
HardwareSerial RS485Serial(2);

namespace {
// Batas valid sesuai spesifikasi A16: zona buta 50 cm, jangkauan maks 15 m
constexpr uint16_t A16_MIN_MM = 500;
constexpr uint16_t A16_MAX_MM = 15000;
// Batas tunggu satu frame. Mode output terproses bisa update lebih lambat.
constexpr unsigned long A16_FRAME_TIMEOUT_MS = 1500;
// Total waktu maksimum satu burst (aman terhadap Task WDT 30 detik)
constexpr unsigned long A16_BURST_BUDGET_MS = 6000;
}

SensorA16::SensorA16() : consecutiveFails(0), uartActive(false), powerState(false) {}

void SensorA16::flushRx() {
  while (RS485Serial.available()) {
    RS485Serial.read();
  }
}

void SensorA16::attachUart() {
  // Time-multiplexing dengan bus I2C RTC sudah tidak ada lagi: RTC DS3231M
  // dinonaktifkan dan modul rtc_mgr dihapus, jadi tidak ada pihak lain yang
  // pernah mengambil GPIO 8. Pemanggilan rtcMgr.releaseBus() (sudah no-op)
  // dan pinMode(INPUT) + delay(10) untuk "reset mode open-drain I2C" ikut
  // dibuang - keduanya membatalkan konfigurasi yang tidak mungkin terjadi.
  RS485Serial.end();
  // Listen-only: TX = PIN_RS485_TX (-1 = tidak dipakai). Sensor UART Auto tidak butuh
  // trigger; pin RX sensor (kabel kuning) di-GND-kan -> mode real-time (~500 ms).
  RS485Serial.begin(9600, SERIAL_8N1, PIN_RS485_RX, PIN_RS485_TX);
  delay(15);
  flushRx();
  uartActive = true;
}

void SensorA16::powerOn() {
  if (PIN_SENSOR_PWR >= 0) {
    gpio_hold_dis((gpio_num_t)PIN_SENSOR_PWR);
    pinMode(PIN_SENSOR_PWR, OUTPUT);
    digitalWrite(PIN_SENSOR_PWR, HIGH);
    delay(250); // Sensor power stabilization delay
  }
  attachUart();
  powerState = true;
}

void SensorA16::powerOff() {
  RS485Serial.flush();
  RS485Serial.end();
  pinMode(PIN_RS485_RX, INPUT);
  uartActive = false;

  if (PIN_SENSOR_PWR >= 0) {
    pinMode(PIN_SENSOR_PWR, OUTPUT);
    digitalWrite(PIN_SENSOR_PWR, LOW);
    gpio_hold_en((gpio_num_t)PIN_SENSOR_PWR);
    gpio_deep_sleep_hold_en();
  }
  powerState = false;
}

void SensorA16::begin() {
  powerOn();

  Serial.println("[A16] Inisialisasi Serial2 UART untuk Sensor DYP-A1611AU (UART Auto):");
  Serial.printf("      - ESP32 RX2 (GPIO %d / Terminal SDA) <- Sensor TX (Kabel Putih)\n", PIN_RS485_RX);
  if (PIN_SENSOR_PWR >= 0) {
    Serial.printf("      - Sakelar Daya Sensor: GPIO %d (Active HIGH via P-MOSFET)\n", PIN_SENSOR_PWR);
  }
  Serial.println("      - Sensor RX (Kabel Kuning) -> GND (mode real-time, respons ~500 ms)");
  Serial.println("      - Baudrate: 9600 8N1, mode listen-only (tanpa trigger)");
}

void SensorA16::reinitBus() {
  Serial.println("[A16 AUTO-HEAL] Re-inisialisasi bus Serial2 UART...");
  attachUart();
}

void SensorA16::powerCycle() {
  if (PIN_SENSOR_PWR >= 0) {
    Serial.printf("[A16 AUTO-HEAL] Power-cycling sensor via GPIO %d...\n", PIN_SENSOR_PWR);
    digitalWrite(PIN_SENSOR_PWR, LOW);
    delay(1000);
    digitalWrite(PIN_SENSOR_PWR, HIGH);
    delay(1500);
  }
  reinitBus();
}

bool SensorA16::readFrame(uint16_t &distMm, unsigned long timeoutMs, uint8_t *outHex,
                          bool *sawBadChecksum) {
  // Sliding window 4 byte: tahan terhadap mulai membaca di tengah frame
  uint8_t win[4] = {0, 0, 0, 0};
  int filled = 0;
  bool badSum = false;
  unsigned long start = millis();

  while (millis() - start < timeoutMs) {
    while (RS485Serial.available()) {
      uint8_t b = (uint8_t)RS485Serial.read();
      if (filled < 4) {
        win[filled++] = b;
      } else {
        win[0] = win[1];
        win[1] = win[2];
        win[2] = win[3];
        win[3] = b;
      }

      if (filled == 4 && win[0] == 0xFF) {
        if ((uint8_t)(win[0] + win[1] + win[2]) == win[3]) {
          distMm = ((uint16_t)win[1] << 8) | win[2];
          if (outHex) {
            memcpy(outHex, win, 4);
          }
          return true;
        }
        // Header 0xFF ada tetapi checksum salah. Pada aliran sehat ini juga
        // bisa terjadi (byte 0xFF di tengah frame), jadi hanya bermakna bila
        // sampai timeout tidak satu pun frame valid ditemukan.
        badSum = true;
      }
    }
    delay(2);
  }
  if (sawBadChecksum) *sawBadChecksum = badSum;
  return false;
}

const char *a16ErrorCode(const String &errorMsg) {
  if (errorMsg.length() == 0) return "0";
  if (errorMsg == "NO_ECHO") return "NE";
  if (errorMsg == "TIDAK_ADA_FRAME_VALID") return "TO";
  if (errorMsg == "CHECKSUM_GAGAL") return "CK";
  if (errorMsg.startsWith("BLIND_SPOT") || errorMsg.startsWith("OUT_OF_MAX_RANGE")) return "OR";
  return "ER";  // SENSOR_POWER_OFF dan penyebab lain
}

A16Reading SensorA16::readSingleRaw() {
  A16Reading reading;
  reading.isValid = false;
  reading.isBlindSpot = false;
  reading.rawDistanceCm = 0.0f;
  reading.filteredDistanceCm = 0.0f;
  reading.temperatureC = readDieTemperatureC();
  reading.timestamp = millis() / 1000;
  reading.validSamples = 0;
  reading.spreadCm = 0.0f;
  reading.errorMsg = "";
  memset(reading.rawHex, 0, 4);

  if (!powerState) {
    reading.errorMsg = "SENSOR_POWER_OFF";
    return reading;
  }

  uint16_t distMm = 0;
  bool badSum = false;
  if (!readFrame(distMm, A16_FRAME_TIMEOUT_MS, reading.rawHex, &badSum)) {
    // Ada byte masuk berheader 0xFF tapi checksum selalu salah -> derau
    // jalur / baudrate, bukan sensor diam. Dibedakan karena perbaikannya lain.
    reading.errorMsg = badSum ? "CHECKSUM_GAGAL" : "TIDAK_ADA_FRAME_VALID";
    return reading;
  }

  if (distMm == 0) {
    reading.errorMsg = "NO_ECHO";
  } else if (distMm <= A16_MIN_MM) {
    reading.isBlindSpot = true;
    reading.rawDistanceCm = distMm / 10.0f;
    reading.filteredDistanceCm = 50.0f;
    reading.errorMsg = "BLIND_SPOT (<=50cm)";
  } else if (distMm > A16_MAX_MM) {
    reading.errorMsg = "OUT_OF_MAX_RANGE (>1500cm)";
  } else {
    reading.isValid = true;
    reading.rawDistanceCm = distMm / 10.0f;
    reading.filteredDistanceCm = reading.rawDistanceCm;
    reading.validSamples = 1;
  }
  return reading;
}

A16Reading SensorA16::readFastSample() {
  A16Reading reading;
  reading.isValid = false;
  reading.isBlindSpot = false;
  reading.rawDistanceCm = 0.0f;
  reading.filteredDistanceCm = 0.0f;
  reading.temperatureC = readDieTemperatureC();
  reading.timestamp = millis() / 1000;
  reading.validSamples = 0;
  reading.spreadCm = 0.0f;
  reading.errorMsg = "TIDAK_ADA_FRAME_VALID";
  memset(reading.rawHex, 0, 4);

  if (!powerState) {
    reading.errorMsg = "SENSOR_POWER_OFF";
    return reading;
  }

  if (!uartActive) {
    attachUart();
  }

  uint8_t win[4] = {0, 0, 0, 0};
  int filled = 0;
  uint16_t latestDistMm = 0;
  bool foundValid = false;
  uint8_t latestHex[4] = {0, 0, 0, 0};
  // Frame jarak normal (di luar zona buta, dalam jangkauan) terakhir di
  // jendela ini. Satu frame normal di antara frame zona buta dipakai sebagai
  // acuan: frame zona buta saat permukaan sudah bebas umumnya gema sisa.
  bool foundGood = false;
  uint16_t goodDistMm = 0;
  uint8_t goodHex[4] = {0, 0, 0, 0};
  uint16_t framesSeen = 0, framesBlind = 0, framesGood = 0;

  unsigned long start = millis();
  bool badSum = false;
  uint16_t bytesSeen = 0;
  // Frame terbaru diambil dari byte yang menumpuk sejak panggilan sebelumnya.
  // Bila belum ada, tunggu s.d. 900 ms (masih di bawah ritme 1 detik): batas
  // lama 350 ms lebih pendek dari periode frame A16 (~500 ms, lebih lambat
  // sesaat setelah sensor dinyalakan) sehingga sering berakhir TO palsu.
  while (millis() - start < 900) {
    while (RS485Serial.available()) {
      uint8_t b = (uint8_t)RS485Serial.read();
      bytesSeen++;
      if (filled < 4) {
        win[filled++] = b;
      } else {
        win[0] = win[1];
        win[1] = win[2];
        win[2] = win[3];
        win[3] = b;
      }

      if (filled == 4 && win[0] == 0xFF) {
        uint8_t expectedChecksum = (uint8_t)(win[0] + win[1] + win[2]);
        uint8_t actualChecksum = win[3];
        if (expectedChecksum == actualChecksum) {
          latestDistMm = ((uint16_t)win[1] << 8) | win[2];
          memcpy(latestHex, win, 4);
          foundValid = true;
          framesSeen++;
          if (latestDistMm > 0 && latestDistMm <= A16_MIN_MM) {
            framesBlind++;
          } else if (latestDistMm > A16_MIN_MM && latestDistMm <= A16_MAX_MM) {
            goodDistMm = latestDistMm;
            memcpy(goodHex, win, 4);
            foundGood = true;
            framesGood++;
          }
        } else {
          badSum = true;
        }
      }
    }
    // Jika sudah menemukan frame valid dan buffer serial sudah terkuras habis
    if (foundValid && !RS485Serial.available()) {
      break;
    }
    delay(2);
  }

  if (!foundValid) {
    consecutiveFails++;
    // 0 byte = sensor diam (daya/kabel TX); ada byte tapi checksum salah =
    // jalur berderau / baudrate. Dibedakan karena perbaikannya lain.
    if (badSum) reading.errorMsg = "CHECKSUM_GAGAL";
    Serial.printf("[A16 UJI] Tanpa frame valid: %u byte diterima%s\n",
      (unsigned)bytesSeen, badSum ? ", checksum salah" : "");
    return reading;
  }

  consecutiveFails = 0;
  reading.framesSeen = framesSeen;
  reading.framesBlind = framesBlind;
  reading.framesGood = framesGood;
  // Syarat Ringan/Sedang/Berat hanya berlaku bila ada frame zona buta yang
  // bersaing. Tanpa frame zona buta, satu frame normal selalu dipakai - di
  // jarak jauh A16 sering menyelipkan frame tanpa gema, dan membuang detik
  // seperti itu memperpendek jangkauan.
  const bool useGood = foundGood &&
    (framesBlind == 0 || framesGood >= minGoodFrames);
  if (useGood && goodDistMm != latestDistMm) {
    if (framesBlind > 0) {
      reading.blindOverridden = true;
      Serial.printf("[A16 UJI] %u/%u frame zona buta, %u normal (min %u) -> pakai %.1f cm\n",
        (unsigned)framesBlind, (unsigned)framesSeen, (unsigned)framesGood,
        (unsigned)minGoodFrames, goodDistMm / 10.0f);
    }
    latestDistMm = goodDistMm;
    memcpy(latestHex, goodHex, 4);
  } else if (framesBlind > 0 && framesGood > 0) {
    Serial.printf("[A16 UJI] %u/%u frame zona buta, %u normal (min %u) -> tetap blind spot\n",
      (unsigned)framesBlind, (unsigned)framesSeen, (unsigned)framesGood,
      (unsigned)minGoodFrames);
  }
  memcpy(reading.rawHex, latestHex, 4);
  float distCm = latestDistMm / 10.0f;
  reading.rawDistanceCm = distCm;

  if (latestDistMm == 0) {
    reading.errorMsg = "NO_ECHO";
  } else if (latestDistMm <= A16_MIN_MM) {
    reading.isBlindSpot = true;
    reading.filteredDistanceCm = 50.0f;
    reading.errorMsg = "BLIND_SPOT";
  } else if (latestDistMm > A16_MAX_MM) {
    reading.errorMsg = "OUT_OF_MAX_RANGE";
  } else {
    reading.isValid = true;
    reading.filteredDistanceCm = distCm;
    reading.validSamples = 1;
    reading.errorMsg = "";

    // Simpan ke riwayat geser 10 sampel untuk hitung jitter / fluktuasi sudut
    fastHistory.push_back(distCm);
    if (fastHistory.size() > 10) {
      fastHistory.erase(fastHistory.begin());
    }
    if (fastHistory.size() >= 2) {
      float minD = *std::min_element(fastHistory.begin(), fastHistory.end());
      float maxD = *std::max_element(fastHistory.begin(), fastHistory.end());
      reading.spreadCm = maxD - minD;
    }
  }

  return reading;
}

A16Reading SensorA16::readFilteredDistance(int sampleCount) {
  if (sampleCount < 1) sampleCount = 9;
  const int minValid = std::max(1, sampleCount / 3);

  // Pastikan UART terpasang di GPIO 8 jika belum aktif
  if (!uartActive) {
    attachUart();
  }

  std::vector<float> validSamples;
  validSamples.reserve(sampleCount);
  int framesTotal = 0, framesNoEcho = 0, framesOutOfRange = 0, framesBlindSpot = 0;
  A16Reading lastAttempt;
  lastAttempt.isValid = false;
  lastAttempt.isBlindSpot = false;
  lastAttempt.rawDistanceCm = 0.0f;
  lastAttempt.filteredDistanceCm = 0.0f;
  lastAttempt.temperatureC = readDieTemperatureC();
  lastAttempt.timestamp = millis() / 1000;
  lastAttempt.validSamples = 0;
  lastAttempt.errorMsg = "TIDAK_ADA_FRAME_VALID";

  if (!powerState) {
    lastAttempt.errorMsg = "SENSOR_POWER_OFF";
    return lastAttempt;
  }

  unsigned long burstStart = millis();
  while ((int)validSamples.size() < sampleCount &&
         millis() - burstStart < A16_BURST_BUDGET_MS) {
    lastAttempt = readSingleRaw();
    if (lastAttempt.errorMsg == "TIDAK_ADA_FRAME_VALID" ||
        lastAttempt.errorMsg == "CHECKSUM_GAGAL") {
      // Tidak ada frame valid sama sekali dalam 1.5 detik -> sensor diam,
      // wiring putus, atau jalur data berderau
      break;
    }
    framesTotal++;
    if (lastAttempt.isValid) {
      validSamples.push_back(lastAttempt.rawDistanceCm);
    } else if (lastAttempt.isBlindSpot) {
      framesBlindSpot++;
    } else if (lastAttempt.errorMsg == "NO_ECHO") {
      framesNoEcho++;
    } else {
      framesOutOfRange++;
    }
  }

  // 1. Blind spot hanya bila frame zona buta LEBIH BANYAK dari frame valid.
  // Aturan lama (>= 3 frame dari 9 sudah cukup) membuat sisa pantulan dekat
  // sesaat setelah penghalang diangkat mengalahkan 6 frame valid.
  if (framesBlindSpot > 0 && framesBlindSpot > (int)validSamples.size()) {
    A16Reading blindResult;
    blindResult.isValid = false;
    blindResult.isBlindSpot = true;
    blindResult.rawDistanceCm = 50.0f;
    blindResult.filteredDistanceCm = 50.0f;
    blindResult.temperatureC = readDieTemperatureC();
    blindResult.timestamp = millis() / 1000;
    blindResult.validSamples = 0;
    blindResult.errorMsg = "BLIND_SPOT";
    consecutiveFails = 0; // Bukan sensor mati/putus, tetapi air/objek terlalu dekat
    Serial.printf("[A16 BLIND SPOT TERDETEKSI] %d/%d frame berada pada zona buta (<= 50 cm)! Air/objek terlalu dekat.\n",
      framesBlindSpot, framesTotal);
    return blindResult;
  }

  // 2. Jika sampel valid di luar zona buta mencukupi
  if ((int)validSamples.size() >= minValid) {
    std::sort(validSamples.begin(), validSamples.end());
    float medianCm = validSamples[validSamples.size() / 2];
    float spreadCm = validSamples.back() - validSamples.front();

    A16Reading result;
    result.isValid = true;
    result.isBlindSpot = false;
    result.rawDistanceCm = medianCm;
    result.filteredDistanceCm = medianCm; // Tanpa kompensasi suhu ganda
    result.temperatureC = readDieTemperatureC();
    result.timestamp = millis() / 1000;
    result.validSamples = (int)validSamples.size();
    result.spreadCm = spreadCm;
    result.errorMsg = "";

    consecutiveFails = 0;

    Serial.printf("[A16 WAVE-FILTER] Median: %.1f cm | Valid %d/%d frame (no-echo %d, blind-spot %d, luar rentang %d) | Sebaran %.1f cm\n",
      medianCm, result.validSamples, framesTotal, framesNoEcho, framesBlindSpot, framesOutOfRange, spreadCm);
    return result;
  }

  // Burst gagal
  consecutiveFails++;
  // Mekanisme "hold" (mengulang jarak valid terakhir) DIHAPUS: nilai itu
  // bukan pengukuran, dan format TF1 kini punya kolom error tersendiri
  // sehingga kegagalan tercatat apa adanya ("- - NE"), tidak disamarkan.
  // Penyebab dominan burst dipakai, bukan sekadar frame terakhir (yang bisa
  // saja frame valid sehingga errorMsg-nya kosong).
  if (framesNoEcho > 0 || framesOutOfRange > 0) {
    lastAttempt.errorMsg = (framesNoEcho >= framesOutOfRange) ? "NO_ECHO" : "OUT_OF_MAX_RANGE";
  } else if (framesTotal > 0) {
    lastAttempt.errorMsg = "SAMPEL_VALID_KURANG";  // Anggaran waktu burst habis
  }

  Serial.printf("[A16 GAGAL] Valid %d/%d frame (min %d, no-echo %d, blind-spot %d, luar rentang %d). Gagal berturut-turut: %d (%s)\n",
    (int)validSamples.size(), framesTotal, minValid, framesNoEcho, framesBlindSpot, framesOutOfRange,
    consecutiveFails, lastAttempt.errorMsg.c_str());

  if (framesTotal == 0) {
    Serial.printf("[A16 DIAGNOSTIK] Tidak ada frame dari sensor pada GPIO %d (Terminal SDA). Periksa:\n", PIN_RS485_RX);
    Serial.println("  1. Terminal [8]   -> Kabel Putih (TX Sensor)");
    Serial.println("  2. Terminal [GND] -> Kabel Kuning & Kabel Hitam (GND & Mode Real-Time)");
    Serial.println("  3. Drain IRF4905  -> Kabel Merah (VCC Sensor, disakelar GPIO 9)");
  }

  // Return objek gagal jika memang benar-benar disconnected lama / tidak ada acuan
  lastAttempt.isValid = false;
  lastAttempt.rawDistanceCm = 0.0f;
  lastAttempt.filteredDistanceCm = 0.0f;
  lastAttempt.validSamples = 0;
  return lastAttempt;
}
