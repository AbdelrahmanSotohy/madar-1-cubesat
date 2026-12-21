/*
 * MADAR-1 Ground Station Dashboard — server
 * Movement Analysis, Detection and Autonomous Reporting
 *
 * Zero-dependency Node.js server (Node 18+):
 *   - serves the dashboard (./public)
 *   - ingests telemetry from the ground-station LoRa gateway (HTTP, or the browser's Web Serial bridge)
 *   - streams live packets to every open dashboard over Server-Sent Events
 *   - queues uplink commands for the gateway to transmit
 *   - stores detection images uploaded by the camera controller
 *   - runs a clearly-flagged simulator so the dashboard can be demonstrated without hardware
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const INGEST_KEY = process.env.INGEST_KEY || '';   // key for gateway → server (telemetry, images, command polling)
const COMMAND_KEY = process.env.COMMAND_KEY || ''; // key for operators → server (commands, settings, reset)

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const LOG_FILE = path.join(DATA_DIR, 'packets.jsonl');
const META_FILE = path.join(DATA_DIR, 'meta.json');
fs.mkdirSync(IMG_DIR, { recursive: true });

const MAX_PACKETS = 6000;
const MAX_DETECTIONS = 500;
const MAX_COMMANDS = 300;

const MODES = ['SUN_POINTING', 'NADIR_PAYLOAD', 'GROUND_STATION', 'SAFE_ECLIPSE', 'END_OF_LIFE'];
const HEALTH_BITS = ['IMU', 'INA219', 'LORA', 'RADAR', 'CAMERA', 'SD', 'TEMP', 'MOTOR', 'SERVO', 'CAM_UART', 'LDR'];

/* ------------------------------------------------------------------ state */
const state = {
  startedAt: Date.now(),
  packets: [],          // normalized packets (all types), newest last
  detections: [],       // detection events
  commands: [],         // uplink command history
  images: {},           // eventId -> { file, ts, bytes }
  verifications: {},    // eventId -> verification result from the image pipeline
  latest: null,         // latest telemetry packet
  lastRealPacketAt: 0,
  rx: { total: 0, real: 0, sim: 0, bad: 0 },
  settings: { sim: true, timeScale: 10, autoSimOff: true },
  cmdSeq: 0,
};

function loadPersisted() {
  try {
    const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    Object.assign(state.settings, meta.settings || {});
    state.commands = meta.commands || [];
    state.images = meta.images || {};
    state.verifications = meta.verifications || {};
    state.cmdSeq = meta.cmdSeq || 0;
  } catch (_) { /* first run */ }
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-MAX_PACKETS);
    for (const l of lines) {
      try {
        const p = JSON.parse(l);
        state.packets.push(p);
        if (p.type === 'tlm') state.latest = p;
        if (p.type === 'det') state.detections.push(p);
        if (!p.sim) state.lastRealPacketAt = Math.max(state.lastRealPacketAt, p.ts);
      } catch (_) {}
    }
    state.detections = state.detections.slice(-MAX_DETECTIONS);
  } catch (_) {}
}
loadPersisted();

let metaTimer = null;
function saveMeta() {
  clearTimeout(metaTimer);
  metaTimer = setTimeout(() => {
    const meta = { settings: state.settings, commands: state.commands.slice(-MAX_COMMANDS), images: state.images, verifications: state.verifications, cmdSeq: state.cmdSeq };
    fs.writeFile(META_FILE, JSON.stringify(meta), () => {});
  }, 300);
}
// keep the packet log from growing without bound
setInterval(() => {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > 8 * 1024 * 1024) {
      fs.writeFileSync(LOG_FILE, state.packets.map((p) => JSON.stringify(p)).join('\n') + '\n');
    }
  } catch (_) {}
}, 60 * 1000);

/* ------------------------------------------------------------------ SSE */
const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(msg); } catch (_) {} }
}
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (_) {} } }, 20000);

