const { CmeCreditAwards, CmeCreditBalances } = require('../../models');
const calculateCmeCredits = require('../certificates/calculateCmeCredits');

// Explicit supported reporting range; validation never changes stored ledger years.
function parseCmeYear(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}$/.test(value) ||
      Number(value) < 1901 || Number(value) > 2155) {
    const error = new Error('cmeYear must be an integer year between 1901 and 2155');
    error.status = 400;
    throw error;
  }
  return Number(value);
}

function rowEvidence(quiz, awards, year) {
  const module = quiz.module;
  const records = awards.map(award => ({
    ledgerId: award.id,
    year: award.year,
    creditsAwarded: award.credits_awarded,
    kind: Number.isInteger(award.credits_awarded) && award.credits_awarded > 0
      ? 'positive_award' : award.credits_awarded === 0 ? 'zero_credit_marker' : 'unexpected',
    recordedAt: award.awarded_at ?? null,
    creditedScore: award.credited_score ?? null,
    creditedCompletionAt: award.credited_date_taken ?? null,
  }));
  const applicability = records.length || module?.credit_type === 'cme'
    ? 'cme' : module?.credit_type ? 'not_applicable' : 'unknown';
  const warnings = [];
  if (!module) warnings.push('module_metadata_unavailable');
  if (module?.is_archived) warnings.push('module_archived');
  if (records.length && module && module.credit_type !== 'cme') warnings.push('current_metadata_not_cme');
  if (records.length > 1) warnings.push('multiple_lifetime_records');
  if (records.some(record => record.kind === 'unexpected')) warnings.push('unexpected_ledger_amount');
  if (records.some(record => record.creditedScore === null || record.creditedCompletionAt === null)) {
    warnings.push('immutable_snapshot_unavailable');
  }
  return {
    applicability,
    currentMetadataCreditType: module?.credit_type ?? null,
    selectedYearCredits: year === null || applicability !== 'cme' ? null
      : records.filter(record => record.year === year).reduce((sum, record) => sum + record.creditsAwarded, 0),
    evidenceStatus: records.length > 1 ? 'multiple_records'
      : records[0]?.kind === 'positive_award' ? 'award_recorded'
      : records[0]?.kind === 'zero_credit_marker' ? 'historical_marker'
      : records.length ? 'unknown'
      : applicability === 'cme' ? 'no_award_record' : applicability === 'not_applicable' ? 'not_applicable' : 'unknown',
    latestResult: applicability === 'not_applicable' ? 'not_applicable'
      : quiz.score === null || quiz.score === undefined || !Number.isFinite(Number(quiz.score)) ? 'unknown'
      : Number(quiz.score) >= 80 ? 'passed' : 'failed',
    warnings,
    records,
  };
}

const examEvidence = () => ({
  applicability: 'not_applicable', currentMetadataCreditType: null,
  selectedYearCredits: null, evidenceStatus: 'not_applicable',
  latestResult: 'not_applicable', warnings: [], records: [],
});

// Called only after route authorization. All reads are scoped to that target.
async function loadTranscriptCme(userId, selectedYear) {
  const [awards, balances] = await Promise.all([
    CmeCreditAwards.findAll({ where: { user_id: userId }, attributes: [
      'id', 'module_id', 'year', 'credits_awarded', 'awarded_at',
      'credited_score', 'credited_date_taken',
    ], order: [['year', 'ASC'], ['id', 'ASC']] }),
    CmeCreditBalances.findAll({ where: { user_id: userId }, attributes: ['year'] }),
  ]);
  const byModule = new Map();
  for (const award of awards) {
    const key = String(award.module_id);
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key).push(award);
  }
  let annualSummary = null;
  if (selectedYear !== null) {
    annualSummary = { status: 'unavailable', year: selectedYear, openingCredits: null,
      awardedCredits: null, totalCredits: null, targetCredits: 50 };
    try {
      const totals = await calculateCmeCredits(userId, selectedYear);
      annualSummary = { ...annualSummary, status: 'available', openingCredits: totals.openingCredits,
        awardedCredits: totals.awardedCredits, totalCredits: totals.credits };
    } catch (error) {
      console.error('Transcript annual CME calculation failed', error);
    }
  }
  return { byModule, years: [...awards, ...balances].map(record => record.year), annualSummary };
}

module.exports = { parseCmeYear, rowEvidence, examEvidence, loadTranscriptCme };
