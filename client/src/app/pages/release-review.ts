import { Component, signal } from '@angular/core';

interface Assessment {
  status: string;
  reason?: string;
  reviewer?: string;
  rationale?: string;
  observationId?: string;
  evidenceSha256?: string;
  capture?: { observedAt: string | null; sourcePage: string | null; text: string };
}

interface Review {
  contractName: string;
  contractSha256: string;
  bundleSha256: string;
  disposition: string;
  baseline: { label: string; artifactSha256: string };
  candidate: { label: string; artifactSha256: string };
  rows: { id: string; expectation: string; baseline: Assessment; candidate: Assessment; change: string }[];
}

@Component({
  selector: 'mg-release-review',
  template: `
    <section class="page">
      <header class="page-head">
        <h1>Release Review</h1>
        <p class="sub">Review a baseline and candidate against the same documented criteria.</p>
      </header>
      @if (available) {
        <label class="upload">Release review bundle
          <input #bundle type="file" accept=".json,application/json" [disabled]="busy()" (change)="reviewFile(bundle)">
        </label>
      } @else {
        <p>Open the MrGoose desktop app to review a release bundle.</p>
      }
      @if (busy()) { <p role="status">Checking evidence…</p> }
      @if (error()) { <p role="alert">{{ error() }}</p> }
      @if (review(); as result) {
        <h2>{{ label(result.disposition) }}</h2>
        <p>{{ result.contractName }} · {{ result.rows.length }} criteria</p>
        <details>
          <summary>Artifact and bundle digests</summary>
          <dl>
            <dt>Baseline artifact</dt><dd><code>{{ result.baseline.artifactSha256 }}</code></dd>
            <dt>Candidate artifact</dt><dd><code>{{ result.candidate.artifactSha256 }}</code></dd>
            <dt>Contract</dt><dd><code>{{ result.contractSha256 }}</code></dd>
            <dt>Bundle</dt><dd><code>{{ result.bundleSha256 }}</code></dd>
          </dl>
        </details>
        <div class="review-table">
          <table>
            <thead><tr><th scope="col">Criterion</th><th scope="col">{{ result.baseline.label }}</th>
              <th scope="col">{{ result.candidate.label }}</th><th scope="col">Change</th></tr></thead>
            <tbody>
              @for (row of result.rows; track row.id) {
                <tr>
                  <th scope="row">{{ row.id }} <span>{{ row.expectation }}</span></th>
                  @for (assessment of [row.baseline, row.candidate]; track $index) {
                    <td>
                      <strong>{{ label(assessment.status) }}</strong>
                      @if (assessment.reason) { <span>{{ assessment.reason }}</span> }
                      @if (assessment.reviewer) {
                        <details>
                          <summary>Assessment by {{ assessment.reviewer }}</summary>
                          <p>{{ assessment.rationale }}</p>
                          @if (assessment.observationId) { <p>Capture <code>{{ assessment.observationId }}</code></p> }
                          <p>Evidence <code>{{ assessment.evidenceSha256 }}</code></p>
                          @if (assessment.capture; as capture) {
                            <p>{{ capture.observedAt }} {{ capture.sourcePage }}</p>
                            <pre>{{ capture.text }}</pre>
                          }
                        </details>
                      }
                    </td>
                  }
                  <td>{{ label(row.change) }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <p class="sub">The disposition reflects the supplied reviewer assessments. Deployment identity and reviewer identity require separate verification.</p>
      }
    </section>
  `,
  styles: `
    .upload { display: grid; gap: .5rem; margin-bottom: 1rem; }
    .review-table { overflow-x: auto; margin-block: 1rem; }
    table { border-collapse: collapse; width: 100%; min-width: 560px; }
    th, td { padding: .75rem; border-bottom: 1px solid var(--line, #34343a); text-align: start; vertical-align: top; }
    td span, th span { display: block; font-weight: normal; }
    details { margin-block: .5rem; }
    summary { cursor: pointer; }
    code { overflow-wrap: anywhere; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 16rem; overflow: auto; }
  `,
})
export class ReleaseReviewPage {
  readonly available = !!window.mrgoose?.reviewRelease;
  readonly review = signal<Review | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);

  async reviewFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    const run = window.mrgoose?.reviewRelease;
    if (!file || !run || this.busy()) return;
    this.review.set(null);
    this.error.set('');
    this.busy.set(true);
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('Release review file exceeds 16 MiB.');
      const result = await run(await file.text());
      if (!result.ok) throw new Error(result.message);
      this.review.set(result.value as Review);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Unable to review this bundle.');
    } finally {
      this.busy.set(false);
    }
  }

  label(value: string) { return value[0].toUpperCase() + value.slice(1).replaceAll('_', ' '); }
}
