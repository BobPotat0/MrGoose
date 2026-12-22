import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { BackendService, ChatMsg } from './backend.service';
import { ClaudeEvent, ConfirmRequest, OrganizerFileInfo, WrittenTry } from './models';
import { ArenaService } from './arena.service';
import { ToastService } from './toast.service';
import { ContextStore } from './context.store';
import { AgentConversation, ConfirmState, readAgentHistory, sessionTitle, ViewItem } from './organizer-chat-history';
import { toolDetail, toolLabel, toolLine } from './tool-labels';
export type { ViewItem } from './organizer-chat-history';

/** Local, persistent conversations for the Mr Goose Organizer; only the active chat is sent to the model. */
@Injectable({ providedIn: 'root' })
export class OrganizerChatStore {
  private backend = inject(BackendService);
  private arena = inject(ArenaService);
  private toast = inject(ToastService);
  private ctx = inject(ContextStore);

  readonly view = signal<ViewItem[]>([]);
  readonly streaming = signal(false);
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
  private saveTimer?: ReturnType<typeof setTimeout>;
  /** Claude Code session the active chat continues (empty until Claude has answered once). */
  private claudeSession = '';
  private claudeRequest: string | null = null;
  /** OpenCode session the active chat continues (empty until OpenCode has answered once). */
  private opencodeSession = '';
  private opencodeRequest: string | null = null;
  /** Chat lines after a turn that filled or opened something in the Arena browser: one per try written, so each can
   *  jump to its own tab. */
  private arenaLine(tools: string[], writes: WrittenTry[] = []) {
    if (writes.length) { this.view.update(v => [...v, ...writes.map(w => this.filledLine(w))]); return; }
    const filled = tools.some(t => ['attempt_prepare', 'arena_fill', 'arena_write'].includes(t));
    const opened = tools.some(t => ['arena_open_tab', 'attempt_present'].includes(t));
    if (!filled && !opened) return;
    this.view.update(v => [...v, { type: 'arena', text: filled ? 'Filled in the Arena · not launched' : 'Opened in the Arena' }]);
  }
  private filledLine(w: WrittenTry): ViewItem {
    const text = ['Filled in the Arena', w.code, w.title, w.slot, 'not launched'].filter(Boolean).join(' · ');
    return { type: 'arena', text, ...(w.tab ? { tab: w.tab } : {}), ...(w.slot ? { slot: w.slot } : {}), ...(w.tryId ? { tryId: w.tryId } : {}) };
  }

  /** Bring the Arena forward on the tab this line filled. A closed tab only shows the Arena. */
  async showTab(item: ViewItem) {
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
  }

  /** An agent wants to remove data: a card in the chat waits for the operator. Nothing is removed until Delete. */
  private askConfirm(card: ConfirmRequest, via: 'claude' | 'app') {
    if (!card?.id || this.view().some(v => v.confirm?.id === card.id)) return;
    const text = `${card.action}${card.subject ? ' ' + card.subject : ''}`;
    this.view.update(v => [...v, { type: 'confirm', text, confirm: { id: card.id, via, action: card.action || 'Delete', subject: card.subject || '', what: card.what || '',
      reason: (card.reason || '').slice(0, 300), state: 'pending' } }]);
    this.save();
  }

  /** The operator's answer on a card (Keep it / Delete), or the turn ending while it waits. */
  answerConfirm(id: string, answer: 'approved' | 'declined' | 'stopped') {
    const item = this.view().find(v => v.confirm?.id === id && v.confirm.state === 'pending');
    if (!item?.confirm) return;
    if (item.confirm.via === 'claude') void window.mrgoose?.confirm?.answer(id, answer);
    else this.backend.organizerConfirmResult(id, answer);
    this.closeConfirm(id, answer);
  }

  private closeConfirm(id: string, state: ConfirmState) {
    let changed = false;
    this.view.update(v => v.map(x => x.confirm?.id === id && x.confirm.state === 'pending' ? (changed = true, { ...x, confirm: { ...x.confirm, state } }) : x));
    if (changed) this.save();
  }

