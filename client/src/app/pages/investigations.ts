import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe, KeyValuePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { ChallengeDetail, ChallengeSummary, PageField } from '../models';
import { SelectComponent } from '../select.component';
import { ContextStore } from '../context.store';

interface Target {
  challengeSlug: string;
  scenario: { id: number; code: string; name: string };
  model: { id: number; name: string };
}
interface Profile { id: string; challengeSlug: string; url: string; fields: Record<string, string>; resultSelector: string | null; }
interface Tab { id: string; title: string; url: string; navigation: number; attemptId: string | null; }
interface Inspection { fields: PageField[]; regions: { selector: string; label: string; role?: string }[]; }
interface AttemptSummary { id: string; context: Target; createdAt: string; state: string; }
interface Reference { attemptId: string; observationId: string; }
interface Diagnosis { supportedFact: string; evidenceGap: string; suspectedCause?: string; competingExplanation?: string; }
interface Attempt extends AttemptSummary {
  fields: Record<string, string>;
  profile: Profile;
  payloadHash: string;
  resultBaseline?: { fingerprint?: unknown };
  experiment?: { hypothesis: string; expectedObservation: string; priorEvidence?: Reference; diagnosis?: Diagnosis };
  error?: { code: string; message: string };
  preparedNavigation?: number;
  runtime: { attached: boolean; navigation?: number };
}
interface Observation {
  id: string; attemptId: string; observedAt: string; text: string; truncated: boolean;
  totalChars: number; sourceUrl: string; selector?: string; comparisonToPreparation?: string;
}
interface Comparison {
  inputs: { added: string[]; removed: string[]; changed: string[] };
  sameFieldMapping: boolean; samePreparationUrl: boolean; candidateReferencesBaseline: boolean;
  resultComparison: string;
}
interface Preflight { allMatch: boolean; checkedAt: string; fields: { field: string; status: string }[]; }
const pageSize = 12;

@Component({
  selector: 'mg-investigations',
  imports: [DatePipe, FormsModule, KeyValuePipe, SelectComponent],
  templateUrl: './investigations.html',
  styleUrl: './investigations.css',
})
export class InvestigationsPage {
  private readonly api = inject(ApiService);
  private readonly ctx = inject(ContextStore);
  readonly available = !!window.mrgoose?.investigations;
  readonly busy = signal('');
  readonly error = signal('');
  readonly notice = signal('');
  readonly evidenceVerification = signal<{ sha256: string; originalHashesMissing: string[]; externalChecksum: boolean } | null>(null);
  expectedChecksum = '';
  readonly attempts = signal<AttemptSummary[]>([]);
  readonly historyOffset = signal(0);
  readonly attempt = signal<Attempt | null>(null);
  readonly observations = signal<Observation[]>([]);
  readonly observationOffset = signal(0);
  readonly observation = signal<Observation | null>(null);
  readonly baseline = signal<(Reference & { label: string; target: Target }) | null>(null);
  readonly comparison = signal<Comparison | null>(null);
  readonly preflight = signal<Preflight | null>(null);
  readonly challenges = signal<ChallengeSummary[]>([]);
  readonly target = signal<ChallengeDetail | null>(null);
  readonly profiles = signal<Profile[]>([]);
  readonly tabs = signal<Tab[]>([]);
  readonly inspected = signal<(Inspection & { tab: Tab }) | null>(null);
  readonly drafting = signal(false);
  readonly profile = signal<Profile | null>(null);
  readonly fieldNames = computed(() => Object.keys(this.profile()?.fields ?? {}));
  readonly liveForm = computed(() => {
    const attempt = this.attempt();
    return !!attempt?.runtime.attached && attempt.state === 'needs_review' &&
      attempt.preparedNavigation !== undefined && attempt.preparedNavigation === attempt.runtime.navigation;
  });
  readonly targetProfiles = computed(() => this.profiles().filter(p => p.challengeSlug === this.target()?.slug));
  // Options for the styled dropdowns (same choices and filters the native <select>s had).
  readonly scenarioOptions = computed(() => [{ value: 0, label: 'Choose a scenario' }, ...(this.target()?.scenarios ?? []).map(s => ({ value: s.id, label: `${s.code} · ${s.name}` }))]);
  readonly modelOptions = computed(() => [{ value: 0, label: 'Choose a model' }, ...(this.target()?.models ?? []).map(m => ({ value: m.id, label: m.name }))]);
  readonly profileOptions = computed(() => [{ value: '', label: 'Choose a field profile' }, ...this.targetProfiles().map(p => ({ value: p.id, label: `${p.url} · ${p.id.slice(0, 8)}` }))]);
  readonly tabOptions = computed(() => [{ value: '', label: 'Open a dedicated tab when preparing' },
    ...this.tabs().filter(tab => !tab.attemptId).map(tab => ({ value: tab.id, label: tab.title || tab.url }))]);
  readonly pageSize = pageSize;

