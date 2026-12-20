import { Component, booleanAttribute, input } from '@angular/core';

/**
 * mg-loading — one spinner for the whole app. Default is a centred block with an
 * optional label; [inline] gives a small spinner that sits in a line of text.
 * Replaces the bare "Loading…" text placeholders.
 */
@Component({
  selector: 'mg-loading',
  standalone: true,
  template: `
    <span class="mg-load" [class.inline]="inline()" role="status" [attr.aria-label]="label() || 'Loading'">
      <span class="mg-spin"></span>
      @if (label()) { <span class="mg-load-label">{{ label() }}</span> }
    </span>
  `,
  styles: [`
    :host { display: block; }
    :host([inline]) { display: inline; }
    .mg-load { display: flex; align-items: center; justify-content: center; gap: 10px;
      padding: 22px 0; color: var(--text-mute); font-size: var(--fs-md); }
    .mg-load.inline { display: inline-flex; padding: 0; gap: 7px; vertical-align: middle; }
    .mg-spin { width: 16px; height: 16px; flex: none; border-radius: 50%;
      border: 2px solid var(--border-strong); border-top-color: var(--lime);
      animation: mg-spin .7s linear infinite; }
    .mg-load.inline .mg-spin { width: 13px; height: 13px; }
    @keyframes mg-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .mg-spin { animation-duration: 1.4s; } }
  `],
})
export class LoadingComponent {
  readonly label = input('');
  readonly inline = input(false, { transform: booleanAttribute });
}
