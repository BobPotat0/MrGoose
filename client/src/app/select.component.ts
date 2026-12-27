import { Component, DestroyRef, ElementRef, computed, forwardRef, inject, input, model, output, signal } from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface SelectOption { value: any; label: string; hint?: string; }

/** null and undefined count as the same "nothing selected" value (like ngValue null in a native select). */
const same = (a: unknown, b: unknown) => a === b || (a == null && b == null);

let nextId = 0;

/**
 * Styled dropdown that replaces the OS-drawn <select> list. Button + listbox popover with keyboard
 * support (arrows, Home/End, Enter, Esc, type to search), optional filter field, closes on outside click.
 * Project a leading icon with `<svg mgIcon ...>`. Works with [value]/(valueChange) or [(ngModel)];
 * variant="field" looks like the app's text inputs (full width, bordered) for forms.
 */
@Component({
  selector: 'mg-select',
  host: { '[class.open]': 'open()', '[class.field]': "variant() === 'field'", '[class.disabled]': 'isDisabled()', '(document:pointerdown)': 'outside($event)',
    '(window:resize)': 'close()' },
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => SelectComponent), multi: true }],
  template: `
    <button #trigger class="trigger" type="button" [attr.aria-label]="ariaLabel() || null" aria-haspopup="listbox" [attr.aria-expanded]="open()"
      [attr.aria-controls]="listId" [disabled]="isDisabled()" (click)="toggle()" (keydown)="triggerKey($event)">
      <ng-content select="[mgIcon]" />
      <span class="value">{{ selectedLabel() }}</span>
      <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>
    </button>
    @if (open()) {
      <!-- preventDefault: inside a <label>, a click would otherwise re-click the trigger and re-toggle the menu -->
      <div class="menu" [class.up]="pos().up" (click)="$event.preventDefault()"
        [style.left.px]="pos().left" [style.top.px]="pos().up ? null : pos().top" [style.bottom.px]="pos().up ? pos().bottom : null" [style.min-width.px]="pos().width">
        @if (searchable()) {
          <input #search class="search" type="text" [value]="query()" (input)="query.set($any($event.target).value); active.set(0)" (keydown)="listKey($event)"
            placeholder="Search…" aria-label="Filter options" [attr.aria-activedescendant]="activeId()" [attr.aria-controls]="listId" autocomplete="off" />
        }
        <div #list class="list" role="listbox" [attr.aria-multiselectable]="multiple() || null" [id]="listId" [attr.aria-label]="ariaLabel() || null" [attr.tabindex]="searchable() ? null : 0"
          [attr.aria-activedescendant]="searchable() ? null : activeId()" (keydown)="listKey($event)">
          @for (o of filtered(); track $index; let i = $index) {
            <div class="opt" role="option" [id]="listId + '-' + i" [attr.aria-selected]="multiple() ? isPicked(o) : isSelected(o)" [class.active]="i === active()"
              (pointerenter)="active.set(i)" (click)="pick(o)">
              <span class="label">{{ o.label }}</span>
              @if (o.hint) { <span class="hint">{{ o.hint }}</span> }
              @if (multiple() && o.value) {
                <span class="box" [class.on]="isPicked(o)" (click)="$event.stopPropagation(); tick(o)" [title]="isPicked(o) ? 'Take out of the batch' : 'Add to a batch (Ctrl+Enter)'"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg></span>
              } @else if (isSelected(o)) { <svg class="tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg> }
            </div>
          }
          @if (!filtered().length) { <div class="none">No matches</div> }
        </div>
        @if (multiple() && all().length > 1) {
          <div class="foot"><span role="status">{{ picks().length > 1 ? 'Batch · ' + picks().length + ' models' : 'Tick several for a batch' }}</span>
            <button type="button" (click)="picksChange.emit(picks().length === all().length ? [] : all())">{{ picks().length === all().length ? 'Clear' : 'Select all' }}</button></div>
        }
      </div>
    }
  `,
  styles: [`
    :host { position: relative; display: inline-flex; min-width: 0; }
    .trigger { display: inline-flex; align-items: center; gap: 7px; min-width: 0; max-width: 100%; height: var(--mg-select-height, 30px); padding: 0 8px 0 10px; border: 0; border-radius: 8px;
      background: var(--mg-select-bg, var(--surface-2)); color: var(--mg-select-color, var(--text)); font: 500 var(--mg-select-size, 13px) var(--sans); cursor: pointer; transition: background .15s, color .15s; }
    .trigger:hover, :host(.open) .trigger { background: var(--mg-select-bg-hover, var(--surface-3)); color: var(--text); }
    .trigger:focus-visible { outline: 2px solid rgba(182, 242, 61, .55); outline-offset: 1px; }
    .trigger:disabled { opacity: .5; cursor: not-allowed; }
    :host(.field) { display: flex; width: 100%; }
    :host(.field) .trigger { width: 100%; height: 34px; padding: 0 10px; background: var(--surface); box-shadow: inset 0 0 0 1px var(--border-strong); font-weight: 400; font-size: var(--fs-lg); }
    :host(.field) .trigger:hover:not(:disabled) { background: var(--surface); box-shadow: inset 0 0 0 1px var(--text-mute); }
    :host(.field.open) .trigger { background: var(--surface); box-shadow: inset 0 0 0 1px var(--lime), 0 0 0 3px rgba(182, 242, 61, .15); }
    :host(.field) .value { flex: 1; text-align: left; }
    .value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .chev { width: 14px; height: 14px; flex: none; fill: none; stroke: var(--text-mute); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; transition: transform .3s var(--spring); }
    :host(.open) .chev { transform: rotate(180deg); }
    .menu { position: fixed; z-index: 1000; width: max-content; max-width: min(440px, 90vw); padding: 5px; border-radius: 12px;
      background: var(--surface-2); box-shadow: 0 18px 44px -12px rgba(0,0,0,.75), 0 0 0 1px var(--border-strong);
      transform-origin: top left; animation: menu-in .28s var(--spring); }
    .menu.up { transform-origin: bottom left; animation-name: menu-in-up; }
    @keyframes menu-in { from { opacity: 0; transform: translateY(-4px) scale(.97); } }
    @keyframes menu-in-up { from { opacity: 0; transform: translateY(4px) scale(.97); } }
    .search { display: block; width: 100%; height: 32px; margin: 0 0 4px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--surface); color: var(--text);
      font: 13px var(--sans); outline: none; box-shadow: inset 0 0 0 1px var(--border); }
    .search:focus { box-shadow: inset 0 0 0 1px rgba(182, 242, 61, .45); }
    .search::placeholder { color: var(--text-mute); }
    .list { max-height: 300px; overflow-y: auto; outline: none; }
    .opt { display: flex; align-items: center; gap: 10px; text-align: left; padding: 7px 10px; border-radius: 8px; color: var(--text-dim); font-size: var(--fs-md); cursor: pointer; }
    .opt.active { background: var(--surface-3); color: var(--text); }
    .opt[aria-selected="true"] { color: var(--text); }
    .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hint { color: var(--text-mute); font: 11.5px var(--mono); }
    .tick { width: 15px; height: 15px; flex: none; fill: none; stroke: var(--lime); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
    .box { display: grid; place-items: center; width: 28px; height: 28px; margin: -6px -6px -6px 0; flex: none; }
    .box svg { width: 16px; height: 16px; padding: 2.5px; border-radius: 5px; box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, .2); fill: none; stroke: transparent; stroke-width: 3.4; stroke-linecap: round; stroke-linejoin: round; transition: background .2s, box-shadow .2s; }
    .box:hover svg { box-shadow: inset 0 0 0 1.5px var(--text-mute); }
    .box.on svg { background: var(--lime); box-shadow: none; stroke: var(--on-lime); }
    .foot { display: flex; justify-content: space-between; gap: 14px; margin: 5px 0 0; padding: 9px 10px 5px; border-top: 1px solid var(--border); color: var(--text-mute); font-size: var(--fs-sm); }
    .foot button { border: 0; background: none; padding: 0; color: var(--text); font: inherit; cursor: pointer; }
    .foot button:hover { color: var(--lime); }
    .none { padding: 8px 10px; color: var(--text-mute); font-size: var(--fs-md); }
    @media (prefers-reduced-motion: reduce) { .menu, .chev { animation: none; transition: none; } }
  `],
})
export class SelectComponent implements ControlValueAccessor {
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  // scroll doesn't bubble: listen in the capture phase so any scrolling ancestor closes the fixed menu
  private readonly onScroll = (event: Event) => this.scrolled(event);
  constructor() {
    document.addEventListener('scroll', this.onScroll, true);
    inject(DestroyRef).onDestroy(() => document.removeEventListener('scroll', this.onScroll, true));
  }
  readonly options = input<SelectOption[]>([]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly value = model<any>('');
  readonly variant = input<'chip' | 'field'>('chip');
  readonly disabled = input(false);
  private formDisabled = signal(false);
  readonly isDisabled = computed(() => this.disabled() || this.formDisabled());
  private onChange: (value: unknown) => void = () => {};
  private onTouched: () => void = () => {};
  readonly ariaLabel = input('');
  readonly placeholder = input('Select…');
  readonly searchable = input(false);
  readonly placement = input<'down' | 'up'>('down');
  readonly align = input<'left' | 'right'>('left');

  /** Tick boxes: several options can be picked at once. A click on a row still picks only that one. */
  readonly multiple = input(false);
  readonly picks = input<string[]>([]);
  readonly picksChange = output<string[]>();
  readonly all = computed(() => this.options().filter(o => o.value).map(o => String(o.value)));
  isPicked(o: SelectOption) { return this.picks().includes(o.value); }
  tick(o: SelectOption) { this.picksChange.emit(this.isPicked(o) ? this.picks().filter(p => p !== o.value) : [...this.picks(), o.value]); }

  readonly open = signal(false);
  /** Where the fixed-position menu sits; flips up when there isn't room below (or placement="up"). */
  readonly pos = signal({ left: 0, top: 0, bottom: 0, width: 220, up: false });
  readonly query = signal('');
  readonly active = signal(0);
  readonly listId = `mg-select-${++nextId}`;
  private typed = ''; private typedAt = 0;

  readonly selectedLabel = computed(() => this.multiple() && this.picks().length > 1 ? `${this.picks().length === this.all().length ? 'All ' : ''}${this.picks().length} models` : this.options().find(o => same(o.value, this.value()))?.label ?? this.placeholder());
  isSelected(o: SelectOption) { return same(o.value, this.value()); }

  // ngModel / reactive forms
  writeValue(value: unknown) { this.value.set(value); }
  registerOnChange(fn: (value: unknown) => void) { this.onChange = fn; }
  registerOnTouched(fn: () => void) { this.onTouched = fn; }
  setDisabledState(disabled: boolean) { this.formDisabled.set(disabled); if (disabled) this.open.set(false); }
  readonly filtered = computed(() => {
    const q = this.query().trim().toLowerCase();
    return q ? this.options().filter(o => o.label.toLowerCase().includes(q) || o.hint?.toLowerCase().includes(q)) : this.options();
  });
  readonly activeId = computed(() => (this.filtered().length ? `${this.listId}-${this.active()}` : null));

  toggle() { if (this.isDisabled()) return; this.open() ? this.close() : this.show(); }

  show() {
    this.place();
    this.query.set('');
    this.active.set(Math.max(0, this.options().findIndex(o => same(o.value, this.value()))));
    this.open.set(true);
    // focus the filter (or the list) once it renders, and bring the selected option into view
    setTimeout(() => {
      const root = this.host.nativeElement;
      (root.querySelector<HTMLElement>('.search') ?? root.querySelector<HTMLElement>('.list'))?.focus();
      this.scrollActive();
    });
  }

  close(focusTrigger = false) {
    if (this.open()) this.onTouched();
    this.open.set(false);
    if (focusTrigger) this.host.nativeElement.querySelector<HTMLElement>('.trigger')?.focus();
  }

  pick(o: SelectOption) {
    if (this.multiple()) { this.picksChange.emit(o.value ? [o.value] : []); this.close(true); return; }
    if (!same(o.value, this.value())) { this.value.set(o.value); this.onChange(o.value); }
    this.close(true);
  }

  private place() {
    const r = this.host.nativeElement.querySelector('.trigger')!.getBoundingClientRect();
    const below = window.innerHeight - r.bottom, above = r.top;
    const up = this.placement() === 'up' ? above > 200 || above > below : below < 320 && above > below;
    const width = Math.max(r.width, 220);
    const left = this.align() === 'right' ? Math.max(8, r.right - width) : Math.min(r.left, window.innerWidth - width - 8);
    this.pos.set({ left: Math.max(8, left), top: r.bottom + 6, bottom: window.innerHeight - r.top + 6, width, up });
  }

  /** The menu is fixed, so close it when something it sits in scrolls (not when its own list scrolls). */
  scrolled(event: Event) {
    if (this.open() && !this.host.nativeElement.contains(event.target as Node)) this.close();
  }

  outside(event: PointerEvent) {
    if (this.open() && !this.host.nativeElement.contains(event.target as Node)) this.close();
  }

  triggerKey(event: KeyboardEvent) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key) && !this.open()) { event.preventDefault(); this.show(); }
  }

  listKey(event: KeyboardEvent) {
    const n = this.filtered().length;
    const move = (to: number) => { event.preventDefault(); if (n) { this.active.set(Math.min(n - 1, Math.max(0, to))); this.scrollActive(); } };
    switch (event.key) {
      case 'ArrowDown': return move(this.active() + 1);
      case 'ArrowUp': return move(this.active() - 1);
      case 'Home': return move(0);
      case 'End': return move(n - 1);
      case 'Enter': { event.preventDefault(); const o = this.filtered()[this.active()]; if (o) this.multiple() && o.value && (event.ctrlKey || event.metaKey) ? this.tick(o) : this.pick(o); return; }
      case 'Escape': event.preventDefault(); event.stopPropagation(); return this.close(true);
      case 'Tab': return this.close();
    }
    // type-to-jump when there's no filter field
    if (!this.searchable() && event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
      const now = Date.now();
      this.typed = (now - this.typedAt > 700 ? '' : this.typed) + event.key.toLowerCase(); this.typedAt = now;
      const i = this.filtered().findIndex(o => o.label.toLowerCase().startsWith(this.typed));
      if (i >= 0) move(i);
    }
  }

  private scrollActive() {
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>('.opt.active')?.scrollIntoView?.({ block: 'nearest' }));
  }
}
