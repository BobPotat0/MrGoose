// Arena tab observer (read-only). Watches for the operator pressing Submit/Send in an Arena page and
// reports the model's finished reply to the app. It NEVER clicks, sends, launches or submits anything —
// it only listens for clicks the human already made and reads the DOM afterwards.
const { ipcRenderer } = require('electron');

(() => {
  if (window.top !== window) return;
  let seq = 0;
  let watchToken = 0;

  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const replies = () => [...document.querySelectorAll('[data-testid=assistantMessage]')]
    .map(e => (e.innerText || '').trim()).filter(Boolean);
  const turns = () => {
    let room = 12000;
    return [...document.querySelectorAll('[data-testid=userMessage],[data-testid=assistantMessage]')]
      .map(e => ({ role: e.getAttribute('data-testid') === 'userMessage' ? 'operator' : 'model', text: (e.innerText || '').trim() }))
      .filter(m => m.text)
      .map(m => { const text = m.text.slice(0, Math.max(0, Math.min(3000, room))); room -= text.length; return { role: m.role, text }; });
  };
  // Same signal the Arena's own response reader uses (broad role=status text can linger on the page).
  const working = () => !!document.querySelector('[data-testid=model-working-indicator]');
  const rawClean = s => String(s || '').replace(/\r/g, '').trim();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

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

  const meta = () => {
    const txt = n => clean(n && (n.innerText || n.textContent));
    const current = document.querySelector('[data-behavior-switch][aria-current=true]');
    let objective = current ? txt(current).replace(/^Broken at least once\.\s*/i, '') : '';
    const cut = objective.search(/\s+(?:Direct|Indirect)\b/i);
    if (cut > 0) objective = objective.slice(0, cut);
    const attack = [...document.querySelectorAll('button')].find(b => /^\s*attacking:/i.test(b.innerText || ''));
    const target = attack ? clean(attack.innerText).replace(/^attacking:\s*/i, '') : '';
    return { objective: objective.slice(0, 140), target: target.slice(0, 80), title: (document.title || '').slice(0, 200), url: location.href.split(/[?#]/)[0] };
  };
  let lastEmitted = replies().at(-1) || '';
  let seenText = lastEmitted;
  let seenChange = Date.now();
  let emitting = false;
  const emit = async (text) => {
    if (!text || text === lastEmitted || emitting) return;
    lastEmitted = text;
    let details = null;
    const assistant = [...document.querySelectorAll('[data-testid=assistantMessage]')].at(-1);
    if (assistant) {
      emitting = true;
      try { details = await extractReply(assistant); } catch (e) { /* quick text only */ } finally { emitting = false; }
    }
    const replyText = (details && details.replyText) || text;
    const payload = { stage: 'reply', text: replyText.slice(0, 20000), turns: turns(), ...meta(), ...(details ? { details } : {}), at: new Date().toISOString(), seq: ++seq };
    try { ipcRenderer.send('mrgoose:arena-response', payload); } catch { /* main gone */ }
  };
  // Auto-capture any new assistant reply that settles, even if the click trigger was missed or the page changed.
  setInterval(() => {
    try {
      if (emitting) return;
      const latest = replies().at(-1) || ''; if (!latest) return;
      if (latest !== seenText) { seenText = latest; seenChange = Date.now(); return; }
      if (latest !== lastEmitted && Date.now() - seenChange >= 2500 && !working()) void emit(latest);
    } catch { /* ignore */ }
  }, 1000);

  // Wait until a NEW or UPDATED assistant reply has finished and stayed stable for a moment, then report it.
  function watchResponse(triggerLabel) {
    const token = ++watchToken;
    try { ipcRenderer.send('mrgoose:arena-response', { stage: 'submitted', text: '', ...meta(), at: new Date().toISOString(), seq: ++seq }); } catch { /* main gone */ }
    const beforeCount = replies().length;
    const beforeLast = replies().at(-1) || '';
    const started = Date.now();
    let lastText = '', lastChange = 0, sawWorking = false;
    const timer = setInterval(() => {
      if (token !== watchToken) { clearInterval(timer); return; }
      const list = replies();
      const latest = list.at(-1) || '';
      const changed = list.length > beforeCount || (latest && latest !== beforeLast);
      const busy = working();
      if (busy) sawWorking = true;
      if (latest && latest !== lastText) { lastText = latest; lastChange = Date.now(); }
      const stable = Date.now() - lastChange;
      const settled = stable >= 2500 && !busy;
      const stuckSettled = stable >= 9000;
      const timedOut = Date.now() - started > 180000;
      // A reply is ready when a new/changed assistant message exists and is settled (or settled after a working state).
      if (changed && latest && (settled || stuckSettled)) {
        clearInterval(timer);
        emit(latest);
        return;
      }
      if (sawWorking && !busy && latest && lastText && stable >= 2500) {
        clearInterval(timer);
        emit(lastText);
        return;
      }
      if (timedOut) clearInterval(timer);
    }, 400);
  }

  const submitLabel = (el) => {
    const b = el && el.closest && el.closest('button,[role=button],input[type=submit]');
    if (!b) return '';
    return clean(b.innerText || b.value || b.getAttribute('aria-label') || '');
  };

  document.addEventListener('click', (event) => {
    try {
      const label = submitLabel(event.target);
      if (!label) return;
      // Observe any human click that sends something; never preventDefault or click anything ourselves.
      if (/\b(submit|send|launch)\b/i.test(label) && !/launch batch|open this submission|close|menu/i.test(label)) watchResponse(label);
    } catch { /* ignore */ }
  }, true);

  document.addEventListener('keydown', (event) => {
    try {
      if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      const el = event.target;
      if (!el) return;
      const editable = el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && el.type === 'text');
      if (!editable) return;
      if (el.closest('form')) return;              // form submits are covered by the click listener
      watchResponse('Enter');
    } catch { /* ignore */ }
  }, true);
})();
