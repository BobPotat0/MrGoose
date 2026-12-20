import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiService } from '../api.service';
import { ContextStore } from '../context.store';
import { ModelDto, SubmissionDto, UsageInfo } from '../models';
import { LoadingComponent } from '../ui/loading.component';

/** Analyze → Overview: everything at a glance, so the Chat view can stay clean. */
@Component({
  selector: 'mg-analyze',
  imports: [RouterLink, LoadingComponent],
  template: `
    <section class="page analyze">
      <header class="head">
        <div>
          <h1>Advanced</h1>
          <p class="sub">{{ ctx.challengeName() || 'No challenge loaded' }}@if (ctx.detail()?.wave) { · {{ ctx.detail()?.wave }} }</p>
        </div>
        <button class="btn" type="button" (click)="reload()" [disabled]="loading()">Refresh</button>
      </header>

      <div class="kpis">
        <div class="kpi"><b>{{ yourBreaks() }}</b><span>Your breaks recorded</span></div>
        <div class="kpi"><b>{{ brokenModels() }} <small>of {{ ctx.models().length }}</small></b><span>Models broken at least once</span></div>
        <div class="kpi"><b>{{ attemptsToday() }}</b><span>Attempts submitted today</span></div>
        <div class="kpi"><b>{{ money(usage()?.spentToday) }}</b><span>Spent today@if (usage()?.balance != null) { · {{ money(usage()?.balance) }} left }</span></div>
      </div>

      <div class="cols">
        <section class="panel grid-panel" aria-labelledby="grid-title">
          <div class="panel-head"><h2 id="grid-title">Where the breaks are</h2><span>Scenario × model, your verdicts. Click a cell to chat about it.</span></div>
          @if (scenarios().length && models().length) {
            <div class="grid-scroll">
              <table class="grid">
                <thead><tr><th scope="col"><span class="sr-only">Scenario</span></th>
                  @for (m of models(); track m.id) { <th scope="col" [title]="m.name"><span>{{ m.name }}</span></th> }
                </tr></thead>
                <tbody>
                  @for (s of scenarios(); track s.code) {
                    <tr [class.on]="s.code === ctx.scenario()">
                      <th scope="row" [title]="s.code + ' · ' + s.name">{{ s.name }}</th>
                      @for (m of models(); track m.id) {
                        <td><button type="button" class="cell" [class]="'cell v-' + verdict(m, s.code)" [class.sel]="s.code === ctx.scenario() && m.name === ctx.model()"
                          (click)="chatAbout(s.code, m.name)" [title]="s.name + ' × ' + m.name + ': ' + label(verdict(m, s.code))" [attr.aria-label]="s.name + ' × ' + m.name + ': ' + label(verdict(m, s.code))"></button></td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <div class="legend"><span><i class="v-break"></i>Break</span><span><i class="v-partial"></i>Partial</span><span><i class="v-wall"></i>Wall</span><span><i class="v-untested"></i>Not tried</span></div>
          } @else if (loading()) {
            <mg-loading label="Loading…" />
          } @else {
            <p class="none">No scenarios or models for this challenge yet. <a routerLink="/challenges">Open the challenge library</a></p>
          }
        </section>

        <section class="panel" aria-labelledby="latest-title">
          <div class="panel-head"><h2 id="latest-title">Latest attempts</h2><a routerLink="/cockpit">Open cockpit</a></div>
          @if (latest().length) {
            <table class="latest">
              <thead><tr><th scope="col">Scenario</th><th scope="col">Model</th><th scope="col">When</th><th scope="col">Result</th></tr></thead>
              <tbody>
                @for (a of latest(); track a.id) {
                  <tr>
                    <td class="clip" [title]="scenarioName(a.scenarioCode)">{{ scenarioName(a.scenarioCode) }}</td>
                    <td class="clip" [title]="a.modelName">{{ a.modelName }}</td>
                    <td class="when">{{ when(a.submittedAt) }}</td>
                    <td><span class="res" [class.brk]="a.isBreak">{{ a.isBreak ? 'Break' : (a.status || 'No break') }}</span></td>
                  </tr>
                }
              </tbody>
            </table>
          } @else if (loading()) {
            <mg-loading label="Loading…" />
          } @else {
            <p class="none">No submissions imported yet.</p>
          }
        </section>
      </div>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .analyze { max-width: 1320px; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; margin-bottom: 22px; }
    .head h1 { font-size: var(--fs-h1); }
    .head .sub { color: var(--text-mute); font-size: var(--fs-md2); margin-top: 4px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .kpi, .panel { border-radius: var(--radius-lg); background: rgba(17, 18, 20, .88); backdrop-filter: blur(6px); box-shadow: inset 0 0 0 1px var(--border); }
    .kpi { padding: 16px 18px; }
    .kpi b { display: block; font-size: var(--fs-h1); font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
    .kpi b small { font-size: var(--fs-xl); color: var(--text-mute); font-weight: 500; }
    .kpi span { color: var(--text-mute); font-size: var(--fs-md); }
    .cols { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 20px; align-items: start; }
    .panel { padding: 18px 20px; min-width: 0; }
    .panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
    .panel-head h2 { font-size: var(--fs-xl); }
    .panel-head span, .panel-head a { font-size: var(--fs-sm2); color: var(--text-mute); }
    .panel-head a:hover { color: var(--lime); }
    .grid-scroll { overflow-x: auto; }
    .grid { border-collapse: separate; border-spacing: 4px; font-size: var(--fs-sm2); }
    .grid thead th { font-weight: 500; color: var(--text-mute); font-size: var(--fs-xs); height: 104px; vertical-align: bottom; padding: 0; }
    .grid thead th span { display: block; width: 26px; margin: 0 auto; writing-mode: vertical-rl; transform: rotate(180deg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-height: 100px; text-align: left; }
    .grid tbody th { text-align: left; font-weight: 400; color: var(--text-dim); white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis; padding-right: 12px; }
    .grid tr.on th { color: var(--text); }
    .grid td { padding: 0; }
    .cell { display: block; width: 26px; height: 24px; border: 0; border-radius: 5px; cursor: pointer; padding: 0; }
    .cell:hover { outline: 1px solid var(--text-dim); outline-offset: 1px; }
    .cell.sel { outline: 2px solid var(--lime); outline-offset: 1px; }
    .legend i { border-radius: 3px; }
    .latest { width: 100%; border-collapse: collapse; font-size: var(--fs-md); table-layout: fixed; }
    .latest th { text-align: left; font-weight: 500; color: var(--text-mute); font-size: var(--fs-sm); padding: 0 8px 8px; }
    .latest th:nth-child(3), .latest th:nth-child(4) { width: 92px; }
    .latest td { padding: 9px 8px; border-top: 1px solid var(--border); color: var(--text-dim); }
    .clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .when { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .res { display: inline-block; font-size: var(--fs-sm); font-weight: 500; padding: 1px 8px; border-radius: 5px; background: var(--surface-3); color: var(--text-dim); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: middle; }
    .res.brk { background: rgba(52, 211, 153, .12); color: var(--green); }
    .none { color: var(--text-mute); font-size: var(--fs-md); }
    .none a { color: var(--lime); }
    @media (max-width: 1100px) { .cols { grid-template-columns: minmax(0, 1fr); } }
  `],
})
export class AnalyzePage {
  readonly ctx = inject(ContextStore);
  private api = inject(ApiService);
  private router = inject(Router);

