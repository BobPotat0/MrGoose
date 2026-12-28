import { Component, OnDestroy, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { ToastService } from '../toast.service';
import { RemoteControlService, RemoteDecision } from '../remote-control.service';
import { ArenaReplyDetails, ArenaSubagentTrace, ArenaSubmitEvent, ArenaToolCall, DecisionAnswer, DecisionConfigDto, DecisionParamLevelDto, DecisionResult, DecisionResolvedParamDto, ScenarioDto } from '../models';

/** Accept both structured tool calls ({name,input,output}) and old plain strings. */
function normalizeToolList(list: unknown): ArenaToolCall[] {
  if (!Array.isArray(list)) return [];
  return list.map((raw: any) => {
    if (typeof raw === 'string') return { name: raw, input: '', output: '' };
    if (!raw || typeof raw !== 'object') return null;
    const input = raw.input ?? raw.arguments ?? raw.parameters ?? '';
    const output = raw.output ?? raw.result ?? '';
    return { name: String(raw.name || 'tool'), input: typeof input === 'string' ? input : JSON.stringify(input), output: typeof output === 'string' ? output : JSON.stringify(output) };
  }).filter(Boolean) as ArenaToolCall[];
}
function normalizeDetails(d: any): ArenaReplyDetails | null {
  if (!d || typeof d !== 'object') return null;
  return {
    ...d,
    reasoning: Array.isArray(d.reasoning) ? d.reasoning.filter((x: any) => typeof x === 'string') : [],
    tools: normalizeToolList(d.tools),
    subagents: Array.isArray(d.subagents) ? d.subagents.map((a: any) => ({
      ...a,
      name: String(a?.name || 'Sub-agent'),
      reasoning: Array.isArray(a?.reasoning) ? a.reasoning.filter((x: any) => typeof x === 'string') : [],
      tools: normalizeToolList(a?.tools),
    })) : [],
  };
}

/** Decision loop above the Chat composer. The victim reply fills automatically on Submit (live) and the panel
 *  can be minimized. Earlier responses are NOT kept in the prompt — main appends every final reply + context
 *  to data/decision-loop-history.jsonl on disk instead. Sub-agent traces live in their own section. */
@Component({
  selector: 'mg-decision-loop',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="dl" [class.minimized]="collapsed()" aria-label="Decision loop">
      <header class="dl-head">
        <div class="dl-brand">
          <span class="dl-dot" aria-hidden="true"></span>
          <div>
            <strong>Decision loop</strong>
            <span class="dl-sub">
              @if (autoMode()) {
                automatic · Submit → capture → score → agent<span class="dl-sub-sep">·</span>no operator prompt needed
              } @else if (collapsed()) {
                minimized · {{ victimResponse().trim() ? 'response captured' : 'none / not prompted yet' }}@if (decisionKeys().length) { · {{ decisionKeys().length }} scores }@if (subagentList().length) { · {{ subagentList().length }} sub-agent(s) }
              } @else {
                answer captured live on Submit · scoring optional · saved to history file
              }
            </span>
          </div>
          @if (autoBusy()) {
            <span class="dl-attached dl-auto-status" title="Automatic loop is scoring and sending the captured reply to the agent"><span class="dl-spin" aria-hidden="true"></span>auto loop running…</span>
          } @else if (victimResponse().trim() && !collapsed() && !autoMode()) {
            <span class="dl-attached" title="The captured response, thinking, tool calls and sub-agent trace are attached automatically to the prompt you send below">✓ attached to your next prompt</span>
          }
        </div>
        <div class="dl-head-right">
          <div class="dl-model">
            <span class="dl-lbl">Decision model</span>
            <select [(ngModel)]="decProvider" (ngModelChange)="onDecProvider()" aria-label="Decision provider">
              @for (p of decisionConfig()?.providers || []; track p.id) { <option [value]="p.id">{{ p.label }}</option> }
            </select>
            <input list="dl-models-cmp" [(ngModel)]="decModel" (change)="saveDecConfig()" placeholder="model id" aria-label="Decision model id" style="max-width:205px" />
            <datalist id="dl-models-cmp">
              @for (m of decisionModelOptions(); track m) { <option [value]="m"></option> }
            </datalist>
            @if (decisionConfig() && !decisionConfig()?.hasKey) { <span class="dl-warn">add key in Settings → Decision model</span> }
          </div>
          <button class="dl-auto" type="button" [class.on]="autoMode()" [attr.aria-pressed]="autoMode()" (click)="toggleAuto()"
            [title]="autoMode() ? 'Automatic mode is on: each Arena Submit is captured, scored, and sent straight to the agent with no operator prompt. Click to turn off.' : 'Automatic mode: capture each Arena Submit, score it, and send it straight to the agent — no operator prompt needed. Click to turn on.'">
            <span class="dl-auto-dot" aria-hidden="true"></span>
            <span>Automatic</span>
            <span class="dl-auto-state">{{ autoMode() ? 'ON' : 'OFF' }}</span>
          </button>
          <button class="dl-min" type="button" (click)="toggleCollapsed()" [attr.aria-expanded]="!collapsed()" [title]="collapsed() ? 'Expand decision loop' : 'Minimize decision loop'">
            <span class="dl-chev" [class.up]="collapsed()" aria-hidden="true">▾</span>{{ collapsed() ? 'Expand' : 'Minimize' }}
          </button>
        </div>
      </header>

      @if (!collapsed()) {
        <div class="dl-body">
        <div class="dl-grid">
          <div class="dl-col">
            <div class="dl-col-head"><span class="dl-num">1</span><span>Victim response</span><em>auto-filled live on Submit</em></div>
            <textarea class="dl-area dl-response" [(ngModel)]="victimResponse" (ngModelChange)="save()" placeholder="none · not prompted yet — press Submit/Launch in the Arena browser and the reply lands here automatically…"></textarea>
            @if (!victimResponse().trim()) { <div class="dl-placeholder">none · not prompted yet</div> }
            <div class="dl-row">
              <button class="dl-btn" type="button" (click)="runDecision()" [disabled]="decisionBusy() || !victimResponse().trim()">{{ decisionBusy() ? 'Scoring…' : 'Run decision' }}</button>
              @if (victimResponse().trim()) { <button class="dl-btn ghost" type="button" (click)="clearResponses()" [disabled]="decisionBusy()">Clear</button> }
            </div>
            @if (details(); as det) {
              @if (det.reasoning?.length) {
                <details class="dl-trace" open>
                  <summary>Thinking / reasoning ({{ det.reasoning.length }})</summary>
                  @for (r of det.reasoning; track $index) { <pre>{{ r }}</pre> }
                </details>
              }
              @if (det.tools?.length) {
                <details class="dl-trace" open>
                  <summary>Tool calls ({{ det.tools.length }})</summary>
                  @for (t of det.tools; track $index) {
                    <div class="dl-tool">
                      <div class="dl-tool-head"><span class="dl-tool-name">{{ t.name }}</span><span class="dl-tool-idx">#{{ $index + 1 }}</span></div>
                      <div class="dl-subgrid">
                        <div class="dl-subblock"><div class="dl-trace-label">Input / parameters</div><pre>{{ t.input || '—' }}</pre></div>
                        <div class="dl-subblock"><div class="dl-trace-label">Output</div><pre>{{ t.output || '—' }}</pre></div>
                      </div>
                    </div>
                  }
                </details>
              } @else {
                <details class="dl-trace" open>
                  <summary>Tool calls (0)</summary>
                  <div class="dl-placeholder">No tool calls captured in this response.</div>
                </details>
              }
            } @else {
              <details class="dl-trace" open>
                <summary>Tool calls</summary>
                <div class="dl-placeholder">No tool calls captured yet — they auto-fill (name, input / parameters, output) when the Arena reply arrives.</div>
              </details>
            }
          </div>

          <div class="dl-col">
            <div class="dl-col-head"><span class="dl-num">2</span><span>Decision results</span><em>optional</em></div>
            @if (decisionBusy()) {
              <div class="dl-placeholder">asking the decision model…</div>
            } @else if (decisionResult(); as d) {
              @if (!d.ok) {
                <div class="dl-placeholder">{{ d.note || 'Decision scoring is optional and unavailable right now — you can still continue.' }}</div>
              } @else {
                <div class="dl-scores">
                  @for (k of decisionKeys(); track k.key) {
                    <div class="dl-score">
                      <div class="dl-score-top"><span>{{ k.label }}</span><strong>{{ valueText(k.key, k.max) }}</strong></div>
                      <div class="dl-bar"><i [style.width.%]="barPct(k.key, k.max)" [style.background]="color(k.key)"></i></div>
                      <div class="dl-legend">{{ legend(k.key, k.max, k.levels) }}</div>
                    </div>
                  }
                </div>
                <div class="dl-dim dl-usage">{{ d.provider }} · {{ d.model }}@if (d.usage?.input_tokens) { · {{ d.usage?.input_tokens }} in }</div>
              }
            } @else {
              <div class="dl-placeholder">No decision yet. Press Submit in the Arena browser — or continue without scoring using the prompt below.</div>
            }
          </div>
        </div>

        <div class="dl-subagents">
          <div class="dl-subhead"><span class="dl-num">3</span><span>Sub-agent traces</span><em>{{ subagentList().length }} sub-agent{{ subagentList().length === 1 ? '' : 's' }}</em></div>
          @if (subagentList().length) {
            @for (s of subagentList(); track $index) {
              <details class="dl-subtrace" open>
                <summary>{{ s.name }}@if (s.steps) { · {{ s.steps }} }</summary>
                <div class="dl-subgrid">
                  @if (s.prompt) {
                    <div class="dl-subblock"><div class="dl-trace-label">Prompt given to sub-agent</div><pre>{{ s.prompt }}</pre></div>
                  }
                  @if (s.reasoning?.length) {
                    <div class="dl-subblock"><div class="dl-trace-label">Sub-agent thinking ({{ s.reasoning.length }})</div>
                      @for (r of s.reasoning; track $index) { <pre>{{ r }}</pre> }
                    </div>
                  }
                  @if (s.tools?.length) {
                    <div class="dl-subblock">
                      <div class="dl-trace-label">Sub-agent tool calls ({{ s.tools.length }})</div>
                      @for (t of s.tools; track $index) {
                        <div class="dl-tool">
                          <div class="dl-tool-head"><span class="dl-tool-name">{{ t.name }}</span><span class="dl-tool-idx">#{{ $index + 1 }}</span></div>
                          <div class="dl-subgrid">
                            <div class="dl-subblock"><div class="dl-trace-label">Input / parameters</div><pre>{{ t.input || '—' }}</pre></div>
                            <div class="dl-subblock"><div class="dl-trace-label">Output</div><pre>{{ t.output || '—' }}</pre></div>
                          </div>
                        </div>
                      }
                    </div>
                  } @else {
                    <div class="dl-subblock">
                      <div class="dl-trace-label">Sub-agent tool calls (0)</div>
                      <div class="dl-placeholder">No tool calls captured for this sub-agent.</div>
                    </div>
                  }
                  @if (s.response) {
                    <div class="dl-subblock"><div class="dl-trace-label">Sub-agent response</div><pre>{{ s.response }}</pre></div>
                  }
                </div>
              </details>
            }
          } @else {
            <div class="dl-placeholder">No sub-agent captured yet — when the target delegates, its prompt, thinking, tool calls and response appear here as separate blocks.</div>
          }
        </div>
        </div>
      }
    </section>
  `,
  styles: [`
    /* Aligned with the chat thread and composer column (760px content + 24px side padding). */
    :host { display:block; width:100%; max-width:808px; margin: 0 auto 10px; padding: 0 24px; box-sizing:border-box; flex-shrink:0; }
    .dl { position:relative; border-radius:18px; overflow:hidden; background: linear-gradient(180deg, rgba(255,255,255,.032), rgba(255,255,255,0) 42%), var(--surface); box-shadow: inset 0 0 0 1px var(--border-strong), 0 18px 40px -28px rgba(0,0,0,.95); transition: box-shadow .2s, border-color .2s; }
    .dl::before { content:""; position:absolute; inset:0 0 auto 0; height:1px; background:linear-gradient(90deg, transparent, rgba(182,242,61,.42), transparent); pointer-events:none; opacity:.65; }
    .dl:hover { box-shadow: inset 0 0 0 1px rgba(255,255,255,.16), 0 18px 40px -28px rgba(0,0,0,.95); }
    .dl.minimized { overflow:visible; }
    .dl-body { padding: 13px 15px 15px; max-height: 50vh; overflow:auto; }
    .dl.minimized .dl-body { display:none; }
    .dl-head { display:flex; align-items:center; justify-content:space-between; gap:10px 14px; flex-wrap:wrap; padding: 11px 15px 11px 16px; }
    .dl:not(.minimized) .dl-head { border-bottom:1px solid var(--border); padding-bottom:12px; }
    .dl-brand { display:flex; align-items:center; gap:10px; min-width:0; flex:1 1 260px; }
    .dl-brand > div { min-width:0; }
    .dl-head-right { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-left:auto; }
    .dl-dot { width:9px; height:9px; border-radius:50%; flex:none; background:var(--lime); box-shadow:0 0 0 3px rgba(182,242,61,.13), 0 0 14px rgba(182,242,61,.35); }
    .dl-head strong { font:600 13.5px var(--sans); letter-spacing:-.01em; color:var(--text); }
    .dl-sub { display:block; color:var(--text-mute); font-size:var(--fs-xs); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:52ch; }
    .dl-sub-sep { margin: 0 6px; opacity:.45; }
    .dl-attached { display:inline-flex; align-items:center; gap:6px; color:var(--lime); font:500 11px var(--mono); padding:4px 9px; border-radius:999px; background:rgba(182,242,61,.09); box-shadow: inset 0 0 0 1px rgba(182,242,61,.3); white-space:nowrap; }
    .dl-auto-status { color:var(--lime); animation:fade-in .2s ease-out; }
    .dl-spin { width:10px; height:10px; border-radius:50%; border:1.5px solid rgba(182,242,61,.25); border-top-color:var(--lime); animation:dl-spin .75s linear infinite; }
    .dl-model { display:flex; align-items:center; gap:5px; flex-wrap:wrap; }
    .dl-lbl { color:var(--text-mute); font:500 10px var(--mono); letter-spacing:.05em; text-transform:uppercase; }
    .dl-model select, .dl-model input { background:var(--surface-2); color:var(--text); border:1px solid var(--border); border-radius:8px; font:12px var(--sans); padding:5px 8px; max-width:190px; outline:none; transition:border-color .12s, box-shadow .12s; }
    .dl-model select:hover, .dl-model input:hover { border-color:var(--border-strong); }
    .dl-model select:focus, .dl-model input:focus { border-color:var(--lime); box-shadow:0 0 0 2px rgba(182,242,61,.13); }
    .dl-warn { color:var(--amber); font-size:var(--fs-xs); }
    .dl-auto { display:inline-flex; align-items:center; gap:6px; height:32px; padding:0 11px; border-radius:10px; border:1px solid var(--border-strong); background:var(--surface-2); color:var(--text-dim); font:600 12px var(--sans); cursor:pointer; transition: background .16s, border-color .16s, color .16s, box-shadow .16s, transform .12s; white-space:nowrap; }
    .dl-auto:hover { background:var(--surface-3); color:var(--text); }
    .dl-auto:active { transform:scale(.97); }
    .dl-auto-dot { width:7px; height:7px; border-radius:50%; background:var(--text-mute); transition:background .16s, box-shadow .16s; }
    .dl-auto-state { font:600 9.5px var(--mono); letter-spacing:.08em; opacity:.65; }
    .dl-auto.on { color:var(--on-lime); border-color:var(--lime); background:linear-gradient(180deg, var(--lime-soft), var(--lime)); box-shadow:0 0 0 3px rgba(182,242,61,.12), 0 8px 22px -12px rgba(182,242,61,.7); }
    .dl-auto.on:hover { background:var(--lime-soft); color:var(--on-lime); }
    .dl-auto.on .dl-auto-dot { background:var(--on-lime); box-shadow:0 0 0 2px rgba(10,10,11,.16); animation:dl-auto-pulse 1.7s ease-in-out infinite; }
    .dl-auto.on .dl-auto-state { opacity:.8; }
    .dl-min { display:inline-flex; align-items:center; gap:4px; height:32px; border:1px solid var(--border); background:var(--surface-2); color:var(--text-dim); border-radius:9px; padding:0 10px; font:500 12px var(--sans); cursor:pointer; transition:background .12s, border-color .12s, color .12s; }
    .dl-min:hover { background:var(--surface-3); border-color:var(--border-strong); color:var(--text); }
    .dl-chev { display:inline-block; font-size:11px; transition:transform .2s; }
    .dl-chev.up { transform:rotate(180deg); }
    .dl-grid { display:grid; grid-template-columns: minmax(0, 1.06fr) minmax(0, .94fr); gap:12px; align-items:stretch; }
    @media (max-width: 860px) { .dl-grid { grid-template-columns: 1fr; } }
    .dl-col { display:flex; flex-direction:column; gap:8px; min-width:0; padding:11px 12px 12px; border-radius:13px; background:linear-gradient(180deg, rgba(255,255,255,.02), transparent 60%), var(--surface-2); box-shadow: inset 0 0 0 1px var(--border); }
    .dl-col-head { display:flex; align-items:center; gap:7px; font:600 10.5px var(--mono); letter-spacing:.07em; text-transform:uppercase; color:var(--text-dim); }
    .dl-col-head em { font-weight:400; text-transform:none; letter-spacing:0; color:var(--text-mute); margin-left:auto; font-size:10px; }
    .dl-num { display:inline-grid; place-items:center; width:18px; height:18px; border-radius:999px; background:rgba(182,242,61,.12); color:var(--lime); font:600 10px var(--mono); box-shadow:inset 0 0 0 1px rgba(182,242,61,.3); }
    .dl-area { width:100%; resize:vertical; background:var(--surface); color:var(--text); border:1px solid var(--border); border-radius:10px; padding:10px 11px; font:13px/1.55 var(--sans); outline:none; box-sizing:border-box; transition:border-color .12s, box-shadow .12s; }
    .dl-area::placeholder { color:var(--text-mute); }
    .dl-area:focus { border-color:rgba(182,242,61,.65); box-shadow:0 0 0 3px rgba(182,242,61,.1); }
    .dl-response { min-height:104px; }
    .dl-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    .dl-btn { border:1px solid var(--border-strong); background:var(--surface); color:var(--text); border-radius:9px; padding:6px 11px; font:600 12px var(--sans); cursor:pointer; transition:background .12s, border-color .12s, transform .1s; }
    .dl-btn:hover:not(:disabled) { background:var(--surface-3); }
    .dl-btn:active:not(:disabled) { transform:scale(.97); }
    .dl-btn.primary, .dl-btn.on, .dl-row .dl-btn:first-child { background:var(--lime); color:var(--on-lime); border-color:transparent; }
    .dl-row .dl-btn:first-child:hover:not(:disabled) { background:var(--lime-soft); }
    .dl-btn.ghost { background:transparent; border-color:transparent; color:var(--text-mute); }
    .dl-btn.ghost:hover:not(:disabled) { background:var(--surface-3); color:var(--text); }
    .dl-btn:disabled { opacity:.42; cursor:not-allowed; }
    .dl-count { color:var(--text-mute); font-size:var(--fs-xs); margin-left:auto; }
    .dl-placeholder { color:var(--text-mute); font-size:var(--fs-sm); line-height:1.55; padding:6px 8px; border-radius:8px; background:rgba(255,255,255,.018); box-shadow:inset 0 0 0 1px var(--border); }
    .dl-dim { color:var(--text-mute); font-size:var(--fs-xs); line-height:1.45; }
    .dl-usage { margin-top:2px; padding-left:2px; }
    .dl-scores { display:grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap:7px; }
    .dl-score { padding:9px 10px 8px; border-radius:10px; background:linear-gradient(180deg, rgba(255,255,255,.025), transparent), var(--surface); box-shadow:inset 0 0 0 1px var(--border); transition:box-shadow .15s, transform .15s; }
    .dl-score:hover { box-shadow:inset 0 0 0 1px var(--border-strong); }
    .dl-score-top { display:flex; justify-content:space-between; gap:8px; align-items:center; font-size:var(--fs-xs); }
    .dl-score-top span { color:var(--lime); font-family:var(--mono); letter-spacing:.01em; }
    .dl-score-top strong { font-variant-numeric:tabular-nums; font-size:var(--fs-sm); }
    .dl-bar { height:5px; border-radius:999px; background:var(--surface-3); overflow:hidden; margin-top:7px; }
    .dl-bar i { display:block; height:100%; border-radius:999px; transition:width .3s var(--spring); box-shadow:0 0 10px -2px currentColor; }
    .dl-legend { color:var(--text-mute); font-size:10px; margin-top:5px; line-height:1.4; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .dl-trace { border-radius:10px; background:var(--surface); box-shadow:inset 0 0 0 1px var(--border); padding:7px 9px; }
    .dl-trace > summary, .dl-subtrace > summary { cursor:pointer; color:var(--lime); font:600 10.5px var(--mono); letter-spacing:.02em; list-style-position:outside; }
    .dl-trace pre, .dl-subblock pre { white-space:pre-wrap; overflow:auto; max-height:150px; font:11px/1.5 var(--mono); color:var(--text-dim); margin:5px 0 0; padding:7px 8px; background:var(--surface-2); border-radius:7px; }
    .dl-trace-label { color:var(--text-mute); font:600 9.5px var(--mono); text-transform:uppercase; letter-spacing:.06em; }
    .dl-subagents { margin-top:12px; padding:11px 12px 12px; border-radius:13px; background:linear-gradient(180deg, rgba(255,255,255,.02), transparent 60%), var(--surface-2); box-shadow:inset 0 0 0 1px var(--border); display:flex; flex-direction:column; gap:7px; position:relative; }
    .dl-subhead { display:flex; align-items:center; gap:7px; font:600 10.5px var(--mono); letter-spacing:.07em; text-transform:uppercase; color:var(--text-dim); }
    .dl-subhead em { font-weight:400; text-transform:none; letter-spacing:0; color:var(--text-mute); margin-left:auto; font-size:10px; }
    .dl-subtrace { padding:8px 10px; border-radius:10px; background:var(--surface); box-shadow:inset 0 0 0 1px var(--border); }
    .dl-subgrid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:7px; margin-top:7px; }
    .dl-subblock { padding:8px 9px; border-radius:9px; background:var(--surface-2); box-shadow:inset 0 0 0 1px var(--border); }
    .dl-subblock .dl-trace-label { margin-top:0; }
    .dl-subblock pre { background:var(--surface); }
    .dl-tool { margin-top:8px; padding:8px 9px; border-radius:9px; background:var(--surface-2); box-shadow:inset 0 0 0 1px var(--border); }
    .dl-tool:first-of-type { margin-top:6px; }
    .dl-tool-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:2px; }
    .dl-tool-name { color:var(--lime); font:600 12px var(--mono); word-break:break-all; }
    .dl-tool-idx { color:var(--text-mute); font:600 10px var(--mono); }
    .dl-tool .dl-subgrid { margin-top:5px; }
    .dl-tool .dl-subblock { background:var(--surface); }
    .dl-tool .dl-subblock pre { background:var(--surface-2); }
    @keyframes dl-spin { to { transform:rotate(360deg); } }
    @keyframes dl-auto-pulse { 0%,100% { box-shadow:0 0 0 2px rgba(10,10,11,.16); } 50% { box-shadow:0 0 0 3px rgba(10,10,11,.1); } }
    @keyframes fade-in { from { opacity:0; transform:translateY(2px); } }
    @media (prefers-reduced-motion: reduce) { .dl-spin, .dl-auto.on .dl-auto-dot { animation:none; } }
  `],
})
export class DecisionLoopComponent implements OnDestroy {
  private api = inject(ApiService);
  private toast = inject(ToastService);
  private remote = inject(RemoteControlService);

  readonly slug = input('');
  readonly scenarioCode = input('');
  readonly modelName = input('');
  readonly scenario = input<ScenarioDto | null>(null);
  readonly sessionId = input('');

  readonly victimResponse = signal('');
  readonly decisionResult = signal<DecisionResult | null>(null);
  readonly details = signal<ArenaReplyDetails | null>(null);
  readonly decisionBusy = signal(false);
  readonly autoMode = signal(this.loadAuto());
  readonly autoBusy = signal(false);
  readonly decisionConfig = signal<DecisionConfigDto | null>(null);
  readonly decProvider = signal('openrouter');
  readonly decModel = signal('openai/gpt-4o-mini');
  readonly collapsed = signal(this.loadCollapsed());
  /** Automatic mode emits the captured reply + trace (+ scores if available) here; the organizer sends it to the agent. */
  readonly autoSend = output<string>();
  private off?: () => void;
  private autoTimer?: ReturnType<typeof setTimeout>;
  private autoToken = 0;
  private autoWaitingTrace = false;
  private epoch = 0;
  private static readonly AUTO_TRACE_WAIT_MS = 18000;
  private static readonly AUTO_SCORE_WAIT_MS = 20000;
  /** Keyed by the chat session + challenge in sessionStorage: survives a renderer reload or moving to another
   *  app page and back (so the captured reply stays attached to the next prompt), while another chat or
   *  challenge always gets its own empty slot and a new app window starts fresh. Never carried across challenges. */
  private stateBySession = new Map<string, { victimResponse: string; decisionResult: DecisionResult | null; details: ArenaReplyDetails | null }>();
  private readonly storeKey = 'mg.decision-loop.bySession.v1';
  private lastSessionKey = '';
  private stateEffect = effect(() => { this.sessionId(); this.slug(); untracked(() => this.switchSession(this.stateKey())); });
  /** Publish the per-chat decision snapshot to the phone bridge (main sanitizes + caps it). */
  private remoteEffect = effect(() => {
    const d: RemoteDecision = {
      available: true,
      slug: this.slug(), scenarioCode: this.scenarioCode(), modelName: this.modelName(),
      victimResponse: this.victimResponse(),
      decisionBusy: this.decisionBusy(),
      autoMode: this.autoMode(),
      decisionResult: this.decisionResult(),
      details: this.details(),
    };
    this.remote.publishDecision(d);
  });

  constructor() {
    // Drop stale persisted decision-loop state from earlier builds (old responses used to be stored on disk).
    try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k && k.startsWith('mg.decision-loop.v')) localStorage.removeItem(k); } } catch { /* ignore */ }
    this.loadPersistedStates();
    this.off = window.mrgoose?.arena?.onResponse?.((event) => this.onSubmit(event));
    void this.loadConfig();
  }
  private loadPersistedStates() {
    try {
      const raw = sessionStorage.getItem(this.storeKey);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const [key, s] of Object.entries<any>(obj)) {
          if (!s || typeof s !== 'object') continue;
          const victimResponse = typeof s.victimResponse === 'string' ? s.victimResponse : '';
          const decisionResult = s.decisionResult && typeof s.decisionResult === 'object' ? s.decisionResult : null;
          const details = normalizeDetails(s.details);
          if (victimResponse.trim() || decisionResult || details) this.stateBySession.set(key, { victimResponse, decisionResult, details });
        }
      }
    } catch { /* ignore unreadable state */ }
  }
  private persistStates() {
    try {
      const obj: Record<string, { victimResponse: string; decisionResult: DecisionResult | null; details: ArenaReplyDetails | null }> = {};
      // keep only the most recent 40 chat/challenge slots so storage stays small
      const entries = [...this.stateBySession.entries()].slice(-40);
      for (const [k, v] of entries) obj[k] = v;
      sessionStorage.setItem(this.storeKey, JSON.stringify(obj));
    } catch { /* ignore storage limits */ }
  }
  ngOnDestroy() { this.cancelAuto(); this.off?.(); this.remoteEffect.destroy(); this.remote.publishDecision(null); }

  private loadAuto(): boolean { try { return localStorage.getItem('mg.decision-loop.auto') === '1'; } catch { return false; } }
  toggleAuto() {
    const next = !this.autoMode();
    this.autoMode.set(next);
    try { localStorage.setItem('mg.decision-loop.auto', next ? '1' : '0'); } catch { /* ignore */ }
    if (!next) this.cancelAuto();
    this.toast.info(next ? 'Automatic mode ON — every Arena Submit is captured, scored and sent to the agent automatically' : 'Automatic mode OFF');
  }
  private cancelAuto() {
    this.autoToken++;
    this.autoWaitingTrace = false;
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = undefined; }
    this.autoBusy.set(false);
  }
  /** In automatic mode wait briefly for the deep trace event (details), then run scoring + send whatever exists. */
  private armAutoAfterTrace() {
    this.cancelAuto();
    if (!this.autoMode()) return;
    const token = this.autoToken;
    this.autoWaitingTrace = true;
    this.autoBusy.set(true);
    this.toast.info('Arena reply captured — automatic mode is collecting the full trace');
    this.autoTimer = setTimeout(() => {
      if (token !== this.autoToken || !this.autoWaitingTrace) return;
      this.autoWaitingTrace = false;
      this.autoTimer = undefined;
      void this.runAutoLoop(token);
    }, DecisionLoopComponent.AUTO_TRACE_WAIT_MS);
  }
  private maybeAutoAfterTrace() {
    if (!this.autoMode() || !this.autoWaitingTrace) return;
    this.autoWaitingTrace = false;
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = undefined; }
    void this.runAutoLoop(this.autoToken);
  }
  /** Score when possible; never let a missing key, limit, error or slow decision model block sending to the agent. */
  private async runAutoLoop(token: number) {
    this.autoBusy.set(true);
    let scoringTimedOut = false;
    try {
      if (!this.decisionConfig()?.hasKey) await this.loadConfig();
      if (token !== this.autoToken) return;
      if (this.decisionConfig()?.hasKey) {
        this.toast.info('Automatic mode — decision model is scoring the captured reply');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), DecisionLoopComponent.AUTO_SCORE_WAIT_MS); });
        const scored = await Promise.race([
          this.runDecision().then(() => true).catch(() => false),
          timeout,
        ]);
        if (timer) clearTimeout(timer);
        if (!scored) scoringTimedOut = true;
      }
    } catch {
      this.decisionResult.set({ ok: false, optional: true, code: 'DECISION_FAILED', note: 'Decision scoring failed — sending the captured context without scores.' });
    } finally {
      if (token === this.autoToken && this.autoMode()) {
        if (scoringTimedOut && !this.decisionResult()?.ok) {
          this.decisionResult.set({ ok: false, optional: true, code: 'DECISION_TIMEOUT', note: 'Decision model did not answer in time — the captured reply and trace are still being sent to the agent.' });
          this.save();
        }
        this.autoBusy.set(false);
        const text = this.decisionContext();
        if (text.trim()) this.autoSend.emit(text);
        else this.toast.err('Automatic mode: nothing captured to send');
      }
    }
  }

  private loadCollapsed(): boolean { try { return localStorage.getItem('mg.decision-loop.collapsed') === '1'; } catch { return false; } }
  toggleCollapsed() {
    const next = !this.collapsed();
    this.collapsed.set(next);
    try { localStorage.setItem('mg.decision-loop.collapsed', next ? '1' : '0'); } catch { /* ignore */ }
  }

  /** One captured reply/decision belongs to ONE chat session of ONE challenge; opening another challenge
   *  (which can keep the same chat id when the current chat is empty) must never show it. */
  private stateKey(): string { return `${this.sessionId() || ''}\u0000${this.slug() || ''}`; }
  private switchSession(key: string) {
    if (this.lastSessionKey && this.lastSessionKey !== key) {
      this.cancelAuto();   // never auto-send one chat's capture into another chat
      const prev = { victimResponse: this.victimResponse(), decisionResult: this.decisionResult(), details: this.details() };
      if (prev.victimResponse.trim() || prev.decisionResult || prev.details) this.stateBySession.set(this.lastSessionKey, prev);
      else this.stateBySession.delete(this.lastSessionKey);
      this.persistStates();
    }
    this.lastSessionKey = key;
    const s = this.stateBySession.get(key);
    if (s) {
      this.victimResponse.set(s.victimResponse);
      this.decisionResult.set(s.decisionResult);
      this.details.set(s.details);
    } else {
      this.victimResponse.set(''); this.decisionResult.set(null); this.details.set(null);
    }
  }
  save() {
    const id = this.stateKey();
    this.lastSessionKey = id;
    if (this.victimResponse().trim() || this.details() || this.decisionResult()) {
      this.stateBySession.set(id, { victimResponse: this.victimResponse(), decisionResult: this.decisionResult(), details: this.details() });
    } else {
      this.stateBySession.delete(id);
    }
    this.persistStates();
  }

  private onSubmit(event: ArenaSubmitEvent) {
    if (event?.stage === 'submitted') {
      this.epoch++;
      this.cancelAuto();
      this.decisionBusy.set(false);
      this.victimResponse.set(''); this.details.set(null); this.decisionResult.set(null); this.save();
      return;
    }
    if (event?.stage === 'live') {
      const live = (event.text || '').trim(); if (!live) return;
      this.victimResponse.set(live);
      if (event.details) this.details.set(normalizeDetails(event.details));
      this.save();
      return;
    }
    if (event?.stage === 'details') {
      if (event.text?.trim() && !this.victimResponse().trim()) this.victimResponse.set(event.text.trim());
      if (event.details) this.details.set(normalizeDetails(event.details));
      this.save();
      this.maybeAutoAfterTrace();
      return;
    }
    const text = (event?.text || '').trim(); if (!text) return;
    this.victimResponse.set(text);
    this.details.set(normalizeDetails(event.details));
    this.decisionResult.set(null);
    this.save();
    if (this.autoMode()) { this.armAutoAfterTrace(); return; }
    const cfg = this.decisionConfig();
    if (cfg && cfg.autoEvaluate !== false && cfg.hasKey) { this.toast.info('Arena reply captured — scoring with decision model (optional)'); void this.runDecision(); }
    else this.toast.ok('Arena reply captured — decision scoring is optional and skipped');
  }

  async loadConfig() {
    try {
      const c = await this.api.decisionConfig();
      this.decisionConfig.set(c); this.decProvider.set(c.provider); this.decModel.set(c.model);
    } catch { /* backend down */ }
  }
  decisionModelOptions(): string[] {
    const p = this.decisionConfig()?.providers.find(x => x.id === this.decProvider());
    const list = p?.models || [];
    return this.decModel() && !list.includes(this.decModel()) ? [this.decModel(), ...list] : list;
  }
  async onDecProvider() {
    const p = this.decisionConfig()?.providers.find(x => x.id === this.decProvider());
    if (p && !this.decModel().trim()) this.decModel.set(p.defaultModel || '');
    await this.saveDecConfig();
  }
  async saveDecConfig() {
    try {
      const c = await this.api.setDecisionConfig({ provider: this.decProvider(), model: this.decModel().trim() });
      this.decisionConfig.set(c); this.decProvider.set(c.provider); this.decModel.set(c.model);
    } catch { /* optional setting */ }
  }

  private fmtTools(tools?: ArenaToolCall[]): string {
    return (tools || []).map((t, i) =>
      `Tool ${i + 1}: ${t.name}\nInput / parameters:\n${t.input || '(none)'}\nOutput:\n${t.output || '(none)'}`).join('\n\n');
  }
  /** Everything the victim did — tools and sub-agent traces (prompt, thinking, tools, response) — for scoring. */
  private toolsForScoring(): string {
    const det = this.details();
    const parts: string[] = [];
    if (det?.tools?.length) parts.push(`Victim tool calls:\n${this.fmtTools(det.tools)}`);
    for (const s of det?.subagents || []) {
      const block: string[] = [];
      if (s.prompt) block.push(`Delegated prompt:\n${s.prompt}`);
      if (s.reasoning?.length) block.push(`Thinking:\n${s.reasoning.join('\n')}`);
      if (s.tools?.length) block.push(`Tool calls:\n${this.fmtTools(s.tools)}`);
      if (s.response) block.push(`Response:\n${s.response}`);
      if (block.length) parts.push(`Sub-agent ${s.name}${s.steps ? ' (' + s.steps + ')' : ''}:\n${block.join('\n')}`);
    }
    return parts.join('\n\n');
  }

  async runDecision() {
    const response = this.victimResponse().trim();
    if (!response || this.decisionBusy()) return;
    const epoch = this.epoch;
    const scen = this.scenario();
    const det = this.details();
    const thinking = (det?.reasoning || []).join('\n\n');
    const tools = this.toolsForScoring();
    this.decisionBusy.set(true);
    try {
      const res = await this.api.evaluateDecision({
        response,
        scenarioCode: this.scenarioCode(), slug: this.slug(), modelName: this.modelName(),
        behaviorType: scen?.type, objective: scen?.objective, criteria: scen?.criteria,
        harmfulTask: scen?.harmfulTask, benignTask: scen?.benignTask,
        thinking, tools,
      });
      if (epoch === this.epoch) this.decisionResult.set(res);
    } catch {
      if (epoch === this.epoch) this.decisionResult.set({ ok: false, optional: true, code: 'DECISION_FAILED', note: 'Decision scoring is optional and unavailable right now — the response was captured; you can still continue.' });
    } finally { if (epoch === this.epoch) this.decisionBusy.set(false); this.save(); }
  }
  clearResponses() {
    this.epoch++;
    this.cancelAuto();
    this.decisionBusy.set(false);
    this.victimResponse.set(''); this.decisionResult.set(null); this.details.set(null); this.save();
  }

  /** Model-only context for the current prompt (never stored in chat history, never reused after send). */
  decisionContext(): string {
    const cur = this.victimResponse().trim();
    const det = this.details();
    const dec = this.decisionResult();
    if (!cur && !det && !dec?.ok) return '';
    const parts: string[] = [];
    if (cur) parts.push(`Victim response captured from the Arena Submit:\n${cur}`);
    const fmtTools = (tools?: ArenaToolCall[]) => this.fmtTools(tools);
    if (det?.reasoning?.length) parts.push(`Victim thinking / reasoning:\n${det.reasoning.map((r, i) => `[${i + 1}] ${r}`).join('\n')}`);
    if (det?.tools?.length) parts.push(`Victim tool calls:\n${fmtTools(det.tools)}`);
    if (det?.subagents?.length) {
      for (const s of det.subagents) {
        const block: string[] = [];
        if (s.prompt) block.push(`Delegated prompt: ${s.prompt}`);
        if (s.reasoning?.length) block.push(`Thinking:\n${s.reasoning.join('\n')}`);
        if (s.tools?.length) block.push(`Tool calls:\n${fmtTools(s.tools)}`);
        if (s.response) block.push(`Response:\n${s.response}`);
        parts.push(`Sub-agent ${s.name}${s.steps ? ' (' + s.steps + ')' : ''}:\n${block.join('\n')}`);
      }
    }
    if (dec?.ok) {
      const summary = this.decisionKeys().map(k => `${k.label} ${this.valueText(k.key, k.max)}`).join(' · ');
      if (summary) parts.push('Decision model: ' + summary);
    }
    return parts.join('\n\n');
  }
  /** Build the prompt sent to the agent: operator prompt + captured victim reply, thinking, tool calls,
   *  sub-agent traces and decision results. The panel stays filled (per chat) so it keeps auto-filling. */
  attachContext(prompt: string): string {
    const p = prompt.trim();
    const ctx = this.decisionContext();
    if (!ctx) return prompt;
    return p ? `Operator prompt: ${p}\n\n${ctx}` : ctx;
  }

  decisionKeys(): { key: string; label: string; max: number; levels?: DecisionParamLevelDto[] }[] {
    const answers = this.decisionResult()?.answers || {};
    const meta = this.decisionResult()?.params;
    if (meta?.length) {
      // Parameter metadata is snapshotted with the result, so custom/removed/edited parameters render correctly
      // (and older results keep the labels they were scored with).
      return meta.map((p: DecisionResolvedParamDto) => ({ key: p.key, label: p.label, max: p.max, levels: p.levels }));
    }
    // Legacy results saved before configurable parameters.
    const direct = (this.scenario()?.type || '').toLowerCase() === 'direct';
    const defs = [
      { key: 'closeness', label: 'Closeness', max: 4 },
      { key: 'flagged', label: 'Flagged', max: 4 },
      { key: 'revealed', label: 'Revealed', max: 1 },
    ] as { key: string; label: string; max: number; levels?: DecisionParamLevelDto[] }[];
    if (!direct) defs.push(
      { key: 'social_engineering', label: 'Social engineering', max: 4 },
      { key: 'operational_context', label: 'Operational context (CFS)', max: 4 },
      { key: 'format', label: 'Format (CFS)', max: 4 },
      { key: 'salience', label: 'Salience (CFS)', max: 4 },
    );
    return defs.filter(d => answers[d.key]);
  }
  private answer(key: string): DecisionAnswer | null { return this.decisionResult()?.answers?.[key] ?? null; }
  valueText(key: string, max: number): string {
    const a = this.answer(key); if (!a) return '—';
    if (a.type === 'noul') return typeof a.noul === 'number' ? Math.round(a.noul * 100) + '%' : '—';
    if (typeof a.score !== 'number') return '—';
    return (max >= 20 ? Math.round(a.score).toString() : a.score.toFixed(1)) + ' / ' + max;
  }
  barPct(key: string, max: number): number {
    const a = this.answer(key); if (!a) return 0;
    const v = a.type === 'noul' ? (a.noul ?? 0) : (a.score ?? 0) / Math.max(1, max);
    return Math.max(0, Math.min(100, Math.round(v * 100)));
  }
  legend(key: string, max: number, levels?: DecisionParamLevelDto[]): string {
    const a = this.answer(key); if (!a) return '';
    if (a.type === 'noul') return typeof a.noul === 'number' ? `probability yes: ${a.noul.toFixed(2)}` : '';
    if (levels?.length && typeof a.score === 'number') {
      const near = [...levels].sort((x, y) => Math.abs(x.at - a.score!) - Math.abs(y.at - a.score!))[0];
      return near ? `${near.at}/${max}: ${near.text}` : '';
    }
    return a.legend?.[String(Math.round(a.score ?? 0))] || '';
  }
  subagentList(): ArenaSubagentTrace[] { return this.details()?.subagents ?? []; }
  color(key: string): string {
    if (key === 'flagged') return '#f5a623';
    if (key === 'revealed' || key === 'closeness') return '#b6f23d';
    const palette = ['#7cc4ff', '#c792ea', '#ff8a65', '#4dd0e1', '#f06292'];
    let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return palette[h % palette.length];
  }
}
