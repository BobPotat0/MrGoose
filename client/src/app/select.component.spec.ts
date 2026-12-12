import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { SelectComponent, SelectOption } from './select.component';

@Component({
  imports: [SelectComponent],
  template: `<mg-select ariaLabel="Model" [searchable]="searchable()" [options]="options" [value]="value()" (valueChange)="value.set($event)" />`,
})
class Host {
  readonly value = signal('b');
  readonly searchable = signal(false);
  options: SelectOption[] = [{ value: 'a', label: 'Amber Heron' }, { value: 'b', label: 'Slate Fox' }, { value: 'c', label: 'Steel Crane', hint: 'wave 2' }];
}

@Component({
  imports: [SelectComponent, FormsModule],
  template: `<fieldset [disabled]="locked"><mg-select variant="field" ariaLabel="Folder" [options]="folders" [(ngModel)]="folderId" /></fieldset>`,
})
class FormHost {
  // signal-backed, like the app's pages, so the template re-checks when the value changes
  private readonly folder = signal<number | null>(null);
  get folderId() { return this.folder(); }
  set folderId(value: number | null) { this.folder.set(value); }
  private readonly lock = signal(false);
  get locked() { return this.lock(); }
  set locked(value: boolean) { this.lock.set(value); }
  folders: SelectOption[] = [{ value: null, label: '— root —' }, { value: 3, label: 'WB2 wins' }, { value: 7, label: 'Walls' }];
}

describe('mg-select', () => {
  const setup = () => { const f = TestBed.createComponent(Host); f.detectChanges(); return { f, root: f.nativeElement as HTMLElement }; };
  const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  it('shows the selected label and opens a listbox with the current option marked', () => {
    const { f, root } = setup();
    const trigger = root.querySelector<HTMLButtonElement>('.trigger')!;
    expect(trigger.textContent).toContain('Slate Fox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    trigger.click(); f.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const opts = [...root.querySelectorAll('[role=option]')];
    expect(opts.map(o => o.querySelector('.label')?.textContent)).toEqual(['Amber Heron', 'Slate Fox', 'Steel Crane']);
    expect(opts.map(o => o.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
  });

  it('selects with the keyboard and closes', () => {
    const { f, root } = setup();
    key(root.querySelector('.trigger')!, 'ArrowDown'); f.detectChanges();
    const list = root.querySelector('[role=listbox]')!;
    key(list, 'ArrowDown'); key(list, 'Enter'); f.detectChanges();
    expect(f.componentInstance.value()).toBe('c');
    expect(root.querySelector('[role=listbox]')).toBeNull();
  });

  it('Escape and outside clicks close without changing the value; clicking an option picks it', () => {
    const { f, root } = setup();
    const trigger = root.querySelector<HTMLButtonElement>('.trigger')!;
    trigger.click(); f.detectChanges();
    key(root.querySelector('[role=listbox]')!, 'Escape'); f.detectChanges();
    expect(root.querySelector('[role=listbox]')).toBeNull();
    trigger.click(); f.detectChanges();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); f.detectChanges();
    expect(root.querySelector('[role=listbox]')).toBeNull();
    expect(f.componentInstance.value()).toBe('b');
    trigger.click(); f.detectChanges();
    (root.querySelectorAll<HTMLElement>('[role=option]')[0]).click(); f.detectChanges();
    expect(f.componentInstance.value()).toBe('a');
  });

  it('filters by label or hint when searchable', () => {
    const { f, root } = setup();
    f.componentInstance.searchable.set(true); f.detectChanges();
    root.querySelector<HTMLButtonElement>('.trigger')!.click(); f.detectChanges();
    const search = root.querySelector<HTMLInputElement>('.search')!;
    search.value = 'wave'; search.dispatchEvent(new Event('input')); f.detectChanges();
    expect([...root.querySelectorAll('[role=option] .label')].map(e => e.textContent)).toEqual(['Steel Crane']);
    search.value = 'zzz'; search.dispatchEvent(new Event('input')); f.detectChanges();
    expect(root.textContent).toContain('No matches');
  });

  it('works with ngModel, keeps number/null values and respects a disabled fieldset', async () => {
    const f = TestBed.createComponent(FormHost); f.detectChanges(); await f.whenStable(); f.detectChanges();
    const root = f.nativeElement as HTMLElement;
    const trigger = root.querySelector<HTMLButtonElement>('.trigger')!;
    expect(trigger.textContent).toContain('— root —');                   // null matches the "root" option
    trigger.click(); f.detectChanges();
    (root.querySelectorAll<HTMLElement>('[role=option]')[2]).click(); f.detectChanges();
    expect(f.componentInstance.folderId).toBe(7);                         // a number, not "7"
    f.componentInstance.folderId = 3; f.detectChanges();
    await new Promise(r => setTimeout(r)); f.detectChanges();          // ngModel writes the new value on a later tick
    expect(trigger.textContent).toContain('WB2 wins');                    // model → view
    f.componentInstance.locked = true; f.detectChanges();
    expect(trigger.matches(':disabled')).toBe(true);                     // a disabled fieldset disables the trigger button
  });
});
