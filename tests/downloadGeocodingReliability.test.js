const express = require('express');
const request = require('supertest');
const { ConnectionError, DatabaseError, ForeignKeyConstraintError, UniqueConstraintError } = require('sequelize');
jest.mock('../models', () => ({ Downloads: { findOne: jest.fn(), create: jest.fn() },
  Countries: { findOne: jest.fn(), create: jest.fn() }, Modules: {}, Packages: {}, Users: {} }));
jest.mock('../services/geocodingService', () => ({
  ...jest.requireActual('../services/geocodingService'),
  getSharedGeocodingService: jest.fn(() => ({ resolveCountry: mockResolveCountry })),
}));
jest.mock('../services/geocodingTelemetry', () => ({ getDefaultTelemetry: () => ({ recordReference: mockRecordReference }) }));
const mockResolveCountry = jest.fn(), mockRecordReference = jest.fn();
const { Downloads, Countries } = require('../models');
const identity = require('../services/downloadEventIdentity');
const getCountryCode = require('../utils/getCountryCode');
const { getSharedGeocodingService, createGeocodingService } = require('../services/geocodingService');
const { createGeocodingProtection } = require('../services/geocodingProtection');
const app = express(); app.use(express.json());
app.use('/api/downloads', require('../controllers/api/moduleRoutes/downloadsRoutes'));
const eventId = 'a1b2c3d4-1111-4111-8111-111111111111';
const payload = () => ({ event_id: eventId, module_id: 7, latitude: 1.25, longitude: 36.5 });
const row = values => ({ ...values, toJSON: () => values });
const post = value => request(app).post('/api/downloads').send(value);
let logs;
beforeEach(() => {
  jest.clearAllMocks(); Downloads.findOne.mockReset().mockResolvedValue(null);
  Downloads.create.mockReset().mockImplementation(async values => row({ id: 12, download_date: 1790000000, ...values }));
  Countries.findOne.mockReset().mockResolvedValue({ id: 1 });
  mockResolveCountry.mockReset().mockResolvedValue({ outcome: 'resolved', countryCode: 'KE' });
  logs = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => logs.mockRestore());
test.each(['missing_configuration', 'authorization_denied', 'quota_limited', 'configuration_or_daily_limit',
  'network_failure', 'timeout', 'temporary_upstream_failure', 'malformed_response', 'no_usable_country',
  'geographic_conflict', 'concurrency_limited', 'outbound_rate_limited', 'configuration_cooldown', 'quota_cooldown',
  'missing_coordinates', 'invalid_coordinates', 'invalid_request', 'http_failure'])('%s still inserts valid event', async outcome => {
  mockResolveCountry.mockResolvedValue({ outcome, countryCode: null });
  const value = payload(), response = await post(value);
  expect(response.status).toBe(200); expect(Downloads.create).toHaveBeenCalledTimes(1);
  expect(Downloads.create.mock.calls[0][0]).toMatchObject({ latitude: '1.25000000', longitude: '36.50000000',
    country_code: null, country_id: null, ...identity.identify(value) });
  expect(response.body).toMatchObject({ id: 12, download_date: 1790000000 });
  expect(response.body).not.toHaveProperty('event_payload_hash'); expect(response.body).not.toHaveProperty('outcome');
  expect(Countries.findOne).not.toHaveBeenCalled(); expect(Countries.create).not.toHaveBeenCalled();
});
test.each([null, new ConnectionError(new Error('private SQL'))])('missing/operational reference retains code and inserts', async failure => {
  if (failure) Countries.findOne.mockRejectedValue(failure); else Countries.findOne.mockResolvedValue(null);
  const response = await post({ module_id: 7, country_code: 'ke', latitude: '1.234567895' });
  expect(response.status).toBe(200); expect(response.body).toMatchObject({ country_code: 'ke', country_id: null, latitude: '1.234567895' });
  expect(mockRecordReference).toHaveBeenCalledWith(failure ? 'country_reference_lookup_failure' : 'missing_country_reference');
});
test.each([new Error('private key URL SQL coords uuid'), new ForeignKeyConstraintError({ message: 'private foreign key' })])('actual insertion failure is never acknowledged', async error => {
  Downloads.create.mockRejectedValue(error);
  const response = await post({ ...payload(), country_code: 'KE', country_id: 99999 });
  expect(response.status).toBe(500); expect(response.body).toEqual({ message: 'Unable to record download event.' });
  expect(Downloads.create.mock.calls[0][0].country_id).toBe(99999);
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private|URL|SQL|coords|uuid|99999/);
});
test.each(['identity', 'reference', 'programming', 'SQL defect'])('%s failure remains failure', async stage => {
  if (stage === 'identity') Downloads.findOne.mockRejectedValue(new ConnectionError(new Error('private')));
  if (stage === 'reference') Countries.findOne.mockRejectedValue(new TypeError('private'));
  if (stage === 'programming') mockResolveCountry.mockRejectedValue(new Error('private'));
  if (stage === 'SQL defect') Countries.findOne.mockRejectedValue(new DatabaseError(Object.assign(new Error('private'), { code: 'ER_PARSE_ERROR' })));
  const response = await post(payload());
  expect(response.status).toBe(500); expect(Downloads.create).not.toHaveBeenCalled();
  expect(JSON.stringify([response.body, logs.mock.calls])).not.toContain('private');
});
test('client precedence and timestamp behavior survive', async () => {
  const response = await post({ ...payload(), country_code: 'ug', country_id: 42, download_date: 1 });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ country_code: 'UG', country_id: 42, download_date: 1790000000 });
  expect(Downloads.create.mock.calls[0][0]).not.toHaveProperty('download_date');
  expect(Countries.findOne).not.toHaveBeenCalled(); expect(mockResolveCountry).not.toHaveBeenCalled();
});
test('accepted unresolved event replays without re-enrichment; conflicts do no work', async () => {
  mockResolveCountry.mockResolvedValue({ outcome: 'timeout', countryCode: null });
  const first = await post(payload()); const saved = Downloads.create.mock.calls[0][0];
  expect(saved.event_payload_hash).toBe(identity.identify(payload()).event_payload_hash);
  Downloads.findOne.mockResolvedValue(row({ id: 12, download_date: 1790000000, ...saved }));
  mockResolveCountry.mockClear(); Countries.findOne.mockClear(); Downloads.create.mockClear();
  expect((await post(payload())).body).toEqual(first.body);
  expect((await post({ ...payload(), module_id: 8 })).status).toBe(409);
  expect(mockResolveCountry).not.toHaveBeenCalled(); expect(Countries.findOne).not.toHaveBeenCalled(); expect(Downloads.create).not.toHaveBeenCalled();
});
test('hash of original submission survives successful derived attribution', async () => {
  await post(payload());
  const saved = Downloads.create.mock.calls[0][0];
  expect(saved).toMatchObject({ country_code: 'KE', country_id: 1, ...identity.identify(payload()) });
  expect(identity.identify(saved).event_payload_hash).not.toBe(saved.event_payload_hash);
});
test.each([false, true])('concurrent insert winner remains authoritative even with differing enrichment (conflict=%s)', async conflict => {
  let winner;
  Downloads.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockImplementation(async () => winner);
  mockResolveCountry.mockResolvedValueOnce({ outcome: 'timeout', countryCode: null }).mockResolvedValueOnce({ outcome: 'resolved', countryCode: 'KE' });
  Downloads.create.mockImplementation(async values => {
    if (!winner) { winner = row({ id: 13, download_date: 123, ...values }); return winner; }
    throw new UniqueConstraintError({ message: 'duplicate' });
  });
  const results = await Promise.all([post(payload()), post({ ...payload(), ...(conflict ? { module_id: 8 } : {}) })]);
  expect(results.map(value => value.status).sort()).toEqual(conflict ? [200, 409] : [200, 200]);
  if (!conflict) expect(results[0].body).toEqual(results[1].body);
});
test('route and wrapper use shared service; actual production getter is singleton', async () => {
  await post(payload()); expect(await getCountryCode(0, 0)).toBe('KE');
  expect(mockResolveCountry).toHaveBeenCalledTimes(2); expect(getSharedGeocodingService).toHaveBeenCalled();
  const actual = jest.requireActual('../services/geocodingService');
  expect(actual.getSharedGeocodingService()).toBe(actual.getSharedGeocodingService());
});
test('route and wrapper share outbound token accounting', async () => {
  const fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify({ status: 'OK',
    results: [{ address_components: [{ types: ['country'], short_name: 'KE' }] }] })));
  const service = createGeocodingService({ fetch, keyProvider: () => 'synthetic', telemetry: {},
    protection: createGeocodingProtection({}, { burstCapacity: 1, refillPerSecond: 0.001 }) });
  mockResolveCountry.mockImplementation(service.resolveCountry);
  expect((await post(payload())).status).toBe(200);
  expect(await getCountryCode(0, 0)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});