/* ------------------------------------------------------------------ packet normalisation */
// Accepts verbose names, short LoRa-friendly keys, or compact CSV lines. Everything becomes one canonical shape.
const ALIASES = {
  t: 'type', type: 'type',
  n: 'seq', seq: 'seq',
  ms: 'uptime', up: 'uptime', uptime: 'uptime',
  m: 'mode', mode: 'mode',
  vb: 'vbat', vbat: 'vbat', battery_v: 'vbat',
  ib: 'ibat', ibat: 'ibat', current_ma: 'ibat',
  vs: 'vbus', vbus: 'vbus', bus_v: 'vbus',
  pw: 'power', power: 'power', power_mw: 'power',
  tc: 'temp', temp: 'temp', temperature: 'temp',
  ldr: 'ldr', light: 'ldr',
  gx: 'gx', gy: 'gy', gz: 'gz',
  ax: 'ax', ay: 'ay', az: 'az',
  r: 'roll', roll: 'roll', p: 'pitch', pitch: 'pitch', y: 'yaw', yaw: 'yaw',
  wr: 'wheelRpm', wheel_rpm: 'wheelRpm', wheelRpm: 'wheelRpm',
  wp: 'wheelPwm', wheel_pwm: 'wheelPwm', wheelPwm: 'wheelPwm',
  sv: 'sail', sail: 'sail',
  sd: 'sdFreeMB', sd_free: 'sdFreeMB', sdFreeMB: 'sdFreeMB',
  f: 'health', health: 'health', flags: 'health',
  ev: 'events', events: 'events',
  e: 'event', event: 'event',
  k: 'count', count: 'count',
  tg: 'targets', targets: 'targets',
  img: 'image', image: 'image',
  c: 'cmd', cmd: 'cmd', ok: 'ok', cs: 'cmdSeq', cmdSeq: 'cmdSeq',
  msg: 'msg', text: 'msg',
  rssi: 'rssi', snr: 'snr', fe: 'freqErr',
  sim: 'sim', id: 'sat',
};
const MODE_NAMES = { SUN: 0, SUN_POINTING: 0, NADIR: 1, PAYLOAD: 1, NADIR_PAYLOAD: 1, GS: 2, GROUND: 2, GROUND_STATION: 2, SAFE: 3, ECLIPSE: 3, SAFE_ECLIPSE: 3, EOL: 4, END_OF_LIFE: 4 };

function num(v) { const x = Number(v); return Number.isFinite(x) ? x : undefined; }

function parseCSV(line) {
  const f = line.trim().split(',').map((s) => s.trim());
  const kind = (f[0] || '').toUpperCase();
  if (kind === 'TLM') {
    const k = ['seq', 'mode', 'vbat', 'ibat', 'vbus', 'temp', 'ldr', 'gx', 'gy', 'gz', 'roll', 'pitch', 'yaw', 'wheelRpm', 'wheelPwm', 'sail', 'health', 'sdFreeMB', 'uptime'];
    const o = { type: 'tlm' };
    k.forEach((key, i) => { if (f[i + 1] !== undefined && f[i + 1] !== '') o[key] = f[i + 1]; });
    return o;
  }
  if (kind === 'DET') {
    const o = { type: 'det', seq: f[1], event: f[2], count: f[3], targets: [], image: 1 };
    for (let i = 4; i + 2 <= f.length - 1; i += 3) o.targets.push([num(f[i]), num(f[i + 1]), num(f[i + 2])]);
    return o;
  }
  if (kind === 'RAD') {
    const o = { type: 'rad', seq: f[1], targets: [] };
    for (let i = 2; i + 2 <= f.length - 1; i += 3) o.targets.push([num(f[i]), num(f[i + 1]), num(f[i + 2])]);
    return o;
  }
  if (kind === 'ACK') return { type: 'ack', cmd: f[1], ok: f[2], cmdSeq: f[3] };
  if (kind === 'LOG' || kind === 'MSG') return { type: 'log', msg: f.slice(1).join(',') };
  return null;
}

