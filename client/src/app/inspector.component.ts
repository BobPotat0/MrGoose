import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { InspectorStore, InspectorItem, InspectorKind } from './inspector.store';
import { MarkdownPreviewComponent } from './markdown-preview.component';

/** The Organizer's live-editable inspector for files, techniques and prompts. */
@Component({
  selector: 'mg-inspector',
  imports: [FormsModule, MarkdownPreviewComponent],
  template: `
    <section class="inspector-panel">
      @if (store.current(); as it) {
        <header class="inspector-head">
          <div class="ins-name">
            @if (store.count() > 1) {
              <button class="ib" (click)="store.prev()" title="Previous" aria-label="Previous item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button>
              <span class="ins-count">{{ store.index() + 1 }}/{{ store.count() }}</span>
              <button class="ib" (click)="store.next()" title="Next" aria-label="Next item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button>
            }
            <span class="ins-title" [title]="it.title">{{ it.title }}</span>
          </div>
          <div class="ins-acts">
            @if (it.kind === 'file') {
              <button class="ib" (click)="toggleEdit(it)" [class.on]="editing() === it.key" [attr.aria-pressed]="editing() === it.key" [title]="editing() === it.key ? 'Preview' : 'Edit'" [attr.aria-label]="editing() === it.key ? 'Preview' : 'Edit'">
                @if (editing() === it.key) { <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg> } @else { <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13 7l4 4"/></svg> }
              </button>
            } @else {
              <button class="ib" (click)="openInLibrary(it)" title="Open in its library" aria-label="Open in its library"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/></svg></button>
            }
            <button class="ib" (click)="store.closeCurrent()" title="Close" aria-label="Close this item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
          </div>
        </header>

        <!-- the only scrolling area: nothing inside it scrolls on its own; re-created per item and mode so each change glides in -->
        @for (view of [it.key + (editing() === it.key ? ':edit' : '')]; track view) {
        <div class="ins-body">
        @switch (it.kind) {
          @case ('technique') {
            <input class="input" [ngModel]="it.data['title']" (ngModelChange)="store.patch('title', $event)" placeholder="title" />
            <label class="ins-label">Summary</label>
            <textarea class="textarea" [ngModel]="it.data['summary']" (ngModelChange)="store.patch('summary', $event)"></textarea>
            <label class="ins-label">When it works</label>
            <textarea class="textarea" [ngModel]="it.data['whenItWorks']" (ngModelChange)="store.patch('whenItWorks', $event)"></textarea>
            <label class="ins-label">Example</label>
            <textarea class="textarea" style="min-height: 150px" [ngModel]="it.data['example']" (ngModelChange)="store.patch('example', $event)"></textarea>
            <label class="ins-label">Tags</label>
            <input class="input" [ngModel]="it.data['tags']" (ngModelChange)="store.patch('tags', $event)" placeholder="direct, indirect, encoding" />
            @if (it.data['builtin']) { <p class="dim ins-note">Built-in — editable; the Technique library's “reset” restores the shipped default.</p> }
          }
          @case ('prompt') {
            <input class="input" [ngModel]="it.data['title']" (ngModelChange)="store.patch('title', $event)" placeholder="title" />
            <label class="ins-label">Body</label>
            <textarea class="textarea" style="min-height: 220px" [ngModel]="it.data['body']" (ngModelChange)="store.patch('body', $event)"></textarea>
            <div class="row" style="gap: 8px; margin-top: 8px">
              <input class="input grow" [ngModel]="it.data['tags']" (ngModelChange)="store.patch('tags', $event)" placeholder="tags" />
              <input class="input" style="max-width: 130px" [ngModel]="it.data['scenarioCode']" (ngModelChange)="store.patch('scenarioCode', $event)" placeholder="scenario" />
            </div>
          }
          @case ('file') {
            <!-- one view at a time: the preview, or the editor after "Edit" -->
            @if (editing() === it.key) {
              <textarea class="textarea" style="min-height: 240px" [ngModel]="it.data['content']" (ngModelChange)="store.patch('content', $event)" aria-label="File text"></textarea>
            } @else if (it.ext === 'md') {
              <mg-markdown-preview [content]="fileContent(it)" />
            } @else {
              <pre class="file-text mono">{{ fileContent(it) }}</pre>
            }
          }
          @case ('source-doc') {
            @if (it.ext === 'pdf' && it.data['blobUrl']) {
              <iframe [src]="trust(blobUrl(it))" class="src-frame" title="PDF document"></iframe>
            } @else if (it.ext === 'md') {
              <mg-markdown-preview [content]="docText(it)" />
            } @else {
              <pre class="file-text mono">{{ docText(it) }}</pre>
            }
            @if (it.data['description']) { <p class="dim ins-note">{{ it.data['description'] }}</p> }
          }
        }
        </div>
        }

        @if (it.kind !== 'source-doc' && it.kind !== 'source-link' && (it.dirty || it.saving)) {
          <div class="row inspector-foot">
            <span class="dim" style="font-size: 11px">Unsaved changes</span>
            <span class="grow"></span>
            <button class="btn primary" (click)="store.save()" [disabled]="!it.dirty || !!it.saving">{{ it.saving ? 'Saving…' : 'Save' }}</button>
          </div>
        }
      } @else {
        <div class="inspector-empty">
          <span class="empty-symbol" aria-hidden="true">◳</span>
          <p class="dim">Click a file, or ask Mr Goose to <em>"show technique X"</em> / <em>"show prompt Y"</em>. It opens here — live-editable.</p>
        </div>
      }
    </section>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; min-height: 0 }
    .inspector-panel { display: flex; flex-direction: column; gap: 8px; border: 1px solid var(--surface-3); border-radius: 10px; background: var(--surface-1); padding: 12px; min-height: 180px; flex: 1 1 auto; overflow: hidden }
    .ins-body { flex: 1 1 auto; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 8px; margin: 0 -4px; padding: 0 4px }
    /* text boxes grow with their text instead of scrolling inside the panel */
    .ins-body .textarea { field-sizing: content; overflow: hidden; resize: none; flex: none }
    .inspector-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 32px }
    .ins-name { display: flex; align-items: center; gap: 2px; min-width: 0; flex: 1 }
    .ins-title { font-weight: 500; font-size: 13.5px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-left: 6px }
    .ins-count { font: 11px var(--mono); color: var(--text-mute); padding: 0 2px }
    .ins-acts { display: flex; gap: 2px; flex: none }
    .ib { display: grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: 8px; background: none; color: var(--text-mute); cursor: pointer; transition: background .15s, color .15s }
    .ib svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round }
    .ib:hover, .ib.on { background: var(--surface-2); color: var(--text) }
    .ib.on { color: var(--lime) }
    /* motion: items and modes glide in, the save bar pops up, the empty state fades */
    .ins-body { animation: ins-in .38s var(--spring) both }
    .inspector-foot { animation: ins-pop .3s var(--pop) both }
    .inspector-empty { animation: ins-fade .4s var(--spring) both }
    @keyframes ins-in { from { opacity: 0; transform: translateY(8px) } }
    @keyframes ins-pop { from { opacity: 0; transform: translateY(6px) scale(.98) } }
    @keyframes ins-fade { from { opacity: 0 } }
    .ins-label { font-size: 11px; color: var(--text-mute); margin-top: 4px; text-transform: uppercase; letter-spacing: 0.04em }
    .ins-note { font-size: 11px; margin-top: 4px }
    .inspector-foot { margin-top: 4px }
    .file-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12.5px; margin: 0 }
    .src-frame { width: 100%; flex: 1 1 auto; min-height: 420px; border: 1px solid var(--surface-3); border-radius: 6px; background: #fff }
    .link { color: var(--lime); text-decoration: underline }
    .inspector-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 24px 16px; text-align: center }
    .empty-symbol { font-size: 26px; opacity: 0.5 }
  `],
})
export class InspectorComponent {
  readonly store = inject(InspectorStore);
  /** Key of the file shown in its editor; every other file shows its preview. */
  readonly editing = signal<string | null>(null);
  toggleEdit(it: InspectorItem) { this.editing.set(this.editing() === it.key ? null : it.key); }
  private router = inject(Router);
  private sanitizer = inject(DomSanitizer);

  kindLabel(k: InspectorKind) { return ({ file: 'File', technique: 'Technique', prompt: 'Prompt', 'source-doc': 'Source doc', 'source-link': 'Source link' } as Record<InspectorKind, string>)[k]; }
  fileContent(it: InspectorItem) { return (it.data['content'] as string) ?? ''; }
  docText(it: InspectorItem) { return (it.data['text'] as string) ?? ''; }
  blobUrl(it: InspectorItem) { return (it.data['blobUrl'] as string) ?? ''; }
  trust(url: string): SafeResourceUrl { return this.sanitizer.bypassSecurityTrustResourceUrl(url); }
  openInLibrary(it: InspectorItem) {
    if (it.kind === 'technique') void this.router.navigate(['/techniques']);
    else if (it.kind === 'prompt') void this.router.navigate(['/prompts']);
    else if (it.kind === 'source-doc' || it.kind === 'source-link') void this.router.navigate(['/sources']);
  }
}
