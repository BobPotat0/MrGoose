import { AfterViewInit, Component, EventEmitter, OnDestroy, Output, computed, inject, signal } from '@angular/core';
import { ArenaService } from './arena.service';
import { ArenaTab } from './models';

/**
 * Workbench's link to the Arena browser. The Arena lives in its own window (tabs, address bar, home page);
 * this slim bar shows what's open there and brings it forward. Fill/read only — the human launches.
 */
@Component({
  selector: 'mg-arena-pane',
  host: { class: 'compact' },
  template: `
    @if (!available) {
      <div class="banner" style="margin: 0">The Arena browser runs in the desktop app.</div>
    } @else {
      <div class="arena-bar">
        <span class="name">Arena</span>
        <span class="count">{{ tabs().length ? tabs().length + (tabs().length === 1 ? ' tab' : ' tabs') : 'no tabs open' }}@if (prepared()) { · <span class="prep">{{ prepared() }} prepared</span> }</span>
        <span class="grow"></span>
        <button class="btn ghost" type="button" (click)="pick()" [disabled]="!tabs().length" title="Click a field on the Arena page to capture it">Pick field</button>
        <button class="btn" type="button" (click)="open()">Open Arena</button>
      </div>
      @if (pickedSel()) { <p class="picked">Picked <span class="mono">{{ pickedSel() }}</span></p> }
    }
  `,
  styles: [`
    :host { display: block; }
    .arena-bar { display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 14px; margin-bottom: 10px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: inset 0 0 0 1px var(--border); }
    .name { font-weight: 600; }
    .count { color: var(--text-mute); font-size: 12.5px; }
    .prep { color: var(--ai); }
    .picked { margin: -4px 0 10px; font-size: 12px; color: var(--text-mute); }
  `],
})
export class ArenaPaneComponent implements AfterViewInit, OnDestroy {
  private arena = inject(ArenaService);
  @Output() picked = new EventEmitter<string>();
  /** The Arena never docks into the workspace any more; kept so hosts can lay out without it. */
  @Output() dockedChange = new EventEmitter<boolean>();

  readonly available = this.arena.available;
  readonly tabs = signal<ArenaTab[]>([]);
  readonly prepared = computed(() => this.tabs().filter(t => t.attemptId).length);
  readonly pickedSel = signal('');
  private unsubscribe?: () => void;

  async ngAfterViewInit() {
    this.dockedChange.emit(false);
    if (!this.available) return;
    this.tabs.set(await this.arena.list());
    this.unsubscribe = this.arena.onChanged(tabs => this.tabs.set(tabs));
  }
  ngOnDestroy() { this.unsubscribe?.(); }

  open() { void this.arena.show(); }
  async pick() {
    await this.arena.show();
    const r = await this.arena.pick();
    if (r.selector) { this.pickedSel.set(r.selector); this.picked.emit(r.selector); }
  }
}
