'use strict';
// One Chrome, several chats. Only one chat drives the Arena browser at a time.
//
// A "turn" is one answer of one chat (a Claude request, or an API-mode run). The first time a turn touches Chrome it
// takes the lock and keeps it until the turn ends: with a lock per call, another chat could switch the scenario between
// this chat's arena_form and its arena_write. A second turn that needs Chrome waits in line; turns that only think,
// write or search the library never come here.
//
// Callers that are not part of a turn (an outside MCP client) take the lock for one call at a time.
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

class ChromeLock {
  constructor({ onChange = () => {} } = {}) { this.holder = null; this.queue = []; this.onChange = onChange; }

  /** Resolves once `who` ({ id, label }) holds Chrome. `fresh` is true when it was just handed over. Re-entrant. */
  acquire(who) {
    if (this.holder && this.holder.id === who.id) return Promise.resolve({ fresh: false, waited: 0 });
    if (!this.holder) { this.holder = { ...who }; this.changed(); return Promise.resolve({ fresh: true, waited: 0 }); }
    const queued = this.queue.find(w => w.who.id === who.id); if (queued) return queued.promise;
    const since = Date.now(); const entry = { who };
    entry.promise = new Promise((resolve, reject) => { entry.grant = () => resolve({ fresh: true, waited: Date.now() - since }); entry.reject = reject; });
    this.queue.push(entry); this.changed();
    return entry.promise;
  }

  /** `id` lets go of Chrome (or leaves the line); the next one in line gets it. */
  release(id) {
    const left = this.queue.filter(w => w.who.id === id);
    this.queue = this.queue.filter(w => w.who.id !== id);
    for (const w of left) w.reject(Object.assign(new Error('The turn ended while it waited for the browser.'), { code: 'TURN_ENDED' }));
    let changed = left.length > 0;
    if (this.holder && this.holder.id === id) {
      const next = this.queue.shift();
      this.holder = next ? { ...next.who } : null; changed = true;
      if (next) next.grant();
    }
    if (changed) this.changed();
  }

  state() { return { holder: this.holder ? { ...this.holder } : null, waiting: this.queue.map(w => ({ ...w.who })) }; }
  changed() { try { this.onChange(this.state()); } catch { /* a listener must not break the lock */ } }
}

class ChromeTurns {
  /** focus(challenge): brings the turn's own challenge to the front when Chrome is handed to it. */
  constructor({ onChange = () => {}, focus = async () => {} } = {}) {
    this.turns = new Map(); this.focus = focus; this.context = new AsyncLocalStorage();
    this.lock = new ChromeLock({ onChange: state => onChange(this.describe(state)) });
  }

  /** A turn starts: who it is (chat id + name) and which challenge it works on. */
  begin(id, { chat = '', label = '', challenge = null } = {}) {
    if (typeof id !== 'string' || !id) return false;
    this.turns.set(id, { id, chat: String(chat || '').slice(0, 80), label: String(label || '').slice(0, 80) || 'another chat', challenge: challenge && challenge.slug ? challenge : null, active: 0, ended: false, focusing: null });
    return true;
  }

  get(id) { const t = id && this.turns.get(id); return t && !t.ended ? t : null; }

  /** The turn is over (answered, stopped, failed). Chrome is freed as soon as the call in flight, if any, is done. */
  end(id) {
    const t = this.turns.get(id); if (!t) return;
    t.ended = true;
    if (t.active === 0) { this.turns.delete(id); this.lock.release(id); }
    else this.lock.queue.filter(w => w.who.id === id).length && this.lock.release(id);   // it was only waiting
  }

  /** Run one Chrome operation. Inside a turn the lock is kept afterwards; outside one it is given back at once. */
  async run(turnId, fallback, operation) {
    const turn = this.get(turnId);
    if (!turn) {
      const who = { id: 'call:' + randomUUID(), chat: '', label: (fallback && fallback.label) || 'another program' };
      await this.lock.acquire(who);
      try { return await operation(); } finally { this.lock.release(who.id); }
    }
    turn.active++;
    try {
      const got = await this.lock.acquire({ id: turn.id, chat: turn.chat, label: turn.label });
      if (turn.ended) throw Object.assign(new Error('The turn ended.'), { code: 'TURN_ENDED' });
      // Chrome was just handed over: it may be showing another chat's challenge
      if (got.fresh) turn.focusing = Promise.resolve().then(() => this.focus(turn.challenge)).catch(() => {});
      if (turn.focusing) await turn.focusing;
      return await this.context.run(turn, operation);
    } finally {
      turn.active--;
      if (turn.ended && turn.active === 0) { this.turns.delete(turn.id); this.lock.release(turn.id); }
    }
  }

  /** Asked from inside a running operation: was its turn stopped? The browser bridge checks this before every step,
   *  so Stop cancels a write in flight instead of letting it finish. */
  stopped() { const turn = this.context.getStore(); return !!(turn && turn.ended); }

  describe(state = this.lock.state()) {
    const pick = w => ({ turn: w.id, chat: w.chat || '', label: w.label || '' });
    return { holder: state.holder ? pick(state.holder) : null, waiting: state.waiting.map(pick) };
  }
}

/** The operations that drive the shared Chrome (env_save only writes notes to the library). */
const usesChrome = operation => /^(arena_|env_|browser_)/.test(operation) && operation !== 'env_save';

module.exports = { ChromeLock, ChromeTurns, usesChrome };
