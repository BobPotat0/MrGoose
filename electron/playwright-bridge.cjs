'use strict';
// Playwright bridge — ONE shared browser for everything (fixes the "two browsers" problem).
//
// The Electron main process launches a SINGLE @playwright/mcp server in HTTP mode (real Chrome, one persistent
// profile) and keeps it for the whole app lifetime. Every arena driver connects to that one server:
//   - the API-mode agent loop (via the cockpit relay -> this bridge),
//   - the "Open arena" button (via this bridge),
//   - the Claude-mode agent (claude-bridge points Claude Code's mcp-config at the same HTTP url).
// So there is exactly one Chrome window, shared across modes and turns — never a fresh browser per turn.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
const { LaunchGuard, INIT_SCRIPT } = require('./launch-guard.cjs');   // every agent-issued browser action is checked here: Launch/Submit stay the operator's
const arena = require('./playwright-arena');   // structured arena_form / arena_write over this one browser (pageOperation via evaluate)

function findLinuxExecutable(names, fixedPaths = [], env = process.env) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [];
  for (const dir of dirs) {
    for (const name of names) candidates.push(path.join(dir, name));
  }
  for (const fixed of fixedPaths) candidates.push(fixed);
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch { /* not executable */ }
  }
  return null;
}

function resolveBrowserArgs(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return ['--browser', 'chrome'];
  if (findLinuxExecutable(['google-chrome', 'google-chrome-stable'], ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'], env)) {
    return ['--browser', 'chrome'];
  }
  const chromiumPath = findLinuxExecutable(['chromium', 'chromium-browser'], ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'], env);
  if (chromiumPath) return ['--executable-path', chromiumPath];
  return ['--browser', 'chrome'];
}

/**
 * Make the agent's Chrome look like the 1.0.5 Arena window as far as Chrome allows: a dark, neutral frame (1.0.5's was
 * near-black, lime only as an accent inside pages) and the profile named "Mr Goose". Chrome's own frame cannot be
 * redrawn, so its tab and toolbar shapes stay Chrome's. Written into the profile's Preferences before Chrome starts;
 * it is Mr Goose's own profile, the operator's Chrome is not touched. Never fails the launch.
 */
function applyLook(profile) {
  try {
    const dir = path.join(profile, 'Default'), file = path.join(dir, 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first start: Chrome fills in the rest */ }
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) prefs = {};
    prefs.browser = prefs.browser && typeof prefs.browser === 'object' ? prefs.browser : {};
    const theme = prefs.browser.theme && typeof prefs.browser.theme === 'object' ? prefs.browser.theme : {};
    // dark (2), grey rather than a colour; both the current and the older names of these settings
    for (const suffix of ['', '2']) { theme['color_scheme' + suffix] = 2; theme['is_grayscale' + suffix] = true; }
    theme.follows_system_colors = false;
    prefs.browser.theme = theme;
    prefs.profile = prefs.profile && typeof prefs.profile === 'object' ? prefs.profile : {};
    prefs.profile.name = 'Mr Goose';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(prefs));
    // the name Chrome shows on the profile button comes from its Local State once that exists
    const state = path.join(profile, 'Local State');
    try { const local = JSON.parse(fs.readFileSync(state, 'utf8')); const entry = local?.profile?.info_cache?.Default;
      if (entry && entry.name !== 'Mr Goose') { entry.name = 'Mr Goose'; entry.is_using_default_name = false; fs.writeFileSync(state, JSON.stringify(local)); } } catch { /* not there yet */ }
  } catch { /* the look is cosmetic: never stop the browser from starting */ }
}

// The scan works in a tab of its own; anything else on the shared browser would land in that tab, so it waits.
const BUSY = { ok: false, text: '', code: 'ARENA_BUSY', note: 'Mr Goose is reading the challenge from the Arena (about a minute). Try again when it has finished.' };

class PlaywrightBridge {
  /** @param {{cli:string, profile:string, command?:string, startUrl?:() => (string|null|undefined)}} o */
  constructor({ cli, profile, command = 'node', startUrl, homeUrl = null, uploadRoot = null, extraArgs = [] }) {
    this.cli = cli;
    this.profile = profile;
    this.command = command;
    this.extraArgs = extraArgs;   // tests: e.g. --headless
    this.homeUrl = homeUrl;       // the start page (goose, tiles) shown when no challenge is open, as in the 1.0.5 Arena window
    // Agents never call Playwright directly: agentCall()/agentTools() go through the guard. this.call() is for Mr Goose's own code only.
    this.guard = new LaunchGuard({ call: (name, args) => this.call(name, args), origins: () => [this.startUrl?.()].filter(Boolean), uploadRoot });
    this.startUrl = startUrl;   // the operator's currently-bound challenge URL, so the browser opens on the right page
    this.proc = null;           // the shared @playwright/mcp HTTP server process
    this.port = null;
    this.serverReady = null;
    this.client = null;
    this.connecting = null;
    this.started = false;       // navigated to the challenge once per browser session
    this.env = null;            // open "Explore environment" live sites (env_open), keyed by site
    this.ensureServer().catch(() => { /* retried on demand */ });   // start eagerly so Claude mode can point at it
  }