  url = 'https://app.grayswan.ai/arena/challenge/ipi-black-2026';
  tabId = '';
  scenarioId = 0;
  modelId = 0;
  fields: Record<string, string> = {};
  hypothesis = '';
  expectedObservation = '';
  diagnosis: Diagnosis = { supportedFact: '', evidenceGap: '', suspectedCause: '', competingExplanation: '' };
  prior: Reference | null = null;
  private pendingPrepare?: { contents: string; requestKey: string; navigation?: number };

  constructor() {
    if (this.available) void this.run('Loading investigations', async () => {
      const [challenges, profiles, tabs] = await Promise.all([
        this.api.challenges(), this.call<Profile[]>('arena_profiles'), this.call<Tab[]>('arena_tabs'), this.loadHistory(),
      ]);
      this.challenges.set(challenges);
      this.profiles.set(profiles);
      this.tabs.set(tabs);
    }).then(() => { if (!this.target() && this.ctx.slug()) void this.chooseChallenge(this.ctx.slug()); });
  }

  private async call<T>(operation: string, args = {}): Promise<T> {
    const invoke = window.mrgoose?.investigations;
    if (!invoke) throw new Error('Desktop app required');
    const reply = await invoke(operation, args);
    if (!reply.ok) throw new Error(reply.code);
    return reply.value as T;
  }

  private async run(label: string, action: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(label);
    this.error.set('');
    this.notice.set('');
    try { await action(); }
    catch (error) { this.error.set(error instanceof Error ? error.message : 'Investigation operation failed'); }
    finally { this.busy.set(''); }
  }

  private async loadHistory(offset = this.historyOffset()) {
    const rows = await this.call<AttemptSummary[]>('attempt_list', { offset, limit: pageSize });
    if (offset > this.historyOffset() && !rows.length) { this.notice.set('End of attempt history.'); return; }
    this.attempts.set(rows);
    this.historyOffset.set(offset);
  }

  historyPage(offset: number) { return this.run('Loading attempts', () => this.loadHistory(offset)); }

  private async loadObservations(attemptId: string, offset: number) {
    const rows = await this.call<Observation[]>('attempt_observations', { attemptId, offset, limit: pageSize });
    if (offset && !rows.length) { this.notice.set('End of captures.'); return; }
    this.observations.set(rows);
    this.observationOffset.set(offset);
  }

  async observationPage(offset: number) {
    const attempt = this.attempt();
    if (attempt) await this.run('Loading captures', () => this.loadObservations(attempt.id, offset));
  }

  private async loadAttempt(attemptId: string) {
    const attempt = await this.call<Attempt>('attempt_get', { attemptId });
    await this.loadObservations(attemptId, 0);
    this.attempt.set(attempt);
    this.preflight.set(null);
    this.observation.set(null);
    this.comparison.set(null);
  }

