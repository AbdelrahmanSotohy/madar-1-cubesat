/* MADAR-1 ground station dashboard — client */
(function () {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  const MODES = [
    { key: 'SUN', name: 'Sun pointing', color: '--sun', desc: 'Solar panels oriented toward the Sun to charge the battery; energy status monitored.', start: 0, len: 40 },
    { key: 'NADIR', name: 'Nadir / payload', color: '--nadir', desc: 'Radar and camera pointed at the observation zone. Moving targets trigger image capture.', start: 40, len: 25 },
    { key: 'GS', name: 'Ground station', color: '--gs', desc: 'Downlinking detection alerts, telemetry and health data over LoRa.', start: 65, len: 10 },
    { key: 'SAFE', name: 'Safe / eclipse', color: '--safe', desc: 'Non-essential loads off; critical functions continue on battery power.', start: 75, len: 15 },
    { key: 'EOL', name: 'End of life', color: '--eol', desc: 'Drag sail deployed to raise atmospheric drag and de-orbit the spacecraft.', start: 0, len: 0 },
  ];
  const HEALTH = ['IMU', 'INA219', 'LORA', 'RADAR', 'CAMERA', null, 'TEMP', null, 'SERVO', null, 'LDR'];   // null = not fitted, hidden
  // LDR wiring: on MADAR-1 a brighter light gives a LOWER reading. Cover the sensor and flip this if the label is wrong.
  const LDR_BRIGHT_HIGH = false, LDR_THRESHOLD = 1800;
  const MAX_HIST = 1800;

  const S = {
    latest: null, hist: [], rssi: [], detections: [], detMap: new Map(), commands: new Map(), images: {}, verifications: {},
    settings: { sim: false, timeScale: 10, autoSimOff: true }, rx: { total: 0, real: 0, sim: 0, bad: 0 }, lastPacketTs: 0, lastPacketSrc: '',
    radar: { ts: 0, targets: [] }, trails: [], selected: null, unseen: 0, paused: false, simInfo: null, simFetchedAt: 0, auth: {},
    localVerdicts: {}, serverOffset: 0,
  };
  const prefs = (() => { try { return JSON.parse(localStorage.getItem('madar1.prefs') || '{}'); } catch (_) { return {}; } })();
  function savePrefs() { try { localStorage.setItem('madar1.prefs', JSON.stringify(prefs)); } catch (_) {} }

  /* ------------------------------------------------------------ helpers */
  const fmt = (v, d = 1, u = '') => (v === undefined || v === null || Number.isNaN(v) ? '—' : Number(v).toFixed(d) + (u ? `<span class="u">${u}</span>` : ''));
  const t2 = (ts) => new Date(ts).toISOString().slice(11, 19);
  const ago = (ts) => { if (!ts) return '—'; const s = (Date.now() - ts) / 1000; return s < 1 ? 'now' : s < 60 ? `${s.toFixed(0)} s` : s < 3600 ? `${(s / 60).toFixed(0)} min` : `${(s / 3600).toFixed(1)} h`; };
  const dur = (ms) => { if (ms === undefined) return '—'; const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`; };
  function soc(v) { const pts = [[3.30, 0], [3.55, 0.05], [3.65, 0.1], [3.72, 0.2], [3.80, 0.4], [3.88, 0.6], [4.00, 0.8], [4.08, 0.9], [4.18, 1]]; if (v === undefined) return undefined; if (v <= 3.3) return 0; for (let i = 1; i < pts.length; i++) if (v <= pts[i][0]) { const [a, sa] = pts[i - 1], [b, sb] = pts[i]; return sa + (sb - sa) * (v - a) / (b - a); } return 1; }
  function toast(msg, level = 'info', ms = 4200) { const el = document.createElement('div'); el.className = 'toast ' + level; el.innerHTML = msg; $('#toasts').appendChild(el); setTimeout(() => el.remove(), ms); }
  async function api(method, path, body, keyKind) {
    const headers = {};
    const key = keyKind === 'ingest' ? prefs.ikey : prefs.ckey; if (key) headers['X-API-Key'] = key;
    let b = body;
    if (body && !(body instanceof Blob) && typeof body !== 'string') { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch(path, { method, headers, body: b });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  /* ------------------------------------------------------------ tabs */
  function showTab(name) {
    $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
    prefs.tab = name; savePrefs();
    if (name === 'payload') { S.unseen = 0; renderBadge(); }
    if (window.ThreeView) window.ThreeView.mount(name === 'adcs' ? 'three-host-adcs' : 'three-host-ov');
    requestAnimationFrame(() => { Object.values(charts).forEach((c) => c.resize()); updateCharts(true); radars.forEach((r) => r.resize()); drawMap(); });
  }
  $$('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) showTab(g.dataset.goto); });
  window.addEventListener('threeview-ready', () => window.ThreeView.mount((prefs.tab || 'overview') === 'adcs' ? 'three-host-adcs' : 'three-host-ov'));

  /* ------------------------------------------------------------ charts */
  const charts = {};
  const series = {};
  function ser(k) { return series[k] || (series[k] = []); }
  function mkChart(id, defs, opt = {}) {
    const el = document.getElementById(id); if (!el || !window.Chart) return;
    const grid = '#2a234088', tick = '#7a7299';
    const scales = {
      x: { type: 'linear', ticks: { color: tick, maxTicksLimit: 5, callback: (v) => t2(v).slice(0, 5 + (opt.sec ? 3 : 0)), font: { family: 'JetBrains Mono', size: 10 } }, grid: { color: grid } },
      y: { ticks: { color: tick, maxTicksLimit: 5, font: { family: 'JetBrains Mono', size: 10 } }, grid: { color: grid }, ...(opt.y || {}) },
    };
    if (defs.some((d) => d.axis === 'y2')) scales.y2 = { position: 'right', ticks: { color: tick, maxTicksLimit: 5, font: { family: 'JetBrains Mono', size: 10 } }, grid: { display: false }, ...(opt.y2 || {}) };
    charts[id] = new Chart(el, {
      type: 'line',
      data: { datasets: defs.map((d) => ({ label: d.label, data: ser(d.key), parsing: false, borderColor: css(d.color) || d.color, backgroundColor: (css(d.color) || d.color) + '22', borderWidth: 1.6, pointRadius: 0, tension: 0.25, fill: !!d.fill, yAxisID: d.axis || 'y', stepped: d.stepped || false, borderDash: d.dash || [] })) },
      options: {
        animation: false, responsive: true, maintainAspectRatio: false, normalized: true, interaction: { mode: 'index', intersect: false },
        plugins: { legend: { display: defs.length > 1, labels: { color: '#b8b0d6', boxWidth: 10, boxHeight: 2, font: { size: 11 } } }, tooltip: { callbacks: { title: (it) => t2(it[0].parsed.x) } } },
        scales,
      },
    });
    charts[id].$window = opt.window;
  }
  function initCharts() {
    if (!window.Chart) { toast('Chart library failed to load (offline?) — charts disabled', 'warn'); return; }
    Chart.defaults.font.family = 'Space Grotesk, system-ui, sans-serif';
    mkChart('ch-ov-eps', [{ label: 'Battery V', key: 'vbat', color: '--ok' }, { label: 'Current mA', key: 'ibat', color: '--warn', axis: 'y2' }], { window: 30 * 60e3 });
    mkChart('ch-att', [{ label: 'Roll', key: 'roll', color: '#ff5d6c' }, { label: 'Pitch', key: 'pitch', color: '#3fd488' }, { label: 'Yaw', key: 'yaw', color: '#4fd1e8' }]);
    mkChart('ch-gyro', [{ label: 'ωx', key: 'gx', color: '#ff5d6c' }, { label: 'ωy', key: 'gy', color: '#3fd488' }, { label: 'ωz', key: 'gz', color: '#4fd1e8' }]);
    mkChart('ch-wheel', [{ label: 'Wheel rpm', key: 'wheelRpm', color: '--warn' }, { label: 'PWM %', key: 'wheelPwm', color: '--accent', axis: 'y2', stepped: true }], { y2: { min: -100, max: 100 } });
    mkChart('ch-vbat', [{ label: 'Battery V', key: 'vbat', color: '--ok', fill: true }], { y: { suggestedMin: 3.5, suggestedMax: 4.2 } });
    mkChart('ch-ibat', [{ label: 'Current mA', key: 'ibat', color: '--warn' }, { label: 'Power mW', key: 'power', color: '--accent', axis: 'y2' }]);
    mkChart('ch-temp', [{ label: '°C', key: 'temp', color: '#ff8a5c', fill: true }]);
    mkChart('ch-ldr', [{ label: 'LDR', key: 'ldr', color: '--sun', fill: true }], { y: { min: 0, max: 4095 } });
    mkChart('ch-rssi', [{ label: 'RSSI dBm', key: 'rssi', color: '--info' }, { label: 'SNR dB', key: 'snr', color: '--accent', axis: 'y2' }]);
  }
  let chartDirty = false;
  function updateCharts(force) {
    if (!chartDirty && !force) return; chartDirty = false;
    for (const c of Object.values(charts)) {
      if (!c.canvas.offsetParent) continue;
      if (c.$window) { c.options.scales.x.min = Date.now() - c.$window; } else { const d = c.data.datasets[0].data; c.options.scales.x.min = d.length ? d[0].x : undefined; }
      c.options.scales.x.max = Date.now();
      c.update('none');
    }
  }
  setInterval(() => updateCharts(), 1000);

  function pushHist(p) {
    S.hist.push(p); if (S.hist.length > MAX_HIST) S.hist.shift();
    const keys = ['vbat', 'ibat', 'power', 'temp', 'ldr', 'roll', 'pitch', 'yaw', 'gx', 'gy', 'gz', 'wheelRpm', 'wheelPwm'];
    for (const k of keys) if (p[k] !== undefined) { const a = ser(k); a.push({ x: p.ts, y: k === 'yaw' ? ((p[k] + 540) % 360) - 180 : p[k] }); if (a.length > MAX_HIST) a.shift(); }
    if (p.rssi !== undefined) { const a = ser('rssi'); a.push({ x: p.ts, y: p.rssi }); if (a.length > 600) a.shift(); const b = ser('snr'); b.push({ x: p.ts, y: p.snr }); if (b.length > 600) b.shift(); }
    chartDirty = true;
  }

  /* ------------------------------------------------------------ CONOPS ring */
  function arc(cx, cy, r, a0, a1) { const p = (a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)]; const [x0, y0] = p(a0), [x1, y1] = p(a1); return `M${x0} ${y0} A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1} ${y1}`; }
  function drawRing(mode, phaseMin) {
    const svg = $('#conops-ring'); const T = Math.PI * 2; let h = '';
    h += `<circle cx="100" cy="100" r="88" stroke="#2a2340" stroke-width="1" />`;
    MODES.slice(0, 4).forEach((m, i) => {
      const a0 = (m.start / 90) * T + 0.02, a1 = ((m.start + m.len) / 90) * T - 0.02;
      const on = i === mode;
      h += `<path d="${arc(100, 100, 76, a0, a1)}" stroke="var(${m.color})" stroke-width="${on ? 14 : 8}" opacity="${on ? 1 : 0.32}" />`;
    });
    for (let m = 0; m < 90; m += 5) { const a = (m / 90) * T; const r0 = m % 15 === 0 ? 58 : 61; h += `<line x1="${100 + r0 * Math.sin(a)}" y1="${100 - r0 * Math.cos(a)}" x2="${100 + 64 * Math.sin(a)}" y2="${100 - 64 * Math.cos(a)}" stroke="#3a3156" stroke-width="1"/>`; }
    if (phaseMin !== null && phaseMin !== undefined) {
      const a = (phaseMin / 90) * T; const x = 100 + 76 * Math.sin(a), y = 100 - 76 * Math.cos(a);
      h += `<circle cx="${x}" cy="${y}" r="7" fill="#fff" stroke="none" /><circle cx="${x}" cy="${y}" r="12" stroke="#fff" stroke-opacity=".3" />`;
      h += `<text x="100" y="96" text-anchor="middle" fill="#ece9f6" font-family="JetBrains Mono" font-size="20" stroke="none">${phaseMin.toFixed(1)}</text><text x="100" y="114" text-anchor="middle" fill="#7a7299" font-size="9" letter-spacing="1.5" stroke="none">MIN INTO ORBIT</text>`;
    } else {
      const m = MODES[mode] || MODES[0];
      h += `<text x="100" y="98" text-anchor="middle" fill="var(${m.color})" font-family="JetBrains Mono" font-size="16" font-weight="600" stroke="none">${mode === undefined ? '—' : m.key}</text><text x="100" y="116" text-anchor="middle" fill="#7a7299" font-size="9" letter-spacing="1.5" stroke="none">REPORTED MODE</text>`;
    }
    svg.innerHTML = h;
  }
  function orbitPhaseSec() {
    if (!S.settings.sim || !S.simInfo) return null;
    return (S.simInfo.orbitPhaseSec + ((Date.now() - S.simFetchedAt) / 1000) * S.settings.timeScale) % 5400;
  }

  /* ------------------------------------------------------------ radar scope */
  class Scope {
    constructor(canvas, mini) { this.c = canvas; this.mini = mini; this.g = canvas.getContext('2d'); this.sweep = 0; this.resize(); }
    resize() { const r = this.c.getBoundingClientRect(); const dpr = Math.min(2, window.devicePixelRatio || 1); if (!r.width) return; this.c.width = r.width * dpr; this.c.height = r.height * dpr; this.dpr = dpr; }
    draw(dt) {
      const g = this.g, W = this.c.width, H = this.c.height, d = this.dpr || 1; if (!W) return;
      const R = Math.min(H - 24 * d, (W / 2 - 8 * d) / Math.sin(Math.PI / 3)); const ox = W / 2, oy = H - 12 * d; const k = R / 6000;
      g.clearRect(0, 0, W, H);
      const a0 = -Math.PI / 2 - Math.PI / 3, a1 = -Math.PI / 2 + Math.PI / 3;
      const bg = g.createRadialGradient(ox, oy, 0, ox, oy, R); bg.addColorStop(0, '#0f2a1f'); bg.addColorStop(1, '#0a120f');
      g.fillStyle = bg; g.beginPath(); g.moveTo(ox, oy); g.arc(ox, oy, R, a0, a1); g.closePath(); g.fill();
      g.strokeStyle = '#1f4a35'; g.lineWidth = 1 * d; g.font = `${10 * d}px JetBrains Mono, monospace`; g.fillStyle = '#3d7a5c';
      for (let m = 1; m <= 6; m++) { g.beginPath(); g.arc(ox, oy, m * 1000 * k, a0, a1); g.stroke(); if (!this.mini || m % 2 === 0) g.fillText(m + 'm', ox + 4 * d, oy - m * 1000 * k + 12 * d); }
      for (let a = -60; a <= 60; a += 30) { const t = (a - 90) * Math.PI / 180; g.beginPath(); g.moveTo(ox, oy); g.lineTo(ox + R * Math.cos(t), oy + R * Math.sin(t)); g.stroke(); if (!this.mini && a !== 0) g.fillText(a + '°', ox + (R + 2 * d) * Math.cos(t) - 10 * d, oy + (R + 2 * d) * Math.sin(t) - 2 * d); }
      // camera FOV wedge
      const hf = (+$('#ip-fov').value || 66) / 2 * Math.PI / 180;
      g.fillStyle = '#8b7cff14'; g.beginPath(); g.moveTo(ox, oy); g.arc(ox, oy, R, -Math.PI / 2 - hf, -Math.PI / 2 + hf); g.closePath(); g.fill();
      // sweep
      const active = S.latest && S.latest.mode === 1 && (Date.now() - S.lastPacketTs < 30000);
      if (active) {
        this.sweep = (this.sweep + dt * 1.6) % 2; const s = this.sweep < 1 ? this.sweep : 2 - this.sweep; const ang = a0 + (a1 - a0) * s;
        const grad = g.createLinearGradient(ox, oy, ox + R * Math.cos(ang), oy + R * Math.sin(ang)); grad.addColorStop(0, '#3fd48800'); grad.addColorStop(1, '#3fd48866');
        g.strokeStyle = grad; g.lineWidth = 2 * d; g.beginPath(); g.moveTo(ox, oy); g.lineTo(ox + R * Math.cos(ang), oy + R * Math.sin(ang)); g.stroke();
      }
      // trails
      const now = Date.now();
      if (!this.mini && $('#radar-trails').checked) {
        for (const p of S.trails) { const age = (now - p.ts) / 1000; if (age > 30) continue; g.fillStyle = `rgba(63,212,136,${0.5 * (1 - age / 30)})`; g.beginPath(); g.arc(ox + p.x * k, oy - p.y * k, 2 * d, 0, 7); g.fill(); }
      }
      // targets
      const fresh = now - S.radar.ts < 3500;
      if (fresh) S.radar.targets.forEach((t, i) => {
        const x = ox + t.x * k, y = oy - t.y * k; const pulse = 1 + 0.25 * Math.sin(now / 160);
        g.fillStyle = '#3fd48833'; g.beginPath(); g.arc(x, y, 12 * d * pulse, 0, 7); g.fill();
        g.fillStyle = '#7dffbf'; g.beginPath(); g.arc(x, y, 4.5 * d, 0, 7); g.fill();
        g.fillStyle = '#d7ffe9'; g.font = `600 ${11 * d}px JetBrains Mono, monospace`;
        g.fillText(`T${i + 1}${this.mini ? '' : ` ${Math.abs(t.v)} cm/s`}`, x + 9 * d, y - 7 * d);
      });
      // sensor
      g.fillStyle = '#ffb547'; g.fillRect(ox - 6 * d, oy - 2 * d, 12 * d, 6 * d);
      if (!active) { g.fillStyle = '#6c6489'; g.font = `${11 * d}px Space Grotesk, sans-serif`; g.textAlign = 'center'; g.fillText(S.latest ? 'radar idle — not in payload mode' : 'no telemetry', ox, oy - R * 0.45); g.textAlign = 'left'; }
    }
  }
  const radars = [new Scope($('#radar-mini'), true), new Scope($('#radar-big'), false)];
  let lastFrame = performance.now();
  function frame(now) { const dt = (now - lastFrame) / 1000; lastFrame = now; radars.forEach((r) => { if (r.c.offsetParent) r.draw(dt); }); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);
  window.addEventListener('resize', () => { radars.forEach((r) => r.resize()); drawMap(); });

  function renderRadarTable() {
    const fresh = Date.now() - S.radar.ts < 3500; const tg = fresh ? S.radar.targets : [];
    $('#radar-table tbody').innerHTML = tg.length ? tg.map((t, i) => `<tr><td>T${i + 1}</td><td>${(Math.hypot(t.x, t.y) / 1000).toFixed(2)} m</td><td>${(Math.atan2(t.x, t.y) * 180 / Math.PI).toFixed(1)}°</td><td>${t.x}</td><td>${t.y}</td><td>${t.v} cm/s</td></tr>`).join('') : `<tr><td colspan="6" class="dim">No tracked targets</td></tr>`;
    $('#radar-mini-foot').textContent = tg.length ? tg.map((t, i) => `T${i + 1} ${(Math.hypot(t.x, t.y) / 1000).toFixed(1)} m @ ${(Math.atan2(t.x, t.y) * 180 / Math.PI).toFixed(0)}°`).join('  ·  ') : 'No targets';
  }
  setInterval(renderRadarTable, 1000);

  /* ------------------------------------------------------------ ground track map */
  let land = null;
  fetch('/vendor/land-110m.json').then((r) => r.json()).then((topo) => { land = topojson.feature(topo, topo.objects.land); drawMap(); }).catch(() => {});
  const ZONE = { lat: 24.0, lon: 54.0, r: 3 };
  function groundTrack(phaseSec) {
    const inc = 51.6 * Math.PI / 180; const P = 5400; const we = 360 / 86164;
    const uMid = Math.asin(Math.sin(ZONE.lat * Math.PI / 180) / Math.sin(inc)); const tMid = 52.5 * 60;
    const pos = (t) => { const u = uMid + 2 * Math.PI * (t - tMid) / P; const lat = Math.asin(Math.sin(inc) * Math.sin(u)); const l = Math.atan2(Math.cos(inc) * Math.sin(u), Math.cos(u)); const l0 = Math.atan2(Math.cos(inc) * Math.sin(uMid), Math.cos(uMid)); let lon = ZONE.lon + (l - l0) * 180 / Math.PI - we * (t - tMid); lon = ((lon + 540) % 360) - 180; return [lat * 180 / Math.PI, lon]; };
    return pos;
  }
  function drawMap() {
    const c = $('#map'); if (!c || !c.offsetParent) return; const r = c.getBoundingClientRect(); const dpr = Math.min(2, devicePixelRatio || 1);
    c.width = r.width * dpr; c.height = r.height * dpr; const g = c.getContext('2d'); const W = c.width, H = c.height;
    const X = (lon) => (lon + 180) / 360 * W, Y = (lat) => (90 - lat) / 180 * H;
    g.fillStyle = '#0a0d18'; g.fillRect(0, 0, W, H);
    g.strokeStyle = '#ffffff0d'; g.lineWidth = 1; for (let lo = -180; lo <= 180; lo += 30) { g.beginPath(); g.moveTo(X(lo), 0); g.lineTo(X(lo), H); g.stroke(); } for (let la = -60; la <= 60; la += 30) { g.beginPath(); g.moveTo(0, Y(la)); g.lineTo(W, Y(la)); g.stroke(); }
    if (land) {
      g.fillStyle = '#231d38'; g.strokeStyle = '#3a3156'; g.lineWidth = 0.6 * dpr; g.beginPath();
      const ring = (pts) => { pts.forEach(([lo, la], i) => { if (i && Math.abs(lo - pts[i - 1][0]) > 180) g.moveTo(X(lo), Y(la)); else i ? g.lineTo(X(lo), Y(la)) : g.moveTo(X(lo), Y(la)); }); };
      for (const f of land.features) { const geo = f.geometry; const polys = geo.type === 'Polygon' ? [geo.coordinates] : geo.coordinates; polys.forEach((p) => p.forEach(ring)); }
      g.fill(); g.stroke();
    }
    // zone
    g.fillStyle = '#ffb54733'; g.strokeStyle = '#ffb547'; g.lineWidth = 1.2 * dpr; g.beginPath(); g.arc(X(ZONE.lon), Y(ZONE.lat), ZONE.r / 360 * W * 1.2, 0, 7); g.fill(); g.stroke();
    const ph = orbitPhaseSec() ?? ((Date.now() / 1000) % 5400);
    const pos = groundTrack(ph);
    const seg = (t0, t1, style, dash) => { g.strokeStyle = style; g.setLineDash(dash || []); g.lineWidth = 1.6 * dpr; g.beginPath(); let prev = null; for (let t = t0; t <= t1; t += 30) { const [la, lo] = pos(t); if (prev !== null && Math.abs(lo - prev) > 180) g.moveTo(X(lo), Y(la)); else prev === null ? g.moveTo(X(lo), Y(la)) : g.lineTo(X(lo), Y(la)); prev = lo; } g.stroke(); g.setLineDash([]); };
    seg(0, ph, '#4fd1e8cc'); seg(ph, 5400, '#8b7cff88', [4 * dpr, 4 * dpr]);
    // nadir segment highlight
    g.strokeStyle = '#a78bfa'; g.lineWidth = 3 * dpr; g.beginPath(); let pv = null; for (let t = 40 * 60; t <= 65 * 60; t += 30) { const [la, lo] = pos(t); if (pv !== null && Math.abs(lo - pv) > 180) g.moveTo(X(lo), Y(la)); else pv === null ? g.moveTo(X(lo), Y(la)) : g.lineTo(X(lo), Y(la)); pv = lo; } g.globalAlpha = 0.5; g.stroke(); g.globalAlpha = 1;
    const [la, lo] = pos(ph);
    g.fillStyle = '#ffffff'; g.shadowColor = '#8b7cff'; g.shadowBlur = 12 * dpr; g.beginPath(); g.arc(X(lo), Y(la), 4.5 * dpr, 0, 7); g.fill(); g.shadowBlur = 0;
    g.fillStyle = '#ece9f6'; g.font = `${10 * dpr}px JetBrains Mono, monospace`; g.fillText(`${la.toFixed(1)}°, ${lo.toFixed(1)}°`, X(lo) + 8 * dpr, Y(la) - 6 * dpr);
  }
  setInterval(drawMap, 2000);

  /* ------------------------------------------------------------ telemetry UI */
  function renderTelemetry() {
    const p = S.latest; if (!p) return;
    const m = MODES[p.mode] || MODES[0];
    $('#mode-name').textContent = m.name; $('#mode-name').style.color = `var(${m.color})`;
    $('#mode-desc').textContent = m.desc;
    $('#mode-src').textContent = S.settings.sim ? 'simulated schedule · 90 min orbit' : 'reported by spacecraft';
    const ph = orbitPhaseSec(); drawRing(p.mode, ph === null ? null : ph / 60);
    const sc = soc(p.vbat);
    $('#k-vbat').innerHTML = fmt(p.vbat, 2, 'V'); $('#k-soc').textContent = `SOC ≈ ${sc === undefined ? '—' : Math.round(sc * 100) + '%'}`;
    $('#k-soc-bar').style.width = (sc ?? 0) * 100 + '%'; $('#k-soc-bar').style.background = sc < 0.2 ? 'var(--bad)' : sc < 0.4 ? 'var(--warn)' : 'var(--ok)';
    $('#k-ibat').innerHTML = fmt(p.ibat, 0, 'mA'); $('#k-power').textContent = p.ibat < 0 ? 'charging' : p.power !== undefined ? `${(p.power / 1000).toFixed(2)} W on 5 V bus` : 'discharging';
    $('#k-temp').innerHTML = fmt(p.temp, 1, '°C');
    { const camOk = p.health !== undefined && (p.health >> 4) & 1, n = window.__camCount || 0;
      $('#k-cam').textContent = n ? 'ONLINE' : camOk ? 'LINKED' : '—'; $('#k-cam').style.color = n || camOk ? 'var(--ok)' : '';
      $('#k-cam-sub').textContent = n ? `${n} photo${n > 1 ? 's' : ''} received` : camOk ? 'answered ping' : 'no photos yet'; }
    $('#k-yaw').innerHTML = fmt(p.yaw, 1, '°'); $('#k-gz').textContent = `ωz ${p.gz !== undefined ? p.gz.toFixed(2) : '—'} °/s`;
    $('#k-ldr').innerHTML = fmt(p.ldr, 0); $('#k-sun').textContent = p.ldr === undefined ? 'raw ADC' : (LDR_BRIGHT_HIGH ? p.ldr > LDR_THRESHOLD : p.ldr < LDR_THRESHOLD) ? 'sunlit' : 'dark / eclipse';
    $('#k-sail').textContent = p.sail ? 'DEPLOYED' : 'STOWED'; $('#k-sail').style.color = p.sail ? 'var(--bad)' : '';
    $('#sail-state').innerHTML = `Sail: <b style="color:${p.sail ? 'var(--bad)' : 'var(--ok)'}">${p.sail ? 'DEPLOYED' : 'STOWED'}</b>`;
    $('#st-met').textContent = dur(p.uptime);
    // ADCS
    $('#a-roll').textContent = fmt(p.roll, 1) + '°'; $('#a-pitch').textContent = fmt(p.pitch, 1) + '°'; $('#a-yaw').textContent = fmt(p.yaw, 1) + '°';
    $('#a-wheel').textContent = p.sail ? 'DEPLOYED' : 'STOWED'; $('#a-gz').textContent = fmt(p.gz, 2) + ' °/s';
    if (window.ThreeView) window.ThreeView.set(p);
    // power
    $('#p-vbat').textContent = fmt(p.vbat, 3) + ' V'; $('#p-soc').textContent = sc === undefined ? '—' : Math.round(sc * 100) + ' %';
    $('#p-ibat').textContent = fmt(p.ibat, 0) + ' mA'; $('#p-vbus').textContent = fmt(p.vbus, 2) + ' V'; $('#p-pow').textContent = p.power !== undefined ? fmt(p.power / 1000, 2) + ' W' : '—';
    $('#p-run').textContent = p.ibat > 5 && sc !== undefined ? `${((sc * 1500) / p.ibat).toFixed(1)} h` : p.ibat <= 0 ? 'charging' : '—';
    $('#batt-fill').style.height = (sc ?? 0) * 100 + '%'; $('#batt-fill').style.background = sc < 0.2 ? 'var(--bad)' : sc < 0.4 ? 'var(--warn)' : '';
    $$('.mode-btn').forEach((b) => b.classList.toggle('current', +b.dataset.arg === p.mode));
    renderHealth(p);
  }
  function renderHealth(p) {
    const has = p && p.health !== undefined;
    $('#health-grid').innerHTML = HEALTH.map((h, i) => { if (!h) return ''; const ok = has ? (p.health >> i) & 1 : null; return `<div class="hcell ${ok === null ? 'unk' : ok ? 'ok' : 'bad'}"><i></i>${h.replace('_', ' ')}</div>`; }).join('');
    $('#health-age').textContent = has ? `packet #${p.seq ?? '—'}` : 'no health word yet';
  }
  function renderEnergy() {
    const h = S.hist; if (h.length < 2) return;
    let dis = 0, chg = 0, vmin = 9, vmax = 0, tmin = 99, tmax = -99, isum = 0;
    for (let i = 1; i < h.length; i++) {
      const dt = (h[i].ts - h[i - 1].ts) / 3600e3; if (dt <= 0 || dt > 0.05) continue;
      const i_ = h[i].ibat || 0; const v = h[i].vbat || 3.7; const wh = (i_ / 1000) * v * dt; if (wh > 0) dis += wh; else chg -= wh; isum += i_;
    }
    h.forEach((p) => { if (p.vbat) { vmin = Math.min(vmin, p.vbat); vmax = Math.max(vmax, p.vbat); } if (p.temp !== undefined) { tmin = Math.min(tmin, p.temp); tmax = Math.max(tmax, p.temp); } });
    const span = (h[h.length - 1].ts - h[0].ts) / 60e3;
    $('#energy').innerHTML = `<div><label>Discharged</label><b>${(dis * 1000).toFixed(1)} mWh</b></div><div><label>Charged</label><b>${(chg * 1000).toFixed(1)} mWh</b></div><div><label>Avg current</label><b>${(isum / (h.length - 1)).toFixed(0)} mA</b></div><div><label>Window</label><b>${span.toFixed(1)} min</b></div><div><label>V min / max</label><b>${vmin.toFixed(2)} / ${vmax.toFixed(2)}</b></div><div><label>T min / max</label><b>${tmin.toFixed(1)} / ${tmax.toFixed(1)} °C</b></div>`;
    $('#energy').insertAdjacentHTML('beforeend', `<p class="muted small" style="grid-column:1/-1;margin:0">Integrated from received telemetry (wall-clock time${S.settings.sim ? '; simulator orbit runs faster than wall-clock' : ''}).</p>`);
  }
  function renderLinkStats() {
    const r = S.rssi; const rs = ser('rssi').map((p) => p.y); const avg = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
    let gaps = 0, n = 0; for (let i = 1; i < S.hist.length; i++) { const a = S.hist[i - 1].seq, b = S.hist[i].seq; if (a !== undefined && b !== undefined && b > a && S.hist[i].sim === S.hist[i - 1].sim) { n++; } }
    $('#linkstats').innerHTML = `<div><label>Received</label><b>${S.rx.total}</b></div><div><label>Real / simulated</label><b>${S.rx.real} / ${S.rx.sim}</b></div><div><label>Rejected</label><b>${S.rx.bad}</b></div><div><label>Avg RSSI</label><b>${avg === null ? '—' : avg.toFixed(0) + ' dBm'}</b></div>`;
  }

  /* ------------------------------------------------------------ status strip */
  function renderStatus() {
    const pill = $('#pill-source'); const age = Date.now() - S.lastPacketTs; let cls = '', txt = '';
    if (!S.sseOk) { cls = 'stale'; txt = 'SERVER OFFLINE'; }
    else if (!S.lastPacketTs || age > 30000) { cls = 'stale'; txt = 'NO SIGNAL'; }
    else if (S.latest && S.latest.sim) { cls = 'sim'; txt = 'SIMULATOR'; }
    else { cls = 'live'; txt = 'LIVE · ' + (S.lastPacketSrc || 'gateway').toUpperCase(); }
    pill.className = 'pill ' + cls; pill.querySelector('span').textContent = txt;
    $('#st-age').textContent = ago(S.lastPacketTs);
    $('#st-count').textContent = S.rx.total;
    const p = S.latest; $('#st-link').textContent = p && p.rssi !== undefined ? `${p.rssi} dBm / ${p.snr ?? '—'} dB` : '—';
    $('#st-utc').textContent = new Date().toISOString().slice(11, 19);
    $('#sim-banner').hidden = !S.settings.sim;
  }
  setInterval(() => { renderStatus(); renderEnergy(); renderLinkStats(); if (S.latest) drawRing(S.latest.mode, orbitPhaseSec() === null ? null : orbitPhaseSec() / 60); }, 1000);

  /* ------------------------------------------------------------ console */
  const consoleEl = $('#console'); const typeFilter = () => new Set($$('.pf').filter((c) => c.checked).map((c) => c.value));
  let tf = typeFilter(); $$('.pf').forEach((c) => c.addEventListener('change', () => { tf = typeFilter(); }));
  function consoleLine(p, ty) {
    ty = ty || p.type; if (S.paused) return; if (!tf.has(ty) && ty !== 'cmd' && ty !== 'gw') return;
    const el = document.createElement('div'); el.className = 'ln';
    const body = typeof p === 'string' ? p : JSON.stringify(Object.fromEntries(Object.entries(p).filter(([k]) => !['ts', 'type', 'source', 'sim'].includes(k))));
    el.innerHTML = `<span class="ts">${t2(p.ts || Date.now())}</span><span class="ty ${ty}">${ty.toUpperCase().padEnd(3)}</span>${p.sim ? '<span class="sim-tag">[sim] </span>' : ''}${esc(body)}`;
    const atBottom = consoleEl.scrollTop + consoleEl.clientHeight > consoleEl.scrollHeight - 30;
    consoleEl.appendChild(el); while (consoleEl.childElementCount > 500) consoleEl.firstChild.remove();
    if (atBottom) consoleEl.scrollTop = consoleEl.scrollHeight;
  }
  $('#btn-pause').addEventListener('click', (e) => { S.paused = !S.paused; e.target.textContent = S.paused ? 'Resume' : 'Pause'; });
  $('#btn-inject').addEventListener('click', async () => {
    try { const r = await fetch('/api/telemetry?source=manual', { method: 'POST', headers: prefs.ikey ? { 'X-API-Key': prefs.ikey } : {}, body: $('#inject').value }); const j = await r.json(); $('#inject-res').textContent = r.ok ? `accepted ${j.accepted}` : j.error; } catch (e) { $('#inject-res').textContent = e.message; }
  });

  /* ------------------------------------------------------------ detections */
  function renderBadge() { const b = $('#badge-det'); b.hidden = !S.unseen; b.textContent = S.unseen; }
  const synthCache = new Map();
  function synthFor(d) { if (!synthCache.has(d.event)) synthCache.set(d.event, Imaging.synth(d.event, d.targets || [], +$('#ip-fov').value)); return synthCache.get(d.event); }
  function loadImg(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; }); }
  async function sourcesFor(d) {
    const rec = S.images[d.event];
    if (rec && rec.img) {
      const img = await loadImg('/images/' + rec.img);
      let refSrc = rec.ref ? '/images/' + rec.ref : null;
      if (!refSrc) { // previous event that has an image = reference (static camera on the bench)
        const idx = S.detections.findIndex((x) => x.event === d.event);
        for (let i = idx - 1; i >= 0; i--) { const r2 = S.images[S.detections[i].event]; if (r2 && r2.img) { refSrc = '/images/' + r2.img; break; } }
      }
      const ref = refSrc ? await loadImg(refSrc).catch(() => null) : null;
      return { img, ref, synthetic: false, refFromPrev: !rec.ref && !!ref };
    }
    if (d.sim) { const s = synthFor(d); return { img: s.img, ref: s.ref, synthetic: true }; }
    return null;
  }
  function verdictOf(ev) { const v = S.localVerdicts[ev] || S.verifications[ev]; return v ? v.verdict : null; }
  const VLABEL = { outfov: 'OUT OF FOV', confirmed: 'CONFIRMED', motion: 'MOTION ONLY', rejected: 'NOT CONFIRMED', pending: 'NEEDS REF', noimg: 'NO IMAGE' };
  function renderDetList() {
    const list = $('#det-list'); const items = [...S.detections].reverse().slice(0, 150);
    $('#k-det').textContent = S.detections.length;
    const last = S.detections[S.detections.length - 1];
    $('#k-det-last').textContent = last ? `${last.event} · ${ago(last.ts)} ago` : 'none yet';
    if (!items.length) { list.innerHTML = '<div class="empty">No events. Detections appear here when the radar triggers in payload mode, or when you upload an image.</div>'; return; }
    list.innerHTML = items.map((d) => {
      const v = verdictOf(d.event) || (S.images[d.event] || d.sim ? 'pending' : 'noimg');
      const mx = d.targets && d.targets.length ? Math.max(...d.targets.map((t) => Math.abs(t.v))) : null;
      return `<button class="det-item ${S.selected === d.event ? 'sel' : ''}" data-ev="${d.event}"><span class="thumb" data-thumb="${d.event}"></span><div><div class="t1">${d.event}${d.manual ? ' · manual' : ''}</div><div class="t2">${t2(d.ts)} UTC · ${d.count ?? 0} target${d.count === 1 ? '' : 's'}${mx !== null ? ` · ${mx} cm/s` : ''}${d.sim ? ' · sim' : ''}</div></div><span class="verdict ${v}">${VLABEL[v] || v}</span></button>`;
    }).join('');
    $$('[data-thumb]', list).forEach((el) => {
      const d = S.detMap.get(el.dataset.thumb); const rec = S.images[d.event];
      if (rec && rec.img) { const i = new Image(); i.src = '/images/' + rec.img; i.loading = 'lazy'; el.replaceWith(i); }
      else if (d.sim) { const c = document.createElement('canvas'); c.width = 64; c.height = 48; c.getContext('2d').drawImage(synthFor(d).img, 0, 0, 64, 48); el.replaceWith(c); }
      else { const c = document.createElement('canvas'); c.width = 64; c.height = 48; el.replaceWith(c); }
    });
  }
  $('#det-list').addEventListener('click', (e) => { const b = e.target.closest('.det-item'); if (b) selectDet(b.dataset.ev); });

  function renderLatestDet() {
    const d = S.detections[S.detections.length - 1]; const el = $('#latest-det-body');
    if (!d) return;
    const v = verdictOf(d.event) || 'pending';
    el.className = 'ld-wrap';
    el.innerHTML = `<canvas id="ld-cv" width="160" height="120"></canvas><div class="ld-meta"><div><b>${d.event}</b> <span class="verdict ${v}">${VLABEL[v] || v}</span></div><div>${t2(d.ts)} UTC · ${ago(d.ts)} ago</div><div>${d.count ?? 0} target(s)${d.targets && d.targets[0] ? ` · nearest ${(Math.min(...d.targets.map((t) => Math.hypot(t.x, t.y))) / 1000).toFixed(2)} m` : ''}</div><div>${d.rssi !== undefined ? `alert RSSI ${d.rssi} dBm` : ''}${d.sim ? ' · simulated' : ''}</div></div>`;
    sourcesFor(d).then((s) => { const c = $('#ld-cv'); if (s && c) { const g = c.getContext('2d'); g.drawImage(s.img, 0, 0, 160, 120); } }).catch(() => {});
  }

  let verifyTimer = null;
  async function runVerify(d, render) {
    const src = await sourcesFor(d).catch(() => null);
    if (!src) { S.localVerdicts[d.event] = { verdict: 'noimg' }; return null; }
    const res = Imaging.analyze(src.img, src.ref, { thr: +$('#ip-thr').value, minArea: +$('#ip-min').value, hfov: +$('#ip-fov').value, targets: d.targets || [] });
    S.localVerdicts[d.event] = res;
    if (render) {
      Imaging.drawOverlay($('#cv-img'), src.img, res);
      const rc = $('#cv-ref'); if (src.ref) { rc.width = src.ref.naturalWidth || src.ref.width; rc.height = src.ref.naturalHeight || src.ref.height; rc.getContext('2d').drawImage(src.ref, 0, 0); } else { rc.width = 160; rc.height = 120; const g = rc.getContext('2d'); g.fillStyle = '#111'; g.fillRect(0, 0, 160, 120); g.fillStyle = '#6c6489'; g.font = '10px sans-serif'; g.textAlign = 'center'; g.fillText('no reference frame', 80, 62); }
      if (res.diff) Imaging.drawDiff($('#cv-diff'), res); else { const c = $('#cv-diff'); c.width = 160; c.height = 120; c.getContext('2d').clearRect(0, 0, 160, 120); }
      const v = res.verdict; const vb = $('#dd-verdict'); vb.className = 'verdict ' + v; vb.textContent = VLABEL[v] || v;
      $('#dd-metrics').innerHTML = res.diff ? `<div><label>Changed area</label><b>${(res.changed * 100).toFixed(2)} %</b></div><div><label>Motion regions</label><b>${res.blobs.length}</b></div><div><label>Radar ↔ image</label><b>${res.agreement === null ? 'n/a' : `${res.matched}/${res.inFov}`}</b></div><div><label>Confidence</label><b>${(res.score * 100).toFixed(0)} %</b></div>` : `<div style="grid-column:1/-1"><label>Status</label><b style="font-size:13px">${res.reason}</b></div>`;
      const tl = (res.targets || []).map((t, i) => `R${i + 1}: ${t.range.toFixed(2)} m @ ${t.bearing.toFixed(1)}° · ${t.v} cm/s → ${Math.abs(t.bearing) > res.hfov / 2 + 2 ? 'outside camera FOV' : t.match ? `matches M${res.blobs.indexOf(t.match.bl) + 1} (Δ ${t.match.d.toFixed(1)}°)` : 'no matching region'}`);
      $('#dd-targets').innerHTML = [src.synthetic ? '⚠ simulated frames (generated from the radar track)' : src.refFromPrev ? 'reference = previous event image' : '', ...tl, res.ms ? `pipeline ${res.ms.toFixed(0)} ms in browser` : ''].filter(Boolean).join('<br>');
      clearTimeout(verifyTimer);
      verifyTimer = setTimeout(() => { if (res.diff) api('POST', '/api/verify', { event: d.event, verdict: res.verdict, score: +res.score.toFixed(3), changed: +res.changed.toFixed(4), blobs: res.blobs.length, agreement: res.agreement }).catch(() => {}); }, 900);
    }
    return res;
  }
  async function selectDet(ev) {
    const d = S.detMap.get(ev); if (!d) return; S.selected = ev;
    $$('.det-item').forEach((b) => b.classList.toggle('sel', b.dataset.ev === ev));
    $('#dd-empty').hidden = true; $('#dd-body').hidden = false; $('#dd-title').textContent = `Image verification · ${ev}`;
    await runVerify(d, true); renderDetList();
  }
  ['ip-thr', 'ip-min', 'ip-fov'].forEach((id) => $('#' + id).addEventListener('input', (e) => {
    $('#' + id + '-v').textContent = e.target.value + (id === 'ip-min' ? ' px' : id === 'ip-fov' ? '°' : '');
    if (id === 'ip-fov') synthCache.clear();
    if (S.selected) { const d = S.detMap.get(S.selected); clearTimeout(S._ipT); S._ipT = setTimeout(() => runVerify(d, true).then(renderDetList), 120); }
  }));
  async function uploadImage(file, kind) {
    const ev = kind === 'ref' ? S.selected : (S.selected && !S.images[S.selected] ? S.selected : 'U' + Date.now().toString(36).toUpperCase());
    if (!ev) return toast('Select an event first', 'warn');
    try {
      const blob = await toJpeg(file);
      const r = await fetch(`/api/image?event=${ev}&kind=${kind}&source=dashboard`, { method: 'POST', headers: Object.assign({ 'Content-Type': 'image/jpeg' }, prefs.ikey ? { 'X-API-Key': prefs.ikey } : {}), body: blob });
      const j = await r.json(); if (!r.ok) throw new Error(j.error);
      toast(`${kind === 'ref' ? 'Reference' : 'Image'} stored for ${ev}`, 'ok'); S.images[ev] = j;
      setTimeout(() => selectDet(ev), 300);
    } catch (e) { toast('Upload failed: ' + e.message, 'bad'); }
  }
  async function toJpeg(file) { // normalise any image to JPEG ≤ 1280 px
    const url = URL.createObjectURL(file); const img = await loadImg(url); URL.revokeObjectURL(url);
    const s = Math.min(1, 1280 / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = img.width * s; c.height = img.height * s; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
  }
  $('#up-img').addEventListener('change', (e) => { if (e.target.files[0]) uploadImage(e.target.files[0], 'img'); e.target.value = ''; });
  $('#up-ref').addEventListener('change', (e) => { if (e.target.files[0]) uploadImage(e.target.files[0], 'ref'); e.target.value = ''; });

  /* ------------------------------------------------------------ commands */
  async function sendCommand(cmd, arg, confirmMsg) {
    if (confirmMsg && !confirm(confirmMsg)) return;
    try {
      const c = await api('POST', '/api/command', { cmd, arg, by: prefs.name || 'operator' });
      toast(`Queued <b>${c.cmd}${c.arg !== undefined ? ' ' + c.arg : ''}</b> (#${c.seq})`, 'ok');
    } catch (e) { toast(e.message, 'bad'); if (/key/i.test(e.message)) $('#dlg-settings').showModal(); }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cmd]'); if (!b) return;
    let arg = b.dataset.arg; if (b.dataset.argFrom) arg = $('#' + b.dataset.argFrom).value;
    sendCommand(b.dataset.cmd, arg, b.dataset.confirm);
  });
  $('#wheel-slider').addEventListener('input', (e) => { $('#wheel-slider-v').textContent = e.target.value + ' %'; });
  $('#raw-cmd').addEventListener('submit', (e) => { e.preventDefault(); const [cmd, ...rest] = $('#raw-cmd-in').value.trim().split(/[\s,]+/); if (!cmd) return; sendCommand(cmd, rest.join(' ') || undefined, /DEPLOY|REBOOT/i.test(cmd) ? `Send ${cmd}?` : null); $('#raw-cmd-in').value = ''; });
  function renderCommands() {
    const rows = [...S.commands.values()].sort((a, b) => b.seq - a.seq).slice(0, 60);
    $('#cmd-table tbody').innerHTML = rows.length ? rows.map((c) => `<tr><td>${c.seq}</td><td>${t2(c.ts)}</td><td>${c.cmd}${c.arg !== undefined ? ' ' + c.arg : ''}</td><td><span class="st ${c.status}">${c.status.toUpperCase()}</span></td><td>${c.via || (S.settings.sim ? 'sim' : '—')}</td><td>${c.ackTs ? ((c.ackTs - c.ts) / 1000).toFixed(1) + ' s' : '—'}</td></tr>`).join('') : '<tr><td colspan="6" class="dim">No commands sent yet</td></tr>';
    $('#cmd-path').textContent = usb.port ? 'uplink via USB gateway (this browser)' : S.settings.sim ? 'uplink to simulator' : 'uplink via gateway polling /api/commands/pending';
  }


  /* ------------------------------------------------------------ camera photos over ESP-NOW (via the C3 ground station) */
  // C3 prints:  IMG,<event>,<ref|img>,<part>,<parts>,<base64>  ...  IMGEND,<event>,<ref|img>,<bytes>
  const cam = { parts: new Map(), ref: null, refBlob: null, latest: null, pending: [], count: 0 };
  function camFeed(line) {
    const f = line.split(',');
    if (f[0] === 'IMG' && f.length >= 6) {
      const key = f[1] + '|' + f[2], n = +f[4];
      if (!cam.parts.has(key) || +f[3] === 0) cam.parts.set(key, new Array(n));
      cam.parts.get(key)[+f[3]] = f.slice(5).join(',');
    } else if (f[0] === 'IMGEND') {
      const key = f[1] + '|' + f[2], arr = cam.parts.get(key); cam.parts.delete(key);
      if (!arr || arr.some((x) => x === undefined)) { consoleLine({ ts: Date.now(), msg: `photo ${f[1]} incomplete over USB` }, 'gw'); return; }
      const bin = atob(arr.join('')), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      camImage(f[1], f[2], new Blob([bytes], { type: 'image/jpeg' })).catch((e) => toast('Photo: ' + e.message, 'bad'));
    }
  }
  async function camUpload(ev, kind, blob) {
    const r = await fetch(`/api/image?event=${encodeURIComponent(ev)}&kind=${kind}&source=espnow`, { method: 'POST', headers: Object.assign({ 'Content-Type': 'image/jpeg' }, prefs.ikey ? { 'X-API-Key': prefs.ikey } : {}), body: blob });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'upload failed ' + r.status);
  }
  async function camAttach(event, photoBlob) {         // give a radar detection its reference + photo
    if (cam.refBlob) await camUpload(event, 'ref', cam.refBlob);
    await camUpload(event, 'img', photoBlob);
    consoleLine({ ts: Date.now(), msg: `photo attached to detection ${event}` }, 'gw');
  }
  async function camImage(ev, kind, blob) {
    cam.count++; window.__camCount = cam.count;
    const bmp = await createImageBitmap(blob);
    consoleLine({ ts: Date.now(), msg: `photo ${ev} (${kind}) ${(blob.size / 1024).toFixed(1)} kB ${bmp.width}x${bmp.height} via ESP-NOW` }, 'gw');
    if (kind === 'ref') {
      cam.ref = bmp; cam.refBlob = blob;
      $('#cam-ref').getContext('2d').drawImage(bmp, 0, 0, 320, 240);
      if (/^E\d/.test(ev)) await camUpload(ev, 'ref', blob);
      return;
    }
    cam.latest = { bmp, blob, ts: Date.now(), ev };
    camShow(bmp);
    if (/^E\d/.test(ev)) return camAttach(ev, blob);    // photo taken on a radar trigger: already has its event id
    const now = Date.now();
    cam.pending = cam.pending.filter((d) => now - d.ts < 20000);
    const due = cam.pending.splice(0); for (const d of due) await camAttach(d.event, blob);
  }
  function camShow(bmp) {
    $('#cam-live').getContext('2d').drawImage(bmp, 0, 0, 320, 240);
    const fresh = Date.now() - S.radar.ts < 5000;
    const res = Imaging.analyze(bmp, cam.ref, { thr: +($('#ip-thr') || {}).value || 28, minArea: +($('#ip-min') || {}).value || 30, hfov: +($('#ip-fov') || {}).value || 66, targets: fresh ? S.radar.targets : [] });
    const v = $('#cam-verdict');
    if (!cam.ref) { v.textContent = 'NO REFERENCE'; v.className = 'pill'; }
    else {
      Imaging.drawOverlay($('#cam-live'), bmp, res);
      if (res.diff) Imaging.drawDiff($('#cam-heat'), res);
      const moving = res.blobs && res.blobs.length;
      v.textContent = moving ? `MOTION · ${res.blobs.length} region${res.blobs.length > 1 ? 's' : ''}` : 'CLEAR'; v.className = 'pill ' + (moving ? 'motion' : 'clear');
    }
    $('#cam-info').textContent = `${cam.latest ? cam.latest.ev : ''} · ${new Date().toLocaleTimeString()} · ${cam.count} photos received` + (res && res.changed !== undefined ? ` · ${(res.changed * 100).toFixed(1)} % changed` : '');
    $('#cam-status').textContent = 'receiving photos from the satellite camera';
  }
  $('#cam-setref').addEventListener('click', () => { if (!cam.latest) return toast('No photo yet', 'warn'); cam.ref = cam.latest.bmp; cam.refBlob = cam.latest.blob; $('#cam-ref').getContext('2d').drawImage(cam.ref, 0, 0, 320, 240); camShow(cam.latest.bmp); toast('Reference updated', 'ok'); });
  window.MADAR_camFeed = camFeed;                      // handy for testing from the browser console
  function camOnDetection(p) {                          // radar detection: use a photo from the last 6 s, or the next one
    if (cam.latest && Date.now() - cam.latest.ts < 6000) camAttach(p.event, cam.latest.blob).catch(() => {});
    else cam.pending.push({ event: p.event, ts: Date.now() });
  }

  /* ------------------------------------------------------------ USB gateway (Web Serial) */
  const usb = { port: null, reader: null, writer: null, poll: null, buf: '' };
  async function usbConnect() {
    if (usb.port) return usbDisconnect();
    if (!('serial' in navigator)) return toast('Web Serial needs desktop Chrome or Edge. Alternatively run tools/serial_bridge.py on the laptop.', 'warn', 7000);
    try {
      usb.port = await navigator.serial.requestPort();
      await usb.port.open({ baudRate: 115200 });
      usb.writer = usb.port.writable.getWriter();
      $('#btn-usb span').textContent = 'USB connected'; $('#btn-usb').style.borderColor = 'var(--ok)';
      toast('Ground-station gateway connected over USB', 'ok');
      usb.poll = setInterval(usbPollCommands, 1000);
      usbRead(); renderCommands();
    } catch (e) { usb.port = null; if (e.name !== 'NotFoundError') toast('USB: ' + e.message, 'bad'); }
  }
  async function usbRead() {
    const dec = new TextDecoder();
    while (usb.port && usb.port.readable) {
      usb.reader = usb.port.readable.getReader();
      try {
        while (true) {
          const { value, done } = await usb.reader.read(); if (done) break;
          usb.buf += dec.decode(value, { stream: true });
          let i; const lines = [];
          while ((i = usb.buf.indexOf('\n')) >= 0) { lines.push(usb.buf.slice(0, i).trim()); usb.buf = usb.buf.slice(i + 1); }
          const img = lines.filter((l) => /^IMG(END)?,/.test(l)); img.forEach(camFeed);
          const pk = lines.filter((l) => l && (l[0] === '{' || /^(TLM|DET|RAD|ACK|LOG|MSG),/i.test(l)));
          lines.filter((l) => l && !pk.includes(l) && !img.includes(l)).forEach((l) => consoleLine({ ts: Date.now(), msg: l }, 'gw'));
          if (pk.length) fetch('/api/telemetry?source=usb', { method: 'POST', headers: prefs.ikey ? { 'X-API-Key': prefs.ikey } : {}, body: pk.join('\n') }).catch(() => {});
        }
      } catch (e) { toast('USB read error: ' + e.message, 'bad'); break; } finally { usb.reader.releaseLock(); }
    }
  }
  async function usbPollCommands() {
    try {
      const r = await fetch('/api/commands/pending?via=usb', { headers: prefs.ikey ? { 'X-API-Key': prefs.ikey } : {} }); if (!r.ok) return;
      const list = await r.json();
      for (const c of list) { await usb.writer.write(new TextEncoder().encode(c.wire + '\n')); consoleLine({ ts: Date.now(), wire: c.wire }, 'cmd'); }
    } catch (_) {}
  }
  async function usbDisconnect() {
    clearInterval(usb.poll);
    try { await usb.reader?.cancel(); } catch (_) {} try { usb.writer?.releaseLock(); } catch (_) {} try { await usb.port?.close(); } catch (_) {}
    usb.port = null; $('#btn-usb span').textContent = 'USB gateway'; $('#btn-usb').style.borderColor = ''; toast('USB gateway disconnected'); renderCommands();
  }
  $('#btn-usb').addEventListener('click', usbConnect);

  /* ------------------------------------------------------------ settings */
  const dlg = $('#dlg-settings');
  $('#btn-settings').addEventListener('click', () => {
    $('#set-name').value = prefs.name || ''; $('#set-ckey').value = prefs.ckey || ''; $('#set-ikey').value = prefs.ikey || '';
    $('#set-sim').checked = S.settings.sim; $('#set-autosim').checked = S.settings.autoSimOff; $('#set-scale').value = String(S.settings.timeScale);
    dlg.showModal();
  });
  $('#btn-save-settings').addEventListener('click', async (e) => {
    prefs.name = $('#set-name').value.trim(); prefs.ckey = $('#set-ckey').value; prefs.ikey = $('#set-ikey').value; savePrefs();
    try { await api('POST', '/api/settings', { sim: $('#set-sim').checked, autoSimOff: $('#set-autosim').checked, timeScale: +$('#set-scale').value }); toast('Settings saved', 'ok'); } catch (err) { toast(err.message, 'bad'); }
  });
  $('#btn-sim-off').addEventListener('click', () => api('POST', '/api/settings', { sim: false }).catch((e) => toast(e.message, 'bad')));
  $('#btn-reset').addEventListener('click', async () => { if (!confirm('Delete all stored packets, events, images and command history on the server?')) return; try { await api('POST', '/api/reset'); dlg.close(); } catch (e) { toast(e.message, 'bad'); } });


  /* ------------------------------------------------------------ power challenge (from LOG,power lines) */
  const PC_MODES = ['SUN', 'PAYLOAD', 'GROUND', 'ECLIPSE'];
  const pcNew = () => ({ B: {}, O: {}, cyc: { B: [], O: [] }, status: 'no test yet' });
  let PC = pcNew();
  function pcLog(msg, render = true) {
    if (!/^power /.test(msg)) return;
    let m;
    if (/AUTO POWER TEST/.test(msg)) { PC = pcNew(); PC.status = 'stage 1 running: baseline (all on)…'; }
    else if (/stage 1 done/.test(msg)) PC.status = 'stage 2 running: optimised…';
    else if (/TEST DONE/.test(msg)) PC.status = 'test complete ✓';
    else if ((m = msg.match(/^power (BASELINE|OPTIMIZED) (SUN|PAYLOAD|GROUND|ECLIPSE) avg=([-\d.]+)mA .*P=([-\d.]+)mW t=([\d.]+)s E=([-\d.]+)J/))) {
      const st = m[1][0], k = m[2], e = +m[6], t = +m[5];
      const r = PC[st][k] || (PC[st][k] = { e: 0, t: 0 }); r.e += e; r.t += t;
    }
    else if ((m = msg.match(/^power (BASELINE|OPTIMIZED) cycle total E=([-\d.]+)J/))) PC.cyc[m[1][0]].push(+m[2]);
    else return;
    if (render) renderPC();
  }
  function renderPC() {
    $('#pc-status').textContent = PC.status;
    const pw = (st, k) => { const r = PC[st][k]; return r && r.t > 0 ? r.e / r.t * 1000 : null; };
    const f = (v, u) => v === null ? '—' : v.toFixed(u === 'J' ? 2 : 0) + ' ' + u;
    const sv = (a, b) => a && b !== null ? ((a - b) / a * 100).toFixed(1) + ' %' : '—';
    const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
    let rows = '', bars = '', max = 1;
    PC_MODES.forEach((k) => { max = Math.max(max, pw('B', k) || 0, pw('O', k) || 0); });
    PC_MODES.forEach((k) => {
      const b = pw('B', k), o = pw('O', k);
      rows += `<tr><td>${k}</td><td>${f(b, 'mW')}</td><td>${f(o, 'mW')}</td><td class="save">${sv(b, o)}</td></tr>`;
      bars += `<div class="pc-bar"><label>${k}</label><div class="track"><div class="b base" style="width:${(b || 0) / max * 100}%"></div><div class="b opt" style="width:${(o || 0) / max * 100}%"></div></div></div>`;
    });
    const cb = avg(PC.cyc.B), co = avg(PC.cyc.O);
    rows += `<tr class="total"><td>60 s CYCLE</td><td>${f(cb, 'J')}${cb !== null ? `<br><small class="muted">${(cb / 3.6).toFixed(2)} mWh</small>` : ''}</td><td>${f(co, 'J')}${co !== null ? `<br><small class="muted">${(co / 3.6).toFixed(2)} mWh</small>` : ''}</td><td class="save">${sv(cb, co)}</td></tr>`;
    $('#pc-body').innerHTML = rows;
    $('#pc-bars').innerHTML = bars + '<div class="pc-legend"><span><i style="background:var(--safe)"></i>Baseline</span><span><i style="background:var(--ok)"></i>Optimised</span></div>';
  }
  $('#pc-clear').addEventListener('click', () => { PC = pcNew(); renderPC(); });
  renderPC();

  /* ------------------------------------------------------------ packet handling */
  let telemDirty = false;
  function onPacket(p, live = true) {
    S.lastPacketTs = Math.max(S.lastPacketTs, p.ts); S.lastPacketSrc = p.source;
    if (live) { S.rx.total++; p.sim ? S.rx.sim++ : S.rx.real++; consoleLine(p); }
    if (p.type === 'log' && p.msg) pcLog(p.msg, live);
    if (p.type === 'tlm') { S.latest = p; pushHist(p); telemDirty = true; }
    else if (p.type === 'rad') { S.radar = { ts: p.ts, targets: p.targets || [] }; (p.targets || []).forEach((t) => S.trails.push({ x: t.x, y: t.y, ts: p.ts })); if (S.trails.length > 600) S.trails.splice(0, S.trails.length - 600); }
    else if (p.type === 'det') {
      if (S.detMap.has(p.event)) Object.assign(S.detMap.get(p.event), p); else { S.detections.push(p); S.detMap.set(p.event, p); }
      if (p.targets && p.targets.length) S.radar = { ts: p.ts, targets: p.targets };
      if (live) {
        if (!$('#tab-payload').classList.contains('active')) { S.unseen++; renderBadge(); }
        toast(`<b>⚠ Detection ${p.event}</b> — ${p.count ?? 0} moving target(s)${p.sim ? ' (simulated)' : ''}`, 'warn', 6000);
        if (!p.sim && usb.port) camOnDetection(p);
        runVerify(p, false).then(() => { renderDetList(); renderLatestDet(); if (S.selected === p.event) selectDet(p.event); });
      }
      renderDetList(); renderLatestDet();
    }
  }
  setInterval(() => { if (telemDirty) { telemDirty = false; renderTelemetry(); } }, 250);

  /* ------------------------------------------------------------ boot + SSE */
  async function boot() {
    initCharts();
    drawRing(undefined, null); renderHealth(null);
    try {
      const st = await (await fetch('/api/state')).json();
      S.settings = st.settings; S.rx = st.rx; S.images = st.images || {}; S.verifications = st.verifications || {}; S.simInfo = st.sim; S.simFetchedAt = Date.now(); S.auth = st.auth;
      (st.commands || []).forEach((c) => S.commands.set(c.id, c));
      const hist = await (await fetch('/api/history?types=tlm,rad,log&limit=1800')).json();
      hist.forEach((p) => onPacket(p, false));
      (st.detections || []).forEach((d) => onPacket(d, false));
      if (st.latest) { S.latest = st.latest; S.lastPacketTs = Math.max(S.lastPacketTs, st.latest.ts); S.lastPacketSrc = st.latest.source; }
      renderPC(); renderTelemetry(); renderCommands(); renderDetList(); renderLatestDet(); updateCharts(true);
      // pre-compute verdicts for recent events
      for (const d of S.detections.slice(-20)) await runVerify(d, false).catch(() => {});
      renderDetList(); renderLatestDet();
    } catch (e) { toast('Could not reach the server: ' + e.message, 'bad'); }
    connect();
    showTab(prefs.tab || 'overview');
    setInterval(async () => { try { const st = await (await fetch('/api/state')).json(); S.simInfo = st.sim; S.simFetchedAt = Date.now(); S.rx = st.rx; } catch (_) {} }, 30000);
  }
  function connect() {
    const es = new EventSource('/api/stream');
    es.onopen = () => { S.sseOk = true; renderStatus(); };
    es.onerror = () => { S.sseOk = false; renderStatus(); };
    es.addEventListener('packet', (e) => onPacket(JSON.parse(e.data)));
    es.addEventListener('command', (e) => { const c = JSON.parse(e.data); const prev = S.commands.get(c.id); S.commands.set(c.id, c); renderCommands(); if (prev && prev.status !== c.status && (c.status === 'acked' || c.status === 'rejected')) toast(`${c.cmd} ${c.status === 'acked' ? 'acknowledged ✓' : 'rejected by spacecraft'}`, c.status === 'acked' ? 'ok' : 'bad'); });
    es.addEventListener('image', (e) => { const r = JSON.parse(e.data); S.images[r.event] = r; delete S.localVerdicts[r.event]; const d = S.detMap.get(r.event); if (d) runVerify(d, S.selected === r.event).then(() => { renderDetList(); renderLatestDet(); }); });
    es.addEventListener('verify', (e) => { const r = JSON.parse(e.data); S.verifications[r.event] = r; });
    es.addEventListener('settings', (e) => { S.settings = JSON.parse(e.data); if (S.settings.sim) fetch('/api/state').then((r) => r.json()).then((st) => { S.simInfo = st.sim; S.simFetchedAt = Date.now(); }); renderStatus(); renderCommands(); });
    es.addEventListener('notice', (e) => { const n = JSON.parse(e.data); toast(n.msg, n.level); });
    es.addEventListener('reset', () => location.reload());
  }
  boot();
})();
