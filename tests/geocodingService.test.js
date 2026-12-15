const { createGeocodingService: createService, validateCoordinates, classifyHttp, classifyGoogle } = require('../services/geocodingService');
const { createGeocodingProtection } = require('../services/geocodingProtection');
// Each isolated foundation test owns protection; production factories share it.
const createGeocodingService = (dependencies, policy) => createService({
  protection: createGeocodingProtection({ now: dependencies.now || (() => Date.now()) }),
  telemetry: {}, ...dependencies,
}, policy);
const country = code => ({ types: ['political', 'country'], short_name: code });
const ok = (...components) => ({ status: 'OK', results: [{ address_components: components }] });
const response = (data = ok(country('KE')), status = 200) => new Response(JSON.stringify(data), { status });
const input = { latitude: 1.25, longitude: 36.5 };
let fetchMock, service, lifecycle;
beforeEach(() => {
  jest.useFakeTimers();
  fetchMock = jest.fn().mockImplementation(async () => response());
  lifecycle = [];
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'canary-secret',
    now: () => Date.now(), random: () => 0, onTransportStart: event => lifecycle.push(event.settled) });
});
afterEach(() => { jest.useRealTimers(); });
const run = async (value = input) => {
  const pending = service.resolveCountry(value);
  await jest.runAllTimersAsync();
  return pending;
};

test.each([{}, { latitude: 1 }, { latitude: null, longitude: 2 }, { latitude: 1, longitude: null }])('missing pair %j', async value => {
  expect((await run(value)).outcome).toBe('missing_coordinates'); expect(fetchMock).not.toHaveBeenCalled();
});
test.each(['', ' ', true, [], {}, '1x', '0x10', NaN, Infinity, -Infinity, 91, -91])('invalid latitude %j', async latitude => {
  expect((await run({ ...input, latitude })).outcome).toBe('invalid_coordinates'); expect(fetchMock).not.toHaveBeenCalled();
});
test.each([181, -181])('longitude range %s', longitude => expect(validateCoordinates({ ...input, longitude })).toMatchObject({ outcome: 'invalid_coordinates' }));
test.each([[0, 0], [-90, -180], [90, 180], [' 1.25e1 ', '-.5'], ['+0', '-0']])('valid pair %s %s', async (latitude, longitude) => {
  expect((await run({ latitude, longitude })).outcome).toBe('resolved');
});
test.each([
  [ok(country('ke')), 'resolved'],
  [ok({ types: ['locality'], short_name: 'Town' }, country('KE')), 'resolved'],
  [ok(country('KE'), country('ke')), 'resolved'],
  [ok(country('KE'), country('UG')), 'geographic_conflict'],
  [ok(country('KEN')), 'malformed_response'], [ok(), 'no_usable_country'],
  [{ status: 'OK', results: [] }, 'no_usable_country'],
  [{ status: 'OK' }, 'malformed_response'], [{ status: 'OK', results: [null] }, 'malformed_response'],
  [ok({ short_name: 'KE' }), 'malformed_response'], [null, 'malformed_response'],
  [{}, 'malformed_response'], [{ status: 'untrusted-canary' }, 'malformed_response'],
  [{ status: ['REQUEST_DENIED'] }, 'malformed_response'],
  [{ status: 'ZERO_RESULTS' }, 'no_usable_country'],
  [{ status: 'REQUEST_DENIED' }, 'authorization_denied'],
  [{ status: 'OVER_QUERY_LIMIT' }, 'quota_limited'],
  [{ status: 'OVER_DAILY_LIMIT' }, 'configuration_or_daily_limit'],
  [{ status: 'INVALID_REQUEST' }, 'invalid_request'],
  [{ status: 'UNKNOWN_ERROR' }, 'temporary_upstream_failure'],
])('response classification %j', (data, outcome) => expect(classifyGoogle(data).outcome).toBe(outcome));
test.each([[401, 'authorization_denied'], [403, 'authorization_denied'], [429, 'quota_limited'],
  [408, 'temporary_upstream_failure'], [500, 'temporary_upstream_failure'], [502, 'temporary_upstream_failure'],
  [503, 'temporary_upstream_failure'], [504, 'temporary_upstream_failure'], [400, 'http_failure'],
  [301, 'http_failure'], [404, 'http_failure'], [501, 'http_failure']])('HTTP %s', (status, outcome) => expect(classifyHttp(status).outcome).toBe(outcome));