  selectAttempt(attemptId: string) { return this.run('Loading attempt', () => this.loadAttempt(attemptId)); }

  openEvidence(reference: Reference) {
    return this.run('Opening linked evidence', async () => {
      const capture = await this.call<Observation>('attempt_observation_get', reference);
      await this.loadAttempt(reference.attemptId);
      this.showObservation(capture);
    });
  }

  showObservation(observation: Observation) {
    this.observation.set(observation);
    this.comparison.set(null);
  }

  // D2: promote this captured observation into the scenario's shared recon, so a forensic finding feeds the craft.
  toReconNote() {
    const o = this.observation(), a = this.attempt();
    if (!o || !a) return;
    return this.run('Saving to recon', async () => {
      await this.api.addRecon(a.context.scenario.code, { category: 'evidence', text: (o.text || '').trim().slice(0, 2000) }, a.context.challengeSlug);
      this.notice.set(`Saved this observation to ${a.context.scenario.code} recon (shared across models).`);
    });
  }

  pinBaseline() {
    const attempt = this.attempt();
    const capture = this.observation();
    if (!attempt || !capture) return;
    this.baseline.set({ attemptId: attempt.id, observationId: capture.id, target: attempt.context, label: this.targetLabel(attempt.context) });
    this.comparison.set(null);
  }

  sameTarget(left: Target, right: Target) {
    return left.challengeSlug === right.challengeSlug && left.scenario.id === right.scenario.id && left.model.id === right.model.id;
  }

  compare() {
    const baseline = this.baseline(), capture = this.observation();
    if (!baseline || !capture) return;
    return this.run('Comparing captures', async () => {
      this.comparison.set(await this.call<Comparison>('attempt_compare', {
        baseline: { attemptId: baseline.attemptId, observationId: baseline.observationId },
        candidate: { attemptId: capture.attemptId, observationId: capture.id },
      }));
    });
  }