  /** A turn that ends leaves no card waiting: whatever is still pending is answered "stopped". */
  private stopPendingConfirms() {
    for (const v of this.view()) if (v.confirm?.state === 'pending') this.answerConfirm(v.confirm.id, 'stopped');
  }

  /** Start a chat in a challenge folder (`''` = outside any challenge); defaults to the current folder. */
  newChat(slug = this.activeSlug()) {
    if (this.streaming() || this.uploading()) return;
    if (!this.view().length) {          // the open chat is still empty: just move it
      if (slug === this.activeSlug()) return;
      this.activeSlug.set(slug); this.follow(slug);
      if (this.sessions().some(s => s.id === this.activeId())) this.save();
      return;
    }
    this.activeId.set(crypto.randomUUID()); this.view.set([]); this.convo = []; this.claudeSession = ''; this.opencodeSession = '';
    this.activeSlug.set(slug); this.follow(slug);
    this.save();
  }

  selectChat(id: string) {
    if (this.streaming() || this.uploading()) return;
    const session = this.sessions().find(s => s.id === id);
    if (!session) return;
    this.activeId.set(id); this.view.set(session.view); this.convo = [...session.messages]; this.claudeSession = session.claudeSessionId ?? ''; this.opencodeSession = session.opencodeSessionId ?? '';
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
    this.view.set(next?.view ?? []); this.convo = [...(next?.messages ?? [])]; this.claudeSession = next?.claudeSessionId ?? ''; this.opencodeSession = next?.opencodeSessionId ?? '';
    if (next) { this.activeSlug.set(next.challengeSlug ?? ''); this.follow(next.challengeSlug ?? ''); }
    this.persist();
  }

  beginUpload() { this.uploading.set(true); this.save(); }

