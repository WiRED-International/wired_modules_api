const express = require('express');
const request = require('supertest');
const { UniqueConstraintError } = require('sequelize');
jest.mock('../models', () => ({
  Downloads: { findOne: jest.fn(), create: jest.fn() },
  Modules: {}, Packages: {}, Users: {}, Countries: { findOne: jest.fn() },
}));
jest.mock('../services/geocodingService', () => ({ getSharedGeocodingService: () => ({ resolveCountry: mockResolveCountry }) }));
const mockResolveCountry = jest.fn();
jest.mock('../services/geocodingTelemetry', () => ({ getDefaultTelemetry: () => ({ recordReference: jest.fn() }) }));
jest.mock('../config/connection', () => {
  const Sequelize = require('sequelize');
  return new Sequelize('unused', 'unused', 'unused', { dialect: 'mysql', logging: false });
});
const { Downloads, Countries } = require('../models');
const getCountryCode = mockResolveCountry;
const identity = require('../services/downloadEventIdentity');
const app = express();
app.use(express.json());
app.use('/api/downloads', require('../controllers/api/moduleRoutes/downloadsRoutes'));
const eventId = 'a1b2c3d4-1111-4111-8111-111111111111';
const body = () => ({ event_id: eventId, module_id: 7, user_id: 9, latitude: 1.25, longitude: 36.5 });
const row = values => ({ ...values, toJSON() { return { ...values }; } });
const post = data => request(app).post('/api/downloads').send(data);

beforeEach(() => {
  jest.resetAllMocks();
  Downloads.findOne.mockResolvedValue(null);
  getCountryCode.mockResolvedValue({ outcome: 'resolved', countryCode: 'KE' });
  Countries.findOne.mockResolvedValue({ id: 1 });
  Downloads.create.mockImplementation(async values => row({ id: 12, download_date: 1790000000, ...values }));
});

test.each([undefined, null])('legacy event_id=%s still inserts every delivery with original response', async event_id => {
  const payload = { ...body(), event_id };
  const first = await post(payload), second = await post(payload);
  expect(first.status).toBe(200); expect(second.status).toBe(200);
  expect(Downloads.create).toHaveBeenCalledTimes(2);
  expect(Downloads.findOne).not.toHaveBeenCalled();
  expect(Downloads.create.mock.calls[0][0]).toEqual({ module_id: 7, user_id: 9,
    latitude: 1.25, longitude: 36.5, country_code: 'KE', country_id: 1 });
  expect(first.body.id).toBe(12);
});

test('first UUID submission preserves enrichment and 200 row response; internal hash is hidden', async () => {
  const result = await post({ ...body(), event_id: eventId.toUpperCase(), event_payload_hash: 'untrusted' });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ id: 12, module_id: 7, event_id: eventId, country_id: 1, country_code: 'KE' });
  expect(result.body).not.toHaveProperty('event_payload_hash');
  expect(Downloads.create.mock.calls[0][0]).toMatchObject(identity.identify(body()));
});

test.each([
  {},
  { latitude: null, longitude: null },
  { latitude: null, longitude: null, country_id: null, country_code: null },
  { latitude: null, country_code: null },
])('anonymous event without geographic information succeeds: %j', async location => {
  // A network outage must not affect events that need no location enrichment.
  getCountryCode.mockRejectedValue(new Error('external networking unavailable'));
  const payload = { module_id: 7, event_id: eventId, ...location };
  const first = await post(payload);
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ id: 12, event_id: eventId, module_id: 7,
    latitude: null, longitude: null, country_id: null, country_code: null });
  expect(first.body).not.toHaveProperty('event_payload_hash');
  const saved = Downloads.create.mock.calls[0][0];
  expect(saved.user_id).toBeUndefined();
  expect(saved).toMatchObject(identity.identify(payload));
  Downloads.findOne.mockResolvedValue(row({ id: 12, download_date: 1790000000, ...saved }));
  const retry = await post(payload);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);
  expect(Downloads.create).toHaveBeenCalledTimes(1);
  expect(getCountryCode).not.toHaveBeenCalled();
  expect(Countries.findOne).not.toHaveBeenCalled();
});

