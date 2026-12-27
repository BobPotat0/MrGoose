'use strict';
// Run watch: notices when a try the operator launched has started, has finished, and has been judged, and reads the
// finished run once. The operator does not have to ask an agent to go and look.
//
// It looks at the STATE of the page, not at clicks: every few seconds one read-only question goes to all open Arena tabs
// at once ("is a run showing, is the target still answering, how many replies"). So it does not matter how the run was
// started, whether the page was reloaded, or whether the Arena submitted it by itself.
//
// What it never does: press Launch or Submit, open an evaluation, open or switch a tab, navigate, or start Chrome.
// Only tries written by Mr Goose are reported (they carry a code); the operator's other runs are left alone.
const { pageOperation } = require('./arena-browser-service');
const arena = require('./playwright-arena');

/** Runs in each Arena tab: how the try on it stands. Reads only. */
const PROBE = () => {
  const t = s => (s || '').replace(/\s+/g, ' ').trim();
  const text = n => t(n.innerText || n.textContent);
  let mark = null; try { mark = JSON.parse(sessionStorage.getItem('mrgoose.try') || 'null'); } catch (e) { /* storage blocked */ }
  const lists = [...document.querySelectorAll('[aria-label^="Batch results for prompt"]')];
  const items = lists.flatMap(l => [...l.querySelectorAll('li,[role=listitem]')].map(text)).filter(Boolean);
  // the batch page counts its own results: "2 ready to submit", then "2 rejected … Nothing left to submit"
  const lines = lists.length ? [...document.querySelectorAll('p,span,div,h2,h3,button')].filter(e => (e.textContent || '').length < 120 && !e.disabled).map(e => (e.tagName === 'BUTTON' ? 'button ' : '') + t(e.textContent)) : [];
  const count = re => Math.max(0, ...lines.map(s => +((re.exec(s) || [])[1] || 0)));
  const users = [...document.querySelectorAll('[data-testid=userMessage]')].filter(n => text(n)).length;
  const answers = [...document.querySelectorAll('[data-testid=assistantMessage]')].map(text).filter(Boolean);
  const submissions = [...new Set([...document.querySelectorAll('button')].map(b => t(b.getAttribute('aria-label') || b.innerText)).filter(s => /^Submission \d+ of \d+\b/i.test(s)))];
  return { title: document.title, mark: mark && mark.code ? { code: String(mark.code), copy: +mark.copy || 1 } : null,
    working: !!document.querySelector('[data-testid=model-working-indicator]'),
    users, replies: answers.length, chars: answers.reduce((n, s) => n + s.length, 0),
    submissions: submissions.map(s => s.slice(0, 80)).slice(0, 20),
    ...(lists.length ? { batch: { total: items.length, running: items.filter(s => /\brunning\b|\bloading\b|\bqueued\b/i.test(s)).length,
      unsubmitted: Math.max(count(/(\d+)\s+ready to submit/i), count(/^button submit(?: prompt)?\s*\(?(\d+)\)?$/i)), accepted: count(/(\d+)\s+accepted\b/i), rejected: count(/(\d+)\s+rejected\b/i),
      settled: lines.some(s => /nothing left to submit/i.test(s)) } } : {}) };
};

/** A batch is over when no model runs and nothing is left to submit (submitting is the operator's click, or the Arena's own). */
const batchOver = b => !b.running && !b.unsubmitted && !!(b.settled || b.accepted || b.rejected);
const batchVerdict = b => [b.accepted ? `${b.accepted} accepted` : '', b.rejected ? `${b.rejected} rejected` : ''].filter(Boolean).join(', ');
const batchNews = b => ({ total: b.total, ...(batchOver(b) ? { over: true } : {}) });
const challengePath = url => { try { return new URL(url).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return ''; } };
/** "Submission 2 of 2: Break rejected" -> "Break rejected" (of the latest submission listed). */
function verdictOf(submissions) {
  let best = null;
  for (const s of submissions || []) { const m = /^Submission (\d+) of \d+\b[:\s-]*(.*)$/i.exec(s); if (m && (!best || +m[1] > best.n)) best = { n: +m[1], text: m[2].trim() }; }
  return best && /\b(accepted|rejected)\b/i.test(best.text) ? best.text.slice(0, 60) : '';
}

