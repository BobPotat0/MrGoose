import { Component, input, model } from '@angular/core';

export interface SegOption { value: string; label: string; disabled?: boolean; title?: string; }

/**
 * Shared segmented switch (the API/Claude/MCP style control). One definition, used by the Chat tab and the
 * Cockpit instead of each page hand-rolling the `.seg` markup + CSS.
 *   <mg-seg [options]="opts" [value]="mode()" (valueChange)="setMode($event)" ariaLabel="Mode" />
 */
@Component({
  selector: 'mg-seg',
  template: `
    <div class="seg" role="tablist" [attr.aria-label]="ariaLabel()">
      @for (o of options(); track o.value) {
        <button type="button" role="tab" [class.on]="value() === o.value" [attr.aria-selected]="value() === o.value"
          [disabled]="!!o.disabled" [title]="o.title || ''" (click)="pick(o)">{{ o.label }}</button>
      }
    </div>
  `,
  styles: [`
    :host { display: inline-block; }
    .seg { display: flex; padding: 3px; border-radius: 9px; background: var(--surface); box-shadow: inset 0 0 0 1px var(--border); }
    .seg button { border: 0; background: none; color: var(--text-mute); font: 500 12.5px var(--sans); padding: 4px 11px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
    .seg button.on { background: var(--surface-3); color: var(--text); }
    .seg button:disabled { opacity: .4; cursor: not-allowed; }
  `],
})
export class SegComponent {
  readonly options = input<SegOption[]>([]);
  readonly value = model<string>('');
  readonly ariaLabel = input('');
  pick(o: SegOption) { if (!o.disabled) this.value.set(o.value); }
}
