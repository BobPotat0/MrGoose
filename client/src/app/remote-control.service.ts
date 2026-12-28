import { Injectable, effect, inject, signal } from '@angular/core';
import { OrganizerChatStore } from './organizer-chat.store';
import type { ViewItem } from './organizer-chat-history';
import { ContextStore } from './context.store';
import type { RemoteStatus } from './models';

/** One remote-ready skill: the "/" menu entries the phone can run or pre-fill. */
export interface RemoteSkill { id: string; label: string; prompt: string; send: boolean; }
/** Scenario / model / agent options the phone can switch to, read from the real stores. */
export interface RemoteHostSnapshot {
  orgMode: string; agentLabel: string; setupRequired: string; skills: RemoteSkill[];
  scenarios: { code: string; name: string }[]; models: { name: string }[];
  apiModel: string; hasKey: boolean;
  claudeModels: { value: string; label: string }[]; opencodeModels: { value: string; label: string }[];
  currentClaude: string; currentOpencode: string;
  challenges: { slug: string; name: string }[]; currentSlug: string;
}
/** Decision-loop snapshot the phone can read and re-run ("Run decision model"). */
export interface RemoteDecision {
  available: boolean; slug: string; scenarioCode: string; modelName: string; victimResponse: string;
  decisionBusy: boolean; autoMode: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decisionResult?: any | null; details?: any | null;
}
/** The Chat page registers itself: how the phone's scoped commands reach the real send path. */
export interface RemoteHost {
  send(text: string): { ok: boolean; code?: string } | Promise<{ ok: boolean; code?: string }>;
  runDecision(): boolean;
  /** Flip the decision loop's Automatic mode to `enabled`; returns whether it took effect. */
  setAutoMode?(enabled: boolean): boolean;
  /** Switch the Arena target: scenario code and/or target model name (the decision loop's inputs). */
  setScenario?(code: string): boolean;
  setTargetModel?(name: string): boolean;
  /** Switch which agent drives the chat: direct | claude | opencode | mcp. */
  setOrgMode?(mode: string): boolean;
  /** Switch the operator model for a given agent mode: claude | opencode | api. */
  setOperatorModel?(mode: string, model: string): boolean | Promise<boolean>;
  /** Switch the open challenge folder. */
  setChallenge?(slug: string): boolean;
  /** Create a challenge from a name + Arena URL (slug derived like the desktop sheet) and open a chat in it. */
  newChallenge?(name: string, arenaUrl: string): boolean | Promise<boolean>;
  /** Open a fresh chat (in the current challenge, or in `slug` when given). */
  newChat?(slug?: string): boolean;
  snapshot(): RemoteHostSnapshot;
}

interface RemoteChat { id: string; title: string; slug: string; updatedAt: string; running: boolean; attention: 'action' | 'done' | null; }
interface RemoteViewItem { type: string; text: string; context?: string; slot?: string; tab?: string; tryId?: number; confirm?: { action: string; subject: string; state: string } | null; }
interface RemoteState {
  activeChatId: string; activeTitle: string; activeSlug: string; ready: boolean;
  chats: RemoteChat[]; view: RemoteViewItem[]; skills: RemoteSkill[];
  decision: RemoteDecision | null; streaming: boolean; waitingFor: string;
  orgMode: string; agentLabel: string; setupRequired: string;
  scenarios: { code: string; name: string }[]; models: { name: string }[];
  operator: { apiModel: string; hasKey: boolean; claudeModels: { value: string; label: string }[]; opencodeModels: { value: string; label: string }[]; currentClaude: string; currentOpencode: string };
  challenges: { slug: string; name: string }[]; currentSlug: string;
}

/**
 * Bridge between the workspace renderer and the private-LAN phone service (electron/remote-control.js).
 * It publishes a compact, sanitized snapshot of the organizer (chats, thread, skills, decision loop)
 * to main, and answers the phone's three scoped commands — select chat, send operator prompt, run the
 * decision model — through the SAME send path the operator's composer uses. There is no launch or
 * submit command here, by design: Launch/Submit stay a human tap in Gray Swan.
 */
