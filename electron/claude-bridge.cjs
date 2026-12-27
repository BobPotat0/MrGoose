'use strict';
// Claude bridge: answers Mr Goose chat turns with the operator's own Claude Code login.
//
// One `claude -p` process per turn; later turns continue the same Claude conversation with --resume.
// The operator's message is written to stdin, never placed on the command line, so chat text can't be
// read as flags or shell syntax. Claude sees ONLY Mr Goose's MCP server (--strict-mcp-config) and none of
// Claude Code's own file, shell or web tools. The MCP server enforces the same fill-only rail as every
// other client: Claude can prepare and fill attempts; Launch/Submit stays a human click.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CliBridge, SERVER, batchReads, firstFile, onPath, toolDetail, writtenTry } = require('./cli-bridge.cjs');
const { agentBrief, challengeLine } = require('./agent-brief.cjs');

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
/** Appended to Claude Code's system prompt on every turn (--append-system-prompt-file). */
const BRIEF = agentBrief({ name: 'Claude Code', short: 'Claude' });

/**
 * Agent model ids the operator can pick: Claude Code aliases, full ids, or any model their account can use
 * (e.g. program-specific models). Letters/digits/dot/dash/underscore only and no leading dash, so an id can
 * never be read as a flag or shell syntax. Claude Code itself rejects ids the account can't use.
 */
const MODEL = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
/** Claude Code --effort levels (from `claude --help`). */
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function candidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const list = [];
  if (env.MRGOOSE_CLAUDE_PATH) list.push(env.MRGOOSE_CLAUDE_PATH);
  list.push(...onPath(platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'], env));
  if (platform === 'win32') {
    list.push(path.join(home, '.local', 'bin', 'claude.exe'));
    if (env.APPDATA) list.push(path.join(env.APPDATA, 'npm', 'claude.cmd'));
  } else {
    // GUI apps on macOS do not inherit the login shell's PATH.
    list.push(path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude');
  }
  return list;
}

const findClaude = options => firstFile(candidates(options));

/**
 * Arguments for one turn. Everything here is fixed or validated; the prompt goes to stdin.
 * --tools "" turns off every built-in tool (shell, files, web); only Mr Goose's MCP tools remain and are
 * pre-approved. Anything else that would need approval is denied in print mode, never prompted.
 */
function buildArgs({ configPath, briefPath, sessionId, model, effort }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--mcp-config', configPath, '--strict-mcp-config',
    '--tools', '', '--allowedTools', `mcp__${SERVER}__*`,
    '--append-system-prompt-file', briefPath];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

/**
 * Turns stream-json lines into chat events: session, thinking + text (streamed), tool (name + detail), done.
 * With partial messages on, text arrives as deltas and again inside the finished assistant message;
 * the finished copy is skipped. A paragraph break separates text that follows a tool call.
 */
function createParser(emit) {
  let streamedText = false;
  let streamedThinking = false;
  let wroteText = false;
  let afterTool = false;
  let done = false;
  const text = (value) => {
    if (!value) return;
    emit({ type: 'text', text: (afterTool && wroteText ? '\n\n' : '') + value });
    wroteText = true; afterTool = false;
  };
  const toolNames = new Map();   // tool_use id -> tool name, to know which result belongs to arena_write
  const line = (raw) => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') {
      emit({ type: 'session', sessionId: message.session_id, model: typeof message.model === 'string' ? message.model.slice(0, 80) : undefined });
    } else if (message.type === 'stream_event') {
      const event = message.event;
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') { streamedText = true; text(event.delta.text); }
      else if (event?.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && event.delta.thinking) { streamedThinking = true; emit({ type: 'thinking', text: event.delta.thinking }); }
    } else if (message.type === 'assistant') {
      for (const block of message.message?.content ?? []) {
        if (block.type === 'tool_use' && typeof block.name === 'string') { if (typeof block.id === 'string') toolNames.set(block.id, block.name); emit({ type: 'tool', ...(typeof block.id === 'string' ? { id: block.id } : {}), name: block.name, detail: toolDetail(block.input) }); afterTool = true; }
        else if (block.type === 'text' && !streamedText) text(block.text);
        else if (block.type === 'thinking' && !streamedThinking && block.thinking) emit({ type: 'thinking', text: block.thinking });
      }
      streamedText = false; streamedThinking = false;
    } else if (message.type === 'user') {
      // tool results come back as a user message: report only whether each call worked, and what the chat's Arena line shows
      for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
        if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const arena = !block.is_error && /(^|__)arena_write$/.test(toolNames.get(block.tool_use_id) || '') ? writtenTry(block.content) : undefined;
          const batches = !block.is_error && /(^|__)arena_response$/.test(toolNames.get(block.tool_use_id) || '') ? batchReads(block.content) : undefined;
          emit({ type: 'toolResult', id: block.tool_use_id, ok: !block.is_error, ...(arena ? { arena } : {}), ...(batches ? { batches } : {}) });
        }
      }
    } else if (message.type === 'result') {
      done = true;
      const ok = message.subtype === 'success' && !message.is_error;
      emit({ type: 'done', ok, sessionId: typeof message.session_id === 'string' ? message.session_id : undefined,
        message: ok ? undefined : String(message.result || message.subtype || 'Claude stopped with an error.').slice(0, 500) });
    }
  };
  return { line, get done() { return done; } };
}

