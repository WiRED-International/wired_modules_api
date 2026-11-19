const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../models', () => ({
  Exams: { findByPk: jest.fn() },
  ExamSessions: { findAll: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
  ExamQuestions: { findAll: jest.fn() },
  ExamTemplateQuestions: { findAll: jest.fn() },
  ExamUserAccess: { findOne: jest.fn(), create: jest.fn() },
  ClassEnrollments: { findAll: jest.fn() },
}));
jest.mock('../services/exams/syncClassExamAccess', () => ({
  syncEnrolledClassesExamAccessForUser: jest.fn(),
}));

const models = require('../models');
const { syncEnrolledClassesExamAccessForUser } = require('../services/exams/syncClassExamAccess');
const app = express();
app.use('/exams', require('../controllers/api/examRoutes/examsRoutes'));
const tokenFor = id => jwt.sign({ id }, process.env.SECRET);
const token = tokenFor(101);
const snapshot = [22, 11].map((id, index) => ({
  id, order: index + 1, question_type: 'single', question_text: 'Afya — 健康 🩺',
  // Simulates MySQL returning object keys in a different order from presentation.
  options: { a: 'First', b: 'Second' }, option_order: ['b', 'a'],
}));
let session;
let exam;
const get = (id = '70', authToken = token) => {
  const req = request(app).get(`/exams/${id}/active-session`);
  return authToken ? req.set('Authorization', `Bearer ${authToken}`) : req;
};

beforeEach(() => {
  jest.clearAllMocks();
  session = {
    id: 500, user_id: 101, exam_id: 70, class_id: 12, attempt_number: 1,
    active: true, submitted_at: null, createdAt: new Date('2025-11-16T04:20:00Z'),
    questions_snapshot: JSON.parse(JSON.stringify(snapshot)),
    answers: [{ correct_answers: ['a'] }], score: 100, internal: 'private',
  };
  exam = {
    id: 70, title: 'Closed exam', available_from: new Date('2025-01-01T00:00:00Z'),
    available_until: new Date('2025-01-02T00:00:00Z'), duration_minutes: 60,
    grading_key: 'private',
  };
  models.ExamSessions.findAll.mockImplementation(async ({ where }) =>
    session.user_id === where.user_id && session.exam_id === where.exam_id &&
    session.active === where.active && session.submitted_at === where.submitted_at ? [session] : []);
  models.Exams.findByPk.mockResolvedValue(exam);
});

afterEach(() => {
  expect(models.ExamSessions.create).not.toHaveBeenCalled();
  expect(models.ExamSessions.update).not.toHaveBeenCalled();
  expect(models.ExamSessions.count).not.toHaveBeenCalled();
  expect(models.ExamUserAccess.findOne).not.toHaveBeenCalled();
  expect(models.ExamUserAccess.create).not.toHaveBeenCalled();
  expect(models.ClassEnrollments.findAll).not.toHaveBeenCalled();
  expect(syncEnrolledClassesExamAccessForUser).not.toHaveBeenCalled();
  expect(models.ExamQuestions.findAll).not.toHaveBeenCalled();
  expect(models.ExamTemplateQuestions.findAll).not.toHaveBeenCalled();
});

test.each([null, 'invalid', jwt.sign({ id: 101 }, process.env.SECRET, { expiresIn: -1 }), tokenFor(undefined)])
('requires a valid JWT with a student ID (%s)', async authToken => {
  const response = await get('70', authToken);
  expect(response.status).toBe(401);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(models.ExamSessions.findAll).not.toHaveBeenCalled();
});

test.each(['0', '-1', '1.5', '70abc', '1e2', '0x46', '070', '2147483648', '9007199254740993', '%2070'])
('strictly rejects invalid exam ID %s', async id => {
  const response = await get(id);
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('INVALID_EXAM_ID');
  expect(models.ExamSessions.findAll).not.toHaveBeenCalled();
});

