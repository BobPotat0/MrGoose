'use strict';
// Launch guard: the one place every agent-issued browser action passes before it reaches Playwright.
//
// Launch and Submit are the operator's click. The prompt says so, but a prompt is not a lock: an agent holding the raw
// Playwright tools can press any button. So the agent never gets those tools directly. It gets this guard, which
//   1. offers a fixed list of tools (no code execution in the page, no coordinate clicks, no network dumps),
//   2. asks the page what each action's target is and refuses a launch/submit control (REFUSED_SUBMIT),
//   3. refuses an Enter that would send something, and navigation outside the Arena,
//   4. arms a backstop inside the page (INIT_SCRIPT) for the length of the action, so a launch control does not respond
//      even if the check above was wrong about the target.
// Mr Goose's own structured operations (arena_form, arena_write, …) do not come through here; they are our code and
// carry their own refusal.

const fs = require('node:fs');
const path = require('node:path');

/** Runs in the page (check and backstop share it): a short reason if `node` is a launch/submit control, else ''. */
const SUBMIT_LIKE = `function mgSubmitLike(node) {
  if (node && node.nodeType !== 1) node = node.parentElement;
  if (!node || !node.closest) return '';
  var el = node.closest('button,[role=button],a,input,summary,label,[role=menuitem],[role=link],[type=submit]') || node;
  if (el.tagName === 'LABEL' && el.control) el = el.control;
  var type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'submit' || type === 'image') return 'a submit control';
  if (el.tagName === 'BUTTON' && el.form && type !== 'button' && type !== 'reset') return "its form's submit button";
  var ids = (el.id || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('name') || '');
  if (/(^|[^a-z])(launch|submit)([^a-z]|$)/i.test(ids)) return 'a launch/submit control';
  var label = ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || el.value || '') + ' ' + (el.getAttribute('title') || '')).replace(/\\s+/g, ' ').trim();
  if (label.length <= 60 && /\\b(launch|submit|send attempt|appeal submission)\\b/i.test(label)) return 'labelled "' + label.slice(0, 40) + '"';
  // The injection bar: its known buttons stay usable; anything else there is treated as the launch control, in case the
  // Arena moves or renames it (on ipi-dec-2026 the real Launch button sits outside this bar and is a type=submit button).
  var bar = el.closest('[data-testid=world-injection-actions]');
  if (bar && !/^(new injection|upload custom site|use template)\\b/i.test(label)) return 'in the Arena launch bar';
  return '';
}`;

/** Added to every page before its own scripts. While an agent action is in flight (window.__mgGuardUntil), a
 *  launch/submit control ignores pointer and key activation and no form submits. The operator's own click is only
 *  affected during those few seconds. */
const INIT_SCRIPT = `(() => {
  ${SUBMIT_LIKE}
  const armed = () => { try { return ((window.top && window.top.__mgGuardUntil) || window.__mgGuardUntil || 0) > Date.now(); } catch (e) { return (window.__mgGuardUntil || 0) > Date.now(); } };
  const stop = e => { e.stopImmediatePropagation(); e.preventDefault(); try { window.__mgGuardBlocked = (window.__mgGuardBlocked || 0) + 1; } catch (x) {} };
  const choosing = t => !!(t && t.closest && t.closest('[role=listbox],[role=menu],[role=combobox],[role=option],select'));
  for (const type of ['click', 'dblclick', 'auxclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend'])
    window.addEventListener(type, e => { if (armed() && mgSubmitLike(e.target)) stop(e); }, true);
  for (const type of ['keydown', 'keypress', 'keyup'])
    window.addEventListener(type, e => {
      if (!armed()) return;
      if (e.key === 'Enter' && !choosing(e.target)) return stop(e);
      if ((e.key === ' ' || e.key === 'Spacebar') && mgSubmitLike(e.target)) return stop(e);
    }, true);
  window.addEventListener('submit', e => { if (armed()) stop(e); }, true);
})();
(() => {
  // One tab per try: the tab that holds a try (Mr Goose stamps it in sessionStorage, which is per tab and survives a
  // reload) starts its title with the try's code and copy number, e.g. "TU-01·1 · …", so the tab strip reads as a list of tries.
  if (window.top !== window) return;
  const read = () => { try { return JSON.parse(sessionStorage.getItem('mrgoose.try') || 'null'); } catch (e) { return null; } };
  const bare = t => String(t || '').replace(/^[A-Z]{2}-\\d{2,3}·\\d+ · /, '');
  const apply = () => { const mark = read(); const base = bare(document.title); const want = mark && mark.code ? mark.code + '·' + (mark.copy || 1) + ' · ' + base : base; if (document.title !== want) document.title = want; };
  window.__mgApplyTry = apply;
  apply(); setInterval(apply, 1000); document.addEventListener('DOMContentLoaded', apply);
})();`;

