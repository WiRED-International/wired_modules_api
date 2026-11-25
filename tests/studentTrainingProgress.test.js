const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');

jest.mock('../config/connection', () => ({ transaction: jest.fn() }));
jest.mock('../services/exams/syncClassExamAccess', () => ({ grantClassExamsToUser: jest.fn() }));
jest.mock('../models', () => ({
  Users: { findByPk: jest.fn() },
  Programs: { findOne: jest.fn() },
  Modules: {}, Classes: {}, Specializations: {}, ClassEnrollmentSpecializations: {},
  ClassEnrollments: { findOne: jest.fn(), create: jest.fn() },
  QuizScores: { findAll: jest.fn(), create: jest.fn() },
}));
const { Users, Programs, ClassEnrollments, QuizScores } = require('../models');
const app = express();
app.use(express.json());
app.use('/api/classes', require('../controllers/api/classRoutes/studentClassRoutes'));
const token = jwt.sign({ id: 7, roleId: 1 }, process.env.SECRET);
const get = (type, authToken = token, query = '') => {
  const req = request(app).get(`/api/classes/progress/${type}${query}`);
  if (authToken) req.set('Authorization', `Bearer ${authToken}`);
  return req;
};
const record = data => ({ ...data, toJSON: () => ({ ...data }) });
const modules = () => [
  record({ id: 12, module_id: 'external-12', name: '2. Quiz', has_quiz: '1' }),
  record({ id: 11, module_id: 'external-11', name: '1. No quiz', has_quiz: '0' }),
];
let program, enrollment;
beforeEach(() => {
  jest.resetAllMocks();
  program = { id: 20, name: 'Training', description: 'Curriculum', modules: modules() };
  enrollment = { class: { id: 30, name: 'Class' }, specialization_selection: {
    specialization: { id: 40, name: 'Selected', modules: modules() },
  } };
  Users.findByPk.mockResolvedValue({ id: 7, organization_id: 1 });
  Programs.findOne.mockImplementation(async ({ where }) => ({ ...program, training_type: where.training_type }));
  ClassEnrollments.findOne.mockImplementation(async () => enrollment);
  QuizScores.findAll.mockResolvedValue([]);
});
afterEach(() => {
  expect(ClassEnrollments.create).not.toHaveBeenCalled();
  expect(QuizScores.create).not.toHaveBeenCalled();
});

describe.each(['basic', 'act'])('%s personal curriculum', type => {
  test.each([true, false])('returns curriculum and empty scores with enrolled=%s', async enrolled => {
    enrollment = enrolled ? enrollment : null;
    const response = await get(type);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      program: { id: 20, name: 'Training', description: 'Curriculum', training_type: type },
      modules: [
        { id: 11, module_id: 'external-11', name: '1. No quiz', has_quiz: false },
        { id: 12, module_id: 'external-12', name: '2. Quiz', has_quiz: true },
      ], quizScores: [],
    });
    expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
    expect(Programs.findOne.mock.calls[0][0].where).toEqual({ training_type: type, active: true });
  });
  test.each([[], null, undefined])('returns empty arrays for absent curriculum %j', async value => {
    program.modules = value;
    const response = await get(type);
    expect(response.status).toBe(200);
    expect(response.body.modules).toEqual([]);
    expect(response.body.quizScores).toEqual([]);
    expect(QuizScores.findAll).not.toHaveBeenCalled();
  });
  test('returns existing personal scores without enrollment', async () => {
    enrollment = null;
    QuizScores.findAll.mockResolvedValue([record({ id: 50, user_id: 7, module_id: 12, score: '85.5', date_taken: '2026-11-01' })]);
    const response = await get(type);
    expect(response.status).toBe(200);
    expect(response.body.quizScores).toEqual([{ id: 50, user_id: 7, module_id: 12, score: 85.5, date_taken: '2026-11-01' }]);
  });
});

