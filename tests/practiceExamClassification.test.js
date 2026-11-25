const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const Sequelize = require('sequelize');
jest.mock('../models', () => ({
  ExamTemplates: { create: jest.fn(), findByPk: jest.fn() },
  ExamSessions: { findOne: jest.fn() },
  Exams: { findAll: jest.fn() },
  Classes: { findByPk: jest.fn() },
  Programs: { findByPk: jest.fn() },
  ClassEnrollments: { findAll: jest.fn(), findOne: jest.fn() },
  ClassEnrollmentSpecializations: {}, Modules: {}, Users: {}, Specializations: {}, QuizScores: {}, AdminPermissions: {},
}));
jest.mock('../services/credentials/checkModuleRequirements', () => jest.fn());
const models = require('../models');
const checkModules = require('../services/credentials/checkModuleRequirements');
const checkEligibility = require('../services/credentials/checkCredentialEligibility');
const app = express();
app.use(express.json());
app.use('/exams', require('../controllers/api/examRoutes/adminExamTemplatesRoutes'));
app.use('/classes', require('../controllers/api/adminRoutes/adminClassProgressRoutes'));
const token = jwt.sign({ id: 1, roleId: 3 }, process.env.SECRET);
const types = ['general', 'basic_qualifying', 'act_final', 'specialization_final', 'practice'];
beforeEach(() => jest.resetAllMocks());

test.each(['Basic Training', 'ACT', 'Specialization'])('creates and updates practice templates for %s', async program => {
  const body = { title: 'Practice', program, exam_type: 'practice' };
  models.ExamTemplates.create.mockImplementation(async data => data);
  const update = jest.fn();
  models.ExamTemplates.findByPk.mockResolvedValue({ update });
  const created = await request(app).post('/exams/templates').set('Authorization', `Bearer ${token}`).send(body);
  expect(created.status).toBe(201);
  expect(created.body.template.exam_type).toBe('practice');
  const updated = await request(app).put('/exams/templates/1').set('Authorization', `Bearer ${token}`).send(body);
  expect(updated.status).toBe(200);
  expect(update).toHaveBeenCalledWith(expect.objectContaining(body));
});

test('Class Progress exposes each assigned classification, including historical nulls, without changing scores', async () => {
  models.Classes.findByPk.mockResolvedValue({ id: 5, program_id: 2 });
  models.Programs.findByPk.mockResolvedValue({ modules: [] });
  models.ClassEnrollments.findAll.mockResolvedValue([]);
  const exams = [...types, null].map((exam_type, id) => ({ id, exam_template: { exam_type }, exam_sessions: [{ score: 90 }] }));
  models.Exams.findAll.mockImplementation(async options => {
    expect(options.include.find(include => include.as === 'exam_template').attributes).toContain('exam_type');
    expect(options.include.find(include => include.as === 'exam_sessions').where).toEqual({ class_id: 5 });
    return exams;
  });
  const response = await request(app).get('/classes/5/progress').set('Authorization', `Bearer ${token}`);
  expect(response.status).toBe(200);
  expect(response.body.exams).toEqual(exams);
});

test.each([['basic', 'basic_qualifying'], ['act', 'act_final'], ['specialization', 'specialization_final']])(
  '%s credentials exclude practice/general and retain final score, submission, class and module requirements', async (credentialType, finalType) => {
    models.ClassEnrollments.findOne.mockResolvedValue({ class: { program: { id: 2, training_type: credentialType } },
      specialization_selection: { specialization_id: 3 } });
    checkModules.mockResolvedValue({ all_passed: true });
    let sessions = [{ id: 1, type: 'practice', score: 100 }, { id: 2, type: 'general', score: 100 }];
    models.ExamSessions.findOne.mockImplementation(async query => {
      expect(query.where).toEqual({ user_id: 7, class_id: 5, submitted_at: { [Sequelize.Op.ne]: null }, score: { [Sequelize.Op.gte]: 80 } });
      const includes = query.include[0].include;
      expect(includes[0]).toMatchObject({ required: true, where: { exam_type: finalType } });
      expect(includes[1]).toMatchObject({ required: true, where: { id: 5 } });
      return sessions.find(session => session.type === includes[0].where.exam_type) || null;
    });
    expect((await checkEligibility({ userId: 7, classId: 5 })).eligible).toBe(false);
    sessions.push({ id: 3, type: finalType, score: 80 });
    expect((await checkEligibility({ userId: 7, classId: 5 })).eligible).toBe(true);
    checkModules.mockResolvedValue({ all_passed: false });
    expect((await checkEligibility({ userId: 7, classId: 5 })).eligible).toBe(false);
  }
);

const migration = require('../migrations/20261124000000-add-practice-exam-type');
test('migration appends practice without data rewrites and preserves nullable default', async () => {
  const qi = { changeColumn: jest.fn() };
  await migration.up(qi, Sequelize);
  expect(qi.changeColumn).toHaveBeenCalledTimes(1);
  const [table, column, definition] = qi.changeColumn.mock.calls[0];
  expect([table, column]).toEqual(['exam_templates', 'exam_type']);
  expect(definition.type.values).toEqual(types);
  expect(definition).toMatchObject({ allowNull: true, defaultValue: null });
});
test('rollback refuses to discard practice records, otherwise restores original enum', async () => {
  const qi = { changeColumn: jest.fn(), sequelize: { query: jest.fn().mockResolvedValue([{ count: '1' }]) } };
  await expect(migration.down(qi, Sequelize)).rejects.toThrow('while practice templates exist');
  expect(qi.changeColumn).not.toHaveBeenCalled();
  qi.sequelize.query.mockResolvedValue([{ count: '0' }]);
  await migration.down(qi, Sequelize);
  expect(qi.changeColumn.mock.calls[0][2].type.values).toEqual(types.slice(0, -1));
});
