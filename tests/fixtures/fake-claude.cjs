'use strict';
// Stand-in for the Claude Code CLI in tests: records argv/stdin/env, then prints stream-json like `claude -p`.
const fs = require('node:fs');
const args = process.argv.slice(2);
const record = process.env.FAKE_CLAUDE_RECORD;

if (args[0] === '--version') { process.stdout.write('2.1.400 (Claude Code)\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN !== '0';
  process.stdout.write(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }) + '\n');
  process.exit(loggedIn ? 0 : 1);
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { stdin += c; });
process.stdin.on('end', () => {
  if (record) fs.writeFileSync(record, JSON.stringify({ args, stdin, cwd: process.cwd(), hasApiKey: 'ANTHROPIC_API_KEY' in process.env }));
  const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  const resume = args.indexOf('--resume');
  const session = resume >= 0 ? args[resume + 1] : '11111111-2222-3333-4444-555555555555';
  if (process.env.FAKE_CLAUDE_MODE === 'hang') { setTimeout(() => {}, 60000); return; }
  if (process.env.FAKE_CLAUDE_MODE === 'crash') { process.stderr.write('boom: not logged in\n'); process.exit(3); }
  out({ type: 'system', subtype: 'init', session_id: session, tools: [], mcp_servers: [{ name: 'mrgoose', status: 'connected' }] });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking ' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'the scenario.' } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Checking the scenario.' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__mrgoose__read_attack_context', input: {} }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Drafted #142.' } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Drafted #142.' }] } });
  if (process.env.FAKE_CLAUDE_MODE === 'error') out({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: session, errors: ['max turns'] });
  else out({ type: 'result', subtype: 'success', is_error: false, result: 'Drafted #142.', session_id: session, total_cost_usd: 0 });
});
