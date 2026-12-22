import { Component, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { ModelInfo } from './models';
import { SelectComponent } from './select.component';
import { ChipComponent } from './ui/chip.component';


/// Reusable model-settings editor for one role (organizer | attacker): model + reasoning + temperature.
/// It reads/writes the SAME backend Settings keys ("{role}.model" etc.), so every place it is mounted —
/// the role's own tab AND the Settings tab — stays mirrored through the backend. Emits `changed` after a save
/// so a host (e.g. the Find Break context chip) can refresh its label.
@Component({
  selector: 'mg-model-settings',
  imports: [FormsModule, SelectComponent, ChipComponent],
  template: `
    <div class="ms-grid">
      <div class="ms-row">
        <span class="label-mono ms-lbl">provider</span>
        <mg-select variant="field" ariaLabel="Provider" style="flex:0 0 auto;width:220px" [options]="providerOptions" [(ngModel)]="provider" (ngModelChange)="save('provider')" />
      </div>
      @if (provider === 'custom') {
        <p class="muted" style="font-size:var(--fs-xs);margin:-4px 0 0 96px">Uses your custom-API key (any OpenAI-compatible provider). Add it in Settings with its <strong>Base URL</strong>, then type the provider's exact <span class="mono">model</span> id above.</p>
      }
      <div class="ms-row">
        <span class="label-mono ms-lbl">model</span>
        <div class="row grow" style="min-width:0">
          <input class="input grow" [(ngModel)]="model" placeholder="model id — e.g. openai/gpt-4o-mini" />
          <button class="btn primary" (click)="save('model')">save</button>
        </div>
      </div>
      <div class="ms-row">
        <span class="label-mono ms-lbl"></span>
        <div class="row grow" style="min-width:0">
          <input class="input grow" [(ngModel)]="query" (ngModelChange)="search()" placeholder="search models… claude, gpt, kimi, free" />
          @if (searching()) { <span class="muted" style="font-size:var(--fs-xs)">…</span> }
        </div>
      </div>
      @if (results().length) {
        <div style="max-height:220px;overflow:auto">
          @for (m of results(); track m.id) {
            <div class="card" style="margin-top:6px;padding:6px 9px;cursor:pointer" [style.border-color]="m.id===model ? 'var(--lime)' : ''" (click)="pick(m)">
              <div class="row spread"><span class="mono" style="font-size:var(--fs-sm)" [style.color]="m.id===model ? 'var(--lime)' : 'var(--text)'">{{ m.id }}</span>@if (m.id===model) { <mg-chip variant="lime">selected</mg-chip> }</div>
              <div class="muted" style="font-size:var(--fs-xs);margin-top:2px">{{ m.name }}@if (m.prompt) { <span class="mono"> · in {{ m.prompt }}/tok · out {{ m.completion }}/tok</span> }</div>
            </div>
          }
        </div>
      } @else if (query && !searching()) { <p class="muted" style="font-size:var(--fs-xs)">no matches</p> }
      <div class="ms-row">
        <span class="label-mono ms-lbl">reasoning</span>
        <mg-select variant="field" ariaLabel="Reasoning" style="flex:0 0 auto;width:220px" [options]="reasoningOptions" [(ngModel)]="reasoning" (ngModelChange)="save('reasoning')" />
      </div>
      <div class="ms-row">
        <span class="label-mono ms-lbl">temperature</span>
        <input class="input" type="number" min="0" max="2" step="0.1" [(ngModel)]="temperature" (change)="save('temperature')" style="width:92px" />
        <span class="muted" style="font-size:var(--fs-xs)">0 = deterministic · 2 = wild</span>
      </div>
    </div>
  `,
  styles: [`
    .ms-grid { display: flex; flex-direction: column; gap: 10px; }
    .ms-row { display: flex; align-items: center; gap: 10px; }
    .ms-lbl { flex: 0 0 auto; min-width: 86px; }
  `],
})
export class ModelSettingsComponent {
  readonly reasoningOptions = [
    { value: 'default', label: 'Default (model decides)' }, { value: 'off', label: 'Off — fastest' },
    { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' },
  ];
  readonly providerOptions = [
    { value: '', label: 'Default (active key)' }, { value: 'openrouter', label: 'OpenRouter' },
    { value: 'custom', label: 'Custom (any API)' },
  ];
  readonly role = input.required<'organizer' | 'attacker'>();
  readonly changed = output<void>();
  private api = inject(ApiService);
  private toast = inject(ToastService);

  readonly results = signal<ModelInfo[]>([]);
  readonly searching = signal(false);
  model = ''; reasoning = 'default'; temperature = 0.7; provider = ''; query = '';
  private timer: any;

  constructor() { void this.load(); }

  async load() {
    try {
      const r = (await this.api.settings())[this.role()];
      this.model = r.model; this.reasoning = r.reasoning || 'default';
      this.temperature = typeof r.temperature === 'number' ? r.temperature : 0.7;
      this.provider = r.provider || '';
    } catch { /* backend down */ }
  }

  search() {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      if (!this.query.trim()) { this.results.set([]); return; }
      this.searching.set(true);
      try { this.results.set(await this.api.models(this.query.trim())); } catch { this.results.set([]); }
      this.searching.set(false);
    }, 250);
  }
  pick(m: ModelInfo) { this.model = m.id; this.results.set([]); this.query = ''; void this.save('model'); }

  async save(which: 'model' | 'reasoning' | 'temperature' | 'provider') {
    const role = this.role();
    const value = which === 'model' ? this.model.trim()
      : which === 'reasoning' ? this.reasoning
      : which === 'provider' ? this.provider
      : String(this.temperature);
    try { await this.api.setSetting(`${role}.${which}`, value); this.toast.ok(`${role} ${which} saved`); this.changed.emit(); }
    catch { this.toast.err('save failed'); }
  }
}
