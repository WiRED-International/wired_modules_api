const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createGoogleAPIKeyRouter } = require('../controllers/api/googleAPIKeyRoute');
const browser = 'synthetic-browser-canary', backend = 'synthetic-backend-canary', legacy = 'synthetic-legacy-canary';
const app = environment => { const instance = express(); instance.use('/api/googleAPIKey', createGoogleAPIKeyRouter({ environment })); return instance; };
const get = (environment, roleId = 3) => request(app(environment)).get('/api/googleAPIKey')
  .set('Authorization', `Bearer ${jwt.sign({ id: 1, roleId }, 'test-secret')}`);
test.each([
  [{ GOOGLE_API_KEY: legacy }, legacy],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: browser }, browser],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_GEOCODING_API_KEY: backend }, legacy],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: browser, GOOGLE_GEOCODING_API_KEY: backend }, browser],
  [{ GOOGLE_MAPS_BROWSER_API_KEY: browser, GOOGLE_GEOCODING_API_KEY: backend }, browser],
])('super admin gets only selected browser property %#', async (environment, key) => {
  const response = await get(environment);
  expect(response.status).toBe(200); expect(response.body).toEqual({ googleAPIKey: key });
  expect(response.headers['cache-control']).toBe('no-store'); expect(JSON.stringify(response.body)).not.toContain(backend);
});
test.each([{}, { GOOGLE_GEOCODING_API_KEY: backend },
  { GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: '' },
  { GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: ' \t ' },
  { GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: null }])('missing or invalid browser config is sanitized %#', async environment => {
  const response = await get(environment);
  expect(response.status).toBe(500); expect(response.body).toEqual({ message: 'Map configuration is unavailable.' });
  expect(JSON.stringify(response.body)).not.toMatch(/synthetic|canary|GOOGLE/);
});
test('unauthenticated requests never read configuration', async () => {
  const read = jest.fn(); const environment = { get GOOGLE_API_KEY() { read(); return legacy; } };
  expect((await request(app(environment)).get('/api/googleAPIKey')).status).toBe(401); expect(read).not.toHaveBeenCalled();
});
test.each([1, 2, 4, '3', undefined])('unauthorized role %s cannot read keys', async roleId => {
  const read = jest.fn(); const environment = { get GOOGLE_API_KEY() { read(); return legacy; } };
  expect((await get(environment, roleId === undefined ? null : roleId)).status).toBe(403); expect(read).not.toHaveBeenCalled();
});
test('unexpected configuration error reveals no details in logs or response', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const environment = { get GOOGLE_MAPS_BROWSER_API_KEY() { throw new Error(`${backend} ${legacy} https://secret`); } };
  try {
    const response = await get(environment);
    expect(response.status).toBe(500);
    expect(JSON.stringify([response.body, log.mock.calls])).not.toMatch(/synthetic|canary|https|secret/);
  } finally { log.mockRestore(); }
});