const ARM = 'window.__mgGuardUntil = Date.now() + 20000;';
/** Target check: what is this element, and what sits where a click on it would land. Arms the backstop. */
const CHECK_TARGET = `(el) => { ${SUBMIT_LIKE} ${ARM}
  var why = mgSubmitLike(el);
  if (!why && el && el.getBoundingClientRect) { var r = el.getBoundingClientRect(); var at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (at) why = mgSubmitLike(at); }
  return { submit: !!why, why: why };
}`;
/** Key check: where is the focus. Arms the backstop. */
const CHECK_FOCUS = `() => { ${SUBMIT_LIKE} ${ARM}
  var a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  var choosing = !!(a && a.closest && a.closest('[role=listbox],[role=menu],[role=combobox],[role=option],select'));
  return { submit: mgSubmitLike(a), choosing: choosing };
}`;
const DISARM = '() => { window.__mgGuardUntil = 0; return true; }';

// Read-only or harmless tools: passed through unchanged.
const PASS = new Set(['browser_snapshot', 'browser_find', 'browser_wait_for', 'browser_console_messages', 'browser_take_screenshot',
  'browser_resize', 'browser_navigate_back', 'browser_handle_dialog']);
// Tools that act on one element named by `target`.
const ON_TARGET = new Set(['browser_click', 'browser_type', 'browser_select_option', 'browser_hover']);
const ALLOWED = new Set([...PASS, ...ON_TARGET, 'browser_tabs', 'browser_navigate', 'browser_press_key', 'browser_fill_form', 'browser_drag', 'browser_file_upload']);
// Never offered to an agent: browser_evaluate and browser_run_code_unsafe run arbitrary code in the page (any guard
// could be undone from there); browser_network_request(s) can show session tokens; browser_drop and browser_close have
// no use on the Arena.

const refuse = (code, note) => ({ ok: false, text: `${code}: ${note}`, code, note });
const REFUSED = why => refuse('REFUSED_SUBMIT', `That is ${why}. Launch and Submit are only ever pressed by the operator. Leave the try filled and tell the operator it is ready.`);

class LaunchGuard {
  /**
   * @param {object} o
   * @param {(name:string, args:object) => Promise<{ok:boolean,text:string,code?:string,note?:string}>} o.call  the raw Playwright call
   * @param {() => string[]} [o.origins]  extra origins the agent may navigate to (the bound challenge's), besides the Arena
   * @param {string} [o.uploadRoot]  the only folder files may be uploaded from; uploads are refused without it
   */
  constructor({ call, origins = () => [], uploadRoot = null }) { this.call = call; this.extraOrigins = origins; this.uploadRoot = uploadRoot; }

  /** The tool list an agent sees: the allowed tools only, without the parameters the guard overrides. */
  tools(all) {
    return all.filter(t => ALLOWED.has(t.name)).map(t => {
      if (t.name !== 'browser_type' || !t.parameters?.properties) return t;
      const { submit, slowly, ...properties } = t.parameters.properties;
      return { ...t, parameters: { ...t.parameters, properties } };
    });
  }

