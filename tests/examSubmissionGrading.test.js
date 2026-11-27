const express = require('express');
const request = require('supertest');

jest.mock('../models', () => ({
  ExamTemplates: { findByPk: jest.fn() },
  ExamSessions: { findByPk: jest.fn(), getTableName: () => 'exam_sessions',
    sequelize: { transaction: jest.fn() } },
}));
jest.mock('../models/examModels/exams', () => ({ findByPk: jest.fn() }));
jest.mock('../models/examModels/examQuestions', () => ({ findAll: jest.fn() }));
jest.mock('../models/examModels/examTemplateQuestions', () => ({ findAll: jest.fn() }));
jest.mock('../middleware/auth', () => (req, res, next) => { req.user = { id: 101 }; next(); });
jest.mock('../services/credentials/issueCredential', () => jest.fn());

const { ExamSessions } = require('../models');
const Exams = require('../models/examModels/exams');
const Questions = require('../models/examModels/examQuestions');
const issueCredential = require('../services/credentials/issueCredential');
const app = express();
app.use(express.json());
app.use('/exam-sessions', require('../controllers/api/examRoutes/examSessionsRoutes'));
const answers = [{ question_id: 1, selected_option_ids: ['b'] }];
const submit = () => request(app).put('/exam-sessions/500/submit').send({ answers });
let session;
const transaction = { LOCK: { UPDATE: 'UPDATE' } };

beforeEach(() => {
  jest.resetAllMocks();
  ExamSessions.sequelize.transaction.mockImplementation(callback => callback(transaction));
  session = { id: 500, user_id: 101, exam_id: 7, class_id: 12,
    answers: null, score: null, submitted_at: null, active: true, update: jest.fn() };
  ExamSessions.findByPk.mockResolvedValue(session);
  Exams.findByPk.mockResolvedValue({ exam_template_id: null });
  Questions.findAll.mockResolvedValue([{
    id: 1, options: { a: 'First', b: 'Second' }, correct_answers: ['a'], toJSON: () => ({}),
  }]);
});

test.each(['missing exam', 'no questions', 'query failure', 'invalid key', 'unexpected exception'])
('grading failure (%s) does not finalize the existing session', async failure => {
  if (failure === 'missing exam') Exams.findByPk.mockResolvedValue(null);
  if (failure === 'no questions') Questions.findAll.mockResolvedValue([]);
  if (failure === 'query failure') Questions.findAll.mockRejectedValue(new Error('private database details'));
  if (failure === 'invalid key') Questions.findAll.mockResolvedValue([{ id: 1, correct_answers: [] }]);
  if (failure === 'unexpected exception') Questions.findAll.mockResolvedValue([null]);
  const before = { ...session };
  const response = await submit();
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ code: 'EXAM_GRADING_FAILED', message: 'Exam grading failed' });
  expect(session.update).not.toHaveBeenCalled();
  expect(session).toEqual(before);
  expect(issueCredential).not.toHaveBeenCalled();
});

test('legitimate zero still persists and acknowledges the existing contract', async () => {
  const response = await submit();
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ message: 'Exam submitted successfully', score: '0.00',
    correct_answers: 0, total_questions: 1, resolved_session_id: 500 });
  expect(session.update).toHaveBeenCalledWith({ answers, score: 0, submitted_at: expect.any(Date), active: false }, { transaction });
  expect(issueCredential).not.toHaveBeenCalled();
});

test('duplicate submission response stays unchanged and bypasses grading', async () => {
  session.submitted_at = new Date();
  const response = await submit();
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ message: 'Exam already submitted' });
  expect(Exams.findByPk).not.toHaveBeenCalled();
  expect(session.update).not.toHaveBeenCalled();
});


test('existing archived-template exam completes with its original answers and score', async () => {
  const { ExamTemplates } = require('../models');
  const TemplateQuestions = require('../models/examModels/examTemplateQuestions');
  ExamTemplates.findByPk.mockResolvedValue({ id: 9, is_archived: true });
  Exams.findByPk.mockResolvedValue({ id: 7, exam_template_id: 9 });
  TemplateQuestions.findAll.mockResolvedValue([{
    id: 1, options: { a: 'First', b: 'Second' }, correct_answers: ['b'], toJSON: () => ({}),
  }]);
  const response = await submit();
  expect(response.status).toBe(200);
  expect(response.body.score).toBe('100.00');
  expect(session.update).toHaveBeenCalledWith({ answers, score: 100,
    submitted_at: expect.any(Date), active: false }, { transaction });
  expect(TemplateQuestions.findAll).toHaveBeenCalledWith(expect.objectContaining({
    where: { exam_template_id: 9 }, transaction,
  }));
  expect(ExamTemplates.findByPk).not.toHaveBeenCalled();
});
