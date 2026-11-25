const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Op, UniqueConstraintError, ValidationErrorItem } = require('sequelize');
jest.mock('../models', () => ({
  Users: { findByPk: jest.fn(), findOne: jest.fn() },
}));
jest.mock('../services/email', () => ({ sendPasswordResetEmail: jest.fn(), sendWelcomeEmail: jest.fn() }));
const { Users } = require('../models');
const { sendPasswordResetEmail } = require('../services/email');
const app = express();
app.use(express.json());
app.use('/users', require('../controllers/api/userRoutes/userRoutes'));
app.use('/auth', require('../controllers/api/userRoutes/authRoutes'));
const token = (roleId = 3, claims = {}) => jwt.sign({ id: 99, roleId, organization_id: 1, country_id: 2, city_id: 3, ...claims }, process.env.SECRET);
const put = (body, authToken = token()) => {
  const req = request(app).put('/users/7');
  if (authToken) req.set('Authorization', `Bearer ${authToken}`);
  return req.send(body);
};
let user;
beforeEach(() => {
  jest.resetAllMocks();
  user = { id: 7, wired_user_id: 'WIRED0007', role_id: 1, organization_id: 1, country_id: 2, city_id: 3,
    first_name: 'Old', last_name: 'Name', email: 'old@example.com', password: bcrypt.hashSync('unchanged-password', 4),
    cme_credits: 47, quizScores: [{ id: 8 }], exam_sessions: [{ id: 9 }], class_enrollments: [{ id: 10 }], credentials: [{ id: 11 }] };
  user.update = jest.fn(async updates => Object.assign(user, updates));
  user.setSpecializations = jest.fn();
  Users.findByPk.mockImplementation(async (_id, options) => options ? Object.fromEntries(Object.entries(user).filter(([key, value]) => key !== 'password' && typeof value !== 'function')) : user);
  Users.findOne.mockResolvedValue(null);
});

