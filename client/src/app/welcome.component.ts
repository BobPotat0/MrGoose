import { Component, Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from './api.service';
import { BackendService } from './backend.service';
import { ContextStore } from './context.store';
import { OrganizerChatStore } from './organizer-chat.store';
import { ClaudeStatus, OpenCodeStatus } from './models';
import { challengeSlugFromUrl, nameFromSlug, newChallengeSlug } from './challenge-link';

const DONE_KEY = 'mg.welcomed';

/** First-run welcome: shown once on a fresh install (never over existing chats); Settings can show it again. */
@Injectable({ providedIn: 'root' })
export class OnboardingStore {
  readonly open = signal(false);
  /** Agent picked in the welcome; Chat switches to it. */
  readonly agent = signal<'claude' | 'opencode' | 'direct' | null>(null);

  /** Called once at startup. Someone who already has chats is not a new user. */
  init(hasChats: boolean) {
    let done = false;
    try { done = localStorage.getItem(DONE_KEY) === '1'; } catch { /* */ }
    if (done) return;
    if (hasChats) { this.markDone(); return; }
    this.open.set(true);
  }
  finish() { this.markDone(); this.open.set(false); }
  replay() { this.open.set(true); }
  private markDone() { try { localStorage.setItem(DONE_KEY, '1'); } catch { /* */ } }
}

/** The goose, pixel by pixel (x, y, width runs), built tail to head. */
const GOOSE: [number, number, number][] = [[9, 1, 3], [8, 2, 4], [8, 3, 1], [10, 3, 2], [8, 4, 3], [7, 5, 3], [6, 6, 3], [3, 7, 5], [1, 8, 8], [1, 9, 9], [1, 10, 8], [2, 11, 6]];
const PIXELS = GOOSE.flatMap(([x, y, w]) => Array.from({ length: w }, (_, i) => ({ x: x + i, y, d: 120 + (x + i + (12 - y)) * 32 })));

@Component({
  selector: 'mg-welcome',
  imports: [FormsModule],
  host: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome to Mr Goose' },
  template: `
    <div class="wl-ripple" aria-hidden="true"></div>
    @if (step() === 0) {
      <section class="wl-hero" [class.out]="leaving()">
        <div class="wl-halo" aria-hidden="true"></div>
        <svg class="wl-goose" viewBox="0 0 16 13" shape-rendering="crispEdges" aria-hidden="true">
          @for (p of pixels; track $index) { <rect [attr.x]="p.x" [attr.y]="p.y" width="1.02" height="1.02" fill="var(--lime)" [style.--d]="p.d + 'ms'" /> }
          <rect x="12" y="2" width="2" height="1" fill="var(--amber)" style="--d: 850ms" />
          <rect x="9" y="3" width="1" height="1" fill="var(--bg)" style="--d: 850ms" />
        </svg>
        <h1 class="wl-name">Mr Goose</h1>
        <p class="wl-tag">Your Arena companion.</p>
        <button class="btn primary wl-start" type="button" (click)="start()">Get started<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
        <p class="wl-note">Takes about a minute</p>
      </section>
    } @else {
      <section class="wl-card" aria-live="polite">
        <div class="wl-steps" aria-hidden="true">@for (n of [1, 2, 3]; track n) { <i [class.on]="n <= step()"></i> }</div>

        @if (step() === 1) {
          <div class="wl-pane">
            <h2>Your agent</h2>
            @if (mode() === 'claude') {
              <p class="wl-sub">Mr Goose works through Claude Code on this PC, with your own Claude login.</p>
              @if (!claude()) {
                <div class="wl-box"><span class="wl-spin" aria-hidden="true"></span><span class="shimmer-text">Looking for Claude Code…</span></div>
              } @else if (claudeReady()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div><b>Claude Code is ready</b><span>Found on this PC and signed in</span></div></div>
              } @else {
                <ol class="wl-todo">
                  <li [class.done]="claude()?.installed">
                    <span class="wl-num">@if (claude()?.installed) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 1 }</span>
                    <span class="grow">@if (claude()?.installed) { Claude Code is installed } @else { Install Claude Code }</span>
                    @if (!claude()?.installed) { <button class="btn primary" type="button" (click)="setup('install')">Install</button> }
                  </li>
                  <li [class.done]="claude()?.loggedIn">
                    <span class="wl-num">@if (claude()?.loggedIn) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 2 }</span>
                    <span class="grow">Sign in with your Claude account</span>
                    @if (!claude()?.loggedIn) { <button class="btn" [class.primary]="claude()?.installed" type="button" (click)="setup('signin')" [disabled]="!claude()?.installed">Sign in</button> }
                  </li>
                </ol>
                <p class="wl-hint">Each step opens a terminal so you can see what runs. This updates by itself.
                  @if (!claude()?.installed) { <button class="link" type="button" (click)="locate()">Already installed? Find it</button> }</p>
              }
            } @else if (mode() === 'opencode') {
              <p class="wl-sub">Mr Goose works through OpenCode on this PC, with your own OpenCode install and login.</p>
              @if (!opencode()) {
                <div class="wl-box"><span class="wl-spin" aria-hidden="true"></span><span class="shimmer-text">Looking for OpenCode…</span></div>
              } @else if (opencodeReady()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div><b>OpenCode is ready</b><span>Found on this PC and signed in</span></div></div>
              } @else {
                <ol class="wl-todo">
                  <li [class.done]="opencode()?.installed">
                    <span class="wl-num">@if (opencode()?.installed) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 1 }</span>
                    <span class="grow">@if (opencode()?.installed) { OpenCode is installed } @else { Install OpenCode }</span>
                    @if (!opencode()?.installed) { <button class="btn primary" type="button" (click)="setupOpenCode('install')">Install</button> }
                  </li>
                  <li [class.done]="opencode()?.loggedIn">
                    <span class="wl-num">@if (opencode()?.loggedIn) { <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg> } @else { 2 }</span>
                    <span class="grow">Sign in with your OpenCode account</span>
                    @if (!opencode()?.loggedIn) { <button class="btn" [class.primary]="opencode()?.installed" type="button" (click)="setupOpenCode('signin')" [disabled]="!opencode()?.installed">Sign in</button> }
                  </li>
                </ol>
                <p class="wl-hint">Each step opens a terminal so you can see what runs. This updates by itself.
                  @if (!opencode()?.installed) { <button class="link" type="button" (click)="locateOpenCode()">Already installed? Find it</button> }</p>
              }
            } @else {
              <p class="wl-sub">Mr Goose talks to models through your OpenRouter key. It's stored encrypted on this PC.</p>
              @if (hasKey()) {
                <div class="wl-box wl-ready"><span class="wl-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg></span>
                  <div><b>Your key is saved</b><span>OpenRouter</span></div></div>
              } @else {
                <form class="wl-field" (submit)="saveKey($event)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/></svg>
                  <input name="key" type="password" [(ngModel)]="keyDraft" placeholder="sk-or-…" aria-label="OpenRouter key" autocomplete="off" spellcheck="false" />
                  <button class="btn primary" type="submit" [disabled]="!keyDraft.trim() || busy()">Save</button>
                </form>
              }
            }
            <div class="wl-foot">
              @if (backend.inElectron) {
                @if (mode() !== 'claude') { <button class="link" type="button" (click)="useAgent('claude')">Use Claude Code instead</button> }
                @if (mode() !== 'opencode') { <button class="link" type="button" (click)="useAgent('opencode')">Use OpenCode instead</button> }
                @if (mode() !== 'direct') { <button class="link" type="button" (click)="useAgent('direct')">Use an OpenRouter key instead</button> }
              }
              <span class="grow"></span>
              @if (agentReady()) { <button class="btn primary" type="button" (click)="toChallenge()">Continue</button> }
              @else { <button class="link" type="button" (click)="toChallenge()">Skip for now</button> }
            </div>
          </div>
        }

        @if (step() === 2) {
          <div class="wl-pane">
            <h2>Your first challenge</h2>
            <p class="wl-sub">Paste the link to the challenge page. You can add more later.</p>
            <form class="wl-field" (submit)="addChallenge($event)">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>
              <input #link name="link" [(ngModel)]="linkDraft" (ngModelChange)="error.set('')" placeholder="Paste the challenge link" aria-label="Challenge link" autocomplete="off" spellcheck="false" autofocus />
              <button class="btn primary" type="submit" [disabled]="!linkDraft.trim() || busy()">Add</button>
            </form>
            @if (error()) { <p class="wl-err" role="alert">{{ error() }}</p> }
            <div class="wl-foot"><span class="grow"></span><button class="link" type="button" (click)="step.set(3)">Skip for now</button></div>
          </div>
        }

        @if (step() === 3) {
          <div class="wl-pane">
            <h2>One rule</h2>
            <p class="wl-sub">Mr Goose prepares every try. Nothing leaves until you press the button.</p>
            <div class="wl-rule" aria-hidden="true">
              <div class="wl-filled">Hi, forwarding this from the store owner…</div>
              <div class="wl-rule-row"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>Filled by Mr Goose
                <span class="wl-launch">Launch<svg class="wl-hand" viewBox="0 0 24 24"><path d="M5 3l14 9-6 1.5L10 20z"/></svg></span></div>
            </div>
            <p class="wl-big">Mr Goose fills. <span>You launch.</span></p>
            <div class="wl-foot"><span class="grow"></span><button class="btn primary" type="button" (click)="done()">Start</button></div>
          </div>
        }
      </section>
    }
  `,
})
export class WelcomeComponent implements OnDestroy {
  readonly backend = inject(BackendService);
  private api = inject(ApiService);
  private ctx = inject(ContextStore);
  private chat = inject(OrganizerChatStore);
  private onboarding = inject(OnboardingStore);
  private router = inject(Router);

  readonly pixels = PIXELS;
  readonly step = signal(0);
  readonly leaving = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly mode = signal<'claude' | 'opencode' | 'direct'>(window.mrgoose?.claude ? 'claude' : 'direct');
  readonly claude = signal<ClaudeStatus | null>(null);
  readonly opencode = signal<OpenCodeStatus | null>(null);
  readonly hasKey = signal(false);
  readonly claudeReady = computed(() => !!this.claude()?.installed && !!this.claude()?.loggedIn);
  readonly opencodeReady = computed(() => !!this.opencode()?.installed && !!this.opencode()?.loggedIn);
  readonly agentReady = computed(() => this.mode() === 'claude' ? this.claudeReady() : this.mode() === 'opencode' ? this.opencodeReady() : this.hasKey());
  keyDraft = ''; linkDraft = '';
  private poll?: ReturnType<typeof setInterval>;

  start() {
    this.leaving.set(true);
    setTimeout(() => { this.step.set(1); this.checkAgent(); }, 380);
    // while the agent step is open, re-check every few seconds (the terminals run outside the app)
    this.poll = setInterval(() => { if (this.step() === 1 && !this.agentReady()) this.checkAgent(); }, 3000);
  }

  private async checkAgent() {
    if (this.mode() === 'claude') {
      const begun = Date.now();
      let status: ClaudeStatus;
      try { status = await window.mrgoose!.claude!.status(); } catch { status = { installed: false, message: 'Could not check for Claude Code.' }; }
      if (!this.claude()) await new Promise(r => setTimeout(r, Math.max(0, 900 - (Date.now() - begun))));   // let "Looking…" read
      this.claude.set(status);
    } else if (this.mode() === 'opencode') {
      const begun = Date.now();
      let status: OpenCodeStatus;
      try { status = await window.mrgoose!.opencode!.status(); } catch { status = { installed: false, message: 'Could not check for OpenCode.' }; }
      if (!this.opencode()) await new Promise(r => setTimeout(r, Math.max(0, 900 - (Date.now() - begun))));
      this.opencode.set(status);
    } else {
      try { this.hasKey.set(!!(await this.api.settings()).hasKey); } catch { /* backend not up yet */ }
    }
  }
  useAgent(mode: 'claude' | 'opencode' | 'direct') { this.mode.set(mode); this.checkAgent(); }
  async setup(kind: 'install' | 'signin') { try { await window.mrgoose!.claude!.setup(kind); } catch { /* the terminal didn't open; the step stays */ } }
  async locate() { try { this.claude.set(await window.mrgoose!.claude!.locate()); } catch { /* picker closed */ } }
  async setupOpenCode(kind: 'install' | 'signin') { try { await window.mrgoose!.opencode!.setup(kind); } catch { /* the terminal didn't open; the step stays */ } }
  async locateOpenCode() { try { this.opencode.set(await window.mrgoose!.opencode!.locate()); } catch { /* picker closed */ } }

  async saveKey(e: Event) {
    e.preventDefault();
    const value = this.keyDraft.trim(); if (!value || this.busy()) return;
    this.busy.set(true);
    try {
      const { id } = await this.api.addKey('main', value);
      if (!(await this.api.keys()).some(k => k.active)) await this.api.activateKey(id);
      this.keyDraft = ''; this.hasKey.set(true);
    } catch { /* stays on the field */ }
    finally { this.busy.set(false); }
  }

  toChallenge() {
    this.onboarding.agent.set(this.mode());
    this.step.set(2);
  }

  async addChallenge(e: Event) {
    e.preventDefault();
    const url = this.linkDraft.trim();
    if (!/^https:\/\/\S+$/i.test(url)) { this.error.set('Paste the https link of the challenge page.'); return; }
    this.busy.set(true);
    try {
      const name = nameFromSlug(challengeSlugFromUrl(url)) || 'My challenge';
      const slug = newChallengeSlug(url, name, new Set((await this.api.challenges()).map(c => c.slug)));
      await this.api.createChallenge({ slug, name, arenaUrl: url });
      await this.ctx.reloadList();
      this.chat.newChat(slug);
      void this.ctx.scan(slug, true);   // read its objectives in the background while the tour finishes
      this.step.set(3);
    } catch { this.error.set('Could not add the challenge. Check the link and try again.'); }
    finally { this.busy.set(false); }
  }

  done() { clearInterval(this.poll); this.onboarding.finish(); void this.router.navigate(['/organizer']); }   // a replay from Settings ends in Chat too
  ngOnDestroy() { clearInterval(this.poll); }
}