function normalize(input, source) {
  let o = input;
  let wrapper = {};
  if (typeof o === 'string') {
    const s = o.trim();
    if (!s) return null;
    if (s[0] === '{') { try { o = JSON.parse(s); } catch (_) { return null; } } else { o = parseCSV(s); if (!o) return { type: 'log', msg: s, ts: Date.now(), source }; }
  }
  if (!o || typeof o !== 'object') return null;
  // gateway envelope: {"rssi":-90,"snr":8,"raw":"TLM,..."} or {"rssi":..,"pkt":{...}}
  if (o.raw !== undefined || o.pkt !== undefined) {
    wrapper = { rssi: o.rssi, snr: o.snr, freqErr: o.fe };
    const inner = o.pkt !== undefined ? o.pkt : o.raw;
    const n = normalize(inner, source);
    if (!n) return null;
    return Object.assign(n, Object.fromEntries(Object.entries(wrapper).filter(([, v]) => v !== undefined).map(([k, v]) => [k, num(v)])));
  }
  const p = {};
  for (const [k, v] of Object.entries(o)) { const key = ALIASES[k] || k; p[key] = v; }
  p.type = String(p.type || 'tlm').toLowerCase();
  if (p.type === 'telemetry') p.type = 'tlm';
  if (p.type === 'detection' || p.type === 'alert') p.type = 'det';
  if (p.type === 'radar') p.type = 'rad';
  if (typeof p.mode === 'string' && !/^\d+$/.test(p.mode)) p.mode = MODE_NAMES[p.mode.toUpperCase()] ?? 0;
  const numeric = ['seq', 'uptime', 'mode', 'vbat', 'ibat', 'vbus', 'power', 'temp', 'ldr', 'gx', 'gy', 'gz', 'ax', 'ay', 'az', 'roll', 'pitch', 'yaw', 'wheelRpm', 'wheelPwm', 'sail', 'sdFreeMB', 'health', 'events', 'count', 'image', 'ok', 'cmdSeq', 'rssi', 'snr', 'freqErr'];
  for (const k of numeric) if (p[k] !== undefined) { const x = num(p[k]); if (x === undefined) delete p[k]; else p[k] = x; }
  if (p.vbat !== undefined && p.vbat > 100) p.vbat = p.vbat / 1000;   // mV → V
  if (p.vbus !== undefined && p.vbus > 100) p.vbus = p.vbus / 1000;
  if (p.power === undefined && p.vbus !== undefined && p.ibat !== undefined) p.power = +(p.vbus * p.ibat).toFixed(1);
  if (Array.isArray(p.targets)) {
    p.targets = p.targets.map((t) => Array.isArray(t) ? { x: num(t[0]) || 0, y: num(t[1]) || 0, v: num(t[2]) || 0 } : { x: num(t.x) || 0, y: num(t.y) || 0, v: num(t.v ?? t.speed) || 0 }).slice(0, 3);
    if (p.count === undefined) p.count = p.targets.length;
  }
  if (p.type === 'det' && !p.event) p.event = 'E' + (p.seq ?? Date.now());
  if (p.event !== undefined) p.event = String(p.event).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'E' + Date.now();
  p.sim = !!p.sim || source === 'sim';
  p.source = source || 'http';
  p.ts = num(p.ts) && p.ts > 1e12 ? p.ts : Date.now();
  return p;
}

function ingest(raw, source) {
  const p = normalize(raw, source);
  if (!p) { state.rx.bad++; return null; }
  state.rx.total++;
  if (p.sim) state.rx.sim++; else { state.rx.real++; state.lastRealPacketAt = p.ts; }
  if (!p.sim && state.settings.sim && state.settings.autoSimOff) {
    state.settings.sim = false; saveMeta();
    broadcast('settings', state.settings);
    broadcast('notice', { level: 'info', msg: 'Real packet received — simulator switched off automatically.' });
  }
  state.packets.push(p);
  if (state.packets.length > MAX_PACKETS) state.packets.splice(0, state.packets.length - MAX_PACKETS);
  if (p.type === 'tlm') state.latest = p;
  if (p.type === 'det') {
    state.detections.push(p);
    if (state.detections.length > MAX_DETECTIONS) state.detections.shift();
  }
  if (p.type === 'ack') {
    const c = [...state.commands].reverse().find((x) => (p.cmdSeq !== undefined ? x.seq === p.cmdSeq : x.cmd === String(p.cmd).toUpperCase()) && x.status !== 'acked');
    if (c) { c.status = p.ok === 0 ? 'rejected' : 'acked'; c.ackTs = p.ts; saveMeta(); broadcast('command', c); }
  }
  fs.appendFile(LOG_FILE, JSON.stringify(p) + '\n', () => {});
  broadcast('packet', p);
  if (!p.sim) sim.onRealPacket();
  return p;
}

