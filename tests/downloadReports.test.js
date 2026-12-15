const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
jest.mock('../models', () => ({
  Downloads: { findAll: jest.fn(), findAndCountAll: jest.fn(), findByPk: jest.fn(), create: jest.fn() },
  Modules: {}, Packages: {}, Users: {}, Countries: { findOne: jest.fn() },
}));
jest.mock('../services/geocodingService', () => ({ getSharedGeocodingService: () => ({ resolveCountry: jest.fn().mockResolvedValue({ outcome: 'no_usable_country' }) }) }));
jest.mock('../services/geocodingTelemetry', () => ({ getDefaultTelemetry: () => ({ recordReference: jest.fn() }) }));
const { Downloads, Countries } = require('../models');
const app = express();
app.use(express.json());
app.use('/api/downloads', require('../controllers/api/moduleRoutes/downloadsRoutes'));
const token = roleId => jwt.sign({ id: 1, roleId }, process.env.SECRET);
const get = (path, query = {}, authorization = token(3)) => {
  const req = request(app).get('/api/downloads' + path).query(query);
  return authorization ? req.set('Authorization', 'Bearer ' + authorization) : req;
};
beforeEach(() => {
  jest.resetAllMocks();
  Downloads.findAll.mockResolvedValue([]);
  Downloads.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });
});

describe.each(['/report/summary', '/report/events'])('%s', endpoint => {
  test.each([null, 'malformed', jwt.sign({ id: 1, roleId: 3 }, process.env.SECRET, { expiresIn: -1 })])
  ('rejects missing, invalid or expired JWT: %s', async authorization => {
    expect((await get(endpoint, {}, authorization)).status).toBe(401);
    expect(Downloads.findAll).not.toHaveBeenCalled();
    expect(Downloads.findAndCountAll).not.toHaveBeenCalled();
  });
  test.each([1, 2, 4, '3', undefined])('rejects role %s', async role => {
    expect((await get(endpoint, {}, token(role))).status).toBe(403);
  });
  test('allows Super Admin, disables caching, and precedes /:id', async () => {
    const response = await get(endpoint);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(Downloads.findByPk).not.toHaveBeenCalled();
  });
  test.each([
    { start_date: '2026-02-29' }, { end_date: '2026-04-31' }, { start_date: '2026-1-01' },
    { start_date: '2026-01-01T00:00:00Z' }, { start_date: 'NaN' }, { end_date: '' },
    { start_date: ['2026-01-01', '2026-01-02'] },
    { start_date: '2026-02-02', end_date: '2026-02-01' },
    { module_id: '1 OR 1=1' }, { package_id: '-1' }, { country_id: '1.2' },
    { country_code: 'KEN' }, { sort_dir: 'DESC; DROP TABLE downloads' }, { sort_by: '__proto__' },
  ])('rejects invalid filters %j before querying', async query => {
    expect((await get(endpoint, query)).status).toBe(400);
    expect(Downloads.findAll).not.toHaveBeenCalled();
    expect(Downloads.findAndCountAll).not.toHaveBeenCalled();
  });
  test('uses whole UTC days, including leap days, and ANDs resource/country filters', async () => {
    const response = await get(endpoint, { start_date: '2024-02-29', end_date: '2024-02-29',
      module_id: '7', package_id: '8', country_id: '9', country_code: 'ke' });
    expect(response.status).toBe(200);
    const method = endpoint.endsWith('summary') ? Downloads.findAll : Downloads.findAndCountAll;
    const options = method.mock.calls[0][0];
    expect(options.where).toEqual({ module_id: 7, package_id: 8, country_id: 9, country_code: 'KE',
      download_date: { [Op.gte]: 1709164800, [Op.lt]: 1709251200 } });
    expect(response.body.period).toEqual({ timezone: 'UTC', start_inclusive: 1709164800, end_exclusive: 1709251200 });
    expect(options.where.latitude).toBeUndefined();
    expect(options.where.longitude).toBeUndefined();
    expect(options.include.map(item => item.as)).toEqual(['module', 'package', 'country']);
    expect(options.include.every(item => item.required === false)).toBe(true);
  });
  test('supports one-sided or unbounded periods', async () => {
    expect((await get(endpoint)).body.period).toEqual({ timezone: 'UTC', start_inclusive: null, end_exclusive: null });
    expect((await get(endpoint, { start_date: '2026-01-01' })).body.period.end_exclusive).toBeNull();
    expect((await get(endpoint, { end_date: '2026-01-01' })).body.period.start_inclusive).toBeNull();
  });
  test('sanitizes database errors', async () => {
    Downloads.findAll.mockRejectedValueOnce(new Error('private SQL password'));
    Downloads.findAndCountAll.mockRejectedValueOnce(new Error('private SQL password'));
    const response = await get(endpoint);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ message: 'Unable to load download report.' });
  });
});

