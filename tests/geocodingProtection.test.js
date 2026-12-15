const { createGeocodingProtection, getDefaultProtection } = require('../services/geocodingProtection');
const { createGeocodingService } = require('../services/geocodingService');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
let clock, protection, transitions;
beforeEach(() => {
  clock = 0; transitions = [];
  protection = createGeocodingProtection({ now: () => clock, onTransition: event => transitions.push(event) });
});
test('five reservations, immediate sixth fallback, no double release', () => {
  const leases = Array.from({ length: 5 }, () => protection.acquire().lease);
  expect(protection.acquire().fallback.outcome).toBe('concurrency_limited');
  expect(protection.snapshot().activeReservations).toBe(5);
  leases[0].finish('resolved'); leases[0].finish('resolved');
  expect(protection.snapshot().activeReservations).toBe(4);
  const next = protection.acquire().lease;
  leases.slice(1).forEach(lease => lease.finish('resolved')); next.finish('resolved');
  expect(protection.snapshot().activeReservations).toBe(0);
});
test.each(['resolve', 'reject'])('all transports must settle, duplicated callbacks are safe: %s', async action => {
  const lease = protection.acquire().lease, first = deferred(), second = deferred();
  lease.track({ settled: first.promise }); lease.track({ settled: first.promise }); lease.track({ settled: second.promise });
  lease.finish('timeout'); first[action](); await Promise.resolve();
  expect(protection.snapshot().activeReservations).toBe(1);
  second[action](); await Promise.resolve();
  expect(protection.snapshot().activeReservations).toBe(0);
  lease.finish('timeout'); expect(protection.snapshot().activeReservations).toBe(0);
});
test('permanently unsettled transport stays occupied and reset cannot release it', () => {
  const lease = protection.acquire().lease;
  lease.track({ settled: new Promise(() => {}) }); lease.finish('timeout');
  expect(protection.snapshot().activeReservations).toBe(1);
  expect(() => protection.reset()).toThrow('Cannot reset');
});
test('token burst, exhaustion, refill and no backward clock credit', () => {
  const lease = protection.acquire().lease;
  for (let i = 0; i < 5; i++) expect(lease.beginAttempt()).toBeNull();
  expect(lease.beginAttempt().outcome).toBe('outbound_rate_limited');
  clock = 999; expect(lease.beginAttempt()).toBeTruthy();
  clock = 1000; expect(lease.beginAttempt()).toBeNull();
  clock = 0; expect(lease.beginAttempt()).toBeTruthy();
  clock = 2000; expect(lease.beginAttempt()).toBeNull(); lease.finish('resolved');
});
test('custom policy and acquisition itself never charges tokens', () => {
  protection = createGeocodingProtection({ now: () => clock }, { maxConcurrent: 1, burstCapacity: 1, refillPerSecond: 2 });
  const lease = protection.acquire().lease;
  for (let i = 0; i < 100; i++) expect(protection.acquire().fallback.outcome).toBe('concurrency_limited');
  expect(lease.beginAttempt()).toBeNull(); expect(lease.beginAttempt()).toBeTruthy();
  clock = 500; expect(lease.beginAttempt()).toBeNull(); lease.finish('resolved');
  protection.reset(); expect(protection.acquire().lease.beginAttempt()).toBeNull();
});
test.each([['authorization_denied', 'configuration', 300000], ['configuration_or_daily_limit', 'configuration', 300000], ['quota_limited', 'quota', 60000]])('cooldown and single recovery %s', (failure, kind, ms) => {
  protection.acquire().lease.finish(failure);
  expect(protection.acquire().fallback.outcome).toBe(`${kind}_cooldown`);
  clock = ms - 1; expect(protection.acquire().fallback).toBeTruthy();
  clock = ms; const probe = protection.acquire().lease;
  expect(protection.acquire().fallback.outcome).toBe(`${kind}_cooldown`);
  probe.finish('resolved'); expect(protection.snapshot()[kind]).toBe('closed');
  expect(protection.acquire().lease).toBeDefined();
});
test('permanent failure reopens and transient probe failure defers', () => {
  protection.acquire().lease.finish('authorization_denied'); clock = 300000;
  protection.acquire().lease.finish('authorization_denied'); clock += 299999;
  expect(protection.acquire().fallback).toBeTruthy(); clock++;
  protection.acquire().lease.finish('network_failure');
  clock += 4999; expect(protection.acquire().fallback).toBeTruthy(); clock++;
  expect(protection.acquire().lease).toBeDefined();
});
test('stale success and stale probe cannot close newer failures', () => {
  const stale = protection.acquire().lease, opener = protection.acquire().lease;
  opener.finish('authorization_denied'); stale.finish('resolved');
  expect(protection.snapshot().configuration).toBe('cooldown');
  clock = 300000;
  const probe = protection.acquire().lease;
  // A request admitted before opening can finish after recovery has started.
  // Simulate it with an operation admitted before another quota failure below.
  const transport = deferred(); probe.track({ settled: transport.promise });
  probe.finish('timeout'); clock += 5000;
  expect(protection.acquire().fallback.outcome).toBe('configuration_cooldown');
  transport.resolve();
});
test('simultaneous circuits require both expired; configuration wins ties', () => {
  const config = protection.acquire().lease, quota = protection.acquire().lease;
  config.finish('authorization_denied'); quota.finish('quota_limited');
  expect(protection.acquire().fallback.outcome).toBe('configuration_cooldown');
  clock = 300000;
  const probe = protection.acquire().lease;
  expect(protection.acquire().fallback.outcome).toBe('configuration_cooldown');
  probe.finish('resolved'); expect(protection.snapshot()).toMatchObject({ configuration: 'closed', quota: 'closed' });
});
test('active quota still blocks expired configuration', () => {
  const config = protection.acquire().lease, lateQuota = protection.acquire().lease;
  config.finish('authorization_denied'); clock = 299999; lateQuota.finish('quota_limited'); clock = 300000;
  expect(protection.acquire().fallback.outcome).toBe('quota_cooldown');
});
test('recovery success cannot clear failure from an older concurrent operation', () => {
  const old = protection.acquire().lease;
  protection.acquire().lease.finish('authorization_denied');
  clock = 300000;
  const probe = protection.acquire().lease;
  old.finish('authorization_denied'); probe.finish('resolved');
  expect(protection.acquire().fallback.outcome).toBe('configuration_cooldown');
  clock += 299999; expect(protection.acquire().fallback).toBeTruthy();
  clock++; protection.acquire().lease.finish('no_usable_country');
  expect(protection.snapshot().configuration).toBe('closed');
});
test('transport settlement before operation finish does not release the retry reservation', async () => {
  const lease = protection.acquire().lease, transport = deferred();
  lease.track({ settled: transport.promise }); transport.resolve(); await Promise.resolve();
  expect(protection.snapshot().activeReservations).toBe(1);
  lease.finish('resolved'); expect(protection.snapshot().activeReservations).toBe(0);
});
test('missing configuration transition recovers immediately without admission', () => {
  protection.configure(false); protection.configure(false);
  expect(protection.snapshot()).toMatchObject({ missingConfiguration: true, activeReservations: 0 });
  protection.configure(true); expect(protection.acquire().lease.beginAttempt()).toBeNull();
  expect(transitions.map(value => value.transition)).toEqual(['configuration_missing', 'configuration_available']);
});
test('transition observer failure is isolated; production protection is shared', () => {
  protection = createGeocodingProtection({ onTransition: () => { throw new Error('logger'); } });
  expect(() => protection.acquire().lease.finish('quota_limited')).not.toThrow();
  expect(getDefaultProtection()).toBe(getDefaultProtection());
});

