import { Component, signal } from '@angular/core';
import { WorkbenchPage } from './workbench';
import { InvestigationsPage } from './investigations';

/**
 * Advanced → Cockpit: the merged attack surface. Two tabs:
 *  - Loop: the autopilot attack view (the attacker drives the live arena itself — reads the form, fills it with
 *    arena_write, picks sites/actions, reads the reply — and stops before the final Launch, which stays the
 *    operator's click). This is the Workbench view.
 *  - Evidence: the forensic pipeline (attempts, observations, baseline↔candidate compare, evidence export/verify).
 *    This is the Investigations view.
 * (Phase 3 merge: Workbench + Investigations under one route. Follow-up: strip the now-redundant manual field
 * builder from the Loop view, since the attacker fills the arena directly.)
 */
@Component({
  selector: 'mg-cockpit',
  imports: [WorkbenchPage, InvestigationsPage],
  template: `
    <div class="cockpit">
      <nav class="cockpit-tabs" aria-label="Cockpit view">
        <button type="button" class="ct" [class.active]="tab() === 'loop'" (click)="tab.set('loop')" [attr.aria-current]="tab() === 'loop' ? 'page' : null">Loop</button>
        <button type="button" class="ct" [class.active]="tab() === 'evidence'" (click)="tab.set('evidence')" [attr.aria-current]="tab() === 'evidence' ? 'page' : null">Evidence</button>
      </nav>
      <!-- both stay mounted so switching tabs never discards an in-flight craft or a loaded attempt -->
      <div class="pane" [hidden]="tab() !== 'loop'"><mg-workbench /></div>
      <div class="pane" [hidden]="tab() !== 'evidence'"><mg-investigations /></div>
    </div>
  `,
  styles: [`
    :host { display: block; }
    .cockpit-tabs { display: flex; gap: 4px; padding: 10px 18px 0; }
    .ct { appearance: none; background: transparent; border: 0; color: var(--text-mute); font: inherit; font-size: var(--fs-md2);
      padding: 7px 14px; border-radius: 8px 8px 0 0; cursor: pointer; border-bottom: 2px solid transparent; }
    .ct:hover { color: var(--text); }
    .ct.active { color: var(--text); border-bottom-color: var(--lime); }
    .pane[hidden] { display: none; }
  `],
})
export class CockpitPage {
  readonly tab = signal<'loop' | 'evidence'>('loop');
}
