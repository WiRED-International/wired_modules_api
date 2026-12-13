// No runtime connection configuration or real database is loaded by this suite.
jest.mock('../models', () => Object.fromEntries([
  'Users', 'Roles', 'QuizScores', 'Modules', 'Programs', 'Specializations',
  'ExamSessions', 'Exams', 'ExamTemplates', 'Classes', 'ClassEnrollments',
  'ClassEnrollmentSpecializations', 'AdminPermissions', 'CmeCreditAwards', 'CmeCreditBalances',
].map(name => [name, { findAll: jest.fn(), findOne: jest.fn() }])));
jest.mock('../config/connection', () => { throw new Error('Real database forbidden'); });
const models = require('../models');
const { buildLearnerTranscript } = require('../services/learner/learnerTranscriptService');
const { rowEvidence, parseCmeYear } = require('../services/learner/transcriptCmeService');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = express();
app.use('/users', require('../controllers/api/userRoutes/userRoutes'));
const quiz = (id, extra = {}) => ({ id, module_id: id, score: 90,
  date_taken: '2026-06-01T12:00:00Z', module: { id, module_id: `external-${id}`,
    name: `Module ${id}`, credit_type: 'cme' }, ...extra });
const award = (id, extra = {}) => ({ id, module_id: id, year: 2026, credits_awarded: 5,
  awarded_at: '2026-06-02T12:00:00Z', credited_score: 85,
  credited_date_taken: '2026-06-01T12:00:00Z', ...extra });
let awards;
let balances;
beforeEach(() => {
  jest.resetAllMocks();
  awards = Array.from({ length: 10 }, (_, i) => award(i + 1,
    i >= 8 ? { year: 2025, credits_awarded: 0, credited_score: null, credited_date_taken: null } : {}));
  balances = [{ year: 2025, opening_credits: 50 }];
  models.QuizScores.findAll.mockResolvedValue(Array.from({ length: 10 }, (_, i) => quiz(i + 1)));
  models.ExamSessions.findAll.mockResolvedValue([]);
  models.CmeCreditAwards.findAll.mockImplementation(async ({ where }) => awards.filter(a => !where.year || a.year === where.year));
  models.CmeCreditBalances.findAll.mockImplementation(async () => balances);
  models.CmeCreditBalances.findOne.mockImplementation(async ({ where }) => balances.find(b => b.year === where.year));
  models.Users.findOne.mockResolvedValue({ id: 17, organization_id: 7, role_id: 1 });
  models.AdminPermissions.findAll.mockResolvedValue([{ organization_id: 7 }]);
});
const detailed = (year = 2026) => buildLearnerTranscript('17', { includeCme: true, cmeYear: year });
const get = (query = '', roleId = 3, id = 5) => request(app).get(`/users/17/transcript${query}`)
  .set('Authorization', `Bearer ${jwt.sign({ id, roleId }, process.env.SECRET)}`);

test('synthetic ten completions preserve 40 authoritative credits and historical 50 opening credits', async () => {
  const result = await detailed();
  expect(result.transcript).toHaveLength(10);
  expect(result.cme).toEqual({ selectedYear: 2026, availableYears: [2026, 2025], annualSummary: {
    status: 'available', year: 2026, openingCredits: 0, awardedCredits: 40, totalCredits: 40, targetCredits: 50,
  } });
  expect(result.transcript[8].cme).toMatchObject({ evidenceStatus: 'historical_marker', selectedYearCredits: 0 });
  expect(result.transcript[8].cme.records[0]).toMatchObject({ year: 2025, creditedScore: null, creditedCompletionAt: null });
  expect((await detailed(2025)).cme.annualSummary.totalCredits).toBe(50);
});

test('existing fields and array service behavior survive; no year skips calculator reads', async () => {
  const old = await buildLearnerTranscript('17');
  const result = await detailed(null);
  expect(result.transcript.map(({ cme, ...row }) => row)).toEqual(old);
  expect(result.cme.annualSummary).toBeNull();
  expect(result.transcript.every(row => row.cme.selectedYearCredits === null)).toBe(true);
  expect(models.CmeCreditBalances.findOne).not.toHaveBeenCalled();
  expect(models.CmeCreditAwards.findAll).toHaveBeenCalledTimes(1);
});

test('annual total is independent of completion dates, missing rows, and metadata; above-target totals preserved', async () => {
  models.QuizScores.findAll.mockResolvedValue([quiz(1, { date_taken: '2024-01-01',
    module: { id: 1, module_id: 'changed', name: 'Changed', credit_type: 'none' } })]);
  awards.push(award(99, { credits_awarded: 20 }));
  const result = await detailed();
  expect(result.cme.annualSummary.totalCredits).toBe(60);
  expect(result.cme.availableYears).toEqual([2026, 2025, 2024]);
  expect(result.transcript[0].cme).toMatchObject({ selectedYearCredits: 5, applicability: 'cme',
    warnings: ['current_metadata_not_cme'] });
});