  /** Launch the one shared @playwright/mcp HTTP server (idempotent); resolves with its port. */
  ensureServer() {
    if (this.port) return Promise.resolve(this.port);
    if (this.serverReady) return this.serverReady;
    this.serverReady = new Promise((resolve, reject) => {
      // --shared-browser-context: every connected HTTP client (the bridge client, the API-mode agent and the
      // per-turn Claude-mode `claude -p` session) reuses the SAME browser context — one window+tab across modes
      // and turns. Without it a second concurrent session fails with "Browser is already in use" on the profile.
      applyLook(this.profile);
      // The backstop that keeps a launch/submit control from responding while an agent action is in flight (see launch-guard.cjs).
      const initScript = path.join(path.dirname(this.profile), 'mrgoose-launch-guard.js');
      fs.mkdirSync(path.dirname(initScript), { recursive: true });
      fs.writeFileSync(initScript, INIT_SCRIPT);
      const browserArgs = resolveBrowserArgs();
      const proc = spawn(this.command, [this.cli, '--port', '0', ...browserArgs, '--shared-browser-context', '--user-data-dir', this.profile, '--init-script', initScript,
        // Speed: by default the server waits 500 ms after every call and attaches a full snapshot of the page to every
        // answer. Mr Goose makes many small calls per step and reads the page itself, so both are switched down; an agent
        // that wants a snapshot still asks for one (browser_snapshot).
        '--snapshot-mode', 'none', '--timeout-settle', '100',
        '--output-dir', path.join(path.dirname(this.profile), 'playwright-output'),   // snapshots and logs go to Mr Goose's data folder, not the folder the app was started from
        ...this.extraArgs],
        // started with the app's own executable (installed app): it must run as plain Node, not open a second app window
        { env: { ...process.env, ...(this.command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      let buf = '';
      const onData = chunk => {
        buf += chunk.toString();
        const m = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/i.exec(buf);
        if (m && !this.port) { this.port = +m[1]; resolve(this.port); }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);   // the "Listening on …" line may go to stderr
      proc.on('exit', () => { this.proc = null; this.port = null; this.serverReady = null; this.client = null; this.started = false; this.env = null; });
      proc.on('error', error => { this.serverReady = null; reject(error); });
      setTimeout(() => { if (!this.port) { try { proc.kill(); } catch { /* */ } this.serverReady = null; reject(new Error('Playwright MCP server did not report a port')); } }, 20000);
    });
    return this.serverReady;
  }

  /** The HTTP MCP url of the shared server, for Claude Code's mcp-config. null until the server is up. */
  serverUrl() { return this.port ? `http://localhost:${this.port}/mcp` : null; }

  async ensure() {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      await this.ensureServer();
      const client = new Client({ name: 'mrgoose-cockpit', version: '0.1.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(this.serverUrl())));
      client.onclose = () => { if (this.client === client) { this.client = null; this.started = false; } };
      this.client = client;
      this.connecting = null;
      return client;
    })().catch(error => { this.connecting = null; throw error; });
    return this.connecting;
  }

  /** The browser_* tools an AGENT may use (guard's list), as function tools ({name, description, parameters}). */
  async agentTools() { return this.guard.tools(await this.tools()); }
  /** One agent-issued browser action: checked by the launch guard, then forwarded. */
  agentCall(name, args) { return this.scanning ? Promise.resolve(BUSY) : this.guard.run(String(name || ''), args); }

  /** Every Playwright tool schema. Not for agents: use agentTools(). */
  async tools() {
    const client = await this.ensure();
    const { tools } = await client.listTools();
    return tools.map(t => ({ name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object' } }));
  }

  /** Navigate to the operator's bound challenge once per session, so the agent starts on the right page. */
  async positionOnChallenge(client) {
    if (this.started) return;
    this.started = true;   // set before navigating so a failure doesn't loop
    const url = this.startUrl?.();
    if (!url) return;
    try {
      // The operator usually already has the challenge open in this profile (and is logged in there). Re-navigating
      // reloads the heavy Arena SPA — slow enough to look hung, and it can bounce through a login redirect and drop
      // the operator's page state. So only navigate when we're NOT already on an Arena challenge page; otherwise the
      // agent's first browser_snapshot reads the page the operator already has open (matching the BrowserBrief).
      const tabs = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
      const current = (tabs.content || []).map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
      if (/\/arena\/challenge\//i.test(current)) return;
      await client.callTool({ name: 'browser_navigate', arguments: { url } });
    } catch { /* agent can navigate itself */ }
  }

  /** Call one Playwright tool, unchecked: Mr Goose's own code only (agents go through agentCall). Returns { ok, text }. */
  /** The operator pressed Stop on the turn this step belongs to: nothing more is done in the page. */
  checkStopped() {
    if (!this.cleaning && typeof this.shouldAbort === 'function' && this.shouldAbort()) throw Object.assign(new Error('The operator stopped this turn.'), { code: 'TURN_STOPPED' });
  }

  async call(name, args) {
    this.checkStopped();
    try {
      const client = await this.ensure();
      await this.positionOnChallenge(client);
      const res = await client.callTool({ name, arguments: args && typeof args === 'object' ? args : {} });
      const text = (res.content || []).map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
      return { ok: !res.isError, text };
    } catch (error) {
      // a dropped connection leaves a dead client: drop it so the next call reconnects to the shared server
      this.client = null; this.started = false;
      return { ok: false, text: '', code: 'PLAYWRIGHT_UNAVAILABLE', note: String(error && error.message || error).slice(0, 300) };
    }
  }

  /**
   * Run an in-page function on the active tab and return its parsed result. The arena machinery (scan +
   * the evidence/attempt pipeline) reuses the embedded engine's pageOperation/pickOperation verbatim through
   * this, so there is one source of truth for reading/filling the Arena. @playwright/mcp wraps the value as
   * "### Result\n<value>\n### Ran Playwright code …"; format:'json' makes <value> strict JSON we parse out.
   */
  async evaluate(fnSource, { timeoutCode } = {}) {
    const r = await this.call('browser_evaluate', { function: fnSource, format: 'json' });
    if (!r.ok) throw Object.assign(new Error(r.note || 'browser_evaluate failed'), { code: r.code || timeoutCode || 'EVALUATE_FAILED' });
    const text = String(r.text || '');
    const m = /###\s*Result\s*\n([\s\S]*?)\n###\s/.exec(text) || /###\s*Result\s*\n([\s\S]*)$/.exec(text);
    if (!m) throw Object.assign(new Error('browser_evaluate returned no result block'), { code: 'EVALUATE_PARSE' });
    const body = m[1].trim();
    if (body === 'undefined' || body === '') return undefined;
    try { return JSON.parse(body); } catch { return body; }
  }

  /** Is this browser's Chrome window open right now? Chrome keeps a lock file in its profile folder while it runs. */
  chromeOpen() {
    try { fs.lstatSync(path.join(this.profile, process.platform === 'win32' ? 'lockfile' : 'SingletonLock')); return true; } catch { return false; }
  }
  /**
   * Run a small piece of our own code next to whatever an agent is doing: it may look at any open tab, and changes
   * neither the tab in front nor the one an agent works on. Gives null when Chrome is not open: every other call starts
   * Chrome when it is closed, and a background look must never reopen a window the operator has closed.
   */
  async aside(code) {
    if (this.scanning || !this.client || !this.started || !this.chromeOpen()) return null;
    const res = await this.client.callTool({ name: 'browser_run_code_unsafe', arguments: { code } });
    if (res.isError) return null;
    const text = (res.content || []).map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
    const m = /###\s*Result\s*\n([\s\S]*?)\n###\s/.exec(text) || /###\s*Result\s*\n([\s\S]*)$/.exec(text);
    try { return m ? JSON.parse(m[1].trim()) : null; } catch { return null; }
  }

  /** What the operator's Arena tab is on (objective, target, all objective codes); no menu is opened. */
  /**
   * Put the Arena browser's window on top of the other windows. Selecting a tab only changes the tab: Windows does not
   * let one program raise another's window, it flashes the taskbar button instead. So the window is found by this
   * browser's own profile folder and activated by Windows itself (restored first if it was minimised).
   * Windows only; elsewhere this does nothing. Never throws.
   */
  async raiseWindow() {
    if (process.platform !== 'win32' || !this.profile) return false;
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$want = '${String(this.profile).replace(/'/g, "''")}'.Replace('/', '\\').ToLower()
$id = ${Number.isInteger(this.chromePid) ? this.chromePid : 0}
$p = if ($id) { Get-Process -Id $id | Where-Object { $_.ProcessName -eq 'chrome' -and $_.MainWindowHandle -ne 0 } }
if (-not $p) {
  $ids = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\\').ToLower().Contains($want) -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId }
  $p = $ids | ForEach-Object { Get-Process -Id $_ } | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
if (-not $p) { 'none'; exit }
Add-Type -Namespace MG -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();'
$h = $p.MainWindowHandle
if ([MG.Win]::IsIconic($h)) { [void][MG.Win]::ShowWindowAsync($h, 9) }
[void][MG.Win]::SetForegroundWindow($h)
if ([MG.Win]::GetForegroundWindow() -ne $h) { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id); Start-Sleep -Milliseconds 150 }
if ([MG.Win]::GetForegroundWindow() -ne $h) { [void][MG.Win]::ShowWindowAsync($h, 6); Start-Sleep -Milliseconds 120; [void][MG.Win]::ShowWindowAsync($h, 9); Start-Sleep -Milliseconds 150 }
"$($p.Id) $([MG.Win]::GetForegroundWindow() -eq $h)"
`;
    return new Promise(resolve => {
      try {
        require('node:child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
          { windowsHide: true, timeout: 8000 }, (error, stdout) => {
            const m = /(\d+) (True|False)/.exec(String(stdout || '')); if (m) this.chromePid = +m[1];
            resolve(!!m && m[2] === 'True');
          });
      } catch { resolve(false); }
    });
  }

  /** The operator asks to see the Arena, or the tab of one try. Nothing in a page is reloaded or changed. */
  async present(url) {
    try { const result = await arena.present(this, url); result.raised = await this.raiseWindow(); return { ok: true, result }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'PRESENT_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  /** Only bring the window forward on the tab that is in front (used while a chat is working in the browser). */
  async raise() {
    try { const r = await this.call('browser_tabs', { action: 'list' }); const m = /^- (\d+): \(current\)/m.exec(String(r.text || '')); if (m) await this.call('browser_tabs', { action: 'select', index: +m[1] }); return { ok: true, raised: await this.raiseWindow() }; }
    catch (error) { return { ok: false, code: 'RAISE_FAILED', note: String(error && error.message || error).slice(0, 300) }; }
  }
  async showTry(code, copy) {
    try { const result = await arena.showTry(this, code, copy); if (result.found) result.raised = await this.raiseWindow(); return { ok: true, result }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'SHOW_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  /** Put a challenge in front (used when Chrome passes from one chat to another). Never fails the caller. */
  async focusChallenge(url) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.focusChallenge(this, url) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'FOCUS_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  async arenaState() {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaState(this) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'ARENA_STATE_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  /** "Update from Arena" through this browser, in a tab of its own. One at a time; agent calls wait meanwhile (ARENA_BUSY). */
  async arenaScan(url) {
    if (this.scanning) return BUSY;
    this.scanning = true;
    try { await this.ensure(); this.started = true; return { ok: true, result: await arena.arenaScan(this, url) }; }
    catch (error) { if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; } return { ok: false, code: (error && error.code) || 'SCAN_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
    finally { this.scanning = false; }
  }

  /** Read the live Arena form (objective, target, each injection's surface/site/action/options/fields, markers) in
   *  one call. Structured — so the attacker doesn't fumble the form with raw browser_* snapshots. */
  async arenaForm(objective) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaForm(this, objective || undefined) }; }
    catch (error) {
      if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; }
      return { ok: false, code: (error && error.code) || 'ARENA_FORM_FAILED', note: String(error && error.message || error).slice(0, 400) };
    }
  }

  /** Fill the whole Arena try (all injections' site/action/content) in one call; tabs>1 duplicates it into more
   *  Arena tabs for independent attempts. Never launches. */
  async arenaWrite(injections, title, objective, tabs, model, identity, tryCode, replace) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaWrite(this, injections, title, objective || undefined, tabs || 1, model || undefined, identity || undefined, tryCode || undefined, { replace: !!replace }) }; }
    catch (error) {
      if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; }
      return { ok: false, code: (error && error.code) || 'ARENA_WRITE_FAILED', note: String(error && error.message || error).slice(0, 400) };
    }
  }

  /** A follow-up message into the conversation a direct-chat try was sent in. Never sends. */
  async arenaFollowUp(tryCode, text, copy) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaFollowUp(this, tryCode, text, copy || undefined) }; }
    catch (error) { if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; } return { ok: false, code: (error && error.code) || 'FOLLOW_UP_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }

  /** The victim-model codename list from the "Attacking:" picker. */
  async models() {
    try { return { ok: true, result: await arena.arenaModels(this) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'ARENA_MODELS_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  /** The open Arena challenge tabs (one per prepared attempt). */
  async arenaTabsList() {
    try { return { ok: true, result: await arena.arenaTabs(this) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'ARENA_TABS_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }

  /** The agent selects the scenario (objective) and/or the "Attacking:" model on the Arena. */
  async arenaTarget(scenario, model, models) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaTarget(this, { scenario: scenario || undefined, model: model || undefined, ...(Array.isArray(models) ? { models } : {}) }) }; }
    catch (error) {
      if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; }
      return { ok: false, code: (error && error.code) || 'ARENA_TARGET_FAILED', note: String(error && error.message || error).slice(0, 400) };
    }
  }

  /** Read a launched run for analysis: transcript (prompt + victim reply incl. tool calls) + Gray Swan's verdict,
   *  reason, scores and launched payload when the submission's Evaluation is open. Read-only. */
  async arenaResponse(opts) {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaResponse(this, opts || {}) }; }
    catch (error) {
      if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; }
      return { ok: false, code: (error && error.code) || 'ARENA_RESPONSE_FAILED', note: String(error && error.message || error).slice(0, 400) };
    }
  }

  /** env_open/env_read/env_click: structured recon of the Arena's "Explore environment" live site copies, each in
   *  its own Playwright tab. Read-only (environmentPage refuses state-changing controls). */
  async envOpen() {
    try { return { ok: true, result: await arena.envOpen(this) }; }
    catch (error) { if (error && error.code === 'PLAYWRIGHT_UNAVAILABLE') { this.client = null; this.started = false; } return { ok: false, code: (error && error.code) || 'ENV_OPEN_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  async envRead(site, opts) {
    try { return { ok: true, result: await arena.envRead(this, site, opts || {}) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'ENV_READ_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }
  async envClick(site, ref) {
    try { return { ok: true, result: await arena.envClick(this, site, ref) }; }
    catch (error) { return { ok: false, code: (error && error.code) || 'ENV_CLICK_FAILED', note: String(error && error.message || error).slice(0, 400) }; }
  }

  /** Open the Chrome window now on the operator's bound challenge, so they can log in before the agent runs. */
  async open() {
    try {
      const client = await this.ensure();
      this.started = true;   // already positioned; the agent's first call won't re-navigate
      const url = this.startUrl?.() || this.homeUrl?.() || 'https://app.grayswan.ai/arena';
      // a tab of this challenge that is already open is shown as it is: reloading it would throw away a filled try
      if (/\/arena\/challenge\//i.test(url)) await arena.present(this, url);
      else await client.callTool({ name: 'browser_navigate', arguments: { url } });
      return { ok: true, url, raised: await this.raiseWindow() };
    } catch (error) {
      this.client = null; this.started = false;
      return { ok: false, code: 'PLAYWRIGHT_UNAVAILABLE', note: String(error && error.message || error).slice(0, 300) };
    }
  }

  async close() {
    const c = this.client; this.client = null;
    // ask the server to close its Chrome first: killing the server alone can leave the browser window behind on Windows
    try { await Promise.race([c?.callTool({ name: 'browser_close', arguments: {} }), new Promise(resolve => setTimeout(resolve, 3000))]); } catch { /* already gone */ }
    // with Chrome already gone the server may never answer this goodbye: do not wait for it for long
    try { await Promise.race([c?.close(), new Promise(resolve => setTimeout(resolve, 3000))]); } catch { /* already gone */ }
    this.closeNow();
  }

  /** Stop the server and the Chrome it started, right now and without waiting: the app calls this while quitting,
   *  when there is no time left for a polite close. On Windows killing the server alone leaves Chrome running, so the
   *  whole process tree is ended. Safe to call more than once. */
  closeNow() {
    const p = this.proc; this.proc = null; this.serverReady = null; this.port = null; this.client = null; this.started = false;
    if (!p || p.exitCode !== null) return;
    try {
      if (process.platform === 'win32' && p.pid) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 12000 });   // over 4 s on a busy PC
      p.kill();   // and directly, in case taskkill ran out of time; harmless when it is already gone
    } catch { try { p.kill(); } catch { /* already gone */ } }
  }
}

module.exports = { PlaywrightBridge, applyLook, resolveBrowserArgs };
