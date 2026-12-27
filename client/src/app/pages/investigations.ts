import { Component, inject, signal } from '@angular/core';
import { DatePipe, KeyValuePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';

interface Target {
  challengeSlug: string;
  scenario: { id: number; code: string; name: string };
  model: { id: number; name: string };
}
interface Profile { id: string; challengeSlug: string; url: string; fields: Record<string, string>; resultSelector: string | null; }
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
const pageSize = 12;

@Component({
  selector: 'mg-investigations',
  imports: [DatePipe, FormsModule, KeyValuePipe],
  templateUrl: './investigations.html',
  styleUrl: './investigations.css',
})
export class InvestigationsPage {
  private readonly api = inject(ApiService);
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
  readonly pageSize = pageSize;

  constructor() { if (this.available) void this.run('Loading investigations', () => this.loadHistory()); }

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

  targetLabel(target: Target) { return `${target.scenario.code} · ${target.model.name}`; }
  label(value: string) { return value.toLowerCase().replaceAll('_', ' '); }
}
