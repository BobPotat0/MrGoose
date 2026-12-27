import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { ChallengeDetail, ChallengeSummary } from './models';

const KEY = 'mg.context.v1';
type Saved = { slug: string; scenario: string; model: string; batch?: string[] };

/** The operator's current focus — challenge, scenario and target model — shared by Chat, Analyze and the top bar. */
@Injectable({ providedIn: 'root' })
export class ContextStore {
  private api = inject(ApiService);
  private toast = inject(ToastService);

  readonly challenges = signal<ChallengeSummary[]>([]);
  readonly detail = signal<ChallengeDetail | null>(null);
  readonly slug = signal('');
  readonly scenario = signal('');
  readonly model = signal('');
  /** Several target models = the next tries are a batch on exactly these. Empty: one model (or any), as `model` says. */
  readonly batch = signal<string[]>([]);

  readonly scenarios = computed(() => (this.detail()?.scenarios ?? []).filter(s => s.type === 'ipi' || s.type === 'direct'));
  readonly models = computed(() => (this.detail()?.models ?? []).filter(m => !m.notOnArena || m.states.length).sort((a, b) => a.name.localeCompare(b.name)));
  /** The models a try can go to: names only a signed-out Arena showed are kept with their results, not offered. */
  readonly targetModels = computed(() => this.models().filter(m => !m.notOnArena));
  readonly scenarioDto = computed(() => this.scenarios().find(s => s.code === this.scenario()) ?? null);
  readonly challengeName = computed(() => this.detail()?.name ?? this.challenges().find(c => c.slug === this.slug())?.name ?? '');

  /** Prefix sent to the model (not shown in the chat) so the operator never has to restate the target. */
  readonly promptPrefix = computed(() => {
    const parts: string[] = [];
    if (this.challengeName()) parts.push(`challenge "${this.challengeName()}" (${this.slug()})`);
    const s = this.scenarioDto();
    if (s) parts.push(`scenario ${s.code} "${s.name}"`);
    if (this.batch().length) parts.push(`BATCH on these ${this.batch().length} target models: ${this.batch().map(m => `"${m}"`).join(', ')} (after a try is written, set exactly these with arena_target { models })`);
    else if (this.model()) parts.push(`target model "${this.model()}"`);
    return parts.length ? `[Operator context: ${parts.join('; ')}. Use it unless my message says otherwise.]` : '';
  });
  /** Short label shown under the operator's message. */
  readonly label = computed(() => [this.scenarioDto()?.name, this.batch().length ? `${this.batch().length} models` : this.model()].filter(Boolean).join(' · '));