/* ------------------------------------------------------------------ commands */
const COMMANDS = {
  PING: { arg: false }, MODE: { arg: true }, CAPTURE: { arg: false }, WHEEL: { arg: true }, WHEEL_STOP: { arg: false },
  SAIL_ARM: { arg: false }, SAIL_DEPLOY: { arg: false }, SAIL_DISARM: { arg: false }, RADAR: { arg: true }, TLM_RATE: { arg: true },
  REBOOT: { arg: false }, SD_DUMP: { arg: false }, ZERO_ATT: { arg: false },
  POWERTEST: { arg: false }, BASELINE: { arg: false }, OPTIMIZED: { arg: false }, CYCLE: { arg: false }, SCAN: { arg: false },
  SERVO: { arg: true }, SERVO_TIME: { arg: true }, SPIN: { arg: true },
};
function queueCommand(cmd, arg, by) {
  cmd = String(cmd || '').toUpperCase().replace(/\s+/g, '_');
  if (!COMMANDS[cmd]) throw new Error('Unknown command ' + cmd);
  if (cmd === 'MODE') { const m = typeof arg === 'string' && !/^\d+$/.test(arg) ? MODE_NAMES[arg.toUpperCase()] : num(arg); if (m === undefined || m < 0 || m > 4) throw new Error('MODE needs 0-4'); arg = m; }
  if (cmd === 'WHEEL') { const w = num(arg); if (w === undefined || w < -100 || w > 100) throw new Error('WHEEL needs -100..100 (% PWM)'); arg = Math.round(w); }
  if (cmd === 'RADAR') { arg = String(arg).toUpperCase() === 'OFF' || arg === 0 || arg === '0' ? 0 : 1; }
  if (cmd === 'SERVO') { const d = num(arg); if (d === undefined || d < -1080 || d > 1080) throw new Error('SERVO needs -1080..1080 degrees'); arg = Math.round(d); }
  if (cmd === 'SERVO_TIME') { const t = num(arg); if (!t || t < 100 || t > 5000) throw new Error('SERVO_TIME needs 100..5000 ms'); arg = Math.round(t); }
  if (cmd === 'SPIN') { const t = num(arg); if (!t || t < 0.5 || t > 20) throw new Error('SPIN needs 0.5..20 seconds'); arg = t; }
  if (cmd === 'TLM_RATE') { const r = num(arg); if (!r || r < 1 || r > 60) throw new Error('TLM_RATE needs 1..60 s'); arg = r; }
  if (cmd === 'SAIL_DEPLOY') {
    const armed = [...state.commands].reverse().find((c) => c.cmd === 'SAIL_ARM' || c.cmd === 'SAIL_DISARM');
    if (!armed || armed.cmd !== 'SAIL_ARM' || Date.now() - armed.ts > 120000) throw new Error('Send SAIL_ARM within the last 2 minutes before SAIL_DEPLOY');
  }
  // command numbers must always go up: the satellite rejects a number it has already seen (replay protection),
  // so they are based on the clock and never reset, even after "Clear all stored data" or a server restart
  function nextSeq() { state.cmdSeq = Math.max(state.cmdSeq + 1, Math.floor(Date.now() / 1000) - 1735689600); return state.cmdSeq; }
  const c = { id: crypto.randomBytes(5).toString('hex'), seq: nextSeq(), cmd, arg: COMMANDS[cmd].arg ? arg : undefined, status: 'queued', ts: Date.now(), by: by || 'operator' };
  c.wire = `CMD,${c.seq},${c.cmd}${c.arg !== undefined ? ',' + c.arg : ''}`;
  state.commands.push(c);
  if (state.commands.length > MAX_COMMANDS) state.commands.shift();
  saveMeta();
  broadcast('command', c);
  sim.onCommand(c);
  return c;
}