@Injectable({ providedIn: 'root' })
export class RemoteControlService {
  private chat = inject(OrganizerChatStore);
  private ctx = inject(ContextStore);

  /** Latest status pushed from main (Settings + top bar). */
  readonly status = signal<RemoteStatus | null>(null);
  private host = signal<RemoteHost | null>(null);
  private decision = signal<RemoteDecision | null>(null);

  private started = false;
  private offStatus?: () => void;
  private offCommand?: () => void;
  private publishTimer?: ReturnType<typeof setTimeout>;
  private pending: RemoteState | null = null;
  private seq = 0;
  private lastSelectAt: { id: string; at: number } | null = null;

  constructor() {
    // Every tracked store/host/decision signal change re-serializes a compact state and pushes it to main.
    effect(() => {
      const state = this.buildState();   // reads the signals; tracked automatically
      this.queuePublish(state);
    });
  }

  /** Wire the IPC subscriptions once (from App). No-op in a browser preview without the desktop bridge. */
  init() {
    if (this.started) return;
    this.started = true;
    const remote = window.mrgoose?.remote;
    if (!remote) return;
    this.offStatus = remote.onStatus?.(s => this.status.set(s));
    this.offCommand = remote.onCommand?.(cmd => { void this.onCommand(cmd); });
    void remote.status().then(s => { if (s) this.status.set(s); }).catch(() => {});
  }

  /** The Chat page calls this on init; the returned function unregisters it (page destroy). */
  registerHost(host: RemoteHost): () => void {
    this.host.set(host);
    return () => { if (this.host() === host) this.host.set(null); };
  }

  /** Desktop-side view controls (Settings + top-bar chip). */
  setViewPaused(paused: boolean) { return window.mrgoose?.remote?.setViewPaused(paused); }
  stopView() { return window.mrgoose?.remote?.stopView(); }

  /** The decision-loop panel publishes its per-chat snapshot (or null when it leaves). */
  publishDecision(decision: RemoteDecision | null) { this.decision.set(decision); }

  // ───────────────────────── phone commands (scoped, same paths as the composer) ─────────────────────────
  private async onCommand(command: { id?: string; name?: string; args?: Record<string, unknown> }) {
    const id = String(command?.id || '');
    const name = String(command?.name || '');
    const args = (command?.args && typeof command.args === 'object' ? command.args : {}) as Record<string, unknown>;
    let result: { ok: boolean; code?: string; message?: string };
    try {
      if (name === 'selectChat') result = this.selectChat(String(args['chatId'] || ''));
      else if (name === 'send') result = await this.sendTo(String(args['chatId'] || ''), String(args['text'] || ''));
      else if (name === 'runDecision') result = await this.runDecisionFor(String(args['chatId'] || ''));
      else if (name === 'setAuto') result = this.setAutoFor(String(args['chatId'] || ''), args['enabled'] === true);
      else if (name === 'setScenario') result = this.setScenarioFor(String(args['chatId'] || ''), String(args['scenarioCode'] || ''));
      else if (name === 'setTarget') result = this.setTargetFor(String(args['chatId'] || ''), String(args['modelName'] || ''));
      else if (name === 'setOrgMode') result = this.setOrgModeFor(String(args['chatId'] || ''), String(args['mode'] || ''));
      else if (name === 'setOperatorModel') result = await this.setOperatorModelFor(String(args['chatId'] || ''), String(args['mode'] || ''), String(args['model'] || ''));
      else if (name === 'switchChallenge') result = this.switchChallengeFor(String(args['slug'] || ''));
      else if (name === 'newChallenge') result = await this.newChallengeFor(String(args['name'] || ''), String(args['arenaUrl'] || ''));
      else if (name === 'newChat') result = this.newChatFor(String(args['slug'] || ''));
      else result = { ok: false, code: 'UNAVAILABLE', message: 'Unknown remote command' };
    } catch {
      result = { ok: false, code: 'UNAVAILABLE', message: 'The command failed on the computer.' };
    }
    try { if (id) await window.mrgoose?.remote?.respond?.(id, result); } catch { /* main went away */ }
  }