test.each([undefined, null])('legacy no-location requests with event_id=%s still insert each delivery', async event_id => {
  const payload = { module_id: 7, event_id };
  expect((await post(payload)).status).toBe(200);
  expect((await post(payload)).status).toBe(200);
  expect(Downloads.create).toHaveBeenCalledTimes(2);
  expect(Downloads.create.mock.calls[0][0]).toMatchObject({ latitude: null,
    longitude: null, country_id: null, country_code: null });
  expect(Downloads.findOne).not.toHaveBeenCalled();
  expect(getCountryCode).not.toHaveBeenCalled();
  expect(Countries.findOne).not.toHaveBeenCalled();
});

test('explicit country without coordinates retains country resolution', async () => {
  const response = await post({ module_id: 7, event_id: eventId, country_code: 'ke' });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ country_code: 'KE', country_id: 1 });
  expect(Countries.findOne).toHaveBeenCalledWith({ where: { code: 'KE' } });
  expect(getCountryCode).not.toHaveBeenCalled();
});

test.each([undefined, eventId])('zero coordinates still use geocoding (event_id=%s)', async event_id => {
  expect((await post({ module_id: 7, event_id, latitude: 0, longitude: 0 })).status).toBe(200);
  expect(getCountryCode).toHaveBeenCalledWith(event_id ? { latitude: '0.00000000', longitude: '0.00000000' } : { latitude: 0, longitude: 0 });
});

test('identical retry replays original row without geocoding, lookup or insert', async () => {
  const original = row({ id: 1, download_date: 123, ...identity.identify(body()), country_code: 'KE' });
  Downloads.findOne.mockResolvedValue(original);
  const result = await post(body());
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ id: 1, download_date: 123, event_id: eventId, country_code: 'KE' });
  expect(getCountryCode).not.toHaveBeenCalled(); expect(Countries.findOne).not.toHaveBeenCalled();
  expect(Downloads.create).not.toHaveBeenCalled();
});

test.each(['module_id', 'package_id', 'user_id', 'latitude', 'longitude', 'country_id', 'country_code'])
('changed %s conflicts without creating or enriching', async field => {
  Downloads.findOne.mockResolvedValue(row({ ...identity.identify(body()) }));
  const result = await post({ ...body(), [field]: field === 'country_code' ? 'UG' : 88 });
  expect(result.status).toBe(409);
  expect(Downloads.create).not.toHaveBeenCalled(); expect(getCountryCode).not.toHaveBeenCalled();
});

test.each(['', 'not-a-uuid', 123, {}, [], '00000000-0000-0000-0000-000000000000',
  'a1b2c3d4-1111-4111-7111-111111111111', ' ' + eventId])('invalid UUID %j returns 400 before all work', async event_id => {
  expect((await post({ ...body(), event_id })).status).toBe(400);
  expect(Downloads.create).not.toHaveBeenCalled(); expect(Downloads.findOne).not.toHaveBeenCalled();
  expect(getCountryCode).not.toHaveBeenCalled();
});

test('hash normalizes numeric representations and absent/null values, not event timestamps or unknown fields', () => {
  expect(identity.identify({ ...body(), module_id: '7', latitude: '1.25000000', package_id: null,
    download_date: 12, unrelated: 'ignored' })).toEqual(identity.identify(body()));
});