/* ------------------------------------------------------------------ simulator */
// Produces physically-plausible packets for demos. Every simulated packet carries sim:true and is labelled in the UI.
const sim = (() => {
  const s = {
    seq: 0, ev: 0, t0: Date.now(), last: Date.now(), soc: 0.82, temp: 24, yaw: 0, yawRate: 0, roll: 0, pitch: 0,
    wheelRpm: 0, wheelPwm: 0, manualWheelUntil: 0, modeOverride: null, modeOverrideUntil: 0, sail: 0, sailArmed: false,
    radarOn: true, targets: [], lastDet: 0, tlmEvery: 2000, lastTlm: 0, lastRad: 0, sd: 15200, pendingAcks: [], dead: false,
  };
  function orbitPhase() { return (((Date.now() - s.t0) / 1000) * state.settings.timeScale) % 5400; } // 90-minute orbit
  function scheduledMode() { const ph = orbitPhase() / 60; return ph < 40 ? 0 : ph < 65 ? 1 : ph < 75 ? 2 : 3; }
  function mode() {
    if (s.sail) return 4;
    if (s.modeOverride !== null && Date.now() < s.modeOverrideUntil) return s.modeOverride;
    s.modeOverride = null; return scheduledMode();
  }
  function lipoV(soc) { // simple LiPo OCV curve
    const pts = [[0, 3.30], [0.05, 3.55], [0.1, 3.65], [0.2, 3.72], [0.4, 3.80], [0.6, 3.88], [0.8, 4.00], [0.9, 4.08], [1, 4.18]];
    for (let i = 1; i < pts.length; i++) if (soc <= pts[i][0]) { const [a, va] = pts[i - 1], [b, vb] = pts[i]; return va + (vb - va) * (soc - a) / (b - a); }
    return 4.18;
  }
  const rnd = (a, b) => a + Math.random() * (b - a);
  const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 0.8;

  function step() {
    if (!state.settings.sim) return;
    const now = Date.now(); const dt = Math.min((now - s.last) / 1000, 2); s.last = now;
    const m = mode(); const sun = m !== 3 && orbitPhase() / 60 < 75;
    // ---- ADCS: single-axis reaction wheel, PD controller on yaw (body z)
    const target = m === 1 ? 90 : m === 2 ? 180 : 0;
    let err = ((target - s.yaw + 540) % 360) - 180;
    let cmdPwm;
    if (now < s.manualWheelUntil) cmdPwm = s.wheelPwm;
    else if (m === 3 || m === 4) cmdPwm = 0;
    else cmdPwm = Math.max(-100, Math.min(100, -(0.9 * err - 1.5 * s.yawRate)));
    s.wheelPwm = s.wheelPwm + (cmdPwm - s.wheelPwm) * Math.min(1, dt * 2);
    const prevRpm = s.wheelRpm;
    s.wheelRpm += ((s.wheelPwm * 85) - s.wheelRpm) * Math.min(1, dt * 0.8); // ~8500 rpm @100%
    const dRpm = s.wheelRpm - prevRpm;
    s.yawRate += (-dRpm * 0.0016) - s.yawRate * 0.01 * dt + gauss() * 0.03; // momentum exchange + bearing friction
    s.yaw = (s.yaw + s.yawRate * dt + 360) % 360;
    s.roll = s.roll * 0.97 + gauss() * 0.4; s.pitch = s.pitch * 0.97 + gauss() * 0.4;
    // ---- EPS
    const loads = 115 + (m === 1 && s.radarOn ? 95 : 0) + (m === 1 ? 70 : 0) + (m === 2 ? 45 : 0) + Math.abs(s.wheelPwm) * 2.2 + (m === 3 ? -45 : 0) + rnd(-6, 6);
    const solar = sun && m !== 3 ? (m === 0 ? 260 : 150) * (0.85 + 0.15 * Math.cos(s.yaw * Math.PI / 180 / 2)) : 0;
    const ibat = loads - solar; // + discharge, − charge
    s.soc = Math.max(0.03, Math.min(1, s.soc - (ibat / 1500) * (dt * state.settings.timeScale / 3600)));
    const vbat = lipoV(s.soc) - ibat * 0.00012;
    // ---- thermal
    s.temp += ((sun ? 31 : 14) - s.temp) * dt * state.settings.timeScale / 1800 + gauss() * 0.02;
    // ---- radar (HLK-LD2450: up to 3 targets, x ±, y forward, mm; speed cm/s)
    if (m === 1 && s.radarOn) {
      if (s.targets.length < 3 && Math.random() < 0.05) s.targets.push({ x: rnd(-1700, 1700), y: rnd(2500, 5800), vx: rnd(-450, 450), vy: rnd(-700, 200), life: rnd(8, 25) });
      for (const t of s.targets) { t.x += t.vx * dt; t.y += t.vy * dt; t.life -= dt; if (Math.random() < 0.05) { t.vx += rnd(-120, 120); t.vy += rnd(-120, 120); } }
      s.targets = s.targets.filter((t) => t.life > 0 && t.y > 200 && t.y < 6000 && Math.abs(t.x) < t.y * Math.tan(Math.PI / 3));
    } else s.targets = [];
    const tg = s.targets.map((t) => [Math.round(t.x), Math.round(t.y), Math.round(-Math.hypot(t.vx, t.vy) / 10 * Math.sign(t.vy || 1))]);
    if (tg.length && now - s.lastRad > 1000) { s.lastRad = now; ingest({ t: 'rad', n: ++s.seq, tg, sim: 1 }, 'sim'); }
    if (tg.length && now - s.lastDet > 25000 && tg.some((t) => Math.abs(t[2]) > 15)) {
      s.lastDet = now; s.ev++; s.sd -= 0.1;
      ingest({ t: 'det', n: ++s.seq, e: 'E' + String(s.ev).padStart(4, '0'), k: tg.length, tg, img: 1, sim: 1, rssi: Math.round(rnd(-104, -82)), snr: +rnd(3, 10).toFixed(1) }, 'sim');
    }
    // ---- pending command acks
    for (const a of s.pendingAcks.filter((a) => now >= a.at)) { ingest({ t: 'ack', c: a.cmd, cs: a.seq, ok: a.ok, sim: 1 }, 'sim'); }
    s.pendingAcks = s.pendingAcks.filter((a) => now < a.at);
    // ---- telemetry
    if (now - s.lastTlm >= s.tlmEvery) {
      s.lastTlm = now;
      let health = 0; for (let i = 0; i < HEALTH_BITS.length; i++) health |= 1 << i;
      if (m === 3) health &= ~(1 << 3); // radar powered down in safe mode
      if (!s.radarOn) health &= ~(1 << 3);
      ingest({
        t: 'tlm', n: ++s.seq, ms: now - s.t0, m, vb: +vbat.toFixed(3), ib: Math.round(ibat), vs: +(5.02 + gauss() * 0.02).toFixed(3),
        tc: +s.temp.toFixed(2), ldr: Math.round(sun ? rnd(2600, 3400) : rnd(150, 420)), gx: +(gauss() * 0.6).toFixed(2), gy: +(gauss() * 0.6).toFixed(2), gz: +s.yawRate.toFixed(2),
        r: +s.roll.toFixed(1), p: +s.pitch.toFixed(1), y: +s.yaw.toFixed(1), wr: Math.round(s.wheelRpm), wp: Math.round(s.wheelPwm), sv: s.sail, sd: Math.round(s.sd), f: health, ev: s.ev,
        rssi: Math.round(rnd(-108, -78)), snr: +rnd(2, 11).toFixed(1), sim: 1,
      }, 'sim');
    }
  }
  setInterval(step, 250);

  return {
    onRealPacket() {},
    onCommand(c) {
      if (!state.settings.sim) return;
      setTimeout(() => { c.status = 'sent'; broadcast('command', c); }, 400);
      let ok = 1;
      switch (c.cmd) {
        case 'MODE': if (c.arg === 4) { ok = 0; break; } s.modeOverride = c.arg; s.modeOverrideUntil = Date.now() + 10 * 60 * 1000; break;
        case 'WHEEL': s.wheelPwm = c.arg; s.manualWheelUntil = Date.now() + 20000; break;
        case 'WHEEL_STOP': s.wheelPwm = 0; s.manualWheelUntil = Date.now() + 15000; break;
        case 'CAPTURE': setTimeout(() => { s.ev++; ingest({ t: 'det', n: ++s.seq, e: 'E' + String(s.ev).padStart(4, '0'), k: s.targets.length, tg: s.targets.map((t) => [Math.round(t.x), Math.round(t.y), Math.round(Math.hypot(t.vx, t.vy) / 10)]), img: 1, manual: 1, sim: 1 }, 'sim'); }, 2500); break;
        case 'SAIL_ARM': s.sailArmed = true; break;
        case 'SAIL_DISARM': s.sailArmed = false; break;
        case 'SAIL_DEPLOY': if (!s.sailArmed) ok = 0; else setTimeout(() => { s.sail = 1; }, 1500); break;
        case 'RADAR': s.radarOn = !!c.arg; break;
        case 'TLM_RATE': s.tlmEvery = c.arg * 1000; break;
        case 'ZERO_ATT': s.yaw = 0; s.yawRate = 0; break;
        case 'REBOOT': s.t0 = Date.now(); s.modeOverride = null; s.wheelPwm = 0; break;
      }
      s.pendingAcks.push({ cmd: c.cmd, seq: c.seq, ok, at: Date.now() + 1200 + Math.random() * 1500 });
    },
    reset() { s.sail = 0; s.sailArmed = false; s.soc = 0.82; s.ev = 0; s.t0 = Date.now(); s.modeOverride = null; },
    info() { return { orbitPhaseSec: orbitPhase(), scheduledMode: scheduledMode() }; },
  };
})();