test('configuration prevents requests', async () => {
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => ' ' });
  expect((await run()).outcome).toBe('missing_configuration'); expect(fetchMock).not.toHaveBeenCalled();
});
test('success uses fixed destination, encoded parameters, manual redirects and no sensitive result', async () => {
  const value = await run();
  expect(value).toMatchObject({ outcome: 'resolved', countryCode: 'KE', attempts: 1, retryable: false, httpStatus: 200, providerStatus: 'OK', cooldownKind: null });
  const [url, options] = fetchMock.mock.calls[0];
  expect(new URL(url).origin).toBe('https://maps.googleapis.com');
  expect(new URL(url).searchParams.get('key')).toBe('canary-secret');
  expect(options.redirect).toBe('manual');
  expect(JSON.stringify(value)).not.toMatch(/canary|36\.5|1\.25|https/);
  expect(jest.getTimerCount()).toBe(0);
});
test.each([403, 429, 302, 400])('permanent HTTP %s is not retried', async status => {
  fetchMock.mockImplementation(async () => response({}, status));
  expect((await run()).attempts).toBe(1);
});
test('transient followed by success', async () => {
  fetchMock.mockResolvedValueOnce(response({}, 503));
  expect(await run()).toMatchObject({ outcome: 'resolved', attempts: 2, durationMs: 250 });
});
test('maximum attempts', async () => {
  fetchMock.mockRejectedValue(new TypeError('canary-url-secret'));
  expect(await run()).toMatchObject({ outcome: 'network_failure', attempts: 2 });
});
test('unexpected errors propagate', async () => {
  fetchMock.mockRejectedValue(new Error('programming failure'));
  await expect(service.resolveCountry(input)).rejects.toThrow('programming failure');
  expect(jest.getTimerCount()).toBe(0);
});
test('connection abort settles and permits retry', async () => {
  fetchMock.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  }));
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 2, durationMs: 4250 });
  await Promise.all(lifecycle); expect(jest.getTimerCount()).toBe(0);
});
test.each(['resolve', 'reject'])('ignored abort retains settlement and handles late %s', async action => {
  let resolve, reject, settled = false;
  fetchMock.mockImplementation(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
  const value = await run();
  expect(value).toMatchObject({ outcome: 'timeout', attempts: 1 });
  lifecycle[0].then(() => { settled = true; }); await Promise.resolve(); expect(settled).toBe(false);
  if (action === 'resolve') resolve(response()); else reject(new TypeError('late canary'));
  await lifecycle[0]; expect(settled).toBe(true); expect(jest.getTimerCount()).toBe(0);
});
test('body timeout and late settlement', async () => {
  let complete;
  const reader = { read: () => new Promise(resolve => { complete = resolve; }), releaseLock: jest.fn(), cancel: jest.fn().mockResolvedValue() };
  fetchMock.mockResolvedValue({ status: 200, body: { getReader: () => reader } });
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 1 });
  complete({ done: true }); await lifecycle[0]; expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  expect(reader.cancel).toHaveBeenCalledTimes(1);
});
test('body rejection is transient', async () => {
  fetchMock.mockResolvedValue({ status: 200, body: { getReader: () => ({ read: async () => { throw new TypeError('body canary'); }, releaseLock() {} }) } });
  expect(await run()).toMatchObject({ outcome: 'network_failure', attempts: 2 });
});
test.each(['not json canary', 'x'.repeat(256 * 1024 + 1)])('malformed or oversized body', async body => {
  fetchMock.mockImplementation(async () => new Response(body));
  expect(await run()).toMatchObject({ outcome: 'malformed_response', attempts: 1 });
});
test('insufficient remaining budget prevents retry', async () => {
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'key', now: () => Date.now() }, { totalBudgetMs: 400 });
  fetchMock.mockResolvedValue(response({}, 503));
  expect(await run()).toMatchObject({ outcome: 'temporary_upstream_failure', attempts: 1 });
});
test.each([0, 0.999999])('jitter bounds %s', async random => {
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'key', now: () => Date.now(), random: () => random });
  fetchMock.mockResolvedValueOnce(response({}, 503));
  expect((await run()).durationMs).toBe(random === 0 ? 250 : 500);
});
test('deadline after parsing is checked', async () => {
  let clock = 0;
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'key', now: () => clock });
  fetchMock.mockImplementation(async () => { clock = 5001; return response(); });
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 1 });
});
test('privacy: no logs or raw error/body in results', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    fetchMock.mockResolvedValue(response({ status: 'REQUEST_DENIED', error_message: 'canary-secret https://private 36.5 user uuid' }));
    expect(JSON.stringify(await run())).not.toMatch(/canary|private|36\.5|uuid|error_message/);
    expect(log).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
  } finally { log.mockRestore(); error.mockRestore(); }
});

