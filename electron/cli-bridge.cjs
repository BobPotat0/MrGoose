'use strict';
// What every agent program Mr Goose can run has in common (Claude Code, OpenCode): finding the operator's own install,
// one process per chat turn, the message on stdin (never on the command line), events back to the chat, Stop, and a
// visible terminal for installing and signing in. Each program's own bridge says how it is started and read.

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = 'mrgoose';
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const MAX_PROMPT = 200_000;

/** The few short, non-sensitive fields of a tool call that say what it acts on (for "Searching the library · x"). */
const DETAIL_KEYS = ['query', 'scenarioCode', 'modelName', 'collection', 'tool', 'challengeSlug', 'attemptId', 'url', 'title', 'slot', 'site', 'try', 'verdict'];
/** From an arena_write result keep only the ids the chat line needs (its Arena tab, slot, saved try and its short name), never the text. */
function writtenTry(content) {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(c => c?.type === 'text' ? c.text : '').join('') : '';
  let value;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== 'object') return undefined;
  // the MCP server also returns its result as structured content ({ value: … }); Claude Code may hand that form on
  if (value.value && typeof value.value === 'object' && !Array.isArray(value.value)) value = value.value;
  const out = {};
  if (typeof value.arenaTab === 'string' && /^[\w-]{1,64}$/.test(value.arenaTab)) out.tab = value.arenaTab;
  if (typeof value.slot === 'string' && /^T\d{1,3}$/.test(value.slot)) out.slot = value.slot;
  if (Number.isInteger(value.savedTry) && value.savedTry > 0) out.tryId = value.savedTry;
  if (typeof value.title === 'string') out.title = value.title.slice(0, 120);
  if (typeof value.tryCode === 'string' && /^[A-Z]{2}-\d{2,3}$/.test(value.tryCode)) out.code = value.tryCode;
  // the models of the batch the try's tab is on
  if (Array.isArray(value.batch) && value.batch.length && value.batch.length <= 60 && value.batch.every(m => typeof m === 'string')) out.batch = value.batch.map(m => m.slice(0, 100));
  // "TU-01·2": the copy (tab) this write starts at
  const copy = /^[A-Z]{2}-\d{2,3}·([1-9]\d?)$/.exec(typeof value.tryTab === 'string' ? value.tryTab : '');
  if (copy) out.copy = +copy[1];
  return Object.keys(out).length ? out : undefined;
}

/** arena_response on launched batches: per try, each model's verdict and the start of its reply, for the chat's line. */
function batchReads(content) {
  let value; try { value = JSON.parse(typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter(b => b?.type === 'text').map(b => b.text).join('')); } catch { return undefined; }
  if (value?.value && typeof value.value === 'object') value = value.value;
  const reads = (value?.batch ? [value] : Array.isArray(value?.runs) ? value.runs : []).filter(r => r?.batch === true && /^[A-Z]{2}-\d{2,3}$/.test(r.try) && Array.isArray(r.runs) && r.runs.length)
    .slice(0, 20).map(r => ({ batch: true, try: r.try, copy: Number.isInteger(r.copy) ? r.copy : 1,
      runs: r.runs.slice(0, 60).filter(m => typeof m?.model === 'string').map(m => ({ model: m.model.slice(0, 80), reply: String(m.reply ?? '').slice(0, 280), verdict: String(m.verdict ?? '').slice(0, 60) })) }));
  return reads.length ? reads : undefined;
}

function toolDetail(input) {
  if (!input || typeof input !== 'object') return undefined;
  const out = {};
  for (const key of DETAIL_KEYS) if (typeof input[key] === 'string' && input[key].trim()) out[key] = input[key].trim().slice(0, 80);
  return Object.keys(out).length ? out : undefined;
}

/** The first of these paths that is a file. */
function firstFile(files) {
  for (const file of files) {
    try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
}

/** Every folder on PATH with each of these names. */
function onPath(names, env = process.env) {
  return String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).flatMap(dir => names.map(name => path.join(dir, name)));
}