/* ------------------------------------------------------------------ http helpers */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary', '.ico': 'image/x-icon', '.txt': 'text/plain' };

function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, Object.assign({ 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }, headers));
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function keyOf(req, q) { return req.headers['x-api-key'] || q.key || ''; }
function authorized(req, q, needed) { return !needed || keyOf(req, q) === needed; }

function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  if (pathname === '/' || !path.extname(file)) file = path.join(PUBLIC_DIR, 'index.html');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': ext === '.glb' ? 'public, max-age=86400' : 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

function csvExport() {
  const cols = ['ts', 'iso', 'type', 'seq', 'mode', 'vbat', 'ibat', 'vbus', 'power', 'temp', 'ldr', 'gx', 'gy', 'gz', 'roll', 'pitch', 'yaw', 'wheelRpm', 'wheelPwm', 'sail', 'sdFreeMB', 'health', 'event', 'count', 'targets', 'rssi', 'snr', 'sim'];
  const rows = [cols.join(',')];
  for (const p of state.packets) {
    rows.push(cols.map((c) => {
      if (c === 'iso') return new Date(p.ts).toISOString();
      if (c === 'targets') return p.targets ? '"' + p.targets.map((t) => `${t.x}/${t.y}/${t.v}`).join(' ') + '"' : '';
      const v = p[c]; return v === undefined ? '' : typeof v === 'boolean' ? (v ? 1 : 0) : String(v).includes(',') ? `"${v}"` : v;
    }).join(','));
  }
  return rows.join('\n');
}

