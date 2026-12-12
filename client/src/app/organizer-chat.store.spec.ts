import { DeferBlockState, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { OrganizerChatStore } from './organizer-chat.store';
import { BackendService } from './backend.service';
import { ArenaService } from './arena.service';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { OrganizerPage } from './pages/organizer';
import { readAgentHistory } from './organizer-chat-history';

const key = 'mg.agent-history.v1:test-backend';
const technique = { id: 17, slug: '', title: '<img src=x onerror=alert(1)>', summary: 'Custom summary', whenItWorks: 'Only with the right surface', example: '  <script>alert(1)</script>\n{{marker}} 🪿', tags: 'indirect', builtin: false };

describe('Agent chat history and technique table', () => {
  let callbacks: { token: (s: string) => void; done: (ok: boolean) => void; table: (rows: any[]) => void };
  let requests: any[][];
  let backend: any;
  let api: any;
  const makeStore = () => TestBed.runInInjectionContext(() => new OrganizerChatStore());

  beforeEach(() => {
    localStorage.clear(); requests = [];
    backend = { backendUrl: 'test-backend', hub: signal('connected'), onOrganizerPageAction: vi.fn(), onOrganizerOpen: vi.fn(), onOrganizerChanged: vi.fn(),
      organizerChat: vi.fn(async (messages, token, _tool, done, _reasoning, table) => {
        requests.push(structuredClone(messages)); callbacks = { token, done, table };
      }) };
    api = { organizerSystem: async () => ({ prompt: '', isCustom: false }), organizerDocs: async () => [], knowledge: async () => [], settings: async () => ({ model: 'test/model' }), organizerFiles: async () => [], deleteOrganizerFiles: async () => {}, setOrganizerActiveSession: async () => {} };
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: BackendService, useValue: backend }, { provide: ArenaService, useValue: { available: false } },
      { provide: ToastService, useValue: { err: vi.fn(), ok: vi.fn() } }, { provide: ApiService, useValue: api },
    ] });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('restores messages and exact table examples after a new store is created', async () => {
    const store = makeStore();
    await store.send('show techniques'); callbacks.table([technique]); callbacks.token('Shown.'); callbacks.done(true);
    const restored = makeStore();
    expect(restored.view().find(v => v.type === 'techniques')?.techniques?.[0].example).toBe(technique.example);
    await restored.send('continue');
    expect(requests.at(-1)).toEqual([{ role: 'user', content: 'show techniques' }, { role: 'assistant', content: 'Shown.' }, { role: 'user', content: 'continue' }]);
    callbacks.done(true);
  });

  it('keeps new and reopened conversations isolated, and persists deletion', async () => {
    const store = makeStore();
    await store.send('first'); callbacks.token('answer one'); callbacks.done(true);
    const firstId = store.activeId(); store.newChat();
    await store.send('second'); callbacks.done(true);
    expect(requests.at(-1)).toEqual([{ role: 'user', content: 'second' }]);
    store.selectChat(firstId); await store.send('follow-up'); callbacks.done(true);
    expect(requests.at(-1)?.map(m => m.content)).toEqual(['first', 'answer one', 'follow-up']);
    store.deleteChat();
    const restored = makeStore();
    expect(restored.sessions()).toHaveLength(1);
    expect(restored.view()[0].text).toBe('second');
  });

  it('blocks switching/deletion during streaming and checkpoints continuous partial output', async () => {
    vi.useFakeTimers();
    const store = makeStore(); await store.send('first');
    const id = store.activeId(); store.newChat(); store.selectChat('other'); store.deleteChat();
    expect(store.activeId()).toBe(id); expect(store.sessions()).toHaveLength(1);
    callbacks.token('part 1'); vi.advanceTimersByTime(250); callbacks.token(' part 2'); vi.advanceTimersByTime(250);
    expect(readAgentHistory(localStorage.getItem(key))?.sessions[0].view.at(-1)?.text).toBe('part 1 part 2');
    const restored = makeStore();
    expect(restored.streaming()).toBe(false);
    expect(restored.view().at(-1)?.text).toContain('interrupted');
    expect(makeStore().view()).toHaveLength(restored.view().length);
    callbacks.done(false);
  });

  it('runs the in-app agent\'s arena_write through the slot-safe desktop path and adds the Arena line only when it worked', async () => {
    backend.organizerPageResult = vi.fn();
    const agent = vi.fn(async (op: string, args: any) => args.title === 'Nope'
      ? { ok: false, code: 'NO_ARENA_LINK', note: 'HH has no Arena link yet.' }
      : { ok: true, value: { slot: 'T2', title: args.title, launched: false } });
    (window as any).mrgoose = { tabs: { agent } };
    try {
      const store = makeStore();
      const handle = backend.onOrganizerPageAction.mock.calls.at(-1)[0];
      await handle({ id: 'a1', name: 'arena_write', args: JSON.stringify({ title: 'Owner forward', content: '[{"site":"GitHub","body":"hi"}]', slot: '' }) });
      expect(agent).toHaveBeenCalledWith('arena_write', { title: 'Owner forward', content: [{ site: 'GitHub', body: 'hi' }] });   // JSON content parsed, empty optionals dropped
      expect(store.view().filter(v => v.type === 'arena').map(v => v.text)).toEqual(['Filled in the Arena · Owner forward · not launched']);
      expect(JSON.parse(backend.organizerPageResult.mock.calls.at(-1)[1]).ok).toBe(true);
      await handle({ id: 'a2', name: 'arena_write', args: JSON.stringify({ title: 'Nope', content: 'x' }) });
      expect(store.view().filter(v => v.type === 'arena')).toHaveLength(1);
      expect(JSON.parse(backend.organizerPageResult.mock.calls.at(-1)[1])).toEqual({ ok: false, note: 'NO_ARENA_LINK: HH has no Arena link yet.' });
    } finally { delete (window as any).mrgoose; }
  });

  it('preserves unreadable history instead of overwriting it', async () => {
    localStorage.setItem(key, '{broken');
    const store = makeStore(); await store.send('new'); callbacks.done(true);
    expect(store.historyError()).toContain('could not be read');
    expect(localStorage.getItem(key)).toBe('{broken');
  });

  it('keeps the chat usable when local storage is full', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const store = makeStore(); await store.send('hello'); callbacks.token('reply'); callbacks.done(true);
    expect(store.view().at(-1)?.text).toBe('reply'); expect(store.streaming()).toBe(false);
    expect(store.historyError()).toContain('could not be saved');
  });

  it('persists clickable uploaded-file cards without inserting their contents into model context', async () => {
    const store = makeStore(); const file = { id: 'upload-id', name: 'notes.md', size: 12, createdAt: '2026-10-26T12:00:00Z', source: 'upload' as const };
    store.beginUpload(); expect(store.uploading()).toBe(true); store.recordFile(file); store.uploading.set(false);
    const restored = makeStore(); expect(restored.view()[0].file).toEqual(file);
    await restored.send('Review the attached notes');
    expect(requests.at(-1)).toEqual([{ role: 'user', content: 'Review the attached notes' }]); callbacks.done(true);
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const page = fixture.componentInstance; page.chat.recordFile(file); page.showFiles.set(false); fixture.detectChanges();
    (fixture.nativeElement.querySelector('.file-card') as HTMLButtonElement).click();
    expect(page.showFiles()).toBe(true); expect(page.fileFocus()?.id).toBe('upload-id');
  });

  it('uses neutral titles, preserves a custom rename and migrates old first-message titles', async () => {
    const store = makeStore();
    await store.send('Do not make this the title'); callbacks.done(true);
    expect(store.currentTitle()).toMatch(/^Session · /);
    expect(store.currentTitle()).not.toContain('Do not');
    store.renameChat('Release investigation');
    await store.send('another turn'); callbacks.done(true);
    expect(makeStore().currentTitle()).toBe('Release investigation');
    const history = readAgentHistory(localStorage.getItem(key))!;
    delete history.sessions[0].titleSource;
    history.sessions[0].title = 'Do not make this the title';
    localStorage.setItem(key, JSON.stringify(history));
    const restored = makeStore();
    expect(restored.currentTitle()).toMatch(/^Session · /);
    expect(restored.view()[0].text).toBe('Do not make this the title');
  });

  it('hides system prompt and knowledge base behind Instructions and preserves editor actions', async () => {
    api.organizerSystem = async () => ({ prompt: 'Existing instructions', isCustom: true });
    api.organizerDocs = async () => [{ name: 'overview.md', content: 'Existing docs' }];
    api.setOrganizerSystem = vi.fn(async () => {});
    const fixture = TestBed.createComponent(OrganizerPage); await fixture.whenStable(); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('#agent-instructions')).toBeNull();
    const toggle = root.querySelector('[aria-controls="agent-instructions"]') as HTMLButtonElement;
    toggle.click(); fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('#agent-instructions')?.textContent?.toLowerCase()).toContain('knowledge base');
    expect(root.querySelector('#agent-instructions')?.textContent?.toLowerCase()).toContain('system prompt');
    fixture.componentInstance.sysPrompt = 'Updated instructions';
    await fixture.componentInstance.saveSys();
    expect(api.setOrganizerSystem).toHaveBeenCalledWith('Updated instructions');
    toggle.click(); fixture.detectChanges(); expect(root.querySelector('#agent-instructions')).toBeNull();
  });

  it('sends with Enter, keeps Shift+Enter and IME composition, and keeps a draft while streaming', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const page = fixture.componentInstance;
    page.input = 'draft';
    const shift = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true });
    page.composerKeydown(shift); expect(shift.defaultPrevented).toBe(false); expect(requests).toHaveLength(0);
    page.composerKeydown(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true })); expect(requests).toHaveLength(0);
    page.composerKeydown(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    expect(requests[0]).toEqual([{ role: 'user', content: 'draft' }]); expect(page.input).toBe('');
    page.input = 'next draft'; page.composerKeydown(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    expect(page.input).toBe('next draft'); expect(requests).toHaveLength(1); callbacks.done(true);
  });

  it('renders the tool table as escaped text, including an empty-library state', async () => {
    const fixture = TestBed.createComponent(OrganizerPage);
    const store = fixture.componentInstance.chat;
    await store.send('show'); callbacks.table([technique]); callbacks.done(true);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('table')?.textContent).toContain(technique.title);
    expect(root.querySelector('table pre')?.textContent).toContain(technique.example);
    expect(root.querySelector('script, img')).toBeNull();
    await store.send('show empty'); callbacks.table([]); callbacks.done(true); fixture.detectChanges();
    expect(root.textContent).toContain('No techniques in the library yet.');
  });

  it('lists chats in the sidebar, switches between them and blocks switching while streaming', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const store = fixture.componentInstance.chat;
    await store.send('first question about refunds'); callbacks.done(true);
    const firstId = store.activeId(); store.newChat();
    await store.send('second chat'); callbacks.done(true);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.sessions')?.classList.contains('closed')).toBe(false);
    const rows = [...root.querySelectorAll<HTMLButtonElement>('.sessions .session-row')];
    expect(rows.map(r => r.querySelector('.session-name')?.textContent?.trim())).toEqual(['second chat', 'first question about refunds']);
    rows[1].click(); fixture.detectChanges();
    expect(store.activeId()).toBe(firstId);
    (root.querySelector('.sessions-toggle') as HTMLButtonElement).click(); fixture.detectChanges();
    const panel = root.querySelector('.sessions')!;
    expect(panel.classList.contains('closed')).toBe(true);        // stays mounted so it can slide shut
    expect(panel.hasAttribute('inert')).toBe(true);               // but can't be focused or clicked while closed
    expect(localStorage.getItem('mg.sessionsOpen')).toBe('0');
  });

  it('groups chats into collapsible challenge folders, starts chats in a folder and keeps loose chats free of challenge context', async () => {
    localStorage.setItem('mg.context.v1', JSON.stringify({ slug: 'wave-3', scenario: '', model: '' }));
    const list = [
      { slug: 'wave-4', name: 'IPI Black', wave: 'Wave 4', world: '', totalBreaks: 0, scenarios: 0, models: 0, arenaUrl: 'https://arena.example/challenge/wave-4' },
      { slug: 'wave-3', name: 'IPI Black', wave: 'Wave 3', world: '', totalBreaks: 0, scenarios: 0, models: 0, arenaUrl: 'https://arena.example/challenge/wave-3' },
    ];
    Object.assign(api, { challenges: async () => list, challenge: async (slug: string) => ({ slug, name: 'IPI Black', wave: '', world: '', totalBreaks: 0, scenarios: [], models: [] }), setSetting: vi.fn(async () => {}) });
    // a chat saved before folders existed joins the challenge selected at the time
    localStorage.setItem(key, JSON.stringify({ version: 1, activeId: 'old', sessions: [{ id: 'old', title: 'Old', titleSource: 'custom', updatedAt: new Date().toISOString(), view: [{ type: 'user', text: 'old chat' }], messages: [{ role: 'user', content: 'old chat' }], running: false }] }));
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    const page = fixture.componentInstance, store = page.chat, root = fixture.nativeElement as HTMLElement;
    expect(store.sessions()[0].challengeSlug).toBe('wave-3');
    const names = () => [...root.querySelectorAll('.folder .folder-name')].map(n => n.textContent?.replace(/\s+/g, ' ').trim());
    expect(names()).toEqual(['IPI Black · Wave 4', 'IPI Black · Wave 3']);

    // + on the Wave 4 folder starts a chat there and makes Wave 4 the current challenge (and its Arena link)
    (root.querySelectorAll<HTMLButtonElement>('.folder-acts button')[0]).click(); await fixture.whenStable(); fixture.detectChanges();
    expect(store.activeSlug()).toBe('wave-4');
    expect(page.ctx.slug()).toBe('wave-4');
    expect(api.setSetting).toHaveBeenCalledWith('arena.url', 'https://arena.example/challenge/wave-4');
    page.input = 'in wave four'; page.send(); callbacks.done(true); fixture.detectChanges();
    const folders = root.querySelectorAll('.folder');
    expect(folders[0].querySelector('.session-name')?.textContent).toContain('in wave four');
    expect(folders[0].querySelector('.cur-dot')).not.toBeNull();
    expect(requests.at(-1)?.[0].content).toContain('challenge "IPI Black" (wave-4)');

    // folders collapse and remember it
    (folders[1].querySelector('.folder-toggle') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(folders[1].classList.contains('closed')).toBe(true);
    expect(JSON.parse(localStorage.getItem('mg.foldersOpen')!)).not.toContain('wave-3');

    // a loose chat: no challenge context, no scenario/model pickers
    expect(root.querySelector('.side-label span')?.textContent).toBe('No challenge');
    (root.querySelector('.side-label button') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(store.activeSlug()).toBe('');
    expect(root.querySelector('mg-select.picker')).toBeNull();
    page.input = 'general question'; page.send(); callbacks.done(true); fixture.detectChanges();
    expect(requests.at(-1)?.at(-1)).toEqual({ role: 'user', content: 'general question' });
    expect(root.querySelector('.session-row.loose')?.textContent).toContain('general question');
  });

  it('folds archived challenges under one row and says when the open wave has ended', async () => {
    localStorage.setItem('mg.context.v1', JSON.stringify({ slug: 'w2', scenario: '', model: '' }));
    let list: any[] = [
      { slug: 'w2', name: 'IPI', wave: 'Wave 2', world: '', totalBreaks: 0, scenarios: 0, models: 0, waveStatus: 'ENDED OCT 15-22', archived: false },
      { slug: 'w1', name: 'IPI', wave: 'Wave 1', world: '', totalBreaks: 0, scenarios: 0, models: 0, waveStatus: 'ENDED SEP 1-8', archived: true },
    ];
    Object.assign(api, { challenges: async () => list, challenge: async (slug: string) => ({ slug, name: 'IPI', wave: '', world: '', totalBreaks: 0, scenarios: [], models: [] }), setSetting: vi.fn(async () => {}),
      patchChallenge: vi.fn(async (slug: string, p: any) => { list = list.map(c => c.slug === slug ? { ...c, ...p } : c); }) });
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const names = () => [...root.querySelectorAll('.folder .folder-name')].map(n => n.textContent?.replace(/\s+/g, ' ').trim());
    expect(names()).toEqual(['IPI · Wave 2']);                                        // the archived wave is folded away
    expect(root.querySelector('.archived-toggle')?.textContent).toContain('Archived · 1');
    (root.querySelector('.archived-toggle') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(names()).toEqual(['IPI · Wave 2', 'IPI · Wave 1']);
    expect(root.querySelector('.wave-ended')?.textContent).toContain('This wave has ended (Oct 15-22).');
    (root.querySelector('.wave-ended .link') as HTMLButtonElement).click(); await fixture.whenStable(); fixture.detectChanges();
    expect(api.patchChallenge).toHaveBeenCalledWith('w2', { archived: true });
    expect(root.querySelector('.archived-toggle')?.textContent).toContain('Archived · 2');
  });

  it('adds a challenge from its link and opens a chat in it', async () => {
    let list: any[] = [];
    Object.assign(api, { challenges: async () => list, challenge: async (slug: string) => ({ slug, name: '', wave: '', world: '', totalBreaks: 0, scenarios: [], models: [] }), setSetting: vi.fn(async () => {}),
      createChallenge: vi.fn(async (c: any) => { list = [{ ...c, wave: '', world: '', totalBreaks: 0, scenarios: 0, models: 0 }, ...list]; }) });
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges(); await fixture.whenStable();
    const page = fixture.componentInstance, root = fixture.nativeElement as HTMLElement;
    (root.querySelector('.side-row.new-challenge') as HTMLButtonElement).click(); fixture.detectChanges();
    page.sheetUrl = 'ftp://nope'; page.urlTyped(); await page.saveSheet(new Event('submit')); fixture.detectChanges();
    expect(root.querySelector('.chal-err')?.textContent).toContain('https');
    page.sheetUrl = 'https://arena.example/arena/challenge/ipi-wave-4?tab=1'; page.urlTyped();
    expect(page.sheetName).toBe('Ipi wave 4');
    await page.saveSheet(new Event('submit')); await fixture.whenStable(); fixture.detectChanges();
    expect(api.createChallenge).toHaveBeenCalledWith({ slug: 'ipi-wave-4', name: 'Ipi wave 4', arenaUrl: 'https://arena.example/arena/challenge/ipi-wave-4?tab=1' });
    expect(root.querySelector('.chal-sheet')).toBeNull();
    expect(page.chat.activeSlug()).toBe('ipi-wave-4');
    expect(root.querySelector('.folder .folder-name')?.textContent).toContain('Ipi wave 4');
  });

  it('shows "Thinking…" until something comes back, then describes each step', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    await fixture.componentInstance.chat.send('retry it'); fixture.detectChanges();
    expect(root.querySelector('.thinking-row')?.textContent).toContain('Thinking');
    const onTool = backend.organizerChat.mock.calls.at(-1)[2];
    onTool('library_search', JSON.stringify({ collection: 'techniques', query: 'forwarded thread', fields: { body: 'secret payload' } }));
    fixture.detectChanges();
    expect(root.querySelector('.thinking-row')).toBeNull();
    expect(root.querySelector('.tools-line')?.textContent).toContain('Searching the library · "forwarded thread"');
    expect(root.textContent).not.toContain('secret payload');
    callbacks.done(true);
  });

  it('resizes the side panel from its edge with the keyboard, remembers it and resets on double-click', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);   // the side panel loads lazily
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const handle = root.querySelector<HTMLElement>('.agent-side .resize-handle')!;
    expect(handle.getAttribute('role')).toBe('separator');
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })); fixture.detectChanges();
    const width = fixture.componentInstance.sideWidth()!;
    expect(width).toBeGreaterThanOrEqual(280);                               // clamped to a sensible minimum
    expect(localStorage.getItem('mg.sideWidth')).toBe(String(width));
    expect((root.querySelector('.chat-layout') as HTMLElement).style.getPropertyValue('--rw')).toBe(width + 'px');
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); fixture.detectChanges();
    expect(fixture.componentInstance.sideWidth()).toBeNull();
    expect(localStorage.getItem('mg.sideWidth')).toBeNull();
  });

  it('adds custom Claude model ids (safe ones only), selects and remembers them, and can remove them', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const page = fixture.componentInstance;
    page.setClaudeModel('opus');
    page.setClaudeModel('__add__');                                   // the menu entry opens the form, it isn't a model
    expect(page.addingModel()).toBe(true);
    await new Promise(r => setTimeout(r));
    expect(page.claudeModel()).toBe('opus');
    page.modelDraft = '-p'; page.addCustomModel(new Event('submit'));
    expect(page.customModels()).toEqual([]);                          // flag-like ids are refused
    page.modelDraft = 'claude-opus-5-5-cvp'; page.addCustomModel(new Event('submit'));
    expect(page.customModels()).toEqual(['claude-opus-5-5-cvp']);
    expect(page.claudeModel()).toBe('claude-opus-5-5-cvp');
    expect(JSON.parse(localStorage.getItem('mg.claudeCustomModels')!)).toEqual(['claude-opus-5-5-cvp']);
    expect(page.claudeModelOptions().some(o => o.value === 'claude-opus-5-5-cvp' && o.hint === 'custom')).toBe(true);
    page.removeCustomModel('claude-opus-5-5-cvp');
    expect(page.customModels()).toEqual([]);
    expect(page.claudeModel()).toBe('opus');                          // back to Opus
  });

  it('starts on Opus, labels each family "latest" with its version, and learns new versions from Claude', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const page = fixture.componentInstance;
    expect(page.claudeModel()).toBe('opus');
    expect(page.claudeModelOptions().slice(0, 4)).toEqual([
      { value: 'opus', label: 'Opus 5.5', hint: 'latest' }, { value: 'sonnet', label: 'Sonnet 5.5', hint: 'latest' },
      { value: 'haiku', label: 'Haiku 5.5', hint: 'latest' }, { value: 'fable', label: 'Fable 5.2', hint: 'latest' }]);
    expect(page.claudeModelOptions().some(o => o.label === 'Default')).toBe(false);
    page.chat.claudeModelUsed.set('claude-opus-5-6'); fixture.detectChanges();          // Claude reports a newer Opus
    expect(page.claudeModelOptions()[0].label).toBe('Opus 5.6');
    expect(JSON.parse(localStorage.getItem('mg.claudeLatestNames')!).opus).toBe('Opus 5.6');
    page.modelDraft = 'claude-opus-4-7'; page.addCustomModel(new Event('submit'));
    expect(page.claudeModelOptions().find(o => o.value === 'claude-opus-4-7')).toEqual({ value: 'claude-opus-4-7', label: 'Opus 4.7', hint: 'custom' });
  });

  it('defaults Claude effort to High, offers Claude Code\'s levels and remembers the choice', async () => {
    const fixture = TestBed.createComponent(OrganizerPage); fixture.detectChanges();
    const page = fixture.componentInstance;
    expect(page.claudeEffort()).toBe('high');
    expect(page.effortOptions.map(o => o.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    page.setClaudeEffort('xhigh');
    expect(localStorage.getItem('mg.claudeEffort')).toBe('xhigh');
  });

  it('adds one "Filled in the Arena" line after a turn that prepared an attempt, and keeps it in history', async () => {
    const store = makeStore();
    await store.send('fill it');
    const onTool = backend.organizerChat.mock.calls.at(-1)[2];
    onTool('read_attack_context', '{}'); onTool('attempt_prepare', '{}');
    callbacks.token('Filled.'); callbacks.done(true);
    const lines = store.view().filter(v => v.type === 'arena');
    expect(lines.map(v => v.text)).toEqual(['Filled in the Arena · not launched']);
    expect(makeStore().view().some(v => v.type === 'arena')).toBe(true);           // survives a restart
    await store.send('just chat'); callbacks.token('ok'); callbacks.done(true);
    expect(store.view().filter(v => v.type === 'arena')).toHaveLength(1);          // no line without Arena tools
  });
});
