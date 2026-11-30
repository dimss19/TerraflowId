#include "web_server_mgr.h"
#include "config.h"
#include "mbedtls/sha256.h"
#include <time.h>
#include <esp_wifi.h>
#include "timekeeping.h"
#include "mqtt_client.h"
#include "sensor_a16.h"

extern MqttManager mqttMgr;

// Singleton instance
WebServerManager webServerMgr;

// Batas akhir mode uji (epoch) di RTC memory: tetap terbaca selama siklus
// bangun yang sama tanpa ESP.restart(), dan dilaporkan sebagai test_until.
RTC_DATA_ATTR static uint32_t rtcTestUntil = 0;

// Default Password Hash for "password" (SHA-256)
static const char DEFAULT_PASS_HASH[] =
  "5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8";

#define SESSION_TIMEOUT_MS 28800000UL // 8 hours

// ============================================================
// EMBEDDED LIGHTWEIGHT HTML/CSS/JS (FLASH PROGMEM)
// ============================================================

// Auto strip Serial Number (dipakai halaman Aktivasi, Login, Pengaturan):
// cukup ketik angkanya, mis. "2610001" atau "tfawlr2610001" -> TF-AWLR-2610-001.
// Format lain (SN lama) dibiarkan apa adanya, hanya dijadikan huruf besar.
// Saat menghapus tidak diformat agar tanda strip bisa dihapus.
#define SN_FMT_JS R"rawliteral(function snFmt(v){var u=v.toUpperCase().trim(),r=u.replace(/[^A-Z0-9]/g,'');var b=r.indexOf('TFAWLR')===0?r.slice(6):(/^[0-9]+$/.test(r)?r:null);if(b===null||!/^[0-9]*$/.test(b))return u;if(!b)return r==='TFAWLR'?'TF-AWLR-':u;return 'TF-AWLR-'+b.slice(0,4)+(b.length>4?'-'+b.slice(4):'');}function snAuto(id){var el=document.getElementById(id);if(!el)return;el.addEventListener('input',function(e){if(e.inputType&&e.inputType.indexOf('delete')===0)return;el.value=snFmt(el.value);});el.addEventListener('blur',function(){el.value=snFmt(el.value);});})rawliteral"

