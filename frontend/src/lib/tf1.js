// Parser berkas MicroSD format "TF1" (lihat spesifikasi alur v2 §1).
// Modul murni tanpa dependensi React/DOM agar bisa diuji dengan `node`.
//
// Format:
//   #TF1 <device_id> H=<sensor_height_mm>
//   <ts> <raw_mm> <lvl_mm> <err>
// - ts     : epoch detik UTC (0 = jam belum sinkron, hanya di unsynced.txt)
// - raw_mm : jarak mentah sensor (mm) atau '-'
// - lvl_mm : TMA hasil kalibrasi perangkat (mm, boleh negatif) atau '-'
// - err    : '0' = OK, selain itu kode galat (NE, TO, CK, OR, ER)

const WIB_OFFSET_SEC = 7 * 3600;

/** Kode galat sensor -> keterangan Bahasa Indonesia. */
export const TF1_ERROR_LABELS = {
  NE: 'Tanpa pantulan (no echo)',
  TO: 'Timeout / tidak ada frame',
  CK: 'Checksum gagal',
  OR: 'Di luar jangkauan',
  ER: 'Galat lainnya'
};

/** True bila teks berkas diawali header `#TF1`. */
export function isTf1Text(text) {
  if (typeof text !== 'string') return false;
  return /^﻿?\s*#TF1(\s|$)/.test(text);
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Pecah epoch detik UTC menjadi tanggal & jam WIB (UTC+7),
 * tanpa bergantung pada zona waktu browser.
 * @param {number} ts
 * @returns {{date: string, time: string}}
 */
export function epochToWib(ts) {
  const d = new Date((ts + WIB_OFFSET_SEC) * 1000);
  return {
    date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  };
}

function parseMm(token) {
  if (token === undefined || token === '-' || token === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(token)) return undefined; // tidak valid
  return Number(token);
}

/**
 * Parse isi berkas TF1.
 * @param {string} text
 * @returns {{
 *   deviceId: string|null,
 *   sensorHeightMm: number|null,
 *   rows: Array<{ts:number,date:string,time:string,rawMm:number|null,lvlMm:number|null,
 *                distanceCm:number|null,tmaCm:number|null,err:string|null}>,
 *   unsyncedCount: number,
 *   invalidLines: number[]
 * }}
 */
export function parseTf1(text) {
  if (!isTf1Text(text)) {
    throw new Error('Berkas bukan format TF1 (baris pertama harus diawali "#TF1").');
  }

  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  let deviceId = null;
  let sensorHeightMm = null;
  let headerSeen = false;
  const rows = [];
  const invalidLines = [];
  let unsyncedCount = 0;

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) return;

    if (line.startsWith('#')) {
      // Header hanya diambil dari baris #TF1 pertama; komentar lain diabaikan.
      if (!headerSeen && /^#TF1(\s|$)/.test(line)) {
        headerSeen = true;
        const parts = line.split(/\s+/).slice(1);
        for (const p of parts) {
          const m = /^H=(-?\d+(\.\d+)?)$/i.exec(p);
          if (m) sensorHeightMm = Number(m[1]);
          else if (deviceId === null) deviceId = p;
        }
      }
      return;
    }

    const parts = line.split(/\s+/);
    if (parts.length < 4) {
      invalidLines.push(idx + 1);
      return;
    }

    const [tsTok, rawTok, lvlTok, errTok] = parts;
    if (!/^\d+$/.test(tsTok)) {
      invalidLines.push(idx + 1);
      return;
    }
    const ts = Number(tsTok);
    const rawMm = parseMm(rawTok);
    const lvlMm = parseMm(lvlTok);
    if (rawMm === undefined || lvlMm === undefined) {
      invalidLines.push(idx + 1);
      return;
    }

    if (ts === 0) {
      // Record dengan jam belum sinkron tidak dapat ditempatkan pada waktu nyata.
      unsyncedCount++;
      return;
    }

    const { date, time } = epochToWib(ts);
    rows.push({
      ts,
      date,
      time,
      rawMm,
      lvlMm,
      distanceCm: rawMm != null ? rawMm / 10 : null,
      tmaCm: lvlMm != null ? lvlMm / 10 : null,
      err: errTok === '0' ? null : errTok.toUpperCase()
    });
  });

  rows.sort((a, b) => a.ts - b.ts);

  return { deviceId, sensorHeightMm, rows, unsyncedCount, invalidLines };
}

const fmtCm = (v) => (v == null || !Number.isFinite(v) ? '' : v.toFixed(1));

/**
 * Bangun CSV `tanggal,jam_wib,jarak_cm,tma_cm,error` dari baris hasil parseTf1.
 * Nilai kosong = tidak ada pembacaan; kolom error berisi `OK` atau kode galat.
 * @param {Array<{date:string,time:string,distanceCm:number|null,tmaCm:number|null,err:string|null}>} rows
 */
export function tf1RowsToCsv(rows) {
  const out = ['tanggal,jam_wib,jarak_cm,tma_cm,error'];
  for (const r of rows) {
    out.push([r.date, r.time, fmtCm(r.distanceCm), fmtCm(r.tmaCm), r.err || 'OK'].join(','));
  }
  return out.join('\r\n') + '\r\n';
}
