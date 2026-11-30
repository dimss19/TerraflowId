// Hook aliran data mode uji (1 frame/detik) untuk panel live di tab Perangkat.
// Sumber data:
//  - GET /api/devices/:id/test-readings (ring buffer di server) saat mode uji aktif
//  - event socket `sensor:data` (frame dengan source/mode 'test')
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { listenSocket } from './socket';
import { apiFetch } from './api';
import { toIsoTimestamp } from './device';

const MAX_LOG = 120; // 2 menit pada 1 Hz
const BLIND_WINDOW = 30;     // 30 detik terakhir
const BLIND_MIN_FRAMES = 10; // jangan memperingatkan dari segelintir frame

const sameDevice = (a, b) =>
  !!a && !!b && (a === b || String(a).replace(/\s+/g, '-') === String(b).replace(/\s+/g, '-'));

const numOrNull = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** Satukan bentuk frame (payload socket boleh dibungkus `{device_id, data}`). */
export function normalizeFrame(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload.data && typeof payload.data === 'object'
    ? { ...payload.data, device_id: payload.data.device_id ?? payload.device_id }
    : payload;
  const raw = numOrNull(data.raw_distance_cm);
  const timestamp = toIsoTimestamp(data.timestamp);
  return {
    key: `${timestamp}|${raw}|${data.water_level_cm ?? ''}`,
    device_id: data.device_id,
    timestamp,
    raw_distance_cm: raw,
    water_level_cm: numOrNull(data.water_level_cm),
    sensor_error: data.sensor_error || null,
    signal_quality: numOrNull(data.signal_quality),
    source: data.source || (data.mode === 'test' ? 'test' : 'live'),
    mode: data.mode || null
  };
}

export const isBlindSpot = (raw) => raw != null && raw <= 50.0;

/**
 * @param {string} deviceId
 * @param {string} authToken
 * @param {boolean} active  mode uji aktif (dilaporkan/diinginkan)
 */
export default function useTestStream(deviceId, authToken, active) {
  const [log, setLog] = useState([]);          // terbaru di indeks 0
  const [latest, setLatest] = useState(null);
  const [prev, setPrev] = useState(null);
  const [frameCount, setFrameCount] = useState(0);
  const [paused, setPaused] = useState(false);
  const [lastTestFrameAt, setLastTestFrameAt] = useState(0);

  const pausedRef = useRef(false);
  const activeRef = useRef(active);
  useEffect(() => {
    pausedRef.current = paused;
    activeRef.current = active;
  }, [paused, active]);
  const lastKeyRef = useRef(null);
  const latestRef = useRef(null);

  // Riwayat frame dari ring buffer server saat mode uji menjadi aktif.
  useEffect(() => {
    if (!deviceId || !active) return;
    let alive = true;
    apiFetch(`/api/devices/${deviceId}/test-readings?limit=60`, { token: authToken })
      .then((json) => {
        const list = json?.readings ?? json?.data?.readings ?? json?.data;
        if (!alive || !Array.isArray(list) || list.length === 0) return;
        const rows = list.map(normalizeFrame).filter(Boolean)
          .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        setLog((cur) => (cur.length > 0 ? cur : rows.slice(0, MAX_LOG)));
        if (!latestRef.current) {
          latestRef.current = rows[0];
          setLatest(rows[0]);
        }
      })
      .catch((err) => console.warn('[useTestStream] gagal memuat test-readings:', err.message));
    return () => { alive = false; };
  }, [deviceId, authToken, active]);

  // Stream live via socket.
  useEffect(() => {
    if (!deviceId) return;
    const { on, offAll } = listenSocket();

    on('sensor:data', (payload) => {
      const frame = normalizeFrame(payload);
      if (!frame || !sameDevice(frame.device_id, deviceId)) return;
      const isTest = frame.source === 'test' || frame.mode === 'test';
      if (!isTest && !activeRef.current) return;
      if (lastKeyRef.current === frame.key) return;
      lastKeyRef.current = frame.key;

      if (isTest) setLastTestFrameAt(Date.now());
      setPrev(latestRef.current);
      latestRef.current = frame;
      setLatest(frame);
      setFrameCount((c) => c + 1);
      if (!pausedRef.current) {
        setLog((cur) => [frame, ...cur].slice(0, MAX_LOG));
      }
    });

    return offAll;
  }, [deviceId]);

  const clear = useCallback(() => {
    setLog([]);
    setFrameCount(0);
  }, []);

  // Stabilitas pantulan & median jarak (maks 60 frame terakhir).
  const metrics = useMemo(() => {
    const vals = log.slice(0, 60)
      .filter((r) => !r.sensor_error)
      .map((r) => r.raw_distance_cm)
      .filter((v) => v != null && v > 50 && v < 2000);
    if (vals.length < 3) return null;

    const sorted = [...vals].sort((a, b) => a - b);
    const spread = sorted[sorted.length - 1] - sorted[0];
    const median = sorted[Math.floor(sorted.length / 2)];
    const stabilityScore = Math.max(10, Math.min(100, Math.round(100 - spread * 15)));

    let tone = { status: 'OPTIMAL', label: 'Sangat stabil', color: '#16a34a', bg: '#f0fdf4', border: '#86efac',
      advice: 'Pantulan echo ultrasonik stabil dan pembacaan jarak konsisten.' };
    if (spread > 2.0) {
      tone = { status: 'POOR', label: 'Fluktuasi tinggi', color: '#dc2626', bg: '#fef2f2', border: '#fecaca',
        advice: 'Variasi > 2 cm. Periksa apakah sensor terhalang pipa/braket atau terjadi riak air kuat.' };
    } else if (spread > 0.6) {
      tone = { status: 'FAIR', label: 'Cukup stabil', color: '#d97706', bg: '#fffbeb', border: '#fde68a',
        advice: 'Variasi 0.6 - 2.0 cm. Kencangkan braket sensor dan pastikan permukaan air tenang.' };
    }

    return { sampleCount: vals.length, spread, median, stabilityScore, ...tone };
  }, [log]);

  // Porsi blind spot dari 30 frame terakhir; peringatan bila dominan (>= 50%).
  const blindWarning = useMemo(() => {
    const recent = log.slice(0, BLIND_WINDOW);
    if (recent.length < BLIND_MIN_FRAMES) return null;
    const blind = recent.filter((r) => r.sensor_error === 'BLIND_SPOT' || isBlindSpot(r.raw_distance_cm)).length;
    return blind * 2 >= recent.length ? { blind, total: recent.length } : null;
  }, [log]);

  return { log, latest, prev, frameCount, paused, setPaused, clear, metrics, blindWarning, lastTestFrameAt };
}
