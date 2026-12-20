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
        <button class="btn primary arena-open" type="button" (click)="open()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>
          Open Arena
        </button>
      </div>
    }
  `,
  styles: [`
    :host { display: block; }
    .arena-bar { display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 14px; margin-bottom: 10px; border-radius: var(--radius-lg); background: var(--surface); box-shadow: inset 0 0 0 1px var(--border); }
    .name { font-weight: 600; }
    .count { color: var(--text-mute); font-size: var(--fs-sm2); }
    .prep { color: var(--ai); }
    .picked { margin: -4px 0 10px; font-size: var(--fs-sm); color: var(--text-mute); }
    .arena-open { min-height: 40px; padding: 8px 18px; font-size: var(--fs-lg); gap: 8px; }
    .arena-open svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  `],
})
export class ArenaPaneComponent implements AfterViewInit, OnDestroy {
  private arena = inject(ArenaService);
  /** The Arena never docks into the workspace any more; kept so hosts can lay out without it. */
  @Output() dockedChange = new EventEmitter<boolean>();

  readonly available = this.arena.available;
  readonly tabs = signal<ArenaTab[]>([]);
  readonly prepared = computed(() => this.tabs().filter(t => t.attemptId).length);
  private unsubscribe?: () => void;

  async ngAfterViewInit() {
    this.dockedChange.emit(false);
    if (!this.available) return;
    this.tabs.set(await this.arena.list());
    this.unsubscribe = this.arena.onChanged(tabs => this.tabs.set(tabs));
  }
  ngOnDestroy() { this.unsubscribe?.(); }

  open() { void this.arena.show(); }
}
