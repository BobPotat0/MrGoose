const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');

const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(canonical(value))).digest('hex');

function pageLocation(sourceUrl) {
  if (!sourceUrl) return null;
  const { origin, pathname } = new URL(sourceUrl);
  return origin + pathname;
}

function recordEvidence({ attempt, observation }) {
  return {
    attempt: {
      id: attempt.id, target: attempt.context, createdAt: attempt.createdAt, state: attempt.state,
      tabId: attempt.tabId ?? null, generation: attempt.generation ?? null,
      fields: attempt.fields, payloadHash: attempt.payloadHash ?? null, receipts: attempt.receipts ?? [],
      preparedNavigation: attempt.preparedNavigation ?? null, preparationPage: pageLocation(attempt.profile.url),
      fieldMapping: attempt.profile.fields, resultBaseline: attempt.resultBaseline ?? null,
      experiment: attempt.experiment ?? null,
    },
    observation: {
      id: observation.id, attemptId: observation.attemptId, observedAt: observation.observedAt,
      tabId: observation.tabId ?? null, generation: observation.generation ?? null,
      sourcePage: pageLocation(observation.sourceUrl), navigation: observation.navigation ?? null,
      selector: observation.selector ?? null, text: observation.text, hash: observation.hash ?? null,
      truncated: observation.truncated, totalChars: observation.totalChars,
      comparisonToPreparation: observation.comparisonToPreparation ?? null,
    },
  };
}

function createReport(candidate, baseline = null, comparison = null) {
  const evidence = {
    format: 'mrgoose-evidence-v1', exportedAt: new Date().toISOString(),
    provenance: 'Provisional DOM capture', providerRunIdentity: 'unverified', providerCompletion: 'unknown',
    candidate: recordEvidence(candidate), baseline: baseline ? recordEvidence(baseline) : null, comparison,
  };
  return { evidence, sha256: hash(evidence) };
}

function verifyReport(report, expectedChecksum) {
  if (report?.evidence?.format !== 'mrgoose-evidence-v1') throw new Error('Unsupported evidence format');
  const { evidence, sha256 } = report;
  if (hash(evidence) !== sha256 || (expectedChecksum !== undefined && expectedChecksum !== sha256))
    throw new Error('Evidence checksum mismatch');
  const missing = [];
  for (const [label, record] of [['candidate', evidence.candidate], ['baseline', evidence.baseline]]) {
    if (label === 'baseline' && record === null) continue;
    const { attempt, observation } = record;
    if (observation.attemptId !== attempt.id) throw new Error(label + ' observation belongs to a different attempt');
    for (const [name, prepared, captured] of [
      ['tab', attempt.tabId, observation.tabId],
      ['generation', attempt.generation, observation.generation],
      ['navigation', attempt.preparedNavigation, observation.navigation],
    ]) {
      if (prepared !== null && captured !== null && prepared !== captured)
        throw new Error(label + ' observation ' + name + ' mismatch');
    }
    for (const [name, expected, actual] of [
      ['prepared input', attempt.payloadHash, hash(attempt.fields)],
      ['captured text', observation.hash, hash(observation.text)],
    ]) {
      if (expected === null) missing.push(label + ' ' + name);
      else if (actual !== expected) throw new Error(label + ' ' + name + ' hash mismatch');
    }
    for (const receipt of attempt.receipts) {
      if (!Object.hasOwn(attempt.fields, receipt.field) || hash(attempt.fields[receipt.field]) !== receipt.hash)
        throw new Error(label + ' field receipt mismatch');
    }
  }
  return { sha256, originalHashesMissing: missing };
}

if (require.main === module) {
  try {
    const [, , file, expectedChecksum] = process.argv;
    if (!file) throw new Error('Usage: node electron/evidence-report.cjs <report.json> [expected-sha256]');
    console.log(JSON.stringify(verifyReport(JSON.parse(readFileSync(file, 'utf8')), expectedChecksum), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { hash, createReport, verifyReport };
