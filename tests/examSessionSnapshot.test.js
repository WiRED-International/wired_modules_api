const express = require('express');
const request = require('supertest');

jest.mock('../models', () => ({
  Users: { findByPk: jest.fn() },
  ExamTemplates: { findByPk: jest.fn() },
  Exams: { findByPk: jest.fn() },
  ExamQuestions: { findAll: jest.fn() },
  ExamTemplateQuestions: { findAll: jest.fn() },
  ExamSessions: { findOne: jest.fn(), count: jest.fn(), create: jest.fn(),
    sequelize: { transaction: jest.fn() } },
  ExamUserAccess: { findOne: jest.fn() },
  ClassEnrollments: { findAll: jest.fn() },
}));
jest.mock('../middleware/auth', () => (req, res, next) => {
  req.user = { id: 101 };
  next();
});
jest.mock('../services/exams/syncClassExamAccess', () => ({
  syncEnrolledClassesExamAccessForUser: jest.fn().mockResolvedValue(0),
}));

const models = require('../models');
const { shuffleExamQuestions } = require('../utils/examUtils');
const { isValidLearnerQuestionSnapshot } = require('../utils/learnerQuestionSnapshot');
const app = express();
app.use('/exams', require('../controllers/api/examRoutes/examsRoutes'));

const questions = [11, 22, 33].map(id => ({
  id,
  question_type: 'single',
  question_text: `Question ${id}`,
  options: { a: 'First', b: 'Second', c: 'Third' },
  correct_answers: ['a'],
  grading_key: 'private',
}));