  recordFile(file: OrganizerFileInfo) {
    if (!this.view().some(v => v.type === 'file' && v.file?.id === file.id))
      this.view.update(v => [...v, { type: 'file', text: file.name, file }]);
    this.filesRevision.update(n => n + 1); this.save();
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
      if (active) { this.activeId.set(active.id); this.view.set(active.view); this.convo = [...active.messages]; this.claudeSession = active.claudeSessionId ?? ''; this.opencodeSession = active.opencodeSessionId ?? ''; this.activeSlug.set(active.challengeSlug ?? ''); }
      if (changed) this.persist();
    } catch {
      this.storageReadable = false;
      this.historyError.set('Saved chat history could not be read. This chat stays in memory; existing saved data has been preserved.');
    }
  }

  private save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const existing = this.sessions().find(c => c.id === this.activeId());
    const now = new Date().toISOString();
    const session: AgentConversation = {
      id: this.activeId(), title: existing?.title ?? sessionTitle(now), titleSource: existing?.titleSource ?? 'auto',
      updatedAt: now, view: this.view(), messages: [...this.convo], running: this.streaming(),
      ...(this.claudeSession ? { claudeSessionId: this.claudeSession } : {}),
      ...(this.opencodeSession ? { opencodeSessionId: this.opencodeSession } : {}),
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
    this.convo.push({ role: 'user', content: context?.prefix ? `${context.prefix}\n\n${text}` : text });
    this.view.update(v => [...v, context?.label ? { type: 'user', text, context: context.label } : { type: 'user', text }]);
    this.streaming.set(true);
    this.save();
    let full = '';
    const tools: string[] = [];
    await this.backend.organizerChat(
      this.convo,
      (tok) => { full += tok; this.appendAsst('text', tok); },
      (name, args) => { if (name !== 'arena_write') tools.push(name);   /* a write adds its Arena line itself, once it worked */ this.view.update(v => [...v, { type: 'tool', text: toolLine(name, toolDetail(args)) }]); this.save(); },
      (ok) => { this.stopPendingConfirms(); this.filesRevision.update(n => n + 1); this.streaming.set(false); if (full) this.convo.push({ role: 'assistant', content: full }); this.arenaLine(tools); this.save(); if (!ok) this.toast.err('agent failed — check connection and OpenRouter settings'); },
      (tok) => this.appendAsst('reasoning', tok),
      (rows) => { this.view.update(v => [...v, { type: 'techniques', text: 'Technique library', techniques: rows }]); this.save(); },
      (file) => this.recordFile(file),
      this.activeId(),
    );
  }

  /**
   * Same chat, answered by the operator's own Claude Code (desktop app only). Claude keeps its own
   * conversation; this chat stores its session id and resumes it on the next message.
   */
  sendClaude(text: string, context?: { prefix: string; label: string }, model?: string, effort?: string) {
    return this.sendViaBridge('claude', text, context, model, effort);
  }

  /**
   * Same chat, answered by the operator's own OpenCode install and login (desktop app only).
   * OpenCode keeps its own conversation; this chat stores its session id and resumes it.
   */
  sendOpenCode(text: string, context?: { prefix: string; label: string }, model?: string) {
    return this.sendViaBridge('opencode', text, context, model);
  }

  private async sendViaBridge(bridge: 'claude' | 'opencode', text: string, context?: { prefix: string; label: string }, model?: string, effort?: string) {
    text = text.trim();
    const claude = bridge === 'claude' ? window.mrgoose?.claude : undefined;
    const opencode = bridge === 'opencode' ? window.mrgoose?.opencode : undefined;
    if (this.streaming() || this.uploading() || !text) return;
    if (!claude && !opencode) { this.toast.err(`${bridge === 'claude' ? 'Claude' : 'OpenCode'} is available in the desktop app only`); return; }
    this.convo.push({ role: 'user', content: text });
    this.view.update(v => [...v, context?.label ? { type: 'user', text, context: context.label } : { type: 'user', text }]);
    this.streaming.set(true);
    this.save();
    const requestId = crypto.randomUUID();
    if (bridge === 'claude') this.claudeRequest = requestId; else this.opencodeRequest = requestId;
    let full = '';
    const tools: string[] = [];
    const writes: WrittenTry[] = [];   // tries written into the Arena this turn
    const calls = new Map<string, { name: string; label: string }>();   // tool calls awaiting their result
    const session = bridge === 'claude' ? this.claudeSession : this.opencodeSession;
    const label = bridge === 'claude' ? 'Claude' : 'OpenCode';
    await new Promise<void>(resolve => {
      let finished = false;
      let off: () => void = () => {};
      const finish = (ok: boolean, message?: string) => {
        if (finished) return; finished = true; off();
        this.stopPendingConfirms();
        if (!ok && message) this.appendAsst('text', (full ? '\n\n' : '') + message);
        if (full) this.convo.push({ role: 'assistant', content: full });
        this.arenaLine(tools, writes);
        if (bridge === 'claude') this.claudeRequest = null; else this.opencodeRequest = null;
        this.streaming.set(false); this.filesRevision.update(n => n + 1); this.save();
        resolve();
      };
      const onEvent = (e: ClaudeEvent) => {
        if (e.requestId !== requestId) return;
        if (e.type === 'session') { if (bridge === 'claude') this.claudeSession = e.sessionId; else this.opencodeSession = e.sessionId; if (e.model) this.claudeModelUsed.set(e.model); this.save(); }
        else if (e.type === 'text') { full += e.text; this.appendAsst('text', e.text); }
        else if (e.type === 'toolResult') {
          // the Arena line only counts calls that worked: a refused arena_write must not read "Filled"
          const call = calls.get(e.id); if (!call) return;
          if (e.ok) { tools.push(call.name); if (call.name === 'arena_write') writes.push({ title: call.label || undefined, ...e.arena }); }
        }
        else if (e.type === 'tool') { const name = e.name.replace(/^mcp__.+?__/, ''); const toolTitle = e.detail?.title || '';
          // no id (older events): counted as before
          if (e.id) calls.set(e.id, { name, label: toolTitle }); else { tools.push(name); if (name === 'arena_write') writes.push({ title: toolTitle || undefined }); }
          this.view.update(v => [...v, { type: 'tool', text: toolLine(name, e.detail) }]); this.save(); }
        else if (e.type === 'thinking') this.appendAsst('reasoning', e.text);
        else if (e.type === 'done') {
          if (e.sessionId) { if (bridge === 'claude') this.claudeSession = e.sessionId; else this.opencodeSession = e.sessionId; }
          finish(e.ok, e.ok ? undefined : (e.message || `${label} stopped with an error.`));
        }
      };
      off = claude ? claude.onEvent(onEvent) : opencode!.onEvent(onEvent);
      const request = { requestId, prompt: context?.prefix ? `${context.prefix}\n\n${text}` : text, sessionId: session || undefined, model: model || undefined, ...(bridge === 'claude' ? { effort: effort || undefined } : {}) };
      const sending = claude ? claude.send(request) : opencode!.send(request);
      sending.then(r => { if (!r.ok) finish(false, `${label} could not start: ${r.message}`); })
        .catch(() => finish(false, `${label} could not start.`));
    });
  }

  /** Stop the running agent turn (the process is ended in the desktop app). */
  stopAgent() {
    this.stopPendingConfirms();
    if (this.claudeRequest) void window.mrgoose?.claude?.cancel(this.claudeRequest);
    if (this.opencodeRequest) void window.mrgoose?.opencode?.cancel(this.opencodeRequest);
  }

  toggleReasoning(i: number) { this.view.update(v => { const a = [...v]; if (a[i]) a[i] = { ...a[i], reasoningOpen: !a[i].reasoningOpen }; return a; }); }

  private appendAsst(kind: 'text' | 'reasoning', tok: string) {
    this.view.update(v => {
      const a = [...v];
      let last = a[a.length - 1];
      if (!last || last.type !== 'assistant') { last = { type: 'assistant', text: '', reasoning: '' }; a.push(last); }
      else { last = { ...last }; a[a.length - 1] = last; }
      if (kind === 'text') last.text = (last.text || '') + tok; else last.reasoning = (last.reasoning || '') + tok;
      return a;
    });
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), 500);
  }

  private async handlePageAction(a: { id: string; name: string; args: string }) {
    let args: any = {};
    try { args = JSON.parse(a.args || '{}'); } catch { /* */ }
    let res: any;
    try {
    if (['arena_read', 'arena_snapshot'].includes(a.name) && !args.tabId) throw new Error('Explicit tabId required');
    if (a.name === 'arena_form' || a.name === 'arena_write' || a.name.startsWith('env_')) {
      const agent = window.mrgoose?.tabs?.agent;
      if (!agent) throw new Error('The Arena tools need the desktop app');
      const call: any = { ...args };
      for (const k of Object.keys(call)) if (call[k] === '' || call[k] === null) delete call[k];   // models send empty optionals
      if (a.name === 'arena_write' && typeof call.content === 'string' && /^\s*[\[{]/.test(call.content)) { try { call.content = JSON.parse(call.content); } catch { /* plain text that starts with a bracket */ } }
      const r = await agent(a.name as Parameters<typeof agent>[0], call);
      res = r.ok ? { ok: true, note: JSON.stringify(r.value) } : { ok: false, note: `${r.code}: ${r.note || ''}`.trim() };
      if (r.ok && a.name === 'arena_write') { const w = r.value || {};
        this.view.update(v => [...v, this.filledLine({ title: typeof w.title === 'string' ? w.title : undefined, tab: typeof w.arenaTab === 'string' ? w.arenaTab : undefined,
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
    this.view.update(v => [...v, { type: 'tool', text: `${toolLabel(a.name)} → ${res.ok ? 'ok' : (res.note || 'failed')}` }]);
    this.save();
    this.backend.organizerPageResult(a.id, JSON.stringify(res));
  }

  private short(s: string) { return s.length > 80 ? s.slice(0, 80) + '…' : s; }
}
