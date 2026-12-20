import { Component, booleanAttribute, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { QuickActionDto } from '../models';

/**
 * Shared "/" skills menu — the editable, persisted quick-action list used by the Chat composer and the
 * Cockpit. The host owns the list (actions, two-way), the "/" trigger, and what a pick does (run); this
 * component owns the pop-over menu + the add/edit/delete sheet and emits persist/reset so each host saves
 * to its own store.
 *   <mg-skills [(actions)]="skills" [(open)]="skillsOpen" [disabled]="busy()"
 *              (run)="runSkill($event)" (persist)="saveSkills()" (reset)="resetSkills()" />
 */
@Component({
  selector: 'mg-skills',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="skills-wrap">
      <div class="skills" [class.open]="open()" role="menu" aria-label="Skills">
        <div class="skills-head"><span>Skills</span><span class="muted">Right-click a skill to edit it</span></div>
        <div class="quick-actions">
          @for (a of actions(); track a.id; let i = $index) {
            <button class="skill" [style.--i]="i" type="button" role="menuitem" (click)="pick(a)" (contextmenu)="edit($event, a)" [disabled]="disabled()"><span class="slash" aria-hidden="true">/</span>{{ a.label }}@if (!a.send) { <span class="muted">fills the box</span> }</button>
          }
          <button class="skill add" type="button" (click)="add()" [disabled]="disabled()">+ New skill</button>
        </div>
      </div>
      @if (editing()) {
        <div class="card alt qa-editor">
          <div class="row spread"><strong>{{ isNew() ? 'New skill' : 'Edit skill' }}</strong><button class="btn ghost" type="button" (click)="editing.set(null)">Close</button></div>
          <input class="input" style="margin-top: 8px" [(ngModel)]="draft.label" placeholder="Skill name" />
          <textarea class="textarea" style="min-height: 120px; margin-top: 8px" [(ngModel)]="draft.prompt" placeholder="The prompt this skill sends or fills in"></textarea>
          <label class="row" style="margin-top: 8px; gap: 6px; font-size: var(--fs-md)"><input type="checkbox" [(ngModel)]="draft.send" /> Runs immediately (otherwise fills the box for you to finish)</label>
          <div class="row" style="margin-top: 10px; gap: 6px">
            <button class="btn primary" type="button" (click)="save()" [disabled]="!draft.label.trim() || !draft.prompt.trim()">Save</button>
            @if (!isNew()) { <button class="btn danger" type="button" (click)="remove()">Delete</button> }
            <span class="grow"></span>
            <button class="btn" type="button" (click)="doReset()" title="Restore the built-in skills">Reset all to default</button>
          </div>
        </div>
      }
    </div>
  `,
  styles: [`
    :host { display: block; }
    .skills-wrap { position: relative; }
    .skills { position: absolute; left: 0; right: 0; min-width: 320px; max-width: 92vw; bottom: calc(100% + 8px); padding: 10px; border-radius: var(--radius-lg); background: var(--surface-2); box-shadow: var(--shadow-pop); z-index: 20;
      transform-origin: 12% 100%; transform: translateY(8px) scale(.96); opacity: 0; visibility: hidden; transition: transform .4s var(--spring), opacity .2s, visibility 0s .4s; }
    .skills.open { transform: none; opacity: 1; visibility: visible; transition: transform .4s var(--spring), opacity .2s; }
    .skills .skill { opacity: 0; transform: translateY(4px); }
    .skills.open .skill { opacity: 1; transform: none; transition: opacity .3s var(--spring) calc(var(--i) * 22ms + 60ms), transform .4s var(--spring) calc(var(--i) * 22ms + 60ms), background .12s; }
    .skills-head { display: flex; justify-content: space-between; padding: 2px 6px 8px; font-size: var(--fs-sm2); font-weight: 600; }
    .skills-head .muted { font-weight: 400; }
    .quick-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px; }
    .skill { display: flex; align-items: baseline; gap: 6px; border: 0; background: none; color: var(--text); font: 13px var(--sans); text-align: left; padding: 7px 8px; border-radius: 7px; cursor: pointer; }
    .skill:hover { background: var(--surface-3); }
    .skill .slash { color: var(--lime); font-family: var(--mono); }
    .skill .muted { font-size: var(--fs-sm); margin-left: auto; }
    .skill.add { color: var(--text-dim); }
    .skill:disabled { opacity: .45; cursor: not-allowed; }
    .qa-editor { margin-top: 8px; }
  `],
})
export class SkillsComponent {
  readonly actions = model<QuickActionDto[]>([]);
  readonly open = model(false);
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly run = output<QuickActionDto>();
  readonly persist = output<void>();
  readonly reset = output<void>();

  readonly editing = signal<string | null>(null);
  readonly isNew = signal(false);
  draft: QuickActionDto = { id: '', label: '', prompt: '', send: false };

  pick(a: QuickActionDto) { if (this.disabled()) return; this.open.set(false); this.run.emit(a); }
  edit(ev: MouseEvent, a: QuickActionDto) { ev.preventDefault(); this.open.set(false); this.draft = { ...a }; this.isNew.set(false); this.editing.set(a.id); }
  add() { this.open.set(false); this.draft = { id: crypto.randomUUID(), label: '', prompt: '', send: false }; this.isNew.set(true); this.editing.set(this.draft.id); }
  save() {
    const d: QuickActionDto = { ...this.draft, label: this.draft.label.trim(), prompt: this.draft.prompt };
    if (!d.label || !d.prompt.trim()) return;
    this.actions.update(list => { const i = list.findIndex(x => x.id === d.id); if (i >= 0) { const n = [...list]; n[i] = d; return n; } return [...list, d]; });
    this.editing.set(null);
    this.persist.emit();
  }
  remove() {
    const id = this.editing(); if (!id) return;
    this.actions.update(list => list.filter(x => x.id !== id));
    this.editing.set(null);
    this.persist.emit();
  }
  doReset() { this.editing.set(null); this.reset.emit(); }
}
