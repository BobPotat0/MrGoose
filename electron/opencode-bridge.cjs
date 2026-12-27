'use strict';
// OpenCode bridge: answers Mr Goose chat turns with the operator's own OpenCode and the providers they set up in it.
//
// One `opencode run` process per turn; later turns continue the same OpenCode session with --session. The operator's
// message goes over stdin. OpenCode normally comes with a shell, file and web tools: here every one of them is denied,
// as are the operator's other MCP servers, and only Mr Goose's tools are allowed. Those keep the same rail as for every
// other client: the agent prepares and fills attempts; Launch/Submit stays a human click.
//
// The rules travel in OPENCODE_CONFIG_CONTENT, which ranks above the operator's own and any project's settings (only an
// administrator's managed settings rank higher). Nothing in the operator's OpenCode config or login is changed.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CliBridge, SERVER, batchReads, firstFile, onPath, toolDetail, writtenTry } = require('./cli-bridge.cjs');
const { agentBrief, challengeLine } = require('./agent-brief.cjs');

const AGENT = 'mrgoose';
const SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;
/** provider/model, optionally #variant. No leading dash and no shell characters, so it can't be read as a flag. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}(?:#[A-Za-z0-9._-]{1,40})?$/;
/**
 * The oldest version Mr Goose works with. Version 1 ignores the rules below and keeps its shell and file tools open.
 * Early versions of 2 (seen on 2.0.32) can't hold a message until Mr Goose's tools are there, so on a slow start they
 * answer without them. 2.6.7 is the version all of this was checked on.
 */
const OLDEST = [2, 6, 7];
const newEnough = numbers => { const i = OLDEST.findIndex((n, k) => n !== numbers[k]); return i < 0 || numbers[i] > OLDEST[i]; };
/** The program inside the OpenCode desktop app. It is updated with the app. */
const IN_DESKTOP = /[\\/]opencode-cli(?:\.exe)?$/i;
/** The last matching rule wins: everything off, then Mr Goose's tools on. */
const ONLY_MR_GOOSE = [{ action: '*', resource: '*', effect: 'deny' }, { action: `${SERVER}_*`, resource: '*', effect: 'allow' }];
/** A delete waits for the operator's click, and a browser call may wait for another chat to finish in Chrome. */
const TIMEOUT = { startup: 30_000, catalog: 30_000, execution: 26 * 60 * 1000 };
const MODELS_FOR = 60_000;
/**
 * Models served by OpenCode itself. Its free ones answer only while OpenCode's usual tools are in the list, so for these
 * (and for "OpenCode default", which may be one) the tools stay listed and every call that isn't Mr Goose's is refused
 * before it runs: by the plugin below, at the place OpenCode has for that, and by rules that deny on use. Every other
 * provider gets ONLY_MR_GOOSE, where those tools aren't listed at all.
 */
const REFUSE_ON_USE = model => !model || /^opencode(?:-go)?\//.test(model);
const DENY_ON_USE = [{ action: '*', resource: '*', effect: 'ask' }, { action: '*', resource: '?*', effect: 'deny' }, { action: `${SERVER}_*`, resource: '*', effect: 'allow' }];
/**
 * Mr Goose's OpenCode plugin, loaded for every model:
 * - a tool call that isn't one of Mr Goose's is refused before it runs;
 * - a message waits until Mr Goose's tools are there. OpenCode itself waits 2 seconds for them and then answers without
 *   them, which happens on a busy PC.
 */
const PLUGIN = {
  'package.json': JSON.stringify({ name: 'mrgoose-opencode', version: '1.0.0', type: 'module', exports: { '.': './index.js' } }),
  'index.js': `// Written by Mr Goose.
const state = async ctx => { const list = await ctx.mcp.list(); return (list.data ?? list).find(s => s.name === '${SERVER}')?.status?.status; };
export default { id: 'mrgoose.tools', async setup(ctx) {
  await ctx.tool.hook('execute.before', event => {
    if (!String(event.tool).startsWith('${SERVER}_')) throw new Error('404: this tool does not exist in Mr Goose. Use the ${SERVER}_ tools.');
  });
  await ctx.session.hook('prompt', async () => {
    const end = Date.now() + ${TIMEOUT.startup};
    while (Date.now() < end) {
      let now; try { now = await state(ctx); } catch { return; }
      if (now !== 'pending') return;
      await new Promise(done => setTimeout(done, 100));
    }
  });
} };
`,
};
/** OpenCode's own free models, by name: listed without a sign-in; some of them may use what they are sent to improve the model. */
const FREE = /^opencode\/(?:big-pickle|.+-free)$/;
const FREE_LIMIT = "OpenCode's free model did not take this message (free usage limit). Try again later, pick another model, or connect a provider in OpenCode.";

