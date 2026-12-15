const { ConnectionError, ConnectionAcquireTimeoutError, DatabaseError, TimeoutError, ValidationError } = require('sequelize');
const { createDownloadCountryAttribution } = require('../services/downloadCountryAttribution');
let countries, geocodingService, telemetry, attribute;
beforeEach(() => {
  countries = { findOne: jest.fn().mockResolvedValue({ id: 1 }), create: jest.fn() };
  geocodingService = { resolveCountry: jest.fn().mockResolvedValue({ outcome: 'resolved', countryCode: 'KE' }) };
  telemetry = { recordReference: jest.fn() };
  attribute = createDownloadCountryAttribution({ countries, geocodingService, telemetry }).attributeDownloadCountry;
});
test('successful Google resolution and single reference query', async () => {
  const value = await attribute({ latitude: '1.234567895', longitude: 36.5 });
  expect(value).toMatchObject({ geography: { latitude: '1.234567895', longitude: 36.5, country_code: 'KE', country_id: 1 }, source: 'google', referenceOutcome: 'resolved' });
  expect(countries.findOne).toHaveBeenCalledTimes(1); expect(countries.create).not.toHaveBeenCalled();
});
test.each([false, true])('client code bypasses geocoding, normalization event=%s', async eventIdRequest => {
  const value = await attribute({ country_code: 'ke', latitude: '1.234567895' }, { eventIdRequest });
  expect(value.geography.country_code).toBe(eventIdRequest ? 'KE' : 'ke');
  expect(value.geography.latitude).toBe('1.234567895'); expect(geocodingService.resolveCountry).not.toHaveBeenCalled();
});
test('both supplied fields remain authoritative without consistency queries', async () => {
  const value = await attribute({ country_code: 'UG', country_id: 99999 });
  expect(value.geography).toMatchObject({ country_code: 'UG', country_id: 99999 });
  expect(countries.findOne).not.toHaveBeenCalled(); expect(geocodingService.resolveCountry).not.toHaveBeenCalled();
});
test('ID only may derive code but never replaces ID or adds reference queries', async () => {
  const value = await attribute({ country_id: 99999, latitude: 0, longitude: 0 });
  expect(value.geography).toMatchObject({ country_code: 'KE', country_id: 99999 });
  expect(geocodingService.resolveCountry).toHaveBeenCalledWith({ latitude: 0, longitude: 0 });
  expect(countries.findOne).not.toHaveBeenCalled();
});
test('all absent geography skips geocoder and lookup', async () => {
  expect((await attribute({})).geography).toEqual({ latitude: null, longitude: null, country_id: null, country_code: null });
  expect(geocodingService.resolveCountry).not.toHaveBeenCalled(); expect(countries.findOne).not.toHaveBeenCalled();
});
test.each(['missing_coordinates', 'invalid_coordinates'])('ineligible outcome %s preserves persistence input', async outcome => {
  geocodingService.resolveCountry.mockResolvedValue({ outcome, countryCode: null });
  const value = await attribute({ latitude: 'invalid', longitude: null, country_id: 42 });
  expect(value.geography).toEqual({ latitude: 'invalid', longitude: null, country_code: null, country_id: 42 });
  expect(countries.findOne).not.toHaveBeenCalled();
});
test('missing reference preserves code and records fixed telemetry', async () => {
  countries.findOne.mockResolvedValue(null);
  expect(await attribute({ country_code: 'ke' })).toMatchObject({ geography: { country_code: 'ke', country_id: null }, referenceOutcome: 'missing_country_reference' });
  expect(telemetry.recordReference).toHaveBeenCalledWith('missing_country_reference');
});
test.each([new ConnectionError(new Error('private SQL')), new ConnectionAcquireTimeoutError(new Error('private')),
  new TimeoutError(new Error('private')), new DatabaseError(Object.assign(new Error('private'), { code: 'ER_LOCK_DEADLOCK' }))])('operational lookup failure %s', async error => {
  countries.findOne.mockRejectedValue(error);
  const value = await attribute({ country_code: 'KE' });
  expect(value).toMatchObject({ geography: { country_code: 'KE', country_id: null }, referenceOutcome: 'country_reference_lookup_failure' });
  expect(JSON.stringify(value)).not.toMatch(/private|SQL/);
  expect(telemetry.recordReference).toHaveBeenCalledWith('country_reference_lookup_failure');
});
test.each([new TypeError('bug'), new Error('assertion'), new ValidationError('bad query'),
  new DatabaseError(Object.assign(new Error('SQL syntax'), { code: 'ER_PARSE_ERROR' }))])('unexpected lookup failures propagate %s', async error => {
  countries.findOne.mockRejectedValue(error);
  await expect(attribute({ country_code: 'KE' })).rejects.toBe(error);
});
test('unexpected geocoder failure propagates; telemetry failure does not', async () => {
  geocodingService.resolveCountry.mockRejectedValueOnce(new Error('bug'));
  await expect(attribute({ latitude: 0, longitude: 0 })).rejects.toThrow('bug');
  countries.findOne.mockResolvedValue(null); telemetry.recordReference.mockImplementation(() => { throw new Error('logger'); });
  expect((await attribute({ country_code: 'KE' })).referenceOutcome).toBe('missing_country_reference');
});