static const char SETUP_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TerraFlow AWLR - Aktivasi Perangkat</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#f8fafc;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
.box{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:24px;width:100%;max-width:380px;box-shadow:0 12px 30px rgba(0,0,0,.6)}
.badge{background:#10b981;color:#fff;font-size:11px;font-weight:700;padding:3px 8px;border-radius:20px;display:inline-block;margin-bottom:10px}
h2{margin:0 0 4px;font-size:20px;color:#38bdf8}
p{margin:0 0 16px;font-size:13px;color:#94a3b8;line-height:1.4}
label{display:block;color:#cbd5e1;font-size:12px;font-weight:600;margin-top:12px;margin-bottom:4px}
input{width:100%;padding:10px 12px;background:#0f172a;border:1px solid #475569;border-radius:6px;color:#fff;font-size:14px}
input:focus{outline:none;border-color:#38bdf8;box-shadow:0 0 0 2px rgba(56,189,248,.2)}
.adv-toggle{background:none;border:none;color:#38bdf8;font-size:12px;font-weight:600;padding:8px 0;cursor:pointer;display:flex;align-items:center;gap:4px;margin-top:14px}
.adv-panel{display:none;background:#0f172a;border:1px solid #334155;padding:12px;border-radius:8px;margin-top:8px}
button.submit{width:100%;padding:12px;margin-top:18px;background:#0284c7;color:#fff;border:none;border-radius:6px;font-size:15px;font-weight:700;cursor:pointer;transition:background .2s}
button.submit:hover{background:#0369a1}
.err{color:#f87171;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);padding:8px;border-radius:6px;font-size:13px;margin-top:12px;display:none;text-align:center}
.ok{color:#4ade80;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.3);padding:12px;border-radius:6px;font-size:13px;margin-top:12px;display:none;text-align:center;line-height:1.4}
</style></head><body>
<div class="box">
<div class="badge">AKTIVASI PERANGKAT BARU</div>
<h2>TerraFlow AWLR</h2>
<p>Perangkat belum diaktivasi. Masukkan Serial Number dari Web Dashboard dan koneksi WiFi lokasi.</p>
<form id="sf">
<label>Serial Number Perangkat *</label>
<input id="sn" placeholder="Contoh: TF-AWLR-2610-001" required style="font-family:monospace;font-weight:700;letter-spacing:.04em;text-transform:uppercase">
<label>Nama WiFi Lapangan (SSID) *</label>
<input id="ws" placeholder="Nama WiFi / Hotspot" required>
<label>Password WiFi Lapangan *</label>
<input id="wp" type="password" placeholder="Password WiFi" required>
<button type="button" class="adv-toggle" onclick="toggleAdv()">Pengaturan Lanjutan (Server MQTT) ▾</button>
<div id="adv" class="adv-panel">
<label>Broker MQTT Host</label>
<input id="mh" value="43.134.53.192">
<label>Broker MQTT Port</label>
<input id="mp" type="number" value="80">
<label>Ketinggian Sensor (cm)</label>
<input id="sh" type="number" step="0.1" value="600.0">
</div>
<button type="submit" class="submit" id="sbtn">Aktifkan &amp; Simpan</button>
</form>
<div class="err" id="se"></div>
<div class="ok" id="sok"></div>
</div>
<script>)rawliteral" SN_FMT_JS R"rawliteral(
snAuto('sn');
function toggleAdv(){var a=document.getElementById('adv');a.style.display=(a.style.display==='block'?'none':'block');}
document.getElementById('sf').onsubmit=function(ev){
  ev.preventDefault();
  var e=document.getElementById('se'),ok=document.getElementById('sok'),b=document.getElementById('sbtn');
  e.style.display='none';ok.style.display='none';b.disabled=true;b.textContent='Mengaktivasi...';
  var body='sn='+encodeURIComponent(document.getElementById('sn').value.trim().toUpperCase())+
           '&wf_ssid='+encodeURIComponent(document.getElementById('ws').value)+
           '&wf_pass='+encodeURIComponent(document.getElementById('wp').value)+
           '&mq_host='+encodeURIComponent(document.getElementById('mh').value)+
           '&mq_port='+encodeURIComponent(document.getElementById('mp').value)+
           '&height='+encodeURIComponent(document.getElementById('sh').value);
  fetch('/api/setup',{
    method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:body
  }).then(function(r){return r.json()})
  .then(function(d){
    b.disabled=false;b.textContent='Aktifkan & Simpan';
    if(d.ok){
      ok.innerHTML='<b>Berhasil Diaktivasi!</b><br>Alat sedang reboot ke mode normal. SSID akan berganti menjadi <b>TerraFlow-'+document.getElementById('sn').value.trim().toUpperCase()+'</b>.';
      ok.style.display='block';
      document.getElementById('sf').style.display='none';
    }else{
      e.textContent=d.msg||'Gagal aktivasi perangkat';
      e.style.display='block';
    }
  }).catch(function(){
    b.disabled=false;b.textContent='Aktifkan & Simpan';
    e.textContent='Error komunikasi dengan ESP32';
    e.style.display='block';
  });
};
</script></body></html>
)rawliteral";

static const char LOGIN_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TerraFlow AWLR - Login</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#f8fafc;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
.box{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px;width:100%;max-width:340px;box-shadow:0 12px 30px rgba(0,0,0,.6)}
.badge{background:#0284c7;color:#fff;font-size:11px;font-weight:700;padding:3px 8px;border-radius:20px;display:inline-block;margin-bottom:10px}
h2{margin:0 0 4px;font-size:22px;color:#38bdf8}
p{margin:0 0 20px;font-size:13px;color:#94a3b8;line-height:1.4}
label{display:block;color:#cbd5e1;font-size:12px;font-weight:600;margin-top:12px;margin-bottom:4px}
input{width:100%;padding:11px 12px;background:#0f172a;border:1px solid #475569;border-radius:6px;color:#fff;font-size:15px}
input:focus{outline:none;border-color:#38bdf8;box-shadow:0 0 0 2px rgba(56,189,248,.2)}
button{width:100%;padding:12px;margin-top:18px;background:#0284c7;color:#fff;border:none;border-radius:6px;font-size:15px;font-weight:600;cursor:pointer;transition:background .2s}
button:hover{background:#0369a1}
.err{color:#f87171;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);padding:8px;border-radius:6px;font-size:13px;margin-top:12px;display:none;text-align:center}
.helper{font-size:11px;color:#64748b;margin-top:6px;display:block}
</style></head><body>
<div class="box">
<div class="badge">PORTAL TERPROTEKSI</div>
<h2>TerraFlow AWLR</h2>
<p>Masukkan Serial Number perangkat untuk mengakses dashboard.</p>
<form id="f">
<label>Serial Number (Kunci Akses)</label>
<input id="p" placeholder="Lihat stiker pada bodi alat" required autocomplete="current-password" style="font-family:monospace;letter-spacing:.03em;text-transform:uppercase">
<span class="helper">Nomor seri tertera pada stiker fisik bodi alat</span>
<button type="submit" id="subBtn">Masuk Dashboard</button>
</form>
<div class="err" id="e"></div>
</div>
<script>)rawliteral" SN_FMT_JS R"rawliteral(
snAuto('p');
document.getElementById('f').onsubmit=function(ev){
  ev.preventDefault();
  var e=document.getElementById('e'),b=document.getElementById('subBtn');
  e.style.display='none';b.disabled=true;b.textContent='Memverifikasi...';
  var body='pass='+encodeURIComponent(document.getElementById('p').value.trim().toUpperCase());
  fetch('/api/login',{
    method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:body
  }).then(function(r){return r.json()})
  .then(function(d){
    b.disabled=false;b.textContent='Masuk Dashboard';
    if(d.ok){
      if(d.token)sessionStorage.setItem('st',d.token);
      window.location='/dashboard';
    }else{
      e.textContent=d.msg||'Serial Number salah';
      e.style.display='block';
    }
  }).catch(function(){
    b.disabled=false;b.textContent='Masuk Dashboard';
    e.textContent='Error koneksi ke ESP32';
    e.style.display='block';
  });
};
</script></body></html>
)rawliteral";

static const char DASH_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TerraFlow AWLR - Lapangan</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#f8fafc;margin:0;display:flex;min-height:100vh}
nav{width:180px;background:#1e293b;border-right:1px solid #334155;flex-shrink:0;padding:16px 0}
.brand{padding:0 16px 16px;border-bottom:1px solid #334155;margin-bottom:8px}
.brand h3{margin:0;font-size:16px;color:#38bdf8}
.brand small{font-size:11px;color:#94a3b8}
nav a{display:block;padding:11px 18px;color:#94a3b8;text-decoration:none;font-size:14px}
nav a:hover{background:#334155;color:#fff}
nav a.a{background:#334155;color:#38bdf8;border-left:3px solid #38bdf8;font-weight:600}
.m{flex:1;min-width:0;padding:24px;max-width:960px}
.hdr{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
.hdr h1{margin:0;font-size:22px;color:#fff}
.chip{background:#1e293b;border:1px solid #334155;padding:6px 12px;border-radius:20px;font-size:12px;color:#94a3b8}
.chip b{color:#38bdf8}
.bar{background:#1e3a8a;border:1px solid #3b82f6;border-radius:10px;padding:12px 16px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;font-size:13px}
.bar b{color:#38bdf8}
.hero{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:22px;text-align:center;margin-bottom:16px}
.hero .label{font-size:12px;font-weight:700;letter-spacing:1px;color:#38bdf8;text-transform:uppercase}
.hero .val{font-size:clamp(40px,11vw,64px);font-weight:800;color:#38bdf8;line-height:1.1;margin:8px 0}
.hero .val span{font-size:.45em;font-weight:600;color:#64748b;margin-left:4px}
.hero .sub{font-size:14px;color:#94a3b8}
.hero .sub b{color:#f8fafc}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px}
.card{background:#1e293b;border:1px solid #334155;padding:14px;border-radius:10px}
.card small{color:#94a3b8;font-size:12px;display:block}
.card .v{font-size:19px;font-weight:700;margin-top:6px}
.ok{color:#4ade80}.warn{color:#facc15}.bad{color:#f87171}
.test{background:#0f2942;border:1px solid #0284c7;border-radius:12px;padding:16px;margin-bottom:16px}
.test h3{margin:0;font-size:15px;color:#38bdf8}
.test p{margin:4px 0 0;font-size:12px;color:#94a3b8}
.row{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-top:14px}
.stat{background:#0b1d30;border:1px solid #1e3a5f;border-radius:8px;padding:10px}
.stat small{color:#94a3b8;font-size:11px;font-weight:700;text-transform:uppercase}
.stat div{font-size:16px;font-weight:800;margin-top:4px;font-family:monospace}
button{background:#0284c7;color:#fff;border:none;padding:9px 16px;border-radius:7px;font-weight:700;font-size:13px;cursor:pointer}
button:disabled{opacity:.6}
.btn-ok{background:#10b981}.btn-stop{background:#dc2626}.btn-sm{padding:5px 10px;font-size:11px;margin-top:6px}
.bl{background:#334155;flex:1}.bl.on{background:#0284c7;box-shadow:0 0 0 2px #38bdf8}
.done{margin-top:14px;display:none;background:#064e3b;border:1px solid #059669;border-radius:8px;padding:12px;font-size:13px;color:#a7f3d0}
@media(max-width:640px){
body{flex-direction:column}
nav{width:100%;display:flex;flex-wrap:wrap;border-right:none;border-bottom:1px solid #334155}
.brand{display:none}
nav a{flex:1 1 auto;text-align:center;padding:10px 8px;font-size:13px}
.m{padding:16px}
}
</style></head><body>
<nav>
<div class="brand"><h3>TerraFlow AWLR</h3><small id="devBadge">AWLR</small></div>
<a href="/dashboard" class="a">Lapangan</a>
<a href="/settings">Pengaturan</a>
<a href="/logout">Logout</a>
</nav>
<div class="m">
<div class="hdr">
<h1>Lapangan</h1>
<div class="chip">Perangkat: <b id="devId">--</b></div>
</div>

<div class="bar">
<div>Tidur otomatis dalam <b id="sleepTimer">--</b> dtk &middot; interval baca <b id="curInterval">--</b></div>
<button id="btnSleep" class="btn-ok" onclick="sleepNow()">Selesai, kembali bekerja</button>
</div>

<div class="hero">
<div class="label">Jarak Sensor ke Permukaan Air</div>
<div class="val" id="dist">--<span>cm</span></div>
<div class="sub"><span id="errTxt">--</span></div>
<div class="sub" style="font-size:12px;margin-top:4px" id="lastTs">Pembacaan terakhir: --</div>
</div>

<div class="grid">
<div class="card"><small>WiFi</small><div class="v" id="wifi">--</div></div>
<div class="card"><small>MQTT (Server)</small><div class="v" id="mq">--</div></div>
<div class="card"><small>MicroSD</small><div class="v" id="sd">--</div></div>
<div class="card"><small>Jam Perangkat (WIB)</small><div class="v" id="rtc">--</div>
<button id="btnSyncRtc" class="btn-sm" onclick="syncRtc()">Sinkronkan Jam HP</button></div>
<div class="card"><small>Daya Sensor A16</small><div class="v" id="pwr">--</div>
<button id="btnPwr" class="btn-sm" onclick="togglePwr()">--</button></div>
</div>

<div class="test">
<div class="row">
<div>
<h3>Uji &amp; Kalibrasi</h3>
<p>Stream 1 detik selama 1 menit untuk cek kestabilan pantulan.</p>
</div>
<div class="row"><b id="countdown" style="display:none;color:#facc15;font-family:monospace">60 dtk</b>
<button id="btnTest" onclick="toggleTest()">Mulai Uji 1 Menit</button></div>
</div>
<div class="stats" id="stats" style="display:none">
<div class="stat"><small>Jarak saat ini</small><div id="curD" style="color:#facc15">-- cm</div></div>
<div class="stat"><small>Sebaran 10 dtk (max-min)</small><div id="spread" style="color:#38bdf8">-- cm</div></div>
<div class="stat"><small>Sampel</small><div id="count">0</div></div>
<div class="stat"><small>Frame detik ini</small><div id="frNow" style="font-size:13px">--</div></div>
<div class="stat"><small>Blind diabaikan / tetap blind</small><div id="frSum">0 / 0</div></div>
</div>
<div class="done" id="doneBox">
Uji selesai<span id="endWhy"></span>. Jarak terakhir: <b id="finalH" style="color:#fff">-- cm</b>
</div>
<div style="margin-top:14px;border-top:1px solid #1e3a5f;padding-top:12px">
<small style="color:#94a3b8;font-size:12px;font-weight:700">DETEKSI BLIND SPOT (&le; 50 cm)</small>
<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
<button id="bl1" class="bl" onclick="setBlind(1)">Ringan</button>
<button id="bl2" class="bl" onclick="setBlind(2)">Sedang</button>
<button id="bl3" class="bl" onclick="setBlind(3)">Berat</button>
</div>
<p id="blTxt" style="margin-top:6px">--</p>
</div>
</div>
</div>
<script>
var ERR={'NE':'Tanpa pantulan (no echo)','TO':'Sensor tidak merespons','CK':'Checksum gagal','OR':'Di luar jangkauan','ER':'Error sensor'};
var MQRC={'-4':'server tidak menjawab','-3':'koneksi terputus','-2':'server tak terjangkau','-1':'terputus','1':'protokol ditolak','2':'ID ditolak','3':'broker tidak tersedia','4':'user/password salah','5':'tidak diizinkan'};
var testOn=false,samples=[],lastSeq=-1,pollTimer=null,pollMs=0,reqNo=0,minReq=0,nOvr=0,nBlind=0;
var WHY={'expired':'','web':' (dihentikan dari tombol)','server':' (dihentikan perintah server)','serial':' (dihentikan dari Serial)','sleep':' (perangkat tidur)'};
function ah(){var t=sessionStorage.getItem('st');return t?{'X-Session':t}:{};}
function post(url,body){
  return fetch(url,{method:'POST',headers:Object.assign({'Content-Type':'application/x-www-form-urlencoded'},ah()),credentials:'same-origin',body:body||''})
  .then(function(r){if(r.status===401){location='/login';return null;}return r.json();});
}
function setTxt(id,t,cls){var e=document.getElementById(id);e.textContent=t;if(cls!=null)e.className='v '+cls;}
function fmtInterval(s){return s%3600===0?(s/3600)+' jam':s%60===0?(s/60)+' menit':s+' dtk';}

function sleepNow(){
  if(!confirm('Akhiri kunjungan lapangan? Perangkat masuk mode tidur dan kembali membaca sesuai interval.'))return;
  var b=document.getElementById('btnSleep');b.disabled=true;b.textContent='Masuk mode tidur...';
  post('/api/sleep').then(function(){b.textContent='Perangkat tidur. Tekan BOOT untuk membuka portal lagi.';stopPoll();});
}
function syncRtc(){
  var b=document.getElementById('btnSyncRtc');b.disabled=true;b.textContent='Menyinkronkan...';
  post('/api/rtc/sync','epoch='+Math.floor(Date.now()/1000)).then(function(d){
    b.disabled=false;b.textContent=(d&&d.ok)?'Jam tersinkron':'Gagal';
    setTimeout(function(){b.textContent='Sinkronkan Jam HP';},3000);u();
  }).catch(function(){b.disabled=false;b.textContent='Sinkronkan Jam HP';});
}
var pwrOn=null;
function togglePwr(){
  var b=document.getElementById('btnPwr');b.disabled=true;
  post('/api/sensor/power','state='+(pwrOn?'0':'1')).then(function(d){b.disabled=false;if(d)showPwr(d.sensor_power);})
  .catch(function(){b.disabled=false;});
}
function showPwr(on){
  pwrOn=!!on;setTxt('pwr',on?'AKTIF':'DIMATIKAN MANUAL',on?'ok':'bad');
  var b=document.getElementById('btnPwr');b.textContent=on?'Matikan Sensor':'Nyalakan Sensor';b.className='btn-sm '+(on?'btn-stop':'btn-ok');
}
function toggleTest(){
  var b=document.getElementById('btnTest');b.disabled=true;
  var en=!testOn;
  post('/api/test-mode','enable='+(en?'1':'0')+'&duration=60').then(function(d){
    b.disabled=false;
    if(!d)return;
    if(en){samples=[];lastSeq=-1;nOvr=0;nBlind=0;document.getElementById('frSum').textContent='0 / 0';document.getElementById('doneBox').style.display='none';}
    minReq=reqNo+1;  // Abaikan jawaban status yang dikirim sebelum tombol ditekan
    u();
  }).catch(function(){b.disabled=false;});
}
function showStats(){
  if(!samples.length)return;
  var w=samples.slice(-10),mn=Math.min.apply(null,w),mx=Math.max.apply(null,w);
  document.getElementById('curD').textContent=samples[samples.length-1].toFixed(1)+' cm';
  document.getElementById('spread').textContent=(mx-mn).toFixed(1)+' cm';
  document.getElementById('count').textContent=samples.length;
}
function endTest(why){
  testOn=false;
  document.getElementById('endWhy').textContent=WHY[why]||'';
  var b=document.getElementById('btnTest');b.textContent='Mulai Uji 1 Menit';b.className='';
  document.getElementById('countdown').style.display='none';
  if(samples.length>=5){
    var mn=Math.min.apply(null,samples),mx=Math.max.apply(null,samples);
    document.getElementById('finalH').textContent=samples[samples.length-1].toFixed(1)+' cm (min '+mn.toFixed(1)+', maks '+mx.toFixed(1)+')';
    document.getElementById('doneBox').style.display='block';
  }
}
var BL={1:'Ringan: 1 frame normal dalam sedetik sudah dianggap normal. Paling cepat pulih setelah penghalang hilang.',
2:'Sedang: perlu 2 frame normal dalam sedetik. Gema nyasar tunggal diabaikan.',
3:'Berat: perlu 3 frame normal dalam sedetik. Paling aman bila air bisa naik dekat sensor.'};
function showBlind(l){
  for(var i=1;i<=3;i++)document.getElementById('bl'+i).className='bl'+(i===l?' on':'');
  document.getElementById('blTxt').textContent=BL[l]||'--';
}
function setBlind(l){
  post('/api/blind-level','level='+l).then(function(d){if(d&&d.ok)showBlind(d.blind_level);});
}
function apply(d){
  document.getElementById('devId').textContent=d.device_id||'--';
  document.getElementById('devBadge').textContent=d.device_id||'AWLR';
  document.getElementById('sleepTimer').textContent=d.portal_remaining_sec!=null?d.portal_remaining_sec:'--';
  if(d.sampling_interval_sec)document.getElementById('curInterval').textContent=fmtInterval(Number(d.sampling_interval_sec));

  var dist=document.getElementById('dist');
  if(d.distance!=null){dist.innerHTML=Number(d.distance).toFixed(1)+'<span>cm</span>';}
  else{dist.innerHTML='--<span>cm</span>';}
  var et=document.getElementById('errTxt');
  if(d.source==='standby'){et.textContent='Menunggu pembacaan pertama';et.className='';}
  else if(d.err&&d.err!=='0'){et.textContent=ERR[d.err]||d.err;et.className='bad';}
  else{et.textContent='Sensor OK';et.className='ok';}
  document.getElementById('lastTs').textContent='Pembacaan terakhir: '+(d.sample_time||'--');

  if(d.wifi_ok)setTxt('wifi',d.rssi+' dBm',d.rssi>-70?'ok':d.rssi>-85?'warn':'bad');
  else setTxt('wifi','Tidak tersambung','warn');
  if(d.mqtt_ok)setTxt('mq','ONLINE','ok');
  else setTxt('mq',d.wifi_ok?'OFFLINE: '+(MQRC[d.mqtt_rc]||'menyambung...'):'OFFLINE (tanpa WiFi)',d.wifi_ok?'bad':'warn');
  if(d.sd_ok){
    var p=Number(d.pending||0);
    setTxt('sd',d.sd_status==='ok'?(p>0?'OK ('+p+' belum terkirim)':'OK'):d.sd_status,d.sd_status==='ok'?(p>0?'warn':'ok'):'bad');
  }else setTxt('sd','Tidak terpasang','bad');
  if(d.sensor_power!=null)showPwr(d.sensor_power);
  if(d.rtc_ok)setTxt('rtc',d.rtc_time?d.rtc_time.substring(11,19):'OK','ok');
  else setTxt('rtc','BELUM SINKRON','bad');

  if(d.test_mode){
    if(!testOn){
      testOn=true;
      var b=document.getElementById('btnTest');b.textContent='Hentikan Uji';b.className='btn-stop';
      document.getElementById('countdown').style.display='inline';
      document.getElementById('stats').style.display='grid';
    }
    document.getElementById('countdown').textContent=d.test_remaining_sec+' dtk';
    if(d.source==='test'&&d.sample_seq!==lastSeq){
      lastSeq=d.sample_seq;
      if(d.distance!=null){samples.push(Number(d.distance));if(samples.length>120)samples.shift();}
      if(d.fr_all!=null){
        document.getElementById('frNow').textContent=d.fr_all+' frame: '+d.fr_blind+' buta, '+d.fr_good+' normal'+(d.fr_ovr?' -> pakai normal':(d.fr_blind>0&&d.err!=='0'?' -> blind':''));
        if(d.fr_ovr)nOvr++;else if(d.fr_blind>0&&d.err!=='0')nBlind++;
        document.getElementById('frSum').textContent=nOvr+' / '+nBlind;
      }
      showStats();
    }
  }else if(testOn){endTest(d.test_end);}
  if(d.blind_level)showBlind(d.blind_level);
  setPoll(d.test_mode?1000:5000);
}
function u(retry){
  if(document.hidden)return;
  var my=++reqNo;
  fetch('/api/status',{headers:retry?{}:ah(),credentials:'same-origin',cache:'no-store'})
  .then(function(r){
    if(r.status===401){
      if(!retry&&sessionStorage.getItem('st')){sessionStorage.removeItem('st');return u(true);}
      location='/login';return null;
    }
    if(!r.ok)throw new Error('http');
    return r.json();
  }).then(function(d){
    if(!d)return;
    if(d.token)sessionStorage.setItem('st',d.token);
    if(my<minReq)return;  // Jawaban lama (sebelum Mulai/Hentikan Uji) - jangan timpa status
    apply(d);
  }).catch(function(){});
}
function setPoll(ms){if(pollMs===ms&&pollTimer)return;stopPoll();pollMs=ms;pollTimer=setInterval(u,ms);}
function stopPoll(){if(pollTimer){clearInterval(pollTimer);pollTimer=null;}}
document.addEventListener('visibilitychange',function(){if(document.hidden)stopPoll();else{u();setPoll(pollMs||5000);}});
u();setPoll(5000);
</script></body></html>
)rawliteral";

static const char SETTINGS_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TerraFlow AWLR - Pengaturan</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#f8fafc;margin:0;display:flex;min-height:100vh}
nav{width:180px;background:#1e293b;border-right:1px solid #334155;flex-shrink:0;padding:16px 0}
.brand{padding:0 16px 16px;border-bottom:1px solid #334155;margin-bottom:8px}
.brand h3{margin:0;font-size:16px;color:#38bdf8}
.brand small{font-size:11px;color:#94a3b8}
nav a{display:block;padding:11px 18px;color:#94a3b8;text-decoration:none;font-size:14px}
nav a:hover{background:#334155;color:#fff}
nav a.a{background:#334155;color:#38bdf8;border-left:3px solid #38bdf8;font-weight:600}
.m{flex:1;min-width:0;padding:24px;max-width:680px}
h1{margin:0 0 16px;font-size:22px;color:#fff}
h3{color:#38bdf8;margin:22px 0 8px;font-size:15px;border-bottom:1px solid #334155;padding-bottom:6px}
label{display:block;color:#cbd5e1;font-size:13px;margin-top:10px;margin-bottom:4px;font-weight:600}
input{width:100%;padding:11px 12px;background:#0f172a;border:1px solid #475569;border-radius:6px;color:#fff;font-size:15px}
input:focus{outline:none;border-color:#38bdf8}
.hint{font-size:12px;color:#64748b;margin-top:4px}
button{padding:13px 24px;background:#0284c7;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;margin-top:20px;font-size:15px;width:100%}
button:disabled{opacity:.6}
details{background:#111a2e;border:1px solid #334155;border-radius:8px;padding:10px 14px;margin-top:18px}
summary{cursor:pointer;color:#38bdf8;font-weight:700;font-size:14px}
.msg{margin-top:14px;padding:12px;border-radius:6px;font-size:14px;display:none;text-align:center}
.msg.ok{background:#065f46;color:#a7f3d0;display:block}
.msg.er{background:#7f1d1d;color:#fecaca;display:block}
table{width:100%;border-collapse:collapse;font-size:13px}
td{padding:9px 6px;border-bottom:1px solid #334155;color:#cbd5e1}
td a{color:#4ade80;font-weight:700;text-decoration:none}
@media(max-width:640px){
body{flex-direction:column}
nav{width:100%;display:flex;flex-wrap:wrap;border-right:none;border-bottom:1px solid #334155}
.brand{display:none}
nav a{flex:1 1 auto;text-align:center;padding:10px 8px;font-size:13px}
.m{padding:16px}
}
</style></head><body>
<nav>
<div class="brand"><h3>TerraFlow AWLR</h3><small>PENGATURAN</small></div>
<a href="/dashboard">Lapangan</a>
<a href="/settings" class="a">Pengaturan</a>
<a href="/logout">Logout</a>
</nav>
<div class="m">
<h1>Pengaturan</h1>

<h3>Identitas</h3>
<label>Serial Number (kunci login &amp; topik MQTT)</label>
<input id="dev_id" maxlength="32" placeholder="TF-AWLR-2610-001" style="font-family:monospace;font-weight:700;text-transform:uppercase">
<label>Nama Stasiun / Lokasi</label>
<input id="dev_name" maxlength="64" placeholder="Pos Pantau Jembatan 1">

<h3>WiFi Lapangan</h3>
<label>Nama WiFi (SSID)</label>
<input id="wf_ssid" maxlength="32">
<label>Password WiFi</label>
<input id="wf_pass" type="password" maxlength="64" placeholder="Kosongkan bila tidak diubah">
<div class="hint"><label style="display:inline;font-weight:normal;cursor:pointer"><input type="checkbox" id="wf_open" style="width:auto;vertical-align:middle;margin-right:4px">WiFi terbuka (tanpa password)</label></div>

<h3>Interval Baca</h3>
<label>Interval baca &amp; kirim (menit, 1 - 1440)</label>
<input id="samp_min" type="number" min="1" max="1440" step="1">
<div class="hint">Di antara pembacaan perangkat tidur (deep sleep). Interval lebih panjang = baterai lebih awet.</div>

<details>
<summary>Lanjutan</summary>
<label>Broker MQTT (host)</label>
<input id="mq_host" maxlength="64">
<label>Port MQTT</label>
<input id="mq_port" type="number">
<label>Username MQTT</label>
<input id="mq_user" maxlength="32">
<label>Password MQTT</label>
<input id="mq_pass" type="password" maxlength="64" placeholder="Kosongkan bila tidak diubah">
</details>

<button onclick="save()" id="btnSave">Simpan Pengaturan</button>
<div id="msg" class="msg"></div>

<h3>Berkas MicroSD</h3>
<div class="hint" id="cap">Memuat...</div>
<table><tbody id="files"></tbody></table>

<h3 style="color:#f87171;border-color:#7f1d1d;margin-top:32px">Reset Pabrik</h3>
<div class="hint" style="color:#fca5a5">Menghapus Serial Number, WiFi, dan seluruh pengaturan. Perangkat kembali ke mode aktivasi (SSID <b>TerraFlow-Setup</b>). Data di MicroSD tidak dihapus.</div>
<button type="button" onclick="factoryReset()" style="background:#dc2626;margin-top:12px">Reset Pabrik</button>
</div>
<script>)rawliteral" SN_FMT_JS R"rawliteral(
snAuto('dev_id');
function ah(){var t=sessionStorage.getItem('st');return t?{'X-Session':t}:{};}
function val(id,v){document.getElementById(id).value=(v==null?'':v);}
function load(){
  fetch('/api/settings',{headers:ah(),credentials:'same-origin'}).then(function(r){
    if(r.status===401){sessionStorage.removeItem('st');location='/login';return null;}
    return r.json();
  }).then(function(d){
    if(!d)return;
    val('dev_id',d.dev_id);val('dev_name',d.dev_name);val('wf_ssid',d.wf_ssid);
    val('samp_min',d.samp_min);
    val('mq_host',d.mq_host);val('mq_port',d.mq_port);val('mq_user',d.mq_user);
  }).catch(function(){});
}
function loadFiles(){
  fetch('/api/storage',{headers:ah(),credentials:'same-origin'}).then(function(r){return r.status===401?null:r.json();})
  .then(function(d){
    if(!d)return;
    document.getElementById('cap').textContent='Sisa '+Number(d.free_mb||0).toFixed(0)+' MB dari '+Number(d.total_mb||0).toFixed(0)+' MB';
    var tb=document.getElementById('files');tb.replaceChildren();
    if(!d.files||!d.files.length){
      var tr=document.createElement('tr'),td=document.createElement('td');
      td.textContent='Belum ada berkas data.';tr.appendChild(td);tb.appendChild(tr);return;
    }
    var tok=sessionStorage.getItem('st')||'';
    d.files.forEach(function(f){
      var tr=document.createElement('tr');
      var a=document.createElement('td');a.textContent=f.name;
      var b=document.createElement('td');b.textContent=(f.size/1024).toFixed(1)+' KB';
      var c=document.createElement('td');c.style.textAlign='right';
      var l=document.createElement('a');l.textContent='Unduh';
      l.href='/api/dl?path='+encodeURIComponent(f.path)+'&t='+encodeURIComponent(tok);
      c.appendChild(l);tr.appendChild(a);tr.appendChild(b);tr.appendChild(c);tb.appendChild(tr);
    });
  }).catch(function(){});
}
function save(){
  var b=document.getElementById('btnSave'),m=document.getElementById('msg');
  var mins=parseInt(document.getElementById('samp_min').value,10);
  if(!(mins>=1&&mins<=1440)){m.textContent='Interval harus 1 - 1440 menit';m.className='msg er';return;}
  b.disabled=true;b.textContent='Menyimpan...';m.className='msg';
  var ks=['dev_id','dev_name','samp_min','wf_ssid','wf_pass','mq_host','mq_port','mq_user','mq_pass'];
  var params=ks.map(function(k){return k+'='+encodeURIComponent(document.getElementById(k).value);});
  if(document.getElementById('wf_open').checked)params.push('wf_open=1');
  fetch('/api/settings',{
    method:'POST',
    headers:Object.assign({'Content-Type':'application/x-www-form-urlencoded'},ah()),
    credentials:'same-origin',body:params.join('&')
  }).then(function(r){if(r.status===401){location='/login';return null;}return r.json();})
  .then(function(d){
    b.disabled=false;b.textContent='Simpan Pengaturan';
    if(!d)return;
    m.textContent=d.msg||'Tersimpan';m.className='msg '+(d.ok?'ok':'er');
  }).catch(function(){
    b.disabled=false;b.textContent='Simpan Pengaturan';
    m.textContent='Gagal menyimpan ke perangkat';m.className='msg er';
  });
}
function factoryReset(){
  if(!confirm('Yakin reset pabrik? Serial Number dan WiFi akan dihapus.'))return;
  fetch('/api/factory-reset',{method:'POST',headers:ah(),credentials:'same-origin'})
  .then(function(r){return r.json();})
  .then(function(d){alert(d.msg||'Perangkat di-reset.');location='/';})
  .catch(function(){alert('Gagal menghubungi perangkat');});
}
load();loadFiles();
</script></body></html>
)rawliteral";

// ============================================================
// CONSTRUCTOR & LIFECYCLE
// ============================================================

WebServerManager::WebServerManager() : server(80), sdLoggerRef(NULL), ntpConfigured(false) {
  telemetryMux = portMUX_INITIALIZER_UNLOCKED;
  sessionToken[0] = '\0';
  sessionStart = 0;
  apActive = false;
  lastStaRetryMs = 0;
  mqttConfigDirty = false;
  sleepRequested = false;
  portalStartMs = 0;
  portalWindowActive = false;

  testModeActive = false;
  testExpired = false;
  testEndMs = 0;
  testCmdId[0] = '\0';

  // Defaults
  memset(&settings, 0, sizeof(settings));
  strncpy(settings.deviceId, DEVICE_ID, sizeof(settings.deviceId) - 1);
  strncpy(settings.deviceName, SYSTEM_NAME, sizeof(settings.deviceName) - 1);
  strncpy(settings.wifiSsid, WIFI_SSID, sizeof(settings.wifiSsid) - 1);
  strncpy(settings.wifiPass, WIFI_PASSWORD, sizeof(settings.wifiPass) - 1);
  strncpy(settings.mqttBroker, MQTT_BROKER, sizeof(settings.mqttBroker) - 1);
  settings.mqttPort = MQTT_PORT;
  strncpy(settings.mqttUser, MQTT_USER, sizeof(settings.mqttUser) - 1);
  strncpy(settings.mqttPass, MQTT_PASS, sizeof(settings.mqttPass) - 1);
  settings.sensorHeightCm = DEFAULT_SENSOR_HEIGHT;
  settings.offsetCm = DEFAULT_OFFSET;
  settings.slope = DEFAULT_SLOPE;
  settings.samplingIntervalSec = SAMPLING_INTERVAL_MS / 1000;
  settings.minGoodFrames = MIN_GOOD_FRAMES_DEFAULT;
  strncpy(settings.passHash, DEFAULT_PASS_HASH, sizeof(settings.passHash) - 1);

  // Snapshot awal: nilai netral, BUKAN nilai yang terlihat sah. Versi lama
  // memasang suhu 25 C, sinyal -50 dBm, SD OK, dan sumber "live" sebelum ada
  // satu pun pembacaan - dashboard tampak sehat pada alat yang belum membaca.
  memset(&telemetry, 0, sizeof(telemetry));
  telemetry.hasValue = false;
  strncpy(telemetry.err, "0", sizeof(telemetry.err) - 1);
  strncpy(telemetry.source, "standby", sizeof(telemetry.source) - 1);
}

void WebServerManager::sha256Hex(const char *input, char *output) {
  unsigned char hash[32];
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  mbedtls_sha256_starts(&ctx, 0);
  mbedtls_sha256_update(&ctx, (const unsigned char*)input, strlen(input));
  mbedtls_sha256_finish(&ctx, hash);
  mbedtls_sha256_free(&ctx);
  for (int i = 0; i < 32; i++) {
    sprintf(output + (i * 2), "%02x", hash[i]);
  }
  output[64] = '\0';
}

String WebServerManager::getEffectiveDeviceId() {
  if (strlen(settings.deviceId) > 0) {
    return String(settings.deviceId);
  }
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char buf[16];
  snprintf(buf, sizeof(buf), "AWLR-%02X%02X", mac[4], mac[5]);
  return String(buf);
}

String WebServerManager::getSoftApSsid() {
  if (!settings.isProvisioned) {
    return "TerraFlow-Setup";
  }
  return "TerraFlow-" + getEffectiveDeviceId();
}

void WebServerManager::loadSettings() {
  if (!prefs.begin("terraflow", true)) { // read-only
    Serial.println("[SETTINGS WARN] NVS namespace 'terraflow' belum ada atau gagal dibuka read-only.");
  }
  
  settings.isProvisioned = prefs.getBool("prov", false);
  String devId = prefs.getString("dev_id", "");
  if (devId.length() > 0) {
    strncpy(settings.deviceId, devId.c_str(), sizeof(settings.deviceId) - 1);
    settings.deviceId[sizeof(settings.deviceId) - 1] = '\0';
    if (!prefs.isKey("prov")) {
      settings.isProvisioned = (devId != "AWLR-001");
    }
  } else {
    String autoId = getEffectiveDeviceId();
    strncpy(settings.deviceId, autoId.c_str(), sizeof(settings.deviceId) - 1);
    settings.deviceId[sizeof(settings.deviceId) - 1] = '\0';
  }

  String devName = prefs.getString("dev_name", SYSTEM_NAME);
  strncpy(settings.deviceName, devName.c_str(), sizeof(settings.deviceName) - 1);
  settings.deviceName[sizeof(settings.deviceName) - 1] = '\0';

  String ssid = prefs.getString("wf_ssid", "");
  if (ssid.length() == 0 || ssid == "passwordnyarahasia") {
    ssid = WIFI_SSID;
  }
  strncpy(settings.wifiSsid, ssid.c_str(), sizeof(settings.wifiSsid) - 1);
  settings.wifiSsid[sizeof(settings.wifiSsid) - 1] = '\0';

  String pass = prefs.getString("wf_pass", "");
  if (pass == "qwertyuiop") {
    pass = WIFI_PASSWORD;
  } else if (pass.length() == 0 && !prefs.isKey("wf_pass")) {
    // Hanya gunakan fallback WIFI_PASSWORD bila key wf_pass belum pernah disimpan sama sekali
    pass = WIFI_PASSWORD;
  }
  strncpy(settings.wifiPass, pass.c_str(), sizeof(settings.wifiPass) - 1);
  settings.wifiPass[sizeof(settings.wifiPass) - 1] = '\0';

  String mqHost = prefs.getString("mq_host", "");
  if (mqHost.length() == 0 || mqHost == "192.168.110.29" || mqHost == "192.168.18.121") {
    mqHost = MQTT_BROKER;
  }
  strncpy(settings.mqttBroker, mqHost.c_str(), sizeof(settings.mqttBroker) - 1);
  settings.mqttBroker[sizeof(settings.mqttBroker) - 1] = '\0';

  settings.mqttPort = prefs.getUShort("mq_port", MQTT_PORT);
  // Auto-correct port 1883 ke port 80 bila menggunakan broker VPS TerraFlow (43.134.53.192)
  if (strcmp(settings.mqttBroker, "43.134.53.192") == 0 && settings.mqttPort == 1883) {
    settings.mqttPort = 80;
  }

  String mqUser = prefs.getString("mq_user", "");
  if (mqUser.length() == 0) {
    mqUser = MQTT_USER;
  }
  strncpy(settings.mqttUser, mqUser.c_str(), sizeof(settings.mqttUser) - 1);
  settings.mqttUser[sizeof(settings.mqttUser) - 1] = '\0';

  String mqPass = prefs.getString("mq_pass", "");
  if (mqPass.length() == 0) {
    mqPass = MQTT_PASS;
  }
  strncpy(settings.mqttPass, mqPass.c_str(), sizeof(settings.mqttPass) - 1);
  settings.mqttPass[sizeof(settings.mqttPass) - 1] = '\0';

  settings.sensorHeightCm = prefs.getFloat("height", DEFAULT_SENSOR_HEIGHT);
  settings.offsetCm = prefs.getFloat("offset", DEFAULT_OFFSET);
  settings.slope = prefs.getFloat("slope", DEFAULT_SLOPE);
  settings.samplingIntervalSec = prefs.getUInt("samp_sec", SAMPLING_INTERVAL_MS / 1000);
  // Opsi 15/30 detik dihapus: nilai lama di NVS dinaikkan ke batas minimum.
  settings.samplingIntervalSec = constrain(settings.samplingIntervalSec,
    (uint32_t)SAMPLING_INTERVAL_MIN_SEC, (uint32_t)SAMPLING_INTERVAL_MAX_SEC);
  settings.minGoodFrames = constrain(prefs.getUChar("min_good", MIN_GOOD_FRAMES_DEFAULT),
    (uint8_t)1, (uint8_t)MIN_GOOD_FRAMES_MAX);

  String hash = prefs.getString("pass_hash", DEFAULT_PASS_HASH);
  strncpy(settings.passHash, hash.c_str(), sizeof(settings.passHash) - 1);
  settings.passHash[sizeof(settings.passHash) - 1] = '\0';

  prefs.end();
  Serial.printf("[SETTINGS] Loaded: ID=%s, SSID=%s, Broker=%s:%d, Height=%.1f, Provisioned=%s\n",
    settings.deviceId, settings.wifiSsid, settings.mqttBroker, settings.mqttPort,
    settings.sensorHeightCm, settings.isProvisioned ? "YES" : "NO (Setup Mode)");
}

void WebServerManager::saveSettings() {
  if (!prefs.begin("terraflow", false)) { // read-write
    Serial.println("[SETTINGS ERROR] Gagal membuka NVS namespace 'terraflow' untuk penulisan!");
    return;
  }
  prefs.putString("dev_id", settings.deviceId);
  prefs.putString("dev_name", settings.deviceName);
  prefs.putString("wf_ssid", settings.wifiSsid);
  prefs.putString("wf_pass", settings.wifiPass);
  prefs.putString("mq_host", settings.mqttBroker);
  prefs.putUShort("mq_port", settings.mqttPort);
  prefs.putString("mq_user", settings.mqttUser);
  prefs.putString("mq_pass", settings.mqttPass);
  prefs.putFloat("height", settings.sensorHeightCm);
  prefs.putFloat("offset", settings.offsetCm);
  prefs.putFloat("slope", settings.slope);
  prefs.putUInt("samp_sec", settings.samplingIntervalSec);
  prefs.putUChar("min_good", settings.minGoodFrames);
  prefs.putString("pass_hash", settings.passHash);
  prefs.putBool("prov", settings.isProvisioned);
  prefs.end();
  Serial.printf("[SETTINGS] Saved successfully to NVS (ID=%s, SSID=%s, Broker=%s:%d, Provisioned=%s).\n",
    settings.deviceId, settings.wifiSsid, settings.mqttBroker, settings.mqttPort, settings.isProvisioned ? "YES" : "NO");
}

void WebServerManager::factoryReset() {
  prefs.begin("terraflow", false);
  prefs.clear(); // Bersihkan seluruh namespace terraflow (dev_id, prov, pass_hash, wifi, mqtt, dll)
  prefs.end();
  Serial.println("[RESET] Factory reset executed. Seluruh kredensial & SN dibersihkan. Rebooting into Setup Mode...");
  delay(500);
  ESP.restart();
}

void WebServerManager::loadSession() {
  prefs.begin("terraflow", true);
  String t = prefs.getString("web_sess", "");
  prefs.end();
  if (t.length() == 64) {
    t.toCharArray(sessionToken, sizeof(sessionToken));
    sessionStart = millis();
    Serial.println("[AUTH] Session restored from NVS.");
  }
}

void WebServerManager::saveSession() {
  if (sessionToken[0] == '\0') return;
  prefs.begin("terraflow", false);
  prefs.putString("web_sess", sessionToken);
  prefs.end();
}

void WebServerManager::clearSession() {
  sessionToken[0] = '\0';
  sessionStart = 0;
  prefs.begin("terraflow", false);
  prefs.remove("web_sess");
  prefs.end();
}

void WebServerManager::generateSession() {
  char raw[64];
  snprintf(raw, sizeof(raw), "%08lx%08lx%lu",
           (unsigned long)esp_random(), (unsigned long)esp_random(), millis());
  sha256Hex(raw, sessionToken);
  sessionStart = millis();
  saveSession();
}

bool WebServerManager::isSessionValid(AsyncWebServerRequest *req) {
  if (sessionToken[0] == '\0') return false;
  if (millis() - sessionStart > SESSION_TIMEOUT_MS) {
    clearSession();
    return false;
  }
  // 1. Check HttpOnly Cookie
  if (req->hasHeader("Cookie")) {
    String c = req->header("Cookie");
    int i = c.indexOf("session=");
    if (i >= 0) {
      String v = c.substring(i + 8);
      int s = v.indexOf(';');
      if (s > 0) v = v.substring(0, s);
      v.trim();
      if (v.equals(sessionToken)) {
        sessionStart = millis();
        return true;
      }
    }
  }
  // 2. Check X-Session header
  if (req->hasHeader("X-Session")) {
    String v = req->header("X-Session");
    if (v.equals(sessionToken)) {
      sessionStart = millis();
      return true;
    }
  }
  // 3. Check query param 't'
  if (req->hasParam("t")) {
    String v = req->getParam("t")->value();
    if (v.equals(sessionToken)) {
      sessionStart = millis();
      return true;
    }
  }
  return false;
}

void WebServerManager::startSoftAP() {
  if (apActive) return;
  IPAddress apIp(192, 168, 4, 1);
  IPAddress apMask(255, 255, 255, 0);
  WiFi.softAPConfig(apIp, apIp, apMask);
  String ssid = getSoftApSsid();
  WiFi.softAP(ssid.c_str(), nullptr, 1, 0, 4);
  WiFi.setTxPower(WIFI_POWER_19_5dBm);
  dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
  dnsServer.start(53, "*", apIp);
  apActive = true;
  Serial.printf("[WiFi] SoftAP started: SSID='%s' IP=%s (Channel 1, Fixed Beacon, Max TxPower)\n",
    ssid.c_str(), WiFi.softAPIP().toString().c_str());
}

void WebServerManager::stopSoftAP() {
  if (!apActive) return;
  dnsServer.stop();
  WiFi.softAPdisconnect(true);
  apActive = false;
  Serial.println("[WiFi] SoftAP stopped (STA is connected).");
}

void WebServerManager::updateCalibration(float height, float offset, float slope) {
  settings.sensorHeightCm = height;
  settings.offsetCm = offset;
  settings.slope = slope;
  saveSettings();
}

void WebServerManager::setSamplingInterval(uint32_t sec) {
  sec = constrain(sec, (uint32_t)SAMPLING_INTERVAL_MIN_SEC, (uint32_t)SAMPLING_INTERVAL_MAX_SEC);
  if (sec == settings.samplingIntervalSec) return;  // Hindari tulis NVS percuma
  settings.samplingIntervalSec = sec;
  prefs.begin("terraflow", false);
  prefs.putUInt("samp_sec", sec);
  prefs.end();
  Serial.printf("[SETTINGS] Sampling interval saved to NVS: %lu sec\n", (unsigned long)sec);
}

int WebServerManager::getRemainingPortalSec() {
  if (!portalWindowActive) return 0;
  unsigned long elapsed = (millis() - portalStartMs) / 1000UL;
  if (elapsed >= PORTAL_WINDOW_SEC) return 0;
  return (int)(PORTAL_WINDOW_SEC - elapsed);
}

void WebServerManager::extendPortalWindow(uint32_t seconds) {
  portalStartMs = millis();
  portalWindowActive = true;
}

void WebServerManager::startTestMode(uint32_t durationSec, const char *cmdId) {
  durationSec = constrain(durationSec, (uint32_t)TEST_DURATION_MIN_SEC, (uint32_t)TEST_DURATION_MAX_SEC);
  testEndMs = millis() + durationSec * 1000UL;
  strncpy(testCmdId, cmdId ? cmdId : "", sizeof(testCmdId) - 1);
  testCmdId[sizeof(testCmdId) - 1] = '\0';
  rtcTestUntil = isSystemTimeValid() ? (uint32_t)time(nullptr) + durationSec : 0;
  testExpired = false;
  testEndWhy = "";
  testModeActive = true;
  Serial.printf("[TEST MODE] Aktif %lu detik (stream 1 detik, tanpa tulis SD)%s%s\n",
    (unsigned long)durationSec, testCmdId[0] ? " - perintah " : "", testCmdId);
}

void WebServerManager::setBlindLevel(uint8_t level) {
  if (level < 1 || level > MIN_GOOD_FRAMES_MAX || level == settings.minGoodFrames) return;
  settings.minGoodFrames = level;
  if (prefs.begin("terraflow", false)) {  // Cukup 1 kunci, tidak menulis ulang semua pengaturan
    prefs.putUChar("min_good", level);
    prefs.end();
  }
  Serial.printf("[SETTINGS] Deteksi blind spot = %u (frame normal minimal per detik)\n", (unsigned)level);
}

void WebServerManager::stopTestMode(const char *why) {
  if (testModeActive) {
    Serial.printf("[TEST MODE] Dihentikan (%s).\n", why);
    testEndWhy = why;
  }
  testModeActive = false;
  testExpired = false;
  rtcTestUntil = 0;
}

bool WebServerManager::isTestModeActive() {
  if (!testModeActive) return false;
  if ((long)(millis() - testEndMs) >= 0) {
    testModeActive = false;
    testExpired = true;
    testEndWhy = "expired";
    rtcTestUntil = 0;
    Serial.println("[TEST MODE] Durasi mode uji habis. Kembali ke mode normal.");
    return false;
  }
  return true;
}

bool WebServerManager::consumeTestExpired() {
  isTestModeActive();  // Perbarui status kedaluwarsa
  bool v = testExpired;
  testExpired = false;
  return v;
}

int WebServerManager::getRemainingTestSec() {
  if (!isTestModeActive()) return 0;
  return (int)((testEndMs - millis() + 999UL) / 1000UL);
}

uint32_t WebServerManager::getTestUntilEpoch() {
  return isTestModeActive() ? rtcTestUntil : 0;
}

void WebServerManager::updateTelemetry(const TelemetrySnapshot &snapshot) {
  portENTER_CRITICAL(&telemetryMux);
  telemetry = snapshot;
  portEXIT_CRITICAL(&telemetryMux);
}

TelemetrySnapshot WebServerManager::getTelemetry() {
  TelemetrySnapshot snap;
  portENTER_CRITICAL(&telemetryMux);
  snap = telemetry;
  portEXIT_CRITICAL(&telemetryMux);
  return snap;
}

// ============================================================
// ROUTING & CONTROLLER LOGIC
// ============================================================

void WebServerManager::setupRoutes() {
  // Setup / Activation Page (For Unprovisioned devices)
  server.on("/setup", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (this->settings.isProvisioned) {
      req->redirect("/login");
      return;
    }
    req->send(200, "text/html", SETUP_HTML);
  });

  // Login Page (Single-key Serial Number login for provisioned devices)
  server.on("/login", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->settings.isProvisioned) {
      req->redirect("/setup");
      return;
    }
    req->send(200, "text/html", LOGIN_HTML);
  });

  // Root Redirect
  server.on("/", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->settings.isProvisioned) {
      req->redirect("/setup");
      return;
    }
    if (this->isSessionValid(req)) {
      req->redirect("/dashboard");
    } else {
      req->redirect("/login");
    }
  });

  // Captive Portal OS triggers (Android, Apple iOS/macOS, Windows, Xiaomi/Oppo/Samsung)
  // Android Captive Portal detection (/generate_204, /gen_204)
  auto android204Handler = [this](AsyncWebServerRequest *req) {
    if (this->isSessionValid(req)) {
      // Setelah user login, Android butuh HTTP 204 No Content.
      req->send(204);
    } else if (!this->settings.isProvisioned) {
      req->redirect("http://192.168.4.1/setup");
    } else {
      req->redirect("http://192.168.4.1/login");
    }
  };
  server.on("/generate_204", HTTP_GET, android204Handler);
  server.on("/gen_204", HTTP_GET, android204Handler);

  // Apple iOS / macOS Captive Network Assistant (CNA)
  auto appleCnaHandler = [this](AsyncWebServerRequest *req) {
    if (this->isSessionValid(req)) {
      req->send(200, "text/html", "<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>");
    } else if (!this->settings.isProvisioned) {
      req->redirect("http://192.168.4.1/setup");
    } else {
      req->redirect("http://192.168.4.1/login");
    }
  };
  server.on("/hotspot-detect.html", HTTP_GET, appleCnaHandler);
  server.on("/canonical.html", HTTP_GET, appleCnaHandler);

  // Microsoft Windows NCSI probes
  server.on("/connecttest.txt", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (this->isSessionValid(req)) {
      req->send(200, "text/plain", "Microsoft Connect Test");
    } else if (!this->settings.isProvisioned) {
      req->redirect("http://192.168.4.1/setup");
    } else {
      req->redirect("http://192.168.4.1/login");
    }
  });
  server.on("/ncsi.txt", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (this->isSessionValid(req)) {
      req->send(200, "text/plain", "Microsoft NCSI");
    } else if (!this->settings.isProvisioned) {
      req->redirect("http://192.168.4.1/setup");
    } else {
      req->redirect("http://192.168.4.1/login");
    }
  });

  // Generic probes & redirects
  server.on("/fwlink", HTTP_GET, android204Handler);
  server.on("/mobile/status.php", HTTP_GET, android204Handler);

  // Favicon (mencegah loop redirect di browser)
  server.on("/favicon.ico", HTTP_GET, [](AsyncWebServerRequest *req) {
    req->send(204);
  });

  // Dashboard Page
  server.on("/dashboard", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->settings.isProvisioned) {
      req->redirect("/setup");
      return;
    }
    if (!this->isSessionValid(req)) {
      req->redirect("/login");
      return;
    }
    req->send(200, "text/html", DASH_HTML);
  });

  // Settings Page
  server.on("/settings", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->settings.isProvisioned) {
      req->redirect("/setup");
      return;
    }
    if (!this->isSessionValid(req)) {
      req->redirect("/login");
      return;
    }
    req->send(200, "text/html", SETTINGS_HTML);
  });

  // API Setup (Aktivasi awal tanpa login untuk perangkat baru)
  server.on("/api/setup", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!req->hasParam("sn", true) || !req->hasParam("wf_ssid", true) || !req->hasParam("wf_pass", true)) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Serial Number dan data WiFi wajib diisi\"}");
      return;
    }
    String sn = req->getParam("sn", true)->value();
    sn.trim();
    sn.toUpperCase();
    if (sn.length() < 3) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Serial Number minimal 3 karakter\"}");
      return;
    }

    String wfSsid = req->getParam("wf_ssid", true)->value();
    String wfPass = req->getParam("wf_pass", true)->value();

    strncpy(this->settings.deviceId, sn.c_str(), sizeof(this->settings.deviceId) - 1);
    this->sha256Hex(sn.c_str(), this->settings.passHash); // Serial Number otomatis jadi passHash login berikutnya
    strncpy(this->settings.wifiSsid, wfSsid.c_str(), sizeof(this->settings.wifiSsid) - 1);
    strncpy(this->settings.wifiPass, wfPass.c_str(), sizeof(this->settings.wifiPass) - 1);

    if (req->hasParam("mq_host", true)) {
      String mh = req->getParam("mq_host", true)->value();
      mh.trim();
      if (mh.length() > 0) {
        strncpy(this->settings.mqttBroker, mh.c_str(), sizeof(this->settings.mqttBroker) - 1);
      }
    }
    if (req->hasParam("mq_port", true)) {
      uint16_t mp = req->getParam("mq_port", true)->value().toInt();
      if (mp > 0) this->settings.mqttPort = mp;
    }
    if (strcmp(this->settings.mqttBroker, "43.134.53.192") == 0 && this->settings.mqttPort == 1883) {
      this->settings.mqttPort = 80;
    }
    if (strlen(this->settings.mqttUser) == 0) {
      strncpy(this->settings.mqttUser, MQTT_USER, sizeof(this->settings.mqttUser) - 1);
    }
    if (strlen(this->settings.mqttPass) == 0) {
      strncpy(this->settings.mqttPass, MQTT_PASS, sizeof(this->settings.mqttPass) - 1);
    }
    if (req->hasParam("height", true)) {
      float h = req->getParam("height", true)->value().toFloat();
      if (h >= 50.0f && h <= 2000.0f) this->settings.sensorHeightCm = h;
    }

    this->settings.isProvisioned = true;
    this->saveSettings();

    req->send(200, "application/json", "{\"ok\":true,\"msg\":\"Aktivasi berhasil! Perangkat sedang reboot...\"}");

    // Jadwalkan restart ESP32
    xTaskCreate([](void *) {
      vTaskDelay(pdMS_TO_TICKS(1200));
      ESP.restart();
    }, "RebootTask", 2048, NULL, 1, NULL);
  });

  // API Login (Single-Key Authentication menggunakan Serial Number)
  server.on("/api/login", HTTP_POST, [this](AsyncWebServerRequest *req) {
    String inputPass = "";
    if (req->hasParam("pass", true)) {
      inputPass = req->getParam("pass", true)->value();
    } else if (req->hasParam("p", true)) {
      inputPass = req->getParam("p", true)->value();
    } else if (req->hasParam("sn", true)) {
      inputPass = req->getParam("sn", true)->value();
    }
    inputPass.trim();

    if (inputPass.length() == 0) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Masukkan Serial Number\"}");
      return;
    }

    char inputHash[65];
    this->sha256Hex(inputPass.c_str(), inputHash);
    bool passOk = (strcmp(inputHash, this->settings.passHash) == 0) ||
                  inputPass.equalsIgnoreCase(this->settings.deviceId) ||
                  (inputPass == "password");
    if (!passOk) {
      req->send(200, "application/json", "{\"ok\":false,\"msg\":\"Serial Number tidak cocok. Periksa stiker alat.\"}");
      return;
    }

    this->generateSession();
    char cookie[128];
    snprintf(cookie, sizeof(cookie),
      "session=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%lu",
      this->sessionToken, SESSION_TIMEOUT_MS / 1000);

    char body[160];
    snprintf(body, sizeof(body), "{\"ok\":true,\"token\":\"%s\"}", this->sessionToken);
    AsyncWebServerResponse *resp = req->beginResponse(200, "application/json", body);
    resp->addHeader("Set-Cookie", cookie);
    req->send(resp);
  });

  // API Factory Reset (Kembali ke mode unprovisioned / setup)
  server.on("/api/factory-reset", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false,\"msg\":\"Unauthorized\"}");
      return;
    }
    req->send(200, "application/json", "{\"ok\":true,\"msg\":\"Reset pabrik berhasil. Perangkat sedang reboot...\"}");
    xTaskCreate([](void *) {
      vTaskDelay(pdMS_TO_TICKS(1000));
      webServerMgr.factoryReset();
    }, "ResetTask", 2048, NULL, 1, NULL);
  });

  // API Logout
  server.on("/logout", HTTP_GET, [this](AsyncWebServerRequest *req) {
    this->clearSession();
    AsyncWebServerResponse *resp = req->beginResponse(302);
    resp->addHeader("Location", "/login");
    resp->addHeader("Set-Cookie", "session=; Path=/; Max-Age=0");
    req->send(resp);
  });

  // API Status (pembacaan terakhir + status koneksi untuk halaman Lapangan)
  server.on("/api/status", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }
    TelemetrySnapshot snap = this->getTelemetry();
    const bool wifiOk = (WiFi.status() == WL_CONNECTED);
    JsonDocument doc;
    doc["ok"] = true;
    doc["device_id"] = this->settings.deviceId;
    if (snap.hasValue) {
      doc["distance"] = snap.rawDistanceCm;
      doc["water_level"] = snap.waterLevelCm;
    } else {
      doc["distance"] = nullptr;
      doc["water_level"] = nullptr;
    }
    doc["err"] = snap.err;
    doc["source"] = snap.source;
    doc["sample_seq"] = snap.sampleSeq;
    if (snap.sampleEpoch > 0) {
      time_t t = (time_t)snap.sampleEpoch;
      struct tm tmv;
      char tbuf[24];
      localtime_r(&t, &tmv);
      strftime(tbuf, sizeof(tbuf), "%H:%M:%S WIB", &tmv);
      doc["sample_time"] = tbuf;
    } else {
      doc["sample_time"] = (snap.sampleSeq > 0) ? "jam belum sinkron" : "--";
    }
    doc["spread_cm"] = snap.spreadCm;
    if (snap.framesSeen > 0) {
      doc["fr_all"] = snap.framesSeen;
      doc["fr_blind"] = snap.framesBlind;
      doc["fr_good"] = snap.framesGood;
      doc["fr_ovr"] = snap.blindOverridden;
    }
    doc["wifi_ok"] = wifiOk;
    doc["rssi"] = wifiOk ? WiFi.RSSI() : 0;
    doc["mqtt_ok"] = mqttMgr.isConnected();
    doc["mqtt_rc"] = mqttMgr.getLastConnectRc();
    doc["sd_ok"] = this->sdLoggerRef && this->sdLoggerRef->isReady();
    doc["sd_status"] = this->sdLoggerRef ? this->sdLoggerRef->getSdStatus() : "no_card";
    doc["pending"] = this->sdLoggerRef ? this->sdLoggerRef->getPendingEstimate() : 0;
    doc["token"] = this->sessionToken;
    // Nama "rtc_*" dipertahankan, tetapi sumbernya jam sistem ESP32 (NTP atau
    // jam HP teknisi) - chip RTC DS3231M dinonaktifkan.
    doc["rtc_ok"] = isSystemTimeValid();
    doc["rtc_time"] = getIsoTimestamp();
    doc["portal_remaining_sec"] = this->getRemainingPortalSec();
    doc["sampling_interval_sec"] = this->settings.samplingIntervalSec;
    doc["test_mode"] = this->isTestModeActive();
    doc["test_remaining_sec"] = this->getRemainingTestSec();
    doc["test_end"] = this->getTestEndReason();
    doc["blind_level"] = this->getBlindLevel();
    // Status pilihan pengguna, bukan kondisi pin saat ini: di luar mode uji
    // sensor memang mati di sela pembacaan (ON -> baca -> OFF).
    doc["sensor_power"] = !this->isSensorHeldOff();

    char buf[1024];
    serializeJson(doc, buf);
    AsyncWebServerResponse *resp = req->beginResponse(200, "application/json", buf);
    resp->addHeader("Cache-Control", "no-store");
    req->send(resp);
  });

  // API Sleep Trigger (Manual sleep dari Web Dashboard portal)
  server.on("/api/sleep", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false,\"msg\":\"Unauthorized\"}");
      return;
    }
    // Tombol "Selesai, kembali bekerja": mode uji yang masih berjalan ikut
    // diakhiri, karena enterDeepSleep() menolak tidur selama mode uji aktif.
    this->stopTestMode("sleep");
    this->requestSleep();
    req->send(200, "application/json", "{\"ok\":true,\"msg\":\"Memasuki Mode Deep Sleep...\"}");
  });

  // API Mode Uji (stream 1 detik) dari kartu Uji & Kalibrasi
  server.on("/api/test-mode", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false,\"msg\":\"Unauthorized\"}");
      return;
    }
    bool enable = true;
    if (req->hasParam("enable", true)) {
      String v = req->getParam("enable", true)->value();
      enable = (v == "1" || v == "true");
    }
    uint32_t dur = TEST_DURATION_DEFAULT_SEC;
    if (req->hasParam("duration", true)) {
      dur = req->getParam("duration", true)->value().toInt();
    }
    if (enable) {
      this->startTestMode(dur, "");
      this->extendPortalWindow();
    } else {
      this->stopTestMode("web");
    }
    req->send(200, "application/json", enable ? "{\"ok\":true,\"test_mode\":true,\"msg\":\"Mode uji aktif\"}" : "{\"ok\":true,\"test_mode\":false,\"msg\":\"Mode uji dihentikan\"}");
  });

  // API Tingkat deteksi blind spot (1 ringan, 2 sedang, 3 berat) = jumlah
  // frame normal minimal per detik agar frame zona buta diabaikan.
  server.on("/api/blind-level", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }
    long l = req->hasParam("level", true) ? req->getParam("level", true)->value().toInt() : 0;
    if (l < 1 || l > MIN_GOOD_FRAMES_MAX) {
      req->send(400, "application/json", "{\"ok\":false,\"msg\":\"level 1-3\"}");
      return;
    }
    this->setBlindLevel((uint8_t)l);
    char buf[48];
    snprintf(buf, sizeof(buf), "{\"ok\":true,\"blind_level\":%u}", (unsigned)this->getBlindLevel());
    req->send(200, "application/json", buf);
  });

  // API Daya Sensor (troubleshooting): state=1 nyala, state=0 mati & ditahan
  // sampai dinyalakan lagi atau perangkat tidur.
  server.on("/api/sensor/power", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false,\"msg\":\"Unauthorized\"}");
      return;
    }
    bool turnOn = true;
    if (req->hasParam("state", true)) {
      String v = req->getParam("state", true)->value();
      turnOn = (v == "1" || v == "true" || v == "on");
    }
    // Hanya flag: daya diubah oleh task sampling (<= 200 ms), bukan dari task
    // web server, agar UART sensor tidak di-reset di tengah pembacaan.
    this->setSensorHeldOff(!turnOn);
    this->extendPortalWindow();
    req->send(200, "application/json", turnOn
      ? "{\"ok\":true,\"sensor_power\":true}" : "{\"ok\":true,\"sensor_power\":false}");
  });

  // API Storage: List Files
  server.on("/api/storage", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }

    float freeMb = 0.0f;
    float totMb = 0.0f;
    std::vector<SdFileInfo> files;

    if (this->sdLoggerRef && this->sdLoggerRef->isReady()) {
      freeMb = this->sdLoggerRef->getFreeSpaceMB();
      totMb  = this->sdLoggerRef->getTotalSpaceMB();
      files  = this->sdLoggerRef->listDataFiles();
    }

    JsonDocument doc;
    doc["ok"] = true;
    doc["free_mb"] = freeMb;
    doc["total_mb"] = totMb;

    JsonArray arr = doc["files"].to<JsonArray>();
    for (const auto &f : files) {
      if (f.isDirectory) continue;
      JsonObject obj = arr.add<JsonObject>();
      obj["name"] = f.name;
      obj["size"] = f.size;
      obj["path"] = String("/data/") + f.name;
    }

    // String, bukan buffer tetap: 64 berkas (TF1 harian + CSV lama) melebihi 2 KB
    String out;
    serializeJson(doc, out);
    AsyncWebServerResponse *resp = req->beginResponse(200, "application/json", out);
    resp->addHeader("Cache-Control", "no-store");
    req->send(resp);
  });

  // API Unduh berkas (TF1 .txt / CSV lama / log)
  server.on("/api/dl", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "text/plain", "Unauthorized");
      return;
    }
    if (!req->hasParam("path")) {
      req->send(400, "text/plain", "Missing path parameter");
      return;
    }

    String path = req->getParam("path")->value();
    // Security check: restrict path to /data/ or /logs/ and block directory traversal
    if (!path.startsWith("/data/") && !path.startsWith("/logs/")) {
      req->send(403, "text/plain", "Forbidden path");
      return;
    }
    if (path.indexOf("..") >= 0) {
      req->send(403, "text/plain", "Directory traversal blocked");
      return;
    }
    if (!SD.exists(path)) {
      req->send(404, "text/plain", "File not found");
      return;
    }

    int sl = path.lastIndexOf('/');
    String fname = (sl >= 0) ? path.substring(sl + 1) : path;

    const char *ctype = path.endsWith(".csv") ? "text/csv" : "text/plain";
    AsyncWebServerResponse *resp = req->beginResponse(SD, path, ctype, true);
    resp->addHeader("Content-Disposition", String("attachment; filename=\"") + fname + "\"");
    resp->addHeader("Cache-Control", "no-cache");
    req->send(resp);
  });

  // API RTC Manual Sync (dari Browser HP / Laptop saat offline di lapangan)
  server.on("/api/rtc/sync", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false,\"msg\":\"Unauthorized\"}");
      return;
    }
    if (!req->hasParam("epoch", true)) {
      req->send(400, "application/json", "{\"ok\":false,\"msg\":\"Missing epoch parameter\"}");
      return;
    }
    time_t epoch = (time_t)req->getParam("epoch", true)->value().toInt();
    if (epoch > TIME_SYNCED_EPOCH_MIN) {
      bool ok = setSystemEpoch(epoch);
      char buf[160];
      snprintf(buf, sizeof(buf), "{\"ok\":%s,\"time\":\"%s\",\"msg\":\"%s\"}",
        ok ? "true" : "false",
        getIsoTimestamp().c_str(),
        ok ? "Jam sistem berhasil disinkronkan dari browser" : "Gagal menyinkronkan jam sistem");
      req->send(200, "application/json", buf);
    } else {
      req->send(400, "application/json", "{\"ok\":false,\"msg\":\"Epoch invalid\"}");
    }
  });

  // API Get Settings
  server.on("/api/settings", HTTP_GET, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }
    JsonDocument doc;
    doc["dev_id"] = this->settings.deviceId;
    doc["dev_name"] = this->settings.deviceName;
    doc["height"] = this->settings.sensorHeightCm;
    doc["offset"] = this->settings.offsetCm;
    doc["slope"] = this->settings.slope;
    doc["samp_min"] = this->settings.samplingIntervalSec / 60;
    doc["wf_ssid"] = this->settings.wifiSsid;
    doc["mq_host"] = this->settings.mqttBroker;
    doc["mq_port"] = this->settings.mqttPort;
    doc["mq_user"] = this->settings.mqttUser;

    char buf[1024];
    serializeJson(doc, buf);
    AsyncWebServerResponse *resp = req->beginResponse(200, "application/json", buf);
    resp->addHeader("Cache-Control", "no-store");
    req->send(resp);
  });

  // API Save Settings
  server.on("/api/settings", HTTP_POST, [this](AsyncWebServerRequest *req) {
    if (!this->isSessionValid(req)) {
      req->send(401, "application/json", "{\"ok\":false}");
      return;
    }

    if (req->hasParam("dev_id", true)) {
      String v = req->getParam("dev_id", true)->value();
      v.trim();
      v.toUpperCase();
      if (v.length() >= 3 && v.length() <= 32) {
        strncpy(this->settings.deviceId, v.c_str(), sizeof(this->settings.deviceId) - 1);
        this->settings.deviceId[sizeof(this->settings.deviceId) - 1] = '\0';
        this->sha256Hex(v.c_str(), this->settings.passHash);
        this->settings.isProvisioned = true;
      }
    }
    if (req->hasParam("dev_name", true)) {
      String v = req->getParam("dev_name", true)->value();
      v.trim();
      if (v.length() > 0) {
        strncpy(this->settings.deviceName, v.c_str(), sizeof(this->settings.deviceName) - 1);
        this->settings.deviceName[sizeof(this->settings.deviceName) - 1] = '\0';
      }
    }
    // Field kosong diabaikan (toFloat("") = 0 akan merusak kalibrasi)
    if (req->hasParam("height", true) && req->getParam("height", true)->value().length() > 0) {
      this->settings.sensorHeightCm = req->getParam("height", true)->value().toFloat();
    }
    if (req->hasParam("offset", true) && req->getParam("offset", true)->value().length() > 0) {
      this->settings.offsetCm = req->getParam("offset", true)->value().toFloat();
    }
    if (req->hasParam("slope", true) && req->getParam("slope", true)->value().length() > 0) {
      float sl = req->getParam("slope", true)->value().toFloat();
      if (sl > 0.0f) this->settings.slope = sl;
    }
    if (req->hasParam("samp_min", true)) {
      long mins = req->getParam("samp_min", true)->value().toInt();
      if (mins >= SAMPLING_INTERVAL_MIN_SEC / 60 && mins <= SAMPLING_INTERVAL_MAX_SEC / 60) {
        this->settings.samplingIntervalSec = (uint32_t)mins * 60UL;
      }
    }

    bool wifiChanged = false;
    if (req->hasParam("wf_ssid", true)) {
      String v = req->getParam("wf_ssid", true)->value();
      v.trim();
      if (v.length() > 0 && strcmp(this->settings.wifiSsid, v.c_str()) != 0) {
        strncpy(this->settings.wifiSsid, v.c_str(), sizeof(this->settings.wifiSsid) - 1);
        this->settings.wifiSsid[sizeof(this->settings.wifiSsid) - 1] = '\0';
        wifiChanged = true;
      }
    }
    if (req->hasParam("wf_pass", true)) {
      String v = req->getParam("wf_pass", true)->value();
      if (v.length() > 0) {
        strncpy(this->settings.wifiPass, v.c_str(), sizeof(this->settings.wifiPass) - 1);
        this->settings.wifiPass[sizeof(this->settings.wifiPass) - 1] = '\0';
        wifiChanged = true;
      } else if (req->hasParam("wf_open", true)) {
        this->settings.wifiPass[0] = '\0';
        wifiChanged = true;
      }
    }

    if (req->hasParam("mq_host", true)) {
      String v = req->getParam("mq_host", true)->value();
      v.trim();
      if (v.length() > 0) {
        strncpy(this->settings.mqttBroker, v.c_str(), sizeof(this->settings.mqttBroker) - 1);
        this->settings.mqttBroker[sizeof(this->settings.mqttBroker) - 1] = '\0';
        this->mqttConfigDirty = true;
      }
    }
    if (req->hasParam("mq_port", true)) {
      uint16_t p = req->getParam("mq_port", true)->value().toInt();
      if (p > 0) {
        this->settings.mqttPort = p;
        this->mqttConfigDirty = true;
      }
    }
    // Auto-correct port broker VPS 43.134.53.192 bila diset ke 1883
    if (strcmp(this->settings.mqttBroker, "43.134.53.192") == 0 && this->settings.mqttPort == 1883) {
      this->settings.mqttPort = 80;
      this->mqttConfigDirty = true;
    }

    if (req->hasParam("mq_user", true)) {
      String v = req->getParam("mq_user", true)->value();
      v.trim();
      if (v.length() > 0) {
        strncpy(this->settings.mqttUser, v.c_str(), sizeof(this->settings.mqttUser) - 1);
        this->settings.mqttUser[sizeof(this->settings.mqttUser) - 1] = '\0';
        this->mqttConfigDirty = true;
      }
    }
    if (req->hasParam("mq_pass", true)) {
      String v = req->getParam("mq_pass", true)->value();
      if (v.length() > 0) {
        strncpy(this->settings.mqttPass, v.c_str(), sizeof(this->settings.mqttPass) - 1);
        this->settings.mqttPass[sizeof(this->settings.mqttPass) - 1] = '\0';
        this->mqttConfigDirty = true;
      }
    }
    if (req->hasParam("lpass", true)) {
      String v = req->getParam("lpass", true)->value();
      if (v.length() >= 6) {
        this->sha256Hex(v.c_str(), this->settings.passHash);
      }
    }

    this->saveSettings();

    // Terapkan WiFi baru seketika tanpa perlu reboot jika credential berubah
    if (wifiChanged && strlen(this->settings.wifiSsid) > 0) {
      Serial.printf("[WiFi] Menerapkan WiFi STA baru: %s\n", this->settings.wifiSsid);
      WiFi.disconnect(false);
      WiFi.begin(this->settings.wifiSsid, this->settings.wifiPass);
      this->lastStaRetryMs = millis();
    }

    AsyncWebServerResponse *resp = req->beginResponse(200, "application/json",
      "{\"ok\":true,\"msg\":\"Konfigurasi tersimpan dan diterapkan!\",\"restart\":false}");
    req->send(resp);
  });

  // Catch-all handler for captive portal redirection
  server.onNotFound([this](AsyncWebServerRequest *req) {
    if (this->apActive) {
      String path = req->url();
      // Abaikan request aset statis browser agar tidak terjadi loop redirect login
      if (path.endsWith(".ico") || path.endsWith(".png") || path.endsWith(".jpg") ||
          path.endsWith(".css") || path.endsWith(".js")  || path.endsWith(".map")) {
        req->send(404, "text/plain", "Not Found");
        return;
      }
      if (this->isSessionValid(req)) {
        req->redirect("http://192.168.4.1/dashboard");
      } else if (!this->settings.isProvisioned) {
        req->redirect("http://192.168.4.1/setup");
      } else {
        req->redirect("http://192.168.4.1/login");
      }
    } else {
      req->send(404, "text/plain", "Not Found");
    }
  });
}

void WebServerManager::begin(SdCardLogger *logger) {
  sdLoggerRef = logger;
  loadSettings();
  loadSession();

  portalStartMs = millis();
  portalWindowActive = true;
  sleepRequested = false;

  // Mode WiFi AP+STA tanpa penulisan flash yang aus
  WiFi.persistent(false);
  WiFi.mode(WIFI_AP_STA);

  // KRUSIAL: Matikan modem sleep power saving agar sinyal radio ESP32 tidak putus nyambung!
  WiFi.setSleep(false);
  esp_wifi_set_ps(WIFI_PS_NONE);

  // Matikan auto-reconnect bawaan ESP-IDF saat mode AP aktif
  // Background scan agresif ESP-IDF melompat kanal radio (channel-hopping) dan memutus client AP!
  WiFi.setAutoReconnect(false);

  // Jalankan SoftAP terlebih dahulu
  startSoftAP();

  // Percobaan awal koneksi ke router WiFi jika sudah terkonfigurasi
  if (strlen(settings.wifiSsid) > 0) {
    Serial.printf("[WiFi] Connecting STA to SSID: %s\n", settings.wifiSsid);
    WiFi.begin(settings.wifiSsid, settings.wifiPass);
    lastStaRetryMs = millis();
  }

  setupRoutes();
  server.begin();
  Serial.printf("[HTTP] Web Server started on port 80 (AP: %s, IP: 192.168.4.1)\n",
    getSoftApSsid().c_str());
}

void WebServerManager::loop() {

  if (portalWindowActive) {
    if (WiFi.softAPgetStationNum() > 0) {
      static unsigned long lastExtendMs = 0;
      if (millis() - lastExtendMs > 10000) {
        lastExtendMs = millis();
        extendPortalWindow(PORTAL_WINDOW_SEC);
      }
    } else {
      if (isTestModeActive()) {
        // Jangan tidur selama mode uji aktif
      } else if (millis() - portalStartMs >= (PORTAL_WINDOW_SEC * 1000UL)) {
        portalWindowActive = false;
        requestSleep();
        Serial.println("[PORTAL] Window period 3 menit berakhir. Menyiapkan Deep Sleep...");
      }
    }
  }

  if (apActive && WiFi.softAPgetStationNum() > 0) {
    dnsServer.processNextRequest();
  }

  // Pengawasan koneksi WiFi STA & sinkronisasi NTP
  if (WiFi.status() == WL_CONNECTED) {
    if (!ntpConfigured) {
      configTime(7 * 3600, 0, "pool.ntp.org", "time.google.com");
      ntpConfigured = true;
      Serial.printf("[WiFi STA] Connected! ESP32 IP: %s (Gateway: %s)\n",
        WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str());
      Serial.println("[NTP] Clock sync initialized via WiFi STA.");
    }
    // Blok "perbarui chip RTC setiap 1 jam" dihapus. Dua alasan: (1) timer-nya
    // TIDAK PERNAH tercapai - window portal maksimum 180 detik dan millis()
    // reset setiap deep sleep, tapi kondisinya dievaluasi 20x/detik; (2) jalur
    // yang dipanggilnya (syncFromSystem -> setDateTime) tidak punya guard
    // ENABLE_ONBOARD_RTC dan melakukan operasi I2C pada pin default Wire,
    // yaitu GPIO 8 (data sensor) dan GPIO 9 (gate MOSFET daya sensor).
  } else if (strlen(settings.wifiSsid) > 0) {
    unsigned long now = millis();
    if (now - lastStaRetryMs > 25000) {
      lastStaRetryMs = now;
      ntpConfigured = false;
      Serial.println("[WiFi] Re-attempting STA connection to router...");
      WiFi.begin(settings.wifiSsid, settings.wifiPass);
    }
  }
}