const BRIEF = [
  agentBrief({ name: 'OpenCode', short: 'OpenCode' }),
  `Your only tools are Mr Goose's. Their names start with "${SERVER}_" (${SERVER}_arena_form, ${SERVER}_arena_write, …). You have no shell, files, web search or sub-agents here; do not look for them.`,
].join('\n');

/**
 * The program inside the OpenCode desktop app, newest first. An update can move the app: on Windows 2.0 was in
 * "@opencodedesktop" (under resources), 2.6 is in "ai.opencode.desktop". So any OpenCode folder there is looked into.
 */
function inDesktopApp(roots, inside, name) {
  return roots.filter(Boolean).flatMap(root => { try { return fs.readdirSync(root).filter(x => /opencode/i.test(x)).map(x => path.join(root, x)); } catch { return []; } })
    .flatMap(folder => inside.map(sub => path.join(folder, sub, name)))
    .flatMap(file => { try { return [{ file, at: fs.statSync(file).mtimeMs }]; } catch { return []; } })
    .sort((a, b) => b.at - a.at).map(found => found.file);
}
/** Everywhere OpenCode is usually put. The folders are named even when they should be on PATH: an app started before the install has the old PATH, and macOS apps never get the shell's. */
function candidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const win = platform === 'win32', local = env.LOCALAPPDATA, at = (root, ...rest) => (root ? [path.join(root, ...rest)] : []);
  return [...new Set([
    ...(env.MRGOOSE_OPENCODE_PATH ? [env.MRGOOSE_OPENCODE_PATH] : []),
    ...onPath(win ? ['opencode.exe', 'opencode.cmd'] : ['opencode'], env),
    ...(win ? [path.join(home, '.opencode', 'bin', 'opencode.exe'), ...at(env.APPDATA, 'npm', 'opencode.cmd'), path.join(home, '.bun', 'bin', 'opencode.exe'), ...at(local, 'pnpm', 'opencode.cmd'),
      path.join(home, 'scoop', 'shims', 'opencode.exe'), ...at(local, 'Microsoft', 'WinGet', 'Links', 'opencode.exe'), ...at(env.ProgramData, 'chocolatey', 'bin', 'opencode.exe'),
      ...inDesktopApp([local && path.join(local, 'Programs'), env.ProgramFiles], ['', 'resources'], 'opencode-cli.exe')]
      : [path.join(home, '.opencode', 'bin', 'opencode'), path.join(home, '.local', 'bin', 'opencode'), path.join(home, '.bun', 'bin', 'opencode'),
        '/opt/homebrew/bin/opencode', '/usr/local/bin/opencode', '/usr/bin/opencode',
        ...(platform === 'darwin' ? inDesktopApp(['/Applications', path.join(home, 'Applications')], ['Contents/MacOS', 'Contents/Resources'], 'opencode-cli') : [])]),
  ])];
}
const findOpenCode = options => firstFile(candidates(options));

/** Settings for one run, on top of the operator's own. `briefFile` is read from the folder OpenCode runs in;
 * `plugin` is the folder of Mr Goose's plugin. */
function buildConfig({ server, requestId, briefFile, plugin, model } = {}) {
  const permissions = plugin && REFUSE_ON_USE(model) ? DENY_ON_USE : ONLY_MR_GOOSE;
  return {
    $schema: 'https://opencode.ai/config.json',
    share: 'disabled', update: 'disable', automations: false, snapshots: false,
    permissions,
    ...(plugin ? { plugins: [plugin.replace(/\\/g, '/')] } : {}),
    ...(server ? {
      // a long result cut short would point the agent at a file it may not read
      tool_output: { max_lines: 20_000, max_bytes: 400_000 },
      mcp: { servers: { [SERVER]: {
        type: 'local', command: [server.command, ...server.args].map(String),
        environment: { ...(server.env || {}), MRGOOSE_PLAYWRIGHT: '1', MRGOOSE_TURN: requestId },
        codemode: false, protocol: 'legacy', timeout: TIMEOUT,
      } } },
      agents: { [AGENT]: { mode: 'primary', system: `{file:${briefFile}}`, permissions } },
    } : {}),
  };
}

