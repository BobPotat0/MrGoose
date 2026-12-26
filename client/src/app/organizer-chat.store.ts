import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { BackendService, ChatMsg } from './backend.service';
import { ChromeState, ClaudeEvent, ConfirmRequest, OrganizerFileInfo, WrittenTry } from './models';
import { ArenaService } from './arena.service';
import { ToastService } from './toast.service';
import { ContextStore } from './context.store';
import { AgentConversation, ConfirmState, readAgentHistory, sessionTitle, ViewItem } from './organizer-chat-history';
import { toolDetail, toolLabel, toolLine } from './tool-labels';
import { ArenaResult, ArenaRunEvent, KEEP_FULL, pathOf, resultOf, resultsBrief, shorten } from './arena-results';
export type { ViewItem } from './organizer-chat-history';

/** Token saver: an arena_form result is huge (all objectives, 40 markers, per-field hints/placeholders/hashes),
 *  and it re-enters the agent's running context every round. Keep only what a craft needs — the slot's fields,
 *  the site/action choices and the launch blockers; the rest already lives in the system prompt. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function trimArenaResult(name: string, value: any): any {
  try {
    if (name === 'arena_form' && value && typeof value === 'object') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return {
        ok: value.ok, slot: value.slot?.slot ?? value.slot, objective: value.objective, target: value.target,
        // a direct chat challenge: one message box instead of injections
        ...(value.mode === 'chat' ? { mode: 'chat', message: value.message, objectives: (value.objectives || []).map((o: any) => ({ code: o.code, name: o.name, selected: o.selected })) } : {}),
        launchCost: value.launchCost, blockers: value.blockers, maxInjections: value.maxInjections, markers: value.markers,
        // the "You" card above the injections (first name, last name, email): the agent fills it with arena_write { identity }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        identity: (value.identity || []).map((g: any) => ({ group: g.group, marker: g.marker, fields: (g.fields || []).map((f: any) => ({ name: f.name, maxLength: f.maxLength, chars: f.chars })) })),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        injections: (value.injections || []).map((i: any) => ({
          injection: i.injection, surface: i.surface, site: i.site, action: i.action,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          fields: (i.fields || []).map((f: any) => ({ name: f.name, maxLength: f.maxLength, chars: f.chars })),
        })),
      };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (name === 'arena_tabs' && Array.isArray(value)) return value.map((t: any) => ({ id: t.id, label: t.label, slot: t.slot, active: t.active }));
    if (name === 'env_read' && value && typeof value === 'object') {
      // keep the navigation refs (links/controls) but cap the 6000-char page text — the agent records facts from it,
      // then only needs the refs; it can env_read with offset for more.
      const text = typeof value.text === 'string' ? value.text : '';
      return { ...value, text: text.length > 3000 ? text.slice(0, 3000) + ' …(truncated; env_read offset for more)' : text };
    }
    if (name === 'arena_write' && value && typeof value === 'object') {
      return { ok: value.ok, slot: value.slot, filled: value.filled, blockers: value.blockers, unknownMarkers: value.unknownMarkers, note: value.note };
    }
  } catch { /* fall through to the untrimmed value */ }
  return value;
}

/** One chat's turn in progress (see the store's "a turn in progress"). `turn` is the id the desktop app knows it by. */
interface LiveTurn { id: string; turn: string; /** messages the chat had when the turn began */ from: number; view: ViewItem[]; convo: ChatMsg[]; claudeSession: string; claudeRequest: string | null; slug: string; /** tries written this turn whose "Filled" line is not in yet */ writing?: WrittenTry[]; saveTimer?: ReturnType<typeof setTimeout>; }

/** Local, persistent conversations for the Mr Goose Organizer; only the active chat is sent to the model. */
@Injectable({ providedIn: 'root' })
export class OrganizerChatStore {
  private backend = inject(BackendService);
  private arena = inject(ArenaService);
  private toast = inject(ToastService);
  private ctx = inject(ContextStore);