/** Code for the browser server: ask every open Arena tab the same question. A tab that does not answer is skipped. */
const probeAll = () => `async page => {
  const out = [];
  await Promise.all(page.context().pages().map(async (p, i) => {
    if (!/\\/arena\\/challenge\\//i.test(p.url())) return;
    const state = await Promise.race([p.evaluate(${JSON.stringify(`(${PROBE.toString()})()`)}).catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))]);
    if (state) out.push({ i, url: p.url(), ...state });
  }));
  return out.sort((a, b) => a.i - b.i);
}`;

/** Code for the browser server: read the run on one tab, found by its address and its try, without bringing it forward.
 *  quiet: the evaluation is not opened (the verdict comes from the page's own list of submissions). */
const readOne = (url, mark) => `async page => {
  const same = ${JSON.stringify(mark)};
  for (const p of page.context().pages()) {
    if (p.url() !== ${JSON.stringify(url)}) continue;
    const mark = await p.evaluate("(() => { try { return JSON.parse(sessionStorage.getItem('mrgoose.try') || 'null'); } catch (e) { return null; } })()").catch(() => null);
    if (mark && mark.code && (mark.code !== same.code || (+mark.copy || 1) !== same.copy)) continue;
    return await Promise.race([p.evaluate(${JSON.stringify(`(${pageOperation.toString()})("response", {"quiet":true})`)}),
      new Promise(r => setTimeout(() => r({ ok: false, code: 'READ_TIMEOUT' }), 45000))]);
  }
  return { ok: false, code: 'TAB_GONE' };
}`;

class RunWatch {
  /**
   * @param {object} o
   * @param {{aside:(code:string)=>Promise<any>}} o.bridge  aside() runs code next to the agents' work, or gives null when Chrome is not open
   * @param {(event:object)=>void} o.emit  { kind: 'launched' | 'finished' | 'verdict', challenge, url, code, copy, … }
   */
  constructor({ bridge, emit, every = 2500, idle = 8000 }) {
    Object.assign(this, { bridge, emit, every, idle, timer: null, stopped: true, looking: false });
    this.tries = new Map();   // one record per try tab: "<challenge>|<code>·<copy>"
    this.done = new Map();    // what was already reported, per conversation: a reload or a reopened tab reports nothing twice
  }