const CLAUDE = { name: 'Claude Code', short: 'Claude', file: 'claude', pathEnv: 'MRGOOSE_CLAUDE_PATH', session: SESSION_ID, model: MODEL, efforts: EFFORTS, search: env => findClaude({ env }) };

class ClaudeBridge extends CliBridge {
  constructor(options) { super(CLAUDE, options); }

  parser(emit) { return createParser(emit); }

  /** Installed? Which version? Signed in (and how)? Never reads credentials itself. */
  async status() {
    const file = this.find();
    if (!file) return { installed: false, loggedIn: false, message: 'Claude Code was not found on PATH or in the usual install folders.' };
    const version = await this.ask(file, ['--version']);
    if (version.error && !version.stdout) return { installed: false, loggedIn: false, path: file, message: 'Claude Code was found but did not start.' };
    const auth = await this.ask(file, ['auth', 'status']);   // JSON; exit code 1 when not signed in
    let info = {};
    try { info = JSON.parse(auth.stdout); } catch { /* older CLI without auth status */ }
    const authMethod = typeof info.authMethod === 'string' ? info.authMethod : undefined;
    return { installed: true, path: file, version: version.stdout.trim().split(/\s+/)[0] || undefined,
      loggedIn: authMethod ? authMethod !== 'none' && !auth.error : !auth.error, authMethod };
  }

  /** Claude's environment: this app's env minus ANTHROPIC_API_KEY, so the operator's own Claude login is used. */
  childEnv() {
    const env = { ...(this.env || process.env) };
    delete env.ANTHROPIC_API_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    // a delete waits for the operator's click (up to 10 minutes): give MCP tool calls that long
    // and a browser call may wait for another chat to finish its turn in Chrome
    env.MCP_TOOL_TIMEOUT ||= String(26 * 60 * 1000);
    return env;
  }

  /** Each turn gets its own config (it names the turn, so its browser calls are told apart) and its own brief (its own challenge). */
  prepare({ requestId, sessionId, model, effort, turn, server }) {
    const sharedConfig = path.join(this.directory, 'claude-mcp.json');
    const configPath = path.join(this.directory, `claude-mcp-${requestId}.json`);
    // MRGOOSE_PLAYWRIGHT exposes the STRUCTURED Playwright-backed arena/env tools (arena_form/write/response/target,
    // env_open/read/click/save) and a short list of browser_* page tools. All of them drive the one shared Chrome via
    // local-control → the bridge, and the browser_* ones pass Mr Goose's launch guard first. Claude is never given the
    // Playwright server itself: from there it could press Launch.
    const serverFor = extra => ({ mcpServers: { [SERVER]: { type: 'stdio', command: server.command, args: server.args, env: { ...(server.env || {}), MRGOOSE_PLAYWRIGHT: '1', ...extra } } } });
    fs.writeFileSync(sharedConfig, JSON.stringify(serverFor({}), null, 2));
    fs.writeFileSync(configPath, JSON.stringify(serverFor({ MRGOOSE_TURN: requestId }), null, 2));
    const briefPath = path.join(this.directory, `claude-brief-${requestId}.md`);
    const boundUrl = turn.challenge ? turn.challenge.arenaUrl : this.boundUrl?.();
    fs.writeFileSync(briefPath, BRIEF + challengeLine(boundUrl));
    return { args: buildArgs({ configPath, briefPath, sessionId, model, effort }), env: this.childEnv(), files: [configPath, briefPath] };
  }

  /** install: Anthropic's official installer (puts `claude` in ~/.local/bin, which find() checks); signin: Claude Code itself, which runs Anthropic's own sign-in. */
  setupLines(kind, claude) {
    return kind === 'install' ? {
      windows: "Write-Host 'Installing Claude Code with Anthropic''s official installer...' -ForegroundColor Green; irm https://claude.ai/install.ps1 | iex",
      unix: "echo 'Installing Claude Code with Anthropic'\\''s official installer...'; curl -fsSL https://claude.ai/install.sh | bash",
    } : {
      windows: `Write-Host 'Sign in to Claude Code: pick your Claude account (subscription) and follow the browser sign-in.' -ForegroundColor Green; Write-Host 'Afterwards type /exit and close this window.'; & '${claude}'`,
      unix: `echo 'Sign in to Claude Code: pick your Claude account (subscription) and follow the browser sign-in. Afterwards type /exit.'; '${claude}'`,
    };
  }
}

module.exports = { ClaudeBridge, createParser, buildArgs, findClaude, candidates, toolDetail, BRIEF, SERVER };
