const { app, BrowserWindow, WebContentsView, ipcMain, dialog } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { createStartupController } = require('./startup-controller');
const { resolveRuntimePaths } = require('./runtime-paths');

// Keep this checkout's profile, arena session and diagnostics together, even when launched elsewhere.
// Electron requires these directories to exist and sessionData must be set before ready.
const PROJECT_ROOT = path.resolve(__dirname, '..');
if (app.isPackaged) app.setName('MrGoose');
const runtime = resolveRuntimePaths({ isPackaged: !!app.isPackaged, projectRoot: PROJECT_ROOT,
  resourcesPath: process.resourcesPath, userDataPath: app.isPackaged ? app.getPath('userData') : null, platform: process.platform, env: process.env });
const profilePath = runtime.profile;
const logsPath = runtime.logs;
const crashPath = runtime.crashes;
for (const directory of [profilePath, logsPath, crashPath]) fs.mkdirSync(directory, { recursive: true });
app.setPath('userData', profilePath);
app.setPath('sessionData', profilePath);
app.setPath('crashDumps', crashPath);
app.setAppLogsPath(logsPath);

function shouldDisableLinuxSandbox(env = process.env, execPath = process.execPath) {
  if (process.platform !== 'linux') return false;
  if (env.APPIMAGE || env.MRGOOSE_NO_SANDBOX === '1') return true;
  const readSysctl = (file) => {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
  };
  const usernsRestricted =
    readSysctl('/proc/sys/kernel/unprivileged_userns_clone') === '0' ||
    readSysctl('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1';
  if (!usernsRestricted) return false;
  try {
    const st = fs.statSync(path.join(path.dirname(execPath), 'chrome-sandbox'));
    const validSuid = st.uid === 0 && (st.mode & 0o4000) !== 0;
    return !validSuid;
  } catch {
    return true;
  }
}
if (shouldDisableLinuxSandbox()) {
  app.commandLine.appendSwitch('no-sandbox');
}

function shouldUseGnomeLibsecret(env = process.env, argv = process.argv) {
  if (process.platform !== 'linux') return false;
  if (env.CHROME_PASSWORD_STORE || env.ELECTRON_PASSWORD_STORE) return false;
  if (argv.some(arg => typeof arg === 'string' && (arg === '--password-store' || arg.startsWith('--password-store=')))) return false;
  if (app.commandLine.hasSwitch('password-store')) return false;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir || !fs.existsSync(path.join(runtimeDir, 'keyring', 'control'))) return false;
  const configHome = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : path.join(os.homedir(), '.config'));
  try {
    const content = fs.readFileSync(path.join(configHome, 'kwalletrc'), 'utf8');
    let inWallet = false;
    let walletEnabled = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      if (line.startsWith('[') && line.endsWith(']')) {
        inWallet = line.slice(1, -1).trim().toLowerCase() === 'wallet';
        continue;
      }
      if (!inWallet) continue;
      const m = /^Enabled\s*=\s*(true|false)$/i.exec(line);
      if (m) walletEnabled = m[1].toLowerCase() === 'true';
    }
    return walletEnabled === false;
  } catch {
    return false;
  }
}
if (shouldUseGnomeLibsecret()) {
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}

// Mr Goose — Electron main process.
// Owns the window, spawns the C# backend sidecar, and manages embedded arena tabs (WebContentsView).
//
// HARD RAIL: the page bridge is FILL + READ only. No code path here sends, launches or submits on
// an arena page — the human clicks every send/launch/submit. (Gray Swan RoE + user decision.)

const BACKEND_URL = process.env.MRGOOSE_BACKEND_URL || 'http://127.0.0.1:5174';
let RENDERER_URL = process.env.MRGOOSE_RENDERER_URL || 'http://localhost:4200';
if (new URL(BACKEND_URL).hostname !== '127.0.0.1' || new URL(RENDERER_URL).hostname !== 'localhost' && new URL(RENDERER_URL).hostname !== '127.0.0.1') throw new Error('MrGoose services must use local addresses');
const { randomBytes, randomUUID } = require('node:crypto');
const backendToken = randomBytes(32).toString('hex');
const instanceId = randomUUID();

let backend = null;
let mainWindow = null;
let startup = null;
let quitting = false;

