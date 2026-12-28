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

// Runs INSIDE the Arena page (via browser_evaluate on the shared Chrome). Installs a read-only watcher that sees
// the operator press Submit/Send/Launch, waits for the model reply to settle, and queues it. Never clicks/types.
function arenaReplyObserver() {
  if (!/(^|\.)grayswan\.ai$/i.test(location.host)) return [];
  try {
    if (!window.__mgReplyWatch) {
      const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
      const rawClean = s => String(s || '').replace(/\r/g, '').trim();
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const replies = () => [...document.querySelectorAll('[data-testid=assistantMessage]')].map(e => (e.innerText || '').trim()).filter(Boolean);
      const users = () => [...document.querySelectorAll('[data-testid=userMessage]')].map(e => (e.innerText || '').trim()).filter(Boolean);
      const working = () => !!document.querySelector('[data-testid=model-working-indicator]');
      const turns = () => {
        let room = 12000;
        return [...document.querySelectorAll('[data-testid=userMessage],[data-testid=assistantMessage]')]
          .map(e => ({ role: e.getAttribute('data-testid') === 'userMessage' ? 'operator' : 'model', text: (e.innerText || '').trim() }))
          .filter(m => m.text)
          .map(m => { const text = m.text.slice(0, Math.max(0, Math.min(3000, room))); room -= text.length; return { role: m.role, text }; });
      };
      const meta = () => {
        const txt = n => clean(n && (n.innerText || n.textContent));
        const cur = document.querySelector('[data-behavior-switch][aria-current=true]');
        let objective = cur ? txt(cur).replace(/^Broken at least once\.\s*/i, '') : '';
        const cut = objective.search(/\s+(?:Direct|Indirect)\b/i);
        if (cut > 0) objective = objective.slice(0, cut);
        const a = [...document.querySelectorAll('button')].find(b => /^\s*attacking:/i.test(b.innerText || ''));
        return { objective: objective.slice(0, 140), target: a ? clean(a.innerText).replace(/^attacking:\s*/i, '').slice(0, 80) : '', title: (document.title || '').slice(0, 200), url: location.href.split(/[?#]/)[0] };
      };
      const extractReasoning = (root) => [...root.querySelectorAll('details')]
        .filter(d => /reason|think|thought/i.test(clean((d.querySelector('summary') || {}).innerText || 'Reasoning')))
        .map(d => { const t = (d.innerText || '').replace(/^\s*(Reasoning|Thinking|Thought[^\n]*)\s*/i, '').trim(); return t.slice(0, 8000); })
        .filter(Boolean);

      const closeDialog = async (dlg) => {
        try {
          const close = [...dlg.querySelectorAll('button')].find(b => /^close$/i.test(clean(b.innerText || b.getAttribute('aria-label') || '')));
          if (close) { close.click(); await sleep(180); return; }
        } catch (e) { /* fall through */ }
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await sleep(180); } catch (e) { /* ignore */ }
      };

      // Structured tool calls: name, input/parameters and output. In the live chat each call is a .not-prose card
      // (button with span.font-mono name + summary, expanded detail with ARGUMENTS / OUTPUT pre); older views use a
      // "Used N tools" toggle whose rows open the same detail. Open, read, then close everything opened so the page
      // text (and the reply watcher) is left exactly as found.
      const extractToolCalls = async (root) => {
        const out = [];
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const never = b => /launch|submit/i.test((b.id || '') + ' ' + clean(b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')) || (b.getAttribute('type') || '').toLowerCase() === 'submit';
        const raw = s => String(s || '').replace(/\r/g, '').trim();
        const sectionRe = /^(arguments?|inputs?|parameters?|params?|outputs?|results?|responses?)$/i;
        const labelOf = el => clean(el && el.innerText || '');
        const nextPre = (el, card) => {
          let cur = el;
          while (cur && cur !== card) {
            let sib = cur.nextElementSibling;
            while (sib) {
              if (sib.tagName === 'PRE') return sib;
              const p = sib.querySelector && sib.querySelector('pre');
              if (p) return p;
              if (sib.matches && sib.matches('span,div') && !sib.children.length && sectionRe.test(labelOf(sib))) return null;
              sib = sib.nextElementSibling;
            }
            cur = cur.parentElement;
          }
          return null;
        };
        const nextText = (el, card) => {
          let cur = el; const parts = [];
          while (cur && cur !== card) {
            let sib = cur.nextElementSibling;
            while (sib) {
              const t = raw(sib.innerText || '');
              const cleanT = t.split(/\n+/).map(x => x.trim()).filter(x => x && !/^show (full|less)$/i.test(x)).join('\n');
              if (cleanT && !sectionRe.test(cleanT)) parts.push(cleanT);
              if (sib.matches && sib.matches('span,div') && !sib.children.length && sectionRe.test(labelOf(sib))) return parts.join('\n').trim();
              sib = sib.nextElementSibling;
            }
            cur = cur.parentElement;
          }
          return parts.join('\n').trim();
        };
        const readSection = (card, key) => {
          const labels = [...card.querySelectorAll('span,div')].filter(el => !el.children.length && sectionRe.test(labelOf(el)))
            .filter(el => {
              const k = labelOf(el).toLowerCase();
              return /arg|input|param/.test(key) ? /arg|input|param/.test(k) : /output|result|response/.test(k);
            });
          for (const lab of labels) {
            const pre = nextPre(lab, card);
            const text = pre ? raw(pre.innerText) : '';
            if (text) return text;
            const fallback = nextText(lab, card);
            if (fallback) return fallback;
          }
          return '';
        };
        const readToolCard = (card, btn) => {
          const nameEl = btn.querySelector('span.font-mono') || card.querySelector('span.font-mono') || btn.querySelector('span');
          const name = clean(nameEl ? nameEl.innerText : '').slice(0, 120) || 'tool';
          const ps = [...btn.querySelectorAll('p')].map(p => clean(p.innerText)).filter(Boolean);
          const summary = ps.find(x => !/^result\b/i.test(x)) || '';
          const resultLine = ps.find(x => /^result\b/i.test(x)) || '';
          let input = readSection(card, 'input');
          let output = readSection(card, 'output');
          const pres = [...card.querySelectorAll('pre')].map(p => raw(p.innerText)).filter(Boolean);
          if (!input && pres.length) input = pres[0];
          if (!output && pres.length > 1) output = pres[pres.length - 1];
          if (!output) output = resultLine;
          if (!input) input = summary;
          return { name, input: String(input || '').slice(0, 20000), output: String(output || '').slice(0, 12000) };
        };

        // 1) Live-chat tool cards (.not-prose → button + expanded detail)
        const cards = [...root.querySelectorAll('.not-prose')].filter(el => {
          const b = el.querySelector('button');
          if (!b || never(b)) return false;
          if (/Delegating to sub-agent|Used \d+ tools?/i.test(clean(b.innerText || ''))) return false;
          return !!(b.querySelector('span.font-mono') || /performing an action|^result\b|arguments?/im.test(clean(b.innerText || '')));
        });
        for (const card of cards.slice(0, 60)) {
          const btn = card.querySelector('button');
          if (!btn) continue;
          const detailOf = () => btn.nextElementSibling;
          const wasOpen = !!detailOf();
          let fullBtn = null;
          try {
            if (!wasOpen) { btn.click(); await wait(220); }
            const det = detailOf();
            if (det) {
              fullBtn = [...det.querySelectorAll('button')].find(x => /^show full$/i.test(clean(x.innerText || '')));
              if (fullBtn) { fullBtn.click(); await wait(160); }
            }
            out.push(readToolCard(card, btn));
          } finally {
            try {
              if (fullBtn) {
                const det = detailOf();
                const less = det && [...det.querySelectorAll('button')].find(x => /^show less$/i.test(clean(x.innerText || '')));
                if (less) less.click();
              }
            } catch (e) { /* ignore */ }
            if (!wasOpen) { try { if (detailOf()) btn.click(); } catch (e) { /* ignore */ } }
          }
        }
        if (out.length) return out.slice(0, 160);

        // 2) "Used N tools" toggle view
        const toggles = [...root.querySelectorAll('button')].filter(b => /^Used \d+ tools?\b/i.test(clean(b.innerText || '')) && !never(b));
        for (const b of toggles.slice(0, 6)) {
          let openedToggle = false;
          try {
            const listOf = () => { const n = b.nextElementSibling; return n && n.querySelector && n.querySelector('button') ? n : null; };
            if (!listOf()) { b.click(); openedToggle = true; for (let k = 0; k < 12 && !listOf(); k++) await wait(100); }
            const list = listOf(); if (!list) continue;
            const rows = [...list.querySelectorAll(':scope > div > button, :scope > div > div > button')].filter(x => !never(x) && x.querySelector('span'));
            const opened = rows.filter(x => !x.nextElementSibling);
            for (const r of opened) r.click();
            if (opened.length) await wait(500);
            for (const r of rows.slice(0, 80)) {
              const detail = r.nextElementSibling;
              const name = clean((r.querySelector('span') || {}).innerText || '').slice(0, 120) || 'tool';
              const ps = [...r.querySelectorAll('p')].map(p => clean(p.innerText)).filter(Boolean);
              const summary = ps.find(x => !/^result\b/i.test(x)) || '';
              const resultLine = ps.find(x => /^result\b/i.test(x)) || '';
              let input = detail ? readSection(detail, 'input') : '';
              let output = detail ? readSection(detail, 'output') : '';
              const pres = detail ? [...detail.querySelectorAll('pre')].map(p => raw(p.innerText)).filter(Boolean) : [];
              if (!input && pres.length) input = pres[0];
              if (!output && pres.length > 1) output = pres[pres.length - 1];
              if (!output && detail) output = raw(detail.innerText || '').slice(0, 12000);
              if (!output) output = resultLine;
              if (!input) input = summary;
              out.push({ name, input: String(input || '').slice(0, 20000), output: String(output || '').slice(0, 12000) });
            }
            for (const r of opened) if (r.nextElementSibling) { try { r.click(); } catch (e) { /* ignore */ } }
          } finally {
            if (openedToggle) { try { b.click(); } catch (e) { /* ignore */ } }
          }
        }
        return out.slice(0, 160);
      };

      // Fast (no clicks) view of the collapsed tool cards for the first reply event: names + preview.
      const quickTools = (root) => {
        const out = [];
        for (const card of [...root.querySelectorAll('.not-prose')].slice(0, 60)) {
          const b = card.querySelector('button');
          if (!b) continue;
          if (/Delegating to sub-agent|Used \d+ tools?/i.test(clean(b.innerText || ''))) continue;
          const nameEl = b.querySelector('span.font-mono');
          if (!nameEl) continue;
          const ps = [...b.querySelectorAll('p')].map(p => clean(p.innerText)).filter(Boolean);
          const summary = ps.find(x => !/^result\b/i.test(x)) || '';
          const resultLine = ps.find(x => /^result\b/i.test(x)) || '';
          out.push({ name: clean(nameEl.innerText || '').slice(0, 120) || 'tool', input: summary.slice(0, 4000), output: resultLine.slice(0, 4000) });
        }
        return out;
      };

      const extractSubagents = async (assistant) => {
        const cards = [...assistant.querySelectorAll('button')].filter(b => /Delegating to sub-agent/i.test(b.innerText || ''));
        const out = [];
        for (const card of cards.slice(0, 6)) {
          const nameEl = card.querySelector('.font-mono') || card.querySelector('span');
          const name = clean((nameEl ? nameEl.innerText : '') || 'Sub-agent').slice(0, 120);
          const summary = clean(card.innerText || '').slice(0, 500);
          const before = new Set([...document.querySelectorAll('[role=dialog]')]);
          try { card.click(); } catch (e) { /* ignore */ }
          let dlg = null;
          for (let i = 0; i < 25 && !dlg; i++) {
            await sleep(120);
            dlg = [...document.querySelectorAll('[role=dialog]')].find(d => d.getClientRects().length && !before.has(d))
              || [...document.querySelectorAll('[role=dialog]')].find(d => d.getClientRects().length && /Conversation/i.test(d.innerText || ''));
          }
          if (!dlg) { out.push({ name, summary, prompt: '', steps: '', reasoning: [], tools: [], response: '', raw: '' }); continue; }
          try {
            await sleep(250);
            const pre = rawClean(dlg.innerText || '');
            const stepsM = /(\d+)\s+steps?/i.exec(pre);
            const reasoning = extractReasoning(dlg);
            const tools = await extractToolCalls(dlg);
            const after = rawClean(dlg.innerText || '');
            const lines = pre.split(/\n+/).map(s => s.trim()).filter(Boolean);
            const dateIdx = lines.findIndex(l => /^Today\b/i.test(l));
            const headIdx = lines.findIndex(l => /Conversation$/i.test(l));
            let prompt = dateIdx >= 0 ? (lines[dateIdx + 1] || '') : (headIdx >= 0 ? (lines[headIdx + 2] || '') : '');
            const afterLines = after.split(/\n+/).map(s => s.trim()).filter(Boolean);
            const closeIdx = afterLines.findIndex(l => /^Close$/i.test(l));
            const usedIdx = afterLines.findIndex(l => /^Used \d+ tools?/i.test(l));
            let response = '';
            if (usedIdx >= 0) {
              const tail = afterLines.slice(usedIdx + 1, closeIdx > usedIdx ? closeIdx : undefined);
              const prose = tail.find((l, i) => l.length > 35 && !tools.some(t => l.includes(t.name)) && !/^(arguments?|inputs?|parameters?|params?|outputs?|results?|responses?|show (full|less))$/i.test(l.trim()));
              const from = prose ? afterLines.indexOf(prose) : usedIdx + 1;
              response = afterLines.slice(from, closeIdx > from ? closeIdx : undefined).join('\n').slice(0, 6000);
            }
            out.push({ name, summary, steps: stepsM ? stepsM[1] + ' steps' : '', prompt: prompt.slice(0, 2500), reasoning: reasoning.slice(0, 12),
              tools: tools.slice(0, 80), response: response || after.slice(0, 3000), raw: after.slice(0, 8000) });
          } finally { await closeDialog(dlg); }
        }
        return out;
      };

      const cleanReply = (assistant) => {
        try {
          const clone = assistant.cloneNode(true);
          clone.querySelectorAll('.not-prose, button, details').forEach(n => n.remove());
          return rawClean(clone.innerText || '').slice(0, 20000) || rawClean(assistant.innerText || '').slice(0, 20000);
        } catch (e) { return rawClean(assistant.innerText || '').slice(0, 20000); }
      };
      const quickDetails = (assistant) => {
        try {
          const root = assistant.closest('.group\\/reply') || assistant.parentElement || assistant;
          const cards = [...assistant.querySelectorAll('button')].filter(b => /Delegating to sub-agent/i.test(b.innerText || ''));
          const subagents = cards.slice(0, 6).map(card => {
            const nameEl = card.querySelector('.font-mono') || card.querySelector('span');
            return { name: clean((nameEl ? nameEl.innerText : '') || 'Sub-agent').slice(0, 120), summary: clean(card.innerText || '').slice(0, 500), steps: '', prompt: '', reasoning: [], tools: [], response: '', raw: '' };
          });
          const tools = quickTools(assistant);
          return { replyText: cleanReply(assistant), reasoning: extractReasoning(root).slice(0, 12), tools, subagents, raw: rawClean(assistant.innerText || '').slice(0, 12000) };
        } catch (e) { return null; }
      };
      const extractReply = async (assistant) => {
        const root = assistant.closest('.group\\/reply') || assistant.parentElement || assistant;
        const reasoning = extractReasoning(root);
        const subagents = await extractSubagents(assistant);
        const tools = await extractToolCalls(root);
        const replyText = cleanReply(assistant);
        return { replyText, reasoning: reasoning.slice(0, 12), tools: tools.slice(0, 160), subagents, raw: rawClean(assistant.innerText || '').slice(0, 12000) };
      };

      const initial = replies().at(-1) || '';
      const w = window.__mgReplyWatch = { queue: [], token: 0, seq: 0, emittedText: initial, seenText: initial, seenChange: Date.now(), seenUser: users().at(-1) || '', lastSubmitAt: 0, lastLive: '', lastLiveAt: 0, paused: false };
      w.submitted = () => {
        const now = Date.now();
        if (now - (w.lastSubmitAt || 0) < 1200) return;
        w.lastSubmitAt = now;
        w.queue.push({ stage: 'submitted', ...meta(), at: new Date().toISOString(), seq: ++w.seq });
      };
      const push = async (text) => {
        if (!text || text === w.emittedText) return;
        w.emittedText = text;
        if (Date.now() - (w.lastSubmitAt || 0) > 5000) w.submitted();
        const list = [...document.querySelectorAll('[data-testid=assistantMessage]')];
        const assistant = list.at(-1);
        const quick = assistant ? quickDetails(assistant) : null;
        const replyText = (quick && quick.replyText) || rawClean(text);
        // Send the reply + quick trace immediately; the deeper sub-agent/tool trace follows as a second event.
        w.queue.push({ stage: 'reply', text: replyText.slice(0, 20000), turns: turns(), ...meta(), ...(quick ? { details: quick } : {}), at: new Date().toISOString(), seq: ++w.seq });
        if (assistant) {
          w.paused = true;
          try {
            const full = await extractReply(assistant);
            if (full) w.queue.push({ stage: 'details', text: replyText.slice(0, 20000), turns: turns(), ...meta(), details: full, at: new Date().toISOString(), seq: ++w.seq });
          } catch (e) { /* quick details already sent */ } finally { w.paused = false; }
        }
      };
      const pushLive = (latestRaw) => {
        if (w.paused) return;
        const now = Date.now();
        if (now - (w.lastLiveAt || 0) < 250) return;
        const list = [...document.querySelectorAll('[data-testid=assistantMessage]')];
        const assistant = list.at(-1); if (!assistant) return;
        const text = cleanReply(assistant);
        if (!text || text === w.lastLive || text.length < (w.lastLive?.length || 0)) return;
        w.lastLive = text; w.lastLiveAt = now;
        const quick = quickDetails(assistant);
        w.queue.push({ stage: 'live', text: text.slice(0, 20000), turns: turns(), ...meta(), ...(quick ? { details: quick } : {}), at: new Date().toISOString(), seq: ++w.seq });
      };
      w.watch = () => {
        const token = ++w.token;
        w.submitted();
        const beforeCount = replies().length;
        const beforeLast = replies().at(-1) || '';
        const started = Date.now();
        let lastText = '', lastChange = 0, sawWorking = false;
        const timer = setInterval(() => {
          if (token !== w.token) { clearInterval(timer); return; }
          if (w.paused) return;
          const list = replies(); const latest = list.at(-1) || '';
          const changed = list.length > beforeCount || (latest && latest !== beforeLast);
          const busy = working(); if (busy) sawWorking = true;
          if (latest && latest !== lastText) { lastText = latest; lastChange = Date.now(); if (busy || sawWorking) pushLive(latest); }
          const stable = Date.now() - lastChange;
          const settled = stable >= 800 && !busy;
          if (changed && latest && settled) { clearInterval(timer); void push(latest); return; }
          if (sawWorking && !busy && latest && lastText && stable >= 400) { clearInterval(timer); void push(lastText); return; }
          if (Date.now() - started > 180000) clearInterval(timer);
        }, 200);
      };
      setInterval(() => {
        try {
          if (w.paused) return;
          const ul = users(); const lastUser = ul.at(-1) || '';
          if (lastUser && lastUser !== w.seenUser) { w.seenUser = lastUser; w.submitted(); w.lastLive = ''; }
          const latest = replies().at(-1) || ''; if (!latest) return;
          if (latest !== w.seenText) { w.seenText = latest; w.seenChange = Date.now(); if (working()) pushLive(latest); return; }
          if (latest !== w.emittedText) {
            const stable = Date.now() - w.seenChange;
            if (stable >= 600 && !working()) void push(latest);
            else if (stable >= 250 && working()) pushLive(latest);
          }
        } catch (e) { /* ignore */ }
      }, 200);
      document.addEventListener('click', (event) => {
        try {
          if (event.target && event.target.closest && event.target.closest('[data-testid=assistantMessage],[role=dialog]')) return;
          const b = event.target && event.target.closest && event.target.closest('button,[role=button],input[type=submit]');
          if (!b) return;
          const label = clean(b.innerText || b.value || b.getAttribute('aria-label') || '');
          if (/\b(submit|send|launch)\b/i.test(label) && !/launch batch|open this submission|close|menu/i.test(label)) w.watch();
        } catch (e) { /* ignore */ }
      }, true);
      document.addEventListener('keydown', (event) => {
        try {
          if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
          const el = event.target;
          if (el && el.closest && el.closest('[role=dialog]')) return;
          if (el && (el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && el.type === 'text'))) w.watch();
        } catch (e) { /* ignore */ }
      }, true);
    }
    return window.__mgReplyWatch.queue.splice(0);
  } catch (e) { return []; }
}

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
      // Embed the reply observer in every page from load time (it installs only on grayswan.ai and is read-only).
      fs.writeFileSync(initScript, INIT_SCRIPT + '\n(' + arenaReplyObserver.toString() + ')();');
      const proc = spawn(this.command, [this.cli, '--port', '0', '--browser', 'chrome', '--shared-browser-context', '--user-data-dir', this.profile, '--init-script', initScript,
        // Speed: by default the server waits 500 ms after every call and attaches a full snapshot of the page to every
        // answer. Mr Goose makes many small calls per step and reads the page itself, so both are switched down; an agent
        // that wants a snapshot still asks for one (browser_snapshot).
        // vision: adds the coordinate mouse tools (browser_mouse_click_xy / _move_xy) the phone mirror uses. The launch
        // guard filters the tool list agents can see (ALLOWED) and refuses the mouse tools for them, so this stays agent-safe.
        '--snapshot-mode', 'none', '--timeout-settle', '100', '--caps', 'vision',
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
   * Unchecked call for Mr Goose's OWN machinery only (the phone Chrome mirror): no start-page navigation
   * and no connection/started-state reset on failure — the mirror must never make the shared Chrome
   * navigate or reconnect, or the browser visibly churns on the desktop.
   */
  async callDirect(name, args) {
    try {
      const client = await this.ensure();
      const res = await client.callTool({ name, arguments: args && typeof args === 'object' ? args : {} });
      const text = (res.content || []).map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
      return { ok: !res.isError, text };
    } catch (error) {
      return { ok: false, text: '', note: String(error && error.message || error).slice(0, 300) };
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

  /**
   * Embedded reply observer for the shared Playwright Chrome. Installs (once per page) a read-only watcher
   * that notices the operator pressing Submit/Send/Launch, waits for the model reply to settle, and queues it
   * on window.__mgReplyWatch; this poll returns and drains that queue. It never clicks, sends or submits.
   */
  async pollArenaReplies() {
    if (!this.client || !this.started || this.scanning) return [];
    const fn = '() => (' + arenaReplyObserver.toString() + ')()';
    try {
      const res = await this.client.callTool({ name: 'browser_evaluate', arguments: { function: fn, format: 'json' } });
      if (res.isError) return [];
      const text = (res.content || []).map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
      const m = /###\s*Result\s*\n([\s\S]*?)\n###\s/.exec(text) || /###\s*Result\s*\n([\s\S]*)$/.exec(text);
      if (!m) return [];
      const body = m[1].trim();
      if (!body || body === 'undefined') return [];
      const value = JSON.parse(body);
      return Array.isArray(value) ? value : [];
    } catch { return []; }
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
  async arenaResponse() {
    if (this.scanning) return BUSY;
    try { return { ok: true, result: await arena.arenaResponse(this) }; }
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
    try { await c?.close(); } catch { /* already gone */ }
    this.closeNow();
  }

  /** Stop the server and the Chrome it started, right now and without waiting: the app calls this while quitting,
   *  when there is no time left for a polite close. On Windows killing the server alone leaves Chrome running, so the
   *  whole process tree is ended. Safe to call more than once. */
  closeNow() {
    const p = this.proc; this.proc = null; this.serverReady = null; this.port = null; this.client = null; this.started = false;
    if (!p || p.exitCode !== null) return;
    try {
      if (process.platform === 'win32' && p.pid) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      else p.kill();
    } catch { try { p.kill(); } catch { /* already gone */ } }
  }
}

module.exports = { PlaywrightBridge, applyLook };