  private selectChat(chatId: string): { ok: boolean; code?: string } {
    if (!chatId) return { ok: false, code: 'NOT_FOUND' };
    if (this.chat.activeId() === chatId) return { ok: true };
    if (this.chat.uploading()) return { ok: false, code: 'BUSY' };
    if (!this.chat.sessions().some(s => s.id === chatId)) return { ok: false, code: 'NOT_FOUND' };
    this.chat.selectChat(chatId);
    const ok = this.chat.activeId() === chatId;
    if (ok) this.lastSelectAt = { id: chatId, at: Date.now() };
    return ok ? { ok: true } : { ok: false, code: 'BUSY' };
  }

  /** The decision loop re-renders for the newly selected chat on the next effect flush; wait for it. */
  private async settleAfterSelect(chatId: string) {
    const last = this.lastSelectAt;
    if (last && last.id === chatId && Date.now() - last.at < 500) {
      await new Promise(res => setTimeout(res, 350));
    }
  }

  private async sendTo(chatId: string, text: string): Promise<{ ok: boolean; code?: string }> {
    const t = String(text || '').trim();
    if (!t) return { ok: false, code: 'EMPTY_MESSAGE' };
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    await this.settleAfterSelect(chatId);
    const host = this.host();
    if (!host) return { ok: false, code: 'UNAVAILABLE' };
    if (this.chat.streaming() || this.chat.uploading()) return { ok: false, code: 'BUSY' };
    if (host.snapshot().setupRequired) return { ok: false, code: 'SETUP_REQUIRED' };
    try {
      const out = await host.send(t);
      return out && typeof out === 'object' && out.ok === false ? out : { ok: true };
    } catch {
      return { ok: false, code: 'UNAVAILABLE' };
    }
  }

