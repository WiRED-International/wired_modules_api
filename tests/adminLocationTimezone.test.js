const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');

jest.mock('../models', () => ({
  Locations: {
    findByPk: jest.fn(), findAll: jest.fn(), findOne: jest.fn(), count: jest.fn(),
    create: jest.fn(), sequelize: { transaction: jest.fn() },
  },
  Countries: { findByPk: jest.fn() },
  Classes: { count: jest.fn() },
}));
const { Locations, Countries } = require('../models');
const app = express();
app.use(express.json());
app.use('/api/admin/locations', require('../controllers/api/adminRoutes/adminLocationsRoutes'));
const token = roleId => jwt.sign({ id: 1, roleId }, process.env.SECRET);
const base = { name: 'Example', country_id: 1, location_type: 'city' };
const input = { ...base, time_zone: 'Africa/Nairobi' };
let records;
let countries;
function row(values) {
  const record = { parent_location_id: null, time_zone: null, ...values };
  record.toJSON = () => Object.fromEntries(Object.entries(record).filter(([, value]) => typeof value !== 'function'));
  record.update = jest.fn(async values => Object.assign(record, values));
  return record;
}
const post = (body, role = 3) => request(app).post('/api/admin/locations').set('Authorization', `Bearer ${token(role)}`).send(body);
const put = (body, id = 1, role = 3) => request(app).put(`/api/admin/locations/${id}`).set('Authorization', `Bearer ${token(role)}`).send(body);
const get = (query = '', role = 3) => request(app).get(`/api/admin/locations${query}`).set('Authorization', `Bearer ${token(role)}`);

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  records = [];
  countries = [{ id: 1, code: 'KE' }, { id: 2, code: 'US' }, { id: 3, code: 'C123' }];
  Locations.findAll.mockImplementation(async () => records);
  Locations.findByPk.mockImplementation(async id => records.find(record => record.id === Number(id)) || null);
  Countries.findByPk.mockImplementation(async id => countries.find(country => country.id === Number(id)) || null);
  Locations.findOne.mockResolvedValue(null);
  Locations.count.mockImplementation(async ({ where }) => records.filter(record =>
    record.parent_location_id === where.parent_location_id && record.country_id !== where.country_id[Op.ne]
  ).length);
  Locations.create.mockImplementation(async values => {
    const record = row({ id: 100, ...values });
    records.push(record);
    return record;
  });
});
afterEach(() => jest.restoreAllMocks());