test('country case and eight-decimal precision share persisted canonical values and replay', async () => {
  const first = { ...body(), country_code: 'ke', latitude: 1.234567891, longitude: '-36.123456781' };
  const result = await post(first);
  expect(result.status).toBe(200);
  expect(Countries.findOne).toHaveBeenCalledWith({ where: { code: 'KE' } });
  const saved = Downloads.create.mock.calls[0][0];
  expect(saved).toMatchObject({ country_code: 'KE', latitude: '1.23456789', longitude: '-36.12345678' });
  expect(identity.identify(saved).event_payload_hash).not.toBe(saved.event_payload_hash);
  // Server country_id is enrichment, not part of the submitted identity.
  expect(identity.identify({ ...saved, country_id: undefined }).event_payload_hash).toBe(saved.event_payload_hash);
  Downloads.findOne.mockResolvedValue(row({ id: 12, ...saved }));
  const retry = await post({ ...first, country_code: 'KE', latitude: '1.23456789', longitude: -36.12345678 });
  expect(retry.status).toBe(200);
  expect(Downloads.create).toHaveBeenCalledTimes(1);
});

test.each([
  ['1.2345678949', '1.23456789'], ['1.234567895', '1.23456790'],
  ['-1.2345678949', '-1.23456789'], ['-1.234567895', '-1.23456790'],
  ['9.999999995', '10.00000000'], ['-9.999999995', '-10.00000000'],
  ['-0.0000000049', '0.00000000'], ['-0.000000005', '-0.00000001'],
  ['5e-9', '0.00000001'], ['1.25', '1.25000000'],
])('decimal boundary %s canonicalizes to %s for both coordinates', (value, expected) => {
  expect(identity.canonicalize({ latitude: value, longitude: value })).toMatchObject({ latitude: expected, longitude: expected });
  expect(identity.identify({ ...body(), latitude: value })).toEqual(identity.identify({ ...body(), latitude: expected }));
});

test('coordinates on opposite sides of a rounding boundary and different countries remain conflicts', async () => {
  Downloads.findOne.mockResolvedValue(row(identity.identify({ ...body(), latitude: '1.2345678949', country_code: 'ke' })));
  expect((await post({ ...body(), latitude: '1.234567895', country_code: 'KE' })).status).toBe(409);
  expect((await post({ ...body(), latitude: '1.2345678949', country_code: 'UG' })).status).toBe(409);
  expect(Downloads.create).not.toHaveBeenCalled();
});

test('omitted and null optional values replay equivalently after normalization', async () => {
  const original = { event_id: eventId, module_id: 7 };
  Downloads.findOne.mockResolvedValue(row({ id: 12, ...identity.identify(original) }));
  expect((await post({ ...original, package_id: null, user_id: null, latitude: null,
    longitude: null, country_id: null, country_code: null })).status).toBe(200);
  expect(Downloads.create).not.toHaveBeenCalled();
});

test('geocoding uses canonical coordinates and normalizes its country result before lookup/storage', async () => {
  getCountryCode.mockResolvedValue({ outcome: 'resolved', countryCode: 'ke' });
  expect((await post({ ...body(), latitude: '1.234567895' })).status).toBe(200);
  expect(getCountryCode).toHaveBeenCalledWith({ latitude: '1.23456790', longitude: '36.50000000' });
  expect(Countries.findOne).toHaveBeenCalledWith({ where: { code: 'KE' } });
  expect(Downloads.create.mock.calls[0][0].country_code).toBe('KE');
});

test('legacy requests retain lowercase country and unrounded coordinates', async () => {
  const payload = { ...body(), event_id: undefined, country_code: 'ke', latitude: '1.234567895' };
  expect((await post(payload)).status).toBe(200);
  expect(Countries.findOne).toHaveBeenCalledWith({ where: { code: 'ke' } });
  expect(Downloads.create.mock.calls[0][0]).toMatchObject({ country_code: 'ke', latitude: '1.234567895', longitude: 36.5 });
});

