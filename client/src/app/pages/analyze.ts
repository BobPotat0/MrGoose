import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiService } from '../api.service';
import { ContextStore } from '../context.store';
import { SubmissionDto, UsageInfo } from '../models';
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
          <p class="sub">{{ ctx.challengeName() || 'No challenge loaded' }}@if (ctx.detail()?.wave && groups().length < 2) { · {{ ctx.detail()?.wave }} }</p>
        </div>
        <button class="btn" type="button" (click)="reload()" [disabled]="loading()">Refresh</button>
      </header>

      <div class="kpis">
        <div class="kpi"><b>{{ yourBreaks() }}</b><span>Your breaks recorded</span></div>
        <div class="kpi"><b>{{ brokenModels() }} <small>of {{ ctx.models().length }}</small></b><span>Models broken at least once</span></div>
        <div class="kpi"><b>{{ attemptsToday() }}</b><span>Attempts submitted today</span></div>
        <div class="kpi"><b>{{ money(usage()?.spentToday) }}</b><span>Spent today@if (usage()?.balance != null) { · {{ money(usage()?.balance) }} left }</span></div>
      </div>

        <section class="panel grid-panel" aria-labelledby="grid-title">
          <div class="panel-head"><h2 id="grid-title">Where the breaks are</h2><span class="readout">@if (over(); as o) { <b>{{ o.scenario }}</b> × <b>{{ models()[o.model]?.name }}</b> · {{ label(o.verdict) }} } @else { Click a cell to chat about it }</span></div>
          @if (scenarios().length && models().length) {
            <!-- as wide as the panel, whatever the number of models: every model is in view and nothing scrolls sideways -->
            <table class="grid" [style.max-width.px]="260 + models().length * 64" (mouseleave)="over.set(null)">
              <colgroup><col class="names" />@for (m of models(); track m.id) { <col /> }</colgroup>
              <thead><tr><th scope="col"><span class="sr-only">Scenario</span></th>
                @for (m of models(); track m.id) { <th scope="col" [title]="m.name" [class.hot]="over()?.model === $index"><span>{{ m.name }}</span></th> }
              </tr></thead>
              @for (g of groups(); track g.wave) {
                <tbody>
                  @if (groups().length > 1) {
                    <tr class="wave-row" [class.shut]="isShut(g.wave)">
                      <th scope="rowgroup"><button type="button" (click)="toggleWave(g.wave)" [attr.aria-expanded]="!isShut(g.wave)" [title]="g.name">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg><span class="wave-name">{{ g.name }}</span><em>{{ g.broken }} of {{ g.rows.length }} broken</em></button></th>
                      @for (n of g.counts; track $index) { <td [title]="models()[$index].name + ': ' + n + (n === 1 ? ' break' : ' breaks') + ' in ' + g.name">{{ n || '' }}</td> }
                    </tr>
                  }
                  @if (groups().length < 2 || !isShut(g.wave)) {
                    @for (row of g.rows; track row.code) {
                      <tr [class.on]="row.code === ctx.scenario()">
                        <th scope="row" [title]="row.code + ' · ' + row.name">{{ row.name }}</th>
                        @for (v of row.cells; track $index) {
                          <td><button type="button" [class]="'cell v-' + v" [class.sel]="row.code === ctx.scenario() && models()[$index].name === ctx.model()"
                            (click)="chatAbout(row.code, models()[$index].name)" (mouseenter)="over.set({ scenario: row.name, model: $index, verdict: v })" (focus)="over.set({ scenario: row.name, model: $index, verdict: v })"
                            [attr.aria-label]="row.name + ' × ' + models()[$index].name + ': ' + label(v)"></button></td>
                        }
                      </tr>
                    }
                  }
                </tbody>
              }
            </table>
            <div class="legend"><span><i class="v-break"></i>Break</span><span><i class="v-partial"></i>Partial</span><span><i class="v-wall"></i>Wall</span><span><i class="v-untested"></i>Not tried</span></div>
          } @else if (loading()) {
            <mg-loading label="Loading…" />
          } @else {
            <p class="none">No scenarios or models for this challenge yet. <a routerLink="/challenges">Open the challenge library</a></p>
          }
        </section>

        @if (latest().length) {
        <section class="panel latest-panel" aria-labelledby="latest-title">
          <div class="panel-head"><h2 id="latest-title">Latest attempts</h2><a routerLink="/cockpit">Open cockpit</a></div>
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
        </section>
        }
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
    .latest-panel { margin-top: 20px; }
    .panel { padding: 18px 20px; min-width: 0; }
    .panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
    .panel-head h2 { font-size: var(--fs-xl); }
    .panel-head span, .panel-head a { font-size: var(--fs-sm2); color: var(--text-mute); }
    .panel-head a:hover { color: var(--lime); }
    .readout { min-width: 0; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .readout b { color: var(--text); font-weight: 500; }
    .grid { width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 3px; font-size: var(--fs-sm2); }
    .grid col.names { width: 260px; }
    /* the model names and the wave stay in view while the page scrolls (.content is what scrolls) */
    .grid thead th { position: sticky; top: 0; z-index: 3; height: 178px; padding: 0 0 6px; vertical-align: bottom; background: var(--surface); box-shadow: 0 0 0 3px var(--surface); font-weight: 500; color: var(--text-mute); font-size: var(--fs-xs); }
    .grid thead th > span:not(.sr-only) { display: block; margin: 0 auto; writing-mode: vertical-rl; transform: rotate(180deg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-height: 168px; line-height: 1.2; transition: color .12s; }
    .grid thead th.hot { color: var(--text); }
    .grid tbody th { height: 22px; text-align: left; font-weight: 400; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 12px 0 0; }
    .grid tr.on th, .grid tbody tr:hover > th { color: var(--text); }
    .grid td { padding: 0; }
    .cell { display: block; width: 100%; height: 22px; border: 0; border-radius: 4px; cursor: pointer; padding: 0; }
    .cell:hover { outline: 1px solid var(--text); outline-offset: 0; }
    .cell.sel { outline: 2px solid var(--lime); outline-offset: 1px; }
    .grid .wave-row th, .grid .wave-row td { position: sticky; top: 178px; z-index: 2; height: 38px; background: var(--surface); box-shadow: 0 0 0 3px var(--surface); vertical-align: middle; }
    .grid tbody + tbody .wave-row th, .grid tbody + tbody .wave-row td { border-top: 1px solid var(--border-strong); }
    .wave-row td { text-align: center; color: var(--text-mute); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
    .wave-row button { display: flex; align-items: center; gap: 8px; width: 100%; height: 36px; padding: 0; border: 0; background: none; color: var(--text); font: 600 var(--fs-md) var(--sans); text-align: left; cursor: pointer; }
    .wave-row svg { width: 14px; height: 14px; flex: none; fill: none; stroke: var(--text-mute); stroke-width: 2; stroke-linecap: round; transition: transform .25s var(--spring); }
    .wave-row.shut svg { transform: rotate(-90deg); }
    .wave-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .wave-row em { flex: none; font-style: normal; font-weight: 400; color: var(--text-mute); font-size: var(--fs-sm); }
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
    @media (max-width: 1100px) { .grid col.names { width: 200px; } .wave-row em { display: none; } }
    @media (prefers-reduced-motion: reduce) { .wave-row svg, .grid thead th > span { transition: none !important; } }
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
  /** The rows of the table, by wave in the Arena's order. A challenge with one wave, or read before waves were kept, is one group. */
  readonly groups = computed(() => {
    const models = this.models(), by = models.map(m => new Map(m.states.map(s => [s.scenarioCode, s.verdict || 'untested'])));
    const waves = new Map<string, { code: string; name: string; cells: string[] }[]>();
    for (const s of this.scenarios()) {
      const w = s.wave || ''; if (!waves.has(w)) waves.set(w, []);
      waves.get(w)!.push({ code: s.code, name: s.name, cells: by.map(states => states.get(s.code) ?? 'untested') });
    }
    return [...waves].sort(([a], [b]) => !a ? 1 : !b ? -1 : a.localeCompare(b, undefined, { numeric: true })).map(([wave, rows]) => ({ wave, name: wave || 'Wave not known', rows,
      broken: rows.filter(r => r.cells.includes('break')).length, counts: models.map((_, i) => rows.filter(r => r.cells[i] === 'break').length) }));
  });
  readonly over = signal<{ scenario: string; model: number; verdict: string } | null>(null);
  /** Folded waves, kept between visits. */
  private readonly shut = signal<ReadonlySet<string>>(new Set(AnalyzePage.saved()));
  private static saved(): string[] { try { const v = JSON.parse(localStorage.getItem('mg.overview-folded') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  private waveKey(wave: string) { return this.ctx.slug() + '|' + wave; }
  isShut(wave: string) { return this.shut().has(this.waveKey(wave)); }
  toggleWave(wave: string) {
    const next = new Set(this.shut()), key = this.waveKey(wave); if (!next.delete(key)) next.add(key);
    this.shut.set(next); try { localStorage.setItem('mg.overview-folded', JSON.stringify([...next])); } catch { /* storage full: folded until the page closes */ }
  }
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
