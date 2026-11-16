const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Transaction } = require('sequelize');

jest.mock('../models', () => ({
  Classes: {
    findByPk: jest.fn(), sequelize: { transaction: jest.fn() },
    associations: { exams: { through: { model: { findOne: jest.fn() } } } },
  },
  Organizations: { findByPk: jest.fn() },
  Programs: { findByPk: jest.fn() },
  Locations: { findByPk: jest.fn() },
  Users: {},
  AdminPermissions: { findOne: jest.fn() },
  ClassEnrollments: { findOne: jest.fn() },
  ExamSessions: { findOne: jest.fn() },
  Credentials: { findOne: jest.fn() },
}));
jest.mock('../services/exams/syncClassExamAccess', () => ({ grantClassExamsToUser: jest.fn() }));
const { Classes, Organizations, Programs, Locations, AdminPermissions,
  ClassEnrollments, ExamSessions, Credentials } = require('../models');
const ExamClass = Classes.associations.exams.through.model;
const dependents = [ClassEnrollments, ExamClass, ExamSessions, Credentials];
const app = express();
app.use(express.json());
app.use('/api/admin/classes', require('../controllers/api/adminRoutes/classRoutes'));
const token = (roleId, organization_id = 2) => jwt.sign({ id: 10, roleId, organization_id }, process.env.SECRET);
const edit = (body, role = 3, organization = 2) => request(app).put('/api/admin/classes/7')
  .set('Authorization', `Bearer ${token(role, organization)}`).send(body);
let record;
let locked;
let transaction;
let events;
beforeEach(() => {
  jest.resetAllMocks();
  events = [];
  transaction = { LOCK: { UPDATE: 'UPDATE' } };
  record = { id: 7, name: 'Existing', organization_id: 2, status: 'draft', location_id: 5,
    start_date: '2026-11-01', end_date: '2026-12-01', enrollment_deadline: null,
    update: jest.fn(async () => { events.push('ordinary update'); }) };
  locked = { ...record, update: jest.fn(async () => { events.push('locked update'); }) };
  Classes.findByPk.mockImplementation(async (id, options) => {
    if (options?.lock) { events.push('parent lock'); return locked; }
    return record;
  });
  Classes.sequelize.transaction.mockImplementation(async (options, callback) => {
    try {
      const result = await callback(transaction);
      events.push('commit');
      return result;
    } catch (err) { events.push('rollback'); throw err; }
  });
  for (const [index, model] of dependents.entries()) {
    model.findOne.mockImplementation(async () => { events.push(`dependency ${index}`); return null; });
  }
  Organizations.findByPk.mockResolvedValue({ id: 3 });
  AdminPermissions.findOne.mockResolvedValue({ organization_id: 2 });
  Programs.findByPk.mockResolvedValue({ id: 4, active: true, training_type: 'basic' });
  Locations.findByPk.mockResolvedValue({ id: 9, country_id: 99, time_zone: 'Asia/Kathmandu' });
});

function expectNoUpdate() {
  expect(record.update).not.toHaveBeenCalled();
  expect(locked.update).not.toHaveBeenCalled();
}