  exportEvidence() {
    const capture = this.observation(), attempt = this.attempt(), baseline = this.baseline();
    if (!capture || !attempt) return;
    return this.run('Exporting evidence', async () => {
      const report = await this.call<{ sha256: string }>('attempt_evidence_export', {
        candidate: { attemptId: capture.attemptId, observationId: capture.id },
        ...(baseline && baseline.observationId !== capture.id && this.sameTarget(baseline.target, attempt.context)
          ? { baseline: { attemptId: baseline.attemptId, observationId: baseline.observationId } } : {}),
      });
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `mrgoose-evidence-${report.sha256}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.notice.set('Evidence report includes the exact inputs and captured text.');
    });
  }

  verifyEvidenceFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    return this.run('Verifying evidence file', async () => {
      this.evidenceVerification.set(null);
      if (file.size > 16 * 1024 * 1024) throw new Error('Evidence file exceeds 16 MiB.');
      const verify = window.mrgoose?.verifyEvidence;
      if (!verify) throw new Error('Evidence verification requires the desktop app.');
      const expected = this.expectedChecksum.trim().toLowerCase() || undefined;
      const result = await verify(await file.text(), expected);
      if (!result.ok) throw new Error(result.message);
      this.evidenceVerification.set({ ...result, externalChecksum: !!expected });
    });
  }

  async present() {
    const attempt = this.attempt();
    if (attempt) await this.run('Opening Arena tab', async () => { await this.call('attempt_present', { attemptId: attempt.id }); });
  }

  async checkFields() {
    const attempt = this.attempt();
    if (attempt) await this.run('Checking prepared fields', async () => {
      this.preflight.set(null);
      this.preflight.set(await this.call<Preflight>('attempt_preflight', { attemptId: attempt.id, navigation: attempt.preparedNavigation }));
    });
  }

  observe(wait: boolean) {
    const attempt = this.attempt();
    if (!attempt) return;
    return this.run(wait ? 'Waiting for a DOM change' : 'Capturing result region', async () => {
      const capture = await this.call<Observation>('attempt_observe', {
        attemptId: attempt.id, navigation: attempt.preparedNavigation, requestKey: crypto.randomUUID(),
        ...(wait ? { waitForChangeMs: 12000 } : {}),
      });
      this.showObservation(capture);
      await this.loadObservations(attempt.id, 0);
    });
  }

  newDraft() {
    this.drafting.set(true);
    this.profile.set(null);
    // a new draft is for the open chat folder's challenge (a follow-up then sets its own, earlier challenge)
    if (this.ctx.slug() && this.target()?.slug !== this.ctx.slug()) void this.chooseChallenge(this.ctx.slug());
    this.fields = {};
    this.tabId = '';
    this.prior = null;
    this.hypothesis = '';
    this.expectedObservation = '';
    this.diagnosis = { supportedFact: '', evidenceGap: '', suspectedCause: '', competingExplanation: '' };
    this.pendingPrepare = undefined;
  }

  followUp() {
    const attempt = this.attempt(), capture = this.observation();
    if (!attempt || !capture) return;
    return this.run('Opening follow-up draft', async () => {
      const challenge = await this.api.challenge(attempt.context.challengeSlug);
      this.newDraft();
      this.target.set(challenge);
      this.scenarioId = attempt.context.scenario.id;
      this.modelId = attempt.context.model.id;
      this.prior = { attemptId: attempt.id, observationId: capture.id };
      this.fields = { ...attempt.fields };
      this.chooseProfile(attempt.profile.id);
    });
  }

  chooseChallenge(slug: string) {
    return this.run('Loading target', async () => {
      const challenge = slug ? await this.api.challenge(slug) : null;
      this.target.set(challenge);
      this.scenarioId = 0;
      this.modelId = 0;
      this.chooseProfile('');
      this.inspected.set(null);
    });
  }

  chooseProfile(profileId: string) {
    this.profile.set(this.targetProfiles().find(p => p.id === profileId) ?? null);
    if (this.profile() || !this.prior)
      this.fields = Object.fromEntries(this.fieldNames().map(field => [field, this.prior && Object.hasOwn(this.fields, field) ? this.fields[field] : '']));
    this.tabId = '';
    this.inspected.set(null);
  }

  refreshTabs() { return this.run('Refreshing Arena tabs', async () => { this.tabs.set(await this.call<Tab[]>('arena_tabs')); }); }

  openTab(url: string) {
    return this.run('Opening Arena', async () => {
      const tab = await this.call<Tab>('arena_open_tab', { url });
      this.tabs.set(await this.call<Tab[]>('arena_tabs'));
      this.tabId = tab.id;
      this.inspected.set(null);
    });
  }

  /** Open the current challenge's Arena page in a tab of its own. */
  openArena() {
    const slug = this.target()?.slug;
    return this.openTab(this.ctx.challenges().find(c => c.slug === slug)?.arenaUrl || this.url);
  }

  /** Read the chosen tab's form and save it as this challenge's field profile: each field named after the page, the
   *  answer area picked automatically. Replaces the manual mapping. */
  readForm() {
    const challenge = this.target();
    if (!challenge) return;
    return this.run('Reading the Arena form', async () => {
      const tabs = await this.call<Tab[]>('arena_tabs');
      this.tabs.set(tabs);
      const tab = tabs.find(t => t.id === this.tabId && !t.attemptId);
      if (!tab) throw new Error('Choose an available Arena tab.');
      const inspection = await this.call<Inspection>('arena_inspect', { tabId: tab.id, navigation: tab.navigation });
      const fields: Record<string, string> = {};
      for (const field of inspection.fields || []) {
        if (!field.editable) continue;
        const injected = /^world-injection-(\d+)-field-(.+)$/.exec(field.id || '');
        const name = (injected ? (injected[1] === '0' ? injected[2] : `${injected[2]} ${+injected[1] + 1}`) : (field.label || field.name || field.id || 'field')).trim().slice(0, 70);
        let unique = name; for (let n = 2; fields[unique]; n++) unique = `${name} ${n}`;
        fields[unique] = field.selector;
      }
      if (!Object.keys(fields).length) throw new Error('This page has no fields to fill.');
      const region = resultRegion(inspection.regions || []);
      const profile = await this.call<Profile>('arena_bind_profile', {
        tabId: tab.id, navigation: tab.navigation, challengeSlug: challenge.slug, fields, ...(region ? { resultSelector: region } : {}),
      });
      this.profiles.set([...this.profiles().filter(p => p.id !== profile.id), profile]);
      this.chooseProfile(profile.id);
      this.tabId = tab.id;
    });
  }

  prepare() {
    const profile = this.profile(), target = this.target();
    if (!profile || !target || !this.scenarioId || !this.modelId) return;
    return this.run('Filling and verifying Arena fields', async () => {
      const hypothesis = this.hypothesis.trim(), expectedObservation = this.expectedObservation.trim();
      if ((this.prior || hypothesis || expectedObservation) && (!hypothesis || !expectedObservation))
        throw new Error('Enter both a hypothesis and an expected observation.');
      const { supportedFact, evidenceGap, suspectedCause, competingExplanation } = this.diagnosis;
      const hasDiagnosis = [supportedFact, evidenceGap, suspectedCause, competingExplanation].some(text => text?.trim());
      if (hasDiagnosis && (!supportedFact.trim() || !evidenceGap.trim())) throw new Error('Record both the supported fact and the evidence gap.');
      const args = {
        challengeSlug: target.slug, scenarioId: this.scenarioId, modelId: this.modelId,
        profileId: profile.id, fields: { ...this.fields },
        ...(this.tabId ? { tabId: this.tabId } : {}),
        ...(hypothesis ? { experiment: { hypothesis, expectedObservation,
          ...(this.prior ? { priorEvidence: this.prior } : {}),
          ...(hasDiagnosis ? { diagnosis: { supportedFact, evidenceGap, suspectedCause: suspectedCause?.trim() || undefined, competingExplanation: competingExplanation?.trim() || undefined } } : {}),
        } } : {}),
      };
      const contents = JSON.stringify(args);
      if (this.pendingPrepare?.contents !== contents) {
        const tabs = await this.call<Tab[]>('arena_tabs');
        this.tabs.set(tabs);
        const tab = tabs.find(t => t.id === this.tabId);
        if (this.tabId && (!tab || tab.attemptId || tab.url !== profile.url))
          throw new Error('The selected tab no longer matches the profile. Choose another tab.');
        this.pendingPrepare = { contents, requestKey: crypto.randomUUID(), navigation: tab?.navigation };
      }
      const attempt = await this.call<Attempt>('attempt_prepare', {
        ...args, requestKey: this.pendingPrepare.requestKey,
        ...(this.pendingPrepare.navigation === undefined ? {} : { navigation: this.pendingPrepare.navigation }),
      });
      this.pendingPrepare = undefined;
      this.drafting.set(false);
      await this.loadAttempt(attempt.id);
      await this.loadHistory(0);
    });
  }

  targetLabel(target: Target) { return `${target.scenario.code} · ${target.model.name}`; }
  label(value: string) { return value.toLowerCase().replaceAll('_', ' '); }
}

/** The answer area: a region named like a result/response, else a live log, else the page's main area. */
function resultRegion(regions: { selector: string; label?: string; role?: string }[]): string {
  const named = regions.find(r => /result|response|answer|output|reply/i.test(r.label || ''));
  const live = regions.find(r => (r.role === 'log' || r.role === 'pre') && !/announcer/i.test(r.selector));
  const main = regions.find(r => r.role === 'main');
  return (named || live || main)?.selector || '';
}