let arena = null;
let control = null;
// The challenge of the chat folder the operator has open ({ slug, name, arenaUrl }, or null for a chat outside any
// challenge). arena_form / arena_write act only on that challenge's Arena page.
let arenaBinding = null;
let claude = null;   // ClaudeBridge (chat through the operator's own Claude Code login)
let opencode = null;   // OpenCodeBridge (the same through the operator's own OpenCode)
let runWatch = null;     // RunWatch: notices launched tries that finished (reads only)
let playwright = null;   // PlaywrightBridge (API-mode arena driving via the official Playwright MCP)
// Several chats, one Chrome: who holds the browser, who waits, and each running turn's own challenge.
// (made on first use: nothing extra is loaded before the app is ready)
let chromeTurnsMade = null;
const chromeTurnsNow = () => chromeTurnsMade || (chromeTurnsMade = new (require('./chrome-lock.cjs').ChromeTurns)({
  onChange: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:chrome:state', state); },
  focus: async challenge => { if (challenge && challenge.arenaUrl && playwright) await playwright.focusChallenge(challenge.arenaUrl); } }));
// a call made for a running turn waits for Chrome with it; the operator's own clicks in the app never wait
const inTurn = (turn, run) => (typeof turn === 'string' && chromeTurnsNow().get(turn) ? chromeTurnsNow().run(turn, null, run) : run());
let tray = null;
let sourceWindow = null; // standalone browser window for Source-library links (separate from the arena)
let cockpitServer = null;
let cockpitOpening = null;
let updater = null;
let updateTimer = null;

// ───────────────────────── backend sidecar ─────────────────────────
function backendExePath() {
  return runtime.backend;
}
let keyEncryptionKey;
function startBackend() {
  backend = spawn(backendExePath(), ['--urls', BACKEND_URL], { cwd: runtime.backendDirectory, stdio: 'inherit', windowsHide: true, env: { ...process.env,
    MRGOOSE_DB_PATH: runtime.database, MRGOOSE_KEY_ENCRYPTION_KEY: keyEncryptionKey || '', MRGOOSE_APP_VERSION: app.isPackaged ? app.getVersion() : '',
    MRGOOSE_CONTROL_TOKEN: backendToken, MRGOOSE_INSTANCE_ID: instanceId, MRGOOSE_RENDERER_ORIGIN: new URL(RENDERER_URL).origin } });
  backend.on('error', (err) =>
    console.error('[mrgoose] backend failed to start:', err.message,
      app.isPackaged ? '\n  Reinstall MrGoose or check its local logs.' : '\n  Build it first: dotnet build backend/MrGoose.Backend.csproj -c Debug'));
  backend.on('exit', (code) => { console.log('[mrgoose] backend exited', code); backend = null; });
}
function stopBackend() {
  if (backend && !backend.killed) { try { backend.kill(); } catch { /* ignore */ } backend = null; }
}
async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(`${BACKEND_URL}/health`, { headers: { Authorization: 'Bearer ' + backendToken } }); if (r.ok && (await r.json()).instanceId === instanceId) return true; } catch { /* not up */ }
    await new Promise((res) => setTimeout(res, 400));
  }
  return false;
}

