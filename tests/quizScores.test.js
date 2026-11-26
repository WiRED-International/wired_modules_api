const jwt = require('jsonwebtoken');

// Mock FIRST before any imports!
jest.mock('../config/connection', () => {
  // app.js also imports models directly outside the mocked model registry.
  // Supply model metadata support without constructing the configured DB client.
  const Sequelize = require('sequelize');
  const connection = new Sequelize('regression_unused', 'unused', 'unused', {
    dialect: 'mysql', logging: false,
  });
  connection.transaction = jest.fn();
  return connection;
});
jest.mock('../services/email', () => ({ sendCme50AchievedEmail: jest.fn() }));
jest.mock('../services/credentials/issueCredential', () => jest.fn());
jest.mock('../models', () => ({
  QuizScores: {
    findAll: jest.fn(),
    findOne: jest.fn(),
    findByPk: jest.fn(),
    create: jest.fn(),
    destroy: jest.fn(),
  },
  Modules: {
    findOne: jest.fn(),
  },
  ClassEnrollments: { findOne: jest.fn(), findAll: jest.fn() },
  Classes: {},
}));

const request = require('supertest');
const { QuizScores, Modules, ClassEnrollments } = require('../models');
const sequelize = require('../config/connection');
const issueCredential = require('../services/credentials/issueCredential');
const app = require('../app');

const SECRET = process.env.SECRET;
const USER_ROLE_ID = 1;
const ADMIN_ROLE_ID = 2;
const SUPER_ADMIN_ROLE_ID = 3;

const userToken = jwt.sign({ id: 1, roleId: USER_ROLE_ID }, SECRET);
const adminToken = jwt.sign({ id: 2, roleId: ADMIN_ROLE_ID }, SECRET);
const superAdminToken = jwt.sign({ id: 3, roleId: SUPER_ADMIN_ROLE_ID }, SECRET);

describe('Quiz Scores API', () => {
  let module, transaction;

  beforeEach(() => {
    jest.resetAllMocks();
    transaction = { LOCK: { UPDATE: 'UPDATE' } };
    sequelize.transaction.mockImplementation(async work => work(transaction));
    module = { id: 42, module_id: '1234', name: 'Basic module', credit_type: 'none',
      is_archived: false, getPrograms: jest.fn().mockResolvedValue([
        { id: 10, name: 'Basic', training_type: 'basic' },
      ]) };
    Modules.findOne.mockResolvedValue(module);
    ClassEnrollments.findOne.mockResolvedValue({ id: 20, class_id: 30 });
    ClassEnrollments.findAll.mockResolvedValue([{ class_id: 30 }]);
    QuizScores.findOne.mockResolvedValue(null);
    QuizScores.create.mockImplementation(async values => ({ id: 100, ...values }));
  });

  const submit = token => request(app).post('/quiz-scores/')
    .set('Authorization', `Bearer ${token}`)
    .send({ module_id: '1234', user_id: 999, score: 90, date_taken: '2026-11-01T12:00:00Z' });

  test.each([
    ['User', userToken, 1], ['Admin', adminToken, 2], ['Super Admin', superAdminToken, 3],
  ])('%s can submit their own quiz score when enrolled', async (_role, token, userId) => {
    const res = await submit(token);
    expect(res.statusCode).toBe(201);
    expect(res.body.quizScore).toMatchObject({ id: 100, user_id: userId, module_id: 42, score: 90 });
    expect(Modules.findOne).toHaveBeenCalledWith({ where: { module_id: '1234' } });
    expect(ClassEnrollments.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { user_id: userId },
      include: [expect.objectContaining({ required: true, where: { program_id: 10 } })],
    }));
    expect(QuizScores.findOne).toHaveBeenCalledWith({
      where: { user_id: userId, module_id: 42 }, transaction, lock: transaction.LOCK.UPDATE,
    });
    expect(QuizScores.create).toHaveBeenCalledWith({ user_id: userId, module_id: 42, score: 90,
      date_taken: new Date('2026-11-01T12:00:00Z') }, { transaction });
    expect(issueCredential).toHaveBeenCalledWith({ userId, classId: 30 });
  });

  test('Admin can fetch all quiz scores', async () => {
    QuizScores.findAll.mockResolvedValueOnce([]);
    const res = await request(app)
      .get('/quiz-scores/')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('Admin can delete a quiz score', async () => {
    QuizScores.findByPk.mockResolvedValueOnce({
      destroy: jest.fn().mockResolvedValue(true),
    });

    const res = await request(app)
      .delete('/quiz-scores/1')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Quiz Score deleted successfully');
  });

  test('submission requires authentication before module lookup or score writes', async () => {
    const res = await request(app).post('/quiz-scores').send({ module_id: '1234', score: 90 });
    expect(res.statusCode).toBe(401);
    expect(Modules.findOne).not.toHaveBeenCalled();
    expect(sequelize.transaction).not.toHaveBeenCalled();
    expect(issueCredential).not.toHaveBeenCalled();
  });

  test.each([
    ['missing module', 404, () => Modules.findOne.mockResolvedValueOnce(null)],
    ['archived module', 403, () => { module.is_archived = true; }],
    ['missing class enrollment', 403, () => ClassEnrollments.findOne.mockResolvedValueOnce(null)],
  ])('rejects %s before score writes or credential checks', async (_reason, status, configure) => {
    configure();
    expect((await submit(userToken)).statusCode).toBe(status);
    expect(sequelize.transaction).not.toHaveBeenCalled();
    expect(QuizScores.create).not.toHaveBeenCalled();
    expect(issueCredential).not.toHaveBeenCalled();
  });

  test('a lower retake preserves the best score and its completion date', async () => {
    const update = jest.fn();
    const best = { id: 100, user_id: 1, module_id: 42, score: 95,
      date_taken: '2026-10-01T12:00:00.000Z', update };
    QuizScores.findOne.mockResolvedValueOnce(best);
    const res = await submit(userToken);
    expect(res.statusCode).toBe(200);
    expect(res.body.quizScore).toMatchObject({ score: 95, date_taken: best.date_taken });
    expect(update).not.toHaveBeenCalled();
    expect(QuizScores.create).not.toHaveBeenCalled();
    expect(issueCredential).toHaveBeenCalledWith({ userId: 1, classId: 30 });
  });

  test.each(['put', 'delete'])('User cannot %s an existing score through admin endpoints', async method => {
    const res = await request(app)[method]('/quiz-scores/100')
      .set('Authorization', `Bearer ${userToken}`).send({ score: 100 });
    expect(res.statusCode).toBe(403);
    expect(QuizScores.findByPk).not.toHaveBeenCalled();
  });
});
