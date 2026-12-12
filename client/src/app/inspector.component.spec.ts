import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { InspectorComponent } from './inspector.component';
import { InspectorStore } from './inspector.store';

describe('Side panel inspector', () => {
  const file = { key: 'file:f1', kind: 'file', id: 'f1', title: 'notes.md', ext: 'md', data: { content: '# Title\n\n| a | b |\n| - | - |\n| 1 | 2 |' }, dirty: false };
  let store: any;
  beforeEach(() => {
    store = { current: signal<any>(file), count: signal(1), index: signal(0), patch: vi.fn(), save: vi.fn(), closeCurrent: vi.fn(), closeAll: vi.fn(), prev: vi.fn(), next: vi.fn() };
    TestBed.configureTestingModule({ imports: [InspectorComponent], providers: [provideRouter([]), { provide: InspectorStore, useValue: store }] });
  });

  it('shows a file as its preview only, and the editor only after Edit', () => {
    const fixture = TestBed.createComponent(InspectorComponent); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('mg-markdown-preview')).not.toBeNull();
    expect(root.querySelector('textarea')).toBeNull();                         // no raw text stacked over the preview
    expect(root.querySelector('.ins-title')?.textContent).toBe('notes.md');           // the name, not a "File" badge
    expect(root.querySelector('.inspector-foot')).toBeNull();                         // no Save until something changed
    (root.querySelector('button[aria-label="Edit"]') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(root.querySelector('textarea')).not.toBeNull();
    expect(root.querySelector('mg-markdown-preview')).toBeNull();
    expect(root.querySelector('button[aria-label="Preview"]')).not.toBeNull();
    expect([...root.querySelectorAll('button')].every(b => !/^(Edit|Preview|close all|↗ library)$/.test(b.textContent?.trim() ?? ''))).toBe(true);   // icons, not words
    store.current.set({ ...file, dirty: true }); fixture.detectChanges();
    expect(root.querySelector('.inspector-foot button')?.textContent).toContain('Save');
  });

  it('has one scrolling area for the open item', () => {
    const fixture = TestBed.createComponent(InspectorComponent); fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('.ins-body')).toHaveLength(1);
  });

  it('shows plain text files as text, not an editor', () => {
    store.current.set({ ...file, key: 'file:f2', title: 'notes.txt', ext: 'txt', data: { content: 'plain words' } });
    const fixture = TestBed.createComponent(InspectorComponent); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('pre.file-text')?.textContent).toBe('plain words');
    expect(root.querySelector('textarea')).toBeNull();
  });
});
