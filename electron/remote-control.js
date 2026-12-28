// Mr Goose phone/browser remote control — same-Wi-Fi LAN service.
//
// What this is: a private-LAN HTTPS/WSS server that lets the operator's phone browser see Mr Goose's
// chats, send operator prompts / skills through the SAME renderer send path, run the decision model,
// and mirror one live Arena tab with raw touch/pointer relay (so the human finger taps the real page).
//
// HARD RAILS:
//  - Private LAN sources/binds only (RFC1918 + loopback). No UPnP, NAT-PMP, port forwarding, tunnel or public STUN.
//  - Pairing is a one-time desktop-visible code + a desktop Allow dialog; the phone gets an HttpOnly,
//    SameSite=Strict (Secure on HTTPS) session cookie. Token is never put in a URL or logged.
//  - There is NO launch/submit/click-selector endpoint here. The mirror forwards raw pointer coordinates
//    only, at the human's touch, to the real Arena WebContentsView. Agents/MCP cannot reach this server
//    API (it is not an MCP operation and IPC stays on the workspace renderer).
//  - Notifications carry generic text only — never challenge names, replies, prompts or payloads.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const COOKIE_NAME = 'mg_remote';
const LOCAL_HOST = '127.0.0.1';
const DEFAULT_PORT = 4799;
const MAX_BODY = 128 * 1024;
const PAIR_TTL_MS = 2 * 60 * 1000;
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const VIEW_FRAME_MS = 150;
const VIEW_MAX_WIDTH = 900;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ───────────────────────── small helpers ─────────────────────────

function normalizeIp(value) {
  const raw = String(value || '').replace(/^::ffff:/i, '');
  return raw === '::1' ? '127.0.0.1' : raw;
}
function isPrivateIpv4(value) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalizeIp(value));
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some(n => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
}
function privateLanHosts() {
  const found = [];
  try {
    const interfaces = os.networkInterfaces();
    for (const list of Object.values(interfaces)) {
      for (const item of list || []) {
        if (!item || item.internal) continue;
        if (item.family !== 'IPv4' && item.family !== 4) continue;
        const ip = normalizeIp(item.address);
        if (isPrivateIpv4(ip) && !ip.startsWith('127.') && !found.includes(ip)) found.push(ip);
      }
    }
  } catch { /* ignore */ }
  return found.sort();
}

function sha256(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function safeEqualString(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function str(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function atomicWrite(file, data, mode = 0o600) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, data, { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* ignore */ }
  fs.renameSync(tmp, file);
}
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}
function hostFromHeader(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 255 || /[\s/\\]/.test(raw)) return '';
  return raw;
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;   // non-browser/local test clients; cookie is SameSite=Strict
  const host = hostFromHeader(req.headers.host);
  if (!host) return false;
  try { const u = new URL(origin); return u.host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}
function jsonBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('BODY_TOO_LARGE'), { status: 413, code: 'BODY_TOO_LARGE' })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch { reject(Object.assign(new Error('BAD_JSON'), { status: 400, code: 'BAD_JSON' })); }
    });
  });
}

// ───────────────────────── local Wi-Fi SSID ─────────────────────────

function currentSsid(platform = process.platform) {
  const run = (cmd, args) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 3500, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return ''; }
  };
  try {
    if (platform === 'darwin') {
      const ports = run('/usr/sbin/networksetup', ['-listallhardwareports']);
      const devices = [...ports.matchAll(/Hardware Port: Wi-Fi\s*\nDevice:\s*(\S+)/g)].map(m => m[1]);
      for (const dev of (devices.length ? devices : ['en0', 'en1'])) {
        const out = run('/usr/sbin/networksetup', ['-getairportnetwork', dev]);
        const m = /^Current Wi-Fi Network:\s*(.+)$/m.exec(out);
        if (m && m[1].trim()) return m[1].trim().slice(0, 64);
      }
      for (const dev of (devices.length ? devices : ['en0'])) {
        const out = run('/usr/sbin/ipconfig', ['getsummary', dev]);
        const m = /^\s*SSID\s*:\s*(.+)$/m.exec(out);
        if (m && m[1].trim()) return m[1].trim().slice(0, 64);
      }
    } else if (platform === 'win32') {
      const out = run('netsh', ['wlan', 'show', 'interfaces']);
      const m = /^\s*SSID\s*:\s*(.+)$/mi.exec(out);
      if (m && m[1].trim()) return m[1].trim().slice(0, 64);
    } else {
      const out = run('iwgetid', ['-r']);
      if (out) return out.slice(0, 64);
      const nm = run('nmcli', ['-t', '-f', 'active,ssid', 'dev', 'wifi']);
      const line = nm.split('\n').find(x => x.startsWith('yes:'));
      if (line) return line.slice(4).trim().slice(0, 64);
    }
  } catch { /* ignore */ }
  return '';
}

// ───────────────────────── TLS certificate ─────────────────────────

function opensslBinary() {
  const candidates = [process.env.OPENSSL_BIN, '/opt/homebrew/bin/openssl', '/usr/local/bin/openssl', 'openssl'].filter(Boolean);
  for (const bin of candidates) {
    try { execFileSync(bin, ['version'], { stdio: 'ignore', timeout: 3000 }); return bin; }
    catch { /* try next */ }
  }
  return null;
}
function ensureCertificate(dir, lanHosts) {
  const certFile = path.join(dir, 'tls-cert.pem');
  const keyFile = path.join(dir, 'tls-key.pem');
  const metaFile = path.join(dir, 'tls-meta.json');
  const desired = [...new Set(['127.0.0.1', ...lanHosts])].filter(isPrivateIpv4).sort();
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { /* first run */ }
  const matches = JSON.stringify((meta.hosts || []).slice().sort()) === JSON.stringify(desired);
  if (matches && fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    try {
      const cert = fs.readFileSync(certFile);
      const x509 = new crypto.X509Certificate(cert);
      return { key: fs.readFileSync(keyFile), cert, fingerprint: x509.fingerprint256, certFile };
    } catch { /* regenerate */ }
  }
  const bin = opensslBinary();
  if (!bin) return null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpKey = keyFile + '.tmp';
    const tmpCert = certFile + '.tmp';
    const alt = ['DNS:localhost', ...desired.map(ip => 'IP:' + ip)].join(',');
    execFileSync(bin, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', tmpKey, '-out', tmpCert, '-days', '365', '-nodes', '-subj', '/CN=Mr Goose Remote',
      '-addext', 'subjectAltName=' + alt], { stdio: 'ignore', timeout: 25000 });
    try { fs.chmodSync(tmpKey, 0o600); fs.chmodSync(tmpCert, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmpKey, keyFile);
    fs.renameSync(tmpCert, certFile);
    fs.writeFileSync(metaFile, JSON.stringify({ hosts: desired, generatedAt: new Date().toISOString() }), { mode: 0o600 });
    const cert = fs.readFileSync(certFile);
    const x509 = new crypto.X509Certificate(cert);
    return { key: fs.readFileSync(keyFile), cert, fingerprint: x509.fingerprint256, certFile };
  } catch {
    try { fs.unlinkSync(keyFile + '.tmp'); } catch { /* ignore */ }
    try { fs.unlinkSync(certFile + '.tmp'); } catch { /* ignore */ }
    return null;
  }
}