test('Super Admin reassigns an empty draft atomically after the parent lock and all dependency checks', async () => {
  const response = await edit({ organization_id: 3, name: ' Renamed ' });
  expect(response.status).toBe(200);
  expect(response.body.message).toBe('Class updated successfully.');
  expect(response.body).toHaveProperty('class');
  expect(Classes.sequelize.transaction).toHaveBeenCalledWith(
    { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, expect.any(Function));
  expect(Classes.findByPk).toHaveBeenCalledWith('7', { transaction, lock: transaction.LOCK.UPDATE });
  for (const model of dependents) {
    expect(model.findOne).toHaveBeenCalledWith({ attributes: ['class_id'], where: { class_id: 7 }, transaction });
  }
  expect(Organizations.findByPk).toHaveBeenCalledWith(3, { transaction });
  expect(locked.update).toHaveBeenCalledWith({ organization_id: 3, name: 'Renamed' }, { transaction });
  expect(record.update).not.toHaveBeenCalled();
  expect(events).toEqual(['parent lock', 'dependency 0', 'dependency 1', 'dependency 2', 'dependency 3', 'locked update', 'commit']);
  expect(Classes.findByPk).toHaveBeenLastCalledWith(7, expect.objectContaining({ include: expect.arrayContaining([
    expect.objectContaining({ as: 'program' }), expect.objectContaining({ as: 'organization' }),
    expect.objectContaining({ as: 'location' }), expect.objectContaining({ as: 'created_by_user' }),
  ]) }));
});

test.each([
  [ClassEnrollments, 'student enrollments'], [ExamClass, 'exam assignments'],
  [ExamSessions, 'exam sessions'], [Credentials, 'credentials'],
])('rejects dependency %s with explanation %s and no writes', async (model, label) => {
  const child = Object.freeze({ class_id: 7, status: 'withdrawn' });
  model.findOne.mockResolvedValue(child);
  const response = await edit({ organization_id: 3, name: 'Should not change' });
  expect(response.status).toBe(409);
  expect(response.body.message).toContain(label);
  expectNoUpdate();
  expect(child).toEqual({ class_id: 7, status: 'withdrawn' });
});

test.each(['active', 'completed', 'archived'])('rejects pre-update status %s even when request changes status to draft', async status => {
  record.status = status;
  locked.status = status;
  expect((await edit({ organization_id: 3, status: 'draft' })).status).toBe(409);
  expectNoUpdate();
  expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
});

test('uses the locked row status if it changed after the initial read', async () => {
  locked.status = 'active';
  expect((await edit({ organization_id: 3 })).status).toBe(409);
  expectNoUpdate();
});

test('a class that was draft before the update can be reassigned and activated together', async () => {
  expect((await edit({ organization_id: 3, status: 'active' })).status).toBe(200);
  expect(locked.update).toHaveBeenCalledWith({ organization_id: 3, status: 'active' }, { transaction });
});

test.each([2, 4])('role %s cannot inject a different organization even with source permissions', async role => {
  expect((await edit({ organization_id: 3, name: 'Should not change' }, role)).status).toBe(403);
  expectNoUpdate();
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test('an Admin with permissions for both organizations still cannot reassign', async () => {
  AdminPermissions.findOne.mockResolvedValue({ organization_id: 3 });
  expect((await edit({ organization_id: 3 }, 2)).status).toBe(403);
  expectNoUpdate();
});

test.each([3, 2, 4])('same-organization numeric-string requests retain ordinary editing for role %s', async role => {
  record.status = 'active';
  ClassEnrollments.findOne.mockResolvedValue({ class_id: 7 });
  expect((await edit({ organization_id: '2', name: 'Same org' }, role)).status).toBe(200);
  expect(record.update).toHaveBeenCalledWith({ name: 'Same org' });
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
  expect(Organizations.findByPk).not.toHaveBeenCalled();
  expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
});

test('a concurrent reassignment to the same destination is treated as unchanged', async () => {
  locked.organization_id = 3;
  locked.status = 'active';
  expect((await edit({ organization_id: 3, name: 'Same destination' })).status).toBe(200);
  expect(locked.update).toHaveBeenCalledWith({ name: 'Same destination' }, { transaction });
  expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
});

test('nonexistent destination returns 404 with no updates', async () => {
  Organizations.findByPk.mockResolvedValue(null);
  expect((await edit({ organization_id: 3 })).status).toBe(404);
  expectNoUpdate();
});

test.each([null, 0, -1, 1.5, 'bad', {}, true, '9007199254740992'])('rejects invalid destination %p', async organization_id => {
  expect((await edit({ organization_id })).status).toBe(400);
  expectNoUpdate();
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test('a missing source class returns 404', async () => {
  Classes.findByPk.mockResolvedValue(null);
  expect((await edit({ organization_id: 3 })).status).toBe(404);
  expectNoUpdate();
});

test('deletion between initial lookup and locking returns 404', async () => {
  locked = null;
  expect((await edit({ organization_id: 3 })).status).toBe(404);
  expect(record.update).not.toHaveBeenCalled();
});

test('reassignment allows a location in any country and preserves normal location validation', async () => {
  expect((await edit({ organization_id: 3, location_id: 9 })).status).toBe(200);
  expect(Locations.findByPk).toHaveBeenCalledWith(9);
  expect(locked.update).toHaveBeenCalledWith({ organization_id: 3, location_id: 9 }, { transaction });
});

test.each([3, 2, 4])('ordinary partial edits for role %s retain dates, program/location validation, and no organization writes', async role => {
  expect((await edit({ name: ' New name ', description: ' Description ', program_id: 4,
    location_id: null, end_date: '2026-12-15', enrollment_deadline: '' }, role)).status).toBe(200);
  expect(record.update).toHaveBeenCalledWith({ name: 'New name', description: 'Description',
    program_id: 4, location_id: null, end_date: '2026-12-15', enrollment_deadline: null });
  expect(Classes.sequelize.transaction).not.toHaveBeenCalled();
});

test('existing Admin organization restrictions remain', async () => {
  AdminPermissions.findOne.mockResolvedValue(null);
  expect((await edit({ name: 'Blocked' }, 2)).status).toBe(403);
  expectNoUpdate();
});

test('existing Instructor organization restrictions remain', async () => {
  expect((await edit({ name: 'Blocked' }, 4, 99)).status).toBe(403);
  expectNoUpdate();
});

test.each([2, 4])('archived classes remain locked for role %s even with the same organization', async role => {
  record.status = 'archived';
  expect((await edit({ organization_id: 2, name: 'Blocked' }, role)).status).toBe(403);
  expectNoUpdate();
});

test.each([
  [{ name: ' ' }, 400], [{ status: 'invalid' }, 400],
  [{ end_date: '2026-10-01' }, 400], [{ enrollment_deadline: '2027-01-01' }, 400],
])('retains validation for %j', async (body, status) => {
  expect((await edit({ organization_id: 3, ...body })).status).toBe(status);
  expectNoUpdate();
});

test('missing location still returns 404 before any reassignment', async () => {
  Locations.findByPk.mockResolvedValue(null);
  expect((await edit({ organization_id: 3, location_id: 99 })).status).toBe(404);
  expectNoUpdate();
});

test('inactive programs are still rejected', async () => {
  Programs.findByPk.mockResolvedValue({ active: false });
  expect((await edit({ organization_id: 3, program_id: 4 })).status).toBe(400);
  expectNoUpdate();
});

test.each([
  ['SequelizeUniqueConstraintError', 409], ['SequelizeForeignKeyConstraintError', 409], ['Error', 500],
])('handles %s during reassignment without reporting success', async (name, expectedStatus) => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    locked.update.mockRejectedValue(Object.assign(new Error('Update failed'), { name }));
    expect((await edit({ organization_id: 3 })).status).toBe(expectedStatus);
    expect(events).toContain('rollback');
    expect(events).not.toContain('commit');
  } finally { spy.mockRestore(); }
});

test('dependency read failure rolls back without writing', async () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    ExamSessions.findOne.mockRejectedValue(new Error('Read failed'));
    expect((await edit({ organization_id: 3 })).status).toBe(500);
    expectNoUpdate();
    expect(events).toContain('rollback');
  } finally { spy.mockRestore(); }
});

test('commit failure is not reported as success', async () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    Classes.sequelize.transaction.mockImplementation(async (options, callback) => {
      await callback(transaction);
      throw new Error('Commit failed');
    });
    expect((await edit({ organization_id: 3 })).status).toBe(500);
  } finally { spy.mockRestore(); }
});

