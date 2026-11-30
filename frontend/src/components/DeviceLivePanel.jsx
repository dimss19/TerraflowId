import React, { useMemo } from 'react';
import {
  Radio,
  Square,
  Play,
  Timer,
  Terminal,
  Trash2,
  Download,
  Activity,
  Wifi,
  Zap,
  Power,
  CheckCircle2,
  ShieldAlert,
  AlertCircle
} from 'lucide-react';
import { isBlindSpot } from '../lib/useTestStream';
import { TF1_ERROR_LABELS } from '../lib/tf1';

const cardStyle = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '12px',
  padding: '16px 18px',
  boxShadow: '0 1px 3px rgba(0,0,0,0.02)'
};
const cardLabel = { fontSize: '0.72rem', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' };
const fmt1 = (v) => (v != null ? Number(v).toFixed(1) : '--');

function frameStatus(row) {
  if (row.sensor_error) {
    return { text: TF1_ERROR_LABELS[row.sensor_error] ? `${row.sensor_error} - ${TF1_ERROR_LABELS[row.sensor_error]}` : row.sensor_error, color: '#dc2626' };
  }
  if (row.raw_distance_cm == null) return { text: 'Tanpa pembacaan', color: '#94a3b8' };
  if (isBlindSpot(row.raw_distance_cm)) return { text: 'BLIND SPOT (≤ 50 cm)', color: '#dc2626' };
  return { text: 'NORMAL', color: '#16a34a' };
}

/**
 * Panel live mode uji: metrik, grafik 1 dtk, log stream, ekspor CSV,
 * daya sensor & tombol "Akhiri uji". Hanya dirender saat mode uji aktif.
 */
export default function DeviceLivePanel({
  device,
  stream,
  isAdmin,
  applied,
  remainingSec,
  onEndTest,
  endingTest,
  onSensorPower,
  powerLoading,
  feedback
}) {
  const { log, latest, prev, frameCount, paused, setPaused, clear, metrics, blindWarning } = stream;
  const currentHeight = Number(device?.sensor_height_cm) || 600.0;

  const rawDist = latest?.raw_distance_cm ?? null;
  const prevDist = prev?.raw_distance_cm ?? null;
  const deltaDist = rawDist != null && prevDist != null ? rawDist - prevDist : null;
  const latestStatus = latest ? frameStatus(latest) : null;

  // Grafik SVG 60 frame terakhir (jarak mentah)
  const chart = useMemo(() => {
    const points = [...log].slice(0, 60).reverse();
    const vals = points.map((p) => p.raw_distance_cm).filter((v) => v != null && v > 0);
    if (points.length < 2 || vals.length < 2) return null;

    const minV = Math.floor(Math.min(...vals) - 5);
    const maxV = Math.ceil(Math.max(...vals) + 5);
    const range = maxV - minV || 1;
    const width = 600;
    const height = 120;
    const pad = { top: 10, bottom: 20, left: 40, right: 15 };
    const w = width - pad.left - pad.right;
    const h = height - pad.top - pad.bottom;
    const x = (i) => pad.left + (i / (points.length - 1)) * w;
    const y = (v) => pad.top + h - ((v - minV) / range) * h;

    // Putus garis pada frame tanpa pembacaan
    let path = '';
    let penDown = false;
    points.forEach((p, i) => {
      const v = p.raw_distance_cm;
      if (v == null || v <= 0) { penDown = false; return; }
      path += `${penDown ? 'L' : 'M'} ${x(i).toFixed(1)} ${y(v).toFixed(1)} `;
      penDown = true;
    });

    return { width, height, pad, minV, maxV, path };
  }, [log]);

  const handleExportCSV = () => {
    if (log.length === 0) return;
    const header = ['No', 'Waktu_WIB', 'Jarak_cm', 'Jarak_mm', 'TMA_cm', 'Status', 'Sinyal_dBm', 'Sumber'];
    const rows = log.map((r, idx) => [
      idx + 1,
      new Date(r.timestamp).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
      r.raw_distance_cm != null ? r.raw_distance_cm.toFixed(1) : '',
      r.raw_distance_cm != null ? Math.round(r.raw_distance_cm * 10) : '',
      r.water_level_cm != null ? r.water_level_cm.toFixed(1) : '',
      r.sensor_error || (isBlindSpot(r.raw_distance_cm) ? 'BLIND_SPOT' : 'NORMAL'),
      r.signal_quality ?? '',
      r.source || 'test'
    ]);
    const csv = [
      '# TerraFlow AWLR - Data Mode Uji 1 Detik',
      `# Stasiun: ${device?.name || device?.device_id} (${device?.device_id})`,
      `# Tanggal Unduh: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`,
      `# Tinggi Sensor Terkalibrasi: ${currentHeight} cm`,
      header.join(','),
      ...rows.map((r) => r.map((c) => (String(c).includes(',') ? `"${c}"` : c)).join(','))
    ].join('\r\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `TerraFlow_UjiLive_${device?.device_id}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="corporate-card" style={{ padding: '24px 28px', border: '1.5px solid #86efac' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{
            width: '42px', height: '42px', borderRadius: '10px', background: '#f0fdf4', color: '#16a34a',
            display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 16px rgba(34,197,94,0.25)'
          }}>
            <Radio size={22} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h3 style={{ fontSize: '1.2rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>Panel Live Mode Uji</h3>
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: '6px', background: applied ? '#dcfce7' : '#fffbeb',
                border: `1px solid ${applied ? '#86efac' : '#fde68a'}`, color: applied ? '#15803d' : '#b45309',
                fontSize: '0.72rem', fontWeight: 800, padding: '3px 10px', borderRadius: '20px'
              }}>
                <span className={applied ? 'pulse-dot' : ''} style={{ width: '8px', height: '8px', borderRadius: '50%', background: applied ? '#22c55e' : '#f59e0b' }} />
                {applied ? 'STREAMING 1 DETIK' : 'MENUNGGU PERANGKAT'}
              </span>
            </div>
            <p style={{ fontSize: '0.82rem', color: '#64748b', margin: '3px 0 0 0' }}>
              Data uji hanya ditampilkan di sini dan tidak disimpan ke riwayat pembacaan.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {remainingSec != null && remainingSec > 0 && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: '6px', background: '#f0fdf4', border: '1px solid #86efac',
              borderRadius: '8px', padding: '7px 12px', fontSize: '0.82rem', fontWeight: 800, color: '#15803d'
            }}>
              <Timer size={15} />
              <span>Sisa: {Math.floor(remainingSec / 60)}m {String(remainingSec % 60).padStart(2, '0')}s</span>
            </div>
          )}
          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => onSensorPower(true)}
                disabled={powerLoading}
                className="btn btn-secondary"
                style={{ fontSize: '0.78rem', padding: '7px 12px', display: 'flex', alignItems: 'center', gap: '6px', color: '#16a34a', borderColor: '#bbf7d0', background: '#f0fdf4' }}
                title="Nyalakan daya sensor A16 (P-MOSFET)"
              >
                <Zap size={14} />
                <span>Sensor ON</span>
              </button>
              <button
                type="button"
                onClick={() => onSensorPower(false)}
                disabled={powerLoading}
                className="btn btn-secondary"
                style={{ fontSize: '0.78rem', padding: '7px 12px', display: 'flex', alignItems: 'center', gap: '6px', color: '#dc2626', borderColor: '#fecaca', background: '#fef2f2' }}
                title="Matikan daya sensor A16 (P-MOSFET)"
              >
                <Power size={14} />
                <span>Sensor OFF</span>
              </button>
              <button
                type="button"
                onClick={onEndTest}
                disabled={endingTest}
                className="btn"
                style={{
                  background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', padding: '8px 16px',
                  fontSize: '0.82rem', fontWeight: 700, borderRadius: '8px', display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer'
                }}
              >
                <Square size={13} fill="#dc2626" />
                <span>{endingTest ? 'Mengirim...' : 'Akhiri Uji'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {feedback && (
        <div style={{
          marginTop: '14px', padding: '9px 14px', borderRadius: '8px', fontSize: '0.8rem', fontWeight: 600,
          display: 'flex', alignItems: 'center', gap: '8px',
          background: feedback.type === 'success' ? '#ecfdf5' : '#fef2f2',
          border: `1px solid ${feedback.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
          color: feedback.type === 'success' ? '#059669' : '#dc2626'
        }}>
          {feedback.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {blindWarning && (
        <div style={{
          marginTop: '14px', padding: '10px 14px', borderRadius: '8px', fontSize: '0.8rem',
          display: 'flex', alignItems: 'flex-start', gap: '8px',
          background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b'
        }}>
          <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
          <span>
            <strong>Blind spot dominan:</strong> {blindWarning.blind} dari {blindWarning.total} detik terakhir
            terbaca ≤ 50 cm. Periksa benda/serangga/embun di depan sensor atau braket yang terlalu dekat.
            Bila muka air memang setinggi ini, sensor perlu dinaikkan.
          </span>
        </div>
      )}

      {/* Metrik live */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', marginTop: '18px' }}>
        <div style={cardStyle}>
          <span style={cardLabel}>Jarak Mentah Sensor</span>
          <div className="mono-text" style={{ fontSize: '1.9rem', fontWeight: 800, color: '#003882', marginTop: '4px' }}>
            {fmt1(rawDist)}<span style={{ fontSize: '0.95rem', fontWeight: 600, color: '#64748b', marginLeft: '4px' }}>cm</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: '#475569', marginTop: '4px' }}>
            <span className="mono-text">{rawDist != null ? `${Math.round(rawDist * 10)} mm` : '-- mm'}</span>
            {deltaDist != null && (
              <span style={{ fontWeight: 700, color: Math.abs(deltaDist) < 0.05 ? '#64748b' : deltaDist > 0 ? '#dc2626' : '#16a34a' }}>
                {Math.abs(deltaDist) < 0.05 ? '±0.0 cm' : `${deltaDist > 0 ? '+' : ''}${deltaDist.toFixed(1)} cm`}
              </span>
            )}
          </div>
        </div>

        <div style={cardStyle}>
          <span style={cardLabel}>Elevasi Muka Air (TMA)</span>
          <div className="mono-text" style={{ fontSize: '1.9rem', fontWeight: 800, color: '#0284c7', marginTop: '4px' }}>
            {fmt1(latest?.water_level_cm)}<span style={{ fontSize: '0.95rem', fontWeight: 600, color: '#64748b', marginLeft: '4px' }}>cm</span>
          </div>
          <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '4px' }}>H acuan: {currentHeight} cm</div>
        </div>

        <div style={cardStyle}>
          <span style={cardLabel}>Status Pembacaan</span>
          <div style={{ marginTop: '8px', fontSize: '0.92rem', fontWeight: 800, color: latestStatus?.color || '#94a3b8', display: 'flex', alignItems: 'center', gap: '6px' }}>
            {latestStatus?.color === '#16a34a' ? <CheckCircle2 size={17} /> : <ShieldAlert size={17} />}
            {latestStatus?.text || 'Belum ada frame'}
          </div>
          {metrics && (
            <div style={{ fontSize: '0.76rem', color: metrics.color, marginTop: '6px', fontWeight: 700 }}>
              {metrics.label}: Δ {metrics.spread.toFixed(1)} cm ({metrics.stabilityScore}%)
            </div>
          )}
        </div>

        <div style={cardStyle}>
          <span style={cardLabel}>Sinyal &amp; Frame</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', fontSize: '0.92rem', fontWeight: 800, color: '#0f172a' }}>
            <Wifi size={16} color="#64748b" />
            {latest?.signal_quality != null ? `${latest.signal_quality} dBm` : '--'}
          </div>
          <div style={{ fontSize: '0.76rem', color: '#7c3aed', fontWeight: 700, marginTop: '6px' }}>
            {frameCount} frame diterima sesi ini
          </div>
        </div>
      </div>

      {metrics && (
        <div style={{
          marginTop: '12px', padding: '10px 14px', borderRadius: '8px', background: metrics.bg,
          border: `1px solid ${metrics.border}`, fontSize: '0.78rem', color: '#334155'
        }}>
          Jarak saat ini: <strong className="mono-text">{fmt1(rawDist)} cm</strong>
          {' '}&bull; Selisih max-min {metrics.sampleCount} frame: <strong className="mono-text">{metrics.spread.toFixed(1)} cm</strong>
          {' '}&bull; {metrics.advice}
        </div>
      )}

      {/* Grafik 1 detik */}
      <div style={{ marginTop: '18px', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
          <Activity size={16} color="#003882" />
          <span style={{ fontSize: '0.86rem', fontWeight: 800, color: '#0f172a' }}>Grafik Jarak Mentah (60 detik terakhir)</span>
        </div>
        {chart ? (
          <svg viewBox={`0 0 ${chart.width} ${chart.height}`} style={{ width: '100%', height: '130px', display: 'block' }}>
            <line x1={chart.pad.left} y1={chart.pad.top} x2={chart.width - chart.pad.right} y2={chart.pad.top} stroke="#e2e8f0" strokeDasharray="3 3" />
            <line x1={chart.pad.left} y1={chart.height - chart.pad.bottom} x2={chart.width - chart.pad.right} y2={chart.height - chart.pad.bottom} stroke="#cbd5e1" />
            <text x={chart.pad.left - 6} y={chart.pad.top + 4} textAnchor="end" fontSize="10" fill="#64748b">{chart.maxV}</text>
            <text x={chart.pad.left - 6} y={chart.height - chart.pad.bottom} textAnchor="end" fontSize="10" fill="#64748b">{chart.minV}</text>
            <path d={chart.path} fill="none" stroke="#003882" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <div style={{ padding: '22px', textAlign: 'center', fontSize: '0.8rem', color: '#94a3b8', background: '#fafafa', borderRadius: '8px' }}>
            Grafik tampil otomatis setelah minimal 2 frame berisi pembacaan masuk.
          </div>
        )}
      </div>

      {/* Log stream */}
      <div style={{ marginTop: '18px', border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden' }}>
        <div style={{
          background: '#f8fafc', borderBottom: '1px solid #e2e8f0', padding: '12px 16px', display: 'flex',
          alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Terminal size={16} color="#003882" />
            <span style={{ fontSize: '0.86rem', fontWeight: 800, color: '#0f172a' }}>Log Stream</span>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, background: '#e0f2fe', color: '#0284c7', padding: '2px 8px', borderRadius: '10px' }}>
              {log.length} frame
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" onClick={() => setPaused(!paused)} className="btn btn-secondary"
              style={{ padding: '5px 11px', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '5px' }}>
              {paused ? <Play size={12} /> : <Square size={12} />}
              <span>{paused ? 'Lanjutkan' : 'Jeda'}</span>
            </button>
            <button type="button" onClick={clear} className="btn btn-secondary"
              style={{ padding: '5px 11px', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '5px' }}>
              <Trash2 size={12} />
              <span>Bersihkan</span>
            </button>
            <button type="button" onClick={handleExportCSV} disabled={log.length === 0} className="btn btn-secondary"
              style={{ padding: '5px 12px', fontSize: '0.75rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '5px', color: '#003882', background: '#edf2fc' }}>
              <Download size={12} />
              <span>Unduh CSV</span>
            </button>
          </div>
        </div>

        <div style={{ maxHeight: '300px', overflowY: 'auto' }}>
          {log.length === 0 ? (
            <div style={{ padding: '30px', textAlign: 'center', fontSize: '0.82rem', color: '#94a3b8' }}>
              {applied ? 'Menunggu frame pertama dari perangkat...' : 'Perangkat akan mulai streaming setelah bangun dan menerima perintah mode uji.'}
            </div>
          ) : (
            <div className="table-responsive">
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem', textAlign: 'left' }}>
                <thead>
                  <tr style={{ background: '#f1f5f9', color: '#475569', fontWeight: 700 }}>
                    <th style={{ padding: '8px 12px' }}>#</th>
                    <th style={{ padding: '8px 12px' }}>Waktu</th>
                    <th style={{ padding: '8px 12px' }}>Jarak (cm)</th>
                    <th style={{ padding: '8px 12px' }}>TMA (cm)</th>
                    <th style={{ padding: '8px 12px' }}>Status</th>
                    <th style={{ padding: '8px 12px' }}>Sinyal</th>
                  </tr>
                </thead>
                <tbody>
                  {log.map((row, idx) => {
                    const st = frameStatus(row);
                    return (
                      <tr key={`${row.key}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9', background: idx === 0 ? '#f0fdf4' : idx % 2 ? '#f8fafc' : '#ffffff' }}>
                        <td style={{ padding: '6px 12px', color: '#94a3b8' }}>{idx + 1}</td>
                        <td className="mono-text" style={{ padding: '6px 12px', fontWeight: 700 }}>
                          {new Date(row.timestamp).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })}
                        </td>
                        <td className="mono-text" style={{ padding: '6px 12px', fontWeight: 800, color: '#003882' }}>{fmt1(row.raw_distance_cm)}</td>
                        <td className="mono-text" style={{ padding: '6px 12px', color: '#0284c7' }}>{fmt1(row.water_level_cm)}</td>
                        <td style={{ padding: '6px 12px', fontWeight: 700, fontSize: '0.72rem', color: st.color }}>{st.text}</td>
                        <td className="mono-text" style={{ padding: '6px 12px', color: '#475569' }}>
                          {row.signal_quality != null ? `${row.signal_quality} dBm` : '--'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