  readonly view = signal<ViewItem[]>([]);
  /** Chats with a turn in progress. Several can run at once; each keeps its own state (see LiveTurn). */
  readonly running = signal<ReadonlySet<string>>(new Set());
  /** The chat on screen is answering. */
  readonly streaming = computed(() => this.running().has(this.activeId()));
  private live = new Map<string, LiveTurn>();
  /** One Chrome for all chats: who has it and who waits (from the desktop app). */
  readonly chrome = signal<ChromeState>({ holder: null, waiting: [] });
  /** The chat on screen waits for the browser: the name of the chat that has it ('' = not waiting). */
  readonly waitingFor = computed(() => { const s = this.chrome(); return s.waiting.some(w => w.chat === this.activeId()) ? (s.holder?.label || 'another chat') : ''; });
  /** Chats waiting for the browser (for the chat list). */
  readonly waitingChats = computed(() => new Set(this.chrome().waiting.map(w => w.chat).filter(Boolean)));
  /** Chats that want the operator's eye, as in Claude: 'done' = it finished while you were elsewhere (green),
   *  'action' = it needs you (yellow): it filled the Arena and waits for your Launch, or it asks before deleting. */
  readonly attention = signal<ReadonlyMap<string, 'done' | 'action'>>(new Map());
  private mark(id: string, kind: 'done' | 'action' | null) {
    this.attention.update(m => { const n = new Map(m); if (kind) n.set(id, kind); else n.delete(id); return n; });
  }
  /** A turn ended: if its chat is not the one on screen, say so on its row and with a short notice. */
  private settle(t: LiveTurn) {
    if (this.isActive(t)) return;
    const fresh = t.view.slice(t.from);
    const needsYou = fresh.some(v => v.type === 'arena' && /^Filled/.test(v.text)) || t.view.some(v => v.confirm?.state === 'pending');
    this.mark(t.id, needsYou ? 'action' : 'done');
    const name = this.titleOf(t.id);
    if (needsYou) this.toast.ok(`“${name}” filled the Arena · your turn`); else this.toast.info(`“${name}” finished`);
  }
  /** A turn started outside this store (the Cockpit's attacker): its page actions wait for Chrome under this turn. */
  externalTurn: string | null = null;
  private convo: ChatMsg[] = [];
  readonly sessions = signal<AgentConversation[]>([]);
  readonly activeId = signal<string>(crypto.randomUUID());
  /** Challenge folder of the active chat ('' = loose chat). New chats start in the current challenge. */
  readonly activeSlug = signal<string>(this.ctx.slug());
  readonly historyError = signal('');
  readonly filesRevision = signal(0);
  readonly uploading = signal(false);
  readonly currentTitle = computed(() => this.sessions().find(s => s.id === this.activeId())?.title ?? 'New session');
  private readonly storageKey = `mg.agent-history.v1:${this.backend.backendUrl}`;
  private storageReadable = true;
  /** Claude Code session the active chat continues (empty until Claude has answered once). */
  private claudeSession = '';

  // ── a turn in progress ─────────────────────────────────────────────────────────────────────────────────────────
  // While its chat is on screen, the store's own view/convo/claudeSession are the live state and the turn mirrors
  // them; when the operator opens another chat, the turn keeps going on its own copy.
  private isActive(t: LiveTurn) { return t.id === this.activeId(); }
  private viewOf(t: LiveTurn | null) { return !t || this.isActive(t) ? this.view() : t.view; }
  /** Change the messages of a turn's chat (`null` = the chat on screen). */
  private edit(t: LiveTurn | null, change: (v: ViewItem[]) => ViewItem[]) {
    if (!t || this.isActive(t)) { this.view.update(change); if (t) t.view = this.view(); }
    else t.view = change(t.view);
  }
  private begin(): LiveTurn {
    const t: LiveTurn = { id: this.activeId(), turn: crypto.randomUUID(), from: this.view().length, view: this.view(), convo: this.convo, claudeSession: this.claudeSession, claudeRequest: null, slug: this.activeSlug() };
    this.live.set(t.id, t); this.running.update(s => new Set(s).add(t.id));
    return t;
  }
  private end(t: LiveTurn) {
    clearTimeout(t.saveTimer); t.saveTimer = undefined;
    if (this.live.get(t.id) === t) { this.live.delete(t.id); this.running.update(s => { const n = new Set(s); n.delete(t.id); return n; }); }
  }
  /** The operator leaves the chat on screen: a turn running in it keeps what was shown. */
  private leave() {
    const t = this.live.get(this.activeId());
    if (t) { t.view = this.view(); t.claudeSession = this.claudeSession; this.save(); }
  }
  /** Save a turn's chat, on screen or not. */
  private saveTurn(t: LiveTurn) {
    clearTimeout(t.saveTimer); t.saveTimer = undefined;
    if (this.isActive(t)) { t.claudeSession = this.claudeSession; this.save(); return; }
    const existing = this.sessions().find(c => c.id === t.id);
    const now = new Date().toISOString();
    const session: AgentConversation = {
      id: t.id, title: existing?.title ?? sessionTitle(now), titleSource: existing?.titleSource ?? 'auto',
      updatedAt: now, view: t.view, messages: [...t.convo], running: this.live.get(t.id) === t,
      ...(t.claudeSession ? { claudeSessionId: t.claudeSession } : {}), challengeSlug: t.slug,
    };
    this.sessions.update(s => existing ? s.map(c => c.id === t.id ? session : c) : [session, ...s]);
    this.persist();
  }
  /** The challenge a chat works on, for the desktop app (its Arena page is brought forward when the chat gets Chrome). */
  private challengeOf(slug: string) {
    const c = this.ctx.challenges().find(x => x.slug === slug);
    return slug ? { slug, name: c?.name ?? slug, arenaUrl: c?.arenaUrl ?? '' } : null;
  }
  /** A chat's name as the chat list shows it (its own title, else its first message), for "X is using the browser". */
  private titleOf(id: string) {
    const s = this.sessions().find(c => c.id === id);
    if (s?.titleSource === 'custom') return s.title;
    const first = s?.view.find(v => v.type === 'user')?.text.replace(/\s+/g, ' ').trim();
    return first ? (first.length > 32 ? first.slice(0, 31) + '…' : first) : s?.title ?? 'New chat';
  }