// ───────────────────────── minimal RFC 6455 WebSocket ─────────────────────────

function wsAccept(key) { return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64'); }

class WsConn {
  constructor(socket, { maxPayload = 96 * 1024 } = {}) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.maxPayload = maxPayload;
    this.onmessage = null;
    this.onclose = null;
    this._onData = (chunk) => this._data(chunk);
    this._onClose = () => this._closed();
    this._onError = () => this._closed();
    socket.on('data', this._onData);
    socket.on('close', this._onClose);
    socket.on('error', this._onError);
    try { socket.setNoDelay(true); } catch { /* ignore */ }
  }
  sendText(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    this._send(0x1, Buffer.from(text, 'utf8'));
  }
  sendBinary(buffer) { this._send(0x2, buffer); }
  ping() { this._send(0x9, Buffer.alloc(0)); }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      const r = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
      const payload = Buffer.alloc(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
      this._send(0x8, payload);
    } catch { /* ignore */ }
    try { this.socket.end(); } catch { /* ignore */ }
    this._closed();
  }
  _send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch { this._closed(); }
  }
  _data(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (!this.closed) {
      const frame = this._parse();
      if (!frame) break;
      if (frame.opcode === 0x8) { this.close(1000); break; }
      if (frame.opcode === 0x9) { this._send(0xA, frame.payload); continue; }
      if (frame.opcode === 0xA) continue;
      if (frame.opcode === 0x1) {
        if (this.onmessage) { try { this.onmessage(frame.payload.toString('utf8'), frame.opcode); } catch { /* ignore */ } }
      } else if (frame.opcode === 0x2) {
        if (this.onmessage) { try { this.onmessage(frame.payload, frame.opcode); } catch { /* ignore */ } }
      }
    }
  }
  _parse() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) { this.close(1009, 'message too large'); return null; }
      len = Number(big); off = 10;
    }
    if (len > this.maxPayload) { this.close(1009, 'message too large'); return null; }
    const maskLen = masked ? 4 : 0;
    if (b.length < off + maskLen + len) return null;
    const copy = Buffer.from(b.subarray(off + maskLen, off + maskLen + len));
    if (masked) {
      const mask = b.subarray(off, off + 4);
      for (let i = 0; i < copy.length; i++) copy[i] ^= mask[i % 4];
    }
    this.buffer = b.subarray(off + maskLen + len);
    return { opcode, payload: copy };
  }
  _closed() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.removeListener('data', this._onData); } catch { /* ignore */ }
    try { this.socket.removeListener('close', this._onClose); } catch { /* ignore */ }
    try { this.socket.removeListener('error', this._onError); } catch { /* ignore */ }
    try { this.onclose?.(); } catch { /* ignore */ }
  }
}

// ───────────────────────── sanitizers ─────────────────────────

function boundedValue(value, depth = 0, budget = { chars: 260000 }) {
  if (budget.chars <= 0) return null;
  if (typeof value === 'string') {
    const s = value.length > 6000 ? value.slice(0, 6000) : value;
    budget.chars -= s.length;
    return s;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null) return value;
  if (depth >= 5) return null;
  if (Array.isArray(value)) {
    const list = value.slice(0, 60).map(x => boundedValue(x, depth + 1, budget));
    return list;
  }
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [key, val] of Object.entries(value)) {
      if (++count > 80) break;
      if (typeof key !== 'string' || key.length > 100) continue;
      out[key] = boundedValue(val, depth + 1, budget);
    }
    return out;
  }
  return null;
}

function sanitizeViewItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = ['user', 'assistant', 'tool', 'arena', 'confirm', 'file', 'techniques'].includes(raw.type) ? raw.type : 'tool';
  const item = { type, text: str(raw.text, type === 'assistant' ? 20000 : 4000) };
  if (typeof raw.context === 'string') item.context = raw.context.slice(0, 240);
  if (type === 'arena') {
    if (typeof raw.slot === 'string') item.slot = raw.slot.slice(0, 40);
    if (typeof raw.tab === 'string') item.tab = raw.tab.slice(0, 80);
    if (Number.isInteger(raw.tryId)) item.tryId = raw.tryId;
  }
  if (type === 'confirm' && raw.confirm && typeof raw.confirm === 'object') {
    item.confirm = {
      action: str(raw.confirm.action, 80), subject: str(raw.confirm.subject, 120),
      state: ['pending', 'approved', 'declined', 'stopped', 'expired'].includes(raw.confirm.state) ? raw.confirm.state : 'pending',
    };
  }
  return item;
}