test('summary sums exclusive database buckets, including unknown geography and both resource IDs', async () => {
  const known = { country_id: 1, country_code: 'KE', 'country.id': 1, 'country.code': 'KE', 'country.name': 'Kenya' };
  Downloads.findAll.mockResolvedValue([
    { ...known, module_id: 7, package_id: null, 'module.name': 'Health', reported_download_events: '5', missing_coordinates: '2' },
    { ...known, module_id: null, package_id: 8, 'package.name': 'Collection', reported_download_events: '3', missing_coordinates: '0' },
    { ...known, module_id: 7, package_id: 8, 'module.name': 'Health', 'package.name': 'Collection', reported_download_events: '2', missing_coordinates: '1' },
    { country_id: null, country_code: 'ZZ', module_id: 7, package_id: null, reported_download_events: '4', missing_coordinates: '4' },
  ]);
  const response = await get('/report/summary', { sort_by: 'country', sort_dir: 'desc', page: 2 });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ total_records: 14, unknown_country_events: 4, missing_coordinate_events: 7,
    metric: 'reported_download_events' });
  expect(response.body.groups.map(row => row.event_type)).toEqual(['module', 'package', 'module_and_package', 'module']);
  expect(response.body.groups[2]).toMatchObject({ reported_download_events: 2,
    module: { id: 7, title: 'Health' }, package: { id: 8, title: 'Collection' } });
  expect(response.body.groups[3].country).toEqual({ id: null, code: 'ZZ', name: null, resolved: false });
  const options = Downloads.findAll.mock.calls[0][0];
  expect(options.attributes.find(item => Array.isArray(item) && item[1] === 'reported_download_events')[0])
    .toMatchObject({ fn: 'COUNT', args: [{ col: 'Downloads.id' }] });
  expect(options.attributes.find(item => Array.isArray(item) && item[1] === 'missing_coordinates')[0].fn).toBe('SUM');
  expect(options.group).toEqual(expect.arrayContaining(['Downloads.country_id', 'Downloads.module_id', 'Downloads.package_id']));
  expect(options.raw).toBe(true);
  expect(options.limit).toBeUndefined();
  expect(options.order).toEqual([[expect.objectContaining({ col: 'country.name' }), 'DESC'],
    ['country_id', 'ASC'], ['country_code', 'ASC'], ['module_id', 'ASC'], ['package_id', 'ASC']]);
});

test('empty summary has zero totals and no groups', async () => {
  expect((await get('/report/summary')).body).toMatchObject({ total_records: 0,
    unknown_country_events: 0, missing_coordinate_events: 0, groups: [] });
});

test('fully unknown geography remains included in summary and events reports', async () => {
  Downloads.findAll.mockResolvedValue([{ country_id: null, country_code: null,
    module_id: 7, package_id: null, 'module.name': 'Health',
    reported_download_events: '1', missing_coordinates: '1' }]);
  Downloads.findAndCountAll.mockResolvedValue({ count: 1, rows: [{ get: () => ({
    id: 12, download_date: 1790000000, module_id: 7, package_id: null,
    country_id: null, country_code: null, module: { id: 7, name: 'Health' },
  }) }] });
  const summary = await get('/report/summary');
  const events = await get('/report/events');
  expect(summary.status).toBe(200);
  expect(events.status).toBe(200);
  expect(summary.body).toMatchObject({ total_records: 1, unknown_country_events: 1, missing_coordinate_events: 1 });
  const unknown = { id: null, code: null, name: null, resolved: false };
  expect(summary.body.groups[0].country).toEqual(unknown);
  expect(events.body.total_records).toBe(1);
  expect(events.body.records[0].country).toEqual(unknown);
  for (const method of [Downloads.findAll, Downloads.findAndCountAll]) {
    expect(method.mock.calls[0][0].where).toEqual({});
    expect(method.mock.calls[0][0].include.every(item => item.required === false)).toBe(true);
  }
});

