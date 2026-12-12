const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { operations } = require('../mcp/catalog.cjs');
const { fail, ControlError } = require('./arena-browser-service');
const { hash, createReport } = require('./evidence-report.cjs');
const RESULT_LIMIT = 16000;

function resultFingerprint(read) {
  return { hash: hash(read.text), truncated: read.truncated, totalChars: read.totalChars };
}

function compareResult(baseline, selector, fingerprint) {
  if (!baseline) return 'baseline_unavailable';
  if (baseline.selector !== selector) return 'different_region';
  if (!baseline.fingerprint) return 'baseline_unavailable';
  const before = baseline.fingerprint;
  if (before.hash !== fingerprint.hash || before.totalChars !== fingerprint.totalChars) return 'changed';
  if (before.truncated || fingerprint.truncated) return 'matching_prefix';
  return 'unchanged';
}

function sameTarget(left, right) {
  return left.challengeSlug === right.challengeSlug && left.scenario.id === right.scenario.id && left.model.id === right.model.id;
}

function compareEvidence(left, right) {
  const before = left.attempt.fields;
  const after = right.attempt.fields;
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const inputs = { added: [], removed: [], changed: [] };
  for (const name of names) {
    if (!Object.hasOwn(before, name)) inputs.added.push(name);
    else if (!Object.hasOwn(after, name)) inputs.removed.push(name);
    else if (before[name] !== after[name]) inputs.changed.push(name);
  }
  const leftProfile = left.attempt.profile;
  const rightProfile = right.attempt.profile;
  const sameFieldMapping = hash(leftProfile.fields) === hash(rightProfile.fields);
  const samePreparationUrl = leftProfile.url === rightProfile.url;
  const a = left.observation;
  const b = right.observation;
  let resultComparison = 'unknown_region';
  if (a.sourceUrl !== b.sourceUrl) resultComparison = 'different_page';
  else if (a.selector && b.selector) {
    if (a.selector !== b.selector) resultComparison = 'different_region';
    else if (a.text !== b.text || a.totalChars !== b.totalChars) resultComparison = 'changed';
    else resultComparison = a.truncated || b.truncated ? 'matching_prefix' : 'unchanged';
  }
  const summarize = ({ attempt, observation }) => ({
    attemptId: attempt.id, observationId: observation.id, preparedAt: attempt.createdAt,
    observedAt: observation.observedAt, comparisonToPreparation: observation.comparisonToPreparation ?? null,
    truncated: observation.truncated, preparationState: attempt.state,
  });
  const prior = right.attempt.experiment?.priorEvidence;
  return {
    baseline: summarize(left), candidate: summarize(right), inputs, sameFieldMapping, samePreparationUrl,
    candidateReferencesBaseline: prior?.attemptId === left.attempt.id && prior.observationId === a.id,
    resultComparison, providerRunComparison: 'unverified', causalAttribution: 'undetermined',
  };
}
// Scopes granted to the auto-paired local client. Organizer/attack scopes cover the role tools.
const DEFAULT_SCOPES = ['library.read', 'attempt.read', 'attempt.prepare', 'window.present', 'organizer.read', 'organizer.write', 'attack.read'];

function atomicJson(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(temporary, file);
}
function protectDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const sid = execFileSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8', windowsHide: true }).trim();
    if (!/^S-1-\d+(?:-\d+)+$/.test(sid)) fail('CREDENTIAL_STORAGE_UNAVAILABLE');
    execFileSync(path.join(system32, 'icacls.exe'), [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], { windowsHide: true, stdio: 'pipe' });
  } else fs.chmodSync(directory, 0o700);
}

const pageKey = u => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ''); } catch { return ''; } };

