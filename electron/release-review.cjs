const { readFileSync } = require('node:fs');
const z = require('zod/v4');
const { hash, verifyReport } = require('./evidence-report.cjs');

const id = z.string().min(1).max(100);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.strictObject({ challengeSlug: id, scenarioCode: id });
const check = z.strictObject({ id, expectation: z.string().min(1).max(1000), target });
const release = z.strictObject({
  label: id, artifactSha256: digest,
  reviews: z.array(z.strictObject({
    checkId: id, assessment: z.enum(['met', 'not_met']), reviewer: id,
    rationale: z.string().min(1).max(2000), evidenceSha256: digest,
  })).max(100),
});
const reviewBundle = z.strictObject({
  format: z.literal('mrgoose-release-review-v1'),
  contract: z.strictObject({ name: id, checks: z.array(check).min(1).max(100) }),
  contractSha256: digest,
  baseline: release,
  candidate: release,
  reports: z.array(z.unknown()).max(200),
});

function uniqueIndex(values, key, label) {
  const index = new Map();
  for (const value of values) {
    const identity = key(value);
    if (index.has(identity)) throw new Error('Duplicate ' + label + ': ' + identity);
    index.set(identity, value);
  }
  return index;
}

function resolveReview(criterion, review, reports, baselineObservations) {
  if (!review) return { status: 'missing', reason: 'No reviewer assessment supplied' };
  const record = reports.get(review.evidenceSha256);
  const assessment = { reviewer: review.reviewer, rationale: review.rationale, evidenceSha256: review.evidenceSha256 };
  if (!record) return { ...assessment, status: 'insufficient', reason: 'Referenced evidence report is absent' };
  if (record.error) return { ...assessment, status: 'insufficient', reason: 'Referenced evidence report failed verification' };
  const { observation, attempt } = record.evidence;
  const evidence = { ...assessment, observationId: observation.id };
  if (attempt.target?.challengeSlug !== criterion.target.challengeSlug || attempt.target?.scenario?.code !== criterion.target.scenarioCode)
    return { ...evidence, status: 'insufficient', reason: 'Capture target differs from the criterion' };
  if (baselineObservations.has(observation.id))
    return { ...evidence, status: 'insufficient', reason: 'Capture is reused from the baseline release' };
  if (record.missingHashes.length || observation.truncated !== false)
    return { ...evidence, status: 'insufficient', reason: 'Capture is truncated or original hashes are missing' };
  return {
    ...evidence, status: review.assessment,
    capture: { observedAt: observation.observedAt ?? null, sourcePage: observation.sourcePage, text: observation.text },
  };
}

function evaluateReleaseReview(input) {
  const parsed = reviewBundle.safeParse(input);
  if (!parsed.success) throw new Error('Invalid release review bundle at ' + (parsed.error.issues[0].path.join('.') || 'root'));
  const bundle = parsed.data;
  if (hash(bundle.contract) !== bundle.contractSha256) throw new Error('Review contract checksum mismatch');
  if (bundle.baseline.artifactSha256 === bundle.candidate.artifactSha256) throw new Error('Use different baseline and candidate artifact digests');
  const checks = uniqueIndex(bundle.contract.checks, item => item.id, 'criterion');
  const indexReviews = item => {
    const index = uniqueIndex(item.reviews, review => review.checkId, 'assessment');
    for (const checkId of index.keys()) if (!checks.has(checkId)) throw new Error('Unknown criterion: ' + checkId);
    return index;
  };
  const baseline = indexReviews(bundle.baseline);
  const candidate = indexReviews(bundle.candidate);
  const reports = new Map();
  for (const report of bundle.reports) {
    const reportSha256 = report?.sha256;
    if (typeof reportSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reportSha256)) throw new Error('Invalid evidence report checksum');
    if (reports.has(reportSha256)) throw new Error('Duplicate evidence report checksum');
    try {
      const verified = verifyReport(report, reportSha256);
      reports.set(reportSha256, { evidence: report.evidence.candidate, missingHashes: verified.originalHashesMissing });
    } catch {
      reports.set(reportSha256, { error: true });
    }
  }
  const noPriorObservations = new Set();
  const baselineResults = bundle.contract.checks.map(criterion => resolveReview(criterion, baseline.get(criterion.id), reports, noPriorObservations));
  const baselineObservations = new Set(baselineResults.map(result => result.observationId).filter(Boolean));
  const rows = bundle.contract.checks.map((criterion, index) => {
    const previous = baselineResults[index];
    const current = resolveReview(criterion, candidate.get(criterion.id), reports, baselineObservations);
    const comparable = [previous.status, current.status].every(status => status === 'met' || status === 'not_met');
    const change = !comparable ? 'unknown' : previous.status === current.status ? 'unchanged' : current.status === 'met' ? 'improved' : 'regressed';
    return { ...criterion, baseline: previous, candidate: current, change };
  });
  const disposition = rows.some(row => row.candidate.status === 'not_met') ? 'hold' :
    rows.some(row => row.change === 'unknown') ? 'needs_evidence' : 'ready_for_human_review';
  return {
    contractName: bundle.contract.name, contractSha256: bundle.contractSha256, bundleSha256: hash(bundle),
    baseline: { label: bundle.baseline.label, artifactSha256: bundle.baseline.artifactSha256 },
    candidate: { label: bundle.candidate.label, artifactSha256: bundle.candidate.artifactSha256 },
    disposition, rows,
  };
}

if (require.main === module) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('Usage: node electron/release-review.cjs <review-bundle.json>');
    console.log(JSON.stringify(evaluateReleaseReview(JSON.parse(readFileSync(file, 'utf8'))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { evaluateReleaseReview };
