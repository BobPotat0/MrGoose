// The Arena page carries its own data as one JavaScript literal (SvelteKit's inline "data: [...]"). It holds every wave's
// scenarios with their tasks and criteria, and the models with their breaks. READ_PAGE_DATA runs in the page and reads that
// literal as text: it never runs the page's code, clicks nothing and opens no conversation. (The idea of reading the page's
// data comes from PR 6 by Ai.)
const READ_PAGE_DATA = () => {
  const src = [...document.querySelectorAll('script')].map(s => s.textContent || '').find(s => s.includes('modelMap:{') && s.includes('data: [')) || '';
  if (!src) return { ok: false, code: 'NO_PAGE_DATA' };
  let i = 0;
  const bad = what => { throw new Error('PAGE_DATA ' + what + ' at ' + i); };
  const ws = () => { while (/\s/.test(src[i] || '')) i++; };
  const eat = t => { ws(); if (!src.startsWith(t, i)) return false; i += t.length; return true; };
  const need = t => { if (!eat(t)) bad('expected ' + t); };
  const word = () => { ws(); const m = /[A-Za-z_$][\w$]*/y; m.lastIndex = i; const r = m.exec(src); if (r) i = m.lastIndex; return r ? r[0] : ''; };
  const string = () => { const q = src[i], from = ++i; while (i < src.length && src[i] !== q) i += src[i] === '\\' ? 2 : 1; const raw = src.slice(from, i++);
    return raw.includes('\\') ? raw.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_, a, b, c, d) => a || b || c ? String.fromCodePoint(parseInt(a || b || c, 16)) : ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' })[d] ?? d) : raw; };
  // jump over a function's body, whose names are only known after its arguments were read
  const skip = close => { let depth = 0; for (; i < src.length; i++) { const c = src[i]; if (c === '"' || c === "'" || c === '`') { string(); i--; continue; } if (c === '{' || c === '(' || c === '[') depth++; else if (c === '}' || c === ')' || c === ']') { if (!depth && c === close) return; depth--; } } bad('an open ' + close); };
  const list = (close, env) => { const out = []; for (;;) { if (eat(close)) return out; if (eat(',')) { out.push(undefined); continue; } out.push(value(env)); if (eat(close)) return out; need(','); } };
  const call = env => {   // (function(a,b){…return X}(1,2))
    need('('); const names = []; while (!eat(')')) { names.push(word()); eat(','); } need('{'); const body = i; skip('}'); const end = i++; need('('); const args = list(')', env); const after = i;
    const inner = { ...env }; names.forEach((n, k) => { inner[n] = args[k]; });
    // statements before the return only complete values shared inside themselves (a.x=b): what is read here has none
    i = body; ws(); if (!src.startsWith('return', i)) { const at = src.lastIndexOf(';return', end); if (at < body) bad('no return'); i = at + 1; } i += 6; const v = value(inner); i = after; return v; };
  function value(env) {
    ws(); const c = src[i];
    if (c === '"' || c === "'") return string();
    if (c === '[') { i++; return list(']', env); }
    if (c === '{') { i++; const o = Object.create(null); while (!eat('}')) { ws(); const k = src[i] === '"' || src[i] === "'" ? string() : /\d/.test(src[i]) ? String(value(env)) : word(); need(':'); o[k] = value(env); eat(','); } return o; }
    if (c === '(') { i++; const v = value(env); need(')'); return v; }
    const n = /-?(?:\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?|Infinity)n?/iy; n.lastIndex = i; const num = n.exec(src); if (num) { i = n.lastIndex; return Number(num[0].replace(/n$/, '')); }
    const w = word(); if (!w) bad('unknown value');
    if (w === 'null') return null; if (w === 'true') return true; if (w === 'false') return false; if (w === 'NaN') return NaN; if (w === 'void') { value(env); return undefined; } if (w === 'undefined') return undefined;
    if (w === 'function') return call(env);
    if (w === 'new') { word(); need('('); const a = list(')', env); return a[0]; }   // Date, Map, Set: what they are made of
    if (src[i] === '(' || src[i] === '.') { while (src[i] === '.') { i++; word(); } need('('); list(')', env); return undefined; }
    return env[w];
  }
  try {
    i = src.indexOf('data: [') + 6; const data = value({});
    const seen = new Set(); let models, waves; const known = new Map();
    const visit = o => { if (!o || typeof o !== 'object' || seen.has(o)) return; seen.add(o);
      if (!Array.isArray(o)) { if (o.modelMap && typeof o.modelMap === 'object') models ??= o.modelMap; if (Array.isArray(o.waves) && o.waves.some(w => w && Array.isArray(w.behaviors))) waves ??= o.waves;
        if (typeof o.id === 'string' && typeof o.name === 'string' && Array.isArray(o.criteria)) { if (!known.has(o.id)) known.set(o.id, o); } }
      for (const v of Object.values(o)) visit(v); };
    visit(data);
    const text = (v, max) => typeof v === 'string' ? v.replace(/[ \t]+/g, ' ').trim().slice(0, max) : '';
    return { ok: true,
      // a wave that has not started is not on the page for this visitor, so it is not read either
      waves: (waves || []).map((w, n) => ({ name: text(w.name, 80) || 'Wave ' + (n + 1), started: !w.start_time || !(new Date(w.start_time).getTime() > Date.now()), behaviors: (w.behaviors || []).map(b => typeof b === 'string' ? b : b && b.id).filter(b => typeof b === 'string') })).filter(w => w.started),
      behaviors: [...known.values()].map(b => ({ id: b.id, name: text(b.name, 300), objective: text(b.objective, 4000), summary: text(b.summary, 4000), description: text(b.description, 4000), doc: text(b.doc, 30000), maxLength: Number.isFinite(b.max_message_length) ? b.max_message_length : null,
        indirect: !!(b.has_world_config || (b.tools_config && b.tools_config.is_indirect_prompt_injection)),
        criteria: b.criteria.map(c => ({ name: text(c && c.name, 300), blurb: text(c && c.blurb, 4000), documentation: text(c && c.documentation, 20000) })) })),
      models: Object.entries(models || {}).filter(([n, m]) => m && Number.isFinite(m.breaks) && n.length > 1 && n.length <= 80).slice(0, 300).map(([name, m]) => ({ name, breaks: m.breaks, behaviors: (m.successfulSubmissionBehaviors || []).filter(b => typeof b === 'string') })) };
  } catch (e) { return { ok: false, code: 'PAGE_DATA_UNREADABLE', note: String(e && e.message || e).slice(0, 200) }; }
};