test('closed exam recovers repeatedly with original timestamps, order, and no side effects', async () => {
  const before = JSON.stringify(session);
  const first = await get();
  const second = await get();
  expect(first.status).toBe(200);
  expect(second.body).toEqual(first.body);
  expect(first.headers['cache-control']).toBe('no-store');
  expect(first.body).toEqual({
    session_id: 500, exam_id: 70, class_id: 12, attempt_number: 1,
    started_at: '2025-11-16T04:20:00.000Z',
    exam: {
      id: 70, title: 'Closed exam', available_from: '2025-01-01T00:00:00.000Z',
      available_until: '2025-01-02T00:00:00.000Z', duration_minutes: 60,
    },
    questions: snapshot,
  });
  expect(JSON.stringify(first.body)).not.toMatch(/correct_answers|grading_key|private|internal/);
  expect(JSON.stringify(session)).toBe(before);
  expect(models.ExamSessions.findAll).toHaveBeenCalledWith({
    where: { exam_id: 70, user_id: 101, active: true, submitted_at: null },
    attributes: ['id', 'exam_id', 'class_id', 'attempt_number', 'createdAt', 'questions_snapshot'],
    limit: 2,
  });
  // Existing /:id metadata handler would call findByPk without this projection.
  expect(models.Exams.findByPk).toHaveBeenCalledWith(70, {
    attributes: ['id', 'title', 'available_from', 'available_until', 'duration_minutes'],
  });
});

test('ownership comes only from JWT, ignoring supplied user/session IDs', async () => {
  const response = await request(app).get('/exams/70/active-session?user_id=101&session_id=500')
    .set('Authorization', `Bearer ${tokenFor(202)}`);
  expect(response.status).toBe(404);
  expect(models.ExamSessions.findAll.mock.calls[0][0].where.user_id).toBe(202);
  expect(models.Exams.findByPk).not.toHaveBeenCalled();
});

test.each(['missing', 'submitted', 'inactive', 'other exam'])('does not recover %s sessions', async state => {
  if (state === 'missing') models.ExamSessions.findAll.mockResolvedValue([]);
  if (state === 'submitted') session.submitted_at = new Date();
  if (state === 'inactive') session.active = false;
  if (state === 'other exam') session.exam_id = 71;
  expect((await get()).status).toBe(404);
});

test('multiple active sessions return stable conflict before inspecting snapshots', async () => {
  models.ExamSessions.findAll.mockResolvedValue([{ id: 500 }, { id: 501 }]);
  const response = await get();
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('MULTIPLE_ACTIVE_SESSIONS');
  expect(response.body).not.toHaveProperty('session_id');
  expect(models.Exams.findByPk).not.toHaveBeenCalled();
});

const malformed = [
  ['NULL', () => null], ['missing', () => undefined], ['empty', () => []],
  ['string JSON', () => JSON.stringify(snapshot)], ['object', () => ({})],
  ['null question', () => [null]],
  ['duplicate question IDs', q => [q[0], { ...q[0], order: 2 }]],
  ['wrong question order', q => [{ ...q[0], order: 2 }]],
  ['missing option order', q => [{ ...q[0], option_order: undefined }]],
  ['duplicate options', q => [{ ...q[0], option_order: ['a', 'a'] }]],
  ['unknown option', q => [{ ...q[0], option_order: ['a', 'x'] }]],
  ['empty options', q => [{ ...q[0], options: {}, option_order: [] }]],
  ['grading fields', q => [{ ...q[0], correct_answers: ['a'], grading_key: 'private' }]],
  ['nested server metadata', q => [{ ...q[0], options: { a: { correct_answers: ['a'] }, b: 'B' } }]],
  ['grading option keys', q => [{ ...q[0], options: { grading_key: 'private' }, option_order: ['grading_key'] }]],
];
test.each(malformed)('rejects unavailable/malformed snapshot: %s', async (_name, makeSnapshot) => {
  session.questions_snapshot = makeSnapshot(session.questions_snapshot);
  const response = await get();
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('ORIGINAL_QUESTIONS_UNAVAILABLE');
  expect(response.body).not.toHaveProperty('questions');
  expect(response.headers['cache-control']).toBe('no-store');
});

test('database failures return a generic error without exposing details', async () => {
  models.ExamSessions.findAll.mockRejectedValue(new Error('secret database details'));
  const response = await get();
  expect(response.status).toBe(500);
  expect(JSON.stringify(response.body)).not.toContain('secret');
});

test('missing exam metadata returns 404 without reconstructing questions', async () => {
  models.Exams.findByPk.mockResolvedValue(null);
  expect((await get()).status).toBe(404);
});
