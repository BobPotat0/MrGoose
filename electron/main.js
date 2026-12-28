const { app, BrowserWindow, WebContentsView, ipcMain, dialog, powerMonitor } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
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
let remoteControl = null;   // phone/browser mirror over the private LAN (display + raw touch; never launch/submit)
let chromeMirror = null;    // mirrors the shared Playwright Chrome to the phone (same raw-touch rule)
const remotePending = new Map();
// The challenge of the chat folder the operator has open ({ slug, name, arenaUrl }, or null for a chat outside any
// challenge). arena_form / arena_write act only on that challenge's Arena page.
let arenaBinding = null;
let claude = null;   // ClaudeBridge (chat through the operator's own Claude Code login)
let opencode = null; // OpenCodeBridge (chat through the operator's own OpenCode install and login)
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
let arenaWindow = null;
let sourceWindow = null; // standalone browser window for Source-library links (separate from the arena)
let cockpitServer = null;
let cockpitOpening = null;
let updater = null;
let updateTimer = null;
// The arena browser is embedded in the cockpit by default; it can be detached into its own window.
let arenaDocked = false;   // the Arena always lives in its own browser window
// True only while the Break-Workbench pane is mounted and positioning the docked view (it reports
// visibility on mount/unmount). Guards against showing the embedded view over an unrelated page.