test.each([2025, 2026, 2027])('retake in %i never changes ledger evidence or immutable result', async year => {
  models.QuizScores.findAll.mockResolvedValue([quiz(1, { score: 30, date_taken: `${year}-07-01` })]);
  const result = await detailed(year);
  expect(result.transcript[0].cme).toMatchObject({ evidenceStatus: 'award_recorded', latestResult: 'failed',
    selectedYearCredits: year === 2026 ? 5 : 0,
    records: [expect.objectContaining({ creditedScore: 85, year: 2026 })] });
});

test.each([90, 20])('completion score %i without award remains no_award_record', score => {
  expect(rowEvidence(quiz(1, { score }), [], 2026)).toMatchObject({ evidenceStatus: 'no_award_record',
    selectedYearCredits: 0, latestResult: score >= 80 ? 'passed' : 'failed' });
});

test('all lifetime records and negative amounts remain intact, including calculator totals', async () => {
  awards = [award(1, { credits_awarded: 7 }), award(1, { id: 2, credits_awarded: -2 }),
    award(1, { id: 3, year: 2025, credits_awarded: 3 })];
  const result = await detailed();
  expect(result.cme.annualSummary.totalCredits).toBe(5);
  expect(result.transcript[0].cme).toMatchObject({ evidenceStatus: 'multiple_records', selectedYearCredits: 5,
    warnings: expect.arrayContaining(['multiple_lifetime_records', 'unexpected_ledger_amount']) });
  expect(result.transcript[0].cme.records).toHaveLength(3);
});

test('missing and archived metadata retain identity and awards; display IDs never match ledger keys', async () => {
  models.QuizScores.findAll.mockResolvedValue([quiz(1, { module: null }), quiz(2, {
    module: { id: 2, module_id: '1', name: 'Archived', is_archived: true, credit_type: 'none' } })]);
  awards = [award(1)];
  const result = await detailed();
  expect(result.transcript[0]).toMatchObject({ displayId: '1', title: 'Module 1', cme: {
    selectedYearCredits: 5, warnings: ['module_metadata_unavailable'],
  } });
  expect(result.transcript[1].cme).toMatchObject({ applicability: 'not_applicable', records: [], selectedYearCredits: null });
  expect(result.transcript[1].cme.warnings).toContain('module_archived');
  expect(models.QuizScores.findAll.mock.calls[0][0].attributes).toContain('module_id');
  expect(models.QuizScores.findAll.mock.calls[0][0].include[0].attributes).toContain('id');
});

test('unknown metadata without evidence uses null; exams remain not applicable', async () => {
  expect(rowEvidence(quiz(30, { module: null }), [], 2026)).toMatchObject({
    applicability: 'unknown', selectedYearCredits: null, evidenceStatus: 'unknown',
  });
  models.ExamSessions.findAll.mockResolvedValue([{ id: 9, attempt_number: 2, score: 99,
    submitted_at: '2023-01-01', exams: { id: 8, title: 'Exam' } }]);
  const result = await detailed();
  expect(result.transcript.find(row => row.type === 'Exam')).toMatchObject({ attemptNumber: 2,
    cme: { applicability: 'not_applicable', latestResult: 'not_applicable', selectedYearCredits: null, records: [] } });
  expect(result.cme.availableYears).toContain(2023);
});

test('annual-only failure preserves rows and explicitly nulls every summary amount', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  models.CmeCreditBalances.findOne.mockRejectedValue(new Error('synthetic failure'));
  const result = await detailed();
  expect(result.transcript).toHaveLength(10);
  expect(result.cme.annualSummary).toEqual({ status: 'unavailable', year: 2026,
    openingCredits: null, awardedCredits: null, totalCredits: null, targetCredits: 50 });
  console.error.mockRestore();
});

test.each(['', 'abc', '2026.0', '2026x', '2026.5', '1900', '2156', ['2026'], {}])('rejects invalid year %j', value => {
  expect(() => parseCmeYear(value)).toThrow(/cmeYear/);
});

test('route preserves no-year contract and scopes all evidence/calculator reads to authorized target', async () => {
  const response = await get();
  expect(response.status).toBe(200);
  expect(response.body.cme.selectedYear).toBeNull();
  expect(response.body.transcript).toHaveLength(10);
  await get('?cmeYear=2026');
  for (const method of [models.CmeCreditAwards.findAll, models.CmeCreditBalances.findAll, models.CmeCreditBalances.findOne]) {
    for (const [options] of method.mock.calls) expect(options.where.user_id).toBe('17');
  }
});