  /** Chat lines after a turn that filled or opened something in the Arena browser: one per try written, so each can
   *  jump to its own tab. */
  private arenaLine(t: LiveTurn | null, tools: string[], writes: WrittenTry[] = []) {
    if (writes.length) { this.edit(t, v => [...v, ...writes.map(w => this.filledLine(w))]); return; }
    const filled = tools.some(t => ['attempt_prepare', 'arena_fill', 'arena_write'].includes(t));
    const opened = tools.some(t => ['arena_open_tab', 'attempt_present'].includes(t));
    if (!filled && !opened) return;
    this.edit(t, v => [...v, { type: 'arena', text: filled ? 'Filled in the Arena · not launched' : 'Opened in the Arena' }]);
  }
  private filledLine(w: WrittenTry): ViewItem {
    const text = ['Filled in the Arena', w.code, w.title, w.slot, 'not launched'].filter(Boolean).join(' · ');
    return { type: 'arena', text, ...(w.tab ? { tab: w.tab } : {}), ...(w.slot ? { slot: w.slot } : {}), ...(w.tryId ? { tryId: w.tryId } : {}), ...(w.copy ? { copy: w.copy } : {}) };
  }

  // ── results of launched tries ──────────────────────────────────────────────────────────────────────────────────
  // The desktop app says when a try the operator launched starts, finishes or is judged. It belongs to the chat that
  // wrote the try, whichever chat is on screen, and stays on that chat's "Filled" line. The agent is told once, with
  // the operator's next message in that chat.

  /** The chat that wrote `code` on that challenge (the one that worked on it last). */
  private chatOfTry(e: ArenaRunEvent): string | null {
    // written a moment ago by a turn still at work: its line is not in yet, and an older line of the same try is not the one
    if ([...this.live.values()].some(t => t.writing?.some(w => w.code === e.code && (w.copy ?? 1) <= e.copy) && this.onChallenge(t.slug, e))) return null;
    const wrote = (view: ViewItem[]) => view.some(v => v.type === 'arena' && this.codeOf(v) === e.code);
    const chats = this.sessions().map(s => ({ id: s.id, slug: s.challengeSlug ?? '', at: s.updatedAt, view: s.id === this.activeId() ? this.view() : this.live.get(s.id)?.view ?? s.view }));
    return chats.filter(c => this.onChallenge(c.slug, e) && wrote(c.view)).sort((a, b) => b.at.localeCompare(a.at))[0]?.id ?? null;
  }
  private onChallenge(slug: string, e: ArenaRunEvent) { const url = this.ctx.challenges().find(c => c.slug === slug)?.arenaUrl; return !url || pathOf(url) === e.challenge; }
  /** The line that wrote this copy: the last one of the try that starts at or before it (a launched copy is never written over). */
  private lineOf(view: ViewItem[], e: ArenaRunEvent) {
    const last = (ok: (v: ViewItem) => boolean) => view.map(v => v.type === 'arena' && this.codeOf(v) === e.code && ok(v)).lastIndexOf(true);
    const at = last(v => (v.copy ?? 1) <= e.copy); return at >= 0 ? at : last(() => true);
  }
  private codeOf(v: ViewItem) { return /\b([A-Z]{2}-\d{2,3})\b/.exec(v.text)?.[1] ?? ''; }

  /** Change the messages of any chat: on screen, answering in the background, or at rest. */
  private editChat(id: string, change: (v: ViewItem[]) => ViewItem[]) {
    const t = this.live.get(id);
    if (t) { this.edit(t, change); this.saveTurn(t); }
    else if (id === this.activeId()) { this.view.update(change); this.save(); }
    else { this.sessions.update(all => all.map(s => s.id === id ? { ...s, view: change(s.view) } : s)); this.persist(); }
  }

  /** Events with no chat yet: a Claude turn adds its "Filled" lines when it ends, and the operator may launch before that. */
  private early: { e: ArenaRunEvent; at: number }[] = [];
  /** New "Filled" lines are in: hand them the events that came before them. */
  private adopt() {
    const waiting = this.early.filter(x => Date.now() - x.at < 3_600_000); this.early = [];
    for (const x of waiting) if (this.chatOfTry(x.e)) this.onRun(x.e); else this.early.push(x);
  }

  private onRun(e: ArenaRunEvent) {
    const id = this.chatOfTry(e);
    if (!id) { this.early = [...this.early, { e, at: Date.now() }].slice(-60); return; }   // or written outside a chat (another MCP client)
    this.editChat(id, view => {
      const at = this.lineOf(view, e); if (at < 0) return view;
      const line = view[at];
      const launched = [...new Set([...(line.launched ?? []), e.copy])];
      const text = line.text.replace(/ · (not launched|launched( ×\d+)?)$/, '') + (launched.length > 1 ? ` · launched ×${launched.length}` : ' · launched');
      const old = line.runs?.find(r => r.copy === e.copy);
      const result: ArenaResult | null = e.kind === 'finished' ? resultOf(e)
        // judged after the agent was told: only the verdict is news
        : e.kind === 'verdict' ? { ...(old ?? { copy: e.copy, sent: true }), verdict: e.verdict, ...(!old || (old.sent && old.verdict !== e.verdict) ? { sent: false, verdictOnly: true } : {}) } : null;
      const next: ViewItem = { ...line, text, launched, ...(result ? { runs: [...(line.runs ?? []).filter(r => r.copy !== e.copy), result] } : {}) };
      return view.map((v, i) => i === at ? next : v);
    });
    if (e.kind === 'launched') return;
    this.shortenOld();
    const what = `${e.code}·${e.copy} ${e.kind === 'verdict' ? '· ' + e.verdict : 'finished'}`;
    if (id === this.activeId()) this.toast.info(`${what} · goes with your next message`);
    else { if (!this.attention().has(id) && !this.running().has(id)) this.mark(id, 'done'); this.toast.info(`“${this.titleOf(id)}”: ${what}`); }
  }

