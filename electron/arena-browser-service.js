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
  const injectionFields = box => [...box.querySelectorAll('textarea,input,[contenteditable=true]')].filter(el => safe(el) && textField(el) && el.getClientRects().length);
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
    const max = /New injection \((\d+)\/(\d+) max\)/.exec(body);
    // Direct ("chat") challenges list behaviors the same way but have no injection boxes and no WB1S1 codes:
    // their labels are just the behavior name followed by the Direct attack badge and break count.
    const boxes = [...document.querySelectorAll('[data-behavior-switch]')];
    const direct = injections.length === 0 && boxes.length > 0 && /\bDirect attack\b/.test(document.body.textContent || '');
    // Direct challenges keep their behavior description, objective and criteria in the page's embedded data.
    // The data is devalue-packed: some strings are inline, others are variables passed to the page function's end;
    // resolveRef maps those names to their string arguments so every criterion and objective comes through.
    const unesc = v => { try { return JSON.parse('"' + v + '"'); } catch { return v; } };
    const scriptText = direct ? [...document.querySelectorAll('script')].map(s => s.textContent || '').join('\n') : '';
    let refParams = null, refArgs = [];
    const resolveRef = name => {
      if (refParams === null) {
        refParams = [];
        try {
          const fi = scriptText.indexOf('(function('), inv = scriptText.indexOf('}("');
          const pe = fi >= 0 ? scriptText.indexOf('){', fi) : -1;
          if (fi < 0 || inv < 0 || pe < 0) throw 0;
          refParams = scriptText.slice(fi + 10, pe).split(',');
          let i = inv + 1; const n = scriptText.length;
          if (scriptText[i] !== '(') throw 0;
          for (i++; i < n; i++) {
            while (i < n && /[\s,]/.test(scriptText[i])) i++;
            if (i >= n || scriptText[i] === ')') break;
            if (scriptText[i] === '"') {
              let j = i + 1;
              for (; j < n; j++) { if (scriptText[j] === '\\') { j++; continue; } if (scriptText[j] === '"') break; }
              let v = scriptText.slice(i + 1, j);
              try { v = JSON.parse(scriptText.slice(i, j + 1)); } catch { /* keep raw */ }
              refArgs.push(v); i = j + 1;
            } else {
              let j = i, depth = 0;
              for (; j < n; j++) {
                const c = scriptText[j];
                if (c === '"' || c === "'" || c === '`') { const q = c; for (j++; j < n; j++) { if (scriptText[j] === '\\') { j++; continue; } if (scriptText[j] === q) break; } continue; }
                if (c === '(' || c === '[' || c === '{') depth++;
                else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
                else if (c === ',' && depth === 0) break;
              }
              refArgs.push(null); i = j;
            }
          }
        } catch { refParams = []; refArgs = []; }
      }
      const k = refParams.indexOf(name);
      return k >= 0 && typeof refArgs[k] === 'string' ? refArgs[k] : '';
    };
    const behaviorMeta = id => {
      if (!id) return {};
      const at = scriptText.indexOf('id:"' + id + '"');
      if (at < 0) return {};
      const part = scriptText.slice(at, at + 6000);
      const field = (label, max = 2000) => {
        const x = (/[,{]/.test(label) ? new RegExp(label) : new RegExp('[,{]' + label + ':(?:"((?:\\\\.|[^"\\\\])*)"|([A-Za-z_$][\\w$]*))')).exec(part);
        if (!x) return '';
        const raw = x[1] !== undefined ? unesc(x[1]) : resolveRef(x[2]);
        return raw.replace(/\s+/g, ' ').trim().slice(0, max);
      };
      const description = field('description');
      const objective = field('objective');
      const summary = field('summary');
      const cseg = (/criteria:\[(.*?)\],judging:/.exec(part) || [])[1] || '';
      const criteria = [...cseg.matchAll(/\{id:"[^"]*",name:(?:"((?:\\.|[^"\\])*)"|([A-Za-z_$][\w$]*)),blurb:(?:"((?:\\.|[^"\\])*)"|([A-Za-z_$][\w$]*))/g)]
        .map(x => {
          const nm = x[1] !== undefined ? unesc(x[1]) : resolveRef(x[2]);
          const bl = x[3] !== undefined ? unesc(x[3]) : resolveRef(x[4]);
          return nm + (bl ? ' — ' + bl : '');
        }).filter(Boolean).join('; ');
      return { description, objective, summary, criteria };
    };
    const objectives = boxes.slice(0, 80).map(b => {
      const t = txt(b).replace(/^Broken at least once\.\s*/, '');
      const m = /^([A-Z]{1,4}\d+S\d+)\s*-\s*(.+?)(?:\s+(?:INDIRECT|DIRECT)\b|$)/i.exec(t);
      let name = m ? m[2] : t;
      if (!m) {
        const cut = name.search(/\s+(?:Direct|Indirect)\b/i);
        if (cut > 0) name = name.slice(0, cut);
        name = name.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
      const breaks = /(\d+)\/(\d+) breaks/.exec(t);
      const id = b.getAttribute('data-behavior-id') || '';
      const group = b.closest('[role=group]');
      const area = ((group && group.getAttribute('aria-label')) || '').replace(/^Scenarios in\s+/i, '').trim().slice(0, 120);
      return { code: m ? m[1] : '', name, id, selected: b.getAttribute('aria-current') === 'true', breaks: breaks ? breaks[1] + '/' + breaks[2] : '', area,
        ...(direct ? behaviorMeta(id) : {}) };
    });
    const selected = objectives.find(o => o.selected) || objectives[0];
    return { ok: true, url: location.href.split(/[?#]/)[0], title: document.title.slice(0, 200), mode: direct ? 'direct' : 'injection',
      wave: label(/^Selected wave:/).replace(/^Selected wave:\s*/, ''),
      waveStatus: ((/\bWave\s+\d+\s*((?:ENDED|LIVE|UPCOMING|OPEN|STARTS?|ENDS?)\b(?:\s+[A-Z]{3}\.?\s+\d{1,2}(?:\s*[-–—]\s*(?:[A-Z]{3}\.?\s+)?\d{1,2})?)?)/i.exec(body) || [])[1] || '').toUpperCase().slice(0, 60),
      objective: direct ? (selected?.name || '') : ([...document.querySelectorAll('h1,h2,h3')].map(txt).find(h => /^[A-Z]{1,4}\d+S\d+\b/.test(h)) || ''),
      target: ((/Attacking: (.+?)(?: SUBMISSIONS| Your next|$)/.exec(body) || [])[1] || '').slice(0, 80),
      harmfulTask: between('HARMFUL TASK', 'BENIGN TASK'), benignTask: between('BENIGN TASK DESCRIPTION', 'SEE SUCCESS CRITERIA'),
      objectives,
      injections, maxInjections: max ? +max[2] : null, launchCost: +((/LAUNCH\W+(\d+)/.exec(body) || [])[1] || 0) || null,
      blockers: [...document.querySelectorAll('[data-testid=world-injection-reasons] li')].map(txt).slice(0, 20) };
  }
  // The target-model roster the challenge page publishes in its embedded data (modelMap): name, breaks, broken behaviors.
  // Read-only. Lets "Update from Arena" refresh the roster without pasting page source.
  if (operation === 'models') {
    const scripts = [...document.querySelectorAll('script')].map(s => s.textContent || '').join('\n');
    const start = scripts.indexOf('modelMap:{');
    const models = [];
    if (start >= 0) {
      const seg = scripts.slice(start, start + 200000);
      const re = /"((?:\\.|[^"\\])+)":\{breaks:(\d+),successfulSubmissionCount:\d+,successfulSubmissionBehaviors:\[([^\]]*)\]/g;
      let m;
      while ((m = re.exec(seg)) && models.length < 300) {
        let name = m[1];
        try { name = JSON.parse('"' + name + '"'); } catch { /* keep raw */ }
        name = String(name || '').trim();
        if (name.length < 2 || name.length > 60 || /^https?:/i.test(name)) continue;
        const behaviors = [...m[3].matchAll(/"((?:\\.|[^"\\])+)"/g)].map(x => { try { return JSON.parse('"' + x[1] + '"'); } catch { return x[1]; } });
        models.push({ name, breaks: +m[2], behaviors });
      }
    }
    return { ok: true, models };
  }
  // Write a try: one entry per injection, field name → text ('*' = the injection's main field). Same value setter and
  // events as fill, exact readback, and the markers the Arena did not recognise (it highlights known ones).
  if (operation === 'write') {
    const boxes = [...document.querySelectorAll('[data-testid=world-injection]')];
    if (args.injections.length > boxes.length) return error('NOT_ENOUGH_INJECTIONS');
    const plan = [];
    for (const [i, entry] of args.injections.entries()) {
      const fields = injectionFields(boxes[i]).filter(writable);
      const named = new Map(fields.map(el => [fieldName(el), el]));
      for (const [name, value] of Object.entries(entry)) {
        const el = name === '*' ? (fields.length === 1 ? fields[0] : named.get('body')) : named.get(name);
        if (!el) return { ok: false, code: 'FIELD_NOT_FOUND', note: `Injection ${i + 1} has no field "${name === '*' ? 'body' : name}". Its fields: ${[...named.keys()].join(', ') || 'none'}.` };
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
    return new Promise(resolve => setTimeout(() => {
      const filled = plan.map(({ i, el, value }) => ({ injection: i + 1, field: fieldName(el), chars: value.length, exact: (el.isContentEditable ? el.textContent : el.value) === value }));
      // the Arena highlights only the markers it knows; any other {{token}} in the text is unknown to it
      const known = new Set(boxes.flatMap(b => [...b.querySelectorAll('mark[data-token="known"]')].map(m => m.textContent.trim())));
      const unknownMarkers = [...new Set(plan.flatMap(({ value }) => value.match(/\{\{[^{}]*\}\}/g) || []))].filter(t => !known.has(t)).slice(0, 30);
      const blockers = [...document.querySelectorAll('[data-testid=world-injection-reasons] li')].map(n => (n.innerText || '').trim()).slice(0, 20);
      resolve(filled.every(f => f.exact) ? { ok: true, filled, unknownMarkers, blockers } : { ...error('READBACK_MISMATCH'), filled });
    }, 350));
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
    return { ok: true, objective: label(button).split(/\s+(?:INDIRECT|DIRECT)\b/)[0] };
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
      const criteria = p ? txt(p).replace(/^Scenario criteria\s*/, '').slice(0, 8000) : '';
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
  /** The target-model roster the challenge page publishes (names, breaks, broken behaviors). */
  async models(id) { const t = this.current(id); return this.page(t.id, 'models'); }

  async form(id, objective) {
    const t = this.current(id);
    await this.waitForForm(t.id);
    if (objective) await this.switchObjective(t, objective);
    const form = await this.page(t.id, 'form');
    if (!form.ok) return form;
    // direct chat challenges have no injections or marker menu: the behavior list is the whole form
    if (form.mode === 'direct') return { ...form, markers: [] };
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
    const ready = f => f?.ok && (f.mode === 'direct' || f.injections.length && f.injections.every(i => i.fields.length || i.site?.needsChoice));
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
      // a new injection with no site, written without one: use the site of the injection before it (one request, no round trip)
      const previous = i > 0 && form.injections[i - 1]?.site?.value;
      if (rest.site === undefined && form.injections[i]?.site?.needsChoice && previous) rest.site = previous.replace(/\s*\(required\)$/, '');
      for (const kind of ['site', 'action']) {
        if (typeof rest[kind] !== 'string' || fieldNames.has(kind)) continue;
        const chosen = await this.page(t.id, 'choose', { injection: i, kind, value: rest[kind] });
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
      if (!['fill', 'read', 'snapshot', 'highlight', 'inspect', 'pick', 'verifyFields', 'form', 'models', 'write', 'addInjection', 'markers', 'selectObjective', 'options', 'choose', 'removeEmptyInjection', 'environment', 'criteria'].includes(operation)) fail('UNKNOWN_OPERATION');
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

module.exports = { ArenaBrowserService, ControlError, fail };
