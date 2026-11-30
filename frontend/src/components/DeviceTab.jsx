import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Sliders,
  Save,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Calculator,
  ShieldCheck,
  ShieldAlert,
  Cpu,
  Radio,
  HardDrive,
  RotateCcw,
  HardDriveDownload,
  AlertTriangle,
  Activity,
  HelpCircle,
  X,
  Info,
  Clock,
  Target,
  Send,
} from 'lucide-react';
import {
  calcWaterLevel,
  isDeviceOnline,
  normalizeModeState,
  isModeApplied,
  isPast,
  formatInterval,
  formatWibClock
} from '../lib/device';
import { apiFetch } from '../lib/api';
import { listenSocket } from '../lib/socket';
import useTestStream from '../lib/useTestStream';
import DeviceLivePanel from './DeviceLivePanel';

// Preset interval mode normal (menit) & durasi mode uji (menit)
const INTERVAL_PRESETS_MIN = [5, 15, 30, 60, 120];
const TEST_DURATIONS_MIN = [1, 5, 10, 30];

const COMMAND_LABELS = {
  set_mode: 'Ubah mode',
  restart: 'Restart',
  calibrate: 'Kalibrasi',
  sensor_power: 'Daya sensor',
  resend: 'Kirim ulang data'
};

const sameDevice = (a, b) =>
  !!a && !!b && (a === b || String(a).replace(/\s+/g, '-') === String(b).replace(/\s+/g, '-'));

// Tanggal WIB "YYYY-MM-DD" dari epoch ms
function wibDateString(ms) {
  const d = new Date(ms + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function describeMode(mode, intervalSec, testDurationSec) {
  if (!mode) return 'tidak dilaporkan';
  if (mode === 'test') return testDurationSec ? `Mode uji (${formatInterval(testDurationSec)})` : 'Mode uji';
  return `Normal, tiap ${formatInterval(intervalSec)}`;
}

const STATUS_TONE = {
  ok:      { bg: '#ecfdf5', border: '#a7f3d0', fg: '#059669' },
  wait:    { bg: '#fffbeb', border: '#fde68a', fg: '#b45309' },
  bad:     { bg: '#fef2f2', border: '#fecaca', fg: '#dc2626' },
  neutral: { bg: '#f8fafc', border: '#e2e8f0', fg: '#475569' }
};

function InfoTile({ label, value, sub, tone = 'neutral' }) {
  const t = STATUS_TONE[tone] || STATUS_TONE.neutral;
  return (
    <div style={{ padding: '12px 14px', borderRadius: '10px', background: t.bg, border: `1px solid ${t.border}` }}>
      <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b' }}>{label}</span>
      <div className="mono-text" style={{ fontSize: '0.95rem', fontWeight: 800, color: t.fg, marginTop: '5px' }}>{value}</div>
      {sub ? <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '3px' }}>{sub}</div> : null}
    </div>
  );
}

