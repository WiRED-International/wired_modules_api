const jwt = require('jsonwebtoken');

jest.mock('../models', () => ({
  Specializations: {
    findAll: jest.fn(),
    findByPk: jest.fn(),
    findOrCreate: jest.fn(),
  },
}));

const request = require('supertest');
const { Specializations } = require('../models');
const app = require('../app');

const SECRET = process.env.SECRET;
const ADMIN_ROLE_ID = 2;
const SUPER_ADMIN_ROLE_ID = 3;

const adminToken = jwt.sign({ id: 2, roleId: ADMIN_ROLE_ID }, SECRET);
const superAdminToken = jwt.sign({ id: 3, roleId: SUPER_ADMIN_ROLE_ID }, SECRET);

describe('Specializations API', () => {
  beforeEach(() => jest.resetAllMocks());

  test('Admin can fetch all specializations', async () => {
    Specializations.findAll.mockResolvedValueOnce([]);
    const res = await request(app)
      .get('/api/specializations/')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(Specializations.findAll).toHaveBeenCalledWith({ attributes: ['id', 'name'] });
  });

  test('Admin can create a specialization', async () => {
    const specialization = { id: 1, name: 'Cardiology' };
    Specializations.findOrCreate.mockResolvedValueOnce([specialization, true]);

    const res = await request(app)
      .post('/api/specializations/')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Cardiology' });

    expect(res.statusCode).toBe(201);
    expect(res.body.specialization).toEqual(specialization);
    expect(Specializations.findOrCreate).toHaveBeenCalledWith({ where: { name: 'Cardiology' } });
  });

  test('Admin cannot create specialization without name', async () => {
    const res = await request(app)
      .post('/api/specializations/')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/name is required/i);
    expect(Specializations.findOrCreate).not.toHaveBeenCalled();
  });

  test('Admin can update a specialization', async () => {
    const update = jest.fn().mockResolvedValue(true);
    Specializations.findByPk.mockResolvedValueOnce({ update });

    const res = await request(app)
      .put('/api/specializations/1')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Updated Specialization' });

    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Specialization updated successfully.');
    expect(Specializations.findByPk).toHaveBeenCalledWith('1');
    expect(update).toHaveBeenCalledWith({ name: 'Updated Specialization' });
  });

  test('Admin can delete a specialization', async () => {
    const destroy = jest.fn().mockResolvedValue(true);
    Specializations.findByPk.mockResolvedValueOnce({ destroy });

    const res = await request(app)
      .delete('/api/specializations/1')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Specialization deleted successfully.');
    expect(Specializations.findByPk).toHaveBeenCalledWith('1');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test('Super Admin can fetch specializations', async () => {
    Specializations.findAll.mockResolvedValueOnce([{ id: 1, name: 'Cardiology' }]);
    const res = await request(app).get('/api/specializations')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual([{ id: 1, name: 'Cardiology' }]);
  });

  test.each(['get', 'post', 'put', 'delete'])('%s requires authentication and an administrator', async method => {
    const path = '/api/specializations' + (['put', 'delete'].includes(method) ? '/1' : '');
    const learnerToken = jwt.sign({ id: 1, roleId: 1 }, SECRET);
    expect((await request(app)[method](path).send({ name: 'Blocked' })).statusCode).toBe(401);
    expect((await request(app)[method](path).set('Authorization', `Bearer ${learnerToken}`)
      .send({ name: 'Blocked' })).statusCode).toBe(403);
    for (const modelCall of Object.values(Specializations)) expect(modelCall).not.toHaveBeenCalled();
  });
});


