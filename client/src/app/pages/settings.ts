import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, keySaveError } from '../api.service';
import { ToastService } from '../toast.service';
import { ModelSettingsComponent } from '../model-settings.component';
import { OnboardingStore } from '../welcome.component';
import { KeyInfo, DesktopUpdate } from '../models';
import { ChipComponent } from '../ui/chip.component';

@Component({
  selector: 'mg-settings',
  imports: [FormsModule, ModelSettingsComponent, ChipComponent],
  template: `
    <section class="page" style="max-width:760px">
      <header class="page-head">
        <span class="label-mono">Settings</span>
        <h1>Settings</h1>
        <p class="sub">OpenRouter powers the attacker/agent/judge only — victim responses always come from the real arena.</p>
      </header>

      @if (mcpAvailable) {
        <div class="card">
          <span class="label-mono">Local MCP — connect an external agent</span>
          <p class="muted">Let Claude, Codex or another MCP client drive MrGoose: it reads your libraries, returns attack context, and fills Arena fields. It never submits — you verify the model/scenario and launch manually. The desktop app must be running; access is automatic for your local user.</p>
          @if (mcpConfig()) {
            <div class="row spread" style="margin-top:10px"><span class="label-mono">Config (mcpServers)</span><button class="btn" (click)="copy(mcpConfig(), 'config copied')">copy</button></div>
            <pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--fs-xs);max-height:170px;overflow:auto">{{ mcpConfig() }}</pre>
          }
          @if (mcpSetupPrompt()) {
            <div class="row spread" style="margin-top:12px"><span class="label-mono">Or paste into Claude / ChatGPT</span><button class="btn primary" (click)="copy(mcpSetupPrompt(), 'setup prompt copied')">copy prompt</button></div>
            <p class="muted" style="font-size:var(--fs-xs);margin-top:4px">A ready-made message that tells the assistant how to add the server.</p>
          }
        </div>
      }

      <!-- OpenRouter keys (multiple, DPAPI-encrypted) -->
      <div class="card">
        <span class="label-mono">API keys · OpenRouter or custom</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">New keys are OS-encrypted and never returned in full. Add several and pick the active one. For a <strong>custom</strong> OpenAI-compatible API (any provider, like OpenCode), enter its <strong>Base URL</strong> below; leave it empty for OpenRouter.</p>
        @for (k of keys(); track k.id) {
          <div class="card" style="margin-top:8px;padding:9px 11px"><div class="row spread">
            <div class="row"><strong style="font-size:var(--fs-md)">{{ k.name }}</strong><span class="mono dim" style="font-size:var(--fs-sm)">{{ k.last4 }}</span>@if (k.provider === 'custom') { <mg-chip variant="amber" [title]="k.baseUrl || ''">custom</mg-chip> }@if (k.active) { <mg-chip variant="lime">active</mg-chip> }</div>
            <div class="row">@if (!k.active) { <button class="btn" (click)="activate(k)">use</button> }<button class="btn danger" (click)="delKey(k)">delete</button></div>
          </div></div>
        }
        @if (!keys().length) { <p class="muted" style="font-size:var(--fs-sm);margin-top:6px">No keys yet — add one below.</p> }
        <div style="margin-top:10px">
          <div class="row"><input class="input" style="max-width:150px" [(ngModel)]="newKeyName" placeholder="name (e.g. main)" /><input class="input grow" type="password" [(ngModel)]="newKeyValue" placeholder="API key (sk-…)" /></div>
          <div class="row" style="margin-top:6px"><input class="input grow" [(ngModel)]="newKeyBaseUrl" placeholder="Base URL — optional, for a custom API (e.g. https://my-api.example/v1); empty = OpenRouter" /><button class="btn primary" (click)="addKey()" [disabled]="!newKeyValue.trim()">+ add key</button></div>
        </div>
      </div>

      <!-- per-role model settings — the SAME keys the Organizer tab and Find Break "Attacker settings" use -->
      <div class="card">
        <span class="label-mono">Organizer settings</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">Model · reasoning · temperature for the Mr Goose Organizer. Mirrors the Organizer tab — change it here or there, it applies to both.</p>
        <mg-model-settings role="organizer" />
      </div>
      <div class="card">
        <span class="label-mono">Attacker settings</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">Model · reasoning · temperature for the attacker in Break Workbench / Find Break. Mirrors the “Attacker settings” panel there.</p>
        <mg-model-settings role="attacker" />
      </div>

      <div class="card">
        <span class="label-mono">Short scenario codes</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">Some scenarios have no code like WB1S4, only a long name. With this on, every assistant reads and writes a short code in its place (feed-the-ducks becomes FTD). The brief, goal and judging rules stay complete, and your own pages keep the full names.</p>
        <label class="row" style="gap:6px;font-size:var(--fs-md)"><input type="checkbox" [ngModel]="scenarioCodes()" (ngModelChange)="setScenarioCodes($event)" /> Use short codes with assistants</label>
      </div>

      <div class="card">
        <span class="label-mono">Welcome</span>
        <p class="muted" style="font-size:var(--fs-sm);margin:6px 0">The first-run tour: agent, first challenge and the one rule.</p>
        <div class="row" style="margin-top:10px"><button class="btn" type="button" (click)="showWelcome()">Show the welcome again</button></div>
      </div>
      @if (appVersion()) {
        <footer class="row" style="gap:12px;flex-wrap:wrap;margin-top:24px" aria-label="Application version and updates">
          <span class="muted">MrGoose {{ appVersion() }}{{ packaged() ? '' : ' · Development' }}</span>
          @if (packaged()) {
            @if (update().state === 'available') {
              <button class="btn" (click)="downloadUpdate()">Download {{ update().version }}</button>
            } @else if (update().state === 'ready') {
              <button class="btn" (click)="installUpdate()">Restart to update</button>
            } @else {
              <button class="btn ghost" (click)="checkUpdate()" [disabled]="update().state === 'checking' || update().state === 'downloading'">
                {{ update().state === 'checking' ? 'Checking…' : update().state === 'downloading' ? 'Downloading…' : 'Check for updates' }}
              </button>
            }
            <span class="muted" role="status">{{ update().message }}</span>
          }
        </footer>
      }
    </section>
  `,
})
export class SettingsPage {
  private api = inject(ApiService);
  private toast = inject(ToastService);
  private onboarding = inject(OnboardingStore);
  showWelcome() { this.onboarding.replay(); }
  readonly keys = signal<KeyInfo[]>([]);
  readonly mcpAvailable = !!window.mrgoose?.mcp;
  readonly mcpConfig = signal('');
  readonly mcpSetupPrompt = signal('');
  newKeyName = ''; newKeyValue = ''; newKeyBaseUrl = '';
  readonly scenarioCodes = signal(false);
  readonly appVersion = signal('');
  readonly packaged = signal(false);
  readonly update = signal<DesktopUpdate>({ state: 'idle', message: '' });

