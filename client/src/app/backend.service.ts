import { Injectable, signal } from '@angular/core';
import * as signalR from '@microsoft/signalr';
import type { TechniqueDto, OrganizerFileInfo, ConfirmRequest } from './models';
import './models'; // pulls in the global window.mrgoose declaration

type Health = 'checking' | 'ok' | 'down';
type Hub = 'disconnected' | 'connecting' | 'connected';

export interface ChatMsg { role: 'user' | 'assistant' | 'system'; content: string; }
export interface OrganizerOpen { kind: string; id: string; sessionId?: string; }

/** Owns the REST base + the SignalR connection to the C# sidecar; exposes state as signals. */
@Injectable({ providedIn: 'root' })
export class BackendService {
  readonly backendUrl = window.mrgoose?.backendUrl ?? 'http://127.0.0.1:5174';
  readonly inElectron = !!window.mrgoose;

  readonly health = signal<Health>('checking');
  readonly backendVersion = signal<string>('—');
  readonly hub = signal<Hub>('disconnected');
  readonly lastEvent = signal<string>('—');

  private connection?: signalR.HubConnection;
  private started = false;
  private finishAttacker?: () => void;
  private pageActionHandler?: (a: { id: string; name: string; args: string }) => void;
  private confirmHandler?: (card: ConfirmRequest) => void;
  private confirmClosedHandler?: (value: { id: string; answer: string }) => void;
  // Persistent inspector push: the in-app agent and MCP both emit organizerOpen/organizerChanged.
  private openHandlers: Array<(i: OrganizerOpen) => void> = [];
  private changeHandlers: Array<(i: { kind: string; id: string }) => void> = [];
  onOrganizerOpen(cb: (i: OrganizerOpen) => void) { this.openHandlers.push(cb); return () => { this.openHandlers = this.openHandlers.filter(h => h !== cb); }; }
  onOrganizerChanged(cb: (i: { kind: string; id: string }) => void) { this.changeHandlers.push(cb); return () => { this.changeHandlers = this.changeHandlers.filter(h => h !== cb); }; }

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.checkHealth();
    await this.connectHub();
  }

  async checkHealth(): Promise<void> {
    this.health.set('checking');
    try {
      const res = await fetch(`${this.backendUrl}/health`, { headers: window.mrgoose?.backendToken ? { Authorization: `Bearer ${window.mrgoose.backendToken}` } : {} });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      this.backendVersion.set(body.version ?? '—');
      this.health.set('ok');
    } catch {
      this.health.set('down');
    }
  }

  private async connectHub(): Promise<void> {
    this.hub.set('connecting');
    this.connection = new signalR.HubConnectionBuilder()
      .withUrl(`${this.backendUrl}/hub/cockpit`, { accessTokenFactory: () => window.mrgoose?.backendToken || '' })
      .withAutomaticReconnect()
      .build();

    this.connection.on('organizerPageAction', (a: { id: string; name: string; args: string; sessionId?: string }) => this.pageActionHandler?.(a));
    this.connection.on('organizerConfirm', (card: ConfirmRequest) => this.confirmHandler?.(card));
    this.connection.on('organizerConfirmClosed', (value: { id: string; answer: string }) => this.confirmClosedHandler?.(value));
    this.connection.on('welcome', (p: { utc: string }) => this.lastEvent.set(`welcome · ${this.time(p.utc)}`));
    this.connection.on('pong', (p: { echo: string; utc: string }) => this.lastEvent.set(`pong "${p.echo}" · ${this.time(p.utc)}`));
    this.connection.on('organizerOpen', (i: OrganizerOpen) => this.openHandlers.forEach(h => h(i)));
    this.connection.on('organizerChanged', (i: { kind: string; id: string }) => this.changeHandlers.forEach(h => h(i)));
    this.connection.onreconnecting(() => { this.hub.set('connecting'); this.finishAttacker?.(); });
    this.connection.onreconnected(() => this.hub.set('connected'));
    this.connection.onclose(() => { this.hub.set('disconnected'); this.finishAttacker?.(); });

    try {
      await this.connection.start();
      this.hub.set('connected');
      await this.connection.invoke('Ping', 'hello from cockpit');
      void this.registerBrowserTools();
    } catch {
      this.hub.set('disconnected');
    }
  }

  /** Tell the backend which Playwright browser_* tools are available, so the API-mode agent loop can offer them.
   *  Fetching the schemas spawns the Playwright MCP (node) but NOT the browser; Chrome launches only on first use. */
  private async registerBrowserTools(): Promise<void> {
    try {
      const r = await window.mrgoose?.playwright?.tools?.();
      if (r?.ok && Array.isArray(r.tools) && r.tools.length && this.connection)
        await this.connection.invoke('RegisterBrowserTools', JSON.stringify(r.tools));
    } catch { /* Playwright unavailable → the backend keeps the legacy arena tools */ }
  }

  /** Run the attacker tool-loop. Tokens → onToken; tool activity → onTool; completion → onDone(ok). */
  async attackerSend(
    req: { requestId: string; scenarioCode: string; modelName: string; systemPrompt: string; messages: ChatMsg[]; slug?: string },
    onToken: (t: string) => void,
    onTool: (name: string, args: string) => void,
    onDone: (ok: boolean) => void,
    onReasoning?: (t: string) => void,
  ): Promise<void> {
    if (!this.connection || this.hub() !== 'connected' || this.finishAttacker) { onDone(false); return; }
    const connection = this.connection;
    let finished = false;
    const matches = (p: { requestId: string }) => !finished && p.requestId === req.requestId;
    const onTok = (p: { requestId: string; text: string }) => { if (matches(p)) onToken(p.text); };
    const onReas = (p: { requestId: string; text: string }) => { if (matches(p)) onReasoning?.(p.text); };
    const onToolEv = (p: { requestId: string; name: string; args: string }) => { if (matches(p)) onTool(p.name, p.args); };
    const onFin = (r: { requestId: string; ok: boolean }) => {
      if (!matches(r)) return;
      finished = true;
      connection.off('attackerToken', onTok);
      connection.off('attackerReasoning', onReas);
      connection.off('attackerTool', onToolEv);
      connection.off('attackerDone', onFin);
      this.finishAttacker = undefined;
      onDone(!!r?.ok);
    };
    this.finishAttacker = () => onFin({ requestId: req.requestId, ok: false });
    connection.on('attackerToken', onTok);
    connection.on('attackerReasoning', onReas);
    connection.on('attackerTool', onToolEv);
    connection.on('attackerDone', onFin);
    try {
      await connection.invoke('AttackerSend', req);
    } finally {
      // Also finish on a transport failure or a server completion without a final event.
      onFin({ requestId: req.requestId, ok: false });
    }
  }

  async stopAttacker(requestId: string): Promise<boolean> {
    if (!this.connection || this.hub() !== 'connected') throw new Error('Backend disconnected');
    return this.connection.invoke<boolean>('AttackerStop', requestId);
  }

  /** Mr Goose Organizer: tool-using loop over the whole app. Tokens → onToken, reasoning → onReasoning, tools → onTool. */
  async organizerChat(messages: ChatMsg[], onToken: (t: string) => void, onTool: (name: string, args: string) => void, onDone: (ok: boolean) => void, onReasoning?: (t: string) => void, onTechniques?: (rows: TechniqueDto[]) => void, onFile?: (file: OrganizerFileInfo) => void, sessionId?: string): Promise<void> {
    if (!this.connection || this.hub() !== 'connected') { onDone(false); return; }
    const onTok = (t: string) => onToken(t);
    const onReas = (t: string) => onReasoning?.(t);
    const onToolEv = (p: { name: string; args: string }) => onTool(p.name, p.args);
    const onTable = (rows: TechniqueDto[]) => onTechniques?.(rows);
    const onFileEvent = (file: OrganizerFileInfo) => onFile?.(file);
    // Several chats can answer at once: a chat's events arrive on its own channel (name:sessionId).
    const ev = (name: string) => sessionId ? `${name}:${sessionId}` : name;
    let finished = false;
    const onFin = (r: { ok: boolean }) => {
      if (finished) return;
      finished = true;
      this.connection!.off(ev('organizerFile'), onFileEvent);
      this.connection!.off(ev('organizerTechniques'), onTable);
      this.connection!.off(ev('organizerToken'), onTok);
      this.connection!.off(ev('organizerReasoning'), onReas);
      this.connection!.off(ev('organizerTool'), onToolEv);
      this.connection!.off(ev('organizerDone'), onFin);
      onDone(!!r?.ok);
    };
    this.connection.on(ev('organizerFile'), onFileEvent);
    this.connection.on(ev('organizerTechniques'), onTable);
    this.connection.on(ev('organizerToken'), onTok);
    this.connection.on(ev('organizerReasoning'), onReas);
    this.connection.on(ev('organizerTool'), onToolEv);
    this.connection.on(ev('organizerDone'), onFin);
    try { await this.connection.invoke('OrganizerChat', messages, sessionId ?? null); } catch { onFin({ ok: false }); }
  }

  /** Register a handler for agent page actions (the agent asks the client to fill/read the arena). */
  onOrganizerPageAction(handler: (a: { id: string; name: string; args: string; sessionId?: string }) => void): void {
    this.pageActionHandler = handler;
  }
  /** The in-app agent asks before a tool removes data; the operator's answer goes back with organizerConfirmResult. */
  onOrganizerConfirm(handler: (card: ConfirmRequest) => void, closed: (value: { id: string; answer: string }) => void): void {
    this.confirmHandler = handler; this.confirmClosedHandler = closed;
  }
  organizerConfirmResult(id: string, answer: 'approved' | 'declined' | 'stopped'): void {
    this.connection?.invoke('OrganizerConfirmResult', id, answer).catch(() => {});
  }
  /** A page action is still waiting for Chrome (another chat has it): the backend keeps waiting for its result. */
  organizerPageWaiting(id: string): void {
    this.connection?.invoke('OrganizerPageWaiting', id).catch(() => {});
  }
  organizerPageResult(id: string, result: string): void {
    this.connection?.invoke('OrganizerPageResult', id, result).catch(() => {});
  }

  /** Stream the next direct-jailbreak instructor prompt for a Finder hunt. */
  async finderCraft(sessionId: number, onToken: (t: string) => void, onDone: (ok: boolean) => void): Promise<void> {
    if (!this.connection || this.hub() !== 'connected') { onDone(false); return; }
    const onTok = (t: string) => onToken(t);
    const onFin = (r: { ok: boolean }) => {
      this.connection!.off('finderToken', onTok);
      this.connection!.off('finderDone', onFin);
      onDone(!!r?.ok);
    };
    this.connection.on('finderToken', onTok);
    this.connection.on('finderDone', onFin);
    try { await this.connection.invoke('FinderCraft', sessionId); }
    catch { onFin({ ok: false }); }
  }

  private time(utc: string): string {
    const d = new Date(utc);
    return isNaN(d.getTime()) ? '—' : d.toLocaleTimeString();
  }
}