function Feedback({ fb, style }) {
  if (!fb) return null;
  const ok = fb.type === 'success';
  return (
    <div style={{
      padding: '10px 14px', borderRadius: '8px', display: 'flex', alignItems: 'center', gap: '8px',
      fontSize: '0.82rem', fontWeight: 600,
      background: ok ? '#ecfdf5' : '#fef2f2',
      border: `1px solid ${ok ? '#a7f3d0' : '#fecaca'}`,
      color: ok ? '#059669' : '#dc2626',
      ...style
    }}>
      {ok ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
      <span>{fb.text}</span>
    </div>
  );
}

// ===========================================================================
//  Komponen diagnostik: aturan "null BUKAN sehat"
// ===========================================================================
//  Seluruh perbaikan ini berangkat dari satu masalah: firmware melaporkan
//  nilai kesehatan yang di-hardcode "sehat", sehingga dashboard tetap hijau
//  pada alat yang kartunya tidak terpasang. Dua komponen di bawah memastikan
//  kesalahan itu tidak terulang di sisi UI: data yang tidak dilaporkan
//  dirender ABU-ABU dengan teks eksplisit, tidak pernah hijau.
// ===========================================================================

// Kode gagal jaringan dari firmware (PubSubClient state(), -100 = WiFi gagal)
const NET_RC_LABEL = {
  '-100': 'WiFi tidak tersambung',
  '-4': 'server tidak menjawab',
  '-3': 'koneksi terputus',
  '-2': 'server tak terjangkau',
  '-1': 'terputus',
  '1': 'protokol ditolak',
  '2': 'ID ditolak',
  '3': 'broker tidak tersedia',
  '4': 'user/password salah',
  '5': 'tidak diizinkan'
};

function netStatusText(d) {
  if (d.net_fail_wakes == null) return null;
  if (Number(d.net_fail_wakes) === 0) return 'lancar';
  const reason = NET_RC_LABEL[String(d.net_last_rc)] || `kode ${d.net_last_rc}`;
  return `sempat gagal ${d.net_fail_wakes}x: ${reason}`;
}

const msToSec = (ms) => (ms != null ? Math.round(Number(ms) / 100) / 10 : null);

const DIAG_TONE = {
  ok:      { bg: '#ecfdf5', border: '#a7f3d0', fg: '#059669' },
  bad:     { bg: '#fef2f2', border: '#fecaca', fg: '#dc2626' },
  unknown: { bg: '#f8fafc', border: '#cbd5e1', fg: '#94a3b8' },
  neutral: { bg: '#f8fafc', border: '#e2e8f0', fg: '#475569' }
};

function DiagTile({ icon: Icon, label, state, value, neutralWhenFalse = false }) {
  // state === null/undefined -> TIDAK DILAPORKAN, bukan sehat.
  const tone = state === true ? DIAG_TONE.ok
    : state === false ? (neutralWhenFalse ? DIAG_TONE.neutral : DIAG_TONE.bad)
    : DIAG_TONE.unknown;

  return (
    <div style={{
      padding: '12px 14px', borderRadius: '10px',
      background: tone.bg, border: `1px solid ${tone.border}`
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        {Icon ? <Icon size={15} color={tone.fg} style={{ flexShrink: 0 }} /> : null}
        <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>{label}</span>
      </div>
      <div className="mono-text" style={{
        fontSize: '0.92rem', fontWeight: 800, color: tone.fg, marginTop: '6px'
      }}>
        {value != null && value !== '' ? value : 'tidak dilaporkan'}
      </div>
    </div>
  );
}

function DiagCounter({ label, value, alertAbove, alertBelow }) {
  const num = value != null && value !== '' ? Number(value) : null;
  let tone = DIAG_TONE.neutral;
  if (num === null || Number.isNaN(num)) {
    tone = DIAG_TONE.unknown;
  } else if (alertAbove != null && num > alertAbove) {
    tone = DIAG_TONE.bad;
  } else if (alertBelow != null && num < alertBelow) {
    tone = DIAG_TONE.bad;
  }

  return (
    <div style={{
      padding: '12px 14px', borderRadius: '10px',
      background: tone.bg, border: `1px solid ${tone.border}`
    }}>
      <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>{label}</span>
      <div className="mono-text" style={{
        fontSize: '1.15rem', fontWeight: 800, color: tone.fg, marginTop: '4px'
      }}>
        {num !== null && !Number.isNaN(num) ? num : '--'}
      </div>
    </div>
  );
}

export default function DeviceTab({
  device,
  currentUser,
  latestReading,
  onCalibrationUpdated,
  authToken
}) {
  const isAdmin = currentUser?.role === 'admin';
  const deviceId = device?.device_id;

  // --- Calibration State ---
  const [formData, setFormData] = useState({
    sensor_height_cm: 600.0,
    offset_cm: 0.0,
    slope: 1.0
  });

  const [loadingCalib, setLoadingCalib] = useState(false);
  const [calibFeedback, setCalibFeedback] = useState(null);
  const [activeInfoField, setActiveInfoField] = useState(null);

  const calibInfoDescriptions = {
    sensor_height: {
      title: 'Tinggi Sensor ke Dasar Sungai / Peil Nol (cm)',
      image: '/sensor-calibration-diagram.jpg',
      desc: 'Jarak fisik vertikal dari bibir bawah sensor ultrasonik A16 sampai ke dasar sungai / datum nol meter peil schaal. Nilai ini menjadi tinggi acuan statis di server web untuk mengonversi data jarak mentah menjadi Tinggi Muka Air (TMA).',
      example: 'TMA = Tinggi Sensor Acuan (H) - Jarak Sensor ke Air (D). Contoh: Diukur dengan meteran dari bibir sensor ke dasar sungai adalah 600 cm (6.00 m). Jika sensor mendeteksi jarak muka air 420 cm, maka Ketinggian Air = 600 - 420 = 180 cm (1.80 m).'
    },
    offset: {
      title: 'Offset Elevasi (cm)',
      image: '/offset-calibration-diagram.jpg',
      desc: 'Nilai koreksi tetap (+ atau -) untuk mengompensasi pergeseran datum atau deviasi pembacaan awal (zero-point error). Digunakan jika hasil pembacaan sensor memiliki selisih tetap terhadap mistar ukur fisik / peil schaal acuan.',
      example: 'Gunakan nilai (+) jika pembacaan sensor lebih rendah dari acuan (contoh: 138.8 cm vs 140.0 cm -> offset +1.2 cm). Gunakan nilai (-) jika pembacaan sensor lebih tinggi dari acuan (contoh: 141.2 cm vs 140.0 cm -> offset -1.2 cm).'
    },
    slope: {
      title: 'Faktor Pengali (Slope)',
      image: '/slope-calibration-diagram.jpg',
      desc: 'Koefisien linear untuk menyesuaikan skala jarak gelombang sensor jika kesalahan (error) bertambah seiring jarak akibat propagasi gelombang atau temperatur udara.',
      example: 'Rumus: Jarak Terkoreksi = Jarak Sensor × Slope. Nilai default adalah 1.0000. Biarkan default kecuali pengujian kalibrasi multi-titik membuktikan adanya deviasi skala yang meregang.'
    }
  };

  // --- Diagnostics & Alerts State ---
  const [alerts, setAlerts] = useState([]);
  const [diagnostics, setDiagnostics] = useState(null);
  const [actionFeedback, setActionFeedback] = useState(null);
  const [isSpinningAlerts, setIsSpinningAlerts] = useState(false);
  const [isSpinningDiag, setIsSpinningDiag] = useState(false);

  // --- Mode Operasi (desired vs reported, GET/POST /mode) ---
  const [modeState, setModeState] = useState(null);
  const [modeChoice, setModeChoice] = useState('normal');
  const [intervalMin, setIntervalMin] = useState('15');
  const [testDurationMin, setTestDurationMin] = useState(5);
  const [loadingMode, setLoadingMode] = useState(false);
  const [modeFeedback, setModeFeedback] = useState(null);
  const modeFormInitRef = useRef(null);
  const [now, setNow] = useState(() => Date.now());

  // --- Panel live & perintah ---
  const [liveFeedback, setLiveFeedback] = useState(null);
  const [endingTest, setEndingTest] = useState(false);
  const [powerLoading, setPowerLoading] = useState(false);
  const [cmdLoading, setCmdLoading] = useState(false);
  const [cmdFeedback, setCmdFeedback] = useState(null);
  const [resendDate, setResendDate] = useState(() => wibDateString(Date.now() - 86400000));

  const fetchAlerts = useCallback(async () => {
    if (!deviceId) return;
    try {
      const json = await apiFetch(`/api/alerts/${deviceId}?status=active`, { token: authToken });
      setAlerts(json.data);
    } catch (e) {
      console.error('Error fetching alerts:', e);
    }
  }, [deviceId, authToken]);

  const fetchDiagnostics = useCallback(async () => {
    if (!deviceId) return;
    try {
      const json = await apiFetch(`/api/diagnostics/${deviceId}`, { token: authToken });
      if (json.data.length > 0) {
        setDiagnostics(json.data[0]);
      }
    } catch (e) {
      console.error('Error fetching diagnostics:', e);
    }
  }, [deviceId, authToken]);

  const fetchMode = useCallback(async () => {
    if (!deviceId) return;
    try {
      const json = await apiFetch(`/api/devices/${deviceId}/mode`, { token: authToken });
      setModeState(normalizeModeState(json));
    } catch (e) {
      console.error('Error fetching mode:', e);
    }
  }, [deviceId, authToken]);

  const handleRefreshAlerts = async () => {
    setIsSpinningAlerts(true);
    try {
      await fetchAlerts();
    } finally {
      setTimeout(() => {
        setIsSpinningAlerts(false);
      }, 750);
    }
  };

  const handleRefreshDiagnostics = async () => {
    setIsSpinningDiag(true);
    try {
      await fetchDiagnostics();
    } finally {
      setTimeout(() => {
        setIsSpinningDiag(false);
      }, 750);
    }
  };

  // Penyebab boot. Memakai fallback ke string mentah (bukan undefined) supaya
  // nilai baru dari firmware tidak pernah menghasilkan sel kosong di UI.
  const bootReasonInfo = (() => {
    const map = {
      DEEPSLEEP_WAKE: { label: 'Bangun terjadwal - operasi normal', concerning: false },
      POWERON_RESET: { label: 'Dinyalakan dari kondisi mati', concerning: false },
      SW_RESTART: { label: 'Restart atas perintah (portal/MQTT)', concerning: false },
      WDT_RESET: { label: 'Reboot dipaksa watchdog - firmware pernah menggantung', concerning: true },
      BROWNOUT_RST: { label: 'Reboot akibat tegangan drop - periksa baterai & rangkaian daya', concerning: true },
      SW_CPU_RESET: { label: 'Reboot akibat panic firmware', concerning: true },
      OTHER_RESET: { label: 'Penyebab boot tidak dikenali', concerning: true }
    };
    const raw = diagnostics?.boot_reason;
    if (!raw) return { label: 'Penyebab boot tidak dilaporkan', concerning: false };
    return map[raw] || { label: `Penyebab boot: ${raw}`, concerning: false };
  })();

  const diagHasConcern = !!diagnostics && (
    bootReasonInfo.concerning ||
    diagnostics.sd_card_ok === false ||
    diagnostics.sensor_ok === false ||
    Number(diagnostics.write_fail_count) > 0 ||
    Number(diagnostics.watchdog_count) > 0 ||
    Number(diagnostics.brownout_count) > 0 ||
    Number(diagnostics.panic_count) > 0
  );

  // Data awal per perangkat. Sengaja tidak bergantung pada objek `device`
  // utuh: objek itu diperbarui pada setiap frame socket (1 dtk saat mode uji).
  useEffect(() => {
    if (!deviceId) return;
    fetchAlerts();
    fetchDiagnostics();
    fetchMode();
    const poll = setInterval(fetchMode, 60000);
    return () => clearInterval(poll);
  }, [deviceId, fetchAlerts, fetchDiagnostics, fetchMode]);

  // Isi ulang form kalibrasi hanya bila nilai kalibrasi di server berubah.
  useEffect(() => {
    if (!deviceId) return;
    setFormData({
      sensor_height_cm: Number(device?.sensor_height_cm) || 600.0,
      offset_cm: Number(device?.calibrated_offset) || 0.0,
      slope: Number(device?.calibrated_slope) || 1.0
    });
  }, [deviceId, device?.sensor_height_cm, device?.calibrated_offset, device?.calibrated_slope]);

  // Isi form mode sekali per perangkat dari desired state.
  useEffect(() => {
    if (!modeState || modeFormInitRef.current === deviceId) return;
    modeFormInitRef.current = deviceId;
    const sec = modeState.desired.interval_sec || Number(device?.sampling_interval_sec) || 900;
    setIntervalMin(String(Math.min(1440, Math.max(1, Math.round(sec / 60)))));
  }, [modeState, deviceId, device?.sampling_interval_sec]);

  // Socket: `device:mode` -> segarkan state mode; data live (bukan uji)
  // berarti perangkat baru bangun -> reported mungkin berubah.
  useEffect(() => {
    if (!deviceId) return;
    const { on, offAll } = listenSocket();
    let timer = null;
    const refreshSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(fetchMode, 1500);
    };

    on('device:mode', (payload) => {
      if (!payload || !sameDevice(payload.device_id || payload.deviceId, deviceId)) return;
      if (payload.desired || payload.reported) {
        const partial = normalizeModeState(payload);
        setModeState((prev) => ({
          ...(prev || partial),
          ...(payload.desired ? { desired: partial.desired } : {}),
          ...(payload.reported ? { reported: partial.reported } : {}),
          ...(payload.last_seen ? { last_seen: partial.last_seen } : {}),
          ...(payload.next_wake_estimate ? { next_wake_estimate: partial.next_wake_estimate } : {})
        }));
      }
      refreshSoon();
    });

    on('sensor:data', (data) => {
      const d = data?.data && typeof data.data === 'object' ? data.data : data;
      if (!d || !sameDevice(d.device_id || data?.device_id, deviceId)) return;
      if (d.source === 'test' || d.mode === 'test') return;
      refreshSoon();
    });

    return () => {
      clearTimeout(timer);
      offAll();
    };
  }, [deviceId, fetchMode]);

  // --- Turunan state mode ---
  const desired = modeState?.desired || {
    mode: 'normal',
    interval_sec: Number(device?.sampling_interval_sec) || null,
    test_duration_sec: null,
    expires_at: null,
    applied_at: null
  };
  const reported = modeState?.reported || { mode: null, interval_sec: null, at: null };
  const lastSeen = modeState?.last_seen || device?.last_seen || null;
  const nextWake = modeState?.next_wake_estimate || null;
  // `in_sync` dari backend diutamakan; fallback ke perbandingan lokal.
  const applied = modeState?.in_sync ?? isModeApplied(desired, reported);
  const desiredTestExpired = desired.mode === 'test' && isPast(desired.expires_at) && reported.mode !== 'test';
  const modeTestActive = reported.mode === 'test' || (desired.mode === 'test' && !desiredTestExpired);

  const stream = useTestStream(deviceId, authToken, modeTestActive);
  const testActive = modeTestActive || (now - stream.lastTestFrameAt < 5000);

  // Jam lokal: 1 dtk saat uji (hitung mundur), 30 dtk saat normal.
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), testActive ? 1000 : 30000);
    return () => clearInterval(t);
  }, [testActive]);

  const online = isDeviceOnline(lastSeen);
  const lateIntervalSec = reported.interval_sec || desired.interval_sec || 900;
  const overdue = !online && !!lastSeen && (now - new Date(lastSeen).getTime()) > (lateIntervalSec * 2 + 300) * 1000;
  // Akhir uji: dari backend bila ada, atau perkiraan applied_at + durasi.
  const testUntilMs = modeState?.test_until
    ? new Date(modeState.test_until).getTime()
    : (desired.mode === 'test' && applied && desired.applied_at && desired.test_duration_sec)
      ? new Date(desired.applied_at).getTime() + desired.test_duration_sec * 1000
      : null;
  const remainingSec = testUntilMs && !Number.isNaN(testUntilMs) ? Math.max(0, Math.round((testUntilMs - now) / 1000)) : null;
  const firmwareVersion = modeState?.firmware_version || device?.firmware_version || diagnostics?.firmware_version || null;

  let applyStatus = null;
  if (modeState) {
    if (applied) {
      applyStatus = { tone: 'ok', text: `Diterapkan ${formatWibClock(desired.applied_at || reported.at || lastSeen)}` };
    } else if (desiredTestExpired) {
      applyStatus = { tone: 'bad', text: 'Perintah mode uji kedaluwarsa sebelum perangkat bangun. Kirim ulang bila masih diperlukan.' };
    } else if (online) {
      applyStatus = { tone: 'wait', text: 'Menunggu konfirmasi perangkat...' };
    } else if (nextWake) {
      applyStatus = {
        tone: 'wait',
        text: `Menunggu perangkat bangun (±${formatWibClock(nextWake)})${isPast(nextWake) ? ' - melewati perkiraan' : ''}`
      };
    } else {
      applyStatus = { tone: 'wait', text: 'Menunggu perangkat bangun' };
    }
  }

  // --- Kalkulasi simulasi kalibrasi ---
  // Saat mode uji, gunakan frame live terbaru sebagai jarak acuan simulasi.
  const liveRaw = testActive ? stream.latest?.raw_distance_cm : null;
  const rawDist = liveRaw != null
    ? Number(liveRaw)
    : latestReading?.raw_distance_cm != null ? Number(latestReading.raw_distance_cm) : 420.0;
  const currentHeight = Number(device?.sensor_height_cm) || 600.0;
  const currentOffset = Number(device?.calibrated_offset) || 0.0;
  const currentSlope = Number(device?.calibrated_slope) || 1.0;
  const currentCalcLevel = +calcWaterLevel(rawDist, { height: currentHeight, offset: currentOffset, slope: currentSlope }).toFixed(2);

  const simHeight = Number(formData.sensor_height_cm) || 600.0;
  const simOffset = Number(formData.offset_cm) || 0.0;
  const simSlope = Number(formData.slope) || 1.0;
  const simCalcLevel = +calcWaterLevel(rawDist, { height: simHeight, offset: simOffset, slope: simSlope }).toFixed(2);
  const deltaLevel = +(simCalcLevel - currentCalcLevel).toFixed(2);

  const handleCalibrationSubmit = async (e) => {
    e.preventDefault();
    if (!deviceId) return;
    setLoadingCalib(true);
    setCalibFeedback(null);

    try {
      await apiFetch(`/api/calibration/${deviceId}`, { token: authToken, method: 'POST', body: formData });
      setCalibFeedback({ type: 'success', text: 'Parameter kalibrasi disimpan di server dan akan dikirim ke perangkat saat terhubung.' });
      if (onCalibrationUpdated) onCalibrationUpdated();
    } catch (err) {
      setCalibFeedback({ type: 'error', text: err.message });
    } finally {
      setLoadingCalib(false);
    }
  };

  const handleTakeLiveH = () => {
    if (!stream.metrics) return;
    setFormData((prev) => ({ ...prev, sensor_height_cm: Number(stream.metrics.median.toFixed(1)) }));
    setCalibFeedback({
      type: 'success',
      text: `H diisi ${stream.metrics.median.toFixed(1)} cm dari median ${stream.metrics.sampleCount} frame live. Klik "Simpan Konfigurasi Sensor" untuk menerapkan.`
    });
  };

  const handleResolveAlert = async (alertId) => {
    try {
      await apiFetch(`/api/alerts/${alertId}/resolve`, {
        token: authToken,
        method: 'PATCH',
        body: { resolved_by: 'Operator AWLR' }
      });
      setActionFeedback('Peringatan telah diselesaikan');
      fetchAlerts();
      setTimeout(() => setActionFeedback(null), 3500);
    } catch (e) {
      console.error('Error resolving alert:', e);
    }
  };

  // POST /mode lalu perbarui state (pakai respons bila memuat desired)
  const postMode = async (body) => {
    const json = await apiFetch(`/api/devices/${deviceId}/mode`, { token: authToken, method: 'POST', body });
    if (json?.desired || json?.data?.desired) {
      setModeState(normalizeModeState(json));
    } else {
      setModeState((prev) => prev ? {
        ...prev,
        desired: {
          ...prev.desired,
          mode: body.mode,
          interval_sec: body.interval_sec ?? prev.desired.interval_sec,
          test_duration_sec: body.duration_sec ?? prev.desired.test_duration_sec,
          expires_at: null,
          applied_at: null
        },
        in_sync: false
      } : prev);
    }
    fetchMode();
    return json;
  };

  const handleApplyMode = async () => {
    if (!deviceId) return;
    let body;
    if (modeChoice === 'test') {
      if (!isAdmin) return;
      body = { mode: 'test', duration_sec: testDurationMin * 60 };
    } else {
      const min = Number(intervalMin);
      if (!Number.isInteger(min) || min < 1 || min > 1440) {
        setModeFeedback({ type: 'error', text: 'Interval harus bilangan bulat 1 - 1440 menit.' });
        return;
      }
      body = { mode: 'normal', interval_sec: min * 60 };
    }

    setLoadingMode(true);
    setModeFeedback(null);
    try {
      const json = await postMode(body);
      setModeFeedback({
        type: 'success',
        text: json?.message || (body.mode === 'test'
          ? `Mode uji ${testDurationMin} menit dijadwalkan.`
          : `Interval ${formatInterval(body.interval_sec)} dijadwalkan.`)
      });
    } catch (err) {
      setModeFeedback({ type: 'error', text: err.message });
    } finally {
      setLoadingMode(false);
      setTimeout(() => setModeFeedback(null), 6000);
    }
  };

  const handleEndTest = async () => {
    if (!deviceId || !isAdmin) return;
    setEndingTest(true);
    setLiveFeedback(null);
    try {
      const intervalSec = desired.interval_sec || Number(device?.sampling_interval_sec) || 900;
      const json = await postMode({ mode: 'normal', interval_sec: intervalSec });
      setLiveFeedback({ type: 'success', text: json?.message || 'Perintah akhiri uji dikirim. Perangkat kembali ke siklus normal.' });
    } catch (err) {
      setLiveFeedback({ type: 'error', text: err.message });
    } finally {
      setEndingTest(false);
      setTimeout(() => setLiveFeedback(null), 6000);
    }
  };

  const handleSensorPower = async (power) => {
    if (!deviceId || !isAdmin) return;
    setPowerLoading(true);
    setLiveFeedback(null);
    try {
      const json = await apiFetch(`/api/devices/${deviceId}/sensor-power`, { token: authToken, method: 'POST', body: { power } });
      setLiveFeedback({ type: 'success', text: json?.message || `Perintah daya sensor ${power ? 'ON' : 'OFF'} dikirim.` });
    } catch (err) {
      setLiveFeedback({ type: 'error', text: err.message });
    } finally {
      setPowerLoading(false);
      setTimeout(() => setLiveFeedback(null), 5000);
    }
  };

  const runCommand = async (path, body, fallbackText) => {
    setCmdLoading(true);
    setCmdFeedback(null);
    try {
      const json = await apiFetch(path, { token: authToken, method: 'POST', body });
      setCmdFeedback({ type: 'success', text: json?.message || fallbackText });
      fetchMode();
    } catch (err) {
      setCmdFeedback({ type: 'error', text: err.message });
    } finally {
      setCmdLoading(false);
      setTimeout(() => setCmdFeedback(null), 6000);
    }
  };

  const handleRestart = () => {
    if (!deviceId) return;
    if (!window.confirm(`Restart perangkat ${deviceId}? Perintah dijalankan saat perangkat bangun berikutnya.`)) return;
    runCommand(`/api/devices/${deviceId}/restart`, undefined, 'Perintah restart diantrekan.');
  };

  const handleResend = () => {
    if (!deviceId || !resendDate) return;
    const ms = Date.parse(`${resendDate}T00:00:00+07:00`);
    if (Number.isNaN(ms)) {
      setCmdFeedback({ type: 'error', text: 'Tanggal tidak valid.' });
      return;
    }
    // Perangkat mengirim record dengan ts > from, jadi mundur 1 dtk agar 00:00 ikut.
    const from = Math.floor(ms / 1000) - 1;
    runCommand(`/api/devices/${deviceId}/resend`, { from }, `Permintaan kirim ulang data sejak ${resendDate} diantrekan.`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '28px' }}>

      {/* ========================================================= */}
      {/* STATUS PERANGKAT                                          */}
      {/* ========================================================= */}
      <div className="corporate-card" style={{ padding: '24px 28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Cpu size={20} color="#003882" />
            <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>Status Perangkat</h3>
          </div>
          <button
            onClick={fetchMode}
            className="btn btn-secondary"
            style={{ padding: '6px 12px', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={13} />
            <span>Segarkan Status</span>
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
          <InfoTile
            label="Kondisi"
            tone={online ? 'ok' : overdue ? 'bad' : 'neutral'}
            value={online ? (reported.mode === 'test' ? 'Online (mode uji)' : 'Online') : overdue ? 'Tidak melapor' : 'Tidur (deep sleep)'}
            sub={overdue ? 'Melewati 2x interval tanpa data' : null}
          />
          <InfoTile
            label="Terakhir terlihat"
            value={lastSeen ? formatWibClock(lastSeen) : '--'}
            sub={lastSeen ? `${new Date(lastSeen).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB` : 'belum pernah'}
          />
          <InfoTile
            label="Perkiraan bangun berikutnya"
            value={nextWake ? `±${formatWibClock(nextWake)}` : '--'}
            tone={nextWake && isPast(nextWake) && !online ? 'wait' : 'neutral'}
            sub={nextWake && isPast(nextWake) && !online ? 'melewati perkiraan' : null}
          />
          <InfoTile
            label="Mode dilaporkan"
            value={describeMode(reported.mode, reported.interval_sec)}
            sub={reported.at ? `dilaporkan ${formatWibClock(reported.at)}` : null}
          />
          <InfoTile label="Versi firmware" value={firmwareVersion || 'tidak dilaporkan'} />
        </div>
      </div>

      {/* ========================================================= */}
      {/* MODE OPERASI (NORMAL / UJI)                               */}
      {/* ========================================================= */}
      <div className="corporate-card" style={{ padding: '24px 28px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{
            width: '42px', height: '42px', borderRadius: '10px', background: '#e0f2fe',
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#0284c7'
          }}>
            <Activity size={22} />
          </div>
          <div>
            <h3 style={{ fontSize: '1.2rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>Mode Operasi</h3>
            <p style={{ fontSize: '0.82rem', color: '#64748b', margin: '3px 0 0 0' }}>
              Perubahan disimpan di server dan diterapkan saat perangkat bangun dari deep sleep berikutnya.
            </p>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '14px', marginTop: '18px' }}>
          {/* Opsi Normal */}
          <label style={{
            border: modeChoice === 'normal' ? '2px solid #0284c7' : '1px solid #e2e8f0',
            background: modeChoice === 'normal' ? '#f0f9ff' : '#ffffff',
            borderRadius: '12px', padding: '16px', cursor: 'pointer', display: 'block'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input type="radio" name="mode-choice" checked={modeChoice === 'normal'} onChange={() => setModeChoice('normal')} />
              <span style={{ fontSize: '0.98rem', fontWeight: 800, color: '#0f172a' }}>Normal (deep sleep)</span>
            </div>
            <div style={{ fontSize: '0.76rem', color: '#64748b', margin: '4px 0 10px 24px' }}>
              Baca sensor, kirim data, lalu tidur selama interval.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginLeft: '24px' }}>
              {INTERVAL_PRESETS_MIN.map((m) => {
                const sel = Number(intervalMin) === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => { setModeChoice('normal'); setIntervalMin(String(m)); }}
                    style={{
                      border: sel ? '1px solid #0284c7' : '1px solid #e2e8f0',
                      background: sel ? '#0284c7' : '#ffffff', color: sel ? '#ffffff' : '#475569',
                      padding: '5px 10px', borderRadius: '6px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer'
                    }}
                  >
                    {formatInterval(m * 60)}
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px', marginLeft: '24px' }}>
              <input
                type="number"
                min="1"
                max="1440"
                step="1"
                className="corporate-input"
                style={{ width: '110px', fontWeight: 800, color: '#003882' }}
                value={intervalMin}
                onFocus={() => setModeChoice('normal')}
                onChange={(e) => setIntervalMin(e.target.value)}
              />
              <span style={{ fontSize: '0.8rem', color: '#64748b', fontWeight: 600 }}>menit (1 - 1440)</span>
            </div>
          </label>

          {/* Opsi Mode Uji */}
          <label style={{
            border: modeChoice === 'test' ? '2px solid #16a34a' : '1px solid #e2e8f0',
            background: modeChoice === 'test' ? '#f0fdf4' : '#ffffff',
            borderRadius: '12px', padding: '16px', cursor: isAdmin ? 'pointer' : 'not-allowed',
            display: 'block', opacity: isAdmin ? 1 : 0.6
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="radio"
                name="mode-choice"
                checked={modeChoice === 'test'}
                disabled={!isAdmin}
                onChange={() => setModeChoice('test')}
              />
              <span style={{ fontSize: '0.98rem', fontWeight: 800, color: '#0f172a' }}>Mode Uji (stream 1 detik)</span>
              <Radio size={15} color="#16a34a" />
            </div>
            <div style={{ fontSize: '0.76rem', color: '#64748b', margin: '4px 0 10px 24px' }}>
              {isAdmin
                ? 'Sensor tetap menyala dan data dikirim tiap detik. Data uji tidak disimpan ke riwayat.'
                : 'Hanya administrator yang dapat menjalankan mode uji.'}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginLeft: '24px' }}>
              {TEST_DURATIONS_MIN.map((m) => {
                const sel = testDurationMin === m;
                return (
                  <button
                    key={m}
                    type="button"
                    disabled={!isAdmin}
                    onClick={() => { setModeChoice('test'); setTestDurationMin(m); }}
                    style={{
                      border: sel ? '1px solid #16a34a' : '1px solid #e2e8f0',
                      background: sel ? '#16a34a' : '#ffffff', color: sel ? '#ffffff' : '#475569',
                      padding: '5px 10px', borderRadius: '6px', fontSize: '0.76rem', fontWeight: 700,
                      cursor: isAdmin ? 'pointer' : 'not-allowed'
                    }}
                  >
                    {m} menit
                  </button>
                );
              })}
            </div>
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '14px', marginTop: '18px' }}>
          <div style={{ fontSize: '0.8rem', color: '#475569', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span>
              Diinginkan: <strong>{describeMode(desired.mode, desired.interval_sec, desired.test_duration_sec)}</strong>
              {' '}&bull; Dilaporkan: <strong>{describeMode(reported.mode, reported.interval_sec)}</strong>
            </span>
            {applyStatus && (
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: '6px', alignSelf: 'flex-start',
                padding: '4px 10px', borderRadius: '20px', fontSize: '0.76rem', fontWeight: 700,
                background: STATUS_TONE[applyStatus.tone].bg,
                border: `1px solid ${STATUS_TONE[applyStatus.tone].border}`,
                color: STATUS_TONE[applyStatus.tone].fg
              }}>
                {applyStatus.tone === 'ok' ? <CheckCircle2 size={13} /> : <Clock size={13} />}
                {applyStatus.text}
              </span>
            )}
          </div>

          <button
            onClick={handleApplyMode}
            disabled={loadingMode || (modeChoice === 'test' && !isAdmin)}
            className="btn btn-primary"
            style={{ padding: '10px 24px', fontSize: '0.88rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <Save size={16} />
            <span>{loadingMode ? 'Mengirim...' : 'Terapkan'}</span>
          </button>
        </div>

        <Feedback fb={modeFeedback} style={{ marginTop: '14px' }} />
      </div>

      {/* ========================================================= */}
      {/* PANEL LIVE (HANYA SAAT MODE UJI AKTIF)                    */}
      {/* ========================================================= */}
      {testActive && (
        <DeviceLivePanel
          device={device}
          stream={stream}
          isAdmin={isAdmin}
          applied={reported.mode === 'test' || now - stream.lastTestFrameAt < 5000}
          remainingSec={remainingSec}
          onEndTest={handleEndTest}
          endingTest={endingTest}
          onSensorPower={handleSensorPower}
          powerLoading={powerLoading}
          feedback={liveFeedback}
        />
      )}

      {/* ========================================================= */}
      {/* KALIBRASI SENSOR AWLR (KHUSUS ADMINISTRATOR)               */}
      {/* ========================================================= */}
      {/* ========================================================= */}
      {isAdmin && (
        <div className="corporate-card" style={{ padding: '28px' }}>
        
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <div style={{
                width: '42px',
                height: '42px',
                borderRadius: '10px',
                background: '#edf2fc',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#003882'
              }}>
                <Sliders size={22} />
              </div>
              <div>
                <h2 style={{ fontSize: '1.35rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
                  Konfigurasi Parameter Sensor &amp; Hidrometri
                </h2>
                <p style={{ fontSize: '0.84rem', color: '#64748b', marginTop: '3px', marginBottom: 0 }}>
                  Penetapan tinggi acuan fisik tiang sensor ke dasar sungai sebagai basis kalkulasi Tinggi Muka Air (TMA)
                </p>
              </div>
            </div>
          </div>

          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            background: '#ecfdf5',
            color: '#059669',
            border: '1px solid #a7f3d0',
            padding: '6px 14px',
            borderRadius: '20px',
            fontSize: '0.78rem',
            fontWeight: 700
          }}>
            <ShieldCheck size={16} />
            <span>ATURAN SERVER AKTIF</span>
          </div>
        </div>

        {/* Feedback message */}
        {calibFeedback && (
          <div style={{
            marginTop: '20px',
            padding: '12px 18px',
            borderRadius: '10px',
            background: calibFeedback.type === 'success' ? '#ecfdf5' : '#fef2f2',
            color: calibFeedback.type === 'success' ? '#059669' : '#dc2626',
            border: `1px solid ${calibFeedback.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
            fontSize: '0.88rem',
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: '8px'
          }}>
            {calibFeedback.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
            {calibFeedback.text}
          </div>
        )}


        {/* Calibration Inputs & Real-time Live Simulator Grid */}
        <div style={{ 
          display: 'grid', 
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', 
          gap: '24px', 
          marginTop: '24px' 
        }}>
          
          {/* Left: Calibration Form */}
          <form onSubmit={handleCalibrationSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            
            {/* Input 1: Tinggi Acuan Sensor ke Dasar Sungai */}
            <div style={{
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '12px',
              padding: '18px',
              boxShadow: '0 1px 3px rgba(0,0,0,0.04)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 800, color: '#0f172a', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                  Tinggi Sensor ke Dasar Sungai (Tinggi Acuan H)
                </label>
                <button
                  type="button"
                  onClick={() => setActiveInfoField('sensor_height')}
                  title="Klik untuk melihat panduan pengukuran"
                  style={{
                    background: '#e0f2fe',
                    border: 'none',
                    borderRadius: '6px',
                    color: '#0284c7',
                    cursor: 'pointer',
                    padding: '3px 8px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontSize: '0.72rem',
                    fontWeight: 700
                  }}
                >
                  <HelpCircle size={13} />
                  <span>Panduan</span>
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ position: 'relative', flex: 1 }}>
                  <input
                    type="number"
                    step="0.1"
                    min="10"
                    max="3000"
                    className="corporate-input"
                    style={{ paddingRight: '48px', fontSize: '1.15rem', fontWeight: 800, color: '#003882' }}
                    value={formData.sensor_height_cm}
                    onChange={(e) => setFormData({ ...formData, sensor_height_cm: e.target.value })}
                    required
                  />
                  <span style={{
                    position: 'absolute',
                    right: '14px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    fontSize: '0.85rem',
                    fontWeight: 800,
                    color: '#64748b'
                  }}>
                    cm
                  </span>
                </div>
                <div style={{
                  background: '#f8fafc',
                  border: '1px solid #cbd5e1',
                  borderRadius: '8px',
                  padding: '9px 12px',
                  whiteSpace: 'nowrap',
                  fontSize: '0.85rem',
                  fontWeight: 700,
                  color: '#003882'
                }}>
                  = {((Number(formData.sensor_height_cm) || 0) / 100).toFixed(2)} m
                </div>
              </div>

              <div style={{ fontSize: '0.75rem', color: '#64748b', lineHeight: 1.45, marginTop: '8px' }}>
                Ukur jarak tegak lurus dengan meteran dari bibir bawah sensor ultrasonik A16 ke dasar sungai atau datum nol meter peil schaal saat tiang terpasang.
              </div>

              {testActive && (
                <button
                  type="button"
                  onClick={handleTakeLiveH}
                  disabled={!stream.metrics}
                  className="btn btn-secondary"
                  style={{
                    marginTop: '10px', width: '100%', padding: '8px 12px', fontSize: '0.8rem', fontWeight: 700,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
                    color: '#15803d', background: '#f0fdf4', borderColor: '#86efac'
                  }}
                  title="Isi H dengan median jarak mentah dari frame mode uji terbaru"
                >
                  <Target size={14} />
                  <span>
                    {stream.metrics
                      ? `Ambil H dari pembacaan live (${stream.metrics.median.toFixed(1)} cm)`
                      : 'Ambil H dari pembacaan live (menunggu minimal 3 frame valid)'}
                  </span>
                </button>
              )}
            </div>

            {/* Input 2 & 3: Offset & Slope */}
            <div style={{
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '12px',
              padding: '18px',
              boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px'
            }}>
              <div style={{ fontSize: '0.74rem', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Penyesuaian Tambahan (Opsional)
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                    <label style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', textTransform: 'uppercase' }}>
                      Offset Elevasi (cm)
                    </label>
                    <button
                      type="button"
                      onClick={() => setActiveInfoField('offset')}
                      style={{ background: 'none', border: 'none', color: '#0284c7', cursor: 'pointer', padding: '2px' }}
                    >
                      <HelpCircle size={14} />
                    </button>
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="-100"
                    max="100"
                    className="corporate-input"
                    value={formData.offset_cm}
                    onChange={(e) => setFormData({ ...formData, offset_cm: e.target.value })}
                    required
                  />
                  <span style={{ fontSize: '0.7rem', color: '#94a3b8', display: 'block', marginTop: '4px' }}>
                    Koreksi mistar (default: 0.0)
                  </span>
                </div>

                <div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                    <label style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', textTransform: 'uppercase' }}>
                      Faktor Pengali (Slope)
                    </label>
                    <button
                      type="button"
                      onClick={() => setActiveInfoField('slope')}
                      style={{ background: 'none', border: 'none', color: '#0284c7', cursor: 'pointer', padding: '2px' }}
                    >
                      <HelpCircle size={14} />
                    </button>
                  </div>
                  <input
                    type="number"
                    step="0.0001"
                    min="0.8"
                    max="1.2"
                    className="corporate-input"
                    value={formData.slope}
                    onChange={(e) => setFormData({ ...formData, slope: e.target.value })}
                    required
                  />
                  <span style={{ fontSize: '0.7rem', color: '#94a3b8', display: 'block', marginTop: '4px' }}>
                    Faktor skala (default: 1.0000)
                  </span>
                </div>
              </div>
            </div>

            <button 
              type="submit" 
              disabled={loadingCalib} 
              className="btn btn-primary"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                marginTop: '4px',
                padding: '12px 24px',
                fontWeight: 700,
                fontSize: '0.9rem'
              }}
            >
              <Save size={16} />
              <span>{loadingCalib ? 'Menyimpan Parameter ke Server...' : 'Simpan Konfigurasi Sensor'}</span>
            </button>
          </form>

          {/* Right: Live Calculation Simulation Panel with Dynamic Diagram */}
          <div className="subtle-panel" style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '12px',
            padding: '20px',
            boxShadow: '0 1px 3px rgba(0,0,0,0.04)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#003882' }}>
                <Calculator size={18} />
                <span style={{ fontSize: '0.82rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                  Simulasi Hidrometri Real-Time
                </span>
              </div>
              <span style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                background: '#e0f2fe',
                color: '#0284c7',
                padding: '3px 8px',
                borderRadius: '6px'
              }}>
                LIVE PREVIEW
              </span>
            </div>

            {/* Interactive SVG Diagram */}
            {(() => {
              const clampedLevel = Math.max(0, Math.min(simHeight, simCalcLevel));
              const waterRatio = simHeight > 0 ? (clampedLevel / simHeight) : 0.3;
              const waterSvgY = Math.round(180 - (waterRatio * 140));

              return (
                <div style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '12px',
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'center'
                }}>
                  <svg viewBox="0 0 260 210" style={{ width: '100%', maxWidth: '280px', height: '170px' }}>
                    {/* Riverbed / Dasar Sungai */}
                    <rect x="20" y="180" width="220" height="24" fill="#e2e8f0" stroke="#cbd5e1" strokeWidth="1" rx="4" />
                    <text x="130" y="196" textAnchor="middle" fontSize="9" fontWeight="800" fill="#64748b">
                      DASAR SUNGAI (DATUM 0 CM)
                    </text>

                    {/* Pole Tiang */}
                    <line x1="42" y1="20" x2="42" y2="180" stroke="#64748b" strokeWidth="4" strokeLinecap="round" />
                    <line x1="42" y1="28" x2="75" y2="28" stroke="#64748b" strokeWidth="3" />

                    {/* Sensor Head A16 */}
                    <rect x="62" y="22" width="26" height="15" rx="3" fill="#0f172a" stroke="#1e293b" strokeWidth="1" />
                    <text x="75" y="16" textAnchor="middle" fontSize="8" fontWeight="800" fill="#475569">
                      SENSOR A16
                    </text>

                    {/* Water Body */}
                    <rect 
                      x="26" 
                      y={waterSvgY} 
                      width="208" 
                      height={Math.max(0, 180 - waterSvgY)} 
                      fill="rgba(14, 165, 233, 0.22)" 
                      stroke="#0284c7" 
                      strokeWidth="1.5" 
                      rx="2" 
                    />
                    <text 
                      x="130" 
                      y={Math.min(172, Math.max(waterSvgY + 16, 150))} 
                      textAnchor="middle" 
                      fontSize="10" 
                      fontWeight="800" 
                      fill="#0369a1"
                    >
                      Ketinggian Air: {simCalcLevel.toFixed(1)} cm ({(simCalcLevel / 100).toFixed(2)} m)
                    </text>

                    {/* Ultrasonic Beam (D) */}
                    <line x1="75" y1="37" x2="75" y2={waterSvgY} stroke="#0284c7" strokeWidth="1.5" strokeDasharray="3,3" />
                    <text x="82" y={Math.max(48, Math.round((37 + waterSvgY) / 2))} fontSize="9" fontWeight="700" fill="#0284c7">
                      D = {rawDist.toFixed(1)} cm
                    </text>

                    {/* Total Reference Height Line (H) */}
                    <line x1="228" y1="28" x2="228" y2="180" stroke="#003882" strokeWidth="1.5" />
                    <line x1="223" y1="28" x2="233" y2="28" stroke="#003882" strokeWidth="1.5" />
                    <line x1="223" y1="180" x2="233" y2="180" stroke="#003882" strokeWidth="1.5" />
                    <text 
                      x="222" 
                      y="105" 
                      textAnchor="end" 
                      fontSize="9" 
                      fontWeight="800" 
                      fill="#003882"
                    >
                      H = {simHeight.toFixed(0)} cm
                    </text>
                  </svg>
                </div>
              );
            })()}

            {/* Arithmetic Breakdown */}
            <div style={{
              background: '#eff6ff',
              borderRadius: '10px',
              border: '1px solid #bfdbfe',
              padding: '14px 16px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#003882', textTransform: 'uppercase' }}>
                  HASIL SIMULASI TINGGI MUKA AIR (TMA)
                </span>
                <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                  Raw Distance: <strong>{rawDist.toFixed(1)} cm</strong>
                </span>
              </div>

              <div className="mono-text" style={{ fontSize: '1.6rem', fontWeight: 800, color: '#003882', marginTop: '6px' }}>
                {simCalcLevel.toFixed(1)} <span style={{ fontSize: '0.95rem', color: '#003882' }}>cm</span>
                <span style={{ fontSize: '0.9rem', color: '#0284c7', marginLeft: '8px' }}>
                  ({(simCalcLevel / 100).toFixed(2)} m)
                </span>
              </div>

              <div style={{
                fontSize: '0.76rem',
                color: '#334155',
                marginTop: '8px',
                paddingTop: '8px',
                borderTop: '1px dashed #bfdbfe'
              }}>
                Rincian: {simHeight.toFixed(1)} cm &minus; ({rawDist.toFixed(1)} &times; {simSlope} + {simOffset}) = <strong>{simCalcLevel.toFixed(1)} cm</strong>
              </div>
            </div>

            {/* Comparison with Active Config */}
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              padding: '10px 14px',
              fontSize: '0.78rem'
            }}>
              <div>
                <span style={{ color: '#64748b' }}>Nilai Aktif Server Saat Ini: </span>
                <strong style={{ color: '#0f172a' }}>{currentCalcLevel.toFixed(1)} cm ({(currentCalcLevel / 100).toFixed(2)} m)</strong>
              </div>
              <div style={{ 
                fontWeight: 700, 
                color: deltaLevel > 0 ? '#059669' : deltaLevel < 0 ? '#d97706' : '#64748b' 
              }}>
                Selisih: {deltaLevel > 0 ? `+${deltaLevel}` : deltaLevel} cm
              </div>
            </div>

          </div>

        </div>

        {/* Info Modal / Popup Penjelasan Kalibrasi */}
        {activeInfoField && calibInfoDescriptions[activeInfoField] && (
          <div 
            onClick={() => setActiveInfoField(null)}
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: 'rgba(15, 23, 42, 0.45)',
              backdropFilter: 'blur(3px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 9999,
              padding: '16px'
            }}
          >
            <div 
              onClick={(e) => e.stopPropagation()}
              style={{
                background: '#ffffff',
                borderRadius: '14px',
                maxWidth: calibInfoDescriptions[activeInfoField].image ? '680px' : '480px',
                width: '100%',
                maxHeight: '90vh',
                overflowY: 'auto',
                padding: '24px',
                boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)',
                border: '1px solid #e2e8f0',
                position: 'relative'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ background: '#e0f2fe', color: '#0284c7', padding: '8px', borderRadius: '10px' }}>
                    <Info size={20} />
                  </div>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 800, color: '#0f172a' }}>
                      {calibInfoDescriptions[activeInfoField].title}
                    </h4>
                    <span style={{ fontSize: '0.75rem', color: '#64748b' }}>Panduan Parameter Lapangan</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveInfoField(null)}
                  style={{
                    background: '#f1f5f9',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '6px',
                    cursor: 'pointer',
                    color: '#64748b',
                    display: 'flex',
                    alignItems: 'center'
                  }}
                >
                  <X size={16} />
                </button>
              </div>

              {/* Render Image if Available */}
              {calibInfoDescriptions[activeInfoField].image && (
                <div style={{ marginTop: '16px', borderRadius: '10px', overflow: 'hidden', border: '1px solid #e2e8f0', background: '#0f172a' }}>
                  <img 
                    src={calibInfoDescriptions[activeInfoField].image} 
                    alt="Diagram Kalibrasi Sensor" 
                    style={{ width: '100%', height: 'auto', display: 'block' }} 
                  />
                </div>
              )}

              <div style={{ marginTop: '16px', fontSize: '0.86rem', color: '#334155', lineHeight: 1.6 }}>
                {calibInfoDescriptions[activeInfoField].desc}
              </div>

              <div style={{
                marginTop: '16px',
                padding: '12px 14px',
                background: '#f8fafc',
                borderRadius: '8px',
                border: '1px solid #e2e8f0',
                fontSize: '0.78rem',
                color: '#475569'
              }}>
                <strong style={{ color: '#0f172a' }}>Petunjuk Praktis:</strong>
                <p style={{ margin: '4px 0 0 0' }}>{calibInfoDescriptions[activeInfoField].example}</p>
              </div>

              <div style={{ marginTop: '20px', display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setActiveInfoField(null)}
                  className="btn btn-primary"
                  style={{ padding: '8px 20px', fontSize: '0.82rem' }}
                >
                  Mengerti
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Keterangan Parameter Aktif */}
        {device?.updated_at && (
          <div style={{
            marginTop: '20px',
            paddingTop: '14px',
            borderTop: '1px solid #f1f5f9',
            fontSize: '0.78rem',
            color: '#64748b',
            display: 'flex',
            alignItems: 'center',
            gap: '6px'
          }}>
            <Info size={14} color="#003882" />
            <span>Konfigurasi Aktif di Server &bull; Terakhir diperbarui: <strong>{new Date(device.updated_at).toLocaleString('id-ID')} WIB</strong></span>
          </div>
        )}

      </div>
      )}

      {/* ========================================================= */}
      {/* PERINTAH PERANGKAT                                        */}
      {/* ========================================================= */}
      <div className="corporate-card" style={{ padding: '24px 28px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Send size={19} color="#003882" />
          <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>Perintah</h3>
        </div>
        <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '4px 0 0 0' }}>
          Perintah diantrekan di server dan dijalankan saat perangkat terhubung (bangun berikutnya).
        </p>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginTop: '16px' }}>
          <button
            onClick={handleRestart}
            disabled={cmdLoading}
            className="btn btn-secondary"
            style={{ fontSize: '0.8rem', padding: '8px 14px', display: 'flex', alignItems: 'center', gap: '6px' }}
          >
            <RotateCcw size={14} />
            <span>Restart Perangkat</span>
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.8rem', color: '#475569', fontWeight: 600 }}>Kirim ulang data sejak</span>
            <input
              type="date"
              className="corporate-input"
              style={{ width: '160px' }}
              value={resendDate}
              max={wibDateString(Date.now())}
              onChange={(e) => setResendDate(e.target.value)}
            />
            <button
              onClick={handleResend}
              disabled={cmdLoading || !resendDate}
              className="btn btn-secondary"
              style={{ fontSize: '0.8rem', padding: '8px 14px', display: 'flex', alignItems: 'center', gap: '6px' }}
              title="Perangkat mengirim ulang semua record MicroSD sejak tanggal ini (00:00 WIB)"
            >
              <HardDriveDownload size={14} />
              <span>Kirim Ulang</span>
            </button>
          </div>
        </div>

        <Feedback fb={cmdFeedback} style={{ marginTop: '14px' }} />

        {modeState?.pending?.length > 0 && (
          <div style={{ marginTop: '16px', borderTop: '1px solid #e2e8f0', paddingTop: '12px' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 800, color: '#475569', textTransform: 'uppercase', marginBottom: '8px' }}>
              Antrean perintah ({modeState.pending.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {modeState.pending.map((p, idx) => {
                const type = p?.type || p?.cmd_type || 'perintah';
                const created = p?.created_at;
                const exp = p?.expires_at;
                return (
                  <div key={p?.cmd_id || p?.id || idx} style={{
                    display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px',
                    padding: '8px 12px', borderRadius: '8px', background: '#f8fafc', border: '1px solid #e2e8f0',
                    fontSize: '0.78rem', color: '#334155'
                  }}>
                    <span style={{ fontWeight: 700 }}>
                      {COMMAND_LABELS[type] || type}
                      {p?.status ? <span className="mono-text" style={{ color: '#64748b', fontWeight: 600 }}> &bull; {p.status}</span> : null}
                    </span>
                    <span className="mono-text" style={{ color: '#64748b' }}>
                      {created ? `dibuat ${formatWibClock(created)}` : ''}
                      {exp ? ` • kedaluwarsa ${formatWibClock(exp)}` : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* ========================================================= */}
      {/* KONSOL PERINGATAN (ALERTS CONSOLE) */}
      {/* ========================================================= */}
      <div className="corporate-card" style={{ padding: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <ShieldAlert size={20} color={alerts.length > 0 ? '#dc2626' : '#059669'} />
            <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
              Konsol Peringatan Aktif ({alerts.length})
            </h3>
          </div>

          <button 
            onClick={handleRefreshAlerts} 
            disabled={isSpinningAlerts}
            className="btn btn-secondary" 
            style={{ padding: '6px 12px', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={13} className={isSpinningAlerts ? 'spin' : ''} />
            <span>Segarkan Peringatan</span>
          </button>
        </div>

        {actionFeedback && (
          <div style={{
            marginBottom: '12px', padding: '8px 14px', borderRadius: '6px', background: '#f8fafc',
            border: '1px solid #cbd5e1', fontSize: '0.8rem', color: '#334155'
          }}>
            {actionFeedback}
          </div>
        )}

        {alerts.length === 0 ? (
          <div style={{
            padding: '24px',
            borderRadius: '10px',
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#059669',
            fontSize: '0.88rem',
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: '10px'
          }}>
            <CheckCircle2 size={20} />
            Semua sistem beroperasi normal. Tidak ada peringatan aktif yang membutuhkan tindakan.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {alerts.map((al) => (
              <div 
                key={al.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '14px 18px',
                  borderRadius: '10px',
                  background: al.severity === 'CRITICAL' ? '#fef2f2' : '#fffbeb',
                  border: `1px solid ${al.severity === 'CRITICAL' ? '#fecaca' : '#fde68a'}`,
                  flexWrap: 'wrap',
                  gap: '12px'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <AlertTriangle size={18} color={al.severity === 'CRITICAL' ? '#dc2626' : '#d97706'} />
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{
                        padding: '2px 8px',
                        borderRadius: '6px',
                        fontSize: '0.7rem',
                        fontWeight: 800,
                        background: al.severity === 'CRITICAL' ? '#dc2626' : '#d97706',
                        color: '#ffffff'
                      }}>
                        {al.alert_code}
                      </span>
                      <span className="mono-text" style={{ fontSize: '0.76rem', color: '#64748b' }}>
                        {new Date(al.timestamp).toLocaleString('id-ID')}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.88rem', fontWeight: 600, color: '#0f172a', marginTop: '4px' }}>
                      {al.message}
                    </div>
                  </div>
                </div>

                <button
                  onClick={() => handleResolveAlert(al.id)}
                  className="btn btn-secondary"
                  style={{ fontSize: '0.78rem', padding: '6px 12px' }}
                >
                  Tandai Selesai
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ========================================================= */}
      {/* KESEHATAN PERANGKAT (DIAGNOSTIK FIRMWARE)                 */}
      {/* ========================================================= */}
      {/* Panel ini merender state `diagnostics` yang sebelumnya sudah  */}
      {/* di-fetch tapi tidak pernah ditampilkan sama sekali. Aturan    */}
      {/* utamanya: nilai yang TIDAK dilaporkan perangkat harus terlihat */}
      {/* jelas berbeda dari nilai sehat - jangan pernah menampilkan    */}
      {/* "OK" untuk data yang sebenarnya tidak ada.                    */}
      <div className="corporate-card" style={{ padding: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Cpu size={20} color={diagHasConcern ? '#dc2626' : '#059669'} />
            <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
              Kesehatan Perangkat
            </h3>
          </div>
          <button
            onClick={handleRefreshDiagnostics}
            disabled={isSpinningDiag}
            className="btn btn-secondary"
            style={{ padding: '6px 12px', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={13} className={isSpinningDiag ? 'spin' : ''} />
            <span>Segarkan Diagnostik</span>
          </button>
        </div>

        {!diagnostics ? (
          <div style={{
            padding: '24px', borderRadius: '10px', background: '#f8fafc',
            border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '0.88rem',
            fontWeight: 600, display: 'flex', alignItems: 'flex-start', gap: '10px'
          }}>
            <Info size={20} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              Belum ada laporan diagnostik dari perangkat ini.
              <div style={{ fontWeight: 500, marginTop: '6px', lineHeight: 1.5 }}>
                Firmware mengirim laporan sekali setiap kali bangun dari deep sleep.
                Bila tetap kosong setelah satu siklus penuh, perangkat belum memakai
                firmware yang mendukung pelaporan diagnostik.
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Baris penyebab boot - informasi paling penting untuk membedakan
                alat sehat dari alat yang reboot berulang di lapangan */}
            <div style={{
              padding: '14px 18px', borderRadius: '10px', marginBottom: '16px',
              background: bootReasonInfo.concerning ? '#fef2f2' : '#ecfdf5',
              border: `1px solid ${bootReasonInfo.concerning ? '#fecaca' : '#a7f3d0'}`,
              display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap'
            }}>
              {bootReasonInfo.concerning
                ? <AlertTriangle size={18} color="#dc2626" style={{ flexShrink: 0 }} />
                : <CheckCircle2 size={18} color="#059669" style={{ flexShrink: 0 }} />}
              <div>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#0f172a' }}>
                  {bootReasonInfo.label}
                </div>
                <div className="mono-text" style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '3px' }}>
                  {diagnostics.boot_reason || 'tidak dilaporkan'}
                  {diagnostics.timestamp ? ` - ${new Date(diagnostics.timestamp).toLocaleString('id-ID')}` : ''}
                </div>
              </div>
            </div>

            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
              gap: '10px'
            }}>
              <DiagTile icon={HardDrive} label="Kartu MicroSD"
                state={diagnostics.sd_card_ok}
                value={diagnostics.sd_status || (diagnostics.sd_card_ok === true ? 'ok' : null)} />

              <DiagTile icon={Radio} label="Sensor A16"
                state={diagnostics.sensor_ok}
                value={diagnostics.sensor_error
                  || (diagnostics.sensor_fail_streak > 0 ? `gagal ${diagnostics.sensor_fail_streak}x berturut` : null)
                  || (diagnostics.sensor_ok === true ? 'normal' : null)} />

              <DiagTile icon={Activity} label="Daya Sensor (GPIO 9)"
                state={diagnostics.sensor_power_on}
                value={diagnostics.sensor_power_on === true ? 'menyala'
                  : diagnostics.sensor_power_on === false ? 'dimatikan' : null}
                neutralWhenFalse />

              <DiagTile icon={Send} label="Koneksi ke server"
                state={diagnostics.net_fail_wakes == null ? null : Number(diagnostics.net_fail_wakes) === 0}
                value={netStatusText(diagnostics)} />

              <DiagCounter label="Lama menyala per bangun (dtk)" value={msToSec(diagnostics.awake_ms)} alertAbove={20} />
              <DiagCounter label="Terlama sejak laporan lalu (dtk)" value={msToSec(diagnostics.awake_max_ms)} alertAbove={20} />

              <DiagCounter label="Gagal tulis SD" value={diagnostics.write_fail_count} alertAbove={0} />
              <DiagCounter label="Antrean belum terkirim" value={diagnostics.pending_unsent} alertAbove={10} />
              <DiagCounter label="Reboot watchdog" value={diagnostics.watchdog_count} alertAbove={0} />
              <DiagCounter label="Brownout (tegangan drop)" value={diagnostics.brownout_count} alertAbove={0} />
              <DiagCounter label="Panic firmware" value={diagnostics.panic_count} alertAbove={0} />
              <DiagCounter label="Boot sebenarnya" value={diagnostics.boot_count} />
              <DiagCounter label="Bangun terjadwal" value={diagnostics.wake_count} />

              <DiagCounter label="Sisa heap (KB)"
                value={diagnostics.free_heap_bytes != null ? Math.round(diagnostics.free_heap_bytes / 1024) : null}
                alertBelow={20} />
              <DiagCounter label="Sinyal WiFi (dBm)" value={diagnostics.wifi_rssi} alertBelow={-85} />
            </div>

            <div style={{
              marginTop: '14px', paddingTop: '14px', borderTop: '1px solid #e2e8f0',
              display: 'flex', gap: '20px', flexWrap: 'wrap',
              fontSize: '0.78rem', color: '#64748b'
            }}>
              <span>
                Versi firmware:{' '}
                <strong className="mono-text" style={{ color: '#0f172a' }}>
                  {diagnostics.firmware_version || 'tidak dilaporkan'}
                </strong>
              </span>
              <span>
                Suhu die ESP32:{' '}
                <strong className="mono-text" style={{ color: '#0f172a' }}>
                  {diagnostics.esp_temp_c != null ? `${Number(diagnostics.esp_temp_c).toFixed(1)} C` : 'tidak dilaporkan'}
                </strong>
                <span style={{ marginLeft: '6px' }}>(bukan suhu lingkungan)</span>
              </span>
              <span>
                Uptime sejak bangun:{' '}
                <strong className="mono-text" style={{ color: '#0f172a' }}>
                  {diagnostics.uptime_sec != null ? `${diagnostics.uptime_sec} dtk` : 'tidak dilaporkan'}
                </strong>
              </span>
            </div>
          </>
        )}
      </div>

    </div>
  );
}