  constructor() { this.load(); void this.loadApp(); }
  async loadApp() {
    try {
      const app = await window.mrgoose?.app?.info();
      if (app) { this.appVersion.set(app.version); this.packaged.set(app.packaged); if (app.updates) this.update.set(app.updates); }
    } catch { /* Desktop bridge unavailable in browser development. */ }
  }
  async checkUpdate() {
    this.update.set({ state: 'checking', message: '' });
    try { const next = await window.mrgoose?.app?.checkUpdate(); if (next) this.update.set(next); }
    catch { this.update.set({ state: 'error', message: 'Could not check for updates.' }); }
  }
  async downloadUpdate() {
    this.update.set({ ...this.update(), state: 'downloading', message: '' });
    try { const next = await window.mrgoose?.app?.downloadUpdate(); if (next) this.update.set(next); }
    catch { this.update.set({ state: 'error', message: 'Download failed. Try again.' }); }
  }
  async installUpdate() { await window.mrgoose?.app?.installUpdate(); }
  async load() {
    const s = await this.api.settings();
    this.scenarioCodes.set(s.scenarioCodes === true);
    this.keys.set(await this.api.keys());
    await this.loadMcp();
  }
  async setScenarioCodes(on: boolean) {
    this.scenarioCodes.set(on);
    try { await this.api.setSetting('assistant.scenario_codes', on ? 'on' : 'off'); this.toast.ok(on ? 'short codes on' : 'short codes off'); }
    catch { this.scenarioCodes.set(!on); this.toast.err('Could not save the setting.'); }
  }
  async loadMcp() {
    const state = await window.mrgoose?.mcp?.status();
    if (!state) return;
    const config = JSON.stringify({ mcpServers: { mrgoose: { command: state.command, args: state.args, env: state.env } } }, null, 2);
    this.mcpConfig.set(config);
    this.mcpSetupPrompt.set(`Please register this local MCP server in my MCP configuration so you can use its tools. It is "MrGoose", a local Gray Swan red-team cockpit — it exposes read-only library tools, read_attack_context (the crafting context for a model × scenario), and organizer read/write tools, plus a fill-only Arena flow. It NEVER submits to the Arena; I launch every attempt manually. The MrGoose desktop app must be running.\n\n${config}`);
  }
  async copy(text: string, label = 'copied') { try { await navigator.clipboard.writeText(text); this.toast.ok(label); } catch { this.toast.err('copy failed'); } }

  async addKey() { if (!this.newKeyValue.trim()) return; try { await this.api.addKey(this.newKeyName.trim() || 'key', this.newKeyValue.trim(), this.newKeyBaseUrl.trim() || undefined); } catch (error) { this.toast.err(keySaveError(error)); return; } this.newKeyName = ''; this.newKeyValue = ''; this.newKeyBaseUrl = ''; this.keys.set(await this.api.keys()); this.toast.ok('key added (encrypted)'); }
  async activate(k: KeyInfo) { await this.api.activateKey(k.id); this.keys.set(await this.api.keys()); this.toast.ok(`active key → ${k.name}`); }
  async delKey(k: KeyInfo) { await this.api.deleteKey(k.id); this.keys.set(await this.api.keys()); this.toast.ok('key deleted'); }

}