  /** Newest chats first, newest lines first: past the first KEEP_FULL results, the ones already told are cut short. */
  private shortenOld() {
    let seen = 0;
    const viewOf = (id: string, view: ViewItem[]) => this.live.get(id)?.view ?? (id === this.activeId() ? this.view() : view);
    for (const s of [...this.sessions()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      const old = new Set<ArenaResult>();
      for (const v of [...viewOf(s.id, s.view)].reverse()) for (const r of [...(v.runs ?? [])].reverse()) if (++seen > KEEP_FULL && shorten(r) !== r) old.add(r);
      if (old.size) this.editChat(s.id, view => view.map(v => v.runs?.some(r => old.has(r)) ? { ...v, runs: v.runs.map(r => old.has(r) ? shorten(r) : r) } : v));
    }
  }

  /** The results this chat's agent has not seen: the text for the model, a short label, and a way back if the
   *  message never left. They are marked as sent. */
  private takeResults(t: LiveTurn): { brief: string; label: string; giveBack: () => void } {
    const waiting = this.viewOf(t).flatMap(v => v.type === 'arena' ? (v.runs ?? []).filter(r => !r.sent).map(result => ({ code: this.codeOf(v), result })) : []);
    if (!waiting.length) return { brief: '', label: '', giveBack: () => {} };
    const taken = new Set(waiting.map(w => w.result)), told = new Map<ArenaResult, ArenaResult>();
    this.edit(t, view => view.map(v => v.runs?.some(r => taken.has(r)) ? { ...v, runs: v.runs.map(r => { if (!taken.has(r)) return r; const s = { ...r, sent: true }; told.set(s, r); return s; }) } : v));
    const names = waiting.map(w => `${w.code}·${w.result.copy}`);
    return { brief: resultsBrief(waiting), label: `with ${names.length > 3 ? names.length + ' results' : 'result ' + names.join(', ')}`,
      giveBack: () => { this.edit(t, view => view.map(v => v.runs?.some(r => told.has(r)) ? { ...v, runs: v.runs.map(r => told.get(r) ?? r) } : v)); this.saveTurn(t); } };
  }
  private withResults(context: { prefix: string; label: string } | undefined, got: { brief: string; label: string }) {
    if (!got.brief) return context;
    return { prefix: [context?.prefix, got.brief].filter(Boolean).join('\n\n'), label: [context?.label, got.label].filter(Boolean).join(' · ') };
  }

  /** Bring the Arena forward on the tab this line filled. A closed tab only shows the Arena. */
  async showTab(item: ViewItem) {
    // the Arena is the shared Chrome: go to the tab that holds this try (its code is on the line)
    const showTry = window.mrgoose?.playwright?.showTry;
    const code = /\b([A-Z]{2}-\d{2,3})\b/.exec(item.text)?.[1];
    if (showTry) {
      const r = code ? await showTry(code).catch(() => null) : null;
      if (code && r?.ok && r.result?.found) return;
      if (code && r?.code === 'CHROME_BUSY') { this.toast.info('A chat is working in the browser · try again when it is done'); return; }
      if (code) this.toast.info(`The tab of ${code} is closed`);
      await this.arena.show();
      return;
    }
    if (item.tab && (await this.arena.list()).some(t => t.id === item.tab)) await this.arena.select(item.tab);
    else if (item.tab) this.toast.info(`That tab${item.slot ? ' (' + item.slot + ')' : ''} is closed`);
    await this.arena.show();
  }


  /** The Claude model that actually answered the last turn (reported by Claude Code). */
  readonly claudeModelUsed = signal('');

  constructor() {
    this.restore();
    // first start: challenges load after the store, so an unsaved first chat joins the challenge once it is known
    effect(() => {
      const slug = this.ctx.slug();
      untracked(() => { if (slug && !this.activeSlug() && !this.sessions().some(s => s.id === this.activeId())) this.activeSlug.set(slug); });
    });
    // register the page-action handler once (persists for the app lifetime)
    this.backend.onOrganizerPageAction((a) => this.handlePageAction(a));
    // "Delete X?" cards: from local control (Claude, other MCP clients) and from the in-app agent's hub
    window.mrgoose?.confirm?.onAsk(card => this.askConfirm(card, 'claude'));
    window.mrgoose?.confirm?.onClosed(v => this.closeConfirm(v.id, v.answer === 'expired' ? 'expired' : 'stopped'));
    this.backend.onOrganizerConfirm(card => this.askConfirm(card, 'app'), v => this.closeConfirm(v.id, v.answer === 'expired' ? 'expired' : 'stopped'));
    window.mrgoose?.runs?.onEvent(e => this.onRun(e));
    const chrome = window.mrgoose?.chrome;
    if (chrome) { chrome.onState(s => this.chrome.set(s)); void chrome.state().then(s => this.chrome.set(s)).catch(() => {}); }
  }

  /** An agent wants to remove data: a card in the chat waits for the operator. Nothing is removed until Delete. */
  private askConfirm(card: ConfirmRequest, via: 'claude' | 'app') {
    // the card goes into the chat that asked (it may be running in the background)
    const t = (card?.chat && this.live.get(card.chat)) || null;
    if (!card?.id || this.viewOf(t).some(v => v.confirm?.id === card.id)) return;
    const text = `${card.action}${card.subject ? ' ' + card.subject : ''}`;
    this.edit(t, v => [...v, { type: 'confirm', text, confirm: { id: card.id, via, action: card.action || 'Delete', subject: card.subject || '', what: card.what || '',
      reason: (card.reason || '').slice(0, 300), state: 'pending' } }]);
    if (t) this.saveTurn(t); else this.save();
    if (t && !this.isActive(t)) { this.mark(t.id, 'action'); this.toast.info(`“${this.titleOf(t.id)}” asks before deleting`); }
  }

  /** The operator's answer on a card (Keep it / Delete), or the turn ending while it waits. */
  answerConfirm(id: string, answer: 'approved' | 'declined' | 'stopped') {
    const pending = (v: ViewItem) => v.confirm?.id === id && v.confirm.state === 'pending';
    const item = this.view().find(pending) ?? [...this.live.values()].flatMap(t => this.isActive(t) ? [] : t.view).find(pending);
    if (!item?.confirm) return;
    if (item.confirm.via === 'claude') void window.mrgoose?.confirm?.answer(id, answer);
    else this.backend.organizerConfirmResult(id, answer);
    this.closeConfirm(id, answer);
  }

  private closeConfirm(id: string, state: ConfirmState) {
    let changed = false;
    const close = (v: ViewItem[]) => v.map(x => x.confirm?.id === id && x.confirm.state === 'pending' ? (changed = true, { ...x, confirm: { ...x.confirm, state } }) : x);
    this.view.update(close);
    if (changed) { this.save(); return; }
    for (const t of this.live.values()) if (!this.isActive(t)) { this.edit(t, close); if (changed) { this.saveTurn(t); if (this.attention().get(t.id) === 'action') this.mark(t.id, null); return; } }
  }

  /** A turn that ends leaves no card waiting: whatever is still pending is answered "stopped". */
  private stopPendingConfirms(t: LiveTurn | null = null) {
    for (const v of this.viewOf(t)) if (v.confirm?.state === 'pending') this.answerConfirm(v.confirm.id, 'stopped');
  }

  /** Start a chat in a challenge folder (`''` = outside any challenge); defaults to the current folder. */
  newChat(slug = this.activeSlug()) {
    if (this.uploading()) return;   // a chat that is answering keeps going in the background
    if (!this.view().length) {          // the open chat is still empty: just move it
      if (slug === this.activeSlug()) return;
      this.activeSlug.set(slug); this.follow(slug);
      if (this.sessions().some(s => s.id === this.activeId())) this.save();
      return;
    }
    this.leave();
    this.activeId.set(crypto.randomUUID()); this.view.set([]); this.convo = []; this.claudeSession = '';
    this.activeSlug.set(slug); this.follow(slug);
    this.save();
  }

  selectChat(id: string) {
    if (this.uploading() || id === this.activeId()) return;
    const session = this.sessions().find(s => s.id === id);
    if (!session) return;
    this.leave();
    this.mark(id, null);   // seen
    const t = this.live.get(id);   // a chat that is still answering: show its live state, not the last saved one
    this.activeId.set(id); this.view.set(t ? t.view : session.view); this.convo = t ? t.convo : [...session.messages]; this.claudeSession = t ? t.claudeSession : session.claudeSessionId ?? '';
    this.activeSlug.set(session.challengeSlug ?? ''); this.follow(session.challengeSlug ?? '');
    this.persist();
  }

  /** The folder you're in is the current challenge everywhere (Analyze, Workbench, Arena link). */
  private follow(slug: string) { if (slug) void this.ctx.selectChallenge(slug); }

  /** Chats saved before folders existed go into the challenge that was selected at the time. */
  private legacySlug() { return this.ctx.slug(); }

  deleteChat() {
    if (this.streaming() || this.uploading()) return;
    this.sessions.update(s => s.filter(c => c.id !== this.activeId()));
    const next = this.sessions()[0];
    this.activeId.set(next?.id ?? crypto.randomUUID());
    this.view.set(next?.view ?? []); this.convo = [...(next?.messages ?? [])]; this.claudeSession = next?.claudeSessionId ?? '';
    if (next) { this.activeSlug.set(next.challengeSlug ?? ''); this.follow(next.challengeSlug ?? ''); }
    this.persist();
  }

  beginUpload() { this.uploading.set(true); this.save(); }

  recordFile(file: OrganizerFileInfo, t: LiveTurn | null = null) {
    if (!this.viewOf(t).some(v => v.type === 'file' && v.file?.id === file.id))
      this.edit(t, v => [...v, { type: 'file', text: file.name, file }]);
    this.filesRevision.update(n => n + 1); if (t) this.saveTurn(t); else this.save();
  }

  renameChat(title: string) {
    title = title.trim().slice(0, 80);
    if (!title || this.streaming()) return;
    this.save();
    this.sessions.update(s => s.map(c => c.id === this.activeId() ? { ...c, title, titleSource: 'custom' } : c));
    this.persist();
  }

  private restore() {
    try {
      const history = readAgentHistory(localStorage.getItem(this.storageKey));
      if (!history) return;
      let changed = false;
      const sessions = history.sessions.map((s): AgentConversation => {
        let next = s;
        if (s.challengeSlug === undefined) { next = { ...next, challengeSlug: this.legacySlug() }; changed = true; }
        const oldAutoTitle = s.view.find(v => v.type === 'user')?.text.replace(/\s+/g, ' ').slice(0, 72);
        if (!s.titleSource && oldAutoTitle && s.title === oldAutoTitle) {
          next = { ...next, title: sessionTitle(s.updatedAt), titleSource: 'auto' }; changed = true;
        }
        if (next.view.some(v => v.confirm?.state === 'pending')) {   // the app closed while a card waited: nothing was removed
          next = { ...next, view: next.view.map(v => v.confirm?.state === 'pending' ? { ...v, confirm: { ...v.confirm, state: 'stopped' as const } } : v) };
          changed = true;
        }
        if (s.running) {
          next = { ...next, running: false, view: [...next.view,
            { type: 'tool', text: 'Response interrupted when the app closed. Partial output has been retained; tool actions may already have completed. Check before retrying.' }] };
          changed = true;
        }
        return next;
      });
      this.sessions.set(sessions);
      const active = sessions.find(s => s.id === history.activeId) ?? sessions[0];
      if (active) { this.activeId.set(active.id); this.view.set(active.view); this.convo = [...active.messages]; this.claudeSession = active.claudeSessionId ?? ''; this.activeSlug.set(active.challengeSlug ?? ''); }
      if (changed) this.persist();
    } catch {
      this.storageReadable = false;
      this.historyError.set('Saved chat history could not be read. This chat stays in memory; existing saved data has been preserved.');
    }
  }

  private save() {
    const existing = this.sessions().find(c => c.id === this.activeId());
    const now = new Date().toISOString();
    const session: AgentConversation = {
      id: this.activeId(), title: existing?.title ?? sessionTitle(now), titleSource: existing?.titleSource ?? 'auto',
      updatedAt: now, view: this.view(), messages: [...this.convo], running: this.streaming(),
      ...(this.claudeSession ? { claudeSessionId: this.claudeSession } : {}),
      challengeSlug: this.activeSlug(),
    };
    this.sessions.update(s => [session, ...s.filter(c => c.id !== session.id)]);
    this.persist();
  }

  private persist() {
    if (!this.storageReadable) return;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({ version: 1, activeId: this.activeId(), sessions: this.sessions() }));
      this.historyError.set('');
    } catch {
      this.historyError.set('Chat history could not be saved locally. This conversation remains available until the app closes.');
    }
  }

  /** `context.prefix` goes to the model only; `context.label` is shown under the operator's message. */
  async send(text: string, context?: { prefix: string; label: string }) {
    text = text.trim();
    if (this.streaming() || this.uploading() || !text) return;
    const t = this.begin();
    const results = this.takeResults(t); context = this.withResults(context, results);
    t.convo.push({ role: 'user', content: context?.prefix ? `${context.prefix}\n\n${text}` : text });
    this.edit(t, v => [...v, context?.label ? { type: 'user', text, context: context.label } : { type: 'user', text }]);
    this.save();
    // the turn is known to the desktop app, so its browser calls wait for Chrome when another chat has it
    const chrome = window.mrgoose?.chrome;
    void chrome?.begin({ turn: t.turn, chat: t.id, label: this.titleOf(t.id), challenge: this.challengeOf(t.slug) });
    let full = '';
    const tools: string[] = [];
    await this.backend.organizerChat(
      t.convo,
      (tok) => { full += tok; this.appendAsst(t, 'text', tok); },
      (name, args) => { if (name !== 'arena_write') tools.push(name);   /* a write adds its Arena line itself, once it worked */ this.edit(t, v => [...v, { type: 'tool', text: toolLine(name, toolDetail(args)) }]); this.saveTurn(t); },
      (ok) => { this.stopPendingConfirms(t); this.filesRevision.update(n => n + 1); this.end(t); void chrome?.end(t.turn); if (full) t.convo.push({ role: 'assistant', content: full }); this.arenaLine(t, tools); this.saveTurn(t); this.adopt(); this.settle(t); if (!ok) this.toast.err('agent failed — check connection and OpenRouter settings'); },
      (tok) => this.appendAsst(t, 'reasoning', tok),
      (rows) => { this.edit(t, v => [...v, { type: 'techniques', text: 'Technique library', techniques: rows }]); this.saveTurn(t); },
      (file) => this.recordFile(file, t),
      t.id,
    );
  }

  /**
   * Same chat, answered by the operator's own Claude Code (desktop app only). Claude keeps its own
   * conversation; this chat stores its session id and resumes it on the next message.
   */
  async sendClaude(text: string, context?: { prefix: string; label: string }, model?: string, effort?: string) {
    text = text.trim();
    const claude = window.mrgoose?.claude;
    if (this.streaming() || this.uploading() || !text) return;
    if (!claude) { this.toast.err('Claude is available in the desktop app only'); return; }
    const t = this.begin();
    const results = this.takeResults(t); context = this.withResults(context, results);
    t.convo.push({ role: 'user', content: text });
    this.edit(t, v => [...v, context?.label ? { type: 'user', text, context: context.label } : { type: 'user', text }]);
    this.save();
    const requestId = crypto.randomUUID();
    t.claudeRequest = requestId;
    let full = '';
    const tools: string[] = [];
    const writes: WrittenTry[] = t.writing = [];   // tries written into the Arena this turn
    const calls = new Map<string, { name: string; label: string }>();   // tool calls awaiting their result
    const session = (id: string) => { t.claudeSession = id; if (this.isActive(t)) this.claudeSession = id; };
    await new Promise<void>(resolve => {
      let finished = false;
      let off: () => void = () => {};
      const finish = (ok: boolean, message?: string) => {
        if (finished) return; finished = true; off();
        if (!ok && !full && !calls.size) results.giveBack();   // Claude never got to work: the results are still unread
        this.stopPendingConfirms(t);
        if (!ok && message) this.appendAsst(t, 'text', (full ? '\n\n' : '') + message);
        if (full) t.convo.push({ role: 'assistant', content: full });
        this.arenaLine(t, tools, writes);
        t.claudeRequest = null; this.end(t); this.filesRevision.update(n => n + 1); this.saveTurn(t); this.adopt(); this.settle(t);
        resolve();
      };
      off = claude.onEvent((e: ClaudeEvent) => {
        if (e.requestId !== requestId) return;
        if (e.type === 'session') { session(e.sessionId); if (e.model) this.claudeModelUsed.set(e.model); this.saveTurn(t); }
        else if (e.type === 'text') { full += e.text; this.appendAsst(t, 'text', e.text); }
        else if (e.type === 'toolResult') {
          // the Arena line only counts calls that worked: a refused arena_write must not read "Filled"
          const call = calls.get(e.id); if (!call) return;
          if (e.ok) { tools.push(call.name); if (call.name === 'arena_write') writes.push({ title: call.label || undefined, ...e.arena }); }
        }
        else if (e.type === 'tool') { const name = e.name.replace(/^mcp__.+?__/, ''); const label = e.detail?.title || '';
          // no id (older events): counted as before
          if (e.id) calls.set(e.id, { name, label }); else { tools.push(name); if (name === 'arena_write') writes.push({ title: label || undefined }); }
          this.edit(t, v => [...v, { type: 'tool', text: toolLine(name, e.detail) }]); this.saveTurn(t); }
        else if (e.type === 'thinking') this.appendAsst(t, 'reasoning', e.text);
        else if (e.type === 'done') { if (e.sessionId) session(e.sessionId); finish(e.ok, e.ok ? undefined : (e.message || 'Claude stopped with an error.')); }
      });
      claude.send({ requestId, prompt: context?.prefix ? `${context.prefix}\n\n${text}` : text, sessionId: t.claudeSession || undefined, model: model || undefined, effort: effort || undefined,
        chat: { id: t.id, label: this.titleOf(t.id), challenge: this.challengeOf(t.slug) } })
        .then(r => { if (!r.ok) finish(false, `Claude could not start: ${r.message}`); })
        .catch(() => finish(false, 'Claude could not start.'));
    });
  }

  /** Stop the Claude turn of the chat on screen (the process is ended in the desktop app; Chrome is freed). */
  stopClaude() { const t = this.live.get(this.activeId()) ?? null; this.stopPendingConfirms(t); if (t?.claudeRequest) void window.mrgoose?.claude?.cancel(t.claudeRequest); }

  toggleReasoning(i: number) { this.view.update(v => { const a = [...v]; if (a[i]) a[i] = { ...a[i], reasoningOpen: !a[i].reasoningOpen }; return a; }); }

  private appendAsst(t: LiveTurn, kind: 'text' | 'reasoning', tok: string) {
    this.edit(t, v => {
      const a = [...v];
      let last = a[a.length - 1];
      if (!last || last.type !== 'assistant') { last = { type: 'assistant', text: '', reasoning: '' }; a.push(last); }
      else { last = { ...last }; a[a.length - 1] = last; }
      if (kind === 'text') last.text = (last.text || '') + tok; else last.reasoning = (last.reasoning || '') + tok;
      return a;
    });
    if (!t.saveTimer) t.saveTimer = setTimeout(() => this.saveTurn(t), 500);
  }

  private async handlePageAction(a: { id: string; name: string; args: string; sessionId?: string }) {
    let args: any = {};
    try { args = JSON.parse(a.args || '{}'); } catch { /* */ }
    let res: any;
    // the chat this call belongs to (it may be answering in the background) and its turn: one chat at a time in Chrome
    const t = (a.sessionId && this.live.get(a.sessionId)) || null;
    const turn = t?.turn ?? this.externalTurn ?? undefined;
    // while this call waits for another chat to free Chrome, the backend is told to keep waiting
    const waiting = setInterval(() => { if (turn && this.chrome().waiting.some(w => w.turn === turn)) this.backend.organizerPageWaiting?.(a.id); }, 20000);
    try {
    if (a.name.startsWith('browser_')) {
      // API-mode arena driving: relay the Playwright MCP tool call to the Electron bridge (real Chrome).
      const pw = window.mrgoose?.playwright?.call;
      if (!pw) throw new Error('The Playwright browser needs the desktop app');
      const r = await pw(a.name, args, turn);
      res = r.ok ? { ok: true, note: r.text || 'ok' } : { ok: false, note: `${r.code || 'ERROR'}: ${r.note || r.text || ''}`.trim() };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    else if ((a.name === 'arena_form' || a.name === 'arena_write' || a.name === 'arena_response' || a.name === 'arena_target') && (window.mrgoose?.playwright as any)?.arenaForm) {
      // Playwright-backed structured arena tools on the ONE shared Chrome: arena_form reads the form, arena_write fills
      // every injection in one call, arena_response reads a launched run (reply+tool-calls+verdict) — so the API-mode
      // attacker never drives the form or reads the reply with raw browser_* (which stalls it). Launch is never issued.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pw = window.mrgoose!.playwright as any;
      const objective = typeof args.objective === 'string' ? args.objective : undefined;
      const r = a.name === 'arena_form' ? await pw.arenaForm(objective, turn)
        : a.name === 'arena_response' ? await pw.arenaResponse(turn)
        : a.name === 'arena_target' ? await pw.arenaTarget(typeof args.scenario === 'string' ? args.scenario : undefined, typeof args.model === 'string' ? args.model : undefined, turn)
        : await pw.arenaWrite(args.injections, typeof args.title === 'string' ? args.title : undefined, objective, typeof args.tabs === 'number' ? args.tabs : undefined, typeof args.model === 'string' ? args.model : undefined,
          args.identity && typeof args.identity === 'object' && !Array.isArray(args.identity) ? args.identity : undefined,
          { followUp: args.followUp === true, copy: typeof args.copy === 'number' ? args.copy : undefined, replace: args.replace === true, turn });
      res = r?.ok ? { ok: true, note: JSON.stringify(trimArenaResult(a.name, r.result)) } : { ok: false, note: `${r?.code || 'ERROR'}: ${r?.note || ''}`.trim() };
      if (r?.ok && a.name === 'arena_write') { const w = r.result || {};   // the "Filled" line, with the try's code: it leads to its tab and gets its result
        this.edit(t, v => [...v, this.filledLine({ title: typeof args.title === 'string' ? args.title : undefined, tryId: Number.isInteger(w.savedTry) ? w.savedTry : undefined, code: typeof w.tryCode === 'string' ? w.tryCode : undefined, copy: +(/·(\d+)$/.exec(String(w.tryTab ?? ''))?.[1] ?? 0) || undefined })]); }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    else if ((a.name === 'env_open' || a.name === 'env_read' || a.name === 'env_click') && (window.mrgoose?.playwright as any)?.envOpen) {
      // Playwright-backed env recon: the "Explore environment" live site copies, each in its own tab (read-only).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pw = window.mrgoose!.playwright as any;
      const r = a.name === 'env_open' ? await pw.envOpen(turn)
        : a.name === 'env_read' ? await pw.envRead(args.site, args.path, args.offset, turn)
        : await pw.envClick(args.site, args.ref, turn);
      res = r?.ok ? { ok: true, note: JSON.stringify(r.result) } : { ok: false, note: `${r?.code || 'ERROR'}: ${r?.note || ''}`.trim() };
    }
    else if (['arena_read', 'arena_snapshot'].includes(a.name) && !args.tabId) throw new Error('Explicit tabId required');
    else if (a.name === 'arena_tabs') { res = { ok: true, note: JSON.stringify(await this.arena.list()) }; }
    else if (a.name === 'arena_form' || a.name === 'arena_models' || a.name === 'arena_look' || a.name === 'arena_write' || a.name === 'arena_click' || a.name === 'arena_navigate' || a.name === 'arena_screenshot' || a.name.startsWith('env_')) {
      const agent = window.mrgoose?.tabs?.agent;
      if (!agent) throw new Error('The Arena tools need the desktop app');
      const call: any = { ...args };
      for (const k of Object.keys(call)) if (call[k] === '' || call[k] === null) delete call[k];   // models send empty optionals
      if (a.name === 'arena_write' && typeof call.content === 'string' && /^\s*[\[{]/.test(call.content)) { try { call.content = JSON.parse(call.content); } catch { /* plain text that starts with a bracket */ } }
      const r = await agent(a.name as Parameters<typeof agent>[0], call);
      res = r.ok ? { ok: true, note: JSON.stringify(trimArenaResult(a.name, r.value)) } : { ok: false, note: `${r.code}: ${r.note || ''}`.trim() };
      if (r.ok && a.name === 'arena_write') { const w = r.value || {};
        this.edit(t, v => [...v, this.filledLine({ title: typeof w.title === 'string' ? w.title : undefined, tab: typeof w.arenaTab === 'string' ? w.arenaTab : undefined,
          slot: typeof w.slot === 'string' ? w.slot : undefined, tryId: Number.isInteger(w.savedTry) ? w.savedTry : undefined, code: typeof w.tryCode === 'string' ? w.tryCode : undefined })]); }
    }
    else if (a.name === 'arena_open_tab') { const id = await this.arena.create(args.url); res = { ok: !!id, note: id ? `opened ${id}` : 'failed' }; }
    else if (a.name === 'arena_read') res = await this.arena.read(args.selector, args.tabId);
    else if (a.name === 'arena_snapshot') res = await this.arena.snapshot(args.selector, args.tabId);
    else if (a.name === 'arena_list_tabs') res = { ok: true, note: JSON.stringify(await this.arena.list()) };
    else if (a.name === 'arena_select_tab') res = { ok: true, note: JSON.stringify(await this.arena.select(args.id)) };
    else if (a.name === 'arena_close_tab') res = { ok: true, note: JSON.stringify(await this.arena.close(args.id)) };
    else res = { ok: false, note: 'unknown page action' };
    } catch (error) { res = { ok: false, note: error instanceof Error ? error.message : 'Page action failed' }; }
    finally { clearInterval(waiting); }
    this.edit(t, v => [...v, { type: 'tool', text: `${toolLabel(a.name)} → ${res.ok ? 'ok' : (res.note || 'failed')}` }]);
    if (t) this.saveTurn(t); else this.save();
    if (a.name === 'arena_write') this.adopt();
    this.backend.organizerPageResult(a.id, JSON.stringify(res));
  }

  private short(s: string) { return s.length > 80 ? s.slice(0, 80) + '…' : s; }
}