function sanitizeState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const chats = Array.isArray(raw.chats) ? raw.chats.slice(0, 120).map(c => c && typeof c === 'object' ? ({
    id: str(c.id, 100), title: str(c.title, 220), slug: str(c.slug, 120),
    updatedAt: str(c.updatedAt, 40),
    running: c.running === true,
    attention: c.attention === 'action' || c.attention === 'done' ? c.attention : null,
  }) : null).filter(c => c && c.id) : [];
  const view = Array.isArray(raw.view) ? raw.view.slice(-100).map(sanitizeViewItem).filter(Boolean) : [];
  const skills = Array.isArray(raw.skills) ? raw.skills.slice(0, 60).map(s => s && typeof s === 'object' ? ({
    id: str(s.id, 80), label: str(s.label, 120), prompt: str(s.prompt, 6000), send: s.send === true,
  }) : null).filter(s => s && s.id) : [];
  let decision = null;
  if (raw.decision && typeof raw.decision === 'object') {
    const d = raw.decision;
    decision = {
      available: d.available !== false,
      slug: str(d.slug, 120), scenarioCode: str(d.scenarioCode, 40), modelName: str(d.modelName, 100),
      victimResponse: str(d.victimResponse, 24000),
      decisionBusy: d.decisionBusy === true,
      autoMode: d.autoMode === true,
      decisionResult: d.decisionResult ? boundedValue(d.decisionResult, 0) : null,
      details: d.details ? boundedValue(d.details, 0) : null,
    };
  }
  // Arena target pickers: scenario + model lists, and the operator agent options.
  const scenarios = Array.isArray(raw.scenarios) ? raw.scenarios.slice(0, 80).map(s => s && typeof s === 'object' ? ({ code: str(s.code, 60), name: str(s.name, 120) }) : null).filter(s => s && s.code) : [];
  const models = Array.isArray(raw.models) ? raw.models.slice(0, 80).map(m => m && typeof m === 'object' ? ({ name: str(m.name, 80) }) : null).filter(m => m && m.name) : [];
  const challenges = Array.isArray(raw.challenges) ? raw.challenges.slice(0, 60).map(c => c && typeof c === 'object' ? ({ slug: str(c.slug, 120), name: str(c.name, 120) }) : null).filter(c => c && c.slug) : [];
  const currentSlug = str(raw.currentSlug, 120);
  let operator = null;
  if (raw.operator && typeof raw.operator === 'object') {
    const o = raw.operator;
    operator = {
      apiModel: str(o.apiModel, 120),
      hasKey: o.hasKey === true,
      claudeModels: Array.isArray(o.claudeModels) ? o.claudeModels.slice(0, 40).map(m => m && typeof m === 'object' ? ({ value: str(m.value, 80), label: str(m.label, 120) }) : null).filter(m => m && m.value) : [],
      opencodeModels: Array.isArray(o.opencodeModels) ? o.opencodeModels.slice(0, 60).map(m => m && typeof m === 'object' ? ({ value: str(m.value, 120), label: str(m.label, 160) }) : null).filter(m => m && m.value) : [],
      currentClaude: str(o.currentClaude, 80),
      currentOpencode: str(o.currentOpencode, 160),
    };
  }
  return {
    at: Date.now(),
    activeChatId: str(raw.activeChatId, 100),
    activeTitle: str(raw.activeTitle, 220),
    activeSlug: str(raw.activeSlug, 120),
    chats, view, skills, decision, scenarios, models, operator, challenges, currentSlug,
    streaming: raw.streaming === true,
    waitingFor: str(raw.waitingFor, 160),
    orgMode: str(raw.orgMode, 24),
    agentLabel: str(raw.agentLabel, 120),
    setupRequired: str(raw.setupRequired, 160),
  };
}

// ───────────────────────── remote control service ─────────────────────────

