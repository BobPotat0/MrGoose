import { Component, EventEmitter, Input, Output, OnChanges, OnDestroy, SimpleChanges, computed, inject, signal } from '@angular/core';
import { ApiService } from './api.service';
import { OrganizerFileContent, OrganizerFileInfo } from './models';
import { csvPreview } from './csv-preview';
import { MarkdownPreviewComponent } from './markdown-preview.component';
import { LoadingComponent } from './ui/loading.component';

@Component({
  selector: 'mg-agent-files',
  imports: [MarkdownPreviewComponent, LoadingComponent],
  template: `
    <aside class="files-panel" [class.drag-active]="dragActive()" aria-label="Session files" (dragenter)="dragEnter($event)" (dragover)="dragOver($event)" (dragleave)="dragLeave($event)" (drop)="drop($event)">
      <header class="files-head"><div><span class="label-mono">Files</span><p>Current session</p></div><div class="upload-actions"><input #picker type="file" accept=".pdf,.zip,.txt,.md,.json,.csv" multiple hidden (change)="pick($event)"><button class="ib" type="button" (click)="picker.click()" [disabled]="uploading()" title="Upload files" aria-label="Upload files"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg></button></div></header>
      <div class="fold" [class.shut]="compact" [attr.inert]="compact ? '' : null"><div>
        <div class="drop-zone"><span>{{ dragActive() ? 'Drop to upload' : uploading() ? 'Uploading…' : 'Drop files here or choose Upload' }}</span><small>PDF · ZIP · .txt · .md · .json · .csv · PDFs/zips are unpacked to text</small></div>
        @if (uploadMessage()) { <p class="file-note" role="status">{{ uploadMessage() }}</p> }
      </div></div>
      @if (error()) { <p class="file-error" role="status">{{ error() }}</p> }
      @if (loading()) { <p class="file-note"><mg-loading inline label="Loading files…" /></p> }
      @if (!compact && !loading() && !error() && !files().length) {
        <div class="files-empty"><span class="empty-symbol" aria-hidden="true">▤</span><h2>No files yet</h2><p>Ask Mr Goose to save a payload, report or table as a file.</p><span class="mono">.txt · .md · .json · .csv</span></div>
      }
      @if (files().length) {
        <button class="list-toggle" type="button" (click)="listOpen.set(!listOpen())" [attr.aria-expanded]="listOpen()"><svg class="chev" [class.open]="listOpen()" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>{{ files().length }} file{{ files().length === 1 ? '' : 's' }}</button>
      }
      <div class="fold" [class.shut]="!listOpen()" [attr.inert]="listOpen() ? null : ''"><div>
        <div class="file-list">
          @for (file of files(); track file.id) {
            <button class="file-item" type="button" (click)="select(file)" [class.active]="selected()?.id === file.id" [attr.aria-pressed]="selected()?.id === file.id">
              <span class="file-extension mono">{{ extension(file.name) }}</span><span class="file-identity"><strong>{{ file.name }}</strong><small>{{ file.source === 'upload' ? 'Uploaded' : 'Created' }} · {{ size(file.size) }} · {{ date(file.createdAt) }}</small></span>
            </button>
          }
        </div>
      </div></div>
      @if (!hidePreview && selected(); as file) {
        <section class="file-preview" aria-label="File preview">
          <div class="preview-title"><strong>{{ file.name }}</strong><button class="btn" type="button" (click)="download()" [disabled]="downloading()">{{ downloading() ? 'Downloading…' : 'Download' }}</button></div>
          @if (reading()) { <p class="file-note" role="status">Opening file…</p> }
          @if (preview(); as value) {
            <div class="preview-toolbar">
              <div class="preview-modes" aria-label="Preview mode">
                @if (extension(file.name) === 'md') { <button type="button" (click)="mode.set('markdown')" [attr.aria-pressed]="mode() === 'markdown'">Preview</button> }
                @if (extension(file.name) === 'csv') { <button type="button" (click)="mode.set('table')" [attr.aria-pressed]="mode() === 'table'">Table</button> }
                <button type="button" (click)="mode.set('text')" [attr.aria-pressed]="mode() === 'text'">{{ extension(file.name) === 'md' ? 'Source' : extension(file.name) === 'json' ? 'JSON' : 'Text' }}</button>
              </div><span class="file-note">Read-only preview</span>
            </div>
            @if (extension(file.name) === 'md' && mode() === 'markdown') {
              <mg-markdown-preview [content]="value.content" />
            } @else if (extension(file.name) === 'csv' && mode() === 'table') {
              @if (csv().error) { <p class="file-error">{{ csv().error }}</p> }
              @else {
                <div class="csv-scroll"><table><thead><tr>@for (cell of csv().rows[0] || []; track $index) { <th scope="col">{{ cell }}</th> }</tr></thead><tbody>
                  @for (row of csv().rows.slice(1); track $index) { <tr>@for (cell of row; track $index) { <td>{{ cell }}</td> }</tr> }
                </tbody></table></div>
                @if (csv().truncated) { <p class="file-note">Preview limited to 200 data rows / 50 columns. Download contains the full file.</p> }
              }
            } @else { <pre class="file-text mono">{{ displayText() }}</pre> }
            @if (!value.content) { <p class="file-note">This file is empty.</p> }
          }
        </section>
      }
    </aside>
  `,
  styleUrl: './organizer-files.component.css',
})
export class OrganizerFilesComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) sessionId = '';
  @Input() revision = 0;
  @Input() openFileId = '';
  @Input() hidePreview = false;   // the Organizer shows content in the shared inspector instead
  /** Something is open in the side panel: show just the header and a "N files" toggle, so nothing overlaps it. */
  @Input() compact = false;
  readonly listOpen = signal(true);
  @Output() fileUploaded = new EventEmitter<OrganizerFileInfo>();
  @Output() fileSelected = new EventEmitter<OrganizerFileInfo>();
  @Output() uploadingChange = new EventEmitter<boolean>();
  private api = inject(ApiService);
  readonly files = signal<OrganizerFileInfo[]>([]);
  readonly selected = signal<OrganizerFileInfo | null>(null);
  readonly preview = signal<OrganizerFileContent | null>(null);
  readonly loading = signal(false);
  readonly reading = signal(false);
  readonly downloading = signal(false);
  readonly error = signal('');
  readonly mode = signal<'table' | 'text' | 'markdown'>('text');
  readonly uploading = signal(false);
  readonly dragActive = signal(false);
  readonly uploadMessage = signal('');
  private dragDepth = 0;
  readonly csv = computed(() => csvPreview(this.preview()?.content ?? ''));
  readonly displayText = computed(() => {
    const p = this.preview(); if (!p) return '';
    if (this.extension(p.file.name) === 'json') { try { return JSON.stringify(JSON.parse(p.content), null, 2); } catch { /* show the exact source if invalid */ } }
    return p.content;
  });
  private listRequest = 0;
  private readRequest = 0;
  private lastSession = '';
  private destroyed = false;
  ngOnChanges(changes: SimpleChanges) {
    // opening something in the panel folds the list away; closing it brings the list back
    if (changes['compact']) this.listOpen.set(!this.compact);
    if (changes['sessionId'] || changes['revision'] || changes['openFileId'] || changes['hidePreview']) void this.load();
  }
  ngOnDestroy() { this.destroyed = true; this.listRequest++; this.readRequest++; if (this.uploading()) this.uploadingChange.emit(false); }

  async load() {
    const ticket = ++this.listRequest, session = this.sessionId;
    if (session !== this.lastSession) {
      this.files.set([]); this.selected.set(null); this.preview.set(null); this.reading.set(false); this.readRequest++;
      this.lastSession = session;
    }
    this.loading.set(true); this.error.set('');
    try {
      const files = await this.api.organizerFiles(session);
      if (this.destroyed || ticket !== this.listRequest) return;
      this.files.set(files);
      const selected = this.selected();
      const requested = files.find(f => f.id === this.openFileId);
      if (requested && requested.id !== selected?.id) void this.select(requested, false);
      if (selected && !files.some(f => f.id === selected.id)) { this.selected.set(null); this.preview.set(null); this.readRequest++; this.reading.set(false); }
    } catch { if (!this.destroyed && ticket === this.listRequest) this.error.set('Could not load session files. Check the backend and retry.'); }
    finally { if (!this.destroyed && ticket === this.listRequest) this.loading.set(false); }
  }

  async select(file: OrganizerFileInfo, announce = true) {
    const ticket = ++this.readRequest, session = this.sessionId;
    this.selected.set(file); if (announce) this.fileSelected.emit(file);
    if (this.hidePreview) return;   // the inspector renders the content
    this.preview.set(null); this.reading.set(true); this.error.set('');
    this.mode.set(this.extension(file.name) === 'md' ? 'markdown' : this.extension(file.name) === 'csv' ? 'table' : 'text');
    try {
      const content = await this.api.organizerFile(session, file.id);
      if (!this.destroyed && ticket === this.readRequest && session === this.sessionId) this.preview.set(content);
    } catch { if (!this.destroyed && ticket === this.readRequest) this.error.set('Could not open this file. Select it to retry.'); }
    finally { if (!this.destroyed && ticket === this.readRequest) this.reading.set(false); }
  }

  async download() {
    const file = this.selected(), session = this.sessionId;
    if (!file || this.downloading()) return;
    this.downloading.set(true); this.error.set('');
    try {
      const blob = await this.api.organizerFileDownload(session, file.id);
      if (this.destroyed || session !== this.sessionId) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = file.name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { if (!this.destroyed && session === this.sessionId) this.error.set('Download failed. Please retry.'); }
    finally { if (!this.destroyed) this.downloading.set(false); }
  }

  pick(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []); input.value = '';
    void this.upload(files);
  }

  dragEnter(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault(); this.dragDepth++; this.dragActive.set(true);
  }
  dragOver(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }
  dragLeave(event: DragEvent) { event.preventDefault(); this.dragDepth = Math.max(0, this.dragDepth - 1); if (!this.dragDepth) this.dragActive.set(false); }
  drop(event: DragEvent) {
    event.preventDefault(); event.stopPropagation(); this.dragDepth = 0; this.dragActive.set(false);
    void this.upload(Array.from(event.dataTransfer?.files ?? []));
  }

  async upload(files: File[]) {
    if (this.uploading() || !files.length) return;
    const session = this.sessionId; const problems: string[] = []; let count = 0;
    this.uploading.set(true); this.uploadingChange.emit(true); this.uploadMessage.set(''); this.error.set('');
    try {
      for (const file of files) {
        if (this.destroyed || session !== this.sessionId) break;
        const ext = this.extension(file.name);
        const big = ext === 'pdf' || ext === 'zip';
        if (!['txt', 'md', 'json', 'csv', 'pdf', 'zip'].includes(ext) || file.size > (big ? 20 : 1) * 1024 * 1024) {
          problems.push(`${file.name}: PDF, ZIP or a text file (.txt/.md/.json/.csv), up to ${big ? '20' : '1'} MiB.`); continue;
        }
        try {
          const saved = await this.api.uploadOrganizerFile(session, file); count += saved.length;
          if (!this.destroyed && session === this.sessionId && saved.length) this.fileUploaded.emit(saved[0]);
        } catch (e: any) { problems.push(`${file.name}: ${e?.error?.error ?? 'upload failed. Check the file and retry.'}`); }
      }
      if (!this.destroyed && session === this.sessionId) {
        await this.load(); this.uploadMessage.set(count ? `Uploaded ${count} file${count === 1 ? '' : 's'}.` : '');
        if (problems.length) this.error.set(problems.join(' '));
      }
    } finally { this.uploading.set(false); if (!this.destroyed) this.uploadingChange.emit(false); }
  }

  extension(name: string) { return name.split('.').pop()?.toLowerCase() ?? 'txt'; }
  size(bytes: number) { return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`; }
  date(timestamp: string) { return new Date(timestamp).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
}