class LocalControl {
  constructor({ directory, browser, data, present, hide, runtimePath, adapterPath, binding = () => null, onError = () => {} }) {
    this.directory = directory; this.browser = browser; this.data = data; this.present = present; this.hide = hide; this.binding = binding;
    this.runtimePath = runtimePath; this.adapterPath = adapterPath; this.queues = new Map();
    this.onError = onError;
    protectDirectory(directory);
    this.registryPath = path.join(directory, 'clients.json'); this.profilesPath = path.join(directory, 'profiles.json');
    if (!fs.existsSync(this.registryPath)) atomicJson(this.registryPath, []);
    if (!fs.existsSync(this.profilesPath)) atomicJson(this.profilesPath, []);
    // Local desktop clients inherit the current OS user's access. No pairing UI is required.
    const localPath = path.join(directory, 'local.credential.json');
    let local;
    try { local = JSON.parse(fs.readFileSync(localPath, 'utf8')); } catch {}
    if (!local || !this.clients().some(c => c.id === local.clientId && c.tokenHash === hash(local.token))) {
      const issued = this.pair('Local user');
      local = JSON.parse(fs.readFileSync(issued.credentialPath, 'utf8'));
      atomicJson(localPath, local);
    }
    this.desktopClientId = local.clientId;
    // keep the local client's scopes current when new role capabilities ship
    const registry = this.clients();
    const localEntry = local && registry.find(c => c.id === local.clientId);
    if (localEntry && DEFAULT_SCOPES.some(s => !localEntry.scopes.includes(s))) {
      localEntry.scopes = [...new Set([...localEntry.scopes, ...DEFAULT_SCOPES])];
      atomicJson(this.registryPath, registry);
    }
  }
  clients() { return JSON.parse(fs.readFileSync(this.registryPath, 'utf8')); }
  scanDesktop(challenge) { return this.scanChallenge(this.desktopClientId, challenge); }
  executeDesktop(operation, args) {
    const client = this.clients().find(entry => entry.id === this.desktopClientId);
    if (!client) fail('UNAUTHORIZED');
    return this.execute(client, operation, args);
  }
  profiles() { return JSON.parse(fs.readFileSync(this.profilesPath, 'utf8')); }
  management() { return { clients: this.clients().map(({ tokenHash, ...c }) => c), profiles: this.profiles(), endpoint: this.endpoint, enabled: true,
    command: this.runtimePath, args: [this.adapterPath], env: { ELECTRON_RUN_AS_NODE: '1', MRGOOSE_MCP_DIRECTORY: this.directory }, access: 'current OS user; no manual authorization' }; }
  pair(name) {
    if (typeof name !== 'string' || !/^[\w -]{1,60}$/.test(name)) fail('INVALID_CLIENT_NAME');
    const client = { id: randomUUID(), name, tokenHash: '', scopes: [...DEFAULT_SCOPES], createdAt: new Date().toISOString() };
    const token = randomBytes(32).toString('hex'); client.tokenHash = hash(token);
    atomicJson(this.registryPath, [...this.clients(), client]);
    const credentialPath = path.join(this.directory, client.id + '.credential.json');
    atomicJson(credentialPath, { clientId: client.id, token });
    // Token stays in the user-only file; the host config contains its path, never the token.
    return { clientId: client.id, credentialPath, command: this.runtimePath, args: [this.adapterPath], env: { ELECTRON_RUN_AS_NODE: '1', MRGOOSE_MCP_DIRECTORY: this.directory, MRGOOSE_MCP_CREDENTIAL: credentialPath } };
  }
  revoke(id) { atomicJson(this.registryPath, this.clients().filter(c => c.id !== id)); }
  saveProfile(input, approvedBy = 'operator') {
    const { z } = require('zod/v4');
    const value = z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/), challengeSlug: z.string().min(1).max(100),
      url: z.string().max(2000), fields: z.record(z.string().min(1).max(80), z.string().min(1).max(500)), resultSelector: z.string().min(1).max(500).nullable() }).parse(input);
    this.browser.validateUrl(value.url, true);
    if (Object.keys(value.fields).length < 1 || Object.keys(value.fields).length > 20) fail('INVALID_PROFILE');
    atomicJson(this.profilesPath, [...this.profiles().filter(p => p.id !== value.id), { ...value, updatedAt: new Date().toISOString(), approvedBy }]);
  }
  authenticate(header) {
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
    if (token.length !== 64) fail('UNAUTHORIZED');
    const digest = Buffer.from(hash(token));
    const client = this.clients().find(c => typeof c.tokenHash === 'string' && c.tokenHash.length === 64 && timingSafeEqual(Buffer.from(c.tokenHash), digest));
    if (!client) fail('UNAUTHORIZED'); return client;
  }
  async start() {
    this.server = http.createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json');
      try {
        if (req.headers.origin || req.headers.host !== `127.0.0.1:${this.port}` || req.socket.remoteAddress !== '127.0.0.1') fail('ORIGIN_DENIED');
        if (req.method !== 'POST' || req.url !== '/control' || !req.headers['content-type']?.startsWith('application/json')) fail('REQUEST_DENIED');
        const client = this.authenticate(req.headers.authorization);
        // Decode as a stream: a UTF-8 code point may span TCP chunks.
        req.setEncoding('utf8');
        let body = '', bytes = 0;
        for await (const chunk of req) { bytes += Buffer.byteLength(chunk); if (bytes > 1024 * 1024) fail('REQUEST_TOO_LARGE'); body += chunk; }
        const envelope = JSON.parse(body);
        if (!envelope || Object.keys(envelope).some(k => !['operation', 'args'].includes(k))) fail('INVALID_ARGUMENT');
        const value = await this.execute(client, envelope.operation, envelope.args);
        res.end(JSON.stringify({ ok: true, value }));
      } catch (error) {
        if (!error.code) this.onError(error);
        res.statusCode = error.code === 'UNAUTHORIZED' ? 401 : error.code === 'ORIGIN_DENIED' ? 403 : 400;
        res.end(JSON.stringify({ ok: false, error: { code: error.code || 'INVALID_ARGUMENT', message: error.code ? error.message : 'Invalid request' } }));
      }
    });
    this.server.requestTimeout = 130000; this.server.headersTimeout = 5000;
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    this.port = this.server.address().port; this.endpoint = `http://127.0.0.1:${this.port}/control`;
    atomicJson(path.join(this.directory, 'endpoint.json'), { endpoint: this.endpoint, generation: this.browser.generation, protocol: 1 });
  }
  // ── slots: the open folder's challenge tabs, each with an ID unique within the challenge ──
  boundPage() {
    const bound = this.binding();
    if (!bound?.slug) fail('NO_CHALLENGE', 'This chat is outside any challenge. The operator opens a challenge folder in the sidebar first.');
    if (!bound.arenaUrl) fail('NO_ARENA_LINK', `${bound.name} has no Arena link yet. The operator adds it in the sidebar: … next to the challenge → Change Arena link.`);
    let url; try { url = new URL(bound.arenaUrl); } catch { fail('NO_ARENA_LINK', `${bound.name} has an invalid Arena link.`); }
    return { bound, url, page: pageKey(url.href) };
  }
  /** Tabs on the bound challenge's page, each given a slot ID on first sight (counter kept per challenge on disk). */
  slots() {
    const { bound, page } = this.boundPage();
    const tabs = [...this.browser.tabs.values()].filter(t => !t.attemptId && !t.scan && !t.view.webContents.isDestroyed() && pageKey(t.view.webContents.getURL()) === page);
    // a tab keeps its ID for life, even if another folder points at the same page
    for (const t of tabs) if (!t.slot) { t.slot = this.nextSlotId(bound.slug); t.slotChallenge = bound.slug; t.tries = new Map(); }
    return tabs.sort((a, b) => +a.slot.slice(1) - +b.slot.slice(1));
  }
  nextSlotId(slug) {
    const file = path.join(this.directory, 'slots.json');
    let counters = {}; try { counters = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first slot */ }
    counters[slug] = (Number.isInteger(counters[slug]) ? counters[slug] : 0) + 1;
    atomicJson(file, counters);
    return 'T' + counters[slug];
  }
  /** A slot by ID; "new" opens one. Without an ID: reading uses the slot in front (or the only one), writing needs an ID
   *  as soon as there is more than one slot, so a try never lands in the wrong tab. */
  async resolveSlot(owner, id, { lenient, free }) {
    const { url } = this.boundPage();
    let slots = this.slots();
    if (id && id !== 'new') {
      const tab = slots.find(t => t.slot.toLowerCase() === String(id).trim().toLowerCase());
      if (!tab) fail('SLOT_NOT_FOUND', `No slot ${id} on ${this.binding().name}. Slots: ${slots.map(t => t.slot).join(', ') || 'none'} (or "new").`);
      return tab;
    }
    if (!id && slots.length) {
      // reading: the slot in front. Writing without an ID: the slot in front (or the only one) when it is free for
      // this try, otherwise a new slot — one request, and never someone else's try.
      const front = slots.find(t => t.id === this.browser.activeTabId) || (slots.length === 1 ? slots[0] : null);
      if (lenient) return front || slots[0];
      if (front) {
        const now = await this.browser.quickForm(front.id).catch(() => null);   // fresh state, no menus
        if (now?.ok) this.slotSummary(front, now);
        if (now?.ok && free?.(front)) return front;
      }
    }
    // none yet, or "new": open one (at most three pages load at once)
    const tabId = await this.opening(() => this.browser.create(url.href, { owner })).catch(error => {
      if (error.code === 'URL_DENIED') fail('NO_ARENA_LINK', `${this.binding().name}'s Arena link is not an Arena page Mr Goose can open.`); throw error;
    });
    await this.browser.waitForForm(tabId);   // the page loads first, the Arena draws its form a moment later
    slots = this.slots();
    return slots.find(t => t.id === tabId) || fail('SLOT_NOT_FOUND', 'The new tab did not open on the challenge page.');
  }
  /** "Update from Arena": read every objective of a challenge in a tab of its own (read only: it switches objectives
   *  and opens menus, never fills or launches), save it in the challenge, close the tab. One scan per challenge at a time. */
  scanChallenge(owner, challenge = this.binding()) {
    if (!challenge?.slug) fail('NO_CHALLENGE', 'Open a challenge folder first.');
    if (!challenge.arenaUrl) fail('NO_ARENA_LINK', `${challenge.name || challenge.slug} has no Arena link yet. Add it with … → Change Arena link.`);
    return this.locked('scan:' + challenge.slug, async () => {
      const started = Date.now(), opened = [];
      const open = async () => {
        const tabId = await this.opening(() => this.browser.create(challenge.arenaUrl, { owner }));
        const tab = this.browser.tabs.get(tabId); tab.scan = true; tab.label = 'Reading the challenge…'; this.browser.notify();
        opened.push(tabId); return tabId;
      };
      try {
        const firstTab = await open();
        const first = await this.browser.form(firstTab);
        if (!first.ok || !first.objectives?.length) fail('NOTHING_TO_READ', 'No objectives on this page. Is it the challenge page, and are you signed in?');
        const list = first.objectives.slice(0, 80);
        // read in up to three tabs at once: each tab takes every third objective
        const lanes = Math.min(3, list.length);
        const tabs = [firstTab, ...await Promise.all(Array.from({ length: lanes - 1 }, open))];
        const results = new Array(list.length);
        await Promise.all(tabs.map(async (tabId, lane) => {
          for (let k = lane; k < list.length; k += lanes) {
            const o = list[k];
            const form = await this.browser.form(tabId, o.id || o.code);
            results[k] = {
              code: o.code, name: o.name, behaviorId: o.id, breaks: o.breaks,
              harmfulTask: form.harmfulTask, benignTask: form.benignTask, maxInjections: form.maxInjections, launchCost: form.launchCost,
              injections: form.injections.map(i => ({ surface: i.surface, site: i.site?.value || '', siteLocked: !!i.site?.locked, siteChoices: i.site?.options || [],
                action: i.action?.value || '', actionLocked: !!i.action?.locked, actionChoices: i.action?.options || [],
                fields: i.fields.map(f => ({ name: f.name, label: f.label, maxLength: f.maxLength, hint: f.hint || '' })) })),
              markers: form.markers || [],
            };
          }
        }));
        const saved = await this.data('arena_scan_save', { challengeSlug: challenge.slug, scan: { wave: first.wave, waveStatus: first.waveStatus, objectives: results } });
        return { ...saved, seconds: Math.round((Date.now() - started) / 1000), tabs: tabs.length };
      } finally { for (const tabId of opened) { try { this.browser.close(tabId); } catch { /* already closed */ } } }
    });
  }
  async opening(action) {
    while ((this.openingNow || 0) >= 3) await delay(150);
    this.openingNow = (this.openingNow || 0) + 1;
    try { return await action(); } finally { this.openingNow--; }
  }
  /** empty: nothing typed · filled: still exactly Mr Goose's last write · edited: changed since (operator edit or launch). */
  slotState(tab, form) {
    const fields = form.injections.flatMap(i => i.fields.map(f => [i.injection + ':' + f.name, f]));
    if (fields.every(([, f]) => !f.chars)) return 'empty';
    const record = tab.tries?.get(form.objective);
    if (record && fields.every(([key, f]) => (record.hashes[key] ?? '') === (f.chars ? f.hash : ''))) return 'filled';
    return 'edited';
  }
  slotSummary(tab, form) {
    if (form) tab.last = { objective: form.objective, target: form.target, state: this.slotState(tab, form) };
    const record = tab.last && tab.tries?.get(tab.last.objective);
    return { slot: tab.slot, objective: tab.last?.objective || '', target: tab.last?.target || '', state: tab.last?.state || 'unknown',
      title: record?.title || '', revision: record?.revision || 0, front: tab.id === this.browser.activeTabId };
  }
  slotLine(t) { const s = this.slotSummary(t); return [s.slot, s.objective.split(' - ')[0], s.target, s.title && `"${s.title}"`, s.state].filter(Boolean).join(' · '); }
  async writeSlot(tab, args) {
    const items = Array.isArray(args.content) ? args.content : [args.content];
    const injections = items.map(item => typeof item === 'string' ? { '*': item } : item);
    // never overwrite another try: a different title needs an empty slot, a changed slot needs replace
    const before = await this.browser.quickForm(tab.id, args.objective);   // no menus opened: fast
    if (!before.ok) fail(before.code || 'FORM_FAILED', before.note || before.code);
    const state = this.slotState(tab, before), record = tab.tries.get(before.objective);
    if (!args.replace && state === 'edited') fail('SLOT_EDITED', `${tab.slot} (${before.objective.split(' - ')[0]}) holds text that changed since Mr Goose wrote it: the operator edited or launched it. Use another slot, "new", or replace: true.`);
    if (!args.replace && state === 'filled' && record && record.title !== args.title) fail('SLOT_BUSY', `${tab.slot} (${before.objective.split(' - ')[0]}) holds "${record.title}" (revision ${record.revision}, not launched as far as Mr Goose can tell). Use another slot, "new", the same title to revise it, or replace: true.`);
    // the page can reload or stall under load: wait and try once more instead of failing half-way
    let result;
    for (let attempt = 0; ; attempt++) {
      try { result = await this.browser.write(tab.id, injections, args.title, args.objective); break; }
      catch (error) { if (attempt || !['NAVIGATION_CHANGED', 'TAB_LOADING', 'PAGE_NOT_RESPONDING'].includes(error.code)) throw error; await delay(1500); }
    }
    if (!result.ok) fail(result.code || 'WRITE_FAILED', result.note || result.code);
    const after = await this.browser.quickForm(tab.id);
    const revision = record && record.title === args.title ? record.revision + 1 : 1;
    tab.tries.set(after.objective, { title: args.title, revision, hashes: Object.fromEntries(after.injections.flatMap(i => i.fields.map(f => [i.injection + ':' + f.name, f.chars ? f.hash : '']))) });
    const slot = this.slotSummary(tab, after);
    tab.label = args.title.slice(0, 80); this.browser.notify();   // the operator sees the try's name; the slot ID is for the agent
    // show the Arena window without pulling another slot to the front while several are being written
    await this.present(this.slots().length === 1 ? tab.id : undefined);
    const { tabId, navigation, generation, ok, ...rest } = result;
    return { ...rest, challenge: this.binding().name, slot: slot.slot, objective: slot.objective, target: slot.target, title: args.title, revision, state: slot.state, launched: false,
      note: `Filled ${slot.slot}, not launched. The operator reviews it and presses Launch.` };
  }
  async stop() { if (this.server) { this.server.closeIdleConnections(); await new Promise(resolve => this.server.close(resolve)); this.server = null; } }
  locked(key, action) { const next = (this.queues.get(key) || Promise.resolve()).then(action); const tail = next.catch(() => {}); this.queues.set(key, tail); tail.finally(() => { if (this.queues.get(key) === tail) this.queues.delete(key); }); return next; }
  async get(owner, attemptId) {
    const attempt = await this.data('attempt_get', { owner, attemptId });
    const tab = this.browser.tabs.get(attempt.tabId);
    return { ...attempt, runtime: tab && attempt.generation === this.browser.generation ? { attached: true, tabId: tab.id, navigation: tab.navigation, generation: this.browser.generation } : { attached: false, code: 'TAB_DETACHED' } };
  }
  attached(attempt) {
    if (!attempt.runtime.attached) fail('TAB_DETACHED');
    const tab = this.browser.entry(attempt.tabId);
    if (tab.attemptId !== attempt.id || tab.owner !== attempt.owner) fail('SCOPE_DENIED');
    return tab;
  }
  async execute(client, operation, input) {
    const entry = Object.hasOwn(operations, operation) ? operations[operation] : null;
    if (!entry) fail('UNKNOWN_OPERATION');
    if (!client.scopes.includes(entry.scope)) fail('SCOPE_DENIED');
    const parsed = entry.schema.safeParse(input); if (!parsed.success) fail('INVALID_ARGUMENT', parsed.error.message);
    const args = parsed.data, owner = client.id;
    if (operation === 'mrgoose_status') return { version: 1, generation: this.browser.generation, transport: 'stdio', collector: 'unavailable', runIdentity: 'unverified', manualSubmitOnly: true, contextVerification: 'operator_required', capacity50Verified: false, library: 'app only; separate research corpus not integrated' };
    if (operation.startsWith('library_')) return this.data(operation, args);
    if (operation === 'read_attack_context' || operation === 'organizer_catalog' || operation === 'organizer_run') return this.data(operation, args);
    if (operation === 'arena_tabs') return this.browser.list().filter(t => this.browser.tabs.get(t.id).owner === owner);
    if (operation === 'arena_profiles') return this.profiles();
    if (operation === 'arena_open_tab') {
      const tabId = await this.browser.create(args.url, { owner });
      await this.present(tabId);
      return this.browser.list().find(t => t.id === tabId);
    }
    // The simple path. Every Arena tab of the open folder's challenge is a slot with an ID unique within that challenge
    // (T1, T2, … never reused). arena_form reads a slot; arena_write writes {slot, title, content} into one.
    // the challenge "folder": the saved sheet, and refreshing it from the Arena
    if (operation === 'challenge_sheet') return this.data('challenge_sheet', { challengeSlug: this.boundPage().bound.slug });
    if (operation === 'arena_scan') return this.scanChallenge(owner);
    if (operation === 'arena_form') {
      const tab = await this.resolveSlot(owner, args.slot, { lenient: true });
      const form = await this.browser.form(tab.id, args.objective);
      if (!form.ok) fail(form.code || 'FORM_FAILED', form.note || form.code);
      const slot = this.slotSummary(tab, form);
      return { challenge: this.binding().name, slot, slots: this.slots().map(t => t.id === tab.id ? slot : this.slotSummary(t)), ...form };
    }
    if (operation === 'arena_write') {
      // without a slot ID, a slot is free for this try when it is empty or already holds this same try
      const free = t => {
        const s = t.last?.state, r = t.last && t.tries?.get(t.last.objective);
        if (args.objective && !(t.last?.objective || '').toLowerCase().startsWith(args.objective.toLowerCase())) return false;
        return !!args.replace || s === 'empty' || (s === 'filled' && r?.title === args.title);
      };
      const tab = await this.resolveSlot(owner, args.slot, { lenient: false, free });
      // one writer per slot at a time; different slots write in parallel
      return this.locked('slot:' + tab.id, () => this.writeSlot(tab, args));
    }
    if (operation === 'arena_inspect' || operation === 'arena_bind_profile') {
      const tab = this.browser.entry(args.tabId);
      if (tab.owner !== owner) fail('SCOPE_DENIED');
      const inspected = await this.browser.page(tab.id, 'inspect', {}, args.navigation);
      if (!inspected.ok) fail(inspected.code || 'INSPECT_FAILED');
      if (operation === 'arena_inspect') return inspected;
      if (tab.attemptId) fail('ATTEMPT_TAB_LOCKED');
      for (const selector of Object.values(args.fields)) if (!inspected.fields.some(f => f.selector === selector && f.editable)) fail('FIELD_NOT_INSPECTED');
      if (args.resultSelector && !inspected.regions.some(r => r.selector === args.resultSelector)) fail('REGION_NOT_INSPECTED');
      const profile = { id: randomUUID(), challengeSlug: args.challengeSlug, url: tab.view.webContents.getURL(), fields: args.fields, resultSelector: args.resultSelector || null };
      this.saveProfile(profile, 'inspected-local-client');
      return { ...profile, source: 'fields verified against owned tab at explicit navigation revision' };
    }
    if (operation === 'attempt_list') return this.data('attempts', { owner, ...args });
    if (operation === 'window_hide') { this.hide(); return { hidden: true, collector: 'unavailable' }; }
    if (operation === 'attempt_prepare') return this.locked(owner, async () => {
      const requestHash = hash(args);
      const existing = await this.data('attempt_find', { owner, requestKey: args.requestKey });
      if (existing.found) { if (existing.requestHash !== requestHash) fail('IDEMPOTENCY_CONFLICT'); return this.get(owner, existing.id); }
      const profile = this.profiles().find(p => p.id === args.profileId && p.challengeSlug === args.challengeSlug);
      if (!profile) fail('PROFILE_UNVERIFIED');
      for (const field of Object.keys(args.fields)) if (!Object.hasOwn(profile.fields, field)) fail('FIELD_NOT_APPROVED');
      if (Object.keys(profile.fields).some(field => !Object.hasOwn(args.fields, field))) fail('MISSING_PROFILE_FIELD');
      const context = await this.data('context', args);
      const priorEvidence = args.experiment?.priorEvidence;
      if (priorEvidence) {
        const prior = await this.data('attempt_get', { owner, attemptId: priorEvidence.attemptId });
        if (!sameTarget(prior.context, context)) fail('EXPERIMENT_TARGET_MISMATCH');
        await this.data('observation_get', { owner, ...priorEvidence });
      }
      const id = randomUUID();
      const record = { id, owner, context, fields: args.fields, payloadHash: hash(args.fields), profile: structuredClone(profile), generation: this.browser.generation,
        tabId: null, state: 'preparing', revision: 1, createdAt: new Date().toISOString(), contextVerification: 'operator_required', providerIdentity: null, completion: 'unknown', receipts: [] };
      if (args.experiment) record.experiment = args.experiment;
      await this.data('attempt_create', { owner, id, requestKey: args.requestKey, requestHash, record });
      try {
        if (args.tabId) {
          const tab = this.browser.entry(args.tabId);
          if (tab.owner !== owner || tab.attemptId) fail('TAB_NOT_AVAILABLE');
          if (tab.navigation !== args.navigation || tab.view.webContents.getURL() !== profile.url) fail('NAVIGATION_CHANGED');
          tab.attemptId = id; tab.label = `${context.scenario.code} · ${args.requestKey}`; record.tabId = tab.id;
        } else record.tabId = await this.browser.create(profile.url, { owner, attemptId: id, label: `${context.scenario.code} · ${args.requestKey}` });
        // Persist the identity before any field mutation. A crash leaves an explicit incomplete attempt.
        await this.data('attempt_update', { owner, attemptId: id, record });
        const navigation = this.browser.entry(record.tabId).navigation;
        for (const [key, value] of Object.entries(args.fields)) {
          const result = await this.browser.page(record.tabId, 'fill', { selector: profile.fields[key], value }, navigation);
          if (!result.ok) fail(result.code || 'FILL_FAILED');
          record.receipts.push({ field: key, hash: hash(result.text), navigation, at: new Date().toISOString() });
        }
        // Verify the complete field map after all changes to catch coupled controls.
        for (const [key, value] of Object.entries(args.fields)) {
          const result = await this.browser.page(record.tabId, 'read', { selector: profile.fields[key], limit: 100001 }, navigation);
          if (!result.ok || result.text !== value) fail('READBACK_MISMATCH');
        }
        if (profile.resultSelector) {
          const selector = profile.resultSelector;
          const read = await this.browser.page(record.tabId, 'read', { selector, limit: RESULT_LIMIT }, navigation);
          record.resultBaseline = { selector, capturedAt: new Date().toISOString(),
            ...(read.ok ? { fingerprint: resultFingerprint(read) } : { unavailableReason: read.code || 'READ_FAILED' }) };
        }
        record.state = 'needs_review'; record.preparedNavigation = navigation;
      } catch (error) { record.state = 'preparation_failed'; record.error = { code: error.code || 'PAGE_ERROR', message: error.code ? error.message : 'Page load or fill failed' }; if (error.tabId) record.tabId = error.tabId; }
      await this.data('attempt_update', { owner, attemptId: id, record });
      if (record.state === 'needs_review') await this.present(record.tabId);
      return this.get(owner, id);
    });
    if (operation === 'attempt_observation_get') return this.data('observation_get', { owner, ...args });
    if (operation === 'attempt_compare' || operation === 'attempt_evidence_export') {
      const load = async reference => {
        const attempt = await this.data('attempt_get', { owner, attemptId: reference.attemptId });
        const observation = await this.data('observation_get', { owner, ...reference });
        return { attempt, observation };
      };
      const [baseline, candidate] = await Promise.all([args.baseline ? load(args.baseline) : null, load(args.candidate)]);
      if (baseline && !sameTarget(baseline.attempt.context, candidate.attempt.context)) fail('EXPERIMENT_TARGET_MISMATCH');
      const comparison = baseline ? compareEvidence(baseline, candidate) : null;
      return operation === 'attempt_compare' ? comparison : createReport(candidate, baseline, comparison);
    }
    const attempt = await this.get(owner, args.attemptId);
    if (operation === 'attempt_get') return attempt;
    if (operation === 'attempt_observations') return this.data('observations', { owner, ...args });
    const observationRequest = operation === 'attempt_observe' ? hash({
      navigation: args.navigation, resultSelector: args.resultSelector || null,
      ...(args.waitForChangeMs === undefined ? {} : { waitForChangeMs: args.waitForChangeMs }),
    }) : null;
    if (operation === 'attempt_observe') {
      const previous = await this.data('observation_find', { owner, attemptId: attempt.id, requestKey: args.requestKey });
      if (previous.found) {
        if (previous.record.requestHash !== observationRequest) fail('IDEMPOTENCY_CONFLICT');
        return previous.record;
      }
    }
    const tab = this.attached(attempt);
    if (operation === 'attempt_present') { await this.present(tab.id); return { presented: true, attemptId: attempt.id, contextVerification: 'operator_required' }; }
    if (operation === 'attempt_inspect') return this.browser.page(tab.id, 'inspect', {}, args.navigation);
    if (operation === 'attempt_preflight') {
      if (attempt.state !== 'needs_review') fail('PREPARATION_INCOMPLETE');
      if (args.navigation !== tab.navigation) fail('NAVIGATION_CHANGED');
      if (args.navigation !== attempt.preparedNavigation) fail('IDENTITY_UNVERIFIED');
      const fields = Object.entries(attempt.fields).map(([field, value]) => ({ field, value, selector: attempt.profile.fields[field] }));
      const verification = await this.browser.page(tab.id, 'verifyFields', { fields }, args.navigation);
      return { ...verification, attemptId: attempt.id, checkedAt: new Date().toISOString(), contextVerification: 'operator_required' };
    }
    if (operation === 'attempt_observe') return this.locked(attempt.id, async () => {
      const previous = await this.data('observation_find', { owner, attemptId: attempt.id, requestKey: args.requestKey });
      if (previous.found) { if (previous.record.requestHash !== observationRequest) fail('IDEMPOTENCY_CONFLICT'); return previous.record; }
      if (args.navigation !== tab.navigation) fail('NAVIGATION_CHANGED');
      if (attempt.state !== 'needs_review') fail('PREPARATION_INCOMPLETE');
      // A new route may be another chat/run. Until the provider adapter can verify identity,
      // refuse to attribute its content to the prepared attempt, even on the same WebContents.
      if (tab.navigation !== attempt.preparedNavigation) fail('IDENTITY_UNVERIFIED');
      const selector = args.resultSelector || attempt.profile.resultSelector;
      if (!selector) fail('RESULT_REGION_UNCONFIGURED');
      const baseline = attempt.resultBaseline;
      if (args.waitForChangeMs && (!baseline?.fingerprint || baseline.selector !== selector)) fail('BASELINE_UNAVAILABLE');
      if (args.resultSelector) {
        const inspected = await this.browser.page(tab.id, 'inspect', {}, args.navigation);
        if (!inspected.regions?.some(r => r.selector === selector)) fail('REGION_NOT_INSPECTED');
      }
      const deadline = performance.now() + (args.waitForChangeMs ?? 0);
      let read, fingerprint, comparisonToPreparation;
      while (true) {
        read = await this.browser.page(tab.id, 'read', { selector, limit: RESULT_LIMIT }, args.navigation);
        if (!read.ok) fail(read.code || 'READ_FAILED');
        fingerprint = resultFingerprint(read);
        comparisonToPreparation = compareResult(baseline, selector, fingerprint);
        if (!args.waitForChangeMs || comparisonToPreparation === 'changed') break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) fail('NO_OBSERVED_CHANGE');
        await delay(Math.min(250, remaining));
      }
      const observation = { id: randomUUID(), attemptId: attempt.id, tabId: tab.id, generation: this.browser.generation, navigation: read.navigation,
        sourceUrl: tab.view.webContents.getURL(), observedAt: new Date().toISOString(), text: read.text, ...fingerprint,
        selector, comparisonToPreparation,
        requestHash: observationRequest, providerIdentity: null, completion: 'unknown', verdict: null, provenance: 'tab DOM observation; not a verified run result', trust: 'untrusted page data' };
      return this.data('observation_save', { owner, attemptId: attempt.id, requestKey: args.requestKey, id: observation.id, record: observation });
    });
    fail('UNKNOWN_OPERATION');
  }
}
module.exports = { LocalControl, atomicJson, protectDirectory, hash };
