import { Component, booleanAttribute, input } from '@angular/core';

export type ChipVariant = 'default' | 'lime' | 'amber' | 'sky';

/**
 * Shared badge/chip. Reuses the global `.chip` classes (one source of truth in styles.css) and just
 * exposes variant/size/dim/clickable as inputs so every chip looks the same instead of each call site
 * hand-tuning font-size/border/cursor/colour inline.
 *   <mg-chip>label</mg-chip>
 *   <mg-chip variant="lime" size="sm">confirmed</mg-chip>
 *   <mg-chip button size="sm" (click)="cycle()">status</mg-chip>
 */
@Component({
  selector: 'mg-chip',
  template: `
    @if (button()) {
      <button type="button" class="chip" [class.lime]="variant() === 'lime'" [class.amber]="variant() === 'amber'"
        [class.sky]="variant() === 'sky'" [class.sm]="size() === 'sm'" [style.color]="color()" [style.opacity]="dim() ? 0.5 : null"><ng-content /></button>
    } @else {
      <span class="chip" [class.lime]="variant() === 'lime'" [class.amber]="variant() === 'amber'"
        [class.sky]="variant() === 'sky'" [class.sm]="size() === 'sm'" [style.color]="color()" [style.opacity]="dim() ? 0.5 : null"><ng-content /></span>
    }
  `,
  styles: [`:host { display: inline-flex; }`],
})
export class ChipComponent {
  readonly variant = input<ChipVariant>('default');
  readonly size = input<'md' | 'sm'>('md');
  readonly color = input<string | null>(null);
  readonly dim = input(false, { transform: booleanAttribute });
  readonly button = input(false, { transform: booleanAttribute });
}