test('authentication and normal-user restrictions remain', async () => {
  expect((await request(app).put('/api/admin/classes/7').send({ organization_id: 3 })).status).toBe(401);
  expect((await edit({ organization_id: 3 }, 1)).status).toBe(403);
  expectNoUpdate();
});


describe.each([2, 3])('date validation against locked organization %s', organizationId => {
  beforeEach(() => { locked.organization_id = organizationId; });

  test.each([
    [{ end_date: '2026-11-15' }, { start_date: '2026-11-20' }, 'End date cannot be before start date.'],
    [{ start_date: '2026-11-15' }, { end_date: '2026-11-10' }, 'End date cannot be before start date.'],
    [{ enrollment_deadline: '2026-11-20' }, { end_date: '2026-11-15' }, 'Enrollment deadline cannot be after class end date.'],
    [{ end_date: '2026-11-20' }, { enrollment_deadline: '2026-11-25' }, 'Enrollment deadline cannot be after class end date.'],
  ])('rejects partial dates %j invalidated by concurrent changes %j', async (dates, concurrent, message) => {
    Object.assign(locked, concurrent);
    const response = await edit({ organization_id: 3, ...dates });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe(message);
    expectNoUpdate();
    expect(events).toEqual(['parent lock', 'commit']);
    expect(ClassEnrollments.findOne).not.toHaveBeenCalled();
  });

  test.each([
    [{ end_date: '2026-10-20' }, { start_date: '2026-10-01' }],
    [{ enrollment_deadline: '2026-12-10' }, { end_date: '2026-12-15' }],
  ])('accepts partial dates %j made valid by concurrent changes %j', async (dates, concurrent) => {
    Object.assign(locked, concurrent);
    expect((await edit({ organization_id: 3, ...dates })).status).toBe(200);
    expect(locked.update).toHaveBeenCalledWith({
      ...dates, ...(organizationId === 2 ? { organization_id: 3 } : {}),
    }, { transaction });
    expect(record.update).not.toHaveBeenCalled();
  });

  test('supplied dates override locked dates and an empty deadline still clears it', async () => {
    Object.assign(locked, { start_date: '2027-01-01', end_date: '2027-02-01', enrollment_deadline: '2027-01-15' });
    const dates = { start_date: '2026-11-01', end_date: '2026-11-20', enrollment_deadline: '' };
    expect((await edit({ organization_id: 3, ...dates })).status).toBe(200);
    expect(locked.update).toHaveBeenCalledWith({
      ...dates, enrollment_deadline: null, ...(organizationId === 2 ? { organization_id: 3 } : {}),
    }, { transaction });
  });
});
