const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');

jest.mock('../models', () => ({
  Exams: {
    findAll: jest.fn(),
    findByPk: jest.fn(),
    create: jest.fn(),
    count: jest.fn(),
    sequelize: {
      fn: jest.fn(),
      col: jest.fn(),
    },
  },
  ExamSessions: {
    findAll: jest.fn(),
    findAndCountAll: jest.fn(),
    findByPk: jest.fn(),
    findOne: jest.fn(),
  },
  ExamUserAccess: {
    findAll: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    destroy: jest.fn(),
  },
  Users: {
    findByPk: jest.fn(),
  },
  ExamQuestions: {
    findAll: jest.fn(),
    bulkCreate: jest.fn(),
  },
  Organizations: {},
  Classes: {},
  ClassEnrollments: {},
  Programs: {},
  AdminPermissions: {
    findAll: jest.fn(),
  },
  ExamTemplates: {
    findByPk: jest.fn(),
    findAll: jest.fn(),
    sequelize: { transaction: jest.fn(callback => callback({ LOCK: { UPDATE: 'UPDATE' } })) },
  },
  ExamTemplateQuestions: {
    findAll: jest.fn(),
  },
}));


const models = require('../models');
const app = express();
app.use(express.json());
app.use('/templates-api', require('../controllers/api/examRoutes/adminExamTemplatesRoutes'));
app.use('/exams', require('../controllers/api/examRoutes/adminExamRoutes'));
const token = roleId => jwt.sign({ id: 30, roleId, organization_id: 2 }, process.env.SECRET);
const call = (method, path, role = 3) => request(app)[method](path).set('Authorization', `Bearer ${token(role)}`);
const transaction = { LOCK: { UPDATE: 'UPDATE' } };
const payload = { title: 'Scheduled exam', localStart: '2026-12-01T09:00', localEnd: '2026-12-01T12:00', duration_minutes: 60, exam_template_id: 5 };
let template;
beforeEach(() => {
  jest.clearAllMocks();
  template = { id: 5, is_archived: false, exam_template_questions: [{ id: 9, correct_answers: ['a'] }],
    update: jest.fn(async values => Object.assign(template, values)), destroy: jest.fn() };
  models.ExamTemplates.findByPk.mockResolvedValue(template);
  models.ExamTemplates.findAll.mockResolvedValue([template]);
  models.ExamTemplates.sequelize.transaction.mockImplementation(callback => callback(transaction));
  models.Exams.create.mockImplementation(async values => ({ id: 70, ...values }));
  models.Exams.count.mockResolvedValue(1);
});

test.each([['', false], ['?status=active', false], ['?status=archived', true], ['?status=all', undefined]])
('list filtering %s retains array response', async (query, archived) => {
  const response = await call('get', `/templates-api/templates${query}`);
  expect(response.status).toBe(200);
  expect(Array.isArray(response.body)).toBe(true);
  expect(models.ExamTemplates.findAll.mock.calls[0][0].where).toEqual(archived === undefined ? {} : { is_archived: archived });
});

test('search, program and pagination compose with archive filtering', async () => {
  const response = await call('get', '/templates-api/templates?status=archived&search=final&program=ACT&page=2&limit=5');
  expect(response.status).toBe(200);
  expect(models.ExamTemplates.findAll).toHaveBeenCalledWith({
    where: { is_archived: true, program: 'ACT', [Op.or]: [
      { title: { [Op.like]: '%final%' } }, { description: { [Op.like]: '%final%' } },
    ] }, order: [['created_at', 'DESC']], limit: 5, offset: 5,
  });
});

test.each(['status=invalid', 'page=0', 'limit=101'])('invalid filter %s returns 400', async query => {
  expect((await call('get', `/templates-api/templates?${query}`)).status).toBe(400);
  expect(models.ExamTemplates.findAll).not.toHaveBeenCalled();
});

test('archive and restore are idempotent and preserve questions and exam references', async () => {
  const questions = JSON.parse(JSON.stringify(template.exam_template_questions));
  const exam = { id: 70, exam_template_id: 5, available_from: '2026-12-01', update: jest.fn() };
  models.Exams.findByPk.mockResolvedValue(exam);
  for (const action of ['archive', 'archive', 'restore', 'restore']) {
    const response = await call('patch', `/templates-api/templates/5/${action}`);
    expect(response.status).toBe(200);
    expect(response.body.template.is_archived).toBe(action === 'archive');
  }
  expect(template.update).toHaveBeenCalledTimes(2);
  expect(template.update).toHaveBeenNthCalledWith(1, { is_archived: true }, { transaction });
  expect(template.exam_template_questions).toEqual(questions);
  expect(exam.exam_template_id).toBe(5);
  expect(exam.available_from).toBe('2026-12-01');
  expect(exam.update).not.toHaveBeenCalled();
  expect(template.destroy).not.toHaveBeenCalled();
  expect(models.ExamTemplates.findByPk).toHaveBeenCalledWith('5', { transaction, lock: 'UPDATE' });
});

