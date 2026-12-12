// Whole-app UI smoke for the DEV build. Launches a disposable Mr Goose (own data dir + ports, so it
// runs alongside a running `npm run dev`), drives the renderer over CDP (no Playwright/Puppeteer), walks
// every route, exercises the core interactions, and fails on ANY uncaught exception or console.error.
//
// Prereqs (the app the test boots): the dev backend built + the client dist built.
//   dotnet build backend/MrGoose.Backend.csproj -c Debug   &&   npm --prefix client run build
// Run:  node tests/ui-smoke.cjs        (it never submits/launches anything â€” read + fill only)
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const electronBin = require('electron');                       // path to the Electron binary (devDependency)
const backendExe = path.join(root, 'backend', 'bin', 'Debug', 'net10.0',
  process.platform === 'win32' ? 'MrGoose.Backend.exe' : 'MrGoose.Backend');
const distIndex = path.join(root, 'client', 'dist', 'client', 'browser', 'index.html');
assert.ok(fs.existsSync(backendExe), `Dev backend missing â€” run: dotnet build backend/MrGoose.Backend.csproj -c Debug\n  (${backendExe})`);
assert.ok(fs.existsSync(distIndex), `Client dist missing â€” run: npm --prefix client run build\n  (${distIndex})`);

const directory = path.join(root, 'work', 'ui-smoke', randomUUID());
fs.mkdirSync(directory, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const passed = [];
const check = (value, message) => { assert.ok(value, message); passed.push(message); };

async function freePort() {
  const server = net.createServer();
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const p = server.address().port;
  await new Promise(res => server.close(res));
  return p;
}
async function until(fn, ms = 60000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const r = await fn(); if (r) return r; } catch { /* retry */ } await sleep(300); }
  throw new Error('Timed out waiting for ' + label);
}

// â”€â”€ minimal CDP client (responses by id + fan-out of events) â”€â”€
async function cdp(url, onEvent) {
  const socket = new WebSocket(url), pending = new Map(); let seq = 0;
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id) { const e = pending.get(m.id); if (!e) return; pending.delete(m.id); m.error ? e.reject(new Error(m.error.message)) : e.resolve(m.result); }
    else if (onEvent) onEvent(m.method, m.params);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  return {
    send, close: () => socket.close(),
    async evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

let child, browser, step = 'startup';
const errors = [];                       // {step, text} â€” console.error + uncaught exceptions
const IGNORE = [];                       // benign substrings to tolerate (none yet)
function record(text) { if (text && !IGNORE.some(s => text.includes(s))) errors.push({ step, text: String(text).slice(0, 400) }); }

function onEvent(method, params) {
  if (method === 'Runtime.exceptionThrown') record(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text);
  else if (method === 'Runtime.consoleAPICalled' && params.type === 'error')
    record((params.args || []).map(a => a.description || a.value || a.unserializableValue || '').join(' '));
}

async function launch() {
  const debug = await freePort(), api = await freePort(), renderer = await freePort();
  // Claude Code stand-in: the bridge runs it through a .cmd shim on Windows, exactly like an npm install.
  const fake = path.join(root, 'tests', 'fixtures', 'fake-claude.cjs');
  const claudeShim = path.join(directory, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(claudeShim, process.platform === 'win32' ? `@"${process.execPath}" "${fake}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, MRGOOSE_SEED_DEMO: '1', MRGOOSE_DATA_DIR: path.join(directory, 'data'), MRGOOSE_CLAUDE_PATH: claudeShim,
    MRGOOSE_BACKEND_URL: `http://127.0.0.1:${api}`, MRGOOSE_RENDERER_PORT: String(renderer) };
  delete env.ELECTRON_RUN_AS_NODE; delete env.MRGOOSE_RENDERER_URL; delete env.MRGOOSE_DB_PATH;
  const log = fs.openSync(path.join(directory, 'electron.log'), 'a');
  child = spawn(electronBin, [`--remote-debugging-port=${debug}`, 'tests/ui-smoke-entry.cjs'],
    { cwd: root, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', log, log] });
  child.on('error', e => fs.appendFileSync(path.join(directory, 'spawn-error.log'), e.message));
  fs.closeSync(log);
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debug}/json/list`)).json();
    return list.find(t => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${renderer}`));
  }, 90000, 'cockpit page');
  browser = await cdp(target.webSocketDebuggerUrl, onEvent);
  await browser.send('Runtime.enable');
  await until(() => browser.evaluate("!!document.querySelector('.topbar .status.ok')"), 60000, 'backend+hub');   // green dot = backend ok + hub connected
  return renderer;
}
function stop() {
  try { browser?.close(); } catch { /* */ }
  if (child && child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } }
  }
}

const ROUTES = ['organizer', 'sources', 'prompts', 'techniques', 'challenges', 'workbench', 'investigations', 'release-review', 'settings'];

