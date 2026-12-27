import { Component, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, keySaveError } from '../api.service';
import { ToastService } from '../toast.service';
import { ClaudeStatus } from '../models';

/**
 * mg-agent-setup — the "wire up the crafting source" card for Find Break, mirroring the Chat tab's
 * setup but self-contained. Given the craft mode it shows only what still needs doing:
 *  - api    → add an OpenRouter key (until one exists)
 *  - claude → install / sign in to Claude Code (until both are done)
 *  - mcp    → the connection details an external client needs
 * Emits (changed) after a key is saved or Claude is set up, so the host can refresh its labels.
 */
@Component({
  selector: 'mg-agent-setup',
  standalone: true,
  imports: [FormsModule],
  template: `
    @if (mode() === 'api') {
      <section class="as-card" aria-label="API — Mr Goose Attacker">
        <div class="as-head"><strong>API · Mr Goose Attacker</strong><span>Crafts via OpenRouter — pays per use.</span></div>
        @if (hasKey() === true && !revealKey()) {
          <div class="as-row as-ready">
            <span class="as-ok">✓ OpenRouter key set (encrypted).</span>
            <span class="grow"></span>
            <button class="btn" type="button" (click)="revealKey.set(true)">Replace key</button>
            <button class="btn" type="button" (click)="configure.emit()">Attacker model ↗</button>
          </div>
        } @else {
          <form class="as-row" (submit)="saveKey($event)">
            <input class="input" type="password" name="orKey" [(ngModel)]="keyDraft" placeholder="sk-or-…" aria-label="OpenRouter API key" autocomplete="off" />
            <button class="btn primary" type="submit" [disabled]="!keyDraft.trim() || saving()">{{ saving() ? 'Saving…' : 'Save key' }}</button>
            @if (hasKey() === true) { <button class="btn ghost" type="button" (click)="revealKey.set(false); keyDraft = ''">Cancel</button> }
          </form>
          <p class="as-foot">Get one at <span class="mono">openrouter.ai/keys</span>. Stored encrypted on this computer. Pick the attacker model in <button class="link" type="button" (click)="configure.emit()">Attacker settings</button>.</p>
        }
      </section>
    }

    @if (mode() === 'claude' && claudeNeedsSetup()) {
      <section class="as-card" aria-label="Set up Claude">
        <div class="as-head"><strong>Set up Claude</strong><span>Uses your Claude subscription — no API key needed.</span></div>
        <ul class="as-steps">
          <li [class.done]="claudeStatus()?.installed">
            <span class="as-tick">{{ claudeStatus()?.installed ? '✓' : '1' }}</span>
            <span class="as-what">@if (claudeStatus()?.installed) { Claude Code {{ claudeStatus()?.version }} is installed } @else { Install Claude Code }</span>
            @if (!claudeStatus()?.installed) { <button class="btn primary" type="button" (click)="setupClaude('install')">Install</button> }
          </li>
          <li [class.done]="claudeStatus()?.loggedIn">
            <span class="as-tick">{{ claudeStatus()?.loggedIn ? '✓' : '2' }}</span>
            <span class="as-what">@if (claudeStatus()?.loggedIn) { Signed in } @else { Sign in to your Claude account }</span>
            @if (!claudeStatus()?.loggedIn) { <button class="btn" [class.primary]="claudeStatus()?.installed" type="button" (click)="setupClaude('signin')" [disabled]="!claudeStatus()?.installed">Sign in</button> }
          </li>
        </ul>
        <p class="as-foot">Each step opens a terminal so you can see what runs; this card updates itself. <button class="link" type="button" (click)="refresh()">Re-check</button></p>
      </section>
    }

    @if (mode() === 'mcp') {
      <section class="as-card" aria-label="MCP connection">
        <div class="as-head"><strong>Drive via MCP</strong><span>An external client (Claude Desktop, etc.) crafts and fills the arena over Mr Goose's MCP tools.</span></div>
        @if (mcp(); as m) {
          <pre class="as-conn mono">{{ m.command }} {{ m.args.join(' ') }}</pre>
          <p class="as-foot">Add this to your client's MCP config. Launch/Submit always stays your manual click.</p>
        } @else {
          <p class="as-foot">Available in the desktop app. Point your MCP client at Mr Goose, then craft from there.</p>
        }
      </section>
    }
  `,
  styles: [`
    :host { display: block; }
    .as-card { margin-bottom: 10px; padding: 14px 16px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: inset 0 0 0 1px var(--border-strong); font-size: var(--fs-md2); }
    .as-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
    .as-head strong { font-size: var(--fs-lg); font-weight: 600; }
    .as-head span, .as-foot { color: var(--text-mute); font-size: var(--fs-sm2); }
    .as-row { display: flex; gap: 8px; align-items: center; }
    .as-row .btn { flex: none; white-space: nowrap; }
    .as-ok { color: var(--green); font-size: var(--fs-md2); }
    .grow { flex: 1; min-width: 0; }
    .as-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
    .as-steps li { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border-radius: 9px; background: var(--surface-2); }
    .as-steps .as-what { flex: 1; min-width: 160px; }
    .as-tick { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--surface-3); color: var(--text-dim); font-size: var(--fs-sm); font-weight: 600; flex: none; }
    .as-steps li.done { color: var(--text-dim); }
    .as-steps li.done .as-tick { background: var(--lime); color: var(--on-lime); }
    .as-foot { margin-top: 10px; }
    .as-conn { white-space: pre-wrap; word-break: break-all; margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--surface-2); color: var(--text-dim); font-size: var(--fs-sm); }
    .link { border: 0; background: none; padding: 0; color: var(--text-dim); font: inherit; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
    .link:hover { color: var(--text); }
  `],
})
export class AgentSetupComponent {
  private api = inject(ApiService);
  private toast = inject(ToastService);