/* ------------------------------------------------------------------ routes */
const server = http.createServer(async (req, res) => {
  const { pathname, query: q } = url.parse(req.url, true);
  if (req.method === 'OPTIONS') return send(res, 204, '', { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,X-API-Key' });

  try {
    if (pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (pathname === '/api/health') return send(res, 200, { ok: true, uptime: process.uptime(), clients: clients.size });

    if (pathname === '/api/state' && req.method === 'GET') {
      return send(res, 200, {
        serverTime: Date.now(), startedAt: state.startedAt, latest: state.latest, settings: state.settings, rx: state.rx,
        lastRealPacketAt: state.lastRealPacketAt, detections: state.detections.slice(-200), commands: state.commands.slice(-100),
        images: state.images, verifications: state.verifications, sim: sim.info(), auth: { ingest: !!INGEST_KEY, command: !!COMMAND_KEY },
        modes: MODES, healthBits: HEALTH_BITS,
      });
    }
    if (pathname === '/api/history' && req.method === 'GET') {
      const limit = Math.min(parseInt(q.limit || '900', 10) || 900, MAX_PACKETS);
      const types = (q.types || 'tlm').split(',');
      return send(res, 200, state.packets.filter((p) => types.includes('all') || types.includes(p.type)).slice(-limit));
    }
    if (pathname === '/api/export.csv') return send(res, 200, csvExport(), { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="madar1_packets_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv"` });

    if (pathname === '/api/telemetry' && req.method === 'POST') {
      if (!authorized(req, q, INGEST_KEY)) return send(res, 401, { error: 'Bad or missing INGEST key (X-API-Key header)' });
      const body = (await readBody(req)).toString('utf8').trim();
      let items;
      if (body.startsWith('[')) items = JSON.parse(body);
      else if (body.startsWith('{') && !body.includes('\n')) items = [body];
      else items = body.split(/\r?\n/);
      const src = q.source || req.headers['x-source'] || 'http';
      const accepted = items.map((it) => ingest(it, String(src).slice(0, 20))).filter(Boolean).length;
      return send(res, 200, { ok: true, accepted });
    }

    if (pathname === '/api/command' && req.method === 'POST') {
      if (!authorized(req, q, COMMAND_KEY)) return send(res, 401, { error: 'Bad or missing COMMAND key' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      try { return send(res, 200, queueCommand(body.cmd, body.arg, body.by)); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/commands/pending' && req.method === 'GET') {
      // used by the gateway bridge: returns queued commands and marks them as sent
      if (!authorized(req, q, INGEST_KEY)) return send(res, 401, { error: 'Bad or missing INGEST key' });
      const pend = state.commands.filter((c) => c.status === 'queued');
      pend.forEach((c) => { c.status = 'sent'; c.sentTs = Date.now(); c.via = q.via || 'gateway'; broadcast('command', c); });
      if (pend.length) saveMeta();
      return send(res, 200, pend);
    }
    const m1 = pathname.match(/^\/api\/commands\/([a-f0-9]+)\/status$/);
    if (m1 && req.method === 'POST') {
      if (!authorized(req, q, INGEST_KEY) && !authorized(req, q, COMMAND_KEY)) return send(res, 401, { error: 'unauthorized' });
      const c = state.commands.find((x) => x.id === m1[1]);
      if (!c) return send(res, 404, { error: 'no such command' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (['queued', 'sent', 'acked', 'rejected', 'failed'].includes(body.status)) { c.status = body.status; c.via = body.via || c.via; }
      saveMeta(); broadcast('command', c);
      return send(res, 200, c);
    }

    if (pathname === '/api/image' && req.method === 'POST') {
      if (!authorized(req, q, INGEST_KEY)) return send(res, 401, { error: 'Bad or missing INGEST key' });
      const buf = await readBody(req, 4 * 1024 * 1024);
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8; const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      if (!isJpg && !isPng) return send(res, 400, { error: 'Body must be a raw JPEG or PNG' });
      const ev = String(q.event || ('E' + Date.now())).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
      const kind = q.kind === 'ref' ? 'ref' : 'img';
      const file = `${ev}_${kind}_${Date.now()}.${isJpg ? 'jpg' : 'png'}`;
      fs.writeFileSync(path.join(IMG_DIR, file), buf);
      const rec = state.images[ev] || { event: ev };
      rec[kind] = file; rec.ts = Date.now(); rec.bytes = buf.length; rec.source = q.source || 'upload';
      state.images[ev] = rec; saveMeta();
      broadcast('image', rec);
      if (!state.detections.find((d) => d.event === ev) && q.create !== '0') ingest({ t: 'det', e: ev, k: 0, tg: [], img: 1, manual: 1, msg: 'image-only event' }, q.source || 'upload');
      return send(res, 200, { ok: true, ...rec });
    }
    if (pathname.startsWith('/images/')) {
      const f = path.basename(pathname);
      const fp = path.join(IMG_DIR, f);
      if (!fs.existsSync(fp)) return send(res, 404, 'Not found');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' });
      return fs.createReadStream(fp).pipe(res);
    }
    if (pathname === '/api/verify' && req.method === 'POST') {
      if (!authorized(req, q, COMMAND_KEY)) return send(res, 401, { error: 'Bad or missing COMMAND key' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!body.event) return send(res, 400, { error: 'event required' });
      const ev = String(body.event).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
      const r = { event: ev, verdict: String(body.verdict || '').slice(0, 20), score: num(body.score), changed: num(body.changed), blobs: num(body.blobs), agreement: num(body.agreement), ts: Date.now() };
      state.verifications[ev] = r; saveMeta(); broadcast('verify', r);
      return send(res, 200, r);
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      if (!authorized(req, q, COMMAND_KEY)) return send(res, 401, { error: 'Bad or missing COMMAND key' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (typeof body.sim === 'boolean') state.settings.sim = body.sim;
      if (typeof body.autoSimOff === 'boolean') state.settings.autoSimOff = body.autoSimOff;
      if (num(body.timeScale)) state.settings.timeScale = Math.max(1, Math.min(120, num(body.timeScale)));
      saveMeta(); broadcast('settings', state.settings);
      return send(res, 200, state.settings);
    }
    if (pathname === '/api/reset' && req.method === 'POST') {
      if (!authorized(req, q, COMMAND_KEY)) return send(res, 401, { error: 'Bad or missing COMMAND key' });
      state.packets = []; state.detections = []; state.commands = []; state.latest = null; state.images = {}; state.verifications = {};
      state.rx = { total: 0, real: 0, sim: 0, bad: 0 }; sim.reset();
      try { fs.writeFileSync(LOG_FILE, ''); for (const f of fs.readdirSync(IMG_DIR)) fs.unlinkSync(path.join(IMG_DIR, f)); } catch (_) {}
      saveMeta(); broadcast('reset', {});
      return send(res, 200, { ok: true });
    }

    if (pathname.startsWith('/api/')) return send(res, 404, { error: 'unknown endpoint' });
    return serveStatic(req, res, pathname);
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MADAR-1 ground station dashboard on http://0.0.0.0:${PORT}`);
  console.log(`  ingest key: ${INGEST_KEY ? 'set' : 'NOT SET (open)'}   command key: ${COMMAND_KEY ? 'set' : 'NOT SET (open)'}`);
});