test.each(['ZERO_RESULTS', 'REQUEST_DENIED', 'OVER_QUERY_LIMIT', 'OVER_DAILY_LIMIT', 'INVALID_REQUEST', 'unexpected'])('provider %s is not retried', async status => {
  fetchMock.mockImplementation(async () => response({ status }));
  expect((await run()).attempts).toBe(1);
});
test('provider transient status retries', async () => {
  fetchMock.mockResolvedValueOnce(response({ status: 'UNKNOWN_ERROR' }));
  expect(await run()).toMatchObject({ outcome: 'resolved', attempts: 2 });
});
test('body cancellation settlement remains reserved', async () => {
  let complete;
  const cancel = jest.fn(() => new Promise(resolve => { complete = resolve; }));
  fetchMock.mockResolvedValue({ status: 503, body: { cancel } });
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 1 });
  let settled = false;
  lifecycle[0].then(() => { settled = true; }); await Promise.resolve(); expect(settled).toBe(false);
  complete(); await lifecycle[0]; expect(cancel).toHaveBeenCalledTimes(1);
});
test('abort body read settles, releases lock and retries', async () => {
  const releaseLock = jest.fn();
  fetchMock.mockImplementation(async (url, { signal }) => ({ status: 200, body: { getReader: () => ({
    read: () => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })),
    releaseLock,
  }) } }));
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 2 });
  expect(releaseLock).toHaveBeenCalledTimes(2); expect(jest.getTimerCount()).toBe(0);
});
test('retry delay is canceled at total deadline', async () => {
  const remove = jest.fn();
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'key', now: () => Date.now(),
    delay: (ms, signal) => new Promise(resolve => {
      const done = () => { signal.removeEventListener('abort', done); remove(); resolve(); };
      signal.addEventListener('abort', done, { once: true });
    }),
  });
  fetchMock.mockResolvedValue(response({}, 503));
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 1, durationMs: 5000 });
  expect(remove).toHaveBeenCalledTimes(1); expect(jest.getTimerCount()).toBe(0);
});
test('deadline limits second attempt to remaining budget', async () => {
  service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'key', now: () => Date.now(), random: () => 0 }, { totalBudgetMs: 3000 });
  fetchMock.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError')), { once: true });
  }));
  expect(await run()).toMatchObject({ outcome: 'timeout', attempts: 2, durationMs: 3000 });
});
test('network exception canary is discarded', async () => {
  fetchMock.mockRejectedValue(new TypeError('https://canary?key=canary coordinates=1.25,36.5 uuid=user'));
  expect(JSON.stringify(await run())).not.toMatch(/canary|coordinates|uuid|user|https/);
});
test('retry listener is removed and parameters are encoded', async () => {
  const remove = jest.spyOn(AbortSignal.prototype, 'removeEventListener');
  try {
    service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'synthetic&key=+/?', now: () => Date.now(), random: () => 0 });
    fetchMock.mockResolvedValueOnce(response({}, 503));
    expect((await run()).outcome).toBe('resolved');
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('key')).toBe('synthetic&key=+/?');
    expect(remove.mock.calls.some(([name]) => name === 'abort')).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  } finally { remove.mockRestore(); }
});
