import { Component, booleanAttribute, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

export interface SidebarSession { id: string; title: string; challengeSlug: string; archived?: boolean; updatedAt?: string; }
export interface SidebarFolder { slug: string; name: string; }

/**
 * mg-session-sidebar — a folder-grouped, collapsible session list (sessions grouped by challenge),
 * with new / open / rename / delete / archive. Owns only the UI; the host owns the data and persistence.
 */
@Component({
  selector: 'mg-session-sidebar',
  standalone: true,
  imports: [FormsModule],
  host: { '(document:keydown.escape)': 'renaming.set(null)' },
  template: `
    <div class="ssb">
      <button class="ssb-new" type="button" (click)="create.emit()" [disabled]="disabled()">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg> New session
      </button>

      @for (f of folders(); track f.slug) {
        <div class="ssb-folder" [class.closed]="!isOpen(f.slug)">
          <div class="ssb-folder-head">
            <button class="ssb-folder-toggle" type="button" (click)="toggle(f.slug)">
              <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
              <span class="ssb-folder-name">{{ f.name }}</span>
              <span class="ssb-count">{{ f.sessions.length }}</span>
            </button>
          </div>
          <div class="ssb-kids">
            <div>
              @for (s of f.sessions; track s.id) {
                @if (renaming() === s.id) {
                  <input class="ssb-rename" [(ngModel)]="draft" (keydown.enter)="commitRename(s.id)" (keydown.escape)="renaming.set(null)" (blur)="commitRename(s.id)" autofocus />
                } @else {
                  <div class="ssb-row" [class.active]="s.id === activeId()">
                    <button class="ssb-open" type="button" (click)="open.emit(s.id)" [title]="s.title">
                      @if (s.id === activeId()) { <span class="ssb-dot" aria-hidden="true"></span> }
                      <span class="ssb-name">{{ s.title }}</span>
                    </button>
                    <div class="ssb-acts">
                      <button type="button" title="Rename" aria-label="Rename" (click)="startRename(s.id, s.title)"><svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
                      <button type="button" [title]="s.archived ? 'Unarchive' : 'Archive'" [attr.aria-label]="s.archived ? 'Unarchive' : 'Archive'" (click)="archiveToggle.emit(s.id)"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4"/><path d="M5 8v12h14V8M10 12h4"/></svg></button>
                      <button type="button" title="Delete" aria-label="Delete" (click)="remove.emit(s.id)"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/></svg></button>
                    </div>
                  </div>
                }
              }
              @if (!f.sessions.length) { <p class="ssb-empty">No sessions here yet.</p> }
            </div>
          </div>
        </div>
      }

      @if (archived().length) {
        <button class="ssb-arch-toggle" type="button" (click)="showArchived.set(!showArchived())">
          <svg class="chev" [class.open]="showArchived()" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
          Archived ({{ archived().length }})
        </button>
        @if (showArchived()) {
          @for (s of archived(); track s.id) {
            <div class="ssb-row archived" [class.active]="s.id === activeId()">
              <button class="ssb-open" type="button" (click)="open.emit(s.id)" [title]="s.title"><span class="ssb-name">{{ s.title }}</span></button>
              <div class="ssb-acts">
                <button type="button" title="Unarchive" aria-label="Unarchive" (click)="archiveToggle.emit(s.id)"><svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
                <button type="button" title="Delete" aria-label="Delete" (click)="remove.emit(s.id)"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/></svg></button>
              </div>
            </div>
          }
        }
      }
    </div>
  `,
  styles: [`
    :host { display: block; min-height: 0; overflow-y: auto; }
    .ssb { display: flex; flex-direction: column; gap: 1px; padding: 10px 8px; }
    .ssb-new { display: flex; align-items: center; gap: 8px; width: 100%; height: 34px; padding: 0 10px; margin-bottom: 8px;
      border: 0; border-radius: var(--radius); background: transparent; color: var(--text-dim); font: 500 var(--fs-md2) var(--sans); cursor: pointer; transition: background .15s, color .15s; }
    .ssb-new:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
    .ssb-new:disabled { opacity: .5; cursor: not-allowed; }
    .ssb-new svg { width: 16px; height: 16px; flex: none; fill: none; stroke: var(--lime); stroke-width: 1.8; stroke-linecap: round; }

    .ssb-folder-head { display: flex; align-items: center; height: 32px; border-radius: var(--radius); transition: background .15s; }
    .ssb-folder-head:hover { background: var(--surface-2); }
    .ssb-folder-toggle { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; height: 100%; padding: 0 8px; border: 0; background: none; color: var(--text); font: 500 var(--fs-md2) var(--sans); text-align: left; cursor: pointer; }
    .ssb-folder-toggle .chev { width: 14px; height: 14px; flex: none; fill: none; stroke: var(--text-mute); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; transition: transform .3s var(--pop); }
    .ssb-folder.closed .chev { transform: rotate(0); }
    .ssb-folder:not(.closed) .chev { transform: rotate(90deg); }
    .ssb-folder-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ssb-count { color: var(--text-mute); font-size: var(--fs-xs); }

    .ssb-kids { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .3s var(--spring), opacity .25s; }
    .ssb-folder.closed .ssb-kids { grid-template-rows: 0fr; opacity: 0; }
    .ssb-kids > div { overflow: hidden; display: flex; flex-direction: column; gap: 1px; }

    .ssb-row { display: flex; align-items: center; border-radius: var(--radius); padding-left: 22px; transition: background .12s; }
    .ssb-row:hover { background: var(--surface-2); }
    .ssb-row.active { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--lime); }
    .ssb-row.archived { opacity: .7; padding-left: 10px; }
    .ssb-open { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 6px; border: 0; background: none; color: var(--text-dim); font: var(--fs-md) var(--sans); text-align: left; cursor: pointer; }
    .ssb-row.active .ssb-open { color: var(--text); }
    .ssb-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ssb-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--lime); box-shadow: 0 0 8px rgba(182, 242, 61, .6); }
    .ssb-acts { display: flex; gap: 1px; opacity: 0; transition: opacity .12s; }
    .ssb-row:hover .ssb-acts, .ssb-row:focus-within .ssb-acts { opacity: 1; }
    .ssb-acts button { width: 24px; height: 24px; display: grid; place-items: center; border: 0; border-radius: 6px; background: none; color: var(--text-mute); cursor: pointer; }
    .ssb-acts button:hover { background: var(--surface-3); color: var(--text); }
    .ssb-acts svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
    .ssb-empty { margin: 0; padding: 4px 10px 6px 22px; font-size: var(--fs-sm2); color: var(--text-mute); }
    .ssb-rename { width: calc(100% - 4px); height: 30px; margin: 1px 2px; padding: 0 8px; border: 0; border-radius: var(--radius); background: var(--bg); color: var(--text); font: var(--fs-md) var(--sans); box-shadow: inset 0 0 0 1px var(--lime); outline: none; }

    .ssb-arch-toggle { display: flex; align-items: center; gap: 6px; width: 100%; margin-top: 8px; padding: 6px 8px; border: 0; background: none; color: var(--text-mute); font: var(--fs-sm) var(--sans); cursor: pointer; }
    .ssb-arch-toggle:hover { color: var(--text-dim); }
    .ssb-arch-toggle .chev { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; transition: transform .3s var(--pop); }
    .ssb-arch-toggle .chev.open { transform: rotate(90deg); }
  `],
})
export class SessionSidebarComponent {
  readonly sessions = input<SidebarSession[]>([]);
  readonly folderMeta = input<SidebarFolder[]>([]);
  readonly activeId = input<string>('');
  readonly disabled = input(false, { transform: booleanAttribute });

  readonly open = output<string>();
  readonly create = output<void>();
  readonly remove = output<string>();
  readonly rename = output<{ id: string; title: string }>();
  readonly archiveToggle = output<string>();

  private readonly openFolders = signal<Set<string>>(new Set());
  readonly showArchived = signal(false);
  readonly renaming = signal<string | null>(null);
  draft = '';

  /** Non-archived sessions grouped into challenge folders, newest-updated folder first. */
  readonly folders = computed(() => {
    const live = this.sessions().filter(s => !s.archived);
    const nameOf = (slug: string) => this.folderMeta().find(f => f.slug === slug)?.name ?? (slug || 'No challenge');
    const bySlug = new Map<string, SidebarSession[]>();
    for (const s of live) { (bySlug.get(s.challengeSlug) ?? bySlug.set(s.challengeSlug, []).get(s.challengeSlug)!).push(s); }
    return [...bySlug.entries()].map(([slug, sessions]) => ({ slug, name: nameOf(slug), sessions }));
  });
  readonly archived = computed(() => this.sessions().filter(s => s.archived));

  isOpen(slug: string) { return !this.openFolders().has(slug); }   // open by default; the set holds collapsed slugs
  toggle(slug: string) { this.openFolders.update(set => { const n = new Set(set); n.has(slug) ? n.delete(slug) : n.add(slug); return n; }); }

  startRename(id: string, title: string) { this.draft = title; this.renaming.set(id); }
  commitRename(id: string) {
    if (this.renaming() !== id) return;
    const title = this.draft.trim();
    this.renaming.set(null);
    if (title) this.rename.emit({ id, title });
  }
}
