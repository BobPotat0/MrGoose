import { Component, booleanAttribute, computed, inject, input, model, output } from '@angular/core';
import { Injectable, signal } from '@angular/core';

/**
 * mg-dialog — the one modal shell: a scrim, a centred card, an optional title row with a
 * close button, and projected content. Scrim-click and Esc close it (unless [persistent]).
 * Replaces the hand-rolled `.overlay-back` / `.chal-scrim` wrappers.
 */
@Component({
  selector: 'mg-dialog',
  standalone: true,
  host: { '(document:keydown.escape)': 'onEsc()' },
  template: `
    @if (open()) {
      <div class="mg-scrim" (click)="backdrop()">
        <div
          class="mg-sheet"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="title()"
          [style.width]="width()"
          (click)="$event.stopPropagation()"
        >
          @if (title() || dismissable()) {
            <div class="mg-sheet-head">
              <span class="label-mono">{{ title() }}</span>
              @if (dismissable()) {
                <button class="ib" type="button" (click)="dismiss()" aria-label="Close">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
                </button>
              }
            </div>
          }
          <ng-content />
        </div>
      </div>
    }
  `,
  styles: [`
    :host { display: contents; }
    .mg-scrim { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 24px;
      background: rgba(5, 5, 6, .55); backdrop-filter: blur(3px); animation: mg-scrim-in .22s var(--spring); }
    @keyframes mg-scrim-in { from { opacity: 0; } }
    .mg-sheet { width: min(560px, 92vw); max-height: 86vh; overflow: auto;
      padding: 18px 20px 20px; border-radius: 16px; background: rgba(17, 18, 20, .97);
      box-shadow: inset 0 0 0 1px var(--border-strong), 0 30px 80px -30px rgba(0, 0, 0, .8);
      animation: mg-sheet-in .4s var(--pop); }
    @keyframes mg-sheet-in { from { opacity: 0; transform: translateY(10px) scale(.985); } }
    .mg-sheet-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
  `],
})
export class DialogComponent {
  readonly open = model(true);
  readonly title = input('');
  readonly width = input('min(560px, 92vw)');
  readonly dismissable = input(true, { transform: booleanAttribute });
  readonly persistent = input(false, { transform: booleanAttribute });
  readonly close = output<void>();

  backdrop() { if (!this.persistent()) this.dismiss(); }
  onEsc() { if (this.open() && !this.persistent()) this.dismiss(); }
  dismiss() { this.open.set(false); this.close.emit(); }
}

/* ── promise-based confirm, replaces the native window.confirm() ───────────── */

export interface ConfirmOpts {
  title?: string;
  message: string;
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

@Injectable({ providedIn: 'root' })
export class ConfirmService {
  readonly current = signal<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  ask(opts: ConfirmOpts): Promise<boolean> {
    return new Promise((resolve) => this.current.set({ ...opts, resolve }));
  }
  private answer(v: boolean) {
    const c = this.current();
    if (c) { c.resolve(v); this.current.set(null); }
  }
  ok() { this.answer(true); }
  cancel() { this.answer(false); }
}

/**
 * mg-confirm-host — mount once at the app root. Renders the active ConfirmService
 * request as an mg-dialog. The app's own "are you sure?" prompts route through here
 * instead of the OS confirm() box.
 */
@Component({
  selector: 'mg-confirm-host',
  standalone: true,
  imports: [DialogComponent],
  template: `
    @if (svc.current(); as c) {
      <mg-dialog [open]="true" [title]="c.title || 'Confirm'" width="min(440px, 92vw)" (close)="svc.cancel()">
        <p class="mg-confirm-msg">{{ c.message }}</p>
        @if (c.detail) { <p class="mg-confirm-detail">{{ c.detail }}</p> }
        <div class="mg-confirm-row">
          <button class="btn" type="button" (click)="svc.cancel()">{{ c.cancelText || 'Cancel' }}</button>
          <button class="btn" type="button" [class.primary]="!c.danger" [class.danger]="c.danger" (click)="svc.ok()">
            {{ c.confirmText || 'Confirm' }}
          </button>
        </div>
      </mg-dialog>
    }
  `,
  styles: [`
    :host { display: contents; }
    .mg-confirm-msg { font-size: var(--fs-lg); color: var(--text); line-height: 1.5; overflow-wrap: anywhere; }
    .mg-confirm-detail { margin-top: 8px; font-size: var(--fs-md); color: var(--text-dim); line-height: 1.55; white-space: pre-line; }
    .mg-confirm-row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
  `],
})
export class ConfirmHostComponent {
  readonly svc = inject(ConfirmService);
}
