const { selectBrowserKey, selectGeocodingKey } = require('../config/googleApiKeys');
const { createGeocodingService } = require('../services/geocodingService');
const { createGeocodingProtection } = require('../services/geocodingProtection');
const { createGeocodingTelemetry } = require('../services/geocodingTelemetry');
const browser = 'synthetic-browser-canary', backend = 'synthetic-backend-canary', legacy = 'synthetic-legacy-canary';
const combinations = [
  [{ GOOGLE_API_KEY: legacy }, legacy, legacy],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: browser }, browser, legacy],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_GEOCODING_API_KEY: backend }, legacy, backend],
  [{ GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: browser, GOOGLE_GEOCODING_API_KEY: backend }, browser, backend],
  [{}, undefined, undefined],
  [{ GOOGLE_MAPS_BROWSER_API_KEY: browser }, browser, undefined],
  [{ GOOGLE_GEOCODING_API_KEY: backend }, undefined, backend],
  [{ GOOGLE_MAPS_BROWSER_API_KEY: browser, GOOGLE_GEOCODING_API_KEY: backend }, browser, backend],
];
test.each(combinations)('independent selection %#', (environment, browserKey, backendKey) => {
  expect(selectBrowserKey(environment)).toBe(browserKey); expect(selectGeocodingKey(environment)).toBe(backendKey);
});
test.each(['', ' ', '\t\n', null, undefined, 123, {}])('present invalid dedicated value %# never falls back', value => {
  expect(selectBrowserKey({ GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: value, GOOGLE_GEOCODING_API_KEY: backend })).toBeUndefined();
  expect(selectGeocodingKey({ GOOGLE_API_KEY: legacy, GOOGLE_GEOCODING_API_KEY: value, GOOGLE_MAPS_BROWSER_API_KEY: browser })).toBeUndefined();
});
test('one invalid consumer does not disable the other', () => {
  const environment = { GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: '', GOOGLE_GEOCODING_API_KEY: backend };
  expect(selectBrowserKey(environment)).toBeUndefined(); expect(selectGeocodingKey(environment)).toBe(backend);
  environment.GOOGLE_MAPS_BROWSER_API_KEY = browser; environment.GOOGLE_GEOCODING_API_KEY = '';
  expect(selectBrowserKey(environment)).toBe(browser); expect(selectGeocodingKey(environment)).toBeUndefined();
});
test('selectors never read the opposite dedicated consumer', () => {
  expect(selectBrowserKey({ GOOGLE_MAPS_BROWSER_API_KEY: browser, get GOOGLE_GEOCODING_API_KEY() { throw new Error('cross read'); } })).toBe(browser);
  expect(selectGeocodingKey({ GOOGLE_GEOCODING_API_KEY: backend, get GOOGLE_MAPS_BROWSER_API_KEY() { throw new Error('cross read'); } })).toBe(backend);
});
test('surrounding whitespace is trimmed; unusable legacy values are missing', () => {
  expect(selectBrowserKey({ GOOGLE_MAPS_BROWSER_API_KEY: ` ${browser} ` })).toBe(browser);
  expect(selectGeocodingKey({ GOOGLE_GEOCODING_API_KEY: ` ${backend} ` })).toBe(backend);
  expect(selectBrowserKey({ GOOGLE_API_KEY: ' ' })).toBeUndefined();
});
test.each(combinations)('default backend provider respects configuration %#', async (environment, browserKey, backendKey) => {
  const fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] })));
  const service = createGeocodingService({ environment, fetch, protection: createGeocodingProtection(), telemetry: {} });
  const outcome = await service.resolveCountry({ latitude: 0, longitude: 0 });
  expect(outcome.outcome).toBe(backendKey ? 'no_usable_country' : 'missing_configuration');
  if (backendKey) {
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(new URL(url).searchParams.get('key')).toBe(backendKey); expect(options.redirect).toBe('manual');
    expect(new URL(url).searchParams.get('key')).not.toBe(browser);
  } else expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(outcome)).not.toMatch(/synthetic|canary|https/);
});
test.each(['', ' \t '])('invalid dedicated backend skips external requests despite valid legacy', async value => {
  const fetch = jest.fn();
  const service = createGeocodingService({ environment: { GOOGLE_API_KEY: legacy, GOOGLE_GEOCODING_API_KEY: value },
    fetch, protection: createGeocodingProtection(), telemetry: {} });
  expect((await service.resolveCountry({ latitude: 0, longitude: 0 })).outcome).toBe('missing_configuration');
  expect(fetch).not.toHaveBeenCalled();
});
test('separated credentials do not enter logs, outcomes, telemetry or protection state', async () => {
  let clock = 0;
  const entries = [];
  const telemetry = createGeocodingTelemetry({ now: () => clock, logger: entry => entries.push(entry),
    setTimeout: () => ({ unref() {} }), clearTimeout() {} });
  const protection = createGeocodingProtection({ now: () => clock, onTransition: telemetry.recordTransition });
  telemetry.setStateProvider(protection.snapshot);
  const environment = { GOOGLE_API_KEY: legacy, GOOGLE_MAPS_BROWSER_API_KEY: browser, GOOGLE_GEOCODING_API_KEY: backend };
  const fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify({ status: 'REQUEST_DENIED', error_message: `${backend} ${browser} ${legacy}` })));
  const service = createGeocodingService({ environment, fetch, now: () => clock, protection, telemetry });
  try {
    const outcome = await service.resolveCountry({ latitude: 0, longitude: 0 });
    clock = 60000; telemetry.flush();
    expect(JSON.stringify([outcome, entries, protection.snapshot()])).not.toMatch(/synthetic|canary|https/);
    expect(entries.some(entry => entry.event === 'summary' && entry.attempts === 1)).toBe(true);
  } finally { telemetry.dispose(); }
});