test.each([1, 2, 4])('role %s cannot list, archive or restore global templates', async role => {
  for (const [method, path] of [['get', '/templates-api/templates'], ['patch', '/templates-api/templates/5/archive'], ['patch', '/templates-api/templates/5/restore']]) {
    expect((await call(method, path, role)).status).toBe(403);
  }
  expect(models.ExamTemplates.findByPk).not.toHaveBeenCalled();
  expect(models.ExamTemplates.findAll).not.toHaveBeenCalled();
});

test('unauthenticated archive is rejected', async () => {
  expect((await request(app).patch('/templates-api/templates/5/archive')).status).toBe(401);
});

test.each(['archive', 'restore'])('%s returns 404 for a missing template', async action => {
  models.ExamTemplates.findByPk.mockResolvedValue(null);
  expect((await call('patch', `/templates-api/templates/999/${action}`)).status).toBe(404);
});

test.each([2, 3, 4])('role %s cannot create from archived templates, but can after restoration', async role => {
  await call('patch', '/templates-api/templates/5/archive');
  const denied = await call('post', '/exams', role).send(payload);
  expect(denied.status).toBe(409);
  expect(denied.body.code).toBe('EXAM_TEMPLATE_ARCHIVED');
  expect(models.Exams.create).not.toHaveBeenCalled();
  await call('patch', '/templates-api/templates/5/restore');
  expect((await call('post', '/exams', role).send(payload)).status).toBe(201);
  expect(models.Exams.create).toHaveBeenCalledWith(expect.objectContaining({ exam_template_id: 5 }), { transaction });
});

test('missing template cannot create an exam', async () => {
  models.ExamTemplates.findByPk.mockResolvedValue(null);
  expect((await call('post', '/exams').send(payload)).status).toBe(404);
  expect(models.Exams.create).not.toHaveBeenCalled();
});

test('existing archived-template exam questions remain readable and the schedule editable', async () => {
  await call('patch', '/templates-api/templates/5/archive');
  const exam = { id: 70, exam_template_id: 5, classes: [], update: jest.fn() };
  models.Exams.findByPk.mockResolvedValue(exam);
  models.ExamTemplateQuestions.findAll.mockResolvedValue(template.exam_template_questions);
  const questions = await call('get', '/exams/70/questions?includeAnswers=true');
  expect(questions.status).toBe(200);
  expect(questions.body.questions).toEqual(template.exam_template_questions);
  models.ExamTemplates.findByPk.mockClear();
  const response = await call('put', '/exams/70').send(payload);
  expect(response.status).toBe(200);
  expect(exam.update).toHaveBeenCalledWith(expect.objectContaining({ exam_template_id: 5 }));
  expect(models.ExamTemplates.findByPk).not.toHaveBeenCalled();
});

test('switching an existing exam to an archived template is rejected', async () => {
  template.is_archived = true;
  const exam = { id: 70, exam_template_id: 4, classes: [], update: jest.fn() };
  models.Exams.findByPk.mockResolvedValue(exam);
  models.ExamSessions.findOne.mockResolvedValue(null);
  expect((await call('put', '/exams/70').send(payload)).status).toBe(409);
  expect(exam.update).not.toHaveBeenCalled();
});

test('permanent deletion preserves templates with dependent exams', async () => {
  template.is_archived = true;
  expect((await call('delete', '/templates-api/templates/5')).status).toBe(409);
  expect(models.Exams.count).toHaveBeenCalledWith({ where: { exam_template_id: '5' }, transaction });
  expect(template.destroy).not.toHaveBeenCalled();
});

test('migration adds nonnullable active-by-default archive flag and is reversible', async () => {
  const migration = require('../migrations/20261126000000-add-is-archived-to-exam-templates');
  const queryInterface = { addColumn: jest.fn(), removeColumn: jest.fn() };
  const Sequelize = require('sequelize');
  await migration.up(queryInterface, Sequelize);
  expect(queryInterface.addColumn).toHaveBeenCalledWith('exam_templates', 'is_archived', {
    type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false,
  });
  await migration.down(queryInterface);
  expect(queryInterface.removeColumn).toHaveBeenCalledWith('exam_templates', 'is_archived');
});
