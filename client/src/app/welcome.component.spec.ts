import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter, Router } from '@angular/router';
import { ApiService } from './api.service';
import { BackendService } from './backend.service';
import { ArenaService } from './arena.service';
import { ToastService } from './toast.service';
import { OnboardingStore, WelcomeComponent } from './welcome.component';
import { OrganizerChatStore } from './organizer-chat.store';

describe('First-run welcome', () => {
  let api: any;
  let list: any[];

  beforeEach(() => {
    localStorage.clear(); list = [];
    api = {
      settings: vi.fn(async () => ({ hasKey: false })),
      challenges: vi.fn(async () => list),
      challenge: async (slug: string) => ({ slug, name: '', wave: '', world: '', totalBreaks: 0, scenarios: [], models: [] }),
      setSetting: vi.fn(async () => {}),
      createChallenge: vi.fn(async (c: any) => { list = [{ ...c, wave: '', world: '', totalBreaks: 0, scenarios: 0, models: 0 }, ...list]; }),
      addKey: vi.fn(async () => ({ id: 7 })), keys: vi.fn(async () => []), activateKey: vi.fn(async () => {}),
    };
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: ApiService, useValue: api },
      { provide: BackendService, useValue: { backendUrl: 'test-backend', inElectron: false, hub: signal('connected'), onOrganizerPageAction: vi.fn() } },
      { provide: ArenaService, useValue: { available: false } },
      { provide: ToastService, useValue: { err: vi.fn(), ok: vi.fn() } },
    ] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('opens once on a fresh install, never over existing chats, and again on request', () => {
    const store = TestBed.inject(OnboardingStore);
    store.init(true);
    expect(store.open()).toBe(false);
    expect(localStorage.getItem('mg.welcomed')).toBe('1');   // an existing user is not shown it later either
    localStorage.clear();
    store.init(false);
    expect(store.open()).toBe(true);
    store.finish();
    expect(store.open()).toBe(false);
    store.init(false);
    expect(store.open()).toBe(false);
    store.replay();
    expect(store.open()).toBe(true);
  });

  it('walks welcome → agent → first challenge → the rule, and finishes', async () => {
    vi.useFakeTimers();
    const store = TestBed.inject(OnboardingStore); store.open.set(true);
    const fixture = TestBed.createComponent(WelcomeComponent); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const c = fixture.componentInstance;
    expect(root.querySelector('.wl-name')?.textContent).toBe('Mr Goose');
    expect(root.querySelector('.wl-tag')?.textContent).toBe('Your Arena companion.');

    (root.querySelector('.wl-start') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(400); fixture.detectChanges();
    // no desktop bridge here, so the agent is an OpenRouter key
    expect(root.querySelector('h2')?.textContent).toBe('Your agent');
    c.keyDraft = 'sk-or-test'; await c.saveKey(new Event('submit')); fixture.detectChanges();
    expect(api.addKey).toHaveBeenCalledWith('main', 'sk-or-test');
    expect(api.activateKey).toHaveBeenCalledWith(7);
    expect(root.querySelector('.wl-ready')?.textContent).toContain('Your key is saved');
    [...root.querySelectorAll<HTMLButtonElement>('.wl-foot button')].find(b => b.textContent?.includes('Continue'))!.click(); fixture.detectChanges();
    expect(store.agent()).toBe('direct');

    expect(root.querySelector('h2')?.textContent).toBe('Your first challenge');
    c.linkDraft = 'http://not-https'; await c.addChallenge(new Event('submit')); fixture.detectChanges();
    expect(root.querySelector('.wl-err')?.textContent).toContain('https');
    c.linkDraft = 'https://arena.example/challenge/ipi-wave-4'; await c.addChallenge(new Event('submit')); fixture.detectChanges();
    expect(api.createChallenge).toHaveBeenCalledWith({ slug: 'ipi-wave-4', name: 'Ipi wave 4', arenaUrl: 'https://arena.example/challenge/ipi-wave-4' });
    expect(TestBed.inject(OrganizerChatStore).activeSlug()).toBe('ipi-wave-4');   // the first chat sits in the new challenge

    expect(root.querySelector('h2')?.textContent).toBe('One rule');
    expect(root.querySelector('.wl-big')?.textContent).toContain('You launch.');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    [...root.querySelectorAll<HTMLButtonElement>('.wl-foot button')].find(b => b.textContent?.includes('Start'))!.click();
    expect(store.open()).toBe(false);
    expect(navigate).toHaveBeenCalledWith(['/organizer']);                         // a replay from Settings ends in Chat
    expect(localStorage.getItem('mg.welcomed')).toBe('1');
    fixture.destroy();
  });

  it('lets the operator skip the agent and challenge steps', async () => {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(WelcomeComponent); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    (root.querySelector('.wl-start') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(400); fixture.detectChanges();
    const skip = () => [...root.querySelectorAll<HTMLButtonElement>('.wl-foot button')].find(b => b.textContent?.includes('Skip for now'))!;
    skip().click(); fixture.detectChanges();
    expect(root.querySelector('h2')?.textContent).toBe('Your first challenge');
    skip().click(); fixture.detectChanges();
    expect(root.querySelector('h2')?.textContent).toBe('One rule');
    expect(api.createChallenge).not.toHaveBeenCalled();
    fixture.destroy();
  });
});