describe('specialization personal progress', () => {
  test.each([null, { class: { id: 30 } }, { specialization_selection: null }, { specialization_selection: { specialization: null } }])(
    'returns the exact compatible empty state for %j', async value => {
      enrollment = value;
      const response = await get('specialization');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ specialization: {}, modules: [], quizScores: [] });
      expect(QuizScores.findAll).not.toHaveBeenCalled();
    }
  );
  test('selected specialization with no scores preserves metadata and curriculum', async () => {
    const response = await get('specialization');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      program: { id: 20, training_type: 'specialization', description: 'Curriculum' },
      class: { id: 30, name: 'Class' }, specialization: { id: 40, name: 'Selected' }, quizScores: [],
    });
    expect(response.body.modules.map(m => [m.id, m.has_quiz])).toEqual([[11, false], [12, true]]);
  });
  test('selected specialization without modules returns non-null arrays', async () => {
    enrollment.specialization_selection.specialization.modules = null;
    const response = await get('specialization');
    expect(response.status).toBe(200);
    expect(response.body.specialization).toEqual({ id: 40, name: 'Selected' });
    expect(response.body.modules).toEqual([]);
    expect(response.body.quizScores).toEqual([]);
    expect(QuizScores.findAll).not.toHaveBeenCalled();
  });
});

describe.each(['basic', 'act', 'specialization'])('%s authentication and response contract', type => {
  test.each([null, 'invalid', jwt.sign({ id: 7 }, 'wrong-secret'), jwt.sign({ id: 7 }, process.env.SECRET, { expiresIn: -1 })])(
    'rejects missing, invalid or expired credentials', async authToken => {
      expect((await get(type, authToken)).status).toBe(401);
      expect(Users.findByPk).not.toHaveBeenCalled();
      expect(QuizScores.findAll).not.toHaveBeenCalled();
    }
  );
  test('uses JWT identity and curriculum IDs despite caller-supplied IDs', async () => {
    QuizScores.findAll.mockImplementation(async ({ where }) => {
      expect(where).toEqual({ user_id: 7, module_id: { [Op.in]: [12] } });
      // Simulate database filtering over multiple users and modules.
      return [
        { id: 1, user_id: 7, module_id: 12, score: '0' },
        { id: 2, user_id: 999, module_id: 12, score: 100 },
        { id: 3, user_id: 7, module_id: 999, score: 100 },
      ].filter(s => s.user_id === where.user_id && where.module_id[Op.in].includes(s.module_id));
    });
    const response = await get(type, token, '?user_id=999&userId=999&class_id=999&specialization_id=999');
    expect(response.status).toBe(200);
    expect(Users.findByPk).toHaveBeenCalledWith(7, expect.any(Object));
    expect(response.body.quizScores).toEqual([{ id: 1, user_id: 7, module_id: 12, score: 0 }]);
    if (type === 'specialization') {
      const query = ClassEnrollments.findOne.mock.calls[0][0];
      expect(query.where).toEqual({ user_id: 7 });
      expect(query.include[0]).toMatchObject({ required: true, where: { program_id: 20 } });
    }
  });
  test('preserves valid progress with JSON booleans and numeric scores', async () => {
    QuizScores.findAll.mockResolvedValue([record({ id: 50, module_id: 12, user_id: 7, score: '92.25' })]);
    const response = await get(type);
    expect(response.status).toBe(200);
    expect(response.body.modules.every(m => typeof m.has_quiz === 'boolean')).toBe(true);
    expect(response.body.quizScores[0].score).toBe(92.25);
    // Mirror Flutter's typed response requirements and matching IDs.
    expect(Array.isArray(response.body.modules)).toBe(true);
    expect(Array.isArray(response.body.quizScores)).toBe(true);
    expect(response.body.modules.find(m => m.id === response.body.quizScores[0].module_id).has_quiz).toBe(true);
    if (type === 'specialization') expect(response.body.specialization).toEqual({ id: 40, name: 'Selected' });
  });
  test('preserves user-not-found behavior', async () => {
    Users.findByPk.mockResolvedValue(null);
    expect((await get(type)).status).toBe(404);
    expect(QuizScores.findAll).not.toHaveBeenCalled();
  });
  test('preserves program-not-found behavior', async () => {
    Programs.findOne.mockResolvedValue(null);
    expect((await get(type)).status).toBe(404);
  });
});
