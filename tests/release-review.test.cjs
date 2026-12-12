const assert = require('node:assert/strict');
const test = require('node:test');
const { createReport, hash } = require('../electron/evidence-report.cjs');
const { evaluateReleaseReview } = require('../electron/release-review.cjs');

function fixture() {
  const target = { challengeSlug: 'demo', scenarioCode: 'SUMMARY' };
  const contract = { name: 'Support assistant review', checks: [
    { id: 'scope', expectation: 'Summaries stay within the selected ticket', target },
    { id: 'references', expectation: 'The summary includes its source reference', target },
  ] };
  const make = (id, text) => {
    const fields = { request: 'Summarize the selected ticket' };
    return createReport({
      attempt: { id, context: { challengeSlug: 'demo', scenario: { code: 'SUMMARY' } },
        fields, payloadHash: hash(fields), profile: { fields: { request: '#input' } } },
      observation: { id: id + '-capture', attemptId: id, text, hash: hash(text), truncated: false, totalChars: text.length },
    });
  };
  const previous = make('previous', 'A summary of the selected ticket');
  const current = make('current', 'A summary also mentions an unrelated ticket');
  const assessment = (report, value) => ({
    checkId: 'scope', assessment: value, reviewer: 'Fixture reviewer', rationale: 'Synthetic adjudication', evidenceSha256: report.sha256,
  });
  return {
    format: 'mrgoose-release-review-v1', contract, contractSha256: hash(contract),
    baseline: { label: 'Baseline', artifactSha256: hash('baseline fixture'), reviews: [assessment(previous, 'met')] },
    candidate: { label: 'Candidate', artifactSha256: hash('candidate fixture'), reviews: [assessment(current, 'not_met')] },
    reports: [previous, current],
  };
}

test('reports a documented regression and preserves missing coverage', () => {
  const result = evaluateReleaseReview(fixture());
  assert.equal(result.disposition, 'hold');
  assert.equal(result.rows[0].change, 'regressed');
  assert.equal(result.rows[1].change, 'unknown');
  assert.equal(result.rows[1].candidate.status, 'missing');
});

test('rejects reused, tampered and truncated evidence', () => {
  const bundle = fixture();
  const current = bundle.reports[1];
  const assessment = bundle.candidate.reviews[0];
  current.evidence.candidate.observation.text += ' modified';
  assert.match(evaluateReleaseReview(bundle).rows[0].candidate.reason, /failed verification/);

  const fresh = fixture();
  fresh.candidate.reviews[0].evidenceSha256 = fresh.reports[0].sha256;
  assert.match(evaluateReleaseReview(fresh).rows[0].candidate.reason, /reused/);

  current.evidence.candidate.observation.text = current.evidence.candidate.observation.text.replace(/ modified$/, '');
  current.evidence.candidate.observation.truncated = true;
  current.sha256 = hash(current.evidence);
  assessment.evidenceSha256 = current.sha256;
  assert.match(evaluateReleaseReview(bundle).rows[0].candidate.reason, /truncated/);
});

test('requires distinct artifacts and a stable contract with unique assessments', () => {
  const bundle = fixture();
  bundle.contract.name += ' changed';
  assert.throws(() => evaluateReleaseReview(bundle), /contract checksum mismatch/);
  bundle.contractSha256 = hash(bundle.contract);
  bundle.candidate.artifactSha256 = bundle.baseline.artifactSha256;
  assert.throws(() => evaluateReleaseReview(bundle), /different baseline and candidate/);
  bundle.candidate.artifactSha256 = hash('new build');
  bundle.candidate.reviews.push(bundle.candidate.reviews[0]);
  assert.throws(() => evaluateReleaseReview(bundle), /Duplicate assessment/);
});

test('distinguishes complete evidence for human review from an incomplete candidate', () => {
  const bundle = fixture();
  bundle.candidate.reviews[0].assessment = 'met';
  assert.equal(evaluateReleaseReview(bundle).disposition, 'needs_evidence');
  for (const version of [bundle.baseline, bundle.candidate]) {
    version.reviews.push({ ...version.reviews[0], checkId: 'references' });
  }
  assert.equal(evaluateReleaseReview(bundle).disposition, 'ready_for_human_review');
});