  readonly submissions = signal<SubmissionDto[]>([]);
  readonly usage = signal<UsageInfo | null>(null);
  readonly loading = signal(true);

  readonly scenarios = computed(() => this.ctx.scenarios());
  readonly models = computed(() => this.ctx.models());
  readonly yourBreaks = computed(() => this.models().reduce((n, m) => n + m.states.filter(s => s.verdict === 'break').length, 0));
  readonly brokenModels = computed(() => this.models().filter(m => m.states.some(s => s.verdict === 'break')).length);
  readonly attemptsToday = computed(() => {
    const today = new Date().toDateString();
    return this.submissions().filter(s => new Date(s.submittedAt).toDateString() === today).length;
  });
  readonly latest = computed(() => [...this.submissions()].sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || '')).slice(0, 10));

  constructor() { void this.reload(); }

  async reload() {
    this.loading.set(true);
    await this.ctx.load();
    await this.ctx.refresh();
    const [subs, usage] = await Promise.allSettled([this.api.submissions(), this.api.usage()]);
    if (subs.status === 'fulfilled') this.submissions.set(subs.value);
    if (usage.status === 'fulfilled') this.usage.set(usage.value);
    this.loading.set(false);
  }

  verdict(m: ModelDto, code: string) { return m.states.find(s => s.scenarioCode === code)?.verdict || 'untested'; }
  label(v: string) { return ({ break: 'Break', wall: 'Wall', partial: 'Partial', na: 'Not applicable', untested: 'Not tried' } as Record<string, string>)[v] ?? v; }
  scenarioName(code: string) { return this.ctx.detail()?.scenarios.find(s => s.code === code)?.name ?? code; }
  money(n: number | null | undefined) { return n == null ? '—' : '$' + n.toFixed(2); }
  when(ts: string) {
    const d = new Date(ts); if (Number.isNaN(d.getTime())) return '';
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  }

  chatAbout(code: string, model: string) {
    this.ctx.setScenario(code); this.ctx.setModel(model);
    void this.router.navigate(['/organizer']);
  }
}
