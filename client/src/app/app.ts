import { AfterViewInit, Component, ElementRef, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { RouterOutlet, RouterLink, RouterLinkActive, Router, NavigationEnd } from '@angular/router';
import { BackendService } from './backend.service';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { DesktopUpdate, UsageInfo } from './models';
import { OrganizerChatStore } from './organizer-chat.store';
import { ContextStore } from './context.store';
import { ArenaService } from './arena.service';
import { OnboardingStore, WelcomeComponent } from './welcome.component';
import { ConfirmHostComponent } from './ui/dialog.component';
import { RemoteControlService } from './remote-control.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, WelcomeComponent, ConfirmHostComponent],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements AfterViewInit {
  readonly backend = inject(BackendService);
  readonly toast = inject(ToastService);
  private api = inject(ApiService);
  readonly chat = inject(OrganizerChatStore);
  readonly ctx = inject(ContextStore);
  readonly arena = inject(ArenaService);
  readonly router = inject(Router);
  readonly onboarding = inject(OnboardingStore);
  readonly remote = inject(RemoteControlService);

  readonly needsKey = signal(false);
  /** Release state from the desktop updater (GitHub releases), pushed on every change. */
  readonly update = signal<DesktopUpdate | null>(null);
  /** The update pop-up: shown when a new version is found, while it downloads and when it is ready. "Later" / "Hide"
   *  puts it away for that step only (it comes back when the download is done, and at the next start). */
  private readonly updateHidden = signal('');
  readonly updatePop = computed(() => { const u = this.update(); return u && ['available', 'downloading', 'ready'].includes(u.state) && this.updateHidden() !== u.state ? u : null; });
  hideUpdate() { const u = this.update(); if (u) this.updateHidden.set(u.state); }
  async restartForUpdate() { await window.mrgoose?.app?.installUpdate(true); }
  async updateAction() {
    const app = window.mrgoose?.app; const u = this.update(); if (!app || !u) return;
    this.updateHidden.set('');   // the top-bar button brings the pop-up back
    if (u.state === 'available') this.update.set(await app.downloadUpdate());
    // when it is ready the button only brings the pop-up back: the restart is asked there, once
  }
  readonly usage = signal<UsageInfo | null>(null);
  /** Position of the sliding highlight under Chat / Analyze (hidden on Settings). */
  readonly pill = signal({ x: 0, w: 0, show: false });
  @ViewChild('tabs') private tabsEl?: ElementRef<HTMLElement>;
  ngAfterViewInit() { this.placePill(); void document.fonts?.ready.then(() => this.placePill()); }
  private placePill() {
    requestAnimationFrame(() => {
      const which = this.inChat() ? 'chat' : this.inAnalyze() ? 'analyze' : '';
      const tab = which ? this.tabsEl?.nativeElement.querySelector<HTMLElement>(`[data-tab="${which}"]`) : null;
      this.pill.set(tab ? { x: tab.offsetLeft, w: tab.offsetWidth, show: true } : { ...this.pill(), show: false });
    });
  }
  private readonly url = signal(this.router.url);

  /** Everything except Chat and Settings lives under Analyze. */
  readonly libOpen = signal(false);
  readonly analyzeNav = [
    { path: 'analyze', label: 'Overview' },
    { path: 'cockpit', label: 'Cockpit' },
    { path: 'release-review', label: 'Release review' },
  ];
  readonly libraryNav = [
    { path: 'techniques', label: 'Techniques' },
    { path: 'prompts', label: 'Prompts' },
    { path: 'sources', label: 'Sources' },
    { path: 'challenges', label: 'Challenges' },
  ];
  readonly inAnalyze = computed(() => {
    const first = this.url().split(/[?#]/)[0].split('/').filter(Boolean)[0] ?? '';
    return [...this.analyzeNav, ...this.libraryNav].some(n => n.path === first) || first === 'workbench' || first === 'investigations';
  });
  readonly inChat = computed(() => this.url().startsWith('/organizer'));
  readonly connected = computed(() => this.backend.health() === 'ok' && this.backend.hub() === 'connected');


  constructor() {
    this.remote.init();
    // the agent reads and writes only the Arena page of the challenge whose chat folder is open
    effect(() => {
      const slug = this.chat.activeSlug(), c = this.ctx.challenges().find(x => x.slug === slug);
      void window.mrgoose?.tabs?.bindChallenge?.(slug ? { slug, name: c?.name ?? slug, arenaUrl: c?.arenaUrl ?? '' } : null);
    });
    this.onboarding.init(this.chat.sessions().length > 0);
    const app = window.mrgoose?.app;
    if (app) {
      void app.info().then(i => { if (i.updates) this.update.set(i.updates); }).catch(() => {});
      app.onUpdate?.(state => this.update.set(state));
    }
    this.router.events.subscribe(e => { if (e instanceof NavigationEnd) { this.url.set(e.urlAfterRedirects); this.placePill(); } });
    this.backend.init().then(() => this.refresh());
    setInterval(() => this.refresh(), 15000);   // re-check so the key banner / usage stay current
  }
  // ctx.load() is a no-op once challenges have loaded, so this also retries a load that failed at startup.
  private async refresh() { void this.ctx.load(); await this.checkKey(); await this.loadUsage(); }
  private async checkKey() {
    try { this.needsKey.set(!(await this.api.settings()).hasKey); } catch { /* backend down */ }
  }
  private async loadUsage() {
    try { const u = await this.api.usage(); this.usage.set(u); this.needsKey.set(!u.hasKey); } catch { /* backend down */ }
  }
  fmt(n: number | null | undefined) { return n == null ? '—' : '$' + n.toFixed(n < 1 ? 4 : 2); }
  /** Phone mirror controls (top-bar chip while a phone views the Arena). */
  setViewPaused(paused: boolean) { void window.mrgoose?.remote?.setViewPaused(paused); }
  stopView() { void window.mrgoose?.remote?.stopView(); }
}