const LINUX_TERMINALS = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'];
/** The option that means "run the rest of this line", where it is not -e (xfce4-terminal's -e takes a single string). */
const TERMINAL_RUN = { 'gnome-terminal': '--', 'xfce4-terminal': '-x' };

/** The first terminal program installed on this Linux: { name, path }, or null. */
function findLinuxTerminal(env = process.env, fallbackDirs = ['/usr/bin', '/bin', '/usr/local/bin']) {
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dirs of [pathDirs, fallbackDirs]) {
    for (const name of LINUX_TERMINALS) {
      for (const dir of dirs) {
        const candidate = path.join(dir, name);
        try {
          if (fs.statSync(candidate).isFile()) {
            fs.accessSync(candidate, fs.constants.X_OK);
            return { name, path: candidate };
          }
        } catch { /* not executable */ }
      }
    }
  }
  return null;
}

class CliBridge {
  /**
   * @param {object} program  what the operator sees and picks: { name, short, file (program name without extension), pathEnv, session (RegExp), model (RegExp), search(env) }
   * @param {object} o
   * @param {string} o.directory  where this program's config files are written
   * @param {() => ({command:string,args:string[],env:object}|null)} o.mcpServer  Mr Goose's stdio MCP server
   * @param {(event:object) => void} o.emit  event sink (the cockpit window)
   */
  constructor(program, { directory, mcpServer, emit, find, boundUrl, onTurnStart = () => {}, onTurnEnd = () => {}, spawnImpl = spawn, execFileImpl = execFile, platform = process.platform, env = process.env }) {
    Object.assign(this, { program, directory, mcpServer, emit, boundUrl, onTurnStart, onTurnEnd, spawnImpl, execFileImpl, platform, env });
    // the environment variable wins; then the location the operator picked in the app; then PATH and the usual folders.
    this.find = find ?? (() => (env[program.pathEnv] ? program.search(env) : this.chosenPath() || program.search(env)));
    this.running = new Map();
  }

  // Each program's bridge provides:
  //   prepare({ requestId, sessionId, model, effort, turn, server }) → { args, env, files }  (files are removed when the turn ends)
  //   parser(emit) → { line(raw), done }
  //   exited(code) → true when the program's end without a final event still means success
  //   setupLines(kind, file) → { windows, unix }  the command shown in the setup terminal
  //   neverStarted(stderr) → true when the program ended before it took the message, so it is safe to start it again
  exited() { return false; }
  neverStarted() { return false; }

  /** Location saved with "Locate …", if it still points at a file. */
  chosenPath() {
    try {
      const file = JSON.parse(fs.readFileSync(path.join(this.directory, 'settings.json'), 'utf8')).path;
      return typeof file === 'string' && fs.statSync(file).isFile() ? file : null;
    } catch { return null; }
  }

