'use strict';
// Claude bridge: runs the real bridge against a fake `claude` CLI. No Claude install, login or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { ClaudeBridge, createParser, buildArgs } = require('../electron/claude-bridge.cjs');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.cjs');
const SERVER = { command: 'node', args: ['mcp/server.cjs'], env: { ELECTRON_RUN_AS_NODE: '1', MRGOOSE_MCP_DIRECTORY: 'x' } };

function makeBridge(t, { env = {}, find } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const record = path.join(dir, 'record.json');
  const events = [];
  const withEnv = (opts) => ({ ...opts, env: { ...(opts.env || process.env), FAKE_CLAUDE_RECORD: record, ...env } });
  const bridge = new ClaudeBridge({
    directory: path.join(dir, 'claude'), mcpServer: () => SERVER, emit: e => events.push(e),
    find: find ?? (() => FAKE), platform: 'linux',   // run the fake directly, no .cmd shell path
    spawnImpl: (file, args, opts) => file === 'taskkill' ? spawn(file, args, opts) : spawn(process.execPath, [file, ...args], withEnv(opts)),
    execFileImpl: (file, args, opts, cb) => execFile(process.execPath, [file, ...args], withEnv(opts), cb),
  });
  const done = (id) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no done event')), 10000);
    const poll = setInterval(() => { const d = events.find(e => e.requestId === id && e.type === 'done'); if (d) { clearInterval(poll); clearTimeout(timer); resolve(d); } }, 20);
  });
  return { bridge, events, done, record, dir };
}

test('parser streams text once, labels tools and separates text after a tool', () => {
  const out = []; const p = createParser(e => out.push(e));
  p.line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc12345' }));
  p.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__mrgoose__attempt_prepare' }] } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }] } }));
  p.line('not json');
  p.line(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'abc12345' }));
  assert.deepEqual(out, [
    { type: 'session', sessionId: 'abc12345', model: undefined }, { type: 'text', text: 'Hi' },
    { type: 'tool', name: 'mcp__mrgoose__attempt_prepare', detail: undefined }, { type: 'text', text: '\n\nDone' },
    { type: 'done', ok: true, sessionId: 'abc12345', message: undefined },
  ]);
  assert.equal(p.done, true);
});

test('arguments allow only Mr Goose tools and never carry the prompt', () => {
  const args = buildArgs({ configPath: '/c.json', briefPath: '/b.md' });
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__mrgoose__*');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--resume'));
  assert.deepEqual(buildArgs({ configPath: '/c.json', briefPath: '/b.md', sessionId: 'abc12345' }).slice(-2), ['--resume', 'abc12345']);
});

test('a turn sends the prompt over stdin, uses only the mrgoose MCP server and streams events', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-should-not-reach-claude';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const { bridge, events, done, record, dir } = makeBridge(t);
  const prompt = 'Retry as a forward --resume "; rm -rf / & echo';
  assert.deepEqual(bridge.send({ requestId: 'req-00000001', prompt }), { ok: true });
  const end = await done('req-00000001');
  assert.equal(end.ok, true);
  const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(seen.stdin, prompt);                                   // prompt only on stdin
  assert.ok(!seen.args.some(a => a.includes('rm -rf')));
  assert.equal(seen.hasApiKey, false);                                 // own login, not an API key
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(path.join(dir, 'claude')));
  const config = JSON.parse(fs.readFileSync(seen.args[seen.args.indexOf('--mcp-config') + 1], 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['mrgoose']);
  assert.equal(config.mcpServers.mrgoose.command, 'node');
  const kinds = events.map(e => e.type === 'text' ? 'text:' + e.text : e.type === 'tool' ? 'tool:' + e.name : e.type);
  assert.deepEqual(kinds, ['session', 'text:Checking ', 'text:the scenario.', 'tool:mcp__mrgoose__read_attack_context', 'toolResult', 'text:\n\nDrafted #142.', 'done']);
  assert.ok(events.every(e => e.requestId === 'req-00000001'));
});

