import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { Component, signal } from '@angular/core';
import { App } from './app';
import { BackendService } from './backend.service';
import { OrganizerChatStore } from './organizer-chat.store';
import { ApiService } from './api.service';
import { ArenaService } from './arena.service';

@Component({ template: '' }) class Blank {}

// Shell checks use no backend, model or arena network calls.
describe('Workspace shell', () => {
  beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear();
    TestBed.configureTestingModule({ imports: [App], providers: [provideRouter([]),
      { provide: BackendService, useValue: {
        backendUrl: 'sidebar-test', inElectron: false, init: async () => {}, onOrganizerPageAction: vi.fn(),
        health: signal('ok'), hub: signal('connected'), lastEvent: signal('ready'), backendVersion: signal('test'),
        organizerChat: async (_m: unknown, _t: unknown, _tool: unknown, done: (ok: boolean) => void) => done(true),
      } },
      { provide: ApiService, useValue: { settings: async () => ({ hasKey: true }), usage: async () => ({ hasKey: true }), challenges: async () => [] } },
      { provide: ArenaService, useValue: {} },
    ] });
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('shows Chat, Advanced and Settings in the top bar', () => {
    const fixture = TestBed.createComponent(App); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const tabs = [...root.querySelectorAll('.tabs a')].map(a => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(tabs).toEqual([['Chat', '/organizer'], ['Advanced', '/analyze']]);
    expect(root.querySelector('.topbar a[href="/settings"]')).not.toBeNull();
    expect(root.querySelector('.subnav')).toBeNull();   // only shown inside Analyze
  });

  it('says when a new release is available, downloads it and offers a restart', async () => {
    let push: (s: any) => void = () => {};
    const app = { info: async () => ({ version: '1.0.0', packaged: true, updates: { state: 'current', message: '' } }),
      downloadUpdate: vi.fn(async () => ({ state: 'downloading', percent: 0, message: '' })), installUpdate: vi.fn(async () => true),
      checkUpdate: vi.fn(), onUpdate: (cb: (s: any) => void) => { push = cb; return () => {}; } };
    (window as any).mrgoose = { app };
    try {
      const fixture = TestBed.createComponent(App); fixture.detectChanges(); await Promise.resolve(); fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.update-btn')).toBeNull();                       // nothing new: nothing shown
      push({ state: 'error', message: 'No accessible release feed.' }); fixture.detectChanges();
      expect(root.querySelector('.update-btn')).toBeNull();                       // automatic checks stay quiet on errors
      push({ state: 'available', version: '1.0.1', message: '' }); fixture.detectChanges();
      expect(root.querySelector('.update-btn')?.textContent?.trim()).toBe('Update 1.0.1');
      (root.querySelector('.update-btn') as HTMLButtonElement).click(); await Promise.resolve(); fixture.detectChanges();
      expect(app.downloadUpdate).toHaveBeenCalled();
      push({ state: 'downloading', percent: 42, message: '' }); fixture.detectChanges();
      expect(root.querySelector('.update-btn')?.textContent?.trim()).toBe('Downloading 42%');
      push({ state: 'ready', version: '1.0.1', message: '' }); fixture.detectChanges();
      (root.querySelector('.update-btn') as HTMLButtonElement).click(); await Promise.resolve();
      expect(app.installUpdate).toHaveBeenCalled();
    } finally { delete (window as any).mrgoose; }
  });

  it('lists every Analyze section and library in the sub-navigation', async () => {
    const fixture = TestBed.createComponent(App);
    const router = TestBed.inject(Router); router.resetConfig([{ path: '**', component: Blank }]);
    await router.navigateByUrl('/workbench'); fixture.detectChanges();
    const links = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.subnav a')].map(a => a.getAttribute('href'));
    expect(links).toEqual(['/analyze', '/workbench', '/investigations', '/release-review', '/techniques', '/prompts', '/sources', '/challenges']);
  });

  it('answers through Claude Code: streams text, folds tools and resumes the Claude session next time', async () => {
    const chat = TestBed.inject(OrganizerChatStore);
    const sent: { prompt: string; sessionId?: string }[] = [];
    let listener: (e: any) => void = () => {};
    (window as any).mrgoose = { claude: {
      onEvent: (cb: (e: any) => void) => { listener = cb; return () => { listener = () => {}; }; },
      send: async (r: { requestId: string; prompt: string; sessionId?: string }) => {
        sent.push(r);
        queueMicrotask(() => {
          listener({ requestId: r.requestId, type: 'session', sessionId: 'sess-1234-abcd' });
          listener({ requestId: 'someone-else', type: 'text', text: 'ignored' });
          listener({ requestId: r.requestId, type: 'text', text: 'Drafted ' });
          if (r.prompt === 'write it') listener({ requestId: r.requestId, type: 'tool', name: 'mcp__mrgoose__arena_write', detail: { slot: 'T7', title: 'Owner forward' } });
          else if (r.prompt === 'refused') { listener({ requestId: r.requestId, type: 'tool', id: 'tu_9', name: 'mcp__mrgoose__arena_write', detail: { title: 'Nope' } }); listener({ requestId: r.requestId, type: 'toolResult', id: 'tu_9', ok: false }); }
          else listener({ requestId: r.requestId, type: 'tool', name: 'mcp__mrgoose__attempt_prepare' });
          listener({ requestId: r.requestId, type: 'text', text: '#142.' });
          listener({ requestId: r.requestId, type: 'done', ok: true, sessionId: 'sess-1234-abcd' });
        });
        return { ok: true };
      },
      cancel: async () => true, status: async () => ({ installed: true }),
    } };
    try {
      await chat.sendClaude('retry it', { prefix: '[ctx]', label: 'Cancel target order · Slate Fox' });
      expect(sent[0]).toEqual(expect.objectContaining({ prompt: '[ctx]\n\nretry it', sessionId: undefined }));
      expect(chat.view().map(v => [v.type, v.text])).toEqual([['user', 'retry it'], ['assistant', 'Drafted '], ['tool', 'Preparing an attempt'], ['assistant', '#142.'], ['arena', 'Filled in the Arena · not launched']]);
      expect(chat.streaming()).toBe(false);
      await chat.sendClaude('again');
      expect(sent[1].sessionId).toBe('sess-1234-abcd');
      expect(chat.sessions().find(s => s.id === chat.activeId())?.claudeSessionId).toBe('sess-1234-abcd');
      // the simple Arena path: the try's title shows in the tool line and the Arena line
      await chat.sendClaude('write it');
      expect(chat.view().filter(v => v.type === 'tool').at(-1)?.text).toBe('Filling the Arena · Owner forward');
      expect(chat.view().at(-1)).toEqual(expect.objectContaining({ type: 'arena', text: 'Filled in the Arena · Owner forward · not launched' }));
      // a refused write (e.g. no Arena link) never reads "Filled in the Arena"
      await chat.sendClaude('refused');
      expect(chat.view().at(-1)?.type).not.toBe('arena');
    } finally { delete (window as any).mrgoose; }
  });

  it('sends the selected scenario and model with a message but shows only the short label', async () => {
    const chat = TestBed.inject(OrganizerChatStore);
    const backend = TestBed.inject(BackendService) as unknown as { organizerChat: (m: { content: string }[], ...r: unknown[]) => Promise<void> };
    const seen: string[] = [];
    backend.organizerChat = async (messages, _t, _tool, done) => { seen.push(messages[messages.length - 1].content); (done as (ok: boolean) => void)(true); };
    await chat.send('retry it', { prefix: '[Operator context: scenario WB2S4]', label: 'Cancel target order · Slate Fox' });
    expect(seen[0]).toBe('[Operator context: scenario WB2S4]\n\nretry it');
    const last = chat.view().find(v => v.type === 'user')!;
    expect(last.text).toBe('retry it'); expect(last.context).toBe('Cancel target order · Slate Fox');
  });
});