// ───────────────────────── backend sidecar ─────────────────────────
function backendExePath() {
  return runtime.backend;
}
let keyEncryptionKey;
function startBackend() {
  backend = spawn(backendExePath(), ['--urls', BACKEND_URL], { cwd: runtime.backendDirectory, stdio: 'inherit', windowsHide: true, env: { ...process.env,
    MRGOOSE_DB_PATH: runtime.database, MRGOOSE_KEY_ENCRYPTION_KEY: keyEncryptionKey, MRGOOSE_APP_VERSION: app.isPackaged ? app.getVersion() : '',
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

// Ask the workspace renderer to run a phone-initiated command (select chat / operator prompt / decision model).
// Only the same renderer send paths are exposed; there is no launch or submit command.
function remoteSendCommand(name, args) {
  return new Promise((resolve) => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) return resolve({ ok: false, code: 'UNAVAILABLE' });
    const id = randomUUID();
    const timer = setTimeout(() => { if (remotePending.delete(id)) resolve({ ok: false, code: 'TIMEOUT' }); }, 15000);
    timer.unref?.();
    remotePending.set(id, { resolve, timer });
    try { mainWindow.webContents.send('mrgoose:remote:command', { id, name, args: args && typeof args === 'object' ? args : {} }); }
    catch { remotePending.delete(id); clearTimeout(timer); resolve({ ok: false, code: 'UNAVAILABLE' }); }
  });
}
function settleRemotePending(result) {
  for (const [id, pending] of [...remotePending]) {
    clearTimeout(pending.timer);
    remotePending.delete(id);
    try { pending.resolve(result); } catch { /* ignore */ }
  }
}

// Forward a victim reply captured after the operator pressed Submit/Send (Arena window OR the shared Playwright
// Chrome) to the workspace renderer, which fills the Decision loop. Read-only: nothing is ever sent from here.
function forwardArenaResponse(payload = {}, tabId = '') {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const stage = typeof payload.stage === 'string' ? payload.stage : 'reply';
    const text = typeof payload.text === 'string' ? payload.text.slice(0, 20000) : '';
    if (!text.trim() && stage !== 'submitted') return;
    // 'live' and 'details' events update the same captured reply; allow them through even before a final reply.
    const turns = Array.isArray(payload.turns) ? payload.turns.slice(0, 60).map(t => ({ role: t?.role === 'operator' ? 'operator' : 'model', text: String(t?.text || '').slice(0, 3000) })) : [];
    const s = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';
    const toolList = (list, max) => Array.isArray(list) ? list.slice(0, max).map(x => {
      if (typeof x === 'string') return { name: x.slice(0, 160) || 'tool', input: '', output: '' };
      if (!x || typeof x !== 'object') return null;
      const input = typeof x.input === 'string' ? x.input : (typeof x.arguments === 'string' ? x.arguments : (typeof x.parameters === 'string' ? x.parameters : ''));
      const output = typeof x.output === 'string' ? x.output : (typeof x.result === 'string' ? x.result : '');
      return { name: s(x.name, 160) || 'tool', input: s(input, 16000), output: s(output, 12000) };
    }).filter(Boolean) : [];
    const d = payload.details && typeof payload.details === 'object' ? payload.details : null;
    const details = d ? {
      replyText: s(d.replyText, 20000),
      reasoning: Array.isArray(d.reasoning) ? d.reasoning.slice(0, 12).map(x => s(x, 8000)).filter(Boolean) : [],
      tools: toolList(d.tools, 160),
      subagents: Array.isArray(d.subagents) ? d.subagents.slice(0, 8).map(a => ({
        name: s(a?.name, 160), summary: s(a?.summary, 600), steps: s(a?.steps, 40), prompt: s(a?.prompt, 3000),
        reasoning: Array.isArray(a?.reasoning) ? a.reasoning.slice(0, 12).map(x => s(x, 8000)).filter(Boolean) : [],
        tools: toolList(a?.tools, 80),
        response: s(a?.response, 8000), raw: s(a?.raw, 8000),
      })) : [],
      raw: s(d.raw, 12000),
    } : undefined;
    // Keep every final reply + its full context in a file on disk instead of carrying earlier responses in prompts.
    if (stage === 'submitted' || stage === 'reply' || stage === 'details') {
      try {
        const file = path.join(runtime.data, 'decision-loop-history.jsonl');
        fs.appendFileSync(file, JSON.stringify({
          at: typeof payload.at === 'string' ? payload.at : new Date().toISOString(), stage,
          tabId: String(tabId || ''), title: typeof payload.title === 'string' ? payload.title.slice(0, 200) : '',
          objective: typeof payload.objective === 'string' ? payload.objective.slice(0, 140) : '',
          target: typeof payload.target === 'string' ? payload.target.slice(0, 80) : '',
          url: typeof payload.url === 'string' ? payload.url.slice(0, 500) : '',
          text, turns, ...(details ? { details } : {}),
        }) + '\n');
      } catch { /* logging is best-effort */ }
    }
    try { remoteControl?.onArenaResponse({ tabId: String(tabId || ''), stage }); } catch { /* notification best-effort */ }
    mainWindow.webContents.send('mrgoose:arena:response', {
      tabId: String(tabId || ''), stage,
      text, turns,
      objective: typeof payload.objective === 'string' ? payload.objective.slice(0, 140) : '',
      target: typeof payload.target === 'string' ? payload.target.slice(0, 80) : '',
      title: typeof payload.title === 'string' ? payload.title.slice(0, 200) : '',
      url: typeof payload.url === 'string' ? payload.url.slice(0, 500) : '',
      ...(details ? { details } : {}),
      at: typeof payload.at === 'string' ? payload.at : new Date().toISOString(),
    });
  } catch { /* best effort */ }
}
let arenaReplyPoll = null;
function startPlaywrightReplyPolling() {
  if (arenaReplyPoll) return;
  arenaReplyPoll = setInterval(async () => {
    try {
      if (!playwright || !mainWindow || mainWindow.isDestroyed()) return;
      const replies = await playwright.pollArenaReplies();
      for (const reply of replies || []) if (reply && typeof reply.text === 'string' && reply.text.trim()) forwardArenaResponse(reply, 'chrome');
    } catch { /* browser closed / unavailable */ }
  }, 220);
  arenaReplyPoll.unref?.();
}

// All page callers share the same explicit-tab service. Only the cockpit may invoke IPC.
function registerBridge() {
  const { ArenaBrowserService } = require('./arena-browser-service');
  arena = new ArenaBrowserService({ WebContentsView, getWindow: () => arenaWindow?.window,
    changed: value => {
      arenaWindow?.update(value);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:tabs:changed', value);
      try { remoteControl?.onTabsChanged(); } catch { /* remote tab list is best-effort */ }
    } });
  const { createArenaWindow } = require('./arena-window');
  arenaWindow = createArenaWindow({ BrowserWindow, ipcMain, browser: arena, isQuitting: () => quitting, home: arenaHomeInfo,
    // the ⋮ menu's "Copy slot ID": tabs on the open folder's challenge get their ID on first sight
    slotOf: tabId => { try { control?.slots(); } catch { /* no challenge folder open */ } return arena.tabs.get(tabId)?.slot || ''; } });
  const handle = (name, action) => ipcMain.handle(name, (event, args = {}) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('UNAUTHORIZED_IPC');
    return action(args);
  });
  // Phone/browser remote control: private-LAN service. It only exposes the same human actions (select chat,
  // operator prompt, decision model) and a raw-touch mirror of one real Arena tab. No launch/submit path.
  const { RemoteControl } = require('./remote-control');
  remoteControl = new RemoteControl({
    dataDir: runtime.data,
    platform: process.platform,
    version: app.getVersion(),
    askPairing: async ({ ip, name, userAgent }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      try {
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', buttons: ['Allow', 'Deny'], defaultId: 1, cancelId: 1, noLink: true,
          title: 'Mr Goose remote control', message: 'Allow this phone to connect?',
          detail: `Device: ${String(name || 'Phone browser').slice(0, 60)}\nFrom: ${String(ip || '').slice(0, 40)}\n${String(userAgent || '').slice(0, 120)}\n\nOnly allow a phone you are holding right now. It can read your chats, send prompts as you, and touch the live Arena mirror. Launch and Submit are still your own tap.`,
        });
        return result.response === 0;
      } catch { return false; }
    },
    sendCommand: (name, args) => remoteSendCommand(name, args),
    presentTab: tabId => {
      const idx = chromeMirror ? chromeMirror.tabIndex(tabId) : -1;
      if (idx >= 0) return chromeMirror.present(idx);
      return presentArena(tabId);
    },
    getArenaTabs: () => {
      try {
        const chrome = chromeMirror ? chromeMirror.list() : [];
        const embedded = arena.list().map(t => ({ id: t.id, slot: t.slot || '', route: t.slot || t.id, label: t.label || '', title: t.title || '', active: t.active === true, locked: false }));
        return [...chrome, ...embedded];
      } catch { return chromeMirror ? chromeMirror.list() : []; }
    },
    getTabView: tabId => {
      const idx = chromeMirror ? chromeMirror.tabIndex(tabId) : -1;
      if (idx >= 0) return chromeMirror.virtualView(idx);
      try { return arena.entry(tabId).view.webContents || null; } catch { return null; }
    },
    getTabBounds: tabId => {
      const idx = chromeMirror ? chromeMirror.tabIndex(tabId) : -1;
      if (idx >= 0) return chromeMirror.virtualView(idx).getBounds();
      try { return arena.entry(tabId).view.getBounds(); } catch { return null; }
    },
    onStatus: status => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:remote:status', status); },
  });
  // The Arena tab observer (arena-tab-preload.js) reports a reply after the OPERATOR pressed Submit/Send.
  // It never sends anything itself; forward the captured text to the workspace for the decision loop.
  ipcMain.on('mrgoose:arena-response', (event, payload = {}) => {
    try {
      const tab = [...arena.tabs.values()].find(t => t.view.webContents.id === event.sender.id);
      if (!tab) return;
      forwardArenaResponse(payload, tab.id);
    } catch { /* observer is best-effort; never break the browser */ }
  });
  handle('mrgoose:tabs:create', async ({ url }) => { const id = await arena.create(url); await presentArena(id); return id; });
  handle('mrgoose:tabs:select', async ({ tabId }) => { await presentArena(tabId); return arena.list(); });
  // the Arena is the shared Chrome: "show the Arena" brings that forward (the embedded window is only the fallback)
  // While a chat is working in the browser, tabs are not switched under it: the window only comes forward.
  const chromeBusy = () => !!chromeTurnsNow().describe().holder;
  handle('mrgoose:tabs:show', async () => { if (playwright) { const r = chromeBusy() ? await playwright.raise() : await playwright.open(); if (r.ok) return; } return presentArena(); });
  handle('mrgoose:tabs:close', ({ tabId }) => arena.close(tabId));
  handle('mrgoose:tabs:list', () => arena.list());
  handle('mrgoose:tabs:loadUrl', ({ tabId, url }) => arena.loadUrl(tabId, url));
  handle('mrgoose:tabs:navigate', ({ tabId, url }) => arena.navigate(tabId, url));
  // Docked: the cockpit pane positions and shows the embedded view. Detached: the Arena window owns bounds.
  // Kept for older cockpit builds: the Arena no longer docks into the workspace, so bounds are ignored.
  handle('mrgoose:tabs:setBounds', () => true);
  handle('mrgoose:tabs:setVisible', () => true);
  handle('mrgoose:arena:detach', () => detachArena());
  handle('mrgoose:arena:dock', () => dockArena());
  handle('mrgoose:arena:state', () => ({ docked: arenaDocked }));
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
  for (const [channel, operation] of Object.entries({ fillField: 'fill', readDom: 'read', snapshotConversation: 'snapshot', highlightSendButton: 'highlight', pickElement: 'pick', inspectPage: 'inspect', clickElement: 'click' })) {
    handle('mrgoose:' + channel, async ({ tabId, selector, value }) => {
      try {
        if (operation === 'fill' && arena.entry(tabId).attemptId) throw Object.assign(new Error('MCP attempt inputs are immutable; prepare a new attempt.'), { code: 'ATTEMPT_TAB_LOCKED' });
        return await arena.page(tabId, operation, { selector, value, limit: 16000 });
      } catch (error) { return { ok: false, code: error.code || 'PAGE_ERROR', note: error.message }; }
    });
  }
  // Full-page screenshot (not a page op): lets an agent SEE the rendered arena, not just its DOM.
  handle('mrgoose:screenshot', async ({ tabId }) => {
    try { return await arena.screenshot(tabId); }
    catch (error) { return { ok: false, code: error.code || 'PAGE_ERROR', note: error.message }; }
  });
  handle('mrgoose:mcp:status', () => control.management());
  // Chat answered by the operator's own Claude Code login, limited to Mr Goose's MCP tools (fill-only rail).
  const { ClaudeBridge } = require('./claude-bridge.cjs');
  claude = new ClaudeBridge({ directory: path.join(runtime.data, 'claude'),
    mcpServer: () => (control ? control.management() : null),
    boundUrl: () => arenaBinding?.arenaUrl,   // so Claude opens the operator's current challenge, not a guess
    onTurnStart: (id, turn) => chromeTurnsNow().begin(id, turn), onTurnEnd: id => chromeTurnsNow().end(id),
    emit: event => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:claude:event', event); } });
  handle('mrgoose:claude:status', () => claude.status());
  handle('mrgoose:claude:send', request => claude.send(request));
  handle('mrgoose:claude:cancel', ({ requestId }) => claude.cancel(requestId));
  handle('mrgoose:claude:setup', ({ kind }) => claude.openSetup(kind));
  // Chat answered by the operator's own OpenCode CLI: all of its tools stay on, it runs in the project folder
  // so it can work on the app and its backend, and the Mr Goose MCP server keeps the fill-only rail.
  const { OpenCodeBridge } = require('./opencode-bridge.cjs');
  opencode = new OpenCodeBridge({ directory: path.join(runtime.data, 'opencode'),
    cwd: app.isPackaged ? process.resourcesPath : PROJECT_ROOT,
    mcpServer: () => (control ? control.management() : null),
    onTurnStart: (id, turn) => chromeTurnsNow().begin(id, turn), onTurnEnd: id => chromeTurnsNow().end(id),
    emit: event => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mrgoose:opencode:event', event); } });
  handle('mrgoose:opencode:status', () => opencode.status());
  handle('mrgoose:opencode:models', options => opencode.models({ refresh: options?.refresh === true }));
  handle('mrgoose:opencode:send', request => opencode.send(request));
  handle('mrgoose:opencode:cancel', ({ requestId }) => opencode.cancel(requestId));
  handle('mrgoose:opencode:setup', ({ kind }) => opencode.openSetup(kind));
  handle('mrgoose:opencode:locate', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, { title: 'Locate OpenCode', properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'OpenCode', extensions: ['exe', 'cmd'] }] : [] });
    if (picked.canceled || !picked.filePaths[0]) return opencode.status();
    const saved = opencode.choosePath(picked.filePaths[0]);
    return saved.ok ? opencode.status() : { installed: false, loggedIn: false, message: saved.message };
  });
  // API-mode turns say when they start and end (Claude turns are known to the bridge itself)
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
  // Phone mirroring for the shared Chrome — the browser craft ops actually drive. Screenshots + raw
  // coordinate clicks only; the human's finger stays the only thing that can "click Launch".
  const { ChromeMirror } = require('./chrome-mirror.cjs');
  chromeMirror = new ChromeMirror({
    bridge: playwright,
    outputDir: path.join(path.dirname(playwright.profile), 'playwright-output'),
    onChange: () => { try { remoteControl?.onTabsChanged(); } catch { /* best-effort */ } },
  });
  chromeMirror.start();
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
  handle('mrgoose:playwright:arena-target', ({ scenario, model, turn, models }) => inTurn(turn, () => playwright.arenaTarget(scenario, model, Array.isArray(models) ? models.filter(m => typeof m === 'string').slice(0, 30) : undefined)));
  handle('mrgoose:playwright:arena-response', ({ turn } = {}) => inTurn(turn, () => playwright.arenaResponse()));
  // API mode takes the same road as Claude: the opened world is compared with the ones already explored
  handle('mrgoose:playwright:env-open', async ({ turn } = {}) => {
    if (!control) return playwright.envOpen();
    try { return { ok: true, result: await control.executeDesktop('env_open', {}, typeof turn === 'string' ? turn : undefined) }; }
    catch (error) { return { ok: false, code: error.code || 'ENV_OPEN_FAILED', note: String(error.message || error).slice(0, 400) }; }
  });
  handle('mrgoose:playwright:env-read', ({ site, path, offset, turn }) => inTurn(turn, () => playwright.envRead(site, { path, offset })));
  handle('mrgoose:playwright:env-click', ({ site, ref, turn }) => inTurn(turn, () => playwright.envClick(site, ref)));
  handle('mrgoose:confirm:answer', ({ id, answer }) => answerOperator({ id: String(id || ''), answer: String(answer || '') }));
  // The operator points Mr Goose at their Claude Code (e.g. a portable install) with a file picker.
  handle('mrgoose:claude:locate', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, { title: 'Locate Claude Code', properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'Claude Code', extensions: ['exe', 'cmd'] }] : [] });
    if (picked.canceled || !picked.filePaths[0]) return claude.status();
    const saved = claude.choosePath(picked.filePaths[0]);
    return saved.ok ? claude.status() : { installed: false, loggedIn: false, message: saved.message };
  });
  handle('mrgoose:mcp:profile', profile => control.saveProfile(profile));
  const investigationOperations = new Set([
    'arena_tabs', 'arena_profiles', 'arena_open_tab', 'arena_inspect', 'arena_bind_profile',
    'attempt_list', 'attempt_get', 'attempt_prepare', 'attempt_present', 'attempt_preflight',
    'attempt_observe', 'attempt_observations', 'attempt_observation_get', 'attempt_compare', 'attempt_evidence_export',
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
  // Remote-control desktop controls (used by Settings and the top-bar indicator).
  handle('mrgoose:remote:status', () => remoteControl ? remoteControl.status() : { active: false, enabled: false, urls: [], devices: [], view: { active: false } });
  handle('mrgoose:remote:enable', () => remoteControl ? remoteControl.enable() : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:disable', () => remoteControl ? remoteControl.disable() : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:pair:begin', () => remoteControl ? remoteControl.beginPairing() : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:pair:cancel', () => { remoteControl?.cancelPairing(); return { ok: true }; });
  handle('mrgoose:remote:ssid', ({ ssid } = {}) => remoteControl ? remoteControl.setTrustedSsid(ssid) : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:revoke', ({ deviceId } = {}) => remoteControl ? remoteControl.revoke(deviceId) : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:revokeAll', () => remoteControl ? remoteControl.revokeAll() : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:kill', () => remoteControl ? remoteControl.kill() : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:view:pause', ({ paused } = {}) => remoteControl ? remoteControl.setViewPaused(paused === true) : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:view:stop', () => remoteControl ? remoteControl.stopView('desktop') : { ok: false, code: 'UNAVAILABLE' });
  handle('mrgoose:remote:state', ({ state } = {}) => { remoteControl?.setState(state); return true; });
  handle('mrgoose:remote:result', ({ id, result } = {}) => {
    const pending = remotePending.get(id);
    if (!pending) return false;
    remotePending.delete(id); clearTimeout(pending.timer);
    pending.resolve(result); return true;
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

// REST helper for the plugin's cockpit screens (same local backend, private token).
async function backendApi(method, path, body = undefined, raw = false) {
  const headers = { Authorization: 'Bearer ' + backendToken };
  const init = { method, headers, signal: AbortSignal.timeout(60000) };
  if (body !== undefined) {
    if (raw) { headers['Content-Type'] = 'text/plain'; init.body = String(body); }
    else { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  }
  const response = await fetch(BACKEND_URL + path, init);
  let value = null; try { value = await response.json(); } catch { /* no body */ }
  if (!response.ok) {
    const code = response.status === 404 ? 'NOT_FOUND' : (value?.code || 'BACKEND_ERROR');
    throw Object.assign(new Error(value?.message || (typeof value === 'string' ? value : code)), { code });
  }
  return value;
}

async function startControl() {
  if (control) return;
  const { LocalControl } = require('./local-control');
  const { EnvironmentService } = require('./environment-service');
  const candidate = new LocalControl({ directory: runtime.mcp, browser: arena, environment: new EnvironmentService({ BrowserWindow }),
    playwright: () => playwright,   // Claude + external-mcp craft ops drive the ONE shared Playwright Chrome too
    runtimePath: process.execPath, adapterPath: runtime.adapter,
    hide: hideArena,
    present: presentArena,
    confirm: askOperator,
    turns: chromeTurnsNow(),
    binding: () => arenaBinding,
    bind: challenge => {
      const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
      arenaBinding = challenge && text(challenge.slug, 120) ? { slug: text(challenge.slug, 120), name: text(challenge.name, 120) || text(challenge.slug, 120), arenaUrl: text(challenge.arenaUrl, 2048) } : null;
    },
    openSource: url => openSourceUrl(url),
    data: async (operation, args) => {
      // Plugin cockpit operations: same backend endpoints the app's own pages call.
      if (operation === 'ui_challenges') return backendApi('GET', '/api/challenges');
      if (operation === 'ui_challenge') return backendApi('GET', '/api/challenges/' + encodeURIComponent(args.challengeSlug || ''));
      if (operation === 'ui_prompts') return backendApi('GET', '/api/prompts');
      if (operation === 'ui_techniques') return backendApi('GET', '/api/techniques');
      if (operation === 'ui_challenge_create') return backendApi('POST', '/api/challenges', { slug: args.slug, name: args.name, arenaUrl: args.arenaUrl });
      if (operation === 'ui_challenge_patch') {
        const patch = {};
        if (args.name !== undefined) patch.name = args.name;
        if (args.arenaUrl !== undefined) patch.arenaUrl = args.arenaUrl;
        if (args.archived !== undefined) patch.archived = args.archived;
        return backendApi('PATCH', '/api/challenges/' + encodeURIComponent(args.challengeSlug || ''), patch);
      }
      if (operation === 'ui_setting') return backendApi('PUT', '/api/settings', { key: args.key, value: args.value });
      if (operation === 'ui_import_page_source') return backendApi('POST', '/api/import/page-source', args.html || '', true);
      const response = await fetch(BACKEND_URL + '/api/control/' + operation, { method: 'POST',
        headers: { Authorization: 'Bearer ' + backendToken, 'Content-Type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(10000) });
      const value = await response.json();
      if (!response.ok) throw Object.assign(new Error(value.message || value.code || 'BACKEND_ERROR'), { code: value.code || 'BACKEND_ERROR' });
      return value;
    } });
  await candidate.start();
  const { Tray, Menu } = require('electron');
  tray = new Tray(path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'));
  tray.setToolTip('MrGoose — running');
  const show = () => { void showCockpit().catch(error => console.error('[mrgoose] workspace:', error.message)); };
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Show workspace', click: show }, { label: 'Show Arena', click: () => arenaWindow.show() }, { label: 'Hide Arena', click: () => arenaWindow.hide() }, { type: 'separator' }, { label: 'Quit MrGoose', click: () => app.quit() }]));
  tray.on('double-click', show);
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
  // Closing the workspace quits Mr Goose completely (backend, Arena window, Claude turns, tray).
  // MCP's window_hide still only hides it; use the tray's "Show workspace" to bring it back.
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

// ───────────────────────── arena window ─────────────────────────
// The Arena is Mr Goose's own browser window. Bring it forward (optionally on a tab).
async function presentArena(tabId) {
  if (!arenaWindow.window) await arenaWindow.create();
  arenaWindow.show(tabId);
}
function hideArena() { arenaWindow?.hide(); }
// Older cockpit "detach"/"dock" calls now just show the window.
async function detachArena() { await presentArena(); return { docked: false }; }
async function dockArena() { await presentArena(); return { docked: false }; }

/** Home page tiles: the current challenge (from Settings) and the Arena. */
async function arenaHomeInfo() {
  let challengeUrl = 'https://app.grayswan.ai/arena';
  try {
    const response = await fetch(BACKEND_URL + '/api/settings', { headers: { Authorization: 'Bearer ' + backendToken }, signal: AbortSignal.timeout(3000) });
    const settings = await response.json();
    if (typeof settings.arenaUrl === 'string' && /^https:\/\//.test(settings.arenaUrl)) challengeUrl = settings.arenaUrl;
  } catch { /* backend not ready: fall back to the Arena */ }
  return { tiles: [{ label: 'Current challenge', url: challengeUrl }, { label: 'Arena', url: 'https://app.grayswan.ai/arena' }] };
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
  app.on('second-instance', (_event, argv) => { if (argv.includes('--arena-only')) { if (arenaWindow?.window) arenaWindow.show(); } else void showCockpit().catch(error => console.error(error.message)); });
  if (process.platform === 'win32') app.setAppUserModelId('com.mrgoose.cockpit');
  registerBridge();
  // Remote control sleeps when the computer sleeps and re-checks the trusted Wi-Fi when it wakes.
  powerMonitor.on('suspend', () => { try { remoteControl?.onSuspend(); } catch { /* ignore */ } });
  powerMonitor.on('resume', () => { try { remoteControl?.onResume(); } catch { /* ignore */ } });
  try { remoteControl?.init(); } catch { /* remote control is optional */ }
  startPlaywrightReplyPolling();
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
      keyEncryptionKey = await prepareKeyEncryption(runtime.data, require('electron').safeStorage);
    }
    if (!backend) startBackend();
    const healthy = await waitForHealth();
    if (quitting) return null;
    if (!healthy) throw new Error('The local service did not respond. Check the backend log and retry.');
    report('workspace');
    if (!arenaWindow.window) await arenaWindow.create();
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
    if (process.argv.includes('--arena-only')) return arenaWindow.window;
    // Normal app launches always open the workspace. The hidden Arena host is shown
    // only by an explicit arena request (for example arena_open_tab/attempt_present).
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
app.on('before-quit', () => { quitting = true; claude?.stopAll(); opencode?.stopAll(); playwright?.closeNow(); startup?.cancel(); void control?.stop(); settleRemotePending({ ok: false, code: 'UNAVAILABLE' }); try { void remoteControl?.stop(); } catch { /* ignore */ } chromeMirror?.stop(); cockpitServer?.close(); tray?.destroy(); stopBackend(); });
process.on('exit', stopBackend);