describe('Learner question snapshot', () => {
  let exam;
  beforeEach(() => {
    jest.clearAllMocks();
    models.Users.findByPk.mockResolvedValue({ id: 101 });
    models.ExamSessions.sequelize.transaction.mockImplementation(async callback =>
      callback({ LOCK: { UPDATE: 'UPDATE' } }));
    exam = {
      id: 70,
      title: 'Practice exam',
      available_from: new Date(Date.now() - 60000),
      available_until: new Date(Date.now() + 60000),
      duration_minutes: 60,
      exam_template_id: null,
      getClasses: jest.fn().mockResolvedValue([]),
    };
    models.Exams.findByPk.mockResolvedValue(exam);
    models.ExamQuestions.findAll.mockResolvedValue(questions);
    models.ExamTemplateQuestions.findAll.mockResolvedValue(questions);
    models.ExamUserAccess.findOne.mockResolvedValue({ max_attempts: 3 });
    models.ClassEnrollments.findAll.mockResolvedValue([{ class_id: 12 }]);
    models.ExamSessions.findOne.mockResolvedValue(null);
    models.ExamSessions.count.mockResolvedValue(1);
    models.ExamSessions.create.mockImplementation(async values => ({
      id: 500,
      ...JSON.parse(JSON.stringify(values)),
    }));
  });

  test('scheduled exam still starts after its template is archived', async () => {
    exam.exam_template_id = 9;
    models.ExamTemplates.findByPk.mockResolvedValue({ id: 9, is_archived: true });
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(201);
    expect(models.ExamSessions.create).toHaveBeenCalledWith(expect.objectContaining({
      exam_id: 70, active: true, questions_snapshot: expect.any(Array),
    }), { transaction: expect.any(Object) });
    expect(models.ExamTemplateQuestions.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { exam_template_id: 9 },
    }));
    expect(models.ExamTemplates.findByPk).not.toHaveBeenCalled();
    expect(exam.exam_template_id).toBe(9);
  });

  afterEach(() => jest.restoreAllMocks());

  test('shuffle preserves IDs and explicit presentation order using a learner-only allowlist', () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const { shuffledQuestions } = shuffleExamQuestions(questions, true);
    expect(shuffledQuestions.map(q => q.id)).toEqual([33, 22, 11]);
    shuffledQuestions.forEach((q, index) => {
      expect(Object.keys(q).sort()).toEqual([
        'id', 'order', 'question_type', 'question_text', 'options', 'option_order',
      ].sort());
      expect(q.order).toBe(index + 1);
      expect(q.option_order).toEqual(['c', 'b', 'a']);
      expect(q.option_order).toEqual(Object.keys(q.options));
      expect(q.options).toEqual(questions[0].options);
    });
    expect(questions[0].options).toEqual({ a: 'First', b: 'Second', c: 'Third' });
  });

  test.each([false, true])('persists and returns the same safe payload (template=%s)', async template => {
    if (template) exam.exam_template_id = 9;
    exam.getClasses.mockResolvedValue([{ id: 12 }]);
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(201);
    expect(models.ExamSessions.create).toHaveBeenCalledTimes(1);
    const inserted = models.ExamSessions.create.mock.calls[0][0];
    expect(isValidLearnerQuestionSnapshot(inserted.questions_snapshot)).toBe(true);
    expect(inserted).toEqual({
      user_id: 101,
      exam_id: 70,
      class_id: 12,
      attempt_number: 2,
      created_at: expect.any(Date),
      active: true,
      questions_snapshot: response.body.questions,
    });
    expect(models.ExamSessions.count).toHaveBeenCalledWith({
      where: { user_id: 101, exam_id: 70 }, transaction: expect.any(Object),
    });
    const transaction = models.ExamSessions.create.mock.calls[0][1].transaction;
    expect(models.Users.findByPk).toHaveBeenCalledWith(101, {
      attributes: ['id'], transaction, lock: 'UPDATE',
    });
    expect(response.body).toEqual({
      session_id: 500,
      exam: {
        id: 70, title: exam.title,
        available_from: exam.available_from.toISOString(),
        available_until: exam.available_until.toISOString(),
        duration_minutes: 60,
      },
      questions: inserted.questions_snapshot,
    });
    response.body.questions.forEach((q, index) => {
      const original = questions.find(question => question.id === q.id);
      expect(q.question_text).toBe(original.question_text);
      expect(q.question_type).toBe(original.question_type);
      expect(q.options).toEqual(original.options);
      expect(q.order).toBe(index + 1);
      expect(q.option_order).toEqual(Object.keys(q.options));
      expect(q).not.toHaveProperty('correct_answers');
      expect(q).not.toHaveProperty('grading_key');
    });
    expect(template ? models.ExamTemplateQuestions.findAll : models.ExamQuestions.findAll)
      .toHaveBeenCalledTimes(1);
  });

  test.each([false, true].flatMap(template => [
    ['empty options', {}],
    ['numeric option value', { a: 1 }],
    ['null option value', { a: null }],
    ['nested option value', { a: { text: 'First' } }],
    ...['correct_answer', 'correct_answers', 'grading_key', 'answer_key', 'is_correct', 'server_metadata']
      .map(key => [`reserved option key ${key}`, { a: 'First', [key]: 'private' }]),
  ].map(([label, options]) => [template, label, options])))
  ('rejects %s template / %s without consuming an attempt, then allows a corrected retry', async (template, _label, options) => {
    if (template) exam.exam_template_id = 9;
    const source = template ? models.ExamTemplateQuestions : models.ExamQuestions;
    source.findAll.mockResolvedValueOnce([{ ...questions[0], options }]);
    const rejected = await request(app).post('/exams/70/start-session');
    expect(rejected.status).toBe(409);
    expect(rejected.body).toEqual({
      code: 'INVALID_QUESTION_SNAPSHOT',
      message: 'Exam questions are invalid; no exam session was created.',
    });
    expect(models.ExamSessions.create).not.toHaveBeenCalled();

    // The same stored attempt count must yield the same next attempt number.
    const retry = await request(app).post('/exams/70/start-session');
    expect(retry.status).toBe(201);
    expect(models.ExamSessions.create).toHaveBeenCalledTimes(1);
    expect(models.ExamSessions.create.mock.calls[0][0].attempt_number).toBe(2);
    expect(isValidLearnerQuestionSnapshot(retry.body.questions)).toBe(true);
  });

  test('response reads the saved instance payload', async () => {
    const savedPayload = shuffleExamQuestions(questions, true).shuffledQuestions;
    models.ExamSessions.create.mockResolvedValue({ id: 500, questions_snapshot: savedPayload });
    const response = await request(app).post('/exams/70/start-session');
    expect(response.body.questions).toEqual(savedPayload);
  });

  test('existing historical active session is rejected without backfill or another attempt', async () => {
    models.ExamSessions.findOne.mockResolvedValue({ id: 400, questions_snapshot: null });
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(403);
    expect(response.body.session_id).toBe(400);
    expect(models.ExamSessions.count).not.toHaveBeenCalled();
    expect(models.ExamSessions.create).not.toHaveBeenCalled();
  });

  test('access is rechecked after taking the student lock', async () => {
    models.ExamUserAccess.findOne.mockResolvedValueOnce({ max_attempts: 3 }).mockResolvedValueOnce(null);
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(403);
    expect(response.body.message).toBe('Access not granted for this exam');
    expect(models.Users.findByPk).toHaveBeenCalledTimes(1);
    expect(models.ExamSessions.findOne).not.toHaveBeenCalled();
    expect(models.ExamSessions.create).not.toHaveBeenCalled();
  });

  test('transaction failure returns the existing 500 contract, never a success response', async () => {
    models.ExamSessions.sequelize.transaction.mockRejectedValueOnce(new Error('Transaction failed'));
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Failed to start exam session');
    expect(response.body).not.toHaveProperty('session_id');
    expect(models.ExamSessions.create).not.toHaveBeenCalled();
  });

  test.each(['closed', 'future', 'no access', 'not enrolled', 'ambiguous class', 'attempt limit'])
  ('preserves start rejection: %s', async reason => {
    let status = 403;
    if (reason === 'closed') exam.available_until = new Date(Date.now() - 1000);
    if (reason === 'future') exam.available_from = new Date(Date.now() + 10000);
    if (reason === 'no access') models.ExamUserAccess.findOne.mockResolvedValue(null);
    if (reason === 'not enrolled' || reason === 'ambiguous class') {
      exam.getClasses.mockResolvedValue([{ id: 12 }, { id: 13 }]);
      models.ClassEnrollments.findAll.mockResolvedValue(
        reason === 'not enrolled' ? [] : [{ class_id: 12 }, { class_id: 13 }]
      );
      if (reason === 'ambiguous class') status = 409;
    }
    if (reason === 'attempt limit') models.ExamSessions.count.mockResolvedValue(3);
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(status);
    expect(models.ExamSessions.create).not.toHaveBeenCalled();
  });

  test('unlimited attempts and exams without classes retain their behavior', async () => {
    models.ExamUserAccess.findOne.mockResolvedValue({ max_attempts: null });
    models.ExamSessions.count.mockResolvedValue(20);
    const response = await request(app).post('/exams/70/start-session');
    expect(response.status).toBe(201);
    expect(models.ExamSessions.create.mock.calls[0][0]).toMatchObject({
      class_id: null, attempt_number: 21,
    });
  });
});

describe('Question snapshot migration', () => {
  test('adds only a nullable JSON column and reverses by removing it', async () => {
    const migration = require('../migrations/20261116000000-add-questions-snapshot-to-exam-sessions');
    const queryInterface = { addColumn: jest.fn(), removeColumn: jest.fn() };
    await migration.up(queryInterface, { JSON: 'JSON' });
    expect(queryInterface.addColumn).toHaveBeenCalledWith('exam_sessions', 'questions_snapshot', {
      type: 'JSON', allowNull: true,
    });
    await migration.down(queryInterface);
    expect(queryInterface.removeColumn).toHaveBeenCalledWith('exam_sessions', 'questions_snapshot');
  });
});