describe('integrated service', () => {
  let fetchMock, service;
  const ok = () => new Response(JSON.stringify({ status: 'OK', results: [{ address_components: [{ types: ['country'], short_name: 'KE' }] }] }));
  beforeEach(() => {
    jest.useFakeTimers(); clock = 0;
    protection = createGeocodingProtection({ now: () => Date.now() });
    fetchMock = jest.fn().mockImplementation(async () => ok());
    service = createGeocodingService({ fetch: fetchMock, now: () => Date.now(), random: () => 0,
      keyProvider: () => 'synthetic', protection, telemetry: {} });
  });
  afterEach(() => jest.useRealTimers());
  const input = { latitude: 0, longitude: 0 };
  test('ignored abort fills capacity until late settlement', async () => {
    const transports = [];
    fetchMock.mockImplementation(() => { const next = deferred(); transports.push(next); return next.promise; });
    const pending = Array.from({ length: 5 }, () => service.resolveCountry(input));
    expect((await service.resolveCountry(input)).outcome).toBe('concurrency_limited');
    await jest.advanceTimersByTimeAsync(2000);
    expect((await Promise.all(pending)).every(value => value.outcome === 'timeout' && value.attempts === 1)).toBe(true);
    expect(protection.snapshot().activeReservations).toBe(5);
    transports[0].resolve(ok()); transports[1].reject(new TypeError('late private failure'));
    await jest.advanceTimersByTimeAsync(0);
    expect(protection.snapshot().activeReservations).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  test('retry holds reservation and consumes second token', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    const pending = service.resolveCountry(input);
    await jest.advanceTimersByTimeAsync(0);
    expect(protection.snapshot().activeReservations).toBe(1);
    await jest.advanceTimersByTimeAsync(250);
    expect(await pending).toMatchObject({ outcome: 'resolved', attempts: 2 });
    expect(protection.snapshot().activeReservations).toBe(0);
    await service.resolveCountry(input); await service.resolveCountry(input); await service.resolveCountry(input);
    expect((await service.resolveCountry(input)).outcome).toBe('outbound_rate_limited');
  });
  test('retry denied by rate and no eligibility token charges', async () => {
    protection = createGeocodingProtection({ now: () => Date.now() }, { burstCapacity: 1 });
    let key = '';
    service = createGeocodingService({ fetch: fetchMock, now: () => Date.now(), random: () => 0, keyProvider: () => key, protection, telemetry: {} });
    expect((await service.resolveCountry({})).outcome).toBe('missing_coordinates');
    expect((await service.resolveCountry({ ...input, latitude: 'bad' })).outcome).toBe('invalid_coordinates');
    expect((await service.resolveCountry(input)).outcome).toBe('missing_configuration');
    key = 'synthetic'; fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    const pending = service.resolveCountry(input); await jest.advanceTimersByTimeAsync(250);
    expect(await pending).toMatchObject({ outcome: 'outbound_rate_limited', attempts: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test('cooldown affects subsequent calls and valid key restores missing configuration', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect((await service.resolveCountry(input)).outcome).toBe('authorization_denied');
    expect((await service.resolveCountry(input)).outcome).toBe('configuration_cooldown');
    await jest.advanceTimersByTimeAsync(300000);
    expect((await service.resolveCountry(input)).outcome).toBe('resolved');
  });
  test('unexpected exception releases reservation; broken telemetry cannot change result', async () => {
    const broken = new Proxy({}, { get() { throw new Error('telemetry'); } });
    service = createGeocodingService({ fetch: fetchMock, keyProvider: () => 'synthetic', protection, telemetry: broken });
    expect((await service.resolveCountry(input)).outcome).toBe('resolved');
    fetchMock.mockRejectedValueOnce(new Error('programming'));
    await expect(service.resolveCountry(input)).rejects.toThrow('programming');
    await Promise.resolve(); expect(protection.snapshot().activeReservations).toBe(0);
  });
  test('default protection is shared across independent service factories', async () => {
    const shared = getDefaultProtection(); shared.reset();
    const transports = [];
    const fetch = jest.fn(() => { const next = deferred(); transports.push(next); return next.promise; });
    const a = createGeocodingService({ fetch, keyProvider: () => 'synthetic', telemetry: {} });
    const b = createGeocodingService({ fetch, keyProvider: () => 'synthetic', telemetry: {} });
    const pending = Array.from({ length: 5 }, () => a.resolveCountry(input));
    expect((await b.resolveCountry(input)).outcome).toBe('concurrency_limited');
    transports.forEach(value => value.resolve(ok()));
    await Promise.all(pending); shared.reset();
    expect(shared.snapshot().activeReservations).toBe(0);
  });
  test('a newly opened cooldown suppresses another operation retry without charging a token', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    const pending = service.resolveCountry(input); await jest.advanceTimersByTimeAsync(0);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    expect((await service.resolveCountry(input)).outcome).toBe('quota_limited');
    await jest.advanceTimersByTimeAsync(250);
    expect(await pending).toMatchObject({ outcome: 'quota_cooldown', attempts: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(protection.snapshot().activeReservations).toBe(0);
  });
});