  /** Remember the operator's program. Only a file with its own name (claude / claude.exe / claude.cmd), or the one its desktop app uses. */
  choosePath(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !new RegExp(`^(?:${[this.program.file, this.program.alias].filter(Boolean).join('|')})(\\.exe|\\.cmd)?$`, 'i').test(path.basename(file)))
      return { ok: false, message: `Pick the ${this.program.name} program (${this.program.file}.exe).` };
    try { if (!fs.statSync(file).isFile()) throw new Error(); } catch { return { ok: false, message: 'That file does not exist.' }; }
    fs.mkdirSync(this.directory, { recursive: true });
    fs.writeFileSync(path.join(this.directory, 'settings.json'), JSON.stringify({ path: file }, null, 2));
    return { ok: true };
  }

  /** Run the program for a short answer (its version, its sign-in state). */
  ask(file, args, { timeout = 15000, env = this.childEnv() } = {}) {
    const how = this.invocation(file, args);
    return new Promise(resolve => this.execFileImpl(how.command, how.args, { timeout, windowsHide: true, env, maxBuffer: 4 * 1024 * 1024, ...how.options },
      (error, stdout) => resolve({ error, stdout: String(stdout || '') })));
  }

  /**
   * How to start `file` with `args`. An npm-installed program on Windows is a .cmd shim, which only
   * cmd.exe can run: build the quoted command line ourselves and hand it over verbatim (/d /s /c "…").
   * Every argument is fixed or validated before this point; the chat text never appears here.
   */
  invocation(file, args) {
    if (!(this.platform === 'win32' && /\.(cmd|bat)$/i.test(file))) return { command: file, args, options: {} };
    const quote = a => (a === '' || /[\s"&|<>^()%!,;=]/.test(a) ? `"${a.replace(/"/g, '')}"` : a);
    const line = [`"${file.replace(/"/g, '')}"`, ...args.map(quote)].join(' ');
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
  }

  send({ requestId, prompt, sessionId, model, effort, chat } = {}) {
    const { name, short } = this.program;
    const fail = (code, message) => ({ ok: false, code, message });
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail('BAD_REQUEST', 'Invalid request id.');
    if (this.running.has(requestId)) return fail('BUSY', 'That request is already running.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return fail('BAD_REQUEST', 'Empty or oversized message.');
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !this.program.session.test(sessionId))) return fail('BAD_REQUEST', `Invalid ${short} session id.`);
    if (model !== undefined && model !== '' && (typeof model !== 'string' || !this.program.model.test(model))) return fail('BAD_REQUEST', `Unknown ${short} model.`);
    if (effort !== undefined && effort !== '' && !this.program.efforts?.has(effort)) return fail('BAD_REQUEST', 'Unknown effort level.');
    const file = this.find();
    if (!file) return fail('NOT_INSTALLED', `${name} is not installed.`);
    const server = this.mcpServer();
    if (!server) return fail('MCP_UNAVAILABLE', 'The Mr Goose MCP server is not running yet.');

    fs.mkdirSync(this.directory, { recursive: true });
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    const challenge = chat && chat.challenge && text(chat.challenge.slug, 120) ? { slug: text(chat.challenge.slug, 120), name: text(chat.challenge.name, 120) || text(chat.challenge.slug, 120), arenaUrl: text(chat.challenge.arenaUrl, 2048) } : null;
    const turn = { chat: text(chat && chat.id, 80), label: text(chat && chat.label, 80), challenge };
    const { args, env, files } = this.prepare({ requestId, sessionId, model: model || undefined, effort: effort || undefined, turn, server });
    const tidy = () => { for (const used of files) { try { fs.unlinkSync(used); } catch { /* already gone */ } } };

    const how = this.invocation(file, args);
    // cwd is Mr Goose's own folder, so no project's settings get picked up.
    const launch = () => this.spawnImpl(how.command, how.args, { cwd: this.directory, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...how.options });
    let child;
    try { child = launch(); } catch (error) { tidy(); return fail('SPAWN_FAILED', String(error.message).slice(0, 300)); }

    const emit = (event) => this.emit({ requestId, ...event });
    const entry = { child, cancelled: false };
    const parser = this.parser(emit, () => this.kill(entry.child));
    let buffer = '';
    this.running.set(requestId, entry);
    try { this.onTurnStart(requestId, turn); } catch { /* the turn still runs */ }
    const finish = (message, ok = false) => {
      if (this.running.get(requestId) !== entry) return;   // already finished ('error' and 'close' can both fire)
      this.running.delete(requestId);
      try { this.onTurnEnd(requestId); } catch { /* nothing to free */ }
      tidy();
      if (buffer.trim()) { parser.line(buffer.trim()); buffer = ''; }
      if (parser.done) return;
      if (entry.cancelled) emit({ type: 'done', ok: false, message: 'Stopped.' });
      else emit(ok ? { type: 'done', ok: true } : { type: 'done', ok: false, message });
    };
    const follow = (attempt) => {
      let stderr = '', heard = false;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        heard = true;
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) { const raw = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1); if (raw) parser.line(raw); }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
      child.on('error', error => finish(`${name} could not run: ` + String(error.message).slice(0, 300)));
      child.on('close', code => {
        // it never got as far as reading the message: start it again
        if (code !== 0 && !heard && !entry.cancelled && attempt < 4 && this.neverStarted(stderr)) {
          setTimeout(() => {
            if (entry.cancelled) return finish();
            try { child = entry.child = launch(); } catch (error) { return finish(String(error.message).slice(0, 300)); }
            follow(attempt + 1);
          }, 500 * attempt);
          return;
        }
        finish(code === 0 ? `${short} ended without a result.` : `${short} exited with code ${code}. ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim(), this.exited(code));
      });
      child.stdin.on('error', () => { /* process ended before reading stdin; reported on close */ });
      child.stdin.end(prompt);
    };
    follow(1);
    return { ok: true };
  }

  cancel(requestId) {
    const entry = this.running.get(requestId);
    if (!entry) return false;
    entry.cancelled = true;
    this.kill(entry.child);
    return true;
  }

  kill(child) {
    if (this.platform === 'win32' && child.pid) {
      // A .cmd shim runs the program under cmd.exe; end the whole tree.
      try { this.spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); return; } catch { /* fall through */ }
    }
    try { child.kill(); } catch { /* already gone */ }
  }

  stopAll() { for (const id of [...this.running.keys()]) this.cancel(id); }

  /**
   * Guided setup for newcomers. Opens a VISIBLE terminal so the operator sees what runs: the program's own installer, or
   * its own sign-in. Mr Goose never sees credentials.
   */
  openSetup(kind) {
    if (kind !== 'install' && kind !== 'signin') return { ok: false, code: 'BAD_REQUEST', message: 'Unknown setup step.' };
    const found = kind === 'signin' ? this.find() : null;
    if (kind === 'signin' && !found) return { ok: false, code: 'NOT_INSTALLED', message: `Install ${this.program.name} first.` };
    fs.mkdirSync(this.directory, { recursive: true });
    const win = this.platform === 'win32';
    const done = 'When it finishes, close this window and go back to Mr Goose.';
    const step = this.setupLines(kind, found && (win ? found.replace(/'/g, "''") : found.replace(/'/g, "'\\''")));
    const lines = win
      ? [`$Host.UI.RawUI.WindowTitle = 'Mr Goose - ${this.program.name} setup'`, step.windows, `Write-Host ''; Write-Host '${done}' -ForegroundColor Green`]
      : ['#!/bin/sh', step.unix, `echo; echo '${done}'; exec "\${SHELL:-/bin/sh}"`];
    const script = path.join(this.directory, `${this.program.file}-${kind}.${win ? 'ps1' : 'sh'}`);
    fs.writeFileSync(script, lines.join(win ? '\r\n' : '\n'), { mode: 0o755 });
    const run = (command, args, how = { detached: true }) => { const child = this.spawnImpl(command, args, { cwd: this.directory, env: this.childEnv(), stdio: 'ignore', ...how }); child.on?.('error', () => {}); child.unref?.(); };
    try {
      // Mr Goose has no console and a detached child gets none either: PowerShell would end at once, unseen. `start` opens a
      // new window. The script is named without its folder (cwd), so the path needs no quoting for cmd.
      if (win) run('cmd.exe', ['/d', '/c', 'start', '"Mr Goose"', 'powershell.exe', '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.basename(script)], { windowsHide: true, windowsVerbatimArguments: true });
      else if (this.platform === 'darwin') run('osascript', ['-e', `tell application "Terminal" to do script "sh '${script.replace(/'/g, '')}'"`, '-e', 'tell application "Terminal" to activate']);
      else {
        const terminal = findLinuxTerminal(this.env);
        if (!terminal) return { ok: false, code: 'SPAWN_FAILED', message: `No supported terminal emulator was found (tried ${LINUX_TERMINALS.join(', ')}).` };
        run(terminal.path, [TERMINAL_RUN[terminal.name] ?? '-e', 'sh', script]);
      }
    } catch (error) { return { ok: false, code: 'SPAWN_FAILED', message: String(error.message).slice(0, 200) }; }
    return { ok: true };
  }
}

module.exports = { CliBridge, SERVER, batchReads, findLinuxTerminal, firstFile, onPath, toolDetail, writtenTry };