describe('Explicit location timezone APIs (mocked database)', () => {
  test('creates with the selected timezone and preserves response fields', async () => {
    const response = await post({ ...input, name: ' Example ' });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ message: 'Location created successfully.',
      location: { id: 100, ...input, parent_location_id: null } });
    expect(response.body.location).not.toHaveProperty('timezone_resolution');
    expect(Locations.create).toHaveBeenCalledWith({ ...input, parent_location_id: null });
    expect(Locations.sequelize.transaction).not.toHaveBeenCalled();
    expect(Locations.findAll).not.toHaveBeenCalled();
  });

  test.each([undefined, null, '', 'Invalid/Zone', 42, 'UTC+3', '+03:00', 'Etc/GMT-3'])(
    'creation requires a valid explicit timezone: %p', async time_zone => {
      expect((await post({ ...input, time_zone })).status).toBe(400);
      expect(Locations.create).not.toHaveBeenCalled();
    }
  );

  test.each([1, 2, 3])('country %s does not infer or constrain the selected timezone', async country_id => {
    const response = await post({ ...input, country_id, time_zone: 'Asia/Kathmandu' });
    expect(response.status).toBe(201);
    expect(response.body.location.time_zone).toBe('Asia/Kathmandu');
  });

  test('a child requires and stores its own timezone instead of inheriting its parent', async () => {
    records.push(row({ id: 2, ...base, time_zone: 'America/Chicago' }));
    expect((await post({ ...base, parent_location_id: 2 })).status).toBe(400);
    const response = await post({ ...input, parent_location_id: 2 });
    expect(response.status).toBe(201);
    expect(response.body.location).toMatchObject({ parent_location_id: 2, time_zone: 'Africa/Nairobi' });
  });

  test.each([null, 'Africa/Lagos'])('unrelated edits preserve existing timezone %p when omitted', async time_zone => {
    records.push(row({ id: 1, ...base, time_zone }));
    const response = await put({ ...base, name: 'Renamed', location_type: 'county' });
    expect(response.status).toBe(200);
    expect(response.body.location).toMatchObject({ name: 'Renamed', location_type: 'county', time_zone });
    expect(records[0].update.mock.calls[0][0]).not.toHaveProperty('time_zone');
    expect(Locations.sequelize.transaction).not.toHaveBeenCalled();
    expect(Locations.findAll).not.toHaveBeenCalled();
  });

  test('legacy null read/edit round trips can explicitly retain null', async () => {
    records.push(row({ id: 1, ...base }));
    const response = await put({ ...base, name: 'Renamed', time_zone: null });
    expect(response.status).toBe(200);
    expect(response.body.location.time_zone).toBeNull();
  });

  test.each([null, 'Africa/Lagos'])('a legacy/configured timezone %p can be explicitly replaced', async time_zone => {
    records.push(row({ id: 1, ...base, time_zone }));
    const response = await put({ ...base, time_zone: 'America/Chicago' });
    expect(response.status).toBe(200);
    expect(response.body.location.time_zone).toBe('America/Chicago');
  });

  test.each(['Invalid/Zone', '', 42, 'UTC+3', null])('invalid replacement %p leaves a configured timezone unchanged', async time_zone => {
    records.push(row({ id: 1, ...input }));
    expect((await put({ ...base, time_zone })).status).toBe(400);
    expect(records[0].update).not.toHaveBeenCalled();
    expect(records[0].time_zone).toBe('Africa/Nairobi');
  });

  test.each([null, 'Africa/Nairobi'])('country edits preserve stored timezone %p without reconfirmation', async time_zone => {
    records.push(row({ id: 1, ...base, time_zone }));
    const response = await put({ ...base, country_id: 2 });
    expect(response.status).toBe(200);
    expect(response.body.location).toMatchObject({ country_id: 2, time_zone });
    expect(records[0].update.mock.calls[0][0]).not.toHaveProperty('time_zone');
  });

  test.each([null, 'Africa/Nairobi'])('reparenting preserves stored timezone %p', async time_zone => {
    records.push(row({ id: 1, ...base, parent_location_id: 2, time_zone }),
      row({ id: 2, ...base, time_zone: 'America/Chicago' }),
      row({ id: 3, ...base, time_zone: 'America/New_York' }));
    const response = await put({ ...base, parent_location_id: 3 });
    expect(response.status).toBe(200);
    expect(response.body.location).toMatchObject({ parent_location_id: 3, time_zone });
    expect(records[0].update.mock.calls[0][0]).not.toHaveProperty('time_zone');
  });

  test('changing a parent timezone never updates children, including legacy nulls', async () => {
    records.push(row({ id: 1, ...input }), row({ id: 2, ...base, parent_location_id: 1 }),
      row({ id: 3, ...base, parent_location_id: 1, time_zone: 'Africa/Lagos' }));
    expect((await put({ ...base, time_zone: 'Asia/Yerevan' })).status).toBe(200);
    expect(records[1].time_zone).toBeNull();
    expect(records[2].time_zone).toBe('Africa/Lagos');
    expect(records[1].update).not.toHaveBeenCalled();
    expect(records[2].update).not.toHaveBeenCalled();
  });

  test('retains country, parent existence, and same-country validation', async () => {
    expect((await post({ ...input, country_id: 99 })).status).toBe(404);
    expect((await post({ ...input, parent_location_id: 99 })).status).toBe(404);
    records.push(row({ id: 2, ...base, country_id: 2 }));
    expect((await post({ ...input, parent_location_id: 2 })).status).toBe(400);
    expect(Locations.create).not.toHaveBeenCalled();
  });

  test('rejects missing ancestors and inconsistent ancestor countries', async () => {
    records.push(row({ id: 2, ...base, parent_location_id: 3 }));
    expect((await post({ ...input, parent_location_id: 2 })).status).toBe(400);
    records.push(row({ id: 3, ...base, country_id: 2 }));
    expect((await post({ ...input, parent_location_id: 2 })).status).toBe(400);
    expect(Locations.create).not.toHaveBeenCalled();
  });

  test('rejects pre-existing ancestor cycles on creation', async () => {
    records.push(row({ id: 2, ...base, parent_location_id: 3 }), row({ id: 3, ...base, parent_location_id: 2 }));
    expect((await post({ ...input, parent_location_id: 2 })).status).toBe(400);
    expect(Locations.create).not.toHaveBeenCalled();
  });

  test('rejects self-parenting and ancestor cycles on update', async () => {
    records.push(row({ id: 1, ...base }), row({ id: 2, ...base, parent_location_id: 1 }));
    expect((await put({ ...base, parent_location_id: 1 })).status).toBe(400);
    expect((await put({ ...base, parent_location_id: 2 })).status).toBe(400);
    expect(records[0].update).not.toHaveBeenCalled();
  });

  test('country changes cannot leave children in a different country', async () => {
    records.push(row({ id: 1, ...base }), row({ id: 2, ...base, parent_location_id: 1 }));
    expect((await put({ ...base, country_id: 2 })).status).toBe(400);
    expect(records[0].update).not.toHaveBeenCalled();
  });

  test('duplicate checks remain in place for creation and editing', async () => {
    Locations.findOne.mockResolvedValue(row({ id: 99, ...input }));
    expect((await post(input)).status).toBe(400);
    records.push(row({ id: 1, ...base }));
    expect((await put(base)).status).toBe(400);
    expect(Locations.create).not.toHaveBeenCalled();
    expect(records[0].update).not.toHaveBeenCalled();
  });

  test('reads preserve stored nulls, countries, list/pagination fields, without derived metadata', async () => {
    const country = { id: 1, name: 'Kenya', code: 'KE' };
    records.push(row({ id: 1, ...base, country }), row({ id: 2, ...input, country }));
    Locations.count.mockResolvedValue(2);
    const response = await get('?page=1&limit=10', 2);
    expect(response.status).toBe(200);
    expect(response.body.pagination).toEqual({ page: 1, limit: 10, total: 2, totalPages: 1 });
    expect(response.body.locations[0]).toMatchObject({ ...base, country, time_zone: null });
    expect(response.body.locations[1].time_zone).toBe('Africa/Nairobi');
    expect(response.body.locations[0]).not.toHaveProperty('timezone_resolution');
    expect(Locations.findAll).toHaveBeenCalledWith(expect.objectContaining({ attributes: expect.arrayContaining(['time_zone']) }));
    expect(Array.isArray((await get('', 4)).body)).toBe(true);
    expect(Countries.findByPk).not.toHaveBeenCalled();
    expect(Locations.findByPk).not.toHaveBeenCalled();
    expect(Locations.create).not.toHaveBeenCalled();
    expect(records[0].update).not.toHaveBeenCalled();
  });

  test('role permissions are preserved', async () => {
    expect((await post(input, 2)).status).toBe(403);
    expect((await post(input, 4)).status).toBe(403);
    expect((await request(app).post('/api/admin/locations').send(input)).status).toBe(401);
    expect((await put(base, 1, 2)).status).toBe(403);
    expect((await put(base, 1, 4)).status).toBe(403);
    expect((await get('', 1)).status).toBe(403);
    expect(Locations.create).not.toHaveBeenCalled();
  });
});