test.each([['missing_configuration', null], ['authorization_denied', 403], ['quota_limited', 429],
  ['temporary_upstream_failure', 503], ['malformed_response', 200]])('real structured service %s still permits insertion', async (outcome, status) => {
  const fetch = jest.fn().mockImplementation(async () => new Response('invalid json', { status }));
  const service = createGeocodingService({ fetch, keyProvider: () => status === null ? '' : 'synthetic',
    protection: createGeocodingProtection(), telemetry: {}, delay: async () => {} });
  mockResolveCountry.mockImplementation(service.resolveCountry);
  const response = await post(payload());
  expect(response.status).toBe(200); expect(response.body.country_id).toBeNull();
  expect(Downloads.create).toHaveBeenCalledTimes(1);
  if (status === null) expect(fetch).not.toHaveBeenCalled();
});
test('real eligibility skips external requests while preserving legacy persistence values', async () => {
  const fetch = jest.fn(() => { throw new Error('unintended external call'); });
  const service = createGeocodingService({ fetch, keyProvider: () => 'synthetic', protection: createGeocodingProtection(), telemetry: {} });
  mockResolveCountry.mockImplementation(service.resolveCountry);
  const response = await post({ module_id: 7, latitude: 'invalid', longitude: null });
  expect(response.status).toBe(200); expect(response.body.latitude).toBe('invalid');
  // Database persistence is mocked here; eligibility does not assert DB validity.
  expect(fetch).not.toHaveBeenCalled();
});
test.each([{}, { GOOGLE_MAPS_BROWSER_API_KEY: 'synthetic-browser-canary' },
  { GOOGLE_API_KEY: 'synthetic-legacy-canary', GOOGLE_GEOCODING_API_KEY: ' ' }])('separated missing backend config still inserts %#', async environment => {
  const fetch = jest.fn();
  const service = createGeocodingService({ environment, fetch, protection: createGeocodingProtection(), telemetry: {} });
  mockResolveCountry.mockImplementation(service.resolveCountry);
  const response = await post(payload());
  expect(response.status).toBe(200); expect(response.body).toMatchObject({ country_code: null, country_id: null });
  expect(Downloads.create).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/synthetic|canary/);
});