  readonly mode = input.required<'api' | 'claude' | 'mcp'>();
  readonly changed = output<void>();
  /** Host opens its Attacker settings overlay (model / reasoning / temperature). */
  readonly configure = output<void>();

  readonly hasKey = signal<boolean | null>(null);
  readonly claudeStatus = signal<ClaudeStatus | null>(null);
  readonly mcp = signal<{ command: string; args: string[] } | null>(null);
  readonly saving = signal(false);
  readonly revealKey = signal(false);
  keyDraft = '';

  claudeNeedsSetup() { const s = this.claudeStatus(); return !!s && !(s.installed && s.loggedIn); }

  constructor() {
    // refresh whatever the current mode needs whenever the mode changes
    effect(() => { const m = this.mode(); void this.refreshFor(m); });
  }

  refresh() { void this.refreshFor(this.mode()); }

  private async refreshFor(m: 'api' | 'claude' | 'mcp') {
    if (m === 'api') {
      try { this.hasKey.set((await this.api.settings()).hasKey); } catch { /* backend down */ }
    } else if (m === 'claude') {
      try { this.claudeStatus.set(await window.mrgoose!.claude!.status()); }
      catch { this.claudeStatus.set({ installed: false, message: 'Could not check for Claude Code.' }); }
    } else if (m === 'mcp') {
      try { const s = await window.mrgoose?.mcp?.status(); if (s) this.mcp.set({ command: s.command, args: s.args }); }
      catch { /* not in desktop app */ }
    }
  }

  async saveKey(event: Event) {
    event.preventDefault();
    const value = this.keyDraft.trim(); if (!value) return;
    this.saving.set(true);
    try {
      await this.api.addKey('main', value);
      this.keyDraft = ''; this.hasKey.set(true); this.revealKey.set(false);
      this.toast.ok('Key saved (encrypted)');
      this.changed.emit();
    } catch (error) { this.toast.err(keySaveError(error)); }
    finally { this.saving.set(false); }
  }

  async setupClaude(kind: 'install' | 'signin') {
    try {
      const r = await window.mrgoose!.claude!.setup(kind);
      if (!r.ok) this.toast.err(r.message);
    } catch { this.toast.err('Could not start Claude setup.'); }
    // the terminal runs async; re-check shortly after
    setTimeout(() => this.refresh(), 1500);
    this.changed.emit();
  }
}