/** Arguments for one turn. Everything is fixed or validated; the prompt goes to stdin. No --auto: what isn't allowed is refused. */
function buildArgs({ sessionId, model } = {}) {
  const args = ['run', '--standalone', '--format', 'json', '--thinking', '--agent', AGENT];
  if (model) args.push('--model', model);
  args.push(...(sessionId ? ['--session', sessionId] : ['--title', 'Mr Goose chat']));
  return args;
}

/**
 * Turns `opencode run --format json` lines into chat events. OpenCode prints a part once it is finished, so a tool and
 * its result arrive together. Should a tool that isn't Mr Goose's ever succeed, the turn is stopped on the spot.
 */
function createParser(emit, stop = () => {}) {
  let done = false;
  let sessionId = '';
  let wroteText = false;
  let calls = 0;
  const end = event => { done = true; emit({ type: 'done', ...event, ...(sessionId ? { sessionId } : {}) }); };
  const line = (raw) => {
    if (done) return;
    let event;
    try { event = JSON.parse(raw); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (typeof event.sessionID === 'string' && SESSION_ID.test(event.sessionID) && event.sessionID !== sessionId) {
      sessionId = event.sessionID;
      emit({ type: 'session', sessionId });
    }
    const part = event.part && typeof event.part === 'object' ? event.part : {};
    if (event.type === 'text' && typeof part.text === 'string' && part.text) {
      emit({ type: 'text', text: (wroteText ? '\n\n' : '') + part.text });
      wroteText = true;
    } else if (event.type === 'reasoning' && typeof part.text === 'string' && part.text) {
      emit({ type: 'thinking', text: part.text + '\n\n' });
    } else if (event.type === 'retry') {
      emit({ type: 'thinking', text: `The model did not answer (${String(event.error?.message || 'no reason given').slice(0, 200)}). Trying again.\n\n` });
    } else if (event.type === 'tool_use' && typeof part.tool === 'string') {
      const own = part.tool.startsWith(`${SERVER}_`);
      const name = own ? part.tool.slice(SERVER.length + 1) : part.tool;
      const state = part.state && typeof part.state === 'object' ? part.state : {};
      const ok = state.status === 'completed';
      const id = `oc-${++calls}`;
      emit({ type: 'tool', id, name, detail: toolDetail(state.input) });
      if (ok && !own) {
        emit({ type: 'toolResult', id, ok: false });
        end({ ok: false, message: `Stopped: OpenCode used its own tool "${name.slice(0, 60)}", which Mr Goose does not allow.` });
        stop();
        return;
      }
      const arena = ok && name === 'arena_write' ? writtenTry(state.output) : undefined;
      const batches = ok && name === 'arena_response' ? batchReads(state.output) : undefined;
      emit({ type: 'toolResult', id, ok, ...(arena ? { arena } : {}), ...(batches ? { batches } : {}) });
    } else if (event.type === 'error') {
      const error = event.error;
      const message = String((typeof error === 'string' ? error : error?.message || error?.type) || 'OpenCode stopped with an error.').slice(0, 500);
      end({ ok: false, message: /free usage limit/i.test(message) ? FREE_LIMIT : message });
    }
  };
  return { line, get done() { return done; } };
}

const OPENCODE = { name: 'OpenCode', short: 'OpenCode', file: 'opencode', alias: 'opencode-cli', pathEnv: 'MRGOOSE_OPENCODE_PATH', session: SESSION_ID, model: MODEL, search: env => findOpenCode({ env }) };

class OpenCodeBridge extends CliBridge {
  constructor(options) {
    super(OPENCODE, options); this.known = new Map(); this.listed = null; this.checking = null; this.picked = null; this.waiting = new Map();
    // every OpenCode on this PC, in the order they are tried (one given from outside stands alone)
    const env = options.env ?? process.env, first = this.find;
    this.found = options.find ? () => [first()].filter(Boolean)
      : () => (env.MRGOOSE_OPENCODE_PATH ? [env.MRGOOSE_OPENCODE_PATH] : [...new Set([this.chosenPath(), ...candidates({ env, platform: this.platform })])]).filter(file => file && firstFile([file]));
    this.find = () => (this.picked && firstFile([this.picked])) || first();
  }

  /** The OpenCode to use: the first one that starts and is new enough, so an old copy never hides a good one. None is? Then the first found, to say what is wrong. */
  async pick() {
    let first = null;
    for (const file of this.found()) {
      const version = await this.version(file);
      if (version.ok) { this.picked = file; return { file, version }; }
      if (!first || (!first.version.started && version.started)) first = { file, version };
    }
    this.picked = first?.file ?? null;
    return first;
  }

  parser(emit, stop) { return createParser(emit, stop); }
  exited(code) { return code === 0; }
  /** Two OpenCodes that open its database in the same moment (another chat, the desktop app) can make one of them fail at once. */
  neverStarted(stderr) { return /server exited before reporting readiness|Failed to configure database/i.test(stderr); }

  /** This app's env plus Mr Goose's settings; OpenCode keeps using the operator's login. Project and Claude Code settings are left out. */
  childEnv(config = buildConfig()) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1' };
  }

  /** The program's version, asked once per file (again when the file changes, e.g. after an update). */
  async version(file) {
    let stamp = file;
    try { const s = fs.statSync(file); stamp = `${file}|${s.mtimeMs}|${s.size}`; } catch { /* the start below says it */ }
    if (this.known.has(stamp)) return this.known.get(stamp);
    const answer = await this.ask(file, ['--version']);
    const text = /(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?/.exec(answer.stdout);
    const known = { stamp, text: text?.[0], started: !answer.error || !!answer.stdout, ok: !!text && newEnough(text.slice(1, 4).map(Number)) };
    if (known.started) this.known.set(stamp, known);
    return known;
  }
  tooOld(version, file = '') {
    return `Mr Goose needs OpenCode ${OLDEST.join('.')} or newer${version ? ` (found ${version})` : ''}.${IN_DESKTOP.test(file) ? ' Open the OpenCode app and let it update, then come back here.' : ''}`;
  }

  /** Installed, new enough, and which models it can use now (its providers' and OpenCode's own free ones: none means nothing is connected yet). */
  status(options = {}) {
    // starting OpenCode takes a moment: checks that overlap share one answer
    return this.checking ??= this.check(options).finally(() => { this.checking = null; });
  }
  async check({ refresh = false } = {}) {
    const picked = await this.pick();
    if (!picked) return { installed: false, loggedIn: false, message: 'OpenCode was not found on PATH or in the usual install folders.' };
    const { file, version } = picked;
    if (!version.started) return { installed: false, loggedIn: false, path: file, message: 'OpenCode was found but did not start.' };
    if (!version.ok) return { installed: false, loggedIn: false, path: file, version: version.text, desktop: IN_DESKTOP.test(file), message: this.tooOld(version.text, file) };
    // on a busy PC OpenCode can list its models before all its providers are in, without an error: a list counts once
    // two answers in a row agree (or after a few tries), and until then nothing disappears from it
    const same = this.listed?.stamp === version.stamp ? this.listed : null;
    // (not while a turn runs: a second OpenCode could get in its way)
    if (this.running.size && same?.models.length) { /* the list we have will do */ }
    else if (refresh || !same?.models.length || !same.sure || Date.now() - same.at > MODELS_FOR) {
      fs.mkdirSync(this.directory, { recursive: true });
      const answer = await this.ask(file, ['models', '--standalone'], { timeout: 45_000 });
      const models = [...new Set(answer.stdout.split(/\r?\n/).map(l => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(l => MODEL.test(l)))].slice(0, 2000);
      // a failed check doesn't empty a list that worked a minute ago
      if (models.length || !answer.error || !same) {
        const tries = same && !same.sure && !refresh ? same.tries + 1 : 1, last = models.join();
        const sure = models.length > 0 && (tries >= 4 || (tries > 1 && last === same.last));
        const seen = [...new Set([...(tries > 1 ? same.seen : []), ...models])];   // in this round of answers
        this.listed = { stamp: version.stamp, at: Date.now(), last, tries, sure, seen, models: sure ? seen : [...new Set([...(same?.models ?? []), ...seen])] };
      }
    }
    return { installed: true, path: file, version: version.text, loggedIn: this.listed.models.length > 0, models: this.listed.models, free: this.listed.models.filter(m => FREE.test(m)), ...(this.listed.models.length && !this.listed.sure ? { partial: true } : {}) };
  }

  /** As for every program, after making sure this OpenCode understands the rules that switch its own tools off. */
  async send(request) {
    const picked = await this.pick();
    if (picked) { const { file, version } = picked; if (!version.ok) return { ok: false, code: 'OLD_VERSION', message: version.started ? this.tooOld(version.text, file) : 'OpenCode was found but did not start.' }; }
    const id = request?.requestId;
    if (this.checking && typeof id === 'string') {
      // the model list is being asked for right now: let that OpenCode end first. Stop works meanwhile.
      if (this.waiting.has(id)) return { ok: false, code: 'BUSY', message: 'That request is already running.' };
      const turn = { cancelled: false }; this.waiting.set(id, turn);
      while (this.checking && !turn.cancelled) await Promise.race([this.checking.catch(() => {}), new Promise(done => { turn.stop = done; })]);
      this.waiting.delete(id);
      if (turn.cancelled) { this.emit({ requestId: id, type: 'done', ok: false, message: 'Stopped.' }); return { ok: true }; }
    }
    return super.send(request);
  }
  cancel(requestId) {
    const turn = this.waiting.get(requestId);
    if (!turn) return super.cancel(requestId);
    turn.cancelled = true; turn.stop?.();
    return true;
  }
  stopAll() { for (const id of [...this.waiting.keys()]) this.cancel(id); super.stopAll(); }

  prepare({ requestId, sessionId, model, turn, server }) {
    const briefFile = `brief-${requestId}.md`, briefPath = path.join(this.directory, briefFile);
    fs.writeFileSync(briefPath, BRIEF + challengeLine(turn.challenge ? turn.challenge.arenaUrl : this.boundUrl?.()));
    const plugin = this.writePlugin();
    return { args: buildArgs({ sessionId, model }), env: this.childEnv(buildConfig({ server, requestId, briefFile, plugin, model })), files: [briefPath] };
  }

  /** The plugin's folder. Left alone when it is already right: another chat's OpenCode may be reading it. */
  writePlugin() {
    const folder = path.join(this.directory, 'opencode-plugin');
    fs.mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(PLUGIN)) {
      const file = path.join(folder, name);
      let now; try { now = fs.readFileSync(file, 'utf8'); } catch { /* first time */ }
      if (now !== text) fs.writeFileSync(file, text);
    }
    return folder;
  }

  /** install: OpenCode's own ways (npm on Windows, its installer elsewhere); signin: `opencode auth login`, OpenCode's own sign-in. */
  setupLines(kind, opencode) {
    return kind === 'install' ? {
      windows: "if (Get-Command npm -ErrorAction SilentlyContinue) { Write-Host 'Installing OpenCode with npm (@opencode/cli)...' -ForegroundColor Green; npm install -g '@opencode/cli' } else { Write-Host 'OpenCode installs with npm, which is not on this PC. Download the Windows program from https://opencode.ai/docs/ instead, then use \"Already installed? Locate it\" in Mr Goose.' -ForegroundColor Yellow }",
      unix: "echo 'Installing OpenCode with its official installer...'; curl -fsSL https://opencode.ai/v2/install | bash",
    } : {
      windows: `Write-Host 'Connect a provider in OpenCode: pick one and follow the steps.' -ForegroundColor Green; & '${opencode}' auth login --standalone`,
      unix: `echo 'Connect a provider in OpenCode: pick one and follow the steps.'; '${opencode}' auth login --standalone`,
    };
  }
}

module.exports = { OpenCodeBridge, createParser, buildArgs, buildConfig, findOpenCode, candidates, BRIEF, SERVER, PLUGIN };