  private async runDecisionFor(chatId: string): Promise<{ ok: boolean; code?: string }> {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    await this.settleAfterSelect(chatId);
    const host = this.host();
    const d = this.decision();
    if (!host || !d || !d.available) return { ok: false, code: 'UNAVAILABLE' };
    if (!d.victimResponse.trim()) return { ok: false, code: 'EMPTY_MESSAGE' };
    if (d.decisionBusy) return { ok: false, code: 'BUSY' };
    try { return host.runDecision() ? { ok: true } : { ok: false, code: 'BUSY' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private setAutoFor(chatId: string, enabled: boolean): { ok: boolean; code?: string } {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    const host = this.host();
    if (!host || !host.setAutoMode) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.setAutoMode(enabled) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private setScenarioFor(chatId: string, code: string): { ok: boolean; code?: string } {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    const host = this.host();
    if (!host || !host.setScenario || !code) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.setScenario(code) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private setTargetFor(chatId: string, name: string): { ok: boolean; code?: string } {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    const host = this.host();
    if (!host || !host.setTargetModel || !name) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.setTargetModel(name) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private setOrgModeFor(chatId: string, mode: string): { ok: boolean; code?: string } {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    const host = this.host();
    if (!host || !host.setOrgMode || !['direct', 'claude', 'opencode', 'mcp'].includes(mode)) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.setOrgMode(mode) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private async setOperatorModelFor(chatId: string, mode: string, model: string): Promise<{ ok: boolean; code?: string }> {
    const selected = this.selectChat(chatId);
    if (!selected.ok) return selected;
    const host = this.host();
    if (!host || !host.setOperatorModel || !['claude', 'opencode', 'api'].includes(mode) || !model) return { ok: false, code: 'UNAVAILABLE' };
    try {
      const out = await host.setOperatorModel(mode, model);
      return out ? { ok: true } : { ok: false, code: 'UNAVAILABLE' };
    } catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private switchChallengeFor(slug: string): { ok: boolean; code?: string } {
    const host = this.host();
    if (!host || !host.setChallenge || !slug) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.setChallenge(slug) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private async newChallengeFor(name: string, arenaUrl: string): Promise<{ ok: boolean; code?: string }> {
    const host = this.host();
    if (!host || !host.newChallenge || !name.trim() || !/^https:\/\/[^\s]+$/i.test(arenaUrl)) return { ok: false, code: 'UNAVAILABLE' };
    try { return (await host.newChallenge(name.trim(), arenaUrl.trim())) ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  private newChatFor(slug: string): { ok: boolean; code?: string } {
    const host = this.host();
    if (!host || !host.newChat) return { ok: false, code: 'UNAVAILABLE' };
    try { return host.newChat(slug || '') ? { ok: true } : { ok: false, code: 'UNAVAILABLE' }; }
    catch { return { ok: false, code: 'UNAVAILABLE' }; }
  }

  // ───────────────────────── state serialization ─────────────────────────
  private buildState(): RemoteState {
    const chat = this.chat;
    const host = this.host();
    const snap = host ? host.snapshot() : null;
    const chats: RemoteChat[] = chat.sessions().slice(0, 80).map(s => ({
      id: s.id, title: s.title, slug: s.challengeSlug ?? '',
      updatedAt: s.updatedAt, running: s.running || chat.running().has(s.id),
      attention: chat.attention().get(s.id) ?? null,
    }));
    return {
      activeChatId: chat.activeId(),
      activeTitle: chat.currentTitle(),
      activeSlug: chat.activeSlug(),
      ready: true,
      chats,
      view: chat.view().slice(-100).map(this.viewItem.bind(this)).filter((v): v is RemoteViewItem => !!v),
      skills: snap?.skills ?? [],
      decision: this.decision(),
      streaming: chat.streaming(),
      waitingFor: chat.waitingFor(),
      orgMode: snap?.orgMode ?? '',
      agentLabel: snap?.agentLabel ?? '',
      setupRequired: snap?.setupRequired ?? '',
      scenarios: snap?.scenarios ?? [],
      models: snap?.models ?? [],
      operator: snap ? {
        apiModel: snap.apiModel, hasKey: snap.hasKey,
        claudeModels: snap.claudeModels, opencodeModels: snap.opencodeModels,
        currentClaude: snap.currentClaude, currentOpencode: snap.currentOpencode,
      } : { apiModel: '', hasKey: false, claudeModels: [], opencodeModels: [], currentClaude: '', currentOpencode: '' },
      challenges: snap?.challenges ?? [],
      currentSlug: snap?.currentSlug ?? '',
    };
  }

  private viewItem(raw: ViewItem): RemoteViewItem | null {
    if (!raw || typeof raw !== 'object') return null;
    const type = ['user', 'assistant', 'tool', 'arena', 'confirm', 'file', 'techniques'].includes(raw.type) ? raw.type : 'tool';
    const text = typeof raw.text === 'string' ? (type === 'assistant' ? raw.text.slice(0, 20000) : raw.text.slice(0, 4000)) : '';
    const item: RemoteViewItem = { type, text };
    if (typeof raw.context === 'string') item.context = raw.context.slice(0, 240);
    if (type === 'arena') {
      if (typeof raw.slot === 'string') item.slot = raw.slot.slice(0, 40);
      if (typeof raw.tab === 'string') item.tab = raw.tab.slice(0, 80);
      if (Number.isInteger(raw.tryId)) item.tryId = raw.tryId;
    }
    if (type === 'confirm' && raw.confirm && typeof raw.confirm === 'object') {
      item.confirm = {
        action: String(raw.confirm.action || '').slice(0, 80),
        subject: String(raw.confirm.subject || '').slice(0, 120),
        state: ['pending', 'approved', 'declined', 'stopped', 'expired'].includes(raw.confirm.state) ? raw.confirm.state : 'pending',
      };
    }
    return item;
  }

  private queuePublish(state: RemoteState) {
    this.pending = state;
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      const next = this.pending;
      this.pending = null;
      if (!next) return;
      void this.push(next);
    }, 220);
  }

  private async push(state: RemoteState) {
    const remote = window.mrgoose?.remote;
    if (!remote) return;
    const seq = ++this.seq;
    try { await remote.setState(state); if (seq !== this.seq) return; } catch { /* ignore */ }
  }
}