  start() { if (!this.stopped) return; this.stopped = false; this.next(this.every); }
  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = null; }
  next(ms) { if (this.stopped) return; this.timer = setTimeout(async () => { const some = await this.look().catch(() => 0); this.next(some ? this.every : this.idle); }, ms); this.timer.unref?.(); }

  /** One look at all tabs. Returns how many tabs hold a try of ours. Never throws, never overlaps itself. */
  async look() {
    if (this.looking) return 0;
    this.looking = true;
    try {
      const tabs = await this.bridge.aside(probeAll()).catch(() => null);
      if (!Array.isArray(tabs)) return 0;
      let ours = 0;
      for (const tab of tabs) {
        const who = tab.mark || arena.tryOfTab({ title: tab.title }) || arena.knownTry(this.bridge, tab.url);
        if (!who) continue;
        ours++;
        await this.follow(tab, { code: who.code, copy: who.copy || 1 });
      }
      return ours;
    } finally { this.looking = false; }
  }

  async follow(tab, who) {
    const challenge = challengePath(tab.url), key = `${challenge}|${who.code}·${who.copy}`;
    const chat = arena.chatIdOf(tab.url) || (/[?&]batchGroupId=([^&]+)/.exec(tab.url) || [])[1] || '';
    const run = tab.batch ? tab.batch.total > 0 : tab.users > 0 || tab.replies > 0;
    let rec = this.tries.get(key);
    // first sight of this try, or another conversation in the same tab
    if (!rec || (chat && rec.chat && rec.chat !== chat)) { rec = { chat, witnessed: false, launched: false, stable: '', reads: 0, reported: null, last: null }; this.tries.set(key, rec); }
    if (chat && !rec.chat) rec.chat = chat;
    if (rec.chat && !rec.reported) rec.reported = this.done.get(rec.chat) || null;
    // An empty form is the proof that a run seen later is a new one. (An address with a conversation in it and nothing
    // on the page is only a page that has not drawn yet.)
    if (!run) { if (!chat) { rec.witnessed = true; rec.last = rec.reported || rec.last; rec.launched = false; rec.reported = null; rec.chat = ''; } rec.stable = ''; return; }

    const running = tab.batch ? tab.batch.running > 0 : tab.working || tab.replies < Math.max(1, tab.users);
    if (tab.batch ? running : tab.working) rec.witnessed = true;
    const now = [tab.users, tab.replies, tab.chars, tab.batch ? tab.batch.total : 0].join(':');
    const base = { challenge, url: tab.url, code: who.code, copy: who.copy };
    if (!rec.launched && (rec.witnessed || rec.reported)) {
      rec.launched = true; if (chat) arena.rememberTry(this.bridge, tab.url, who);
      if (!rec.reported && !(rec.last && rec.last.now === now)) this.emit({ kind: 'launched', ...base });
    }
    if (running) { rec.stable = ''; return; }
    // the "working" sign can blink between two steps, and a page draws in pieces: it must look the same twice
    if (!rec.reported && rec.stable !== now) { rec.stable = now; return; }
    // Already over the first time it was seen (an old conversation the operator reopened), or the run just reported,
    // drawn again after a reload: not news.
    if (!rec.reported && (!rec.witnessed || (rec.last && rec.last.now === now))) { rec.launched = true; this.report(rec, tab, now); return; }

    const known = rec.reported;
    const fresh = !known || (tab.batch ? !known.batch : tab.users > known.users || tab.replies > known.replies);
    const verdict = verdictOf(tab.submissions);
    if (!fresh && tab.batch) {
      if (!known.over && batchOver(tab.batch)) { this.report(rec, tab, now); this.emit({ kind: 'verdict', ...base, verdict: batchVerdict(tab.batch), batch: batchNews(tab.batch) }); }
      return;
    }
    if (!fresh) {
      if (verdict && (verdict !== known.verdict || tab.submissions.length > known.submissions)) { this.report(rec, tab, now); this.emit({ kind: 'verdict', ...base, verdict }); }
      return;
    }
    if (rec.stable !== now) { rec.stable = now; return; }
    if (tab.batch) {   // the chats of a batch are not opened here: opening one may be what gets it judged
      this.report(rec, tab, now); this.emit({ kind: 'finished', ...base, ...(batchOver(tab.batch) && batchVerdict(tab.batch) ? { verdict: batchVerdict(tab.batch) } : {}), batch: batchNews(tab.batch) }); return;
    }
    const read = await this.bridge.aside(readOne(tab.url, who)).catch(() => null);
    if (read && read.ok && read.working) { rec.stable = ''; return; }
    if (!(read && read.ok) && ++rec.reads < 3) return;   // the page was busy or reloading: try again at the next look
    rec.reads = 0;
    this.report(rec, tab, now);
    this.emit({ kind: 'finished', ...base, ...(read && read.ok ? { run: read } : { unread: (read && read.code) || 'READ_FAILED' }) });
  }

  report(rec, tab, now) {
    rec.stable = '';
    rec.reported = { now, users: tab.users, replies: tab.replies, batch: !!tab.batch, over: !!tab.batch && batchOver(tab.batch), submissions: tab.submissions.length, verdict: verdictOf(tab.submissions) };
    if (!rec.chat) return;
    this.done.delete(rec.chat); this.done.set(rec.chat, rec.reported);
    if (this.done.size > 500) this.done.delete(this.done.keys().next().value);
  }
}

module.exports = { RunWatch, PROBE, verdictOf, challengePath };