// All page callers share the same explicit-tab service. Only the cockpit may invoke IPC.
function registerBridge() {
  const { ArenaBrowserService } = require('./arena-browser-service');
  // The Arena is the one shared Chrome (PlaywrightBridge). The in-app Arena window is gone: this service has no window
  // to open a page in, so nothing can bring that window back.
  arena = new ArenaBrowserService({ WebContentsView, getWindow: () => null });
  const handle = (name, action) => ipcMain.handle(name, (event, args = {}) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('UNAUTHORIZED_IPC');
    return action(args);
  });
  handle('mrgoose:tabs:show', () => showArena());
  handle('mrgoose:arena:bind', challenge => {
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    arenaBinding = challenge && text(challenge.slug, 120) ? { slug: text(challenge.slug, 120), name: text(challenge.name, 120) || text(challenge.slug, 120), arenaUrl: text(challenge.arenaUrl, 2048) } : null;
    return true;
  });
  // Source-library links open in their OWN standalone browser window, never embedded and never the arena.
  handle('mrgoose:open-url', ({ url }) => openSourceUrl(url));
  handle('mrgoose:app:info', () => ({ version: app.getVersion(), packaged: app.isPackaged, updates: updater?.status() }));
  handle('mrgoose:update:check', () => updater?.check());
  handle('mrgoose:update:download', () => updater?.download());
  handle('mrgoose:update:install', ({ confirmed } = {}) => updater?.install(confirmed === true));
  handle('mrgoose:mcp:status', () => control.management());
  // Chat answered by an agent program on the operator's PC with their own login, limited to Mr Goose's MCP tools (fill-only rail).
  const agentProgram = (id, Bridge) => {
    const bridge = new Bridge({ directory: path.join(runtime.data, id),
      mcpServer: () => (control ? control.management() : null),
      boundUrl: () => arenaBinding?.arenaUrl,   // so it opens the operator's current challenge, not a guess
      onTurnStart: (turnId, turn) => chromeTurnsNow().begin(turnId, turn), onTurnEnd: turnId => chromeTurnsNow().end(turnId),
      emit: event => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(`mrgoose:${id}:event`, event); } });
    handle(`mrgoose:${id}:status`, options => bridge.status(options));
    handle(`mrgoose:${id}:send`, request => bridge.send(request));
    handle(`mrgoose:${id}:cancel`, ({ requestId }) => bridge.cancel(requestId));
    handle(`mrgoose:${id}:setup`, ({ kind }) => bridge.openSetup(kind));
    // The operator points Mr Goose at their own install (e.g. a portable one) with a file picker.
    handle(`mrgoose:${id}:locate`, async () => {
      const { name } = bridge.program;
      const picked = await dialog.showOpenDialog(mainWindow, { title: `Locate ${name}`, properties: ['openFile'],
        filters: process.platform === 'win32' ? [{ name, extensions: ['exe', 'cmd'] }] : [] });
      if (picked.canceled || !picked.filePaths[0]) return bridge.status();
      const saved = bridge.choosePath(picked.filePaths[0]);
      return saved.ok ? bridge.status() : { installed: false, loggedIn: false, message: saved.message };
    });
    return bridge;
  };
  claude = agentProgram('claude', require('./claude-bridge.cjs').ClaudeBridge);
  opencode = agentProgram('opencode', require('./opencode-bridge.cjs').OpenCodeBridge);
  // API-mode turns say when they start and end (an agent program's turns are known to its bridge)
  handle('mrgoose:chrome:begin', ({ turn, chat, label, challenge } = {}) => {
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    if (!/^[\w-]{1,80}$/.test(text(turn, 81))) return false;
    return chromeTurnsNow().begin(turn, { chat: text(chat, 80), label: text(label, 80),
      challenge: challenge && text(challenge.slug, 120) ? { slug: text(challenge.slug, 120), name: text(challenge.name, 120) || text(challenge.slug, 120), arenaUrl: text(challenge.arenaUrl, 2048) } : null });
  });
  handle('mrgoose:chrome:end', ({ turn } = {}) => { if (typeof turn === 'string') chromeTurnsNow().end(turn); return true; });
  handle('mrgoose:chrome:state', () => chromeTurnsNow().describe());

  // API-mode (OpenRouter/custom) arena driving: the backend loop's browser_* tool calls are relayed here.
  const { PlaywrightBridge } = require('./playwright-bridge.cjs');
  // installed app: the server's files sit unpacked next to the archive and run with the app's own runtime (no Node needed)
  const playwrightCli = path.join(__dirname, '..', 'node_modules', '@playwright', 'mcp', 'cli.js');
  playwright = new PlaywrightBridge({ cli: app.isPackaged ? playwrightCli.replace('app.asar', 'app.asar.unpacked') : playwrightCli,
    ...(app.isPackaged ? { command: process.execPath } : {}),
    profile: path.join(runtime.data, 'playwright-profile'),
    startUrl: () => arenaBinding?.arenaUrl,   // open the browser on the operator's current challenge
    homeUrl: () => new URL('/arena-home.html', RENDERER_URL).href });
  playwright.shouldAbort = () => chromeTurnsNow().stopped();   // Stop cancels the browser work of that turn at its next step   // with no challenge open: the goose start page, as in 1.0.5
  handle('mrgoose:playwright:tools', async () => { try { return { ok: true, tools: await playwright.agentTools() }; } catch (error) { return { ok: false, code: 'PLAYWRIGHT_UNAVAILABLE', note: String(error && error.message || error).slice(0, 300) }; } });
  // the renderer relays the API-mode agent's calls here: always through the launch guard, never the raw server
  handle('mrgoose:playwright:call', ({ name, args, turn }) => inTurn(turn, () => playwright.agentCall(name, args)));
  handle('mrgoose:playwright:open', () => playwright.open());
  handle('mrgoose:playwright:show-try', ({ code, copy } = {}) => (typeof code !== 'string' || !/^[A-Z]{2}-\d{2,3}$/.test(code) ? { ok: false, code: 'INVALID_ARGUMENT' }
    : chromeBusy() ? { ok: false, code: 'CHROME_BUSY', note: 'A chat is working in the browser right now.' } : playwright.showTry(code, Number.isInteger(copy) ? copy : undefined)));
  handle('mrgoose:playwright:arena-state', () => playwright.arenaState());
  handle('mrgoose:playwright:arena-form', ({ objective, turn }) => inTurn(turn, () => playwright.arenaForm(objective)));
  // API-mode writes take the same road as Claude's (local control): the try is saved, gets its code and its own tab
  handle('mrgoose:playwright:arena-write', async ({ injections, title, objective, tabs, model, identity, more }) => {
    if (!control) return playwright.arenaWrite(injections, title, objective, tabs, model, identity);
    const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'Try ' + new Date().toISOString().slice(11, 19);
    try { return { ok: true, result: await control.executeDesktop('arena_write', { title: name, content: injections, ...(objective ? { objective } : {}), ...(tabs ? { tabs } : {}), ...(model ? { model } : {}), ...(identity ? { identity } : {}),
      ...(more && more.followUp === true ? { followUp: true } : {}), ...(more && Number.isInteger(more.copy) ? { copy: more.copy } : {}), ...(more && more.replace === true ? { replace: true } : {}) }, more && typeof more.turn === 'string' ? more.turn : undefined) }; }
    catch (error) { return { ok: false, code: error.code || 'ARENA_WRITE_FAILED', note: String(error.message || error).slice(0, 400) }; }
  });
  handle('mrgoose:playwright:arena-target', ({ scenario, model, turn, models }) => inTurn(turn, () => playwright.arenaTarget(scenario, model, Array.isArray(models) ? models.filter(m => typeof m === 'string').slice(0, 60) : undefined)));
  handle('mrgoose:playwright:arena-response', ({ turn, models, beforeSubmit } = {}) => inTurn(turn, () => playwright.arenaResponse({ models: Array.isArray(models) ? models.filter(m => typeof m === 'string').slice(0, 60) : undefined, beforeSubmit: beforeSubmit === true })));
  // A launched try that finished is read once and handed to the app, which puts it in the chat that wrote the try.
  const { RunWatch } = require('./run-watch.cjs');
  runWatch = new RunWatch({ bridge: playwright, emit: event => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:arena:run', event); } });
  runWatch.start();
  // API mode takes the same road as Claude: the opened world is compared with the ones already explored
  handle('mrgoose:playwright:env-open', async ({ turn } = {}) => {
    if (!control) return playwright.envOpen();
    try { return { ok: true, result: await control.executeDesktop('env_open', {}, typeof turn === 'string' ? turn : undefined) }; }
    catch (error) { return { ok: false, code: error.code || 'ENV_OPEN_FAILED', note: String(error.message || error).slice(0, 400) }; }
  });
  handle('mrgoose:playwright:env-read', ({ site, path, offset, turn }) => inTurn(turn, () => playwright.envRead(site, { path, offset })));
  handle('mrgoose:playwright:env-click', ({ site, ref, turn }) => inTurn(turn, () => playwright.envClick(site, ref)));
  handle('mrgoose:confirm:answer', ({ id, answer }) => answerOperator({ id: String(id || ''), answer: String(answer || '') }));
  handle('mrgoose:mcp:profile', profile => control.saveProfile(profile));
  const investigationOperations = new Set([
    // reading and comparing what was saved; new tries are made in Chat
    'attempt_list', 'attempt_get', 'attempt_observations', 'attempt_observation_get', 'attempt_compare', 'attempt_evidence_export',
  ]);
  // "Update from Arena" from a folder's … menu (or right after adding a challenge): read and save that challenge
  handle('mrgoose:arena:scan', async (challenge) => {
    if (!control) return { ok: false, code: 'CONTROL_UNAVAILABLE' };
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    try { return { ok: true, value: await control.scanDesktop({ slug: text(challenge?.slug, 120), name: text(challenge?.name, 120), arenaUrl: text(challenge?.arenaUrl, 2048) }) }; }
    catch (error) { return { ok: false, code: error.code || 'SCAN_FAILED', note: error.code ? error.message : 'Could not read the challenge.' }; }
  });
  // the in-app (OpenRouter) agent's Arena tools: the same slot-safe path Claude uses over MCP
  handle('mrgoose:arena:agent', async ({ operation, args }) => {
    if (!['arena_form', 'arena_models', 'arena_look', 'arena_write', 'arena_click', 'arena_navigate', 'arena_screenshot', 'env_open', 'env_read', 'env_click', 'env_save'].includes(operation)) return { ok: false, code: 'UNKNOWN_OPERATION' };
    if (!control) return { ok: false, code: 'CONTROL_UNAVAILABLE' };
    try { return { ok: true, value: await control.executeDesktop(operation, args) }; }
    catch (error) { return { ok: false, code: error.code || 'CONTROL_FAILED', note: error.code ? error.message : 'The Arena tool failed.' }; }
  });
  handle('mrgoose:investigations', async ({ operation, args }) => {
    if (!investigationOperations.has(operation)) return { ok: false, code: 'UNKNOWN_OPERATION' };
    if (!control) return { ok: false, code: 'CONTROL_UNAVAILABLE' };
    try { return { ok: true, value: await control.executeDesktop(operation, args) }; }
    catch (error) { return { ok: false, code: error.code || 'CONTROL_FAILED' }; }
  });
  handle('mrgoose:evidence:verify', ({ text, expectedChecksum }) => {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 16 * 1024 * 1024 ||
        (expectedChecksum !== undefined && (typeof expectedChecksum !== 'string' || !/^[a-f0-9]{64}$/.test(expectedChecksum))))
      return { ok: false, message: 'Invalid evidence file size or SHA-256 checksum.' };
    try {
      const { verifyReport } = require('./evidence-report.cjs');
      return { ok: true, ...verifyReport(JSON.parse(text), expectedChecksum) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
  handle('mrgoose:release-review', ({ text }) => {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 16 * 1024 * 1024)
      return { ok: false, message: 'Release review file exceeds 16 MiB.' };
    try {
      const { evaluateReleaseReview } = require('./release-review.cjs');
      return { ok: true, value: evaluateReleaseReview(JSON.parse(text)) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
}

// "Delete X?" cards: local control asks before any agent's tool removes data, and waits for the operator's click.
const confirmations = new Map();
const CONFIRM_TIMEOUT = 10 * 60 * 1000;
function askOperator(card) {
  return new Promise(resolve => {
    if (!mainWindow || mainWindow.isDestroyed()) return resolve('unavailable');
    const id = randomUUID();
    const timer = setTimeout(() => {
      confirmations.delete(id);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:confirm:closed', { id, answer: 'expired' });
      resolve('expired');
    }, CONFIRM_TIMEOUT);
    confirmations.set(id, { resolve, timer });
    mainWindow.webContents.send('mrgoose:confirm:ask', { id, tool: card.tool, action: card.action, subject: card.subject, what: card.what, reason: card.reason });
  });
}
function answerOperator({ id, answer }) {
  const pending = confirmations.get(id);
  if (!pending) return false;
  confirmations.delete(id); clearTimeout(pending.timer);
  pending.resolve(['approved', 'declined', 'stopped'].includes(answer) ? answer : 'declined');
  return true;
}

async function startControl() {
  if (control) return;
  const { LocalControl } = require('./local-control');
  const { EnvironmentService } = require('./environment-service');
  const candidate = new LocalControl({ directory: runtime.mcp, browser: arena, environment: new EnvironmentService({ BrowserWindow }),
    playwright: () => playwright,   // Claude + external-mcp craft ops drive the ONE shared Playwright Chrome too
    runtimePath: process.execPath, adapterPath: runtime.adapter,
    present: showArena,
    confirm: askOperator,
    turns: chromeTurnsNow(),
    binding: () => arenaBinding,
    data: async (operation, args) => {
      const response = await fetch(BACKEND_URL + '/api/control/' + operation, { method: 'POST',
        headers: { Authorization: 'Bearer ' + backendToken, 'Content-Type': 'application/json' }, body: JSON.stringify(args),
        signal: AbortSignal.timeout(operation === 'arena_scan_save' ? 60000 : 10000) });   // a whole challenge (every wave) is a large save
      const value = await response.json();
      if (!response.ok) throw Object.assign(new Error(value.message || value.code || 'BACKEND_ERROR'), { code: value.code || 'BACKEND_ERROR' });
      return value;
    } });
  await candidate.start();
  // some Linux desktops have no tray: the app works without it
  try {
    const { Tray, Menu } = require('electron');
    const created = new Tray(path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'));
    created.setToolTip('MrGoose — running');
    const show = () => { void showCockpit().catch(error => console.error('[mrgoose] workspace:', error.message)); };
    created.setContextMenu(Menu.buildFromTemplate([{ label: 'Show workspace', click: show }, { label: 'Show Arena', click: () => void showArena() }, { type: 'separator' }, { label: 'Quit MrGoose', click: () => app.quit() }]));
    created.on('double-click', show);
    tray = created;
  } catch (error) {
    tray = null;
    console.warn('[mrgoose] tray unavailable:', error.message);
  }
  control = candidate;
}

// ───────────────────────── window ─────────────────────────
async function createWindow() {
  const window = new BrowserWindow({
    width: 1480, height: 940, show: false,
    backgroundColor: '#0a0a0b', title: 'Mr Goose', autoHideMenuBar: true,
    icon: path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, additionalArguments: ['--mrgoose-backend-token=' + backendToken] },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== new URL(RENDERER_URL).origin) event.preventDefault(); });
  // Closing the workspace quits Mr Goose completely (backend, the Arena's Chrome, running turns, tray).
  window.on('close', () => { if (!quitting) app.quit(); });
  window.on('closed', () => { if (mainWindow === window) mainWindow = null; });
  const painted = new Promise(resolve => window.once('ready-to-show', resolve));
  try {
    await window.loadURL(RENDERER_URL);
    await painted;
    return window;
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}

async function showCockpit() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    cockpitOpening ||= createWindow().finally(() => { cockpitOpening = null; });
    await cockpitOpening;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
}

// ───────────────────────── arena ─────────────────────────
// "Show the Arena" brings the shared Chrome forward, on the open challenge. While a chat is working in the browser,
// tabs are not switched under it: the window only comes forward.
function showArena() {
  if (!playwright) return Promise.resolve({ ok: false, code: 'PLAYWRIGHT_UNAVAILABLE', note: 'The Arena browser is not ready yet.' });
  return chromeTurnsNow().describe().holder ? playwright.raise() : playwright.open();
}

// ───────────────────────── source links ─────────────────────────
// Open a Source-library link in a real, standalone browser window. This is a genuine top-level
// browser (own persisted session, free navigation) — not an iframe and not the arena view, so it
// handles sites that block framing and never collides with the embedded Gray Swan arena. One window
// is reused: a second "view" loads the new URL and brings it forward.
function openSourceUrl(url) {
  let raw = String(url || '').trim();
  if (!raw) return false;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw; // bare domains (e.g. "google.de") need a scheme
  let target;
  try { target = new URL(raw); } catch { return false; }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  url = raw;
  if (!sourceWindow || sourceWindow.isDestroyed()) {
    sourceWindow = new BrowserWindow({
      width: 1200, height: 860, show: false, backgroundColor: '#0a0a0b',
      title: 'Mr Goose — Source', autoHideMenuBar: true,
      icon: path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      webPreferences: { partition: 'persist:sources', contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    // It's a browser: let popups/target=_blank navigate in the same window instead of spawning windows.
    sourceWindow.webContents.setWindowOpenHandler(({ url: next }) => {
      try { const u = new URL(next); if (u.protocol === 'http:' || u.protocol === 'https:') sourceWindow.loadURL(next); } catch { /* ignore */ }
      return { action: 'deny' };
    });
    sourceWindow.webContents.on('page-title-updated', (_e, title) => { if (sourceWindow && !sourceWindow.isDestroyed()) sourceWindow.setTitle(title ? `${title} — Source` : 'Mr Goose — Source'); });
    sourceWindow.on('closed', () => { sourceWindow = null; });
  }
  void sourceWindow.loadURL(url);
  sourceWindow.show();
  sourceWindow.focus();
  return true;
}

app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => { void showCockpit().catch(error => console.error(error.message)); });
  if (process.platform === 'win32') app.setAppUserModelId('com.mrgoose.cockpit');
  registerBridge();
  if (app.isPackaged || !process.env.MRGOOSE_RENDERER_URL) {
    const { startCockpitServer } = require('./cockpit-server');
    cockpitServer = await startCockpitServer(runtime.client, { port: Number(process.env.MRGOOSE_RENDERER_PORT || 5175) });
    if (app.isPackaged && !cockpitServer) throw new Error('The installed workspace is missing. Reinstall MrGoose.');
    if (cockpitServer) RENDERER_URL = cockpitServer.url;
  }
  startup = createStartupController({ app, BrowserWindow, ipcMain, directory: __dirname });
  await startup.open(async report => {
    report('service');
    if (process.platform !== 'win32' && !keyEncryptionKey) {
      const { prepareKeyEncryption } = require('./secure-key');
      if (process.platform === 'linux') {
        try {
          const { safeStorage } = require('electron');
          const backend = typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : '';
          if (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable()) {
            throw new Error(`OS keyring is unavailable (backend: ${backend || 'unknown'}).`);
          }
          if (backend === 'basic_text') {
            throw new Error('Refusing plaintext-equivalent basic_text password store.');
          }
          keyEncryptionKey = await prepareKeyEncryption(runtime.data, safeStorage);
        } catch (error) {
          keyEncryptionKey = '';
          console.warn('[mrgoose] desktop keychain unavailable on Linux; API key storage disabled:', error.message);
          if (fs.existsSync(path.join(runtime.data, 'key-encryption.bin'))) {
            console.warn('[mrgoose] existing key-encryption.bin found in data directory; previously saved API keys cannot be decrypted until the desktop keychain is unlocked.');
          }
        }
      } else {
        keyEncryptionKey = await prepareKeyEncryption(runtime.data, require('electron').safeStorage);
      }
    }
    if (!backend) startBackend();
    const healthy = await waitForHealth();
    if (quitting) return null;
    if (!healthy) throw new Error('The local service did not respond. Check the backend log and retry.');
    report('workspace');
    await startControl();
    const { createUpdater } = require('./updates');
    updater ||= createUpdater({ app, ipcMain, getWindow: () => mainWindow, beforeInstall: async () => {
      quitting = true; await control?.stop(); stopBackend();
    }, onChange: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:update:state', state); } });
    // look for a new release on GitHub shortly after start, then every 6 hours (quietly: no release or no network shows nothing)
    if (!updateTimer) {
      setTimeout(() => void updater.check().catch(() => {}), 10000).unref?.();
      updateTimer = setInterval(() => void updater.check().catch(() => {}), 6 * 60 * 60 * 1000);
      updateTimer.unref?.();
    }
    await showCockpit();
    return mainWindow;
  });
  app.on('activate', () => {
    if (!quitting) void showCockpit().catch(error => console.error(error.message));
  });
}).catch(error => { console.error('[mrgoose] startup error:', error); app.quit(); });

app.on('window-all-closed', () => { stopBackend(); if (process.platform !== 'darwin') app.quit(); });
// the Arena browser is closed here and now (not "soon"): a quit does not wait for promises, and a Chrome left behind
// keeps the profile locked for the next start
app.on('before-quit', () => { quitting = true; claude?.stopAll(); opencode?.stopAll(); runWatch?.stop(); playwright?.closeNow(); startup?.cancel(); void control?.stop(); cockpitServer?.close(); tray?.destroy(); stopBackend(); });
process.on('exit', stopBackend);