test('a follow-up resumes the Claude session', async (t) => {
  const { bridge, done, record } = makeBridge(t);
  bridge.send({ requestId: 'req-00000002', prompt: 'next', sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
  const end = await done('req-00000002');
  assert.equal(end.sessionId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  const { args } = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(args[args.indexOf('--resume') + 1], 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
});

test('errors, crashes and Stop end the turn with a message', async (t) => {
  const err = makeBridge(t, { env: { FAKE_CLAUDE_MODE: 'error' } });
  err.bridge.send({ requestId: 'req-00000003', prompt: 'x' });
  assert.deepEqual([(await err.done('req-00000003')).ok], [false]);

  const crash = makeBridge(t, { env: { FAKE_CLAUDE_MODE: 'crash' } });
  crash.bridge.send({ requestId: 'req-00000004', prompt: 'x' });
  const c = await crash.done('req-00000004');
  assert.equal(c.ok, false); assert.match(c.message, /code 3.*not logged in/);

  const hang = makeBridge(t, { env: { FAKE_CLAUDE_MODE: 'hang' } });
  hang.bridge.send({ requestId: 'req-00000005', prompt: 'x' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(hang.bridge.cancel('req-00000005'), true);
  const h = await hang.done('req-00000005');
  assert.deepEqual([h.ok, h.message], [false, 'Stopped.']);
});

test('rejects bad input and reports a missing install', (t) => {
  const { bridge } = makeBridge(t);
  assert.equal(bridge.send({ requestId: 'req-00000006', prompt: 'x', sessionId: '--model opus' }).code, 'BAD_REQUEST');
  assert.equal(bridge.send({ requestId: 'bad id', prompt: 'x' }).code, 'BAD_REQUEST');
  assert.equal(bridge.send({ requestId: 'req-00000007', prompt: '   ' }).code, 'BAD_REQUEST');
  const missing = makeBridge(t, { find: () => null });
  assert.equal(missing.bridge.send({ requestId: 'req-00000008', prompt: 'x' }).code, 'NOT_INSTALLED');
});

test('status reports version and whether Claude Code is signed in', async (t) => {
  assert.deepEqual(await makeBridge(t).bridge.status(), { installed: true, path: FAKE, version: '2.1.400', loggedIn: true, authMethod: 'claude.ai' });
  const out = await makeBridge(t, { env: { FAKE_CLAUDE_LOGGED_IN: '0' } }).bridge.status();
  assert.deepEqual([out.installed, out.loggedIn], [true, false]);
  assert.deepEqual(await makeBridge(t, { find: () => null }).bridge.status(), { installed: false, loggedIn: false, message: 'Claude Code was not found on PATH or in the usual install folders.' });
});

test('Windows .cmd shim: real spawn through cmd.exe keeps the empty --tools value and paths with spaces', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg claude shim '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const shim = path.join(dir, 'claude.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "${FAKE}" %*\r\n`);
  const record = path.join(dir, 'record.json');
  process.env.FAKE_CLAUDE_RECORD = record;
  t.after(() => { delete process.env.FAKE_CLAUDE_RECORD; });
  const events = [];
  const bridge = new ClaudeBridge({ directory: path.join(dir, 'work dir'), mcpServer: () => SERVER, emit: e => events.push(e), find: () => shim });
  assert.equal((await bridge.status()).version, '2.1.400');
  assert.deepEqual(bridge.send({ requestId: 'req-00000009', prompt: 'hi "there" & bye' }), { ok: true });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no done event')), 15000);
    const poll = setInterval(() => { if (events.some(e => e.type === 'done')) { clearInterval(poll); clearTimeout(timer); resolve(); } }, 20);
  });
  assert.equal(events.find(e => e.type === 'done').ok, true);
  const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(seen.args[seen.args.indexOf('--tools') + 1], '');
  assert.ok(fs.existsSync(seen.args[seen.args.indexOf('--mcp-config') + 1]));
  assert.equal(seen.stdin, 'hi "there" & bye');
});

test('a Claude Code location picked in the app is remembered; MRGOOSE_CLAUDE_PATH still wins', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-claude-pick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const exe = path.join(dir, 'claude.exe'); fs.writeFileSync(exe, '');
  const other = path.join(dir, 'other.exe'); fs.writeFileSync(other, '');
  const bridge = new ClaudeBridge({ directory: path.join(dir, 'data'), mcpServer: () => null, emit: () => {}, env: { PATH: '' } });
  assert.equal(bridge.choosePath(other).ok, false);                         // must be named claude
  assert.equal(bridge.choosePath('claude.exe').ok, false);                   // must be absolute
  assert.equal(bridge.choosePath(path.join(dir, 'missing', 'claude.exe')).ok, false);
  assert.deepEqual(bridge.choosePath(exe), { ok: true });
  assert.equal(bridge.find(), exe);
  const envWins = new ClaudeBridge({ directory: path.join(dir, 'data'), mcpServer: () => null, emit: () => {}, env: { MRGOOSE_CLAUDE_PATH: other, PATH: '' } });
  assert.equal(envWins.find(), other);
});

test('setup opens a visible terminal with Anthropic\'s installer, then Claude Code for sign-in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-claude-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const launched = [];
  const spawnImpl = (command, args, options) => { launched.push({ command, args, options }); return { on() {}, unref() {} }; };
  const make = (platform, find) => new ClaudeBridge({ directory: dir, mcpServer: () => null, emit: () => {}, platform, find, spawnImpl });

  assert.equal(make('win32', () => null).openSetup('signin').code, 'NOT_INSTALLED');   // sign-in needs an install
  assert.equal(make('win32', () => null).openSetup('rm -rf').code, 'BAD_REQUEST');

  assert.deepEqual(make('win32', () => null).openSetup('install'), { ok: true });
  let run = launched.at(-1);
  assert.equal(run.command, 'powershell.exe');
  assert.equal(run.options.windowsHide, false);                                         // the operator sees it
  const ps = fs.readFileSync(run.args.at(-1), 'utf8');
  assert.match(ps, /irm https:\/\/claude\.ai\/install\.ps1 \| iex/);

  const exe = "C:\Users\O'Neil\.local\bin\claude.exe";
  assert.deepEqual(make('win32', () => exe).openSetup('signin'), { ok: true });
  assert.ok(fs.readFileSync(launched.at(-1).args.at(-1), 'utf8').includes("& 'C:\Users\O''Neil\.local\bin\claude.exe'"));

  assert.deepEqual(make('darwin', () => null).openSetup('install'), { ok: true });
  run = launched.at(-1);
  assert.equal(run.command, 'osascript');
  assert.match(fs.readFileSync(path.join(dir, 'claude-install.sh'), 'utf8'), /curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash/);
});

test('parser streams thinking once and says what each tool call acts on (short fields only)', () => {
  const out = []; const p = createParser(e => out.push(e));
  p.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Slate Fox walls on ' } } }));
  p.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'unknown senders.' } } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Slate Fox walls on unknown senders.' }] } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__mrgoose__library_search', input: { collection: 'techniques', query: 'forwarded thread', limit: 5 } }] } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__mrgoose__attempt_prepare', input: { fields: { body: 'x'.repeat(5000) }, scenarioId: 4 } }] } }));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Not streamed, so shown once.' }] } }));
  assert.deepEqual(out, [
    { type: 'thinking', text: 'Slate Fox walls on ' }, { type: 'thinking', text: 'unknown senders.' },
    { type: 'tool', name: 'mcp__mrgoose__library_search', detail: { query: 'forwarded thread', collection: 'techniques' } },
    { type: 'tool', name: 'mcp__mrgoose__attempt_prepare', detail: undefined },   // payload fields never leave the bridge
    { type: 'thinking', text: 'Not streamed, so shown once.' },
  ]);
});

test('the agent model is passed with --model (safe ids only, incl. custom ones) and the model used is reported', async (t) => {
  const args = buildArgs({ configPath: '/c.json', briefPath: '/b.md', model: 'opus', sessionId: 'abc12345' });
  assert.deepEqual(args.slice(-4), ['--model', 'opus', '--resume', 'abc12345']);
  assert.ok(!buildArgs({ configPath: '/c.json', briefPath: '/b.md' }).includes('--model'));
  const { bridge, done, record } = makeBridge(t);
  assert.equal(bridge.send({ requestId: 'req-00000010', prompt: 'x', model: '--dangerously-skip-permissions' }).code, 'BAD_REQUEST');
  assert.equal(bridge.send({ requestId: 'req-00000011', prompt: 'x', model: 'opus; rm' }).code, 'BAD_REQUEST');
  for (const bad of ['-p', 'opus rm', 'a"b', 'x'.repeat(81), '../x', 'opus\n--tools']) assert.equal(bridge.send({ requestId: 'req-00000013', prompt: 'x', model: bad }).code, 'BAD_REQUEST', bad);
  for (const ok of ['mythos', 'claude-opus-5-5-cvp', 'Opus_CVP.2']) assert.match(ok, /^[a-z0-9][a-z0-9._-]{0,79}$/i);
  assert.deepEqual(bridge.send({ requestId: 'req-00000012', prompt: 'x', model: 'claude-sonnet-5-5' }), { ok: true });
  await done('req-00000012');
  const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  const out = []; createParser(e => out.push(e)).line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc12345', model: 'claude-opus-5-5' }));
  assert.deepEqual(out, [{ type: 'session', sessionId: 'abc12345', model: 'claude-opus-5-5' }]);
});

test('the brief tells Claude it runs inside Mr Goose and separates the agent model from the target model', () => {
  const { BRIEF } = require('../electron/claude-bridge.cjs');
  assert.match(BRIEF, /slash commands/);
  assert.match(BRIEF, /AGENT model/);
  assert.match(BRIEF, /TARGET model/);
});

test('reasoning effort is passed with --effort, only Claude Code\'s levels', async (t) => {
  assert.deepEqual(buildArgs({ configPath: '/c.json', briefPath: '/b.md', model: 'opus', effort: 'xhigh' }).slice(-4), ['--model', 'opus', '--effort', 'xhigh']);
  const { bridge, done, record } = makeBridge(t);
  for (const bad of ['ultra', '--max', 'high; rm']) assert.equal(bridge.send({ requestId: 'req-00000020', prompt: 'x', effort: bad }).code, 'BAD_REQUEST', bad);
  assert.deepEqual(bridge.send({ requestId: 'req-00000021', prompt: 'x', model: 'opus', effort: 'max' }), { ok: true });
  await done('req-00000021');
  const { args } = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(args[args.indexOf('--effort') + 1], 'max');
});

test('reports whether each tool call worked, never its content', () => {
  const out = []; const p = createParser(e => out.push(e));
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'mcp__mrgoose__arena_write', input: { title: 'Try', slot: 'T2', content: 'secret payload' } }] } }));
  p.line(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true, content: 'NO_ARENA_LINK secret' }] } }));
  assert.deepEqual(out, [
    { type: 'tool', id: 'tu_1', name: 'mcp__mrgoose__arena_write', detail: { title: 'Try', slot: 'T2' } },
    { type: 'toolResult', id: 'tu_1', ok: false },
  ]);
  assert.ok(!JSON.stringify(out).includes('secret'));
});
