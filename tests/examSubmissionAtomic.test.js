const express = require('express');
const request = require('supertest');
jest.mock('../models', () => ({ ExamSessions: {
  findByPk: jest.fn(), create: jest.fn(), getTableName: () => 'exam_sessions',
  sequelize: { transaction: jest.fn() },
} }));
jest.mock('../middleware/auth', () => (req, res, next) => {
  req.user = { id: Number(req.headers['x-test-user'] || 101) }; next();
});
jest.mock('../utils/examUtils', () => ({ calculateScore: jest.fn() }));
jest.mock('../services/credentials/issueCredential', () => jest.fn());
const { ExamSessions } = require('../models');
const { calculateScore } = require('../utils/examUtils');
const issueCredential = require('../services/credentials/issueCredential');
const app = express();
app.use(express.json());
app.use('/exam-sessions', require('../controllers/api/examRoutes/examSessionsRoutes'));
const answers = key => [{ question_id: 1, selected_option_ids: [key] }];
const submit = (key = 'a', user = 101, extra = {}) => request(app).put('/exam-sessions/500/submit')
  .set('x-test-user', String(user)).send({ answers: answers(key), ...extra });
let stored, events, update, failUpdate, failCommit, tail, beforeCommit;
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

beforeEach(() => {
  jest.resetAllMocks();
  stored = { id: 500, user_id: 101, exam_id: 7, class_id: 12,
    answers: null, score: null, submitted_at: null, active: true };
  events = []; failUpdate = false; failCommit = false; tail = Promise.resolve(); beforeCommit = null;
  update = jest.fn(async (values, { transaction }) => {
    transaction.pending = { ...transaction.pending, ...values };
    if (failUpdate) throw new Error('update failure');
  });
  // A serialized persistence model tests handler sequencing; real InnoDB is
  // exercised separately by examSubmissionConcurrency.integration.cjs.
  ExamSessions.sequelize.transaction.mockImplementation(async callback => {
    const previous = tail;
    const released = gate(); tail = released.promise;
    await previous;
    const transaction = { LOCK: { UPDATE: 'UPDATE' }, pending: stored && { ...stored } };
    try {
      const result = await callback(transaction);
      if (beforeCommit) await beforeCommit();
      if (failCommit) throw new Error('commit failure');
      stored = transaction.pending;
      events.push('commit');
      return result;
    } catch (error) { events.push('rollback'); throw error; }
    finally { released.resolve(); }
  });
  ExamSessions.findByPk.mockImplementation(async (id, options) => {
    if (!options) return stored && { ...stored };
    expect(options.lock).toBe(options.transaction.LOCK.UPDATE);
    return options.transaction.pending && { ...options.transaction.pending, update };
  });
  calculateScore.mockImplementation(async (_answers, _exam, { transaction }) => {
    expect(transaction).toBeDefined(); events.push('grade');
    return { score: 100, correctCount: 1, total: 1 };
  });
  issueCredential.mockImplementation(async () => { expect(events.at(-1)).toBe('commit'); events.push('issue'); });
});

test('competing answers grade once; lost-ack retry cannot overwrite the winner', async () => {
  const entered = gate(), release = gate();
  calculateScore.mockImplementation(async () => {
    entered.resolve(); await release.promise;
    return { score: 100, correctCount: 1, total: 1 };
  });
  const first = submit('a').then(response => response);
  await entered.promise;
  const second = submit('b').then(response => response);
  release.resolve();
  const [winner, loser] = await Promise.all([first, second]);
  expect(winner.status).toBe(200);
  expect(loser.status).toBe(400);
  expect(loser.body).toEqual({ message: 'Exam already submitted' });
  expect(stored).toMatchObject({ answers: answers('a'), score: 100, active: false, submitted_at: expect.any(Date) });
  const accepted = { ...stored };
  expect((await submit('b')).status).toBe(400);
  expect(stored).toEqual(accepted);
  expect(calculateScore).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(1);
  expect(issueCredential).toHaveBeenCalledTimes(1);
});

test.each(['grading', 'update', 'commit'])('%s failure rolls back and allows a fresh retry', async failure => {
  const before = { ...stored };
  if (failure === 'grading') calculateScore.mockRejectedValueOnce(Object.assign(new Error('grading'), { code: 'EXAM_GRADING_FAILED' }));
  failUpdate = failure === 'update'; failCommit = failure === 'commit';
  expect((await submit()).status).toBe(500);
  expect(stored).toEqual(before);
  expect(events).toContain('rollback');
  expect(issueCredential).not.toHaveBeenCalled();
  failUpdate = false; failCommit = false;
  expect((await submit()).status).toBe(200);
  expect(issueCredential).toHaveBeenCalledTimes(1);
});

test('ownership precedes duplicate handling', async () => {
  stored.submitted_at = new Date();
  expect((await submit('a', 202)).status).toBe(403);
  expect(calculateScore).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(issueCredential).not.toHaveBeenCalled();
});

test('invalid answers do not finalize', async () => {
  expect((await submit('a', 101, { answers: [] })).status).toBe(400);
  expect(calculateScore).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('production missing session returns the existing 404', async () => {
  stored = null;
  expect((await submit()).body).toEqual({ message: 'Session not found' });
  expect(ExamSessions.create).not.toHaveBeenCalled();
});

test('issuance failure after commit leaves the accepted exam intact', async () => {
  issueCredential.mockRejectedValue(new Error('temporary issuance failure'));
  expect((await submit()).status).toBe(200);
  expect(stored.active).toBe(false);
  expect(events).not.toContain('rollback');
});

test('no issuance or success acknowledgment while commit is pending', async () => {
  const pending = gate(), release = gate();
  beforeCommit = async () => { pending.resolve(); await release.promise; };
  let acknowledged = false;
  const response = submit().then(result => { acknowledged = true; return result; });
  await pending.promise;
  expect(issueCredential).not.toHaveBeenCalled();
  expect(acknowledged).toBe(false);
  expect(stored.submitted_at).toBeNull();
  release.resolve();
  expect((await response).status).toBe(200);
  expect(events).toEqual(['grade', 'commit', 'issue']);
});

test.each([false, true])('nonproduction missing-session fallback is preserved (new ID=%s)', async newId => {
  stored = null;
  if (newId) ExamSessions.create.mockRejectedValueOnce(new Error('same ID unavailable'));
  ExamSessions.create.mockImplementation(async values => {
    stored = { ...values, id: values.id || 701 };
    return { ...stored };
  });
  const response = await submit('a', 101, { exam_id: 7 });
  expect(response.status).toBe(200);
  expect(response.body.resolved_session_id).toBe(newId ? 701 : 500);
  expect(ExamSessions.create).toHaveBeenCalledTimes(newId ? 2 : 1);
  expect(ExamSessions.create.mock.calls.every(call => call.length === 1)).toBe(true);
  expect(ExamSessions.findByPk).toHaveBeenLastCalledWith(newId ? 701 : 500, expect.objectContaining({ lock: 'UPDATE' }));
});
