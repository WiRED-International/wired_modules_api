const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Transaction } = require('sequelize');

jest.mock('../models', () => ({
  Classes: {
    findByPk: jest.fn(),
    sequelize: { transaction: jest.fn() },
    associations: { exams: { through: { model: { findOne: jest.fn() } } } },
  },
  ClassEnrollments: { findOne: jest.fn() },
  ExamSessions: { findOne: jest.fn() },
  Credentials: { findOne: jest.fn() },
}));
jest.mock('../services/exams/syncClassExamAccess', () => ({ grantClassExamsToUser: jest.fn() }));

const { Classes, ClassEnrollments, ExamSessions, Credentials } = require('../models');
const ExamClass = Classes.associations.exams.through.model;
const app = express();
app.use(express.json());
app.use('/api/admin/classes', require('../controllers/api/adminRoutes/classRoutes'));
const token = roleId => jwt.sign({ id: 10, roleId, organization_id: 2 }, process.env.SECRET);
const remove = (id = 7, role = 3) => request(app)
  .delete(`/api/admin/classes/${id}`).set('Authorization', `Bearer ${token(role)}`);

let transaction;
let record;
let events;
beforeEach(() => {
  jest.resetAllMocks();
  events = [];
  transaction = { LOCK: { UPDATE: 'UPDATE' } };
  record = { id: 7, status: 'draft', organization_id: 2, destroy: jest.fn(async () => { events.push('delete'); }) };
  Classes.findByPk.mockImplementation(async () => { events.push('parent lock'); return record; });
  Classes.sequelize.transaction.mockImplementation(async (options, callback) => {
    try {
      const result = await callback(transaction);
      events.push('commit');
      return result;
    } catch (err) {
      events.push('rollback');
      throw err;
    }
  });
  for (const [model, label] of [[ClassEnrollments, 'enrollments'], [ExamClass, 'assignments'],
    [ExamSessions, 'sessions'], [Credentials, 'credentials']]) {
    model.findOne.mockImplementation(async () => { events.push(label); return null; });
  }
});

test('deletes only the empty draft after a target-row lock and all four scoped checks', async () => {
  const response = await remove();
  expect(response.status).toBe(200);
  expect(response.body.message).toMatch(/Empty draft class deleted/);
  expect(Classes.sequelize.transaction).toHaveBeenCalledWith(
    { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, expect.any(Function));
  expect(Classes.findByPk).toHaveBeenCalledWith(7, {
    attributes: ['id', 'status'], transaction, lock: transaction.LOCK.UPDATE,
  });
  for (const model of [ClassEnrollments, ExamClass, ExamSessions, Credentials]) {
    expect(model.findOne).toHaveBeenCalledWith({ attributes: ['class_id'], where: { class_id: 7 }, transaction });
  }
  expect(record.destroy).toHaveBeenCalledTimes(1);
  expect(record.destroy).toHaveBeenCalledWith({ transaction });
  expect(events).toEqual(['parent lock', 'enrollments', 'assignments', 'sessions', 'credentials', 'delete', 'commit']);
});

test.each(['active', 'completed', 'archived'])('rejects %s classes without checking or changing dependent records', async status => {
  record.status = status;
  expect((await remove()).status).toBe(409);
  expect(record.destroy).not.toHaveBeenCalled();
  expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
});

test.each([
  [ClassEnrollments, 'student enrollments'],
  [ExamClass, 'exam assignments'],
  [ExamSessions, 'exam sessions'],
  [Credentials, 'credentials'],
])('rejects an existing dependency: %s (%s)', async (model, explanation) => {
  const dependent = Object.freeze({ class_id: 7 });
  model.findOne.mockResolvedValue(dependent);
  const response = await remove();
  expect(response.status).toBe(409);
  expect(response.body.message).toContain(explanation);
  expect(record.destroy).not.toHaveBeenCalled();
  expect(dependent).toEqual({ class_id: 7 });
});

test('returns 404 when the class is missing', async () => {
  Classes.findByPk.mockResolvedValue(null);
  expect((await remove()).status).toBe(404);
  expect(record.destroy).not.toHaveBeenCalled();
  expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
});

test.each([1, 2, 4])('rejects authenticated role %s before opening a transaction', async role => {
  expect((await remove(7, role)).status).toBe(403);
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test('requires authentication', async () => {
  expect((await request(app).delete('/api/admin/classes/7')).status).toBe(401);
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test.each(['invalid', '0', '-1', '1.5', '9007199254740992'])('rejects invalid ID %s', async id => {
  expect((await remove(id)).status).toBe(400);
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test('a failed dependency check rolls back and never attempts deletion', async () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    ExamSessions.findOne.mockRejectedValue(new Error('Read failed'));
    expect((await remove()).status).toBe(500);
    expect(record.destroy).not.toHaveBeenCalled();
    expect(events).toContain('rollback');
    expect(events).not.toContain('commit');
  } finally { spy.mockRestore(); }
});

test('a foreign-key rejection during deletion returns conflict and rolls back', async () => {
  record.destroy.mockRejectedValue(Object.assign(new Error('Referenced'), { name: 'SequelizeForeignKeyConstraintError' }));
  expect((await remove()).status).toBe(409);
  expect(events).toContain('rollback');
  expect(events).not.toContain('commit');
});

test('does not report success if transaction commit fails', async () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    Classes.sequelize.transaction.mockImplementation(async (options, callback) => {
      await callback(transaction);
      throw new Error('Commit failed');
    });
    expect((await remove()).status).toBe(500);
  } finally { spy.mockRestore(); }
});

test.each([3, 4])('preserves DELETE enrollment routing for authorized role %s', async role => {
  const enrollment = { destroy: jest.fn().mockResolvedValue(undefined) };
  ClassEnrollments.findOne.mockResolvedValue(enrollment);
  const response = await request(app).delete('/api/admin/classes/7/enrollments/42')
    .set('Authorization', `Bearer ${token(role)}`);
  expect(response.status).toBe(200);
  expect(enrollment.destroy).toHaveBeenCalledTimes(1);
  expect(record.destroy).not.toHaveBeenCalled();
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});