test.each(['?cmeYear=oops', '?cmeYear=2026&cmeYear=2025', '?cmeYear[x]=2026'])('invalid route year %s returns 400 before evidence reads', async query => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  expect((await get(query)).status).toBe(400);
  expect(models.CmeCreditAwards.findAll).not.toHaveBeenCalled();
  console.error.mockRestore();
});

test.each(['organization', 'role', 'missing', 'ordinary'])('authorization blocks %s before CME queries', async reason => {
  if (reason === 'organization') models.AdminPermissions.findAll.mockResolvedValue([{ organization_id: 99 }]);
  if (reason === 'role') models.Users.findOne.mockResolvedValue({ organization_id: 7, role_id: 2 });
  if (reason === 'missing') models.Users.findOne.mockResolvedValue(null);
  expect((await get('?cmeYear=2026', reason === 'ordinary' ? 1 : 2)).status).toBe(reason === 'missing' ? 404 : 403);
  expect(models.CmeCreditAwards.findAll).not.toHaveBeenCalled();
  expect(models.CmeCreditBalances.findAll).not.toHaveBeenCalled();
});

test('admin self access and assigned-organization access are preserved', async () => {
  expect((await get('?cmeYear=2026', 2)).status).toBe(200);
  models.AdminPermissions.findAll.mockResolvedValue([]);
  expect((await get('?cmeYear=2026', 2, 17)).status).toBe(200);
});

test('no token denies access before model queries', async () => {
  expect((await request(app).get('/users/17/transcript')).status).toBe(401);
  expect(models.Users.findOne).not.toHaveBeenCalled();
});

test('query count is bounded for 1000 rows; exactly one annual calculator invocation', async () => {
  models.QuizScores.findAll.mockResolvedValue(Array.from({ length: 1000 }, (_, i) => quiz(i + 1)));
  await detailed();
  expect(models.QuizScores.findAll).toHaveBeenCalledTimes(1);
  expect(models.ExamSessions.findAll).toHaveBeenCalledTimes(1);
  expect(models.CmeCreditAwards.findAll).toHaveBeenCalledTimes(2); // bulk evidence + calculator
  expect(models.CmeCreditBalances.findAll).toHaveBeenCalledTimes(1);
  expect(models.CmeCreditBalances.findOne).toHaveBeenCalledTimes(1);
});

test('sequential requests for different users never reuse ledger data or annual totals', async () => {
  models.CmeCreditAwards.findAll.mockImplementation(async ({ where }) =>
    where.user_id === '17' ? [award(1)] : [award(1, { credits_awarded: 9 })]);
  models.CmeCreditBalances.findOne.mockResolvedValue(null);
  const first = await get('?cmeYear=2026');
  const second = await request(app).get('/users/18/transcript?cmeYear=2026')
    .set('Authorization', `Bearer ${jwt.sign({ id: 5, roleId: 3 }, process.env.SECRET)}`);
  expect(first.body.cme.annualSummary.totalCredits).toBe(5);
  expect(second.body.cme.annualSummary.totalCredits).toBe(9);
  expect(second.body.transcript[0].cme.selectedYearCredits).toBe(9);
  expect(models.CmeCreditAwards.findAll.mock.calls.map(([options]) => options.where.user_id))
    .toEqual(['17', '17', '18', '18']);
});

test('balance-only and award-only years remain available without any completion rows', async () => {
  models.QuizScores.findAll.mockResolvedValue([]);
  balances = [{ year: 2022, opening_credits: 50 }];
  awards = [award(1, { year: 2023, credits_awarded: 7 })];
  const result = await detailed(2022);
  expect(result.transcript).toEqual([]);
  expect(result.cme.availableYears).toEqual([2023, 2022]);
  expect(result.cme.annualSummary.totalCredits).toBe(50);
});

test('stored timestamp never fills missing credited completion snapshot', () => {
  const evidence = rowEvidence(quiz(1), [award(1, { credited_date_taken: null })], 2026);
  expect(evidence.records[0].recordedAt).toBe('2026-06-02T12:00:00Z');
  expect(evidence.records[0].creditedCompletionAt).toBeNull();
  expect(evidence.records[0].creditedScore).toBe(85);
});

test('known metadata with null external display ID preserves original null field', async () => {
  models.QuizScores.findAll.mockResolvedValue([quiz(1, {
    module: { id: 1, module_id: null, name: 'Legacy', credit_type: 'cme' },
  })]);
  expect((await detailed()).transcript[0].displayId).toBeNull();
});

test.each(['1901', '2026', '2155'])('accepts supported boundary or ordinary year %s', year => {
  expect(parseCmeYear(year)).toBe(Number(year));
});