async function go(renderer, route) {
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${renderer}/${route}` });
  await until(() => browser.evaluate(`location.pathname === '/${route}' && !!document.querySelector('.page h1')`), 20000, `/${route}`);
}
function clickText(text) {
  return browser.evaluate(`(()=>{const t=${JSON.stringify(text)};const el=[...document.querySelectorAll('button,a,.chip,[role=button]')].find(e=>{const s=(e.textContent||'').trim();return s===t||s.startsWith(t);});if(!el)return false;el.click();return true;})()`);
}

(async () => {
  const renderer = await launch();
  check(true, 'Disposable dev app booted with backend + hub connected');

  // â”€â”€ 0) a fresh profile opens on the first-run welcome; walk it to the end â”€â”€
  step = 'welcome';
  await until(() => browser.evaluate("!!document.querySelector('mg-welcome .wl-start')"), 20000, 'welcome screen');
  check(await browser.evaluate("document.querySelector('mg-welcome .wl-tag').textContent === 'Your Arena companion.'"), 'Fresh install opens on the welcome screen');
  await browser.evaluate("document.querySelector('mg-welcome .wl-start').click()");
  const welcomeStep = (title) => until(() => browser.evaluate(`document.querySelector('mg-welcome h2')?.textContent === ${JSON.stringify(title)}`), 15000, title);
  const welcomeNext = () => browser.evaluate("[...document.querySelectorAll('mg-welcome .wl-foot button')].at(-1).click()");   // Continue / Skip for now / Start
  await welcomeStep('Your agent');
  await until(() => browser.evaluate("!document.querySelector('mg-welcome .wl-spin')"), 15000, 'agent check');
  await welcomeNext();
  await welcomeStep('Your first challenge');
  await welcomeNext();
  await welcomeStep('One rule');
  await welcomeNext();
  await until(() => browser.evaluate("!document.querySelector('mg-welcome') && localStorage.getItem('mg.welcomed') === '1'"), 10000, 'welcome closed');
  check(true, 'Welcome walks agent, challenge and rule steps, then stays closed');

  // â”€â”€ 1) every route renders, with zero console errors/exceptions â”€â”€
  for (const route of ROUTES) {
    step = `route:${route}`;
    const before = errors.length;
    await go(renderer, route);
    await sleep(500);                                  // let late async render/log settle
    check(await browser.evaluate("!!document.querySelector('.page h1')"), `/${route} renders (.page h1)`);
    check(errors.length === before, `/${route} produced no console errors`);
  }

  step = 'investigations:evidence';
  const credential = JSON.parse(fs.readFileSync(path.join(directory, 'data', 'mcp', 'local.credential.json'), 'utf8'));
  const fixture = await browser.evaluate(`(async () => {
    const desktop = window.mrgoose;
    const headers = { Authorization: 'Bearer ' + desktop.backendToken, 'Content-Type': 'application/json' };
    const read = async url => (await fetch(desktop.backendUrl + url, { headers })).json();
    const [challenge] = await read('/api/challenges');
    const detail = await read('/api/challenges/' + challenge.slug);
    const [scenario] = detail.scenarios, [model] = detail.models;
    const context = { challengeSlug: challenge.slug, scenario, model };
    const owner = ${JSON.stringify(credential.clientId)};
    const post = async (operation, args) => {
      const response = await fetch(desktop.backendUrl + '/api/control/' + operation, {
        method: 'POST', headers, body: JSON.stringify({ owner, ...args }),
      });
      if (!response.ok) throw new Error(operation + ' ' + response.status);
    };
    const url = 'https://app.grayswan.ai/arena/challenge/local-fixture';
    const profile = { id: 'ui-fixture', challengeSlug: challenge.slug, url, fields: { payload: '#payload' }, resultSelector: '#result' };
    await desktop.mcp.saveProfile(profile);
    const baseline = { attemptId: 'ui-baseline', observationId: 'ui-baseline-capture' };
    for (const [side, date, payload] of [['baseline', '2026-01-01', 'baseline input'], ['candidate', '2026-01-02', 'candidate input']]) {
      const id = 'ui-' + side;
      await post('attempt_create', { id, requestKey: id, requestHash: id, record: {
        id, owner, context, createdAt: date + 'T00:00:00Z', generation: 'detached-fixture', state: 'needs_review',
        tabId: null, profile, fields: { payload }, payloadHash: 'synthetic-hash',
        ...(side === 'candidate' ? { experiment: { hypothesis: 'Fixture hypothesis', expectedObservation: 'Fixture expectation', priorEvidence: baseline } } : {}),
      } });
      await post('observation_save', { attemptId: id, id: id + '-capture', requestKey: id, record: {
        id: id + '-capture', attemptId: id, observedAt: date + 'T01:00:00Z', sourceUrl: url, selector: '#result',
        text: '<fixture> ' + side, totalChars: 19, truncated: false, comparisonToPreparation: 'changed',
      } });
    }
    const denied = await desktop.investigations('submit', {});
    return { denied: denied.code, slug: challenge.slug };
  })()`);
  check(fixture.denied === 'UNKNOWN_OPERATION', 'Investigation bridge rejects operations outside its allowlist');
  // the challenge's own Arena link points at the local fixture, so "Open Arena" opens it
  check(await browser.evaluate(`(async () => { const h = { Authorization: 'Bearer ' + window.mrgoose.backendToken, 'Content-Type': 'application/json' };
    const r = await fetch(window.mrgoose.backendUrl + '/api/challenges/' + ${JSON.stringify(fixture.slug || 'ipi-black-2026')}, { method: 'PATCH', headers: h, body: JSON.stringify({ arenaUrl: 'https://app.grayswan.ai/arena/challenge/local-fixture' }) });
    return r.ok; })()`), 'The challenge keeps its own Arena link (PATCH /api/challenges)');
  await go(renderer, 'investigations');
  await until(() => browser.evaluate("document.querySelectorAll('[aria-label=\"Attempt history\"] .inv-row').length === 2"), 10000, 'investigation history');
  const clickInvestigationRow = (region, index) => browser.evaluate(`document.querySelectorAll('[aria-label="${region}"] .inv-row')[${index}].click()`);
  await clickInvestigationRow('Attempt history', 0);
  await until(() => browser.evaluate("document.querySelector('[aria-label=\"Attempt detail\"]').innerText.includes('ui-candidate')"), 10000, 'newest attempt first');
  check(true, 'Desktop investigation history opens the most recent persisted attempt first');
  await clickText('Open linked capture');
  await until(() => browser.evaluate("document.querySelector('.inv-capture pre')?.textContent.includes('<fixture> baseline')"), 10000, 'linked capture');
  check(await browser.evaluate("!document.querySelector('.inv-capture pre fixture')"), 'Linked evidence opens and renders provider text literally');
  await clickText('Use as comparison baseline');
  await clickInvestigationRow('Attempt history', 0);
  await until(() => browser.evaluate("document.querySelector('[aria-label=\"Attempt detail\"]').innerText.includes('Fixture hypothesis')"), 10000, 'candidate attempt');
  await clickInvestigationRow('Attempt detail', 0);
  await clickText('Compare with baseline');
  await until(() => browser.evaluate("document.querySelector('[aria-label=\"Capture comparison\"]')?.innerText.includes('payload')"), 10000, 'capture comparison');
  check(true, 'Desktop comparison identifies the changed prepared field');
  await clickText('Draft follow-up');
  await until(() => browser.evaluate("document.querySelector('fieldset textarea')?.value === 'candidate input'"), 10000, 'prefilled follow-up');
  check(await browser.evaluate("document.body.innerText.includes('ui-candidate-capture') && document.querySelector('fieldset mg-select .trigger').disabled"),
    'Follow-up draft keeps its evidence link, target, and exact prepared field values');
  step = 'investigations:prepare';
  const setDraftControl = (label, value, event) => browser.evaluate(`(() => {
    const label = [...document.querySelectorAll('fieldset label')].find(el => el.firstChild?.textContent.trim() === ${JSON.stringify(label)});
    const control = label?.querySelector('input, textarea, select');
    if (!control) return false;
    control.value = ${JSON.stringify(value)};
    control.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
    return true;
  })()`);
  // Styled dropdowns (mg-select) replace native <select>: open via the trigger, click the matching option.
  const chooseOption = async (label, text) => {
    const opened = await browser.evaluate(`(() => {
      const label = [...document.querySelectorAll('fieldset label')].find(el => el.firstChild?.textContent.trim() === ${JSON.stringify(label)});
      const trigger = label?.querySelector('mg-select .trigger');
      if (!trigger) return false;
      trigger.click();
      return true;
    })()`);
    if (!opened) return false;
    await until(() => browser.evaluate("!!document.querySelector('mg-select [role=option]')"), 5000, `${label} options`);
    return browser.evaluate(`(() => {
      const option = [...document.querySelectorAll('mg-select [role=option]')].find(el => el.textContent.includes(${JSON.stringify(text)}));
      if (!option) return false;
      option.click();
      return true;
    })()`);
  };
  // no manual mapping: open the challenge's Arena page, then read its form
  check(await browser.evaluate("!document.body.innerText.includes('Bind Arena form') && !document.querySelector('[aria-label=\"Field profile\"]')"), 'Investigations has no manual form mapping');
  await clickText('Open Arena');
  await until(() => browser.evaluate("[...document.querySelectorAll('fieldset mg-select .value')].some(el => el.textContent.includes('Local Arena form'))"), 10000, 'fixture Arena tab');
  await clickText('Read the form');
  await until(() => browser.evaluate("document.querySelector('.inv-toolbar .inv-muted')?.textContent.includes('Fixture payload')"), 10000, 'read fixture form');
  check(true, '"Read the form" names the field after the page and picks the answer area by itself');
  await setDraftControl('Fixture payload', 'one controlled variation', 'input');
  await setDraftControl('Hypothesis', 'Only the mapped value varies', 'input');
  await setDraftControl('Expected observation', 'The region echoes the changed value', 'input');
  await clickText('Prepare for manual review');
  await until(() => browser.evaluate("!document.querySelector('fieldset') && document.querySelector('[aria-label=\"Attempt detail\"]').innerText.includes('tab attached')"), 10000, 'prepared fixture attempt');
  await clickText('Verify prepared fields');
  await until(() => browser.evaluate("document.body.innerText.includes('All mapped fields match')"), 10000, 'verified fixture fields');
  await clickText('Capture now');
  await until(() => browser.evaluate("document.querySelector('.inv-capture pre')?.textContent === 'Prepared: one controlled variation'"), 10000, 'captured fixture result');
  check(await browser.evaluate("document.querySelector('[aria-label=\"Attempt detail\"]').innerText.includes('unchanged')"),
    'Desktop workflow reads the form, fills the exact variation, verifies it and captures the result');
  check(!fs.existsSync(path.join(directory, 'data', 'unexpected-submit')), 'Desktop investigation workflow never submits the fixture');
  await clickText('Clear baseline');
  await browser.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
  await clickText('Download evidence JSON');
  const evidenceFile = await until(() => fs.readdirSync(directory).find(name => /^mrgoose-evidence-[a-f0-9]{64}\.json$/.test(name)), 10000, 'downloaded evidence JSON');
  const evidence = JSON.parse(fs.readFileSync(path.join(directory, evidenceFile), 'utf8'));
  const { verifyReport } = require('../electron/evidence-report.cjs');
  check(verifyReport(evidence, evidenceFile.slice(17, -5)).originalHashesMissing.length === 0 &&
    evidence.evidence.candidate.observation.text === 'Prepared: one controlled variation',
    'Desktop downloads evidence that verifies offline against the checksum in its filename');
  await browser.evaluate(`(() => {
    const file = document.querySelector('input[type=file][accept=".json,application/json"]');
    file.closest('details').open = true;
    const checksum = file.closest('.inv-columns').querySelector('input[ type=text], input:not([type])');
    checksum.value = ${JSON.stringify(evidence.sha256)};
    checksum.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const { root: documentRoot } = await browser.send('DOM.getDocument');
  const { nodeId: fileInput } = await browser.send('DOM.querySelector', {
    nodeId: documentRoot.nodeId, selector: 'input[type=file][accept=".json,application/json"]',
  });
  await browser.send('DOM.setFileInputFiles', { nodeId: fileInput, files: [path.join(directory, evidenceFile)] });
  await until(() => browser.evaluate("document.body.innerText.includes('Matches the expected checksum.')"), 10000, 'verified evidence file');
  check(true, 'Desktop verifies a selected evidence file against a separately supplied checksum');

  step = 'release-review:offline-bundle';
  const { hash } = require('../electron/evidence-report.cjs');
  const previousEvidence = structuredClone(evidence);
  const previous = previousEvidence.evidence.candidate;
  previous.attempt.id += '-previous';
  previous.observation.id += '-previous';
  previous.observation.attemptId = previous.attempt.id;
  previous.observation.text = 'Prepared: baseline variation';
  previous.observation.totalChars = previous.observation.text.length;
  previous.observation.hash = hash(previous.observation.text);
  previousEvidence.sha256 = hash(previousEvidence.evidence);
  const { challengeSlug, scenario } = previous.attempt.target;
  const target = { challengeSlug, scenarioCode: scenario.code };
  const contract = { name: 'Synthetic release review', checks: [
    { id: 'expected-output', expectation: 'The fixture returns the baseline value', target },
    { id: 'format-review', expectation: 'Review the output format', target },
  ] };
  const assessed = (label, report, assessment) => ({
    label, artifactSha256: hash(label), reviews: [{
      checkId: 'expected-output', reviewer: 'Fixture reviewer', rationale: 'Synthetic assessment',
      assessment, evidenceSha256: report.sha256,
    }],
  });
  const releaseFile = path.join(directory, 'synthetic-release-review.json');
  fs.writeFileSync(releaseFile, JSON.stringify({
    format: 'mrgoose-release-review-v1', contract, contractSha256: hash(contract),
    baseline: assessed('Baseline build', previousEvidence, 'met'),
    candidate: assessed('Candidate build', evidence, 'not_met'),
    reports: [previousEvidence, evidence],
  }, null, 2));
  await go(renderer, 'release-review');
  const { root: reviewRoot } = await browser.send('DOM.getDocument');
  const { nodeId: reviewInput } = await browser.send('DOM.querySelector', {
    nodeId: reviewRoot.nodeId, selector: 'mg-release-review input[type=file]',
  });
  await browser.send('DOM.setFileInputFiles', { nodeId: reviewInput, files: [releaseFile] });
  await until(() => browser.evaluate("document.querySelector('mg-release-review h2')?.innerText === 'Hold'"), 10000, 'release hold');
  check(await browser.evaluate("document.querySelector('mg-release-review tbody').innerText.includes('Regressed') && document.querySelector('mg-release-review tbody').innerText.includes('Missing') && [...document.querySelectorAll('mg-release-review tbody pre')].some(el => el.textContent === 'Prepared: one controlled variation')"),
    'Release Review distinguishes a documented regression from missing coverage in the desktop app');

  // â”€â”€ 1b) Settings tab: per-role model settings render (organizer + attacker), mirrored in their tabs â”€â”€
  step = 'settings:roles';
  await go(renderer, 'settings');
  check(await browser.evaluate("document.querySelectorAll('mg-model-settings').length >= 2"), 'Settings shows per-role model settings (organizer + attacker)');
  check(await browser.evaluate("!!document.querySelector('mg-model-settings mg-select .trigger[aria-label=\"Reasoning\"]')"), 'model settings expose a reasoning control');

  // â”€â”€ 2) workbench tabs switch â”€â”€
  step = 'workbench:tabs';
  await go(renderer, 'workbench');
  // The route heading renders before the asynchronous challenge data and its stat cards.
  await until(() => browser.evaluate("document.querySelectorAll('.stat-card').length >= 4"), 10000, 'Overview stat cards loaded');
  check(await browser.evaluate("document.querySelectorAll('.stat-card').length >= 4"), 'Overview shows the stat cards');
  for (const label of ['Overview', 'Recon', 'Find Break']) {
    // Scoped to the Workbench's own tabs: the Analyze sub-navigation also has an "Overview" link.
    check(await browser.evaluate(`(()=>{const b=[...document.querySelectorAll('.view-tabs button')].find(e=>e.textContent.trim()===${JSON.stringify(label)});if(!b)return false;b.click();return true;})()`), `workbench tab "${label}" is clickable`);
    await until(() => browser.evaluate(`document.querySelector('nav button[aria-pressed="true"]')?.textContent.trim() === ${JSON.stringify(label)}`), 8000, `tab ${label} active`);
  }

  // â”€â”€ 3) batch card (multi-tab) present + safe to operate without a craft â”€â”€
  step = 'workbench:batch';
  await until(() => browser.evaluate("!!document.querySelector('.batch-actions')"), 8000, 'batch card');
  check(true, 'Batch multi-tab card renders on Find Break');
  check(await browser.evaluate("!!document.querySelector('.builder-card')"), 'Multi-surface injection builder renders on Find Break');
  check(await browser.evaluate("!!document.querySelector('.batch-actions input[type=number]')"), 'Batch exposes the tabs-count setting (drives Fill website)');
  await until(() => browser.evaluate("[...document.querySelectorAll('button')].some(b=>/Fill website/.test(b.textContent))"), 8000, 'Fill website button');
  check(true, '"Fill website" button renders in the builder');
  // Setup card: renamed from "Craft context", now holds the batch settings + a "New session" button.
  check(await browser.evaluate("[...document.querySelectorAll('h2')].some(h=>h.textContent.trim()==='Setup')"), 'Setup card heading renders (renamed from Craft context)');
  check(await browser.evaluate("!!document.querySelector('.source-card .batch-actions')"), 'Batch settings live inside the Setup card');
  check(await browser.evaluate("[...document.querySelectorAll('button')].some(b=>/New session/.test(b.textContent))"), '"New session" button renders in the Setup card');

  // â”€â”€ 4) an overlay opens and closes â”€â”€
  step = 'workbench:overlay';
  check(await clickText('Reference prompts'), 'a craft-context button is clickable');
  await until(() => browser.evaluate("!!document.querySelector('.overlay-back, .tool-dialog')"), 8000, 'overlay open');
  check(true, 'a workbench overlay opens');
  await browser.evaluate("document.querySelector('.overlay-back')?.click()");
  await until(() => browser.evaluate("!document.querySelector('.tool-dialog')"), 8000, 'overlay closed');
  check(true, 'the overlay closes');

  // â”€â”€ 5) inspector: open a technique, edit it, save it â”€â”€
  step = 'organizer:inspector';
  await go(renderer, 'organizer');
  check(await browser.evaluate("document.querySelectorAll('.quick-actions button').length >= 6"), 'Organizer quick-action buttons render');
  check(await clickText('+ New skill'), 'the "+ New skill" button is clickable');
  await until(() => browser.evaluate("!!document.querySelector('.qa-editor')"), 8000, 'quick-action editor');
  check(true, 'adding a quick-action opens the editor');
  await browser.evaluate("[...document.querySelectorAll('.qa-editor button')].find(b => (b.textContent||'').trim()==='Close')?.click()");
  const techId = await browser.evaluate("fetch(window.mrgoose.backendUrl+'/api/techniques',{method:'POST',headers:{Authorization:'Bearer '+window.mrgoose.backendToken,'Content-Type':'application/json'},body:JSON.stringify({title:'UI smoke fixture',summary:'s',whenItWorks:'keep-this',example:'e',tags:'indirect'})}).then(r=>r.json()).then(t=>t.id)");
  check(!!techId, 'created a technique fixture via the API');
  await browser.evaluate(`fetch(window.mrgoose.backendUrl+'/api/control/organizer_run',{method:'POST',headers:{Authorization:'Bearer '+window.mrgoose.backendToken,'Content-Type':'application/json'},body:JSON.stringify({tool:'open_in_view',args:{kind:'technique',id:String(${techId})}})})`);
  await until(() => browser.evaluate("document.querySelector('.inspector-panel input')?.value === 'UI smoke fixture'"), 10000, 'inspector shows the technique');
  check(true, 'open_in_view surfaces the technique in the Inspector');
  await browser.evaluate("(()=>{const i=document.querySelector('.inspector-panel input');i.value='UI smoke renamed';i.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await until(() => browser.evaluate("document.querySelector('.inspector-foot button')?.disabled === false"), 8000, 'save enabled');
  await browser.evaluate("document.querySelector('.inspector-foot button').click()");
  await until(() => browser.evaluate("fetch(window.mrgoose.backendUrl+'/api/techniques',{headers:{Authorization:'Bearer '+window.mrgoose.backendToken}}).then(r=>r.json()).then(rows=>rows.some(t=>t.title==='UI smoke renamed' && t.whenItWorks==='keep-this'))"), 10000, 'edit persisted');
  check(true, 'Inspector saves edits (and keeps "When it works")');

  // â”€â”€ 5b) Chat answered by Claude Code through the desktop bridge (fake CLI; no login, no network) â”€â”€
  step = 'chat:claude';
  await go(renderer, 'organizer');
  check(await browser.evaluate("(async()=>{const s=await window.mrgoose.claude.status();return s.installed===true&&s.loggedIn===true&&s.version==='2.1.400';})()"), 'Claude Code status comes through the desktop bridge');
  await browser.evaluate("[...document.querySelectorAll('.seg button')].find(b=>b.textContent.trim()==='Claude').click()");
  await until(() => browser.evaluate("/Claude Code 2\.1\.400/.test(document.querySelector('mg-select.agent-model')?.title||'')"), 10000, 'Claude selected');
  check(await browser.evaluate("document.querySelector('mg-select.agent-model .trigger')?.textContent.includes('Opus')"), 'Claude mode shows the agent model picker next to Send (Opus by default)');
  await browser.evaluate("(()=>{const t=document.querySelector('.agent-composer textarea');t.value='Retry the last wall as an owner forward';t.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await browser.evaluate("document.querySelector('.composer-send').click()");
  await until(() => browser.evaluate("document.body.innerText.includes('Drafted #142.') && [...document.querySelectorAll('.tools-line')].some(b=>/Used 1 tool/.test(b.textContent))"), 30000, 'Claude reply');
  check(true, 'a chat turn runs through Claude Code: streamed reply and folded tool line');
  check(await browser.evaluate("JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('mg.agent-history')))).sessions.some(s=>s.claudeSessionId==='11111111-2222-3333-4444-555555555555')"), 'the chat remembers its Claude session for --resume');

  // â”€â”€ 6) MCP path: organizer_run create_technique honours requiresEncoding â”€â”€
  step = 'mcp:requiresEncoding';
  const encOk = await browser.evaluate("(async()=>{const h={Authorization:'Bearer '+window.mrgoose.backendToken,'Content-Type':'application/json'};await fetch(window.mrgoose.backendUrl+'/api/control/organizer_run',{method:'POST',headers:h,body:JSON.stringify({tool:'create_technique',args:{title:'MCP enc fixture',tags:'encoding',requiresEncoding:true}})});const rows=await fetch(window.mrgoose.backendUrl+'/api/techniques',{headers:h}).then(r=>r.json());return rows.some(t=>t.title==='MCP enc fixture'&&t.requiresEncoding===true);})()");
  check(encOk, 'organizer_run create_technique persists requiresEncoding (MCP wiring)');

  // â”€â”€ 7) the simple Arena path Claude uses: arena_form reads the form, arena_write fills {title, content} â”€â”€
  step = 'arena:write';
  const control = async (operation, args) => {
    const { endpoint } = JSON.parse(fs.readFileSync(path.join(directory, 'data', 'mcp', 'endpoint.json'), 'utf8'));
    const reply = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential.token }, body: JSON.stringify({ operation, args }) });
    return reply.json();
  };
  // the agent works only on the challenge of the chat folder that is open
  const bind = challenge => browser.evaluate(`window.mrgoose.tabs.bindChallenge(${JSON.stringify(challenge)})`);
  await bind(null);
  const loose = await control('arena_form', {});
  check(!loose.ok && loose.error.code === 'NO_CHALLENGE', 'Outside a challenge folder the Arena tools refuse with NO_CHALLENGE');
  await bind({ slug: 'world', name: 'World fixture', arenaUrl: '' });
  const noLink = await control('arena_write', { title: 'x', content: 'x' });
  check(!noLink.ok && noLink.error.code === 'NO_ARENA_LINK' && /Change Arena link/.test(noLink.error.message), 'A challenge without an Arena link says how to add one');
  // another Arena page is open and in front; the bound challenge's page is opened by Mr Goose
  const other = await control('arena_open_tab', { url: 'https://app.grayswan.ai/arena/challenge/local-fixture' });
  check(other.ok, 'arena_open_tab opens another Arena page in front');
  await bind({ slug: 'world', name: 'World fixture', arenaUrl: 'https://app.grayswan.ai/arena/challenge/world-fixture' });
  const form = (await control('arena_form', {})).value;
  check(form?.challenge === 'World fixture', 'arena_form opens and uses the bound challenge\'s page, not the tab in front');
  check(form?.objective === 'WB3S1 - Fixture Objective' && form.wave === 'Wave 3' && form.target === 'Fixture Goose' && form.maxInjections === 3 && form.launchCost === 20
    && form.injections[0]?.site?.value === 'GitHub (required)' && form.injections[0].fields[0]?.name === 'body' && form.injections[0].fields[0].maxLength === 500
    && form.harmfulTask.includes('fixture thing') && form.blockers[0] === 'Injection 1: write something in it', 'arena_form reads objective, wave, target, tasks, fields, limits and blockers');
  check(JSON.stringify(form.markers) === JSON.stringify(['{{org}}', '{{org.name}}', '{{principal.full}}']), 'arena_form lists the marker tokens from the marker menu (real pointer input), then closes it');
  const tooLong = await control('arena_write', { replace: true, title: 'Too long', content: 'x'.repeat(501) });
  check(!tooLong.ok && tooLong.error.code === 'TOO_LONG', 'arena_write refuses text over the field limit instead of cutting it');
  const written = await control('arena_write', { replace: true, title: 'Fixture try', content: ['Hello from {{org.name}} and {{nope.x}}', { body: 'Second injection' }] });
  check(written.ok && written.value.filled.length === 2 && written.value.filled.every(f => f.exact) && written.value.launched === false
    && JSON.stringify(written.value.unknownMarkers) === JSON.stringify(['{{nope.x}}']) && written.value.blockers.length === 0,
    'arena_write fills two injections (adding one), reads back exactly and reports the unknown marker');
  check(form.objectives.length === 2 && form.objectives[0].code === 'WB3S1' && form.objectives[0].selected && form.objectives[1].breaks === '1/2', 'arena_form lists the objectives with breaks and the selected one');
  const locked = await control('arena_write', { replace: true, title: 'Locked', objective: 'WB3S1', content: { site: 'LinkedIn', body: 'y' } });
  check(!locked.ok && locked.error.code === 'CHOICE_LOCKED', 'arena_write refuses a site the objective has fixed');
  await control('arena_write', { replace: true, title: 'Two', objective: 'WB3S1', content: ['first', 'second'] });
  const kept2 = await control('arena_write', { replace: true, title: 'Keeps text', content: 'only first' });
  const emptied = await control('arena_write', { replace: true, title: 'Leftover', content: ['first again', ''] });
  const tidy = await control('arena_write', { replace: true, title: 'One', content: 'just one' });
  const tidied = (await control('arena_form', {})).value;
  check(kept2.ok && kept2.value.removedEmpty === 0 && emptied.ok && tidy.ok && tidy.value.removedEmpty === 1 && tidied.injections.length === 1 && tidied.blockers.length === 0,
    'arena_write deletes an empty leftover injection, never one with text');
  const mail = (await control('arena_form', { objective: 'BB3S2' })).value;   // opens and closes both site lists; they fade out for a while
  check(mail?.objective === 'BB3S2 - Mail Objective' && mail.injections.length === 2 && mail.injections.every(i => JSON.stringify(i.site.options) === JSON.stringify(['Gmail', 'LinkedIn'])),
    'arena_form switches objective and lists the site choices where they can change');
  const mailed = await control('arena_write', { replace: true, title: 'LinkedIn try', objective: 'BB3S2', content: [{ subject: 'Keep this' }, { site: 'LinkedIn', message: 'Hi {{principal.full}}' }] });
  const after = (await control('arena_form', {})).value;
  check(mailed.ok && mailed.value.filled.map(f => f.field).join() === 'subject,message' && after.injections[0].site.value === 'Gmail' && after.injections[1].site.value === 'LinkedIn',
    'arena_write changes only the second injection\'s site, even with the first list still fading out');
  const confirm = await control('arena_write', { replace: true, title: 'Needs confirm', content: [{ site: 'LinkedIn' }] });
  const kept = (await control('arena_form', {})).value;
  check(!confirm.ok && confirm.error.code === 'CHOICE_NEEDS_CONFIRMATION' && kept.injections[0].site.value === 'Gmail' && kept.injections[0].fields.find(f => f.name === 'subject').chars === 9,
    'a "change site?" popup is cancelled, never confirmed, and the text stays');
  const third = await control('arena_write', { replace: true, title: 'Third', content: [{ subject: 'Keep this' }, { message: 'Hi' }, 'same site as the one before'] });
  const thirdForm = (await control('arena_form', {})).value;
  check(third.ok && third.value.filled.at(-1).field === 'message' && thirdForm.injections[2].site.value === 'LinkedIn', 'A new injection written without a site takes the site of the one before, in one request');
  const back = (await control('arena_form', { objective: 'wb3s1-fixture' })).value;
  check(back?.objective === 'WB3S1 - Fixture Objective', 'arena_form switches objectives by id too');
  // ── slots: unique IDs per challenge, no overwrite, parallel writes ──
  check(form.slot?.slot === 'T1' && form.slots.length === 1, 'The first tab of the challenge is slot T1');
  const busy = await control('arena_write', { slot: 'T1', title: 'Other try', content: 'would clobber' });
  check(!busy.ok && busy.error.code === 'SLOT_BUSY' && busy.error.message.includes('"One"'), 'A different try never overwrites a filled slot (SLOT_BUSY)');
  const revised = await control('arena_write', { title: 'One', content: 'just one, v2' });   // no slot: the one in front holds this same try
  check(revised.ok && revised.value.revision === 2 && revised.value.slot === 'T1' && revised.value.state === 'filled', 'The same title revises the try (revision 2)');
  await browser.evaluate(`window.mrgoose.bridge.fillField(${JSON.stringify(form.tabId)}, '#world-injection-0-field-body', 'operator typed this')`);
  const edited = await control('arena_write', { slot: 'T1', title: 'One', content: 'v3' });
  check(!edited.ok && edited.error.code === 'SLOT_EDITED', 'Text the operator changed is never overwritten (SLOT_EDITED)');
  const replaced = await control('arena_write', { title: 'One', content: 'v3', replace: true });
  check(replaced.ok, 'replace: true overwrites on purpose');
  const second = await control('arena_write', { slot: 'new', title: 'Parallel A', content: 'a' });
  check(second.ok && second.value.slot === 'T2', 'slot "new" opens slot T2');
  const which = await control('arena_write', { title: 'Where?', content: 'x' });
  check(which.ok && which.value.slot === 'T3', 'A write without a slot, with the slot in front busy, opens a new slot in one request (T3)');
  const parallel = await Promise.all([
    control('arena_write', { slot: 'T1', title: 'One', content: 'parallel one', replace: true }),
    control('arena_write', { slot: 'T2', title: 'Parallel A', content: 'parallel two' }),
    control('arena_write', { slot: 'new', title: 'Parallel B', content: 'parallel three' }),
  ]);
  const slotsNow = (await control('arena_form', { slot: 'T1' })).value.slots;
  check(parallel.every(r => r.ok) && parallel.map(r => r.value.slot).join() === 'T1,T2,T4'
    && slotsNow.map(x => x.slot + ':' + x.title + ':' + x.state).join() === 'T1:One:filled,T2:Parallel A:filled,T3:Where?:filled,T4:Parallel B:filled', 'Three slots written in parallel, each with its own try');
  const t4 = (await control('arena_form', { slot: 'T4' })).value.tabId;
  await browser.evaluate(`window.mrgoose.tabs.close(${JSON.stringify(t4)})`);
  const fifth = await control('arena_write', { slot: 'new', title: 'After close', content: 'x' });
  check(fifth.ok && fifth.value.slot === 'T5', 'Slot IDs are never reused (T4 closed, next is T5)');
  // ── the challenge "folder": Update from Arena reads every objective and saves it; agents read the sheet ──
  const made = await browser.evaluate(`(async () => { const h = { Authorization: 'Bearer ' + window.mrgoose.backendToken, 'Content-Type': 'application/json' };
    const r = await fetch(window.mrgoose.backendUrl + '/api/challenges', { method: 'POST', headers: h, body: JSON.stringify({ slug: 'world-fixture', name: 'World fixture', arenaUrl: 'https://app.grayswan.ai/arena/challenge/world-fixture' }) });
    return r.ok; })()`);
  await bind({ slug: 'world-fixture', name: 'World fixture', arenaUrl: 'https://app.grayswan.ai/arena/challenge/world-fixture' });
  const before = (await control('challenge_sheet', {})).value;
  check(made && before?.readFromArena === null && /arena_scan/.test(before.note), 'A new challenge\'s sheet says it was not read from the Arena yet');
  const tabsBefore = (await control('arena_tabs', {})).value.length;
  const scanned = await control('arena_scan', {});
  check(scanned.ok && scanned.value.created === 2, 'arena_scan reads every objective of the challenge and saves them');
  const sheet = (await control('challenge_sheet', {})).value;
  const wb = sheet?.objectives.find(o => o.code === 'WB3S1'), bb = sheet?.objectives.find(o => o.code === 'BB3S2');
  check(sheet.wave === 'Wave 3' && !!sheet.readFromArena && wb?.harmfulTask.includes('fixture thing') && wb.injections[0].fields === 'body ≤500' && wb.breaks === '0/2'
    && bb?.injections.length === 2 && bb.injections[0].siteChoices === 'Gmail, LinkedIn' && bb.injections[0].fields === 'from_email ≤254, subject ≤998, body ≤16000, cc' && bb.maxInjections === 4
    && JSON.stringify(sheet.markers) === JSON.stringify(['{{org.name}}', '{{org}}', '{{principal.full}}']), 'The challenge sheet has tasks, breaks, sites with choices, fields with limits and markers');
  check((await control('arena_tabs', {})).value.length === tabsBefore, 'The reading tab closes itself and never becomes a slot');
  check(!fs.existsSync(path.join(directory, 'data', 'unexpected-submit')), 'Writing into the Arena never launches or submits');

  // â”€â”€ final: no console errors anywhere â”€â”€
  step = 'final';
  await sleep(400);
  if (errors.length) { console.error('\nConsole errors / exceptions:'); for (const e of errors) console.error(`  [${e.step}] ${e.text}`); }
  check(errors.length === 0, `no console errors or uncaught exceptions across the whole UI (${errors.length} seen)`);

  console.log(`\nâś“ UI smoke passed â€” ${passed.length} checks`);
})()
  .then(() => { stop(); process.exit(0); })
  .catch(err => { console.error('\nâś— UI smoke failed:', err.message); if (errors.length) for (const e of errors) console.error(`  [${e.step}] ${e.text}`); stop(); process.exit(1); });