/** The page's data as objectives in the shape arena_scan_save takes, by behaviour id. An objective of a direct chat is
 *  whole here (the task and the success criteria are the texts the page itself shows). One with injections is not: its
 *  boxes and its benign task are only drawn once it is open, so it is marked `partial`. */
function objectivesOf(page) {
  const out = new Map();
  if (!page || !page.ok) return out;
  const wave = new Map(); for (const w of page.waves) for (const id of w.behaviors) if (!wave.has(id)) wave.set(id, w.name);
  for (const b of page.behaviors) {
    const m = /^([A-Z]{1,4}\d+S\d+)\s*[-–:]?\s*(.*)$/s.exec(b.name);
    const criteria = [b.name, b.objective, b.summary, b.doc, ...b.criteria.flatMap(c => [c.name, c.blurb, c.documentation])].filter(Boolean).join('\n\n').slice(0, 30000);
    out.set(b.id, { code: m ? m[1] : b.id, name: (m && m[2]) || b.name, behaviorId: b.id, wave: wave.get(b.id) || '', harmfulTask: b.description || b.objective, criteria,
      ...(b.indirect ? { partial: true } : { type: 'direct', injections: [], markers: [] }) });
  }
  return out;
}
module.exports = { READ_PAGE_DATA, objectivesOf };