test('summary compiles to grouped MySQL SQL with left joins and bound event filters', async () => {
  // Exercise Sequelize's actual MySQL query generator without opening a database.
  const Sequelize = require('sequelize');
  const db = new Sequelize('report_test', 'unused', 'unused', { dialect: 'mysql', logging: false });
  const Event = db.define('Downloads', { id: { type: Sequelize.INTEGER, primaryKey: true },
    module_id: Sequelize.INTEGER, package_id: Sequelize.INTEGER, country_id: Sequelize.INTEGER,
    country_code: Sequelize.STRING, download_date: Sequelize.INTEGER,
    latitude: Sequelize.DECIMAL, longitude: Sequelize.DECIMAL }, { tableName: 'downloads', timestamps: false });
  const models = {};
  for (const [alias, table] of [['module', 'modules'], ['package', 'packages'], ['country', 'countries']]) {
    models[alias] = db.define(table, { id: { type: Sequelize.INTEGER, primaryKey: true },
      name: Sequelize.STRING, ...(alias === 'country' ? { code: Sequelize.STRING } : {}) }, { timestamps: false });
    Event.belongsTo(models[alias], { as: alias, foreignKey: alias + '_id' });
  }
  const execute = jest.spyOn(db, 'query').mockResolvedValue([]);
  Downloads.findAll.mockImplementationOnce(options => Event.findAll({ ...options,
    include: options.include.map(item => ({ ...item, model: models[item.as] })) }));
  try {
    expect((await get('/report/summary', { module_id: '7', start_date: '2024-02-29', end_date: '2024-02-29' })).status).toBe(200);
    const sql = execute.mock.calls[0][0];
    expect(sql).toContain('COUNT(`Downloads`.`id`) AS `reported_download_events`');
    expect(sql).toContain('SUM(CASE WHEN Downloads.latitude IS NULL OR Downloads.longitude IS NULL THEN 1 ELSE 0 END)');
    expect(sql).toContain('LEFT OUTER JOIN');
    expect(sql).toContain('`Downloads`.`module_id` = 7');
    expect(sql).toContain('`Downloads`.`download_date` >= 1709164800');
    expect(sql).toContain('`Downloads`.`download_date` < 1709251200');
    expect(sql).toContain('GROUP BY `Downloads`.`country_id`, `Downloads`.`country_code`, `Downloads`.`module_id`, `Downloads`.`package_id`');
    expect(sql).not.toMatch(/latitude` IS NOT NULL|longitude` IS NOT NULL|JOIN `users`|LIMIT/);
  } finally { await db.close(); }
});

test('events paginates in SQL, counts all matches, and exposes only the reporting allowlist', async () => {
  Downloads.findAndCountAll.mockResolvedValue({ count: 51, rows: [{ get: () => ({
    id: 11, download_date: 1709164800, module_id: 7, package_id: null, country_id: null, country_code: null,
    module: { id: 7, name: 'Health', description: 'private' }, user: { email: 'private@example.com' },
    user_id: 99, latitude: '1.234', password: 'private',
  }) }] });
  const response = await get('/report/events', { page: '2', page_size: '25', sort_by: 'download_date', sort_dir: 'desc' });
  expect(response.body).toMatchObject({ total_records: 51, page: 2, page_size: 25, total_pages: 3 });
  expect(response.body.records).toEqual([{ id: 11, download_date: 1709164800, event_type: 'module',
    country: { id: null, code: null, name: null, resolved: false },
    module: { id: 7, title: 'Health' }, package: null }]);
  const options = Downloads.findAndCountAll.mock.calls[0][0];
  expect(options).toMatchObject({ limit: 25, offset: 25, order: [['download_date', 'DESC'], ['id', 'ASC']] });
  expect(options.attributes).toEqual(['id', 'download_date', 'module_id', 'package_id', 'country_id', 'country_code']);
});

test.each([{ page: '0' }, { page: '1.5' }, { page_size: '101' }, { page_size: '0' },
  { page: '9007199254740991', page_size: '100' }])('rejects invalid pagination %j', async query => {
  expect((await get('/report/events', query)).status).toBe(400);
  expect(Downloads.findAndCountAll).not.toHaveBeenCalled();
});

test('events empty/out-of-range page and ID-only sorting are deterministic', async () => {
  const response = await get('/report/events', { page: '10', sort_by: 'id' });
  expect(response.body).toMatchObject({ total_records: 0, total_pages: 0, page: 10, records: [] });
  expect(Downloads.findAndCountAll.mock.calls[0][0].order).toEqual([['id', 'ASC']]);
});

test('legacy map response and coordinate exclusion remain unchanged', async () => {
  Downloads.findAll.mockResolvedValue([{ id: 1, latitude: '1.2', user: { first_name: 'Legacy' } }]);
  const response = await get('/', { module_id: '7' });
  expect(response.body).toEqual([{ id: 1, latitude: '1.2', user: { first_name: 'Legacy' } }]);
  expect(Downloads.findAll.mock.calls[0][0].where).toEqual({ module_id: '7',
    latitude: { [Op.ne]: null }, longitude: { [Op.ne]: null } });
});

test('legacy detail, public recording, and super-admin deletion remain reachable', async () => {
  Downloads.findByPk.mockResolvedValueOnce({ id: 9 });
  expect((await get('/9')).body).toEqual({ id: 9 });
  Countries.findOne.mockResolvedValue({ id: 1 });
  Downloads.create.mockResolvedValue({ id: 10 });
  expect((await request(app).post('/api/downloads').send({ module_id: 7, country_code: 'KE' })).status).toBe(200);
  expect(Downloads.create).toHaveBeenCalledWith(expect.objectContaining({ module_id: 7, country_id: 1 }));
  const destroy = jest.fn().mockResolvedValue(undefined);
  Downloads.findByPk.mockResolvedValueOnce({ destroy });
  expect((await request(app).delete('/api/downloads/9').set('Authorization', 'Bearer ' + token(3))).status).toBe(200);
  expect(destroy).toHaveBeenCalledTimes(1);
});
