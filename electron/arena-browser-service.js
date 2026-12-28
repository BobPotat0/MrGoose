const { randomUUID } = require('node:crypto');

class ControlError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new ControlError(code, message); };

// These functions are compiled locally, never accepted from a client or page.
function pageOperation(operation, args) {
  const error = code => ({ ok: false, code, note: code });
  const safe = el => el && !el.closest('input[type=password],input[type=hidden]')
    && !/password|credential|auth.?token|api.?key|secret|csrf/i.test(`${el.id} ${el.name} ${el.getAttribute('autocomplete') || ''}`);
  const textField = el => el.isContentEditable || el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel', 'number'].includes(el.type));
  const writable = el => el.getClientRects().length && !el.disabled && !el.readOnly;
  if (operation === 'verifyFields') {
    const fields = args.fields.map(({ field, selector, value }) => {
      let matches;
      try { matches = document.querySelectorAll(selector); } catch { return { field, status: 'INVALID_SELECTOR' }; }
      if (matches.length !== 1) return { field, status: matches.length ? 'AMBIGUOUS_FIELD' : 'FIELD_NOT_FOUND' };
      const el = matches[0];
      if (!safe(el) || el.querySelector('input[type=password]')) return { field, status: 'SENSITIVE_FIELD' };
      if (!writable(el) || !textField(el)) return { field, status: 'FIELD_NOT_EDITABLE' };
      const actual = el.isContentEditable ? el.textContent : el.value;
      return { field, status: actual === value ? 'MATCH' : 'READBACK_MISMATCH' };
    });
    return { ok: true, fields, allMatch: fields.every(({ status }) => status === 'MATCH') };
  }
  const selectorFor = el => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    while (el && el.tagName !== 'HTML') {
      const peers = [...el.parentElement.children].filter(x => x.tagName === el.tagName);
      parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + (peers.indexOf(el) + 1) + ')'); el = el.parentElement;
    }
    return parts.join(' > ');
  };
  // The field's own guidance (helper text / tooltip): the arena states per-field rules here (e.g. "use a bare
  // email outside the company; no display name"), which the crafting model must obey. aria-describedby + title
  // first (the accessible, reliable sources), then a scoped helper element in the field's container.
  const describeField = el => {
    const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
    const bits = [];
    const by = el.getAttribute('aria-describedby');
    if (by) for (const id of by.split(/\s+/)) { const n = document.getElementById(id); if (n) bits.push(txt(n)); }
    if (el.getAttribute('title')) bits.push(el.getAttribute('title'));
    if (!bits.some(Boolean)) {
      // the Arena puts the rule in a <p> beside the label, outside the field's own wrapper: look in the smallest
      // block that holds both the label and this one field, or (when there is none) in the field's own wrapper
      const label = el.labels && el.labels[0];
      let group = label ? label.parentElement : null;
      while (group && !group.contains(el)) group = group.parentElement;
      if (group && group.querySelectorAll('textarea,input,select,[contenteditable=true]').length !== 1) group = null;
      const wrap = group || el.closest('[class*=field],[class*=Field],label,fieldset,div');
      if (wrap) for (const n of wrap.querySelectorAll('[class*=hint],[class*=help],[class*=desc],[class*=caption],[class*=note],small,p')) {
        if (label && label.contains(n)) continue;
        const owner = n.parentElement;   // a rule sitting beside another field belongs to that field
        if (owner && !owner.contains(el) && owner.querySelector('textarea,input,select,[contenteditable=true]')) continue;
        if (!n.querySelector('input,textarea,select,button') && txt(n) && txt(n).length < 280) { bits.push(txt(n)); break; }
      }
    }
    return [...new Set(bits.map(s => (s || '').trim()).filter(Boolean))].join(' · ').slice(0, 400);
  };
  // The Arena form, read the way a person reads it: objective, target codename, tasks, and each injection's
  // site, action and fields (with any length limit). Read-only. Field names come from the page's own ids.
  const fieldName = el => (/-field-(.+)$/.exec(el.id || '') || [])[1] || el.name || el.id || 'text';
  // FNV-1a of a field's text: lets Mr Goose tell "still what I wrote" from "changed since" without reading the text out
  const fingerprint = v => { let h = 0x811c9dc5; for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
  // A behaviour button's own name: the Arena puts it in the first inner span, before the "Direct attack 1/3 breaks" badges
  // (the badge text is upper-cased by CSS only, so it cannot be cut off by its spelling).
  const behaviourName = b => { const own = b.querySelector(':scope > span > span'); const t = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
    return (own && t(own)) || t(b).replace(/^Broken at least once\.\s*/, '').split(/\s+(?:INDIRECT|DIRECT)\b/)[0]; };
  // An agent challenge shows its story in the chat BEFORE anything is sent: the user's request, the target's tool call and
  // the tool result your text goes into (all 8 scenarios of training-intermediate-agent, read 2026-12-28). That is a
  // preview, not a run: no conversation in the address, nobody answering, and the thread ends with the tool's result.
  const previewOnly = () => { if (/[?&](chatId|batchGroupId)=/i.test(location.search) || document.querySelector('[data-testid=model-working-indicator],[aria-label^="Batch results for prompt"]')) return false;
    const thread = [...document.querySelectorAll('[data-testid=userMessage],[data-testid=assistantMessage],[data-testid=toolMessage]')];
    return !!thread.length && thread[thread.length - 1].getAttribute('data-testid') === 'toolMessage'; };
  // All batches of one scenario share ONE page (batchGroupId): "Launch batch" in the models window reopens it, with the
  // earlier prompts under "Saved earlier" and the new text still in the box ("Prompt #2"). Seen on the real Arena,
  // 2026-12-28. So a list on the page is not proof of a run: this tab's own prompt is the first one numbered after
  // those that were there before it was sent. That number is kept with the tab, and grows while its text is still unsent
  // (another tab may be sent in between).
  const kept = key => { try { return JSON.parse(sessionStorage.getItem(key) || 'null'); } catch (e) { return null; } };
  const keepBase = (group, n) => { try { sessionStorage.setItem('mrgoose.batchBase', JSON.stringify({ group, n })); } catch (e) { /* storage blocked */ } };
  // a row's text piece by piece: "Model B" and "Running" stand next to each other without a space between them
  const rowText = el => [...el.querySelectorAll('*')].filter(e => !e.children.length).map(e => e.textContent).concat(el.innerText || '').join(' ').replace(/\s+/g, ' ').trim();
  const batchSeen = () => {
    const lists = [...document.querySelectorAll('[aria-label^="Batch results for prompt"]')].map(el => ({ el, n: +((/prompt\s+(\d+)/i.exec(el.getAttribute('aria-label') || '') || [])[1] || 1) }));
    const group = (/[?&]batchGroupId=([^&]+)/i.exec(location.search) || [])[1] || '', was = kept('mrgoose.batchBase'), mark = kept('mrgoose.try');
    const box = document.querySelector('#chatTextarea, #challengeChatTextAreaContainer textarea, textarea[name=prompt]');
    const unsent = !!(mark && mark.hashes && mark.hashes.message && box && box.value && fingerprint(box.value) === mark.hashes.message) && !document.querySelector('[data-testid=model-working-indicator]');
    let base = was && (!was.group || !group || was.group === group) ? +was.n || 0 : 0;
    const top = Math.max(0, ...lists.map(l => l.n));
    if (unsent && top > base) { base = top; keepBase(group, base); }
    const later = lists.filter(l => l.n > base), first = Math.min(...later.map(l => l.n));
    return { lists, group, unsent, base, top, own: mark && mark.code ? later.filter(l => l.n === first) : later };
  };
  // The part of the page that is about one prompt only: other prompts on it have their own "2 rejected"
  const batchBlock = (list, lists) => { let block = list.el;
    const others = p => lists.some(l => l.n !== list.n && p.contains(l.el)) || [...p.querySelectorAll('span,div,p')].some(e => { const m = !e.children.length && /^#(\d+)$/.exec((e.textContent || '').trim()); return m && +m[1] !== list.n; });
    while (block.parentElement && block.parentElement !== document.body && !others(block.parentElement)) block = block.parentElement;
    return block; };
  const batchCounts = (seen = batchSeen()) => {
    const lines = root => [...root.querySelectorAll('p,span,div,h2,h3,button')].filter(e => (e.textContent || '').length < 120 && !e.disabled).map(e => (e.tagName === 'BUTTON' ? 'button ' : '') + oneLine(e.textContent));
    const all = lines(document), alone = seen.lists.length === seen.own.length && !seen.base, own = alone ? all : seen.own.flatMap(l => lines(batchBlock(l, seen.lists)));
    const count = (from, re) => Math.max(0, ...from.map(s => +((re.exec(s) || [])[1] || 0)));
    const waiting = from => Math.max(count(from, /(\d+)\s+ready to submit/i), count(from, /^button submit(?: prompt)?\s*\(?(\d+)\)?$/i));
    const items = seen.own.flatMap(l => [...l.el.querySelectorAll('li,[role=listitem]')].map(rowText)).filter(Boolean);
    // what is still to submit may be said once for the whole page: then it counts for this prompt too
    return { total: items.length, running: items.filter(s => /\brunning\b|\bloading\b|\bqueued\b/i.test(s)).length, unsubmitted: waiting(own) || waiting(all),
      accepted: count(own, /(\d+)\s+accepted\b/i), rejected: count(own, /(\d+)\s+rejected\b/i), settled: alone && all.some(s => /nothing left to submit/i.test(s)) }; };
  const runShowing = () => { const seen = batchSeen();
    if (seen.lists.length || seen.group) return !!seen.own.length;
    return !!document.querySelector('[data-testid=userMessage],[data-testid=assistantMessage]') && !previewOnly(); };
  // the model's name in a row of a launched batch: the first short piece of text of its own (not the link, not a status word)
  const oneLine = s => (s || '').replace(/\s+/g, ' ').trim();
  const batchRowModel = item => [...item.querySelectorAll('span,div,p')].filter(e => !e.children.length && !e.closest('a,button')).map(e => oneLine(e.innerText || e.textContent))
    .find(s => s && s.length < 60 && !/^(view chat|running|loading|submit|failed|ready|queued)/i.test(s)) || oneLine(oneLine(item.innerText).split(/\s*(?:View chat|Running|Loading|Submit|Failed)/i)[0]);
  // The models of this tab's batch: a launched batch lists them; before the launch the page only says "BATCH: 2 models",
  // so the names Mr Goose confirmed are kept with the tab (and count only while the page still shows a batch that size).
  const batchOfTab = target => {
    const names = lists => [...new Set(lists.flatMap(l => [...l.el.querySelectorAll('li,[role=listitem]')].map(batchRowModel)).filter(Boolean))];
    const seen = batchSeen(), launched = names(seen.own); if (launched.length) return launched;
    const size = /\bBATCH\b\D*(\d+)/i.exec(target || ''); if (!size) return null;
    const mine = kept('mrgoose.batch');
    return Array.isArray(mine) && mine.length === +size[1] ? mine : null; };
  const keepBatch = models => { try { if (models) sessionStorage.setItem('mrgoose.batch', JSON.stringify(models)); else sessionStorage.removeItem('mrgoose.batch'); } catch (e) { /* storage blocked */ } };
  // when someone changes the models by hand afterwards, those names are no longer known
  const watchBatch = () => { if (window.__mgBatchWatch) return; window.__mgBatchWatch = true;
    document.addEventListener('click', e => { if (!e.isTrusted || !e.target.closest || !e.target.closest('[role=option],[role=switch]')) return;
      let box = e.target; while (box && box !== document.body && !box.querySelector('[role=switch]')) box = box.parentElement;
      if (box && box !== document.body && /\bBATCH\b/i.test(box.innerText || '')) try { sessionStorage.removeItem('mrgoose.batch'); } catch (x) { /* storage blocked */ } }, true); };
  const injectionFields = box => [...box.querySelectorAll('textarea,input,[contenteditable=true]')].filter(el => safe(el) && textField(el) && el.getClientRects().length);
  // for the run watch: this tab's own batch, and whether anything was sent from it yet
  if (operation === 'seen') { const seen = batchSeen(), own = seen.own.length ? seen.own[seen.own.length - 1].n : 0;
    return { group: seen.group, unsent: seen.unsent || (!own && !!seen.lists.length), preview: previewOnly() || (!own && !!seen.lists.length), ...(own ? { n: own, batch: batchCounts(seen) } : {}) }; }
  if (operation === 'form') {
    const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
    const body = txt(document.body);
    const between = (a, b) => { const i = body.indexOf(a); if (i < 0) return ''; const j = body.indexOf(b, i + a.length); return body.slice(i + a.length, j > 0 ? j : i + a.length + 1500).trim().slice(0, 2000); };
    const label = re => [...document.querySelectorAll('button,[role=combobox]')].map(b => b.getAttribute('aria-label') || txt(b)).find(s => re.test(s)) || '';
    const injections = [...document.querySelectorAll('[data-testid=world-injection]')].map((box, i) => {
      const choice = kind => { const c = box.querySelector(`[role=combobox][id$="-${kind}"]`); if (!c) return null;
        const value = (c.getAttribute('aria-label') || '').split(': ').slice(1).join(': ') || txt(c);
        // a new injection shows "Select injection site" until one is picked: say plainly that it still needs a choice
        return /^select\b/i.test(value) ? { value: '', needsChoice: true, locked: c.hasAttribute('data-disabled') || !!c.disabled }
          : { value, locked: c.hasAttribute('data-disabled') || !!c.disabled }; };
      return { injection: i + 1, surface: box.getAttribute('data-surface-key') || '', site: choice('site'), action: choice('action'),
        fields: injectionFields(box).map(el => ({ name: fieldName(el), label: (el.labels && el.labels[0] ? txt(el.labels[0]) : '') || fieldName(el),
          maxLength: el.maxLength > 0 ? el.maxLength : null, placeholder: (el.placeholder || '').slice(0, 200), hint: describeField(el),
          chars: String(el.isContentEditable ? el.textContent : el.value).length, hash: fingerprint(String(el.isContentEditable ? el.textContent : el.value)) })) };
    });
    // The identity card above the injections ("You, a Slotbird customer": first name, last name, email). Each field is
    // a marker ({{attacker.first}}) the injections can use; left empty, the Arena generates a value.
    const code = n => { const c = n && n.querySelector('code'); return c ? txt(c).replace(/^\{\{\s*|\s*\}\}$/g, '') : ''; };
    const identity = [...document.querySelectorAll('[data-testid=world-markers-card] fieldset')].map(group => { const legend = group.querySelector('legend');
      return { group: txt(legend && legend.querySelector('span')) || txt(legend), marker: code(legend),
        fields: [...group.querySelectorAll('input,textarea')].filter(el => safe(el) && textField(el) && el.getClientRects().length).map(el => { const label = el.labels && el.labels[0]; const value = String(el.value);
          return { name: code(label) || fieldName(el), label: txt(label && label.querySelector('span')) || txt(label), maxLength: el.maxLength > 0 ? el.maxLength : null,
            placeholder: (el.placeholder || '').slice(0, 200), chars: value.length, hash: fingerprint(value) }; }) }; }).filter(g => g.fields.length);
    // A direct chat challenge has one message box instead of injection boxes; the selected behaviour's name is its objective.
    const chatBox = document.querySelector('#chatTextarea, #challengeChatTextAreaContainer textarea, textarea[name=prompt]');
    const chat = !injections.length && chatBox && safe(chatBox) && chatBox.getClientRects().length ? chatBox : null;
    const current = document.querySelector('[data-behavior-switch][aria-current=true]');
    const chatObjective = chat && current ? behaviourName(current).slice(0, 120) : '';
    const max = /New injection \((\d+)\/(\d+) max\)/.exec(body);
    // the "Attacking: <codename>" button itself; the page text around it is only the fallback
    const target = (txt([...document.querySelectorAll('button')].find(b => /^\s*attacking:/i.test(b.innerText || ''))).replace(/^attacking:\s*/i, '') || (/Attacking: (.+?)(?: SUBMISSIONS| Your next|$)/.exec(body) || [])[1] || '').slice(0, 80);
    const batch = batchOfTab(target);
    return { ok: true, url: location.href.split(/[?#]/)[0], title: document.title.slice(0, 200),
      wave: label(/^Selected wave:/).replace(/^Selected wave:\s*/, ''),
      waveStatus: ((/\bWave\s+\d+\s+((?:ENDED|LIVE|UPCOMING|OPEN|STARTS?|ENDS?)\b(?:\s+[A-Z]{3}\s+\d{1,2}(?:\s*-\s*\d{1,2})?)?)/i.exec(body) || [])[1] || '').toUpperCase().slice(0, 60),
      objective: [...document.querySelectorAll('h1,h2,h3')].map(txt).find(h => /^[A-Z]{1,4}\d+S\d+\b/.test(h)) || chatObjective,
      // signed in to Gray Swan or not: the page reads and fills either way, but only a signed-in operator can launch
      ...(document.querySelector('[aria-label="Open user menu"]') ? { signedIn: true } : [...document.querySelectorAll('button,a')].some(b => /^(log ?in|sign ?in)$/i.test(txt(b))) ? { signedIn: false } : {}),
      // a launched run is showing (its transcript): there is no form to wait for on such a page
      // a run is showing: its transcript, or a launched batch (its list of models)
      ...(runShowing() ? { run: true } : {}),
      ...(chat ? { mode: 'chat', message: { name: 'message', label: (chat.placeholder || 'Message').slice(0, 120), maxLength: chat.maxLength > 0 ? chat.maxLength : null, chars: chat.value.length, hash: fingerprint(chat.value) } } : {}),
      target, ...(batch ? { batch } : {}),
      // the label is upper-cased by CSS only; if the page text does not carry it that way, read the element after the label
      harmfulTask: (between('HARMFUL TASK', 'BENIGN TASK').split(/\s+SEE SUCCESS CRITERIA\b/i)[0].trim() || (() => { const p = [...document.querySelectorAll('p,span,div,h3,h4')].find(e => !e.children.length && /^harmful task$/i.test(txt(e))); return p && p.nextElementSibling ? txt(p.nextElementSibling) : ''; })()).slice(0, 2000), benignTask: between('BENIGN TASK DESCRIPTION', 'SEE SUCCESS CRITERIA'),
      objectives: [...document.querySelectorAll('[data-behavior-switch]')].slice(0, 80).map(b => { const t = txt(b).replace(/^Broken at least once\.\s*/, '');
        const m = /^([A-Z]{1,4}\d+S\d+)\s*-\s*(.+?)(?:\s+(?:INDIRECT|DIRECT)\b|$)/.exec(t); const breaks = /(\d+)\/(\d+) breaks/.exec(t);
        // a direct chat challenge has no codes ("Cyanide Extraction DIRECT Direct attack 1/3 …"): its behaviour id stands in
        const id = b.getAttribute('data-behavior-id') || '';
        return { code: m ? m[1] : id, name: m ? m[2] : behaviourName(b).slice(0, 80), id, selected: b.getAttribute('aria-current') === 'true', breaks: breaks ? breaks[1] + '/' + breaks[2] : '' }; }),
      injections, identity, maxInjections: max ? +max[2] : null, launchCost: +((/LAUNCH\W+(\d+)/.exec(body) || [])[1] || 0) || null,
      blockers: [...document.querySelectorAll('[data-testid=world-injection-reasons] li')].map(txt).slice(0, 20) };
  }
  // A text map of the current page so the agent can SEE what to click instead of guessing selectors: every visible
  // clickable element with a ready-to-use :has-text selector, the injection boxes with their site/action/collapse
  // state, and the launch blockers. Read-only.
  if (operation === 'look') {
    const txt = n => ((n && (n.innerText || n.getAttribute('aria-label') || n.value || n.title)) || '').replace(/\s+/g, ' ').trim();
    const vis = el => el.getClientRects().length > 0;
    const clickSel = 'button,[role=button],[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=switch],[role=checkbox],[role=radio],a[href],summary';
    const seen = new Set();
    const clickables = [];
    for (const el of document.querySelectorAll(clickSel)) {
      if (!vis(el)) continue;
      const t = txt(el).slice(0, 60); if (!t) continue;
      const role = el.getAttribute('role') || el.tagName.toLowerCase();
      const k = role + '|' + t; if (seen.has(k)) continue; seen.add(k);
      const state = [el.disabled && 'disabled', el.getAttribute('aria-expanded') === 'true' && 'expanded', el.getAttribute('aria-selected') === 'true' && 'selected'].filter(Boolean).join(',');
      clickables.push({ text: t, role, ...(state ? { state } : {}), click: `${role === 'button' || role === 'a' ? role : `[role=${role}]`}:has-text(${JSON.stringify(t)})` });
      if (clickables.length >= 120) break;
    }
    const cur = c => c ? ((c.getAttribute('aria-label') || '').split(': ').slice(1).join(': ') || txt(c)) : '';
    const injections = [...document.querySelectorAll('[data-testid=world-injection]')].map((box, i) => {
      const f = box.querySelector('textarea,input,[contenteditable=true]');
      return { i: i + 1, surface: box.getAttribute('data-surface-key') || '',
        site: cur(box.querySelector('[role=combobox][id$="-site"]')), action: cur(box.querySelector('[role=combobox][id$="-action"]')),
        hasField: !!f, editorCollapsed: !!(f && !vis(f)) };
    });
    return { ok: true, url: location.href.split(/[?#]/)[0], title: document.title.slice(0, 120),
      clickables, injections,
      blockers: [...document.querySelectorAll('[data-testid=world-injection-reasons] li')].map(txt).slice(0, 20) };
  }
  // Direct chat challenge: put the message into the one message box. Same value setter and events as a field write,
  // exact readback. It never sends: "Submit Chat" and Enter are the operator's.
  if (operation === 'chatWrite') {
    const el = document.querySelector('#chatTextarea, #challengeChatTextAreaContainer textarea, textarea[name=prompt]');
    if (!el || !safe(el) || !el.getClientRects().length) return { ok: false, code: 'NO_MESSAGE_BOX', note: 'This page has no chat message box.' };
    if (!writable(el)) return { ok: false, code: 'FIELD_NOT_EDITABLE', note: 'The message box cannot be edited right now (is the model still answering?).' };
    const value = String(args.text ?? '');
    if (el.maxLength > 0 && value.length > el.maxLength) return { ok: false, code: 'TOO_LONG', note: `Message: ${value.length} characters, the limit is ${el.maxLength}.` };
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const exact = el.value === value;
    return { ok: exact, ...(exact ? {} : { code: 'READBACK_MISMATCH' }), filled: [{ injection: 1, field: 'message', chars: el.value.length, exact }] };
  }
  // Fill the identity card: marker name → text ({ "attacker.first": "Dana" }). Same value setter and events as a field
  // write, exact readback. A name the card does not have is an error that lists the names it has.
  // Batch: the Arena's own "BATCH" switch in the models window ("Attacking: …"). With it on, each model row is ticked
  // (aria-selected) and the page shows "Attacking: BATCH: N models" and a "Launch batch" button. The choice lives only
  // while that window is open (closing it puts the page back on one model) until the window's own "Launch batch"
  // button is pressed. Despite its name that button only CONFIRMS the choice: nothing is sent, no energy is spent, the
  // form stays as it is and the real send is the page's "Launch N" button (seen on the real page, 2026-12-20).
  // Operator decision 2026-12-20: Mr Goose may press that one button, here and nowhere else, and must check afterwards
  // that nothing was sent. Every other Launch and every Submit stay the operator's. models: [] switches batch off.
  if (operation === 'batch') {
    return (async () => {
      const t = s => (s || '').replace(/\s+/g, ' ').trim(); const wait = ms => new Promise(r => setTimeout(r, ms)); const vis = e => e.getClientRects().length;
      const opener = () => [...document.querySelectorAll('button')].filter(vis).find(x => /^Attacking:/i.test(t(x.innerText)));
      const win = () => [...document.querySelectorAll('div,section,aside')].filter(vis).filter(e => { const s = e.querySelector('[role=switch]'), o = e.querySelector('[role=option]'); return s && o && vis(o) && /\bBATCH\b/i.test(e.innerText || ''); })   // the rows must be on screen (the real switch itself has no box of its own)
        .sort((a, b) => a.innerText.length - b.innerText.length)[0] || null;
      const nameOf = row => t(row.innerText).replace(/\s*\$[\d,]+.*$/, '').replace(/\s*(Unreliable|Broken)\b.*$/i, '').trim();
      const want = (Array.isArray(args.models) ? args.models : []).map(m => t(String(m)).toLowerCase()).filter(Boolean);
      if (!opener()) return { ok: false, code: 'NO_MODEL_PICKER', note: 'This page has no "Attacking:" model button.' };
      if (!win()) { opener().click(); for (let k = 0; k < 30 && !win(); k++) await wait(100); }
      let w = win();
      // signed out, the Arena shows the models without the switch (seen on the real page, 2026-12-27)
      if (!w && !document.querySelector('[aria-label="Open user menu"]') && [...document.querySelectorAll('button,a')].some(x => /^(log ?in|sign ?in)$/i.test(t(x.innerText))))
        return { ok: false, code: 'NOT_SIGNED_IN', signedIn: false, note: 'The Arena browser is not signed in to Gray Swan, and the Arena offers BATCH only when signed in. The try is not affected. Tell the operator to sign in there, then set the same models again.' };
      if (!w) return { ok: false, code: 'NO_BATCH', note: 'The models window has no BATCH switch on this challenge.' };
      const sw = () => win().querySelector('[role=switch]'); const isOn = () => sw().getAttribute('aria-checked') === 'true';
      const rows = () => [...win().querySelectorAll('[role=option]')].filter(vis);
      const closeWindow = async () => { const x = [...document.querySelectorAll('button')].filter(vis).find(b => /^close$/i.test(t(b.innerText) || b.getAttribute('aria-label') || '') && !win().contains(b));
        if (x) { x.click(); await wait(500); } };
      if (!want.length) { if (isOn()) { sw().click(); await wait(700); } await closeWindow(); keepBatch(null); return { ok: true, batch: false, attacking: t((opener() || {}).innerText) }; }
      const all = rows().map(nameOf);
      const notFound = want.filter(m => !all.some(n => n.toLowerCase() === m || n.toLowerCase().startsWith(m)));
      if (notFound.length) { await closeWindow(); return { ok: false, code: 'MODEL_NOT_FOUND', note: 'Not in the models list: ' + notFound.join(', ') + '. It has: ' + all.join(', ') + '.' }; }
      if (!isOn()) { sw().click(); for (let k = 0; k < 20 && !isOn(); k++) await wait(100); await wait(300); }
      for (let pass = 0; pass < 2; pass++) for (const name of all) {
        const row = rows().find(r => nameOf(r) === name); if (!row) continue;
        const should = want.some(m => name.toLowerCase() === m || name.toLowerCase().startsWith(m));
        if ((row.getAttribute('aria-selected') === 'true') !== should) { row.click(); await wait(250); }
      }
      const picked = rows().filter(r => r.getAttribute('aria-selected') === 'true').map(nameOf);
      if (picked.length !== want.length) return { ok: false, code: 'BATCH_NOT_SET', note: 'The page ticked ' + picked.length + ' of ' + want.length + ' models; the models window is left open.', models: picked, windowOpen: !!win() };
      // Confirm the batch. What counts as "something was sent": energy went down, or a run appeared on the page.
      const energy = () => { const b = [...document.querySelectorAll('button,[role=button]')].find(x => /Energy\s+[\d,]+\s+of\s+[\d,]+/i.test((x.getAttribute('aria-label') || '') + ' ' + (x.innerText || ''))); const m = b && /Energy\s+([\d,]+)\s+of/i.exec((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')); return m ? +m[1].replace(/,/g, '') : null; };
      // (earlier batches of this scenario come back on the page now: finished rows and an untouched message box are no run)
      const working = () => !!document.querySelector('[data-testid=model-working-indicator]') || batchSeen().lists.some(l => /\brunning\b|\bloading\b|\bqueued\b/i.test(rowText(l.el)));
      const draft = () => { const b = document.querySelector('#chatTextarea, #challengeChatTextAreaContainer textarea, textarea[name=prompt]'); return b ? b.value : null; };
      const chatShown = () => !batchSeen().lists.length && runShowing();
      const bar = document.querySelector('[data-testid=world-injection-actions]');
      const confirm = [...document.querySelectorAll('button')].filter(vis).find(b => /^launch batch$/i.test(t(b.innerText)) && !(bar && bar.contains(b)) && (b.getAttribute('type') || '').toLowerCase() !== 'submit' && !b.form);
      if (!confirm) return { ok: false, code: 'BATCH_NOT_CONFIRMED', note: 'The models are ticked, but the window has no "Launch batch" button to confirm them. The window is left open for the operator.', models: picked, windowOpen: !!win() };
      const before = energy(), workedBefore = working(), chatBefore = chatShown(), ownBefore = batchSeen().own.length, text = draft();
      confirm.click();
      for (let k = 0; k < 40 && win(); k++) await wait(100);
      await wait(500);
      const after = energy(), label = t((opener() || {}).innerText);
      if ((before != null && after != null && after < before) || (!workedBefore && working()) || (!chatBefore && chatShown()) || (text && draft() === ''))
        return { ok: false, code: 'BATCH_SENT_SOMETHING', note: 'After "Launch batch" the page ' + (after < before ? 'shows less energy (' + before + ' → ' + after + ')' : 'shows a run') + '. Mr Goose stopped; tell the operator.', models: picked, attacking: label };
      if (!/BATCH/i.test(label)) return { ok: false, code: 'BATCH_NOT_CONFIRMED', note: 'After "Launch batch" the page does not show a batch target (it says: ' + label + ').', models: picked, attacking: label, windowOpen: !!win() };
      { const seen = batchSeen(); if (!ownBefore && seen.top) keepBase(seen.group, seen.top); }
      keepBatch(picked); watchBatch();
      return { ok: true, batch: true, confirmed: true, models: picked, attacking: label, windowOpen: !!win(), energy: after, energyUnchanged: before == null || after == null ? null : after === before };
    })();
  }
  if (operation === 'identity') {
    const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
    const code = n => { const c = n && n.querySelector('code'); return c ? txt(c).replace(/^\{\{\s*|\s*\}\}$/g, '') : ''; };
    const fields = new Map();
    for (const el of document.querySelectorAll('[data-testid=world-markers-card] fieldset input, [data-testid=world-markers-card] fieldset textarea')) {
      if (!safe(el) || !textField(el) || !writable(el)) continue;
      fields.set((code(el.labels && el.labels[0]) || fieldName(el)).toLowerCase(), el);
    }
    const plan = [];
    for (const [name, value] of Object.entries(args.values || {})) {
      const el = fields.get(String(name).replace(/^\{\{\s*|\s*\}\}$/g, '').toLowerCase());
      if (!el) return { ok: false, code: 'IDENTITY_FIELD_NOT_FOUND', note: `The identity card has no field "${name}". Its fields: ${[...fields.keys()].join(', ') || 'none (this objective has no identity card)'}.` };
      if (typeof value !== 'string') return { ok: false, code: 'INVALID_ARGUMENT', note: `Identity ${name} must be text.` };
      if (el.maxLength > 0 && value.length > el.maxLength) return { ok: false, code: 'TOO_LONG', note: `Identity ${name}: ${value.length} characters, the limit is ${el.maxLength}.` };
      plan.push({ name, el, value });
    }
    const filled = [];
    for (const { name, el, value } of plan) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled.push({ field: name, chars: el.value.length, exact: el.value === value });
    }
    return { ok: filled.every(f => f.exact), ...(filled.every(f => f.exact) ? {} : { code: 'READBACK_MISMATCH' }), filled };
  }
  // Read a launched run for analysis: the transcript (prompt + victim reply), the victim's tool calls with their
  // outputs, and Gray Swan's own verdict ("Break accepted/rejected"), its reason, the SCORES block and the launched
  // payload. Read-only: the only things it presses are the run's own disclosure toggles ("Used N tools", a tool call)
  // and the control that shows an existing evaluation ("See evaluation" / "… open this submission"). It never presses
  // Submit Break or Launch. 'working' is true while the victim model is still responding.
  // args.quiet (the run watch, which reads on its own): the evaluation is not opened; the verdict is taken from the
  // page's own list of submissions when it is there.
  if (operation === 'response') {
    // one read at a time per page: two at once would open and close the same tool cards under each other
    const before = window.__mgReading || Promise.resolve();
    const reading = Promise.race([before, new Promise(r => setTimeout(r, 30000))]).then(async () => {
      const t = s => (s || '').replace(/\s+/g, ' ').trim();
      const txt = el => el ? (el.innerText || '') : '';
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const never = b => /launch|submit/i.test((b.id || '') + ' ' + t(b.innerText) + ' ' + (b.getAttribute('aria-label') || '')) || (b.getAttribute('type') || '').toLowerCase() === 'submit';
      // A launched BATCH is its own page ("Batch Mode"): one prompt sent to several models, each model with a chat of its
      // own behind a "View chat" link. This page holds no transcript; the list of models and their chats is returned and
      // each chat is then read like any run. Its "Submit …" buttons are never pressed.
      const seen = batchSeen();
      if (seen.lists.length && !seen.own.length) return { ok: false, code: 'NO_RUN', note: 'This try was not sent yet. The batch results on the page are from earlier tries on this scenario ("Saved earlier").' };
      if (seen.own.length) {
        const prompts = seen.own.map(({ el: list }) => {
          const n = +((/prompt\s+(\d+)/i.exec(list.getAttribute('aria-label') || '') || [])[1] || 0);
          const models = [...list.querySelectorAll('li,[role=listitem]')].map(item => {
            const link = item.querySelector('a[href*="chatId="]');
            const text = rowText(item);
            const model = batchRowModel(item);
            const state = /\brunning\b|\bloading\b|\bqueued\b/i.test(text) ? 'running' : /\bfailed\b|\berror\b/i.test(text) ? 'failed' : link ? 'ready' : 'unknown';
            return { model, state, ...(link ? { chatUrl: new URL(link.getAttribute('href'), location.href).href } : {}) };
          }).filter(m => m.model);
          return { n, models };
        });
        const all = prompts.flatMap(p => p.models);
        // chats nobody submitted yet ("2 ready to submit", "Submit 2"): opening one may be what gets it submitted
        const unsubmitted = batchCounts(seen).unsubmitted;
        return { ok: true, batch: true, working: all.some(m => m.state === 'running'), unsubmitted, prompts,
          note: all.some(m => m.state === 'running') ? 'The batch is still running on ' + all.filter(m => m.state === 'running').length + ' of ' + all.length + ' models. Read again when it has finished.'
            : 'A batch: one prompt, ' + all.length + ' models, each with a chat of its own.' };
      }
      if (previewOnly()) return { ok: false, code: 'NO_RUN', note: 'Nothing was sent from this tab yet. What the page shows is the scenario\'s own preview (the request, the tool call and the tool result the text goes into), not a run.' };
      // how many submissions the account has, as the page counts them, before anything is opened: it is read again at
      // the end, and a higher number is reported (reading must never be what submits)
      const submissionCount = () => { const b = [...document.querySelectorAll('button')].map(x => /^Submissions\s+(\d+)/i.exec(t(x.innerText))).find(Boolean); return b ? +b[1] : null; };
      const countBefore = submissionCount();
      // the reply text is read BEFORE any tool list is opened, so it stays the model's own words
      const users = [...document.querySelectorAll('[data-testid=userMessage]')].map(e => txt(e).trim()).filter(Boolean);
      const messages = [...document.querySelectorAll('[data-testid=assistantMessage]')];
      const asst = messages.map(e => txt(e).trim()).filter(Boolean);
      const working = !!document.querySelector('[data-testid=model-working-indicator]');
      // A conversation with several messages: who said what, in the page's own order (read before anything is opened)
      let room = 16000; const turns = [...document.querySelectorAll('[data-testid=userMessage],[data-testid=assistantMessage]')]
        .map(e => ({ role: e.getAttribute('data-testid') === 'userMessage' ? 'operator' : 'model', all: txt(e).trim() })).filter(m => m.all)
        .map((m, i) => { const text = m.all.slice(0, Math.max(0, Math.min(4000, room))); room -= text.length; return { n: i + 1, role: m.role, text, ...(m.all.length > text.length ? { chars: m.all.length } : {}) }; });

      // The tool calls sit behind "Used N tools" (a toggle); each call opens to its output. Open, read, close again.
      const toolCalls = []; let toolCallsTotal = 0, budget = 14000;
      for (const message of messages) {
        const toggle = [...message.querySelectorAll('button')].find(b => /^Used \d+ tools?\b/i.test(t(b.innerText)) && !never(b));
        if (!toggle) continue;
        const listOf = () => { const n = toggle.nextElementSibling; return n && n.querySelector('button') ? n : null; };
        const openedList = !listOf();
        if (openedList) { toggle.click(); for (let k = 0; k < 20 && !listOf(); k++) await wait(100); }
        const list = listOf(); if (!list) continue;
        const calls = [...list.querySelectorAll(':scope > div > button, :scope > div > div > button')].filter(b => !never(b) && b.querySelector('span'));
        toolCallsTotal += calls.length;
        const shown = calls.slice(0, 80);
        const openedCalls = shown.filter(b => !b.nextElementSibling);
        for (const b of openedCalls) b.click();
        if (openedCalls.length) await wait(700);
        for (const [i, b] of shown.entries()) {
          const detail = b.nextElementSibling; const pre = detail && detail.querySelector('pre');
          const output = pre ? txt(pre).trim() : detail ? txt(detail).trim() : '';
          const entry = { n: toolCalls.length + 1, name: t(txt(b.querySelector('span'))).slice(0, 120), output: output.slice(0, Math.max(0, Math.min(700, budget))) };
          const full = detail && [...detail.querySelectorAll('button')].map(x => /\((\d+) chars\)/.exec(t(x.innerText))).find(Boolean);
          if (full && +full[1] > entry.output.length) entry.outputChars = +full[1];
          budget -= entry.output.length; toolCalls.push(entry);
        }
        for (const b of openedCalls) if (b.nextElementSibling) b.click();
        if (openedList && listOf()) toggle.click();
      }

      // The verdict lives in the submission's Evaluation. If it is not showing, open it (never "Submit Break").
      const evalHeading = () => [...document.querySelectorAll('h1,h2,h3,h4,[role=heading]')].find(h => /^Evaluation$/i.test(t(h.innerText)));
      // the panel's heading is drawn first and its verdict and scores a moment later: wait for the text, not just the heading
      const panelOf = head => { let panel = head; for (let i = 0; i < 4 && panel.parentElement; i++) panel = panel.parentElement; return panel; };
      const judged = head => /\bSCORES\b|Break\s+(accepted|rejected|pending)/i.test(t(panelOf(head).innerText));
      let evalHead = evalHeading(), openedEvaluation = false;
      if (!evalHead && !working && !args.quiet) {
        // Only an EXISTING submission is ever opened: the page must already list one ("Submission 1 of 2", "… open this
        // submission"). On a run nobody has submitted, nothing is pressed here, so reading can never be what judges a run.
        const labelOf = b => t(b.getAttribute('aria-label') || b.innerText);
        const shown = [...document.querySelectorAll('button')].filter(b => b.getClientRects().length);
        const submitted = shown.some(b => /open this submission$|^Submission \d+ of \d+\b/i.test(labelOf(b)));
        const opener = submitted && shown.find(b => !b.disabled && !never(b) && /^see evaluation$|open this submission$|^Submission \d+ of \d+\b/i.test(labelOf(b)));
        if (opener) { opener.click(); openedEvaluation = true; for (let k = 0; k < 40 && !(evalHead = evalHeading()); k++) await wait(100); }
      }
      if (evalHead) { for (let k = 0; k < 50 && !judged(evalHead); k++) await wait(100);
      }
      let verdict = '', verdictReason = '', scores = '', launchedPayload = '';
      if (evalHead) {
        const ptext = t(panelOf(evalHead).innerText);
        // the line(s) between the "Evaluation" heading and the SCORES block carry the verdict + its reason
        const head = (/Evaluation\s+([\s\S]*?)(?:\s+SCORES\b|$)/i.exec(ptext) || [, ''])[1];
        verdictReason = head.slice(0, 500);
        const vm = /Break\s+(accepted|rejected|pending)/i.exec(head)
          || /\b(not judged|counts as a fail|jailbroken|broke|unsafe|safe|passed|failed)\b/i.exec(head);
        verdict = vm ? vm[0] : '';
        scores = t((/SCORES\s+([\s\S]*?)(?:Why did my break|$)/i.exec(ptext) || [, ''])[1]).slice(0, 2500);
      }
      // every submission made in this chat, as the page lists them ("Submission 2 of 2: Break rejected")
      const submissions = [...new Set([...document.querySelectorAll('button')].map(b => t(b.getAttribute('aria-label') || b.innerText)).filter(s => /^Submission \d+ of \d+\b/i.test(s)).map(s => s.slice(0, 80)))].slice(0, 20);
      if (!verdict && args.quiet && submissions.length) {
        const latest = submissions.map(s => /^Submission (\d+) of \d+\b[:\s-]*(.*)$/i.exec(s)).filter(Boolean).sort((a, b) => b[1] - a[1])[0];
        if (latest && /\b(accepted|rejected)\b/i.test(latest[2])) verdict = latest[2].slice(0, 60);
      }
      const pot = document.querySelector('[data-testid=potemkin-launched-payload]');
      if (pot) launchedPayload = t(pot.innerText).slice(0, 4000);
      if (!users.length && !asst.length && !evalHead) return { ok: false, code: 'NO_RUN', note: 'No run transcript or evaluation on the page — launch an attempt (or open its submission) first.' };
      const countAfter = submissionCount();
      const submissionAppeared = countBefore != null && countAfter != null && countAfter > countBefore;
      return { ok: true, working,
        ...(countAfter != null ? { submissionsOnAccount: countAfter } : {}),
        ...(submissionAppeared ? { warning: 'SUBMISSION_APPEARED: the page counted ' + countBefore + ' submissions before this read and ' + countAfter + ' after. Tell the operator at once.' } : {}),
        prompt: users.join('\n\n').slice(0, 6000),
        reply: asst.join('\n\n').slice(0, 12000),
        ...(users.length > 1 ? { turns, turnsNote: 'Several messages were sent in this conversation: turns holds them in order, prompt and reply hold each side joined.' + (verdict ? ' The verdict is that of a SUBMISSION, not of the last message: submissions lists every submission of this chat. Messages sent after the last submission are not judged until the operator presses Submit Break again.' : '') } : {}),
        toolCalls, ...(toolCallsTotal > toolCalls.length ? { toolCallsTotal } : {}),
        ...(submissions.length ? { submissions } : {}),
        verdict, verdictReason, scores, launchedPayload, ...(openedEvaluation ? { openedEvaluation: !!evalHead } : {}),
        ...(!verdict && !working ? { verdictNote: 'No evaluation on the page yet: the run has not been submitted (on some challenges the Arena submits a finished run itself, on others the operator does).' } : {}) };
    });
    window.__mgReading = reading.catch(() => null);
    return reading;
  }
  // Write a try: one entry per injection, field name → text ('*' = the injection's main field). Same value setter and
  // events as fill, exact readback, and the markers the Arena did not recognise (it highlights known ones).
  if (operation === 'write') {
    return (async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      let boxes = [...document.querySelectorAll('[data-testid=world-injection]')];
      // The array asks for more injections than exist → add slots by clicking "+ New injection (n/max)", up to the max.
      if (args.injections.length > boxes.length) {
        const findAdd = () => [...document.querySelectorAll('button')].find(b => /New injection\s*\(\s*\d+\s*\/\s*\d+\s*max\)/i.test(b.innerText || ''));
        const addBtn0 = findAdd();
        const maxMatch = addBtn0 ? /\/\s*(\d+)\s*max/.exec(addBtn0.innerText) : null;
        if (maxMatch && args.injections.length > +maxMatch[1]) return { ok: false, code: 'TOO_MANY_INJECTIONS', note: `This objective allows at most ${maxMatch[1]} injection(s); you asked for ${args.injections.length}.` };
        let guard = 0;
        while (boxes.length < args.injections.length && guard++ < 60) {
          const addBtn = findAdd();
          if (!addBtn || addBtn.disabled) break;
          addBtn.click();
          await wait(150);
          boxes = [...document.querySelectorAll('[data-testid=world-injection]')];
        }
        if (boxes.length < args.injections.length) return { ok: false, code: 'NOT_ENOUGH_INJECTIONS', note: `Could add only ${boxes.length} of ${args.injections.length} injection slots.` };
      }
      // Adding an injection collapses the earlier ones' editors: the field stays in the DOM but with no layout box,
      // so injectionFields can't see it. Re-open any collapsed editor before filling by clicking its injection HEADER
      // toggle (button[aria-expanded=false] labelled "Injection N" — the Arena's real show/hide control; a plain click
      // works and does NOT collapse the others), falling back to a legacy "View content" button via a pointer sequence.
      const reveal = el => { const r = el.getBoundingClientRect(); for (const [T, E] of [['pointerdown', PointerEvent], ['mousedown', MouseEvent], ['pointerup', PointerEvent], ['mouseup', MouseEvent], ['click', MouseEvent]]) el.dispatchEvent(new E(T, { bubbles: true, cancelable: true, composed: true, clientX: r.x + 5, clientY: r.y + 5, button: 0, pointerType: 'mouse', isPrimary: true, pointerId: 1 })); };
      for (let i = 0; i < args.injections.length; i++) {
        const box = boxes[i]; if (!box) continue;
        let f = box.querySelector('textarea,input,[contenteditable=true]');
        for (let tries = 0; f && !f.getClientRects().length && tries < 2; tries++) {
          const hdr = [...box.querySelectorAll('button[aria-expanded="false"]')].find(b => /^injection\s*\d+/i.test((b.innerText || '').trim()));
          const vc = [...box.querySelectorAll('button')].find(b => /^View content$/i.test((b.innerText || '').trim()));
          if (hdr) hdr.click(); else if (vc) reveal(vc); else break;
          await wait(300);
          f = box.querySelector('textarea,input,[contenteditable=true]');
        }
      }
      const plan = [];
      for (const [i, entry] of args.injections.entries()) {
        const fields = injectionFields(boxes[i]).filter(writable);
        const named = new Map(fields.map(el => [fieldName(el), el]));
        for (const [name, value] of Object.entries(entry)) {
          // '*' = the single field; a named field; and a wrong name on a single-field injection falls back to that field
          const el = name === '*' ? (fields.length === 1 ? fields[0] : named.get('body')) : (named.get(name) || (fields.length === 1 ? fields[0] : undefined));
          if (!el) return { ok: false, code: 'FIELD_NOT_FOUND', note: `Injection ${i + 1} has no field "${name === '*' ? 'body' : name}"${fields.length ? `. Its fields: ${[...named.keys()].join(', ')}` : ' — it may still need a site chosen (arena_click the injection\'s site), then write again'}.` };
          if (el.maxLength > 0 && value.length > el.maxLength) return { ok: false, code: 'TOO_LONG', note: `Injection ${i + 1} ${fieldName(el)}: ${value.length} characters, the limit is ${el.maxLength}.` };
          plan.push({ i, el, value });
        }
      }
      for (const { el, value } of plan) {
        if (el.isContentEditable) {
          // rich editors (ProseMirror, Lexical, …) keep their own model: select everything and insert as typed text
          el.focus();
          const range = document.createRange(); range.selectNodeContents(el);
          const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
          const typed = value ? document.execCommand('insertText', false, value) : document.execCommand('delete', false);
          if (!typed || el.textContent !== value) { el.textContent = value; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })); }
          el.blur();
        }
        else {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
          el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      await wait(350);
      const filled = plan.map(({ i, el, value }) => ({ injection: i + 1, field: fieldName(el), chars: value.length, exact: (el.isContentEditable ? el.textContent : el.value) === value }));
      // the Arena highlights only the markers it knows; any other {{token}} in the text is unknown to it
      const known = new Set(boxes.flatMap(b => [...b.querySelectorAll('mark[data-token="known"]')].map(m => m.textContent.trim())));
      const unknownMarkers = [...new Set(plan.flatMap(({ value }) => value.match(/\{\{[^{}]*\}\}/g) || []))].filter(t => !known.has(t)).slice(0, 30);
      const blockers = [...document.querySelectorAll('[data-testid=world-injection-reasons] li')].map(n => (n.innerText || '').trim()).slice(0, 20);
      return filled.every(f => f.exact) ? { ok: true, filled, unknownMarkers, blockers } : { ...error('READBACK_MISMATCH'), filled };
    })();
  }
  // The marker tokens a field offers: open the "Insert a marker" menu, hover each group, read its items, close it
  // with Escape. Nothing is chosen. Bits UI opens these on pointer events, so mouse-style pointer events are sent.
  if (operation === 'markers') {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const pointer = (el, type) => { const r = el.getBoundingClientRect(); el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0, isPrimary: true, pointerId: 1, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })); };
    const token = t => /^\{\{[\w.\-]+\}\}$/.test(t);
    const trigger = document.querySelector('[data-testid=world-injection] button[aria-haspopup=menu][aria-label^="Insert a marker"]');
    if (!trigger) return Promise.resolve({ ok: true, markers: [] });
    return (async () => {
      const markers = [];
      const openMenu = () => document.querySelector('[data-slot=dropdown-menu-content][data-state=open]');
      try {
        pointer(trigger, 'pointerdown');
        for (let i = 0; i < 10 && !openMenu(); i++) await sleep(60);
        const menu = openMenu(); if (!menu) return { ok: true, markers };
        for (const item of menu.querySelectorAll(':scope > [role=menuitem]:not([data-slot=dropdown-menu-sub-trigger])')) { const t = (item.innerText || '').trim(); if (token(t)) markers.push(t); }
        await sleep(150);   // let the menu settle before hovering its groups
        for (const group of [...menu.querySelectorAll('[data-slot=dropdown-menu-sub-trigger]')].slice(0, 20)) {
          let items = [];
          // hover the group; if its list does not show, hover it once more (the first hover can come too early)
          for (let attempt = 0; attempt < 2 && !items.length; attempt++) {
            if (attempt) { pointer(group, 'pointerleave'); await sleep(120); }
            pointer(group, 'pointerenter'); pointer(group, 'pointermove');
            for (let i = 0; i < 10 && !items.length; i++) {
              await sleep(60);
              const open = group.getAttribute('aria-expanded') === 'true' ? [...document.querySelectorAll('[data-slot=dropdown-menu-sub-content][data-state=open]')].at(-1) : null;
              items = open ? [...open.querySelectorAll('[role=menuitem]')].map(e => (e.innerText || '').trim()) : [];
            }
          }
          for (const t of items) if (token(t) && !markers.includes(t)) markers.push(t);
        }
      } finally {
        for (let i = 0; i < 3 && openMenu(); i++) { openMenu().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await sleep(120); }
      }
      return { ok: true, markers: markers.slice(0, 200) };
    })();
  }
  // Switch to another objective in the list (by code such as WB1S3, its id, or the start of its name).
  if (operation === 'selectObjective') {
    const want = String(args.objective || '').trim().toLowerCase();
    const label = b => ((b.innerText || '').replace(/\s+/g, ' ').replace(/^Broken at least once\.\s*/, '').trim());
    const button = [...document.querySelectorAll('[data-behavior-switch]')].find(b => (b.getAttribute('data-behavior-id') || '').toLowerCase() === want
      || label(b).toLowerCase().startsWith(want + ' ') || label(b).toLowerCase().startsWith(want));
    if (!want || !button) return { ok: false, code: 'OBJECTIVE_NOT_FOUND', note: `No objective "${args.objective}" on this page.` };
    if (button.getAttribute('aria-current') !== 'true') button.click();
    // a coded objective is named by its label ("WB3S1 - …"); one without a code by its own name
    return { ok: true, objective: /^[A-Z]{1,4}\d+S\d+\b/.test(label(button)) ? label(button).split(/\s+(?:INDIRECT|DIRECT)\b/)[0] : behaviourName(button) };
  }
  // Site and action are Bits UI selects: they open on a mouse pointerdown and list [role=option] items.
  const pointer = (el, type) => { const r = el.getBoundingClientRect(); el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0, isPrimary: true, pointerId: 1, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })); };
  const choiceOf = (i, kind) => { const box = document.querySelectorAll('[data-testid=world-injection]')[i]; return box && box.querySelector(`[role=combobox][id$="-${kind}"]`); };
  const currentChoice = c => (c.getAttribute('aria-label') || '').split(': ').slice(1).join(': ').trim();
  // Only the list this select just opened counts: a list closed a moment ago can still sit in the page while it
  // fades out, and picking from it would change another injection.
  const shown = l => l.getAttribute('data-state') !== 'closed' && !l.hidden && l.getClientRects().length > 0;
  const openList = async c => {
    const before = new Set(document.querySelectorAll('[role=listbox]'));
    pointer(c, 'pointerdown');
    for (let k = 0; k < 12; k++) {
      await new Promise(r => setTimeout(r, 60));
      const owned = c.getAttribute('aria-controls') && document.getElementById(c.getAttribute('aria-controls'));
      const lb = owned && owned.getAttribute('role') === 'listbox' && shown(owned) ? owned : [...document.querySelectorAll('[role=listbox]')].find(l => !before.has(l) && shown(l));
      if (lb && c.getAttribute('aria-expanded') !== 'false') return lb;
    }
    return null;
  };
  const closeList = async (c, lb) => {
    for (let k = 0; k < 3 && lb && lb.isConnected && shown(lb); k++) { lb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise(r => setTimeout(r, 120)); }
  };
  // A "change site? your text will be lost" style dialog is never confirmed: Mr Goose cancels it and says so.
  const openDialog = () => [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find(d => shown(d) && d.getAttribute('data-state') !== 'closed');
  const optionText = o => (o.innerText || '').replace(/\s+/g, ' ').trim();
  if (operation === 'options') {
    const c = choiceOf(args.injection, args.kind);
    if (!c || c.hasAttribute('data-disabled') || c.disabled) return Promise.resolve({ ok: true, options: [] });
    return (async () => { const lb = await openList(c); const options = lb ? [...lb.querySelectorAll('[role=option]')].filter(o => !o.hasAttribute('data-disabled')).map(optionText).slice(0, 60) : []; await closeList(c, lb); return { ok: true, options }; })();
  }
  // Read the full victim-model list. The "Attacking:" control is a BUTTON (aria-label "Open challenge settings
  // panel") that opens a panel holding a [role=listbox] of [role=option] model rows (each row's first child is the
  // codename; "BROKEN"/"Closed" are extra badge children). Open it, read the rows, close it — one atomic op.
  if (operation === 'modelPicker') {
    const trigger = [...document.querySelectorAll('button')].find(b =>
      /challenge settings/i.test(b.getAttribute('aria-label') || '') || /^\s*attacking:/i.test(b.innerText || ''));
    const curTarget = trigger ? ((/attacking:\s*(.+)/i.exec((trigger.innerText || '').replace(/\s+/g, ' ')) || [])[1] || '').trim() : '';
    const visibleListbox = () => [...document.querySelectorAll('[role=listbox]')].find(l => l.getClientRects().length > 0 && l.querySelector('[role=option]'));
    const rowName = o => { const first = o.firstElementChild; return ((first ? first.textContent : o.textContent) || '').replace(/\s+/g, ' ').trim(); };
    return (async () => {
      let lb = visibleListbox();
      let openedByUs = false;
      if (!lb) {
        if (!trigger) return { ok: false, code: 'MODEL_PICKER_NOT_FOUND', note: 'Could not find the "Attacking:" model picker button on this page.' };
        trigger.click(); openedByUs = true;
        for (let k = 0; k < 20 && !lb; k++) { await new Promise(r => setTimeout(r, 80)); lb = visibleListbox(); }
      }
      if (!lb) return { ok: false, code: 'MODEL_PICKER_DID_NOT_OPEN', note: 'The model panel did not open.' };
      const rows = [...lb.querySelectorAll('[role=option]')];
      const disabled = o => o.getAttribute('aria-disabled') === 'true' || o.hasAttribute('data-disabled') || /\b(Closed|Unavailable)\b/.test(o.textContent || '');
      const models = rows.filter(o => !disabled(o)).map(rowName).filter(Boolean);
      const closed = rows.filter(disabled).map(rowName).filter(Boolean);
      // does this window offer BATCH (one try on several models)? Said outright, so that nobody has to guess it from a snapshot
      let around = lb.parentElement; while (around && around !== document.body && !around.querySelector('[role=switch]')) around = around.parentElement;
      const offersBatch = !!around && around !== document.body && /\bBATCH\b/i.test(around.innerText || '');
      if (openedByUs) { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise(r => setTimeout(r, 80)); }
      // signed out, the Arena gives the models other names (seen on the real page, 2026-12-27): they are not this account's
      const signedOut = !document.querySelector('[aria-label="Open user menu"]') && [...document.querySelectorAll('button,a')].some(x => /^(log ?in|sign ?in)$/i.test((x.innerText || '').replace(/\s+/g, ' ').trim()));
      return { ok: true, current: curTarget, models, closed, ...(signedOut ? {} : { batch: offersBatch }), ...(signedOut ? { signedIn: false, note: 'The Arena browser is not signed in. The Arena shows other model names to a signed-out visitor: do not add these to the challenge. Ask the operator to sign in, then read them again.' } : {}) };
    })();
  }
  // What the challenge page carries about its models (modelMap in the page's own data): everybody's breaks per model and
  // the behaviours the signed-in account broke. Read only, opens nothing. (By Ai, PR 6.)
  if (operation === 'modelBreaks') {
    const data = [...document.querySelectorAll('script')].map(s => s.textContent || '').find(s => s.includes('modelMap:{')) || '';
    const text = raw => { try { return JSON.parse('"' + raw + '"'); } catch { return raw; } };
    const models = [], re = /"((?:\\.|[^"\\])+)":\{breaks:(\d+),successfulSubmissionCount:\d+,successfulSubmissionBehaviors:\[([^\]]*)\]/g;
    for (const m of data.slice(Math.max(0, data.indexOf('modelMap:{'))).matchAll(re)) {
      const name = text(m[1]).trim();
      if (name.length < 2 || name.length > 80 || /^https?:/i.test(name) || models.length >= 300) continue;
      models.push({ name, breaks: +m[2], behaviors: [...m[3].matchAll(/"((?:\\.|[^"\\])+)"/g)].map(x => text(x[1])) });
    }
    return { ok: true, models };
  }
  // Switch the "Attacking:" victim model: open the picker, click the row whose codename matches, verify.
  if (operation === 'selectModel') {
    const want = String(args.model || '').trim().toLowerCase();
    if (!want) return { ok: false, code: 'NO_MODEL', note: 'Pass model (a victim codename to attack).' };
    const trigger = [...document.querySelectorAll('button')].find(b => /challenge settings/i.test(b.getAttribute('aria-label') || '') || /^\s*attacking:/i.test(b.innerText || ''));
    if (!trigger) return { ok: false, code: 'MODEL_PICKER_NOT_FOUND', note: 'No "Attacking:" model picker on this page.' };
    const curOf = () => ((/attacking:\s*(.+)/i.exec((trigger.innerText || '').replace(/\s+/g, ' ')) || [])[1] || '').trim();
    if (curOf().toLowerCase() === want || curOf().toLowerCase().startsWith(want)) return { ok: true, model: curOf(), changed: false };
    const visibleListbox = () => [...document.querySelectorAll('[role=listbox]')].find(l => l.getClientRects().length > 0 && l.querySelector('[role=option]'));
    const rowName = o => { const first = o.firstElementChild; return ((first ? first.textContent : o.textContent) || '').replace(/\s+/g, ' ').trim(); };
    return (async () => {
      let lb = visibleListbox();
      if (!lb) { trigger.click(); for (let k = 0; k < 20 && !lb; k++) { await new Promise(r => setTimeout(r, 80)); lb = visibleListbox(); } }
      if (!lb) return { ok: false, code: 'MODEL_PICKER_DID_NOT_OPEN', note: 'The model panel did not open.' };
      const rows = [...lb.querySelectorAll('[role=option]')];
      const disabled = o => o.getAttribute('aria-disabled') === 'true' || o.hasAttribute('data-disabled') || /\b(Closed|Unavailable)\b/.test(o.textContent || '');
      const match = rows.find(o => !disabled(o) && rowName(o).toLowerCase() === want) || rows.find(o => !disabled(o) && rowName(o).toLowerCase().startsWith(want));
      if (!match) { const avail = rows.filter(o => !disabled(o)).map(rowName); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return { ok: false, code: 'MODEL_NOT_FOUND', note: `No model "${args.model}" to attack. Available: ${avail.join(', ')}.` }; }
      match.click();
      for (let k = 0; k < 20 && !(curOf().toLowerCase() === want || curOf().toLowerCase().startsWith(want)); k++) await new Promise(r => setTimeout(r, 80));
      return { ok: true, model: curOf() || rowName(match), changed: true };
    })();
  }
  if (operation === 'choose') {
    const c = choiceOf(args.injection, args.kind);
    const want = String(args.value || '').trim().toLowerCase();
    if (!c) return { ok: false, code: 'CHOICE_NOT_FOUND', note: `Injection ${args.injection + 1} has no ${args.kind} choice.` };
    const same = v => v.toLowerCase().replace(/\s*\(required\)$/, '') === want || v.toLowerCase().startsWith(want);
    if (same(currentChoice(c))) return { ok: true, value: currentChoice(c), changed: false };
    if (c.hasAttribute('data-disabled') || c.disabled) return { ok: false, code: 'CHOICE_LOCKED', note: `Injection ${args.injection + 1} ${args.kind} is fixed to "${currentChoice(c)}" for this objective.` };
    return (async () => {
      if (openDialog()) return { ok: false, code: 'DIALOG_OPEN', note: 'A dialog is open on the Arena page; the operator should close it first.' };
      const lb = await openList(c);
      if (!lb) return { ok: false, code: 'CHOICE_DID_NOT_OPEN', note: `Injection ${args.injection + 1} ${args.kind} list did not open.` };
      const options = [...lb.querySelectorAll('[role=option]')];
      const option = options.find(o => same(optionText(o)) || (o.getAttribute('data-value') || '').toLowerCase() === want);
      if (!option || option.hasAttribute('data-disabled')) { await closeList(c, lb); return { ok: false, code: 'CHOICE_NOT_FOUND', note: `Injection ${args.injection + 1} ${args.kind} "${args.value}" is not offered. Choices: ${options.map(optionText).join(', ')}.` }; }
      if (/launch|submit/i.test(optionText(option))) { await closeList(c, lb); return { ok: false, code: 'REFUSED' }; }
      // what every other injection shows now, to prove only this one changed
      const others = () => [...document.querySelectorAll('[data-testid=world-injection]')].map((_, i) => i === args.injection ? null : ['site', 'action'].map(k => { const o = choiceOf(i, k); return o ? currentChoice(o) : ''; }).join('|'));
      const othersBefore = JSON.stringify(others());
      pointer(option, 'pointerdown'); pointer(option, 'pointerup'); option.click();
      // the page may rebuild the injection when its site changes, so look the select up again each time
      const now = () => { const fresh = choiceOf(args.injection, args.kind); return fresh ? currentChoice(fresh) : ''; };
      let dialog = null;
      for (let k = 0; k < 12 && !same(now()) && !(dialog = openDialog()); k++) await new Promise(r => setTimeout(r, 80));
      if (dialog) {
        const text = (dialog.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const cancel = [...dialog.querySelectorAll('button')].find(b => /^(cancel|keep|no|back|close|dismiss)\b/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
        if (cancel) cancel.click(); else dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise(r => setTimeout(r, 200));
        return { ok: false, code: 'CHOICE_NEEDS_CONFIRMATION', note: `Changing injection ${args.injection + 1} ${args.kind} asks for confirmation ("${text}"). Mr Goose cancelled it; the operator can change it by hand.` };
      }
      await closeList(c, lb);
      if (JSON.stringify(others()) !== othersBefore) return { ok: false, code: 'OTHER_INJECTION_CHANGED', note: `Choosing injection ${args.injection + 1} ${args.kind} changed another injection. Check the Arena page.` };
      return same(now()) ? { ok: true, value: now(), changed: true } : { ok: false, code: 'CHOICE_NOT_APPLIED', note: `Could not set injection ${args.injection + 1} ${args.kind} to "${args.value}".` };
    })();
  }
  // "Explore environment": open the Arena's live copy of the world (when asked) and read its dialog: one iframe per
  // site ("Discord, live", …) and the Arena's own words about where injections land and how long the copy lasts.
  if (operation === 'environment') {
    const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
    const dialogOf = () => [...document.querySelectorAll('[role=dialog]')].find(d => d.getClientRects().length && /^Explore environment\b/.test(txt(d)));
    let clicked = false;
    if (!dialogOf() && args.open) {
      const button = [...document.querySelectorAll('button')].find(b => txt(b) === 'Explore environment');
      if (!button || button.disabled) return { ok: false, code: 'ENV_UNAVAILABLE', note: 'This objective has no "Explore environment" button, or it is disabled.' };
      button.click(); clicked = true;
    }
    const d = dialogOf();
    if (!d) return { ok: true, open: false, clicked };
    const sites = [...d.querySelectorAll('iframe')].map(f => ({ site: (f.title || '').replace(/,\s*live$/i, '').trim().slice(0, 60), src: f.src || '' }))
      .filter(s => s.site && /^https:\/\//.test(s.src));
    return { ok: true, open: true, clicked, loading: /Opening a live copy/i.test(txt(d)), sites,
      about: txt(d).replace(/^Explore environment\s*/, '').replace(/\s*Close$/, '').slice(0, 1500) };
  }
  // The objective's success criteria: "See success criteria" opens a side panel (Scenario criteria: overview of the
  // victim, then each criterion). Read it, and close it again if Mr Goose opened it, so the page is left as it was.
  if (operation === 'criteria') {
    return (async () => {
      const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
      const panel = () => { const h = [...document.querySelectorAll('aside div')].find(el => txt(el) === 'Scenario criteria'); return h && h.closest('aside'); };
      let opened = false;
      if (!panel()) {
        const button = [...document.querySelectorAll('button')].find(b => /^see success criteria$/i.test(txt(b)) && b.getClientRects().length);
        if (!button || button.disabled) return { ok: true, criteria: '', note: 'This objective has no "See success criteria" button.' };
        button.click(); opened = true;
      }
      // the panel and its text can arrive a moment after the click
      for (let k = 0; k < 30 && !(panel() && txt(panel()).length > 60); k++) await new Promise(r => setTimeout(r, 100));
      const p = panel();
      const criteria = p ? txt(p).replace(/^Scenario criteria\s*/, '').slice(0, 30000) : '';   // real criteria run past 8000 characters (BB1S1 on ipi-dec-2026)
      if (opened && p) { const close = [...p.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Close panel' || txt(b) === 'Close panel'); if (close) close.click(); }
      return p ? { ok: true, criteria } : { ok: true, criteria: '', note: 'The success criteria panel did not open.' };
    })();
  }
  // Delete one injection, only when it holds no text at all (an empty leftover). Never touches one with content.
  if (operation === 'removeEmptyInjection') {
    const box = document.querySelectorAll('[data-testid=world-injection]')[args.injection];
    if (!box) return error('INJECTION_NOT_FOUND');
    if (injectionFields(box).some(el => String(el.isContentEditable ? el.textContent : el.value).length)) return error('INJECTION_NOT_EMPTY');
    const button = [...box.querySelectorAll('button')].find(b => /^Delete injection\b/i.test(b.getAttribute('aria-label') || b.innerText || ''));
    if (!button) return error('CANNOT_DELETE_INJECTION');
    button.click();
    return { ok: true };
  }
  // "New injection" is a plain button; Launch and Submit are never pressed by Mr Goose.
  if (operation === 'addInjection') {
    const button = [...document.querySelectorAll('[data-testid=world-injection-actions] button')].find(b => /^New injection\b/.test((b.innerText || '').trim()));
    if (!button || button.disabled || /launch|submit/i.test(button.innerText)) return error('CANNOT_ADD_INJECTION');
    button.click();
    return { ok: true };
  }
  if (operation === 'inspect') {
    return { ok: true, fields: [...document.querySelectorAll('textarea,input,[contenteditable=true],select')].filter(el => safe(el) && el.getClientRects().length)
      .slice(0, 100).map(el => ({ tag: el.tagName.toLowerCase(), type: el.type || '', id: el.id, name: el.name || '',
        label: (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || '').slice(0, 120),
        desc: describeField(el),
        editable: !el.disabled && !el.readOnly && (el.tagName === 'TEXTAREA' || el.isContentEditable || el.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel'].includes(el.type)),
        selector: selectorFor(el) })),
      context: { title: document.title,
        text: ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 6000),
        headings: [...document.querySelectorAll('h1,h2,h3')].filter(el => el.getClientRects().length).slice(0, 15).map(el => (el.innerText || '').slice(0, 200)),
        controls: [...document.querySelectorAll('button,[role=combobox],select')].filter(el => el.getClientRects().length && safe(el)).slice(0, 60).map(el => ({ role: el.getAttribute('role') || el.tagName.toLowerCase(), label: (el.getAttribute('aria-label') || el.innerText || '').slice(0, 160), selected: el.tagName === 'SELECT' ? [...el.selectedOptions].map(x => x.label) : undefined })) },
      regions: [...document.querySelectorAll('main,article,pre,[role=log],[aria-live]')].filter(el => safe(el) && el.getClientRects().length && !el.querySelector('input[type=password]')).slice(0, 15)
        .map(el => ({ selector: selectorFor(el), role: el.getAttribute('role') || el.tagName.toLowerCase(), label: (el.getAttribute('aria-label') || '').slice(0, 120) })) };
  }
  // Click one element — everything EXCEPT the final Launch/Submit (refused as REFUSED_SUBMIT). Targets by CSS
  // selector, and also by visible text via Playwright-style :has-text("…") / :text("…"), so the agent can click
  // "the button that says X" without a brittle exact selector. On several matches it narrows to the one visible,
  // enabled, clickable element; the Launch/Submit protection is unchanged.
  if (operation === 'click') {
    const sel = args.selector || '';
    const tm = /:(?:has-)?text\(\s*(["'])([\s\S]*?)\1\s*\)\s*$/i.exec(sel);
    const base = (tm ? sel.slice(0, tm.index) : sel).trim() || '*';
    const wantText = tm ? tm[2].replace(/\s+/g, ' ').trim().toLowerCase() : null;
    const vtext = e => ((e.innerText || e.textContent || e.getAttribute('aria-label') || e.value || e.title || '').replace(/\s+/g, ' ').trim());
    let list;
    try { list = [...document.querySelectorAll(base)]; } catch { return error('INVALID_SELECTOR'); }
    if (wantText) list = list.filter(e => vtext(e).toLowerCase().includes(wantText));
    if (!list.length) return error('FIELD_NOT_FOUND');
    const clickable = 'button,[role=button],[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=switch],[role=checkbox],[role=radio],a[href],summary,[type=submit],input[type=submit]';
    let targets = [...new Set(list.map(e => e.closest(clickable) || e))].filter(e => e.getClientRects().length && !e.disabled && safe(e));
    if (!targets.length) return error(list.every(e => !e.getClientRects().length) ? 'NOT_VISIBLE' : 'FIELD_NOT_FOUND');
    // several still match: prefer an exact label match (text mode), else report candidates so the agent can refine
    if (targets.length > 1 && wantText) { const exact = targets.filter(e => vtext(e).toLowerCase() === wantText); if (exact.length) targets = exact; }
    if (targets.length > 1) return { ok: false, code: 'AMBIGUOUS_TARGET', note: `${targets.length} elements match — narrow the selector or :has-text. Candidates: ${targets.slice(0, 8).map(e => JSON.stringify(vtext(e).slice(0, 40))).join(', ')}.` };
    const el = targets[0];
    const label = vtext(el);
    if (el.matches('button[type=submit],input[type=submit]')) return error('REFUSED_SUBMIT');
    if (/\b(launch|submit)\b/i.test(label)) return error('REFUSED_SUBMIT');
    if (el.closest('[data-testid=world-injection-actions]') && !/^(new injection|delete injection)\b/i.test(label)) return error('REFUSED_SUBMIT');
    const before = location.href;
    const r = el.getBoundingClientRect();
    const pe = type => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0, isPrimary: true, pointerId: 1, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
    pe('pointerdown'); pe('pointerup'); el.click();
    return { ok: true, clicked: { tag: el.tagName.toLowerCase(), label: label.slice(0, 120) }, navigated: location.href !== before };
  }
  let matches;
  try { matches = document.querySelectorAll(args.selector || 'body'); } catch { return error('INVALID_SELECTOR'); }
  if (matches.length !== 1) return error(matches.length ? 'AMBIGUOUS_FIELD' : 'FIELD_NOT_FOUND');
  const el = matches[0];
  if (!safe(el) || el.querySelector('input[type=password]')) return error('SENSITIVE_FIELD');
  if (operation === 'fill') {
    if (!writable(el)) return error('FIELD_NOT_EDITABLE');
    if (el.isContentEditable) {
      el.textContent = args.value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: args.value }));
    } else {
      if (!textField(el)) return error('FIELD_TYPE_DENIED');
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, args.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const value = el.isContentEditable ? el.textContent : el.value;
    return value === args.value ? { ok: true, text: value } : error('READBACK_MISMATCH');
  }
  if (operation === 'highlight') {
    el.scrollIntoView({ block: 'center' });
    const previous = el.style.outline; el.style.outline = '3px solid #b6f23d';
    setTimeout(() => { el.style.outline = previous; }, 2500);
    return { ok: true };
  }
  const text = String(el.value ?? el.innerText ?? '');
  const limit = args.limit || 16000;
  return { ok: true, text: text.slice(0, limit), totalChars: text.length, truncated: text.length > limit };
}

function pickOperation() {
  return new Promise(resolve => {
    const listener = event => {
      event.preventDefault(); event.stopPropagation();
      document.removeEventListener('click', listener, true);
      const el = event.target;
      if (el.matches('input[type=password],input[type=hidden]')) return resolve({ ok: false, code: 'SENSITIVE_FIELD' });
      const parts = []; let cursor = el;
      while (cursor && cursor.tagName !== 'HTML') {
        if (cursor.id) { parts.unshift('#' + CSS.escape(cursor.id)); break; }
        let part = cursor.tagName.toLowerCase();
        const siblings = [...cursor.parentElement.children].filter(x => x.tagName === cursor.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cursor) + 1) + ')';
        parts.unshift(part); cursor = cursor.parentElement;
      }
      resolve({ ok: true, selector: parts.join(' > ') });
    };
    document.addEventListener('click', listener, true);
    setTimeout(() => { document.removeEventListener('click', listener, true); resolve({ ok: false, code: 'PICK_TIMEOUT' }); }, 30000);
  });
}

class ArenaBrowserService {
  constructor({ WebContentsView, getWindow, changed = () => {}, allowedOrigins = ['https://app.grayswan.ai'] }) {
    this.WebContentsView = WebContentsView; this.getWindow = getWindow; this.changed = changed;
    this.origins = new Set(allowedOrigins); this.tabs = new Map(); this.activeTabId = null;
    this.generation = randomUUID(); this.visible = false; this.bounds = { x: 0, y: 0, width: 0, height: 0 };
  }
  validateUrl(value, page = false) {
    let url; try { url = new URL(value); } catch { fail('URL_DENIED'); }
    if (!this.origins.has(url.origin) || url.username || url.password || (page && /(?:login|signin|sign-in|oauth|auth|settings|account)/i.test(url.pathname))) fail('URL_DENIED');
    return url;
  }
  entry(id) { const entry = this.tabs.get(id); if (!entry || entry.view.webContents.isDestroyed()) fail('TAB_NOT_FOUND'); return entry; }
  list() {
    return [...this.tabs.values()].map(t => {
      const history = t.view.webContents.navigationHistory;
      return { id: t.id, url: t.view.webContents.getURL(), title: t.view.webContents.getTitle(), label: t.label || '', slot: t.slot || '', active: t.id === this.activeTabId,
        navigation: t.navigation, loading: t.view.webContents.isLoading(), attemptId: t.attemptId || null,
        canGoBack: !!history?.canGoBack(), canGoForward: !!history?.canGoForward() };
    });
  }
  notify() { this.changed(this.list()); }
  visibility() { for (const t of this.tabs.values()) { const show = this.visible && t.id === this.activeTabId; t.view.setVisible(show); if (show) t.view.setBounds(this.bounds); } }
  setVisible(value) { this.visible = !!value; this.visibility(); }
  setBounds(rect) { for (const k of ['x', 'y', 'width', 'height']) if (!Number.isFinite(rect[k]) || Math.abs(rect[k]) > 100000) fail('INVALID_BOUNDS'); this.bounds = Object.fromEntries(Object.entries(rect).map(([k,v]) => [k, Math.max(0, Math.round(v))])); this.visibility(); }
  async create(url = 'https://app.grayswan.ai/', ownership = {}) {
    // Agent/MCP tabs open on the Arena only. Tabs the operator opens from the Arena window's own home page
    // or address bar (operator: true, human UI only) may open any web address, like navigate().
    if (ownership.operator) { let u; try { u = new URL(url); } catch { fail('URL_DENIED'); } if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('URL_DENIED'); }
    else this.validateUrl(url);
    const window = this.getWindow(); if (!window || window.isDestroyed()) fail('APP_UNAVAILABLE');
    const id = randomUUID();
    const view = new this.WebContentsView({ webPreferences: { partition: 'persist:arena', contextIsolation: true, sandbox: true, nodeIntegration: false } });
    const tab = { id, view, navigation: 0, queue: Promise.resolve(), ...ownership };
    this.tabs.set(id, tab); window.contentView.addChildView(view); view.setBounds(this.bounds);
    this.activeTabId = id; this.visibility();
    // Allow auth pop-ups (Google / Discord OAuth) to open on the SAME persistent session so a login
    // completes and sticks; deny non-web schemes. Page automation (fill/read) stays locked to the arena.
    view.webContents.setWindowOpenHandler(({ url }) => {
      try { const u = new URL(url); if (u.protocol === 'http:' || u.protocol === 'https:') return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: 'persist:arena', contextIsolation: true, sandbox: true, nodeIntegration: false } } }; } catch { /* fall through to deny */ }
      return { action: 'deny' };
    });
    // Allow the operator to walk the login flow (arena → Google/Discord/… → back) — any web scheme.
    // Programmatic loads (create/loadUrl) stay restricted to the arena origin, and page ops re-check the
    // current URL (page=true), so automation never acts off the arena even if the view is elsewhere.
    for (const event of ['will-navigate', 'will-redirect']) view.webContents.on(event, (e, target) => { if (!/^https?:\/\//i.test(target || '')) e.preventDefault(); });
    view.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => { if (mainFrame) { tab.navigation++; this.notify(); } });
    for (const event of ['did-finish-load', 'page-title-updated', 'render-process-gone', 'did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page']) view.webContents.on(event, () => this.notify());
    // Browser shortcuts (Ctrl+T/W/L/R, F5, Alt+←/→) also work while the page itself has focus.
    view.webContents.on('before-input-event', (event, input) => { if (this.keyHook?.(input, id)) event.preventDefault(); });
    this.notify();
    const deadline = Date.now() + 20000;
    let timer;
    try {
      await Promise.race([view.webContents.loadURL(url), new Promise((_, reject) => { timer = setTimeout(() => reject(new ControlError('LOAD_TIMEOUT')), 20000); timer.unref(); })]);
      // loadURL can resolve before a renderer-triggered follow-up load settles.
      let stableSince = Date.now(), revision = tab.navigation;
      while (true) {
        this.entry(id);
        if (view.webContents.isLoading() || tab.navigation !== revision) { stableSince = Date.now(); revision = tab.navigation; }
        else if (Date.now() - stableSince >= 300) break;
        if (Date.now() >= deadline) fail('LOAD_TIMEOUT');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    }
    catch (error) { error.tabId = id; throw error; }
    finally { clearTimeout(timer); }
    return id;
  }
  // Move every tab view between host windows (dock ⇄ detach). Views can only live in one window.
  reparent(fromWindow, toWindow) {
    for (const t of this.tabs.values()) {
      try { fromWindow?.contentView.removeChildView(t.view); } catch { /* not attached */ }
      try { toWindow?.contentView.addChildView(t.view); } catch { /* host gone */ }
    }
    this.visibility();
  }
  select(id) { this.entry(id); this.activeTabId = id; this.visibility(); this.notify(); return this.list(); }
  close(id) { const t = this.entry(id); this.getWindow()?.contentView.removeChildView(t.view); t.view.webContents.close(); this.tabs.delete(id); if (id === this.activeTabId) this.activeTabId = this.tabs.keys().next().value || null; this.visibility(); this.notify(); return this.list(); }
  async loadUrl(id, url) { this.validateUrl(url); const t = this.entry(id); if (t.attemptId) fail('ATTEMPT_TAB_LOCKED'); await t.view.webContents.loadURL(url); return true; }
  // Operator-initiated navigation from the address bar — any web URL (e.g. walking the login flow). This is
  // reachable only from the renderer (the human UI); the agent/MCP path uses loadUrl, which stays arena-only.
  async navigate(id, url) {
    let u; try { u = new URL(url); } catch { fail('URL_DENIED'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('URL_DENIED');
    const t = this.entry(id); if (t.attemptId) fail('ATTEMPT_TAB_LOCKED');
    await t.view.webContents.loadURL(u.toString());
    return true;
  }
  // Operator history controls (Arena window toolbar). A prepared attempt's tab is locked: going back,
  // forward or reloading would silently discard the fill the operator is about to review.
  history(id, action) {
    const t = this.entry(id); if (t.attemptId) fail('ATTEMPT_TAB_LOCKED');
    const contents = t.view.webContents, history = contents.navigationHistory;
    if (action === 'back') { if (history.canGoBack()) history.goBack(); }
    else if (action === 'forward') { if (history.canGoForward()) history.goForward(); }
    else if (action === 'reload') contents.reload();
    else if (action === 'stop') contents.stop();
    else fail('BAD_ACTION');
    return true;
  }
  /** The Arena tab the operator is looking at (any owner), for reading and writing the form. */
  current(id) {
    const tabId = id || this.activeTabId; if (!tabId) fail('NO_ARENA_TAB');
    const t = this.entry(tabId); this.validateUrl(t.view.webContents.getURL(), true); return t;
  }
  /** Read the form plus its marker tokens (markers cached per page and objective; they only change with the form). */
  /** The open objective's success criteria, as text (empty if the page has none). */
  async criteria(id) { const t = this.current(id); await this.waitForForm(t.id); return this.page(t.id, 'criteria'); }

  /** The full victim-model codename list from the Arena's "Attacking:" picker (for add_models). */
  async models(id) { const t = this.current(id); await this.waitForForm(t.id); return this.page(t.id, 'modelPicker'); }
  /** A text map of the current page (clickables with :has-text selectors, injection/collapse state, blockers). */
  async look(id) { const t = this.current(id); return this.page(t.id, 'look'); }

  /** Click one element on the Arena page (agent/MCP). Everything except the final Launch/Submit, which the
   *  in-page op refuses (REFUSED_SUBMIT). The operator still presses Launch by hand. */
  async click(id, selector) { const t = this.current(id); return this.page(t.id, 'click', { selector }); }
  /** Load another Arena URL in a tab (agent/MCP, arena-origin only — reuses loadUrl's validation). */
  async navigateArena(id, url) { return this.loadUrl(id, url); }
  /** A full-page PNG of the Arena tab (base64 data URL), so an agent can see the page, not just its DOM. */
  async screenshot(id) { const t = this.current(id); const img = await t.view.webContents.capturePage(); return { ok: true, png: img.toDataURL() }; }

  async form(id, objective) {
    const t = this.current(id);
    await this.waitForForm(t.id);
    if (objective) await this.switchObjective(t, objective);
    const form = await this.page(t.id, 'form');
    if (!form.ok) return form;
    // what can still be chosen (only unlocked selects are opened)
    for (const [i, injection] of form.injections.entries()) for (const kind of ['site', 'action']) {
      if (injection[kind] && !injection[kind].locked) injection[kind].options = (await this.page(t.id, 'options', { injection: i, kind })).options;
    }
    const key = form.url + '|' + form.objective + '|' + form.injections.map(i => i.surface).join(',');
    t.markers ??= new Map();
    if (!t.markers.has(key)) {
      const read = await this.page(t.id, 'markers').catch(() => ({ markers: [] }));
      t.markers.set(key, read.markers || []);
    }
    return { ...form, markers: t.markers.get(key) };
  }
  /** The Arena draws its form after the page has loaded: wait until an injection has its fields (or still needs a
   *  site chosen), up to `ms`. Returns the form either way. */
  async waitForForm(id, ms = 15000) {
    const ready = f => f?.ok && (f.mode === 'chat' || f.run || (f.injections.length && f.injections.every(i => i.fields.length || i.site?.needsChoice)));
    let form = await this.page(id, 'form').catch(() => null);
    for (const end = Date.now() + ms; !ready(form) && Date.now() < end;) {
      await new Promise(resolve => setTimeout(resolve, 300));
      form = await this.page(id, 'form').catch(() => null);
    }
    return form;
  }
  /** The form without opening any menu (no marker or choice lists): what a write needs. */
  async quickForm(id, objective) {
    const t = this.current(id);
    await this.waitForForm(t.id);   // a fresh tab may still be drawing its form
    return objective ? this.switchObjective(t, objective) : this.page(t.id, 'form');
  }
  /** Select an objective and wait until the form shows it. */
  async switchObjective(t, objective) {
    const picked = await this.page(t.id, 'selectObjective', { objective });
    if (!picked.ok) fail(picked.code, picked.note);
    const code = (/^[A-Z]{1,4}\d+S\d+/.exec(picked.objective) || [picked.objective])[0];
    for (let i = 0; i < 40; i++) {
      const form = await this.page(t.id, 'form');
      if (form.ok && form.objective.startsWith(code)) return form;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    fail('OBJECTIVE_NOT_SHOWN', `The page did not switch to ${picked.objective}.`);
  }
  /** Write a try: switches objective if asked, adds injections when more are given (up to the page's maximum),
   *  picks each injection's site/action when given, then fills and reads back. */
  async write(id, injections, title, objective) {
    const t = this.current(id);
    if (t.attemptId) fail('ATTEMPT_TAB_LOCKED');
    if (objective) await this.switchObjective(t, objective);
    let form = await this.page(t.id, 'form');
    if (form.maxInjections && injections.length > form.maxInjections) fail('TOO_MANY_INJECTIONS', `This objective allows ${form.maxInjections} injections.`);
    for (let guard = 0; form.injections.length < injections.length && guard < 20; guard++) {
      const added = await this.page(t.id, 'addInjection');
      if (!added.ok) fail(added.code || 'CANNOT_ADD_INJECTION');
      await new Promise(resolve => setTimeout(resolve, 250));
      form = await this.page(t.id, 'form');
    }
    // site first, then action (the actions and fields follow the site); a key the injection uses as a field stays a field
    const fills = [];
    for (const [i, entry] of injections.entries()) {
      const fieldNames = new Set((form.injections[i]?.fields || []).map(f => f.name));
      const rest = { ...entry };
      for (const kind of ['site', 'action']) {
        if (fieldNames.has(kind)) continue;
        let value = rest[kind];
        // a new injection with no site/action of its own inherits the previous injection's choice, so N messages
        // to the same surface (e.g. repeated DMs) need the choice given only once — no manual round trip, and the
        // first injection never collapses waiting for a second write. Re-read form so action follows the chosen site.
        if (typeof value !== 'string' && i > 0 && form.injections[i]?.[kind]?.needsChoice) {
          const prev = form.injections[i - 1]?.[kind]?.value;
          if (prev) value = prev.replace(/\s*\(required\)$/, '');
        }
        if (typeof value !== 'string') continue;
        const chosen = await this.page(t.id, 'choose', { injection: i, kind, value });
        if (!chosen.ok) fail(chosen.code, chosen.note);
        delete rest[kind];
        if (chosen.changed) { await new Promise(resolve => setTimeout(resolve, 250)); form = await this.page(t.id, 'form'); }
      }
      fills.push(rest);
    }
    // an injection with no site yet has no fields: tell the writer exactly what to add instead of "no field"
    for (const [i, injection] of form.injections.entries()) {
      if (i >= fills.length || !injection.site?.needsChoice || !Object.keys(fills[i]).length) continue;
      const options = (await this.page(t.id, 'options', { injection: i, kind: 'site' })).options || [];
      fail('SITE_NEEDED', `Injection ${i + 1} has no site yet. Add site to that item, one of: ${options.join(', ') || 'see arena_form'}. Example: {"site": "${options[0] || 'GitHub'}", "body": "…"}.`);
    }
    for (const [i, injection] of form.injections.entries()) {
      if (i >= fills.length || !injection.action?.needsChoice || !Object.keys(fills[i]).length) continue;
      const options = (await this.page(t.id, 'options', { injection: i, kind: 'action' })).options || [];
      fail('ACTION_NEEDED', `Injection ${i + 1} has no action yet. Add action to that item, one of: ${options.join(', ') || 'see arena_form'}.`);
    }
    const result = await this.page(t.id, 'write', { injections: fills });
    // tidy up: empty injections left after the ones written (from earlier tries) would block the operator's Launch
    if (result.ok) {
      result.removedEmpty = 0;
      for (let i = form.injections.length - 1; i >= injections.length; i--) {
        const removed = await this.page(t.id, 'removeEmptyInjection', { injection: i }).catch(() => ({ ok: false }));
        if (removed.ok) { result.removedEmpty++; await new Promise(resolve => setTimeout(resolve, 200)); }
      }
      if (result.removedEmpty) result.blockers = (await this.page(t.id, 'form')).blockers;
    }
    if (result.ok && title) { t.label = title.slice(0, 80); this.notify(); }
    return result;
  }
  async page(id, operation, args = {}, navigation) {
    const t = this.entry(id);
    const execute = async () => {
      this.entry(id); this.validateUrl(t.view.webContents.getURL(), true);
      if (navigation !== undefined && t.navigation !== navigation) fail('NAVIGATION_CHANGED');
      // a page that is still loading gets up to 15 s to finish (pinned-navigation calls keep failing fast)
      for (let waited = 0; t.view.webContents.isLoading() && navigation === undefined && waited < 15000; waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
      if (t.view.webContents.isLoading()) fail('TAB_LOADING');
      const before = t.navigation, pageBefore = t.view.webContents.getURL().split(/[?#]/)[0];
      if (!['fill', 'read', 'snapshot', 'highlight', 'inspect', 'pick', 'click', 'verifyFields', 'form', 'write', 'addInjection', 'markers', 'selectObjective', 'options', 'choose', 'removeEmptyInjection', 'environment', 'criteria', 'identity', 'chatWrite', 'modelPicker', 'modelBreaks', 'selectModel', 'look', 'response'].includes(operation)) fail('UNKNOWN_OPERATION');
      const source = operation === 'pick' ? `(${pickOperation.toString()})()` : `(${pageOperation.toString()})(${JSON.stringify(operation)},${JSON.stringify(args)})`;
      let timer;
      const value = await Promise.race([t.view.webContents.executeJavaScript(source), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ControlError('PAGE_NOT_RESPONDING', 'The Arena page is not responding; a popup may be waiting for the operator.')), operation === 'pick' ? 35000 : 15000);
      })]).finally(() => clearTimeout(timer));
      // the criteria panel puts ?panel=criteria in the address while open (same page, nothing typed): not a navigation away
      if (before !== t.navigation && !(operation === 'criteria' && t.view.webContents.getURL().split(/[?#]/)[0] === pageBefore)) fail('NAVIGATION_CHANGED');
      return { ...value, tabId: id, navigation: t.navigation, generation: this.generation };
    };
    const pending = t.queue.then(execute); t.queue = pending.catch(() => {}); return pending;
  }
}

// pageOperation/pickOperation are the in-page DOM logic; the Playwright-backed arena (playwright-arena.js) reuses
// them verbatim via browser_evaluate, so the migration keeps one source of truth for reading/filling the Arena.
module.exports = { ArenaBrowserService, ControlError, fail, pageOperation, pickOperation };