test.each([1, 4])('role %s cannot use the administrative update endpoint', async role => {
  expect((await put({ first_name: 'New' }, token(role))).status).toBe(403);
  expect(user.update).not.toHaveBeenCalled();
  expect(Users.findByPk).not.toHaveBeenCalled();
});
test('authentication is required', async () => {
  expect((await put({ first_name: 'New' }, null)).status).toBe(401);
});
test.each([1, 2, 3, 4])('Super Admin can edit target role %s regardless of location', async role => {
  Object.assign(user, { role_id: role, organization_id: 50, country_id: 60, city_id: 70 });
  expect((await put({ first_name: 'New' })).status).toBe(200);
});
test('Admin can edit an authorized user and trims and normalizes fields', async () => {
  const response = await put({ first_name: '  José  ', last_name: "  O’Neil  ", email: ' NEW@Example.COM ' }, token(2));
  expect(response.status).toBe(200);
  expect(user.update).toHaveBeenCalledWith({ first_name: 'José', last_name: 'O’Neil', email: 'new@example.com' });
  expect(response.body.user).not.toHaveProperty('password');
});
test.each([{ organization_id: 8 }, { country_id: 8 }, { city_id: 8 }, { role_id: 2 }, { role_id: 3 }])(
  'Admin cannot bypass existing scope or hierarchy: %j', async change => {
    Object.assign(user, change);
    expect((await put({ email: 'taken@example.com' }, token(2))).status).toBe(403);
    expect(Users.findOne).not.toHaveBeenCalled();
    expect(user.update).not.toHaveBeenCalled();
  }
);
test('Admin cannot change scope or elevate roles', async () => {
  expect((await put({ organization_id: 8, first_name: 'New' }, token(2))).status).toBe(400);
  expect(user.update).not.toHaveBeenCalled();
  expect((await put({ role_id: 3, first_name: 'New' }, token(2))).status).toBe(200);
  expect(user.role_id).toBe(1);
});
test.each([
  { first_name: '' }, { first_name: '   ' }, { first_name: null }, { first_name: 123 }, { first_name: 'a'.repeat(256) },
  { last_name: [] }, { last_name: ' ' }, { last_name: 'a'.repeat(256) },
  { email: 'invalid' }, { email: '' }, { email: null }, { email: {} }, { email: 'a'.repeat(256) + '@example.com' },
])('rejects invalid profile fields before any write: %j', async body => {
  const response = await put({ ...body, specialization_ids: [1] });
  expect(response.status).toBe(400);
  expect(response.body.errors).toHaveProperty(Object.keys(body)[0]);
  expect(user.update).not.toHaveBeenCalled();
  expect(user.setSpecializations).not.toHaveBeenCalled();
});
test('rejects duplicate email excluding the target user', async () => {
  Users.findOne.mockResolvedValue({ id: 8 });
  const response = await put({ email: ' TAKEN@Example.COM ', specialization_ids: [1] });
  expect(response.status).toBe(400);
  expect(response.body.errors.email).toBe('Email address is already in use.');
  expect(Users.findOne).toHaveBeenCalledWith({ where: { email: 'taken@example.com', id: { [Op.ne]: 7 } }, attributes: ['id'] });
  expect(user.update).not.toHaveBeenCalled();
  expect(user.setSpecializations).not.toHaveBeenCalled();
});
test('unchanged email is accepted and normalized', async () => {
  expect((await put({ email: ' OLD@Example.COM ' })).status).toBe(200);
  expect(user.email).toBe('old@example.com');
  expect(Users.findOne.mock.calls[0][0].where.id).toEqual({ [Op.ne]: 7 });
});
test('concurrent email uniqueness violation returns a clear validation error', async () => {
  user.update.mockRejectedValue(new UniqueConstraintError({ fields: { email: 'taken@example.com' },
    errors: [new ValidationErrorItem('duplicate', 'unique violation', 'email', 'taken@example.com')] }));
  const response = await put({ email: 'taken@example.com' });
  expect(response.status).toBe(400);
  expect(response.body.errors.email).toBe('Email address is already in use.');
});
test('profile update preserves identity, password and training history and ignores protected fields', async () => {
  const preserved = Object.fromEntries(['id', 'wired_user_id', 'password', 'cme_credits', 'quizScores', 'exam_sessions', 'class_enrollments', 'credentials'].map(key => [key, user[key]]));
  const response = await put({ first_name: ' New ', email: 'new@example.com', id: 99, wired_user_id: 'changed',
    password: 'changed', cme_credits: 0, quizScores: [], exam_sessions: [], class_enrollments: [], credentials: [] });
  expect(response.status).toBe(200);
  expect(user.update).toHaveBeenCalledWith({ first_name: 'New', email: 'new@example.com' });
  for (const [key, value] of Object.entries(preserved)) expect(user[key]).toEqual(value);
});
test('preserves Super Admin role, location and specialization editing including specialization-only updates', async () => {
  expect((await put({ role_id: 4, country_id: 9, city_id: 8, organization_id: 7, specialization_ids: [3] })).status).toBe(200);
  expect(user.update).toHaveBeenCalledWith({ role_id: 4, country_id: 9, city_id: 8, organization_id: 7 });
  expect(user.setSpecializations).toHaveBeenCalledWith([3]);
  expect((await put({ specialization_ids: [] })).status).toBe(200);
});
test('login and password recovery use the new normalized email and existing password and user ID', async () => {
  expect((await put({ email: ' New@Example.COM ' })).status).toBe(200);
  Users.findOne.mockImplementation(async ({ where }) => where.email === user.email ? user : null);
  const login = await request(app).post('/auth/login').send({ email: ' NEW@Example.COM ', password: 'unchanged-password' });
  expect(login.status).toBe(200);
  expect(jwt.verify(login.body.token, process.env.SECRET)).toMatchObject({ id: 7, email: 'new@example.com' });
  expect((await request(app).post('/auth/login').send({ email: 'old@example.com', password: 'unchanged-password' })).status).toBe(400);
  const recovery = await request(app).post('/auth/forgot-password').send({ email: ' NEW@Example.COM ' });
  expect(recovery.status).toBe(200);
  expect(sendPasswordResetEmail).toHaveBeenCalledWith('new@example.com', expect.any(String));
  const resetUrl = sendPasswordResetEmail.mock.calls[0][1];
  expect(jwt.verify(resetUrl.split('/').pop(), process.env.SECRET)).toMatchObject({ id: 7, purpose: 'password-reset' });
  user.save = jest.fn(async () => { user.password = await bcrypt.hash(user.password, 4); });
  const reset = await request(app).post('/auth/reset-password').send({ token: resetUrl.split('/').pop(), password: 'recovered-password' });
  expect(reset.status).toBe(200);
  expect(user.save).toHaveBeenCalledTimes(1);
  const recoveredLogin = await request(app).post('/auth/login').send({ email: 'new@example.com', password: 'recovered-password' });
  expect(recoveredLogin.status).toBe(200);
  sendPasswordResetEmail.mockClear();
  await request(app).post('/auth/forgot-password').send({ email: 'old@example.com' });
  expect(sendPasswordResetEmail).not.toHaveBeenCalled();
});