test.each([false, true])('concurrent duplicate delivery uses unique violation arbitration (conflict=%s)', async conflict => {
  let winner;
  // Force both preliminary reads to miss; only the database constraint decides.
  Downloads.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    .mockImplementation(async () => winner);
  Downloads.create.mockImplementation(async values => {
    if (!winner) { winner = row({ id: 1, download_date: 123, ...values }); return winner; }
    throw new UniqueConstraintError({ message: 'duplicate event ID' });
  });
  const results = await Promise.all([post(body()), post({ ...body(), ...(conflict ? { module_id: 8 } : {}) })]);
  expect(results.map(result => result.status).sort()).toEqual(conflict ? [200, 409] : [200, 200]);
  expect(Downloads.create).toHaveBeenCalledTimes(2);
  if (!conflict) expect(results[0].body).toEqual(results[1].body);
  expect(results.filter(result => result.body.id === 1)).toHaveLength(conflict ? 1 : 2);
});

test('unrelated unique violation and ordinary storage failures are not acknowledged', async () => {
  Downloads.create.mockRejectedValueOnce(new UniqueConstraintError({ message: 'other constraint' }));
  expect((await post(body())).status).toBe(500);
  Downloads.create.mockRejectedValueOnce(new Error('storage failed'));
  expect((await post(body())).status).toBe(500);
});

test('existing payload validation still rejects the first submission', async () => {
  Downloads.create.mockRejectedValueOnce(new Error('Either module_id or package_id must be provided.'));
  expect((await post({ event_id: eventId })).status).toBe(500);
});

test('legacy rows with null IDs never match a UUID, and a missing fingerprint fails closed', async () => {
  expect((await post(body())).status).toBe(200);
  expect(Downloads.findOne.mock.calls[0][0].where).toEqual({ event_id: eventId });
  Downloads.findOne.mockResolvedValue(row({ event_id: eventId, event_payload_hash: null }));
  expect((await post(body())).status).toBe(409);
});

test('real model preserves nullable IDs and original module validation; normal reads omit fingerprints', async () => {
  const Model = require('../models/moduleModels/downloads');
  const db = require('../config/connection');
  await expect(Model.build({ module_id: 7, event_id: null }).validate()).resolves.toBeDefined();
  await expect(Model.build({ module_id: 7, event_id: eventId }).validate()).resolves.toBeDefined();
  await expect(Model.build({ event_id: eventId }).validate()).rejects.toThrow('Either module_id or package_id');
  await expect(Model.build({ module_id: 7, event_id: 'bad' }).validate()).rejects.toThrow();
  expect(Model.rawAttributes.event_id.allowNull).toBe(true);
  for (const field of ['latitude', 'longitude', 'country_id', 'country_code']) {
    expect(Model.rawAttributes[field].allowNull).toBe(true);
  }
  expect(Model.options.indexes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'downloads_event_id_unique', unique: true, fields: ['event_id'] }),
  ]));
  const execute = jest.spyOn(db, 'query').mockResolvedValue([]);
  try {
    await Model.findAll();
    expect(execute.mock.calls[0][0]).not.toContain('event_payload_hash');
    execute.mockClear();
    await Model.findOne({ where: { event_id: eventId }, attributes: { include: ['event_payload_hash'] } });
    expect(execute.mock.calls[0][0]).toContain('event_payload_hash');
  } finally { execute.mockRestore(); await db.close(); }
});

test('migration adds nullable identity/hash and unique index atomically, rollback touches no event rows', async () => {
  const migration = require('../migrations/20261121000000-add-download-event-id');
  const query = jest.fn().mockResolvedValue(undefined);
  await migration.up({ sequelize: { query } });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).toContain('ADD COLUMN `event_id` VARCHAR(36) NULL');
  expect(query.mock.calls[0][0]).toContain('ADD UNIQUE INDEX `downloads_event_id_unique` (`event_id`)');
  query.mockClear();
  await migration.down({ sequelize: { query } });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).toContain('DROP INDEX `downloads_event_id_unique`');
  expect(query.mock.calls[0][0]).not.toMatch(/DELETE|TRUNCATE|DROP TABLE/);
});