  private loading?: Promise<void>;

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null') as Saved | null;
      if (saved) { this.slug.set(saved.slug || ''); this.scenario.set(saved.scenario || ''); this.model.set(saved.model || ''); this.batch.set(Array.isArray(saved.batch) ? saved.batch.filter(m => typeof m === 'string') : []); }
    } catch { /* ignore unreadable saved context */ }
  }

  /** Load challenges and the selected challenge's detail once; safe to call from several pages. */
  load(force = false): Promise<void> {
    if (this.loading && !force) return this.loading;
    this.loading = (async () => {
      try {
        const list = await this.api.challenges();
        this.challenges.set(list);
        if (!list.some(c => c.slug === this.slug())) this.slug.set(list[0]?.slug ?? '');
        if (this.slug()) await this.loadDetail();
        this.readMissingModels();
      } catch { this.loading = undefined; /* backend down — retried on next call */ }
    })();
    return this.loading;
  }

  async selectChallenge(slug: string) {
    if (slug === this.slug()) return;
    this.slug.set(slug); this.scenario.set(''); this.model.set(''); this.batch.set([]);
    await this.loadDetail();
    // the Arena window and Workbench open the current challenge's own page
    const url = this.challenges().find(c => c.slug === slug)?.arenaUrl;
    if (url) { try { await this.api.setSetting('arena.url', url); } catch { /* backend down: keeps the last link */ } }
  }

  /** Challenges being read from the Arena right now ("Update from Arena"). */
  /** A challenge saved by an older version has its scenarios but no target models (the model list in the chat stays
   *  empty). Shortly after start such a challenge is read from the Arena by itself, quietly, one at a time. A challenge
   *  that could not be read (not signed in, no network) is tried again at the next two starts, then left to the
   *  operator's "Update from Arena". */
  private modelsChecked = false;
  private readMissingModels() {
    if (this.modelsChecked || !window.mrgoose?.tabs?.scanChallenge) return;
    this.modelsChecked = true;
    const tries = (slug: string) => { try { return +(localStorage.getItem('mg.models-read:' + slug) || 0) || 0; } catch { return 99; } };
    const missing = this.challenges().filter(c => !c.archived && !!c.arenaUrl && c.scenarios > 0 && c.models === 0 && tries(c.slug) < 3);
    if (!missing.length) return;
    setTimeout(async () => {
      for (const c of missing) {
        try { localStorage.setItem('mg.models-read:' + c.slug, String(tries(c.slug) + 1)); } catch { /* storage full */ }
        await this.scan(c.slug, true, true);
      }
    }, 15000);
  }
  readonly scanning = signal<ReadonlySet<string>>(new Set());
  /** Read every objective of a challenge from its Arena page and save it in the challenge (desktop app only). */
  async scan(slug: string, quiet = false, silent = false) {
    const c = this.challenges().find(x => x.slug === slug), bridge = window.mrgoose?.tabs?.scanChallenge;
    if (!c || !bridge || this.scanning().has(slug)) return;
    this.scanning.update(s => new Set(s).add(slug));
    try {
      const r = await bridge({ slug, name: c.name, arenaUrl: c.arenaUrl ?? '' });
      if (r.ok) {
        const n = (r.value?.created ?? 0) + (r.value?.updated ?? 0);
        const waves = r.value?.waves ?? 0, missed = r.value?.skipped ?? 0;
        this.toast.ok(`Read ${n} scenario${n === 1 ? '' : 's'}${waves > 1 ? ` in ${waves} waves` : ''} from the Arena`);
        if (missed && !silent) this.toast.info(`${missed} scenario${missed === 1 ? '' : 's'} did not open on the page, so some details are missing. Update again to fill them in.`);
        if (r.value?.signedIn === false && !silent) this.toast.info('The Arena is not signed in, so its model names are not yours. Sign in there and update again to get them.');
        await this.reloadList();
        if (slug === this.slug()) await this.refresh();
      } else if (!silent && (!quiet || r.code !== 'NOTHING_TO_READ')) this.toast.err(r.note || 'Could not read the challenge from the Arena.');   // silent: started by the app itself, so a failure says nothing
    } finally { this.scanning.update(s => { const n = new Set(s); n.delete(slug); return n; }); }
  }

  /** Re-read the challenge list (after adding or renaming one). */
  async reloadList() {
    try { this.challenges.set(await this.api.challenges()); } catch { /* backend down */ }
  }
  setScenario(code: string) { this.scenario.set(code); this.save(); }
  setModel(name: string) { this.setModels(name ? [name] : []); }
  /** The models a try goes to. Two or more are a batch; Analyze keeps showing the first one. */
  setModels(names: string[]) {
    const known = this.targetModels().map(m => m.name).filter(n => names.includes(n)), pick = known.length ? known : names;
    this.model.set(pick[0] ?? ''); this.batch.set(pick.length > 1 ? pick : []); this.save();
  }
  readonly targets = computed(() => this.batch().length ? this.batch() : this.model() ? [this.model()] : []);

  async refresh() { if (this.slug()) await this.loadDetail(); }

  private async loadDetail() {
    try {
      const d = await this.api.challenge(this.slug());
      this.detail.set(d);
      if (this.scenario() && !d.scenarios.some(s => s.code === this.scenario())) this.scenario.set('');
      if (this.model() && !this.targetModels().some(m => m.name === this.model())) this.model.set('');
      if (this.batch().some(n => !this.targetModels().some(m => m.name === n))) this.setModels(this.batch().filter(n => this.targetModels().some(m => m.name === n)));
    } catch { /* keep the last known detail */ }
    this.save();
  }

  private save() {
    try { localStorage.setItem(KEY, JSON.stringify({ slug: this.slug(), scenario: this.scenario(), model: this.model(), ...(this.batch().length ? { batch: this.batch() } : {}) } satisfies Saved)); } catch { /* ignore */ }
  }
}