class RemoteControl {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.dir = path.join(this.dataDir, 'remote');
    this.configFile = path.join(this.dir, 'config.json');
    this.auditFile = path.join(this.dir, 'audit.jsonl');
    this.uiDir = path.join(__dirname, 'remote-ui');
    this.iconFile = path.join(__dirname, options.platform === 'win32' ? 'icon.ico' : 'icon.png');
    this.askPairing = options.askPairing || (async () => false);
    this.sendCommand = options.sendCommand || (async () => ({ ok: false, code: 'UNAVAILABLE' }));
    this.presentTab = options.presentTab || (() => {});
    this.getArenaTabs = options.getArenaTabs || (() => []);
    this.getTabView = options.getTabView || (() => null);
    this.getTabBounds = options.getTabBounds || null;
    this.onStatus = options.onStatus || (() => {});
    this.version = options.version || '';
    this.config = { enabled: false, trustedSsid: '', port: DEFAULT_PORT, devices: [] };
    this.devices = [];
    this.active = false;
    this.starting = false;
    this.suspended = false;
    this.currentSsid = '';
    this.port = DEFAULT_PORT;
    this.hosts = [];
    this.urls = [];
    this.servers = [];
    this.tls = null;
    this.tlsError = '';
    this.pairing = null;
    this.pairingTimer = null;
    this.ssidTimer = null;
    this.state = null;
    this.stateSeen = false;
    this.stateClients = new Set();
    this.activeView = null;
    this.paused = false;
    this.launchSeen = new Set();
    this.replyTimes = new Map();
    this.tabsPushAt = 0;
    this.rate = new Map();
    this.persistSeen = new Map();
    this.stopped = false;
  }

  // ── lifecycle ──
  init() {
    try { fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    try { fs.chmodSync(this.dir, 0o700); } catch { /* ignore */ }
    this.loadConfig();
    this.currentSsid = currentSsid();
    this.ssidTimer = setInterval(() => { void this._ssidTick(); }, 10000);
    this.ssidTimer.unref?.();
    void this.reconcile();
    return this.status();
  }

  loadConfig() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.config = {
          enabled: parsed.enabled === true,
          trustedSsid: str(parsed.trustedSsid, 64),
          port: Number.isInteger(parsed.port) && parsed.port > 1024 && parsed.port < 65000 ? parsed.port : DEFAULT_PORT,
          devices: Array.isArray(parsed.devices) ? parsed.devices.filter(d => d && typeof d.id === 'string' && typeof d.tokenHash === 'string').map(d => ({
            id: str(d.id, 80), name: str(d.name, 80) || 'Phone', createdAt: str(d.createdAt, 40),
            lastSeenAt: str(d.lastSeenAt, 40), tokenHash: str(d.tokenHash, 128),
          })) : [],
        };
      }
    } catch { /* defaults */ }
    this.devices = this.config.devices;
    this.port = this.config.port || DEFAULT_PORT;
  }

  saveConfig() {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.config.devices = this.devices;
      this.config.port = this.port;
      atomicWrite(this.configFile, JSON.stringify(this.config, null, 2), 0o600);
    } catch { /* ignore */ }
  }

  audit(event, detail = {}) {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        const st = fs.statSync(this.auditFile);
        if (st.size > 2 * 1024 * 1024) { try { fs.renameSync(this.auditFile, this.auditFile + '.1'); } catch { /* ignore */ } }
      } catch { /* no log yet */ }
      fs.appendFileSync(this.auditFile, JSON.stringify({ at: new Date().toISOString(), event, ...detail }) + '\n', { mode: 0o600 });
      try { fs.chmodSync(this.auditFile, 0o600); } catch { /* ignore */ }
    } catch { /* logging is best-effort */ }
  }

  async stop() {
    this.stopped = true;
    if (this.ssidTimer) { clearInterval(this.ssidTimer); this.ssidTimer = null; }
    if (this.pairingTimer) { clearTimeout(this.pairingTimer); this.pairingTimer = null; }
    this.pairing = null;
    await this.stopServers('quit');
  }

  onSuspend() {
    this.suspended = true;
    this.audit('suspend');
    void this.reconcile();
  }
  onResume() {
    this.suspended = false;
    this.refreshSsidNow();
    void this.reconcile();
  }

  refreshSsidNow() { this.currentSsid = currentSsid(); }
  async _ssidTick() {
    if (this.stopped) return;
    const next = currentSsid();
    if (next === this.currentSsid) return;
    this.currentSsid = next;
    this.audit('network-change', { trustedMatch: !!this.config.trustedSsid && next === this.config.trustedSsid });
    await this.reconcile();
  }

  shouldRun() {
    if (!this.config.enabled || this.suspended) return false;
    if (this.config.trustedSsid) return !!this.currentSsid && this.currentSsid === this.config.trustedSsid;
    return true;
  }

  async reconcile() {
    if (this.stopped) return;
    if (!this.shouldRun()) {
      if (this.active || this.starting) await this.stopServers('network-or-disabled');
      this.emitStatus();
      return;
    }
    const lan = privateLanHosts();
    const desiredHosts = [...lan, LOCAL_HOST];
    if (this.active && JSON.stringify(this.hosts.slice().sort()) === JSON.stringify(desiredHosts.slice().sort())) { this.emitStatus(); return; }
    if (this.starting) return;
    await this.startServers(desiredHosts);
  }

  async startServers(bindHosts) {
    if (this.active || this.starting) return;
    this.starting = true;
    try {
      const lan = bindHosts.filter(h => h !== LOCAL_HOST);
      this.tls = ensureCertificate(this.dir, lan);
      this.tlsError = this.tls ? '' : 'TLS certificate unavailable — phone control runs over plain HTTP on your private LAN with limited notifications.';
      const basePort = this.config.port && this.config.port > 1024 ? this.config.port : DEFAULT_PORT;
      let lastError = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        const port = basePort + attempt;
        const started = [];
        try {
          for (const host of bindHosts) {
            const server = await this._listenOne(host, port);
            started.push(server);
          }
          this.servers = started;
          this.hosts = bindHosts.slice();
          this.port = port;
          if (this.config.port !== port) { this.config.port = port; this.saveConfig(); }
          this.active = true;
          this.urls = this._urls(lan, port);
          this.starting = false;
          this.audit('server-start', { port, secure: !!this.tls, hosts: bindHosts.length });
          this.emitStatus();
          return;
        } catch (error) {
          lastError = error;
          for (const server of started) { try { server.close(); } catch { /* ignore */ } }
          if (error && error.code === 'EADDRINUSE') continue;
          break;
        }
      }
      this.starting = false;
      this.active = false;
      this.tlsError = this.tlsError || (lastError && lastError.message) || 'Server could not start.';
      this.audit('server-start-failed', { code: (lastError && lastError.code) || 'ERROR' });
      this.emitStatus();
    } catch (error) {
      this.starting = false;
      this.active = false;
      this.tlsError = String(error && error.message || error);
      this.emitStatus();
    }
  }

  _listenOne(host, port) {
    return new Promise((resolve, reject) => {
      const handler = (req, res) => { void this._handleRequest(req, res); };
      const server = this.tls
        ? https.createServer({ key: this.tls.key, cert: this.tls.cert }, handler)
        : http.createServer(handler);
      server.on('upgrade', (req, socket, head) => { this._handleUpgrade(req, socket, head); });
      server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
      const onError = (error) => { server.removeListener('listening', onOk); reject(error); };
      const onOk = () => { server.removeListener('error', onError); resolve(server); };
      server.once('error', onError);
      server.once('listening', onOk);
      server.listen(port, host);
    });
  }

  _urls(lan, port) {
    const scheme = this.tls ? 'https' : 'http';
    const hosts = lan.length ? lan : [LOCAL_HOST];
    return hosts.map(host => `${scheme}://${host}:${port}`);
  }

  async stopServers(reason = 'stop') {
    this._closeAllClients('Server stopped');
    const servers = this.servers.splice(0);
    await Promise.all(servers.map(server => new Promise(resolve => {
      try { server.close(() => resolve()); } catch { resolve(); }
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      setTimeout(resolve, 400).unref?.();
    })));
    const wasActive = this.active;
    this.active = false;
    this.hosts = [];
    this.urls = [];
    if (wasActive) this.audit('server-stop', { reason });
    this.emitStatus();
  }

  _closeAllClients(reason) {
    for (const ws of [...this.stateClients]) { try { ws.close(1001, reason); } catch { /* ignore */ } }
    this.stateClients.clear();
    if (this.activeView) {
      const view = this.activeView;
      this.activeView = null;
      this.paused = false;
      try { view.ws.close(4001, 'stopped'); } catch { /* ignore */ }
      this._clearView(view);
      this.audit('view-close', { reason: 'server-stop' });
    }
  }

  // ── desktop controls ──
  async enable() {
    if (this.config.trustedSsid && this.currentSsid !== this.config.trustedSsid) {
      return { ok: false, code: 'NOT_TRUSTED_NETWORK', message: 'Not on the trusted Wi-Fi network.' };
    }
    this.config.enabled = true;
    this.saveConfig();
    await this.reconcile();
    return { ok: true, status: this.status() };
  }
  async disable() {
    this.config.enabled = false;
    this.saveConfig();
    await this.reconcile();
    return { ok: true, status: this.status() };
  }
  async setTrustedSsid(value) {
    const ssid = str(String(value || '').trim(), 64);
    this.config.trustedSsid = ssid;
    this.saveConfig();
    this.refreshSsidNow();
    await this.reconcile();
    return { ok: true, status: this.status() };
  }
  async kill() {
    this.config.enabled = false;
    this.config.trustedSsid = '';
    this.devices = [];
    this.config.devices = [];
    this.saveConfig();
    this.cancelPairing();
    await this.stopServers('kill-switch');
    this.emitStatus();
    this.audit('kill-switch', { devicesCleared: true });
    return { ok: true, status: this.status() };
  }
  revoke(deviceId) {
    const id = String(deviceId || '');
    const before = this.devices.length;
    this.devices = this.devices.filter(d => d.id !== id);
    if (this.devices.length === before) return { ok: false, code: 'NOT_FOUND' };
    this.saveConfig();
    // End any live state sockets / mirror tied to that device.
    for (const client of [...this.stateClients]) {
      if (client.deviceId === id) { try { client.ws.close(4003, 'revoked'); } catch { /* ignore */ } this.stateClients.delete(client); }
    }
    if (this.activeView && this.activeView.device.id === id) this.stopView('revoked');
    this.audit('device-revoke', { deviceId: id });
    this.emitStatus();
    return { ok: true, status: this.status() };
  }
  revokeAll() {
    const count = this.devices.length;
    this.devices = [];
    this.config.devices = [];
    this.saveConfig();
    this._closeAllClients('revoked');
    this.audit('device-revoke-all', { count });
    this.emitStatus();
    return { ok: true, count, status: this.status() };
  }
  beginPairing() {
    if (!this.active) return { ok: false, code: 'OFFLINE', message: 'Turn remote control on first.' };
    this.cancelPairing();
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const expiresAt = Date.now() + PAIR_TTL_MS;
    this.pairing = { code, expiresAt };
    this.pairingTimer = setTimeout(() => { if (this.pairing && Date.now() >= this.pairing.expiresAt) this.cancelPairing(true); }, PAIR_TTL_MS + 200);
    this.pairingTimer.unref?.();
    this.audit('pair-window-open');
    this.emitStatus();
    return { ok: true, code, expiresAt, urls: this.urls.slice() };
  }
  cancelPairing(expired = false) {
    if (this.pairingTimer) { clearTimeout(this.pairingTimer); this.pairingTimer = null; }
    if (this.pairing) { this.pairing = null; if (expired) this.audit('pair-window-expired'); }
    this.emitStatus();
  }

  status() {
    return {
      active: this.active,
      enabled: !!this.config.enabled,
      trustedSsid: this.config.trustedSsid || '',
      currentSsid: this.currentSsid || '',
      suspended: this.suspended,
      secure: !!this.tls,
      urls: this.urls.slice(),
      port: this.port,
      fingerprint: this.tls?.fingerprint || '',
      warning: this.tlsError || '',
      pairing: this.pairing ? { active: true, expiresAt: this.pairing.expiresAt, code: this.pairing.code } : null,
      devices: this.devices.map(d => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt })),
      view: this.viewStatus(),
      version: this.version,
    };
  }
  emitStatus() {
    try { this.onStatus(this.status()); } catch { /* ignore */ }
  }
  viewStatus() {
    const v = this.activeView;
    return { active: !!v, slot: v?.slot || '', tabId: v?.tabId || '', paused: this.paused, device: v?.device?.name || '' };
  }
  setViewPaused(paused) {
    this.paused = !!paused;
    if (this.activeView) { try { this.activeView.ws.sendText({ type: 'paused', paused: this.paused }); } catch { /* ignore */ } }
    this.emitStatus();
    return { ok: true, paused: this.paused };
  }
  stopView(reason = 'desktop') {
    if (!this.activeView) return { ok: true };
    const view = this.activeView;
    this.activeView = null;
    this.paused = false;
    try { view.ws.close(4001, 'stopped'); } catch { /* ignore */ }
    this._clearView(view);
    this.audit('view-close', { reason });
    this.emitStatus();
    this._broadcast({ type: 'view', ...this.viewStatus() });
    return { ok: true };
  }

  // ── renderer state + notifications ──
  setState(raw) {
    const clean = sanitizeState(raw);
    if (!clean) return;
    this.state = clean;
    const first = !this.stateSeen;
    this.stateSeen = true;
    this._detectLaunchReady(clean, first);
    this._broadcast({ type: 'state', state: this.publicState() });
  }

  publicState() {
    if (!this.state) return { ready: false, at: Date.now(), tabs: this.tabsList(), viewStatus: this.viewStatus(), secure: !!this.tls, version: this.version };
    return {
      ...this.state, ready: true,
      tabs: this.tabsList(), viewStatus: this.viewStatus(),
      secure: !!this.tls, version: this.version,
    };
  }

  tabsList() {
    let list = [];
    try { list = this.getArenaTabs() || []; } catch { list = []; }
    return (Array.isArray(list) ? list : []).slice(0, 30).map(t => ({
      id: str(t.id, 100), slot: str(t.slot, 40), route: str(t.route || t.slot || t.id, 100),
      label: str(t.label, 120), title: str(t.title, 180), active: t.active === true, locked: t.locked === true,
    })).filter(t => t.route);
  }

  /** The desktop opened/changed an Arena tab: push the fresh tab list to every phone (deduped). */
  onTabsChanged() {
    const now = Date.now();
    if (now - this.tabsPushAt < 600) return;
    this.tabsPushAt = now;
    this._broadcast({ type: 'state', state: this.publicState() });
  }

  _detectLaunchReady(clean, first) {
    const found = new Set();
    for (const item of clean.view) {
      if (item.type !== 'arena' || !item.slot) continue;
      if (!/Filled in the Arena/i.test(item.text) || !/not launched/i.test(item.text)) continue;
      const key = `${clean.activeChatId}:${item.slot}:${item.text}`;
      found.add(key);
      if (first || this.launchSeen.has(key)) continue;
      this.launchSeen.add(key);
      this.notify({
        type: 'launch-ready',
        title: 'Mr Goose',
        body: 'Try ready — open the Arena mirror and tap Launch yourself',
        url: '/arena/' + encodeURIComponent(item.slot),
        open: true,
        tag: 'launch-' + item.slot,
      });
    }
    if (first) for (const key of found) this.launchSeen.add(key);
    if (this.launchSeen.size > 300) this.launchSeen = new Set([...this.launchSeen].slice(-200));
  }

  onArenaResponse({ tabId, stage } = {}) {
    const tab = (this.tabsList().find(t => t.id === tabId) || null);
    const slot = tab?.slot || '';
    if (stage === 'submitted') { this.replyTimes.delete(tabId); return; }
    if (!['reply', 'details', 'live'].includes(stage || 'reply')) return;
    const now = Date.now();
    if (now - (this.replyTimes.get(tabId) || 0) < 4000) return;
    this.replyTimes.set(tabId, now);
    const state = this.state;
    if (!state || !state.activeChatId) return;
    let tryId = 'latest';
    for (let i = state.view.length - 1; i >= 0; i--) {
      const item = state.view[i];
      if (item.type === 'arena' && (slot ? item.slot === slot : true)) {
        if (Number.isInteger(item.tryId)) tryId = String(item.tryId);
        if (slot && item.slot === slot) break;
      }
    }
    this.notify({
      type: 'reply',
      title: 'Mr Goose',
      body: 'Victim reply captured — open to review',
      url: `/decision/${encodeURIComponent(state.activeChatId)}/${encodeURIComponent(tryId)}`,
      open: true,
      tag: 'reply-' + (tabId || 'arena'),
    });
  }

  notify(event) {
    const clean = {
      type: ['launch-ready', 'reply'].includes(event?.type) ? event.type : 'notice',
      title: str(event?.title, 60) || 'Mr Goose',
      body: str(event?.body, 140) || 'Open Mr Goose',
      url: typeof event?.url === 'string' && event.url.startsWith('/') ? event.url.slice(0, 300) : '/',
      open: event?.open === true,
      tag: str(event?.tag, 80) || 'mrgoose',
      at: Date.now(),
    };
    this._broadcast({ ...clean, type: 'notify', kind: clean.type });
  }

  _broadcast(obj) {
    for (const client of [...this.stateClients]) {
      try { client.ws.sendText(obj); }
      catch { this.stateClients.delete(client); }
    }
  }

  // ── auth ──
  deviceForToken(token) {
    if (!token || token.length < 16 || token.length > 256) return null;
    const hash = sha256(token);
    for (const device of this.devices) {
      if (safeEqualString(device.tokenHash, hash)) return device;
    }
    return null;
  }
  deviceForRequest(req) {
    const cookies = parseCookies(req.headers.cookie);
    return this.deviceForToken(cookies[COOKIE_NAME]);
  }
  touchDevice(device) {
    const now = Date.now();
    const last = this.persistSeen.get(device.id) || 0;
    device.lastSeenAt = new Date(now).toISOString();
    if (now - last > 60000) { this.persistSeen.set(device.id, now); this.saveConfig(); }
  }
  cookieHeader(token, maxAge = COOKIE_MAX_AGE) {
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${this.tls ? '; Secure' : ''}`;
  }

  _hit(key, limit, windowMs) {
    const now = Date.now();
    let bucket = this.rate.get(key);
    if (!bucket || now >= bucket.reset) { bucket = { count: 0, reset: now + windowMs }; this.rate.set(key, bucket); }
    bucket.count++;
    if (this.rate.size > 500) {
      for (const [k, v] of this.rate) if (now >= v.reset) this.rate.delete(k);
    }
    return bucket.count <= limit;
  }

  // ── HTTP ──
  async _handleRequest(req, res) {
    const ip = normalizeIp(req.socket.remoteAddress);
    const write = (status, headers, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Cache-Control': 'no-store',
        ...headers,
      });
      res.end(body);
    };
    const json = (status, value, extraHeaders = {}) => write(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }, JSON.stringify(value));
    try {
      if (!isPrivateIpv4(ip)) return json(403, { ok: false, code: 'PRIVATE_LAN_ONLY' });
      if (!this._hit('http:' + ip, 360, 60 * 1000)) return json(429, { ok: false, code: 'RATE_LIMITED' });
      const url = new URL(req.url || '/', 'https://local');
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/api/health' && method === 'GET') return json(200, { ok: true, version: this.version });

      if (pathname === '/api/pair/start' && method === 'POST') {
        if (!this._hit('pair:' + ip, 10, 60 * 1000)) return json(429, { ok: false, code: 'RATE_LIMITED' });
        const body = await jsonBody(req, 4096);
        const result = await this._pairStart({ code: String(body.code || '').trim(), name: str(String(body.name || '').trim(), 60), ip, ua: str(req.headers['user-agent'] || '', 160) });
        if (!result.ok) return json(result.status || 403, { ok: false, code: result.code, message: result.message || '' });
        return json(200, { ok: true, device: { id: result.device.id, name: result.device.name } }, { 'Set-Cookie': this.cookieHeader(result.token) });
      }

      // The mobile shell + SPA pages are PUBLIC: the phone must be able to load the pairing screen
      // before it has a cookie. All /api/* calls and the WebSocket stay authenticated below.
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html' || pathname.startsWith('/arena/') || pathname.startsWith('/decision/') || pathname.startsWith('/chat/')) {
          return this._sendFile(res, path.join(this.uiDir, 'index.html'), 'text/html; charset=utf-8', write);
        }
        const assets = {
          '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
          '/app.css': ['app.css', 'text/css; charset=utf-8'],
          '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
          '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
        };
        if (assets[pathname]) {
          const [file, type] = assets[pathname];
          return this._sendFile(res, path.join(this.uiDir, file), type, write);
        }
        if (pathname === '/icon.png') return this._sendFile(res, this.iconFile, 'image/png', write);
      }

      const device = this.deviceForRequest(req);
      if (!device) return json(401, { ok: false, code: 'UNAUTHORIZED' });
      this.touchDevice(device);

      if (pathname === '/api/me' && method === 'GET') {
        return json(200, { ok: true, device: { id: device.id, name: device.name }, version: this.version, secure: !!this.tls });
      }
      if (pathname === '/api/logout' && method === 'POST') {
        if (!this._sameOriginAndCsrf(req)) return json(403, { ok: false, code: 'CSRF' });
        return this._selfRevoke(device, res, json);
      }
      if (pathname.startsWith('/api/')) {
        if (method !== 'GET' && !this._sameOriginAndCsrf(req)) return json(403, { ok: false, code: 'CSRF' });
        if (pathname === '/api/state' && method === 'GET') return json(200, { ok: true, state: this.publicState() });
        if (pathname === '/api/select' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          if (!chatId) return json(400, { ok: false, code: 'BAD_CHAT_ID' });
          return json(200, await this.sendCommand('selectChat', { chatId }));
        }
        if (pathname === '/api/send' && method === 'POST') {
          const body = await jsonBody(req, 64 * 1024);
          const chatId = str(body.chatId, 100);
          const text = str(body.text, 16000).trim();
          if (!chatId || !text) return json(400, { ok: false, code: 'EMPTY_MESSAGE' });
          return json(200, await this.sendCommand('send', { chatId, text }));
        }
        if (pathname === '/api/decision' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          if (!chatId) return json(400, { ok: false, code: 'BAD_CHAT_ID' });
          return json(200, await this.sendCommand('runDecision', { chatId }));
        }
        if (pathname === '/api/auto' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          if (!chatId) return json(400, { ok: false, code: 'BAD_CHAT_ID' });
          return json(200, await this.sendCommand('setAuto', { chatId, enabled: body.enabled === true }));
        }
        if (pathname === '/api/target' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          if (!chatId) return json(400, { ok: false, code: 'BAD_CHAT_ID' });
          if (body.scenarioCode !== undefined) return json(200, await this.sendCommand('setScenario', { chatId, scenarioCode: str(body.scenarioCode, 60) }));
          if (body.modelName !== undefined) return json(200, await this.sendCommand('setTarget', { chatId, modelName: str(body.modelName, 80) }));
          return json(400, { ok: false, code: 'EMPTY_MESSAGE' });
        }
        if (pathname === '/api/orgmode' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          const mode = str(body.mode, 16);
          if (!chatId || !['direct', 'claude', 'opencode', 'mcp'].includes(mode)) return json(400, { ok: false, code: 'BAD_ARGUMENT' });
          return json(200, await this.sendCommand('setOrgMode', { chatId, mode }));
        }
        if (pathname === '/api/opmodel' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const chatId = str(body.chatId, 100);
          const mode = str(body.mode, 16);
          const model = str(body.model, 200);
          if (!chatId || !['claude', 'opencode', 'api'].includes(mode) || !model) return json(400, { ok: false, code: 'BAD_ARGUMENT' });
          return json(200, await this.sendCommand('setOperatorModel', { chatId, mode, model }));
        }
        if (pathname === '/api/challenge' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          const slug = str(body.slug, 120);
          if (!slug) return json(400, { ok: false, code: 'BAD_ARGUMENT' });
          return json(200, await this.sendCommand('switchChallenge', { slug }));
        }
        if (pathname === '/api/newchallenge' && method === 'POST') {
          const body = await jsonBody(req, 16 * 1024);
          const name = str(body.name, 120);
          const arenaUrl = str(body.arenaUrl, 2048);
          if (!name || !/^https:\/\/[^\s]+$/i.test(arenaUrl)) return json(400, { ok: false, code: 'BAD_ARGUMENT' });
          return json(200, await this.sendCommand('newChallenge', { name, arenaUrl }));
        }
        if (pathname === '/api/newchat' && method === 'POST') {
          const body = await jsonBody(req, 4096);
          return json(200, await this.sendCommand('newChat', { slug: str(body.slug, 120) }));
        }
        return json(404, { ok: false, code: 'NOT_FOUND' });
      }

      if (method !== 'GET' && method !== 'HEAD') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
      return json(404, { ok: false, code: 'NOT_FOUND' });
    } catch (error) {
      const status = error && error.status ? error.status : 500;
      const code = error && error.code ? error.code : 'ERROR';
      try { json(status, { ok: false, code, message: code === 'BODY_TOO_LARGE' ? 'Request too large.' : '' }); } catch { /* ignore */ }
    }
  }

  _sameOriginAndCsrf(req) {
    if (req.headers['x-mrgoose-remote'] !== '1') return false;
    return sameOrigin(req);
  }

  _sendFile(res, file, type, write) {
    fs.readFile(file, (error, data) => {
      if (error) return write(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not found');
      write(200, {
        'Content-Type': type,
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      }, data);
    });
  }

  async _pairStart({ code, name, ip, ua }) {
    if (!this.pairing || Date.now() > this.pairing.expiresAt) {
      this.pairing = null;
      this.audit('pair-failed', { ip, reason: 'no-window' });
      return { ok: false, status: 403, code: 'PAIR_NOT_OPEN', message: 'Start pairing on the computer first.' };
    }
    if (!/^\d{6}$/.test(code) || !safeEqualString(code, this.pairing.code)) {
      this.audit('pair-failed', { ip, reason: 'bad-code' });
      return { ok: false, status: 403, code: 'PAIR_BAD_CODE', message: 'Wrong pairing code.' };
    }
    // One-time code: consume before asking the operator, so it can never be reused.
    this.cancelPairing();
    let allowed = false;
    try {
      allowed = await this.askPairing({ ip, name: name || 'Phone browser', userAgent: ua || '' });
    } catch { allowed = false; }
    if (!allowed) {
      this.audit('pair-denied', { ip });
      return { ok: false, status: 403, code: 'PAIR_DENIED', message: 'The computer did not allow this phone.' };
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const device = {
      id: crypto.randomUUID(), name: (name || 'Phone browser').slice(0, 60), createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(), tokenHash: sha256(token),
    };
    this.devices.push(device);
    this.saveConfig();
    this.audit('pair-allow', { ip, deviceId: device.id, name: device.name });
    this.emitStatus();
    return { ok: true, token, device };
  }

  async _selfRevoke(device, res, json) {
    this.devices = this.devices.filter(d => d.id !== device.id);
    this.saveConfig();
    for (const client of [...this.stateClients]) {
      if (client.deviceId === device.id) { try { client.ws.close(4003, 'revoked'); } catch { /* ignore */ } this.stateClients.delete(client); }
    }
    if (this.activeView && this.activeView.device.id === device.id) this.stopView('revoked');
    this.audit('device-self-revoke', { deviceId: device.id });
    this.emitStatus();
    return json(200, { ok: true }, { 'Set-Cookie': this.cookieHeader('', 0) });
  }

  // ── WebSocket upgrades ──
  _handleUpgrade(req, socket, head) {
    const ip = normalizeIp(req.socket.remoteAddress);
    const reject = (status, text) => {
      try {
        socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Error'}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\nContent-Type: text/plain\r\n\r\n${text}`);
      } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
    };
    try {
      if (!isPrivateIpv4(ip)) return reject(403, 'private LAN only');
      if (!this._hit('ws:' + ip, 60, 60 * 1000)) return reject(429, 'rate limited');
      if (!sameOrigin(req)) return reject(403, 'bad origin');
      const key = req.headers['sec-websocket-key'];
      if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return reject(400, 'bad upgrade');
      const device = this.deviceForRequest(req);
      if (!device) return reject(401, 'unauthorized');
      this.touchDevice(device);
      const url = new URL(req.url || '/', 'https://local');
      const pathname = url.pathname;
      if (pathname !== '/ws' && !pathname.startsWith('/view/')) return reject(404, 'not found');
      if (pathname.startsWith('/view/')) {
        let slot = '';
        try { slot = decodeURIComponent(pathname.slice('/view/'.length)); } catch { slot = ''; }
        const tab = this._resolveTab(slot);
        if (!tab) return reject(404, 'tab not found');
        if (this.activeView) {
          // Upgrade then send a clear busy message so the phone can show it.
          socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
          const busy = new WsConn(socket);
          busy.sendText({ type: 'view-error', code: 'BUSY', message: 'Another controller is using the Arena mirror.' });
          setTimeout(() => busy.close(4009, 'busy'), 200).unref?.();
          return;
        }
        this._acceptUpgrade(socket, key, (ws) => this._startView(ws, device, tab));
        return;
      }
      this._acceptUpgrade(socket, key, (ws) => this._startStateSocket(ws, device));
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  _acceptUpgrade(socket, key, onCreate) {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
    const ws = new WsConn(socket);
    socket._mgWs = ws;
    onCreate(ws);
  }

  _startStateSocket(ws, device) {
    const client = { ws, device, deviceId: device.id };
    this.stateClients.add(client);
    this.audit('ws-connect', { deviceId: device.id });
    ws.sendText({ type: 'hello', device: { id: device.id, name: device.name }, secure: !!this.tls, version: this.version });
    ws.sendText({ type: 'state', state: this.publicState() });
    ws.sendText({ type: 'view', ...this.viewStatus() });
    let messages = 0;
    ws.onmessage = (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg && msg.type === 'ping') { ws.sendText({ type: 'pong', at: Date.now() }); return; }
      } catch { /* ignore malformed */ }
      if (++messages > 120) { ws.close(1008, 'too many messages'); }
    };
    ws.onclose = () => { this.stateClients.delete(client); };
  }

  _resolveTab(route) {
    const needle = String(route || '').trim();
    if (!needle) return null;
    const list = this.tabsList();
    return list.find(t => t.route.toLowerCase() === needle.toLowerCase() || t.slot.toLowerCase() === needle.toLowerCase() || t.id === needle) || null;
  }

  _startView(ws, device, tab) {
    const view = {
      ws, device, tabId: tab.id, slot: tab.slot || tab.route || tab.id, route: tab.route,
      closed: false, timer: null, capturing: false, down: false, paused: false,
      pointerWindow: { at: Date.now(), count: 0 },
    };
    this.activeView = view;
    this.paused = false;
    view.emptyStreak = 0;
    this.audit('view-open', { deviceId: device.id, route: view.route });
    try { void Promise.resolve(this.presentTab(tab.id)).catch(() => {}); } catch { /* ignore */ }
    ws.sendText({ type: 'view', slot: view.route, tabId: tab.id, paused: false });
    ws.onmessage = (raw) => {
      if (view.closed) return;
      try { this._onViewMessage(view, JSON.parse(String(raw))); } catch { /* ignore malformed */ }
    };
    ws.onclose = () => {
      if (view.closed) return;
      view.closed = true;
      this._clearView(view);
      if (this.activeView === view) {
        this.activeView = null;
        this.paused = false;
        this.audit('view-close', { reason: 'phone' });
        this._broadcast({ type: 'view', ...this.viewStatus() });
        this.emitStatus();
      }
    };
    this.emitStatus();
    this._broadcast({ type: 'view', ...this.viewStatus() });
    // Start capture after a short beat (the view may be becoming visible).
    view.timer = setTimeout(() => { void this._captureLoop(view); }, 120);
    view.timer.unref?.();
  }

  _clearView(view) {
    view.closed = true;
    if (view.timer) { clearTimeout(view.timer); view.timer = null; }
  }

  async _captureLoop(view) {
    if (view.closed || this.activeView !== view) return;
    const wc = this.getTabView(view.tabId);
    const frameMs = (wc && Number.isInteger(wc.frameIntervalMs) && wc.frameIntervalMs >= 200) ? wc.frameIntervalMs : VIEW_FRAME_MS;
    if (!wc || wc.isDestroyed()) {
      try { view.ws.sendText({ type: 'view-closed', message: 'The Arena tab is closed.' }); } catch { /* ignore */ }
      view.ws.close(4004, 'tab gone');
      return;
    }
    if (!view.capturing) {
      view.capturing = true;
      let sent = false;
      try {
        const image = await wc.capturePage();
        if (view.closed) return;
        if (image && !image.isEmpty()) {
          const size = image.getSize();
          const targetW = Math.min(VIEW_MAX_WIDTH, Math.max(240, size.width));
          const resized = targetW < size.width ? image.resize({ width: targetW }) : image;
          const jpeg = resized.toJPEG(58);
          if (jpeg && jpeg.length) {
            view.emptyStreak = 0;
            view.ws.sendBinary(jpeg);
            sent = true;
          }
        }
      } catch { /* capture failed once; retry */ }
      if (!sent) {
        // Hidden or occluded browser: capturePage returns nothing. Re-present the source a moment in
        // (the first show may have raced), then tell the phone what's wrong. Thresholds are time-based so
        // slower sources (Chrome screenshots) behave the same as the embedded mirror.
        view.emptyStreak = (view.emptyStreak || 0) + 1;
        const presentEvery = Math.max(2, Math.round(1200 / frameMs));
        const hiddenAfter = Math.max(4, Math.round(3600 / frameMs));
        if (view.emptyStreak === presentEvery) {
          try { void Promise.resolve(this.presentTab(view.tabId)).catch(() => {}); } catch { /* ignore */ }
        }
        if (view.emptyStreak === hiddenAfter) {
          try { view.ws.sendText({ type: 'view-error', code: 'HIDDEN', message: 'The browser window is hidden on the computer — bring it forward to stream the mirror.' }); } catch { /* ignore */ }
        }
      }
      view.capturing = false;
    }
    if (!view.closed && this.activeView === view) {
      view.timer = setTimeout(() => { void this._captureLoop(view); }, frameMs);
      view.timer.unref?.();
    }
  }

  _onViewMessage(view, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') { try { view.ws.sendText({ type: 'pong' }); } catch { /* ignore */ } return; }
    if (msg.type !== 'pointer') return;
    const phase = msg.phase;
    const x = Number(msg.x), y = Number(msg.y);
    if (!['down', 'move', 'up', 'cancel'].includes(phase) || !Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    if (this.paused) return;
    // modest pointer rate limit (drags can be chatty)
    const now = Date.now();
    if (now - view.pointerWindow.at > 1000) view.pointerWindow = { at: now, count: 0 };
    if (++view.pointerWindow.count > 180) return;
    const wc = this.getTabView(view.tabId);
    if (!wc || wc.isDestroyed()) return;
    let rect = null;
    try { if (typeof this.getTabBounds === 'function') rect = this.getTabBounds(view.tabId); } catch { rect = null; }
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      try { rect = typeof wc.getBounds === 'function' ? wc.getBounds() : null; } catch { rect = null; }
    }
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      try { const owner = wc.getOwnerBrowserWindow?.(); const size = owner?.getContentSize?.(); if (size && size[0] > 0 && size[1] > 0) rect = { width: size[0], height: size[1] }; } catch { rect = null; }
    }
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
    const width = Math.max(1, Math.round(rect.width || 0));
    const height = Math.max(1, Math.round(rect.height || 0));
    const px = Math.max(0, Math.min(width - 1, Math.round(x * width)));
    const py = Math.max(0, Math.min(height - 1, Math.round(y * height)));
    // Raw pointer relay only. No selectors, no semantic actions, no launch/submit names anywhere.
    try {
      if (phase === 'down') {
        view.down = true;
        wc.focus();
        wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
        wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
      } else if (phase === 'move') {
        wc.sendInputEvent({ type: 'mouseMove', x: px, y: py, ...(view.down ? { modifiers: ['leftButtonDown'] } : {}) });
      } else {
        if (view.down) wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
        view.down = false;
      }
    } catch { /* ignore input errors */ }
  }
}

module.exports = { RemoteControl, WsConn, isPrivateIpv4, privateLanHosts, sanitizeState, currentSsid, ensureCertificate };