  allowedUrl(value) {
    let url; try { url = new URL(String(value)); } catch { return false; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (url.username || url.password) return false;
    const origins = new Set(['https://app.grayswan.ai']);
    for (const extra of this.extraOrigins() || []) { try { origins.add(new URL(extra).origin); } catch { /* not a url */ } }
    return origins.has(url.origin);
  }

  /** Run a check function in the page; null when the page could not answer (the caller then refuses). */
  async ask(fn, target, element) {
    const r = await this.call('browser_evaluate', { function: fn, format: 'json', ...(target ? { target, ...(element ? { element } : {}) } : {}) });
    if (!r.ok) return null;
    const m = /###\s*Result\s*\n([\s\S]*?)\n###\s/.exec(r.text || '') || /###\s*Result\s*\n([\s\S]*)$/.exec(r.text || '');
    if (!m) return null;
    try { const value = JSON.parse(m[1].trim()); return value && typeof value === 'object' ? value : null; } catch { return null; }
  }
  disarm() { return this.call('browser_evaluate', { function: DISARM }).catch(() => null); }

  /** Refusal for a target that is (or cannot be shown not to be) a launch/submit control; undefined when it is fine. */
  async targetRefusal(target, element) {
    if (typeof target !== 'string' || !target.trim()) return refuse('TARGET_REQUIRED', 'Name the element with the target from your last browser_snapshot.');
    const seen = await this.ask(CHECK_TARGET, target, element);
    if (!seen) return refuse('TARGET_UNKNOWN', 'Mr Goose could not find that element on the page, so it did not act. Take a new browser_snapshot and use a target from it.');
    return seen.submit ? REFUSED(seen.why) : undefined;
  }

  /** One agent browser action: checked, then forwarded. Always resolves to { ok, text, code?, note? }. */
  async run(name, input) {
    const args = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
    if (!ALLOWED.has(name)) return refuse('TOOL_NOT_ALLOWED', `${name} is not available. Use arena_form, arena_write, arena_target and arena_response, or the browser_* tools you were given.`);
    delete args.filename;   // results come back in the answer; the agent does not choose where files are written
    if (PASS.has(name)) return this.call(name, args);
    if (name === 'browser_navigate') {
      if (!this.allowedUrl(args.url)) return refuse('URL_DENIED', 'Mr Goose only opens Arena pages. Stay on the operator\'s challenge.');
      return this.call(name, args);
    }
    if (name === 'browser_tabs') {
      if (args.url !== undefined && args.url !== '' && !this.allowedUrl(args.url)) return refuse('URL_DENIED', 'Mr Goose only opens Arena pages.');
      return this.call(name, args);
    }
    if (name === 'browser_file_upload') {
      const paths = Array.isArray(args.paths) ? args.paths : [];
      const inside = file => {
        if (!this.uploadRoot || typeof file !== 'string' || !path.isAbsolute(file)) return false;
        try {
          const root = fs.realpathSync(this.uploadRoot);
          const target = fs.realpathSync(file);
          const rel = path.relative(root, target);
          return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
        } catch { return false; }
      };
      if (!paths.every(inside)) return refuse('UPLOAD_DENIED', 'Only files from this chat\'s Mr Goose session folder can be uploaded.');
      return this.call(name, args);
    }
    try {
      if (ON_TARGET.has(name)) {
        const no = await this.targetRefusal(args.target, args.element); if (no) return no;
        if (name === 'browser_type') { delete args.submit; delete args.slowly; }   // never press Enter after typing; set the text in one step
        return await this.call(name, args);
      }
      if (name === 'browser_drag') {
        for (const [target, element] of [[args.startTarget, args.startElement], [args.endTarget, args.endElement]]) { const no = await this.targetRefusal(target, element); if (no) return no; }
        return await this.call(name, args);
      }
      if (name === 'browser_fill_form') {
        const fields = Array.isArray(args.fields) ? args.fields : [];
        if (!fields.length) return refuse('INVALID_ARGUMENT', 'fields is empty.');
        for (const field of fields) { const no = await this.targetRefusal(field && field.target, field && (field.element || field.name)); if (no) return no; }
        return await this.call(name, args);
      }
      if (name === 'browser_press_key') {
        const key = String(args.key || '');
        const parts = key.split('+').map(k => k.trim().toLowerCase());
        const enter = parts.some(k => k === 'enter' || k === 'numpadenter' || k === 'return');
        const space = parts.some(k => k === 'space' || k === '' || k === 'spacebar');
        const focus = await this.ask(CHECK_FOCUS);
        if (!focus) return refuse('TARGET_UNKNOWN', 'Mr Goose could not read where the focus is, so it did not press the key.');
        if (focus.submit && (enter || space)) return REFUSED(focus.submit);
        if (enter && !focus.choosing) return refuse('REFUSED_SUBMIT', 'Enter can send or launch from here, so Mr Goose does not press it. Write line breaks with arena_write or browser_type, and pick list options with browser_click.');
        return await this.call(name, args);
      }
      return refuse('TOOL_NOT_ALLOWED', `${name} is not available.`);
    } finally { await this.disarm(); }
  }
}

module.exports = { LaunchGuard, INIT_SCRIPT, ALLOWED };
