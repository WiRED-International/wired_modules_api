const { createGeocodingTelemetry, OUTCOMES, DURATIONS } = require('../services/geocodingTelemetry');
const { createGeocodingProtection } = require('../services/geocodingProtection');
const { createGeocodingService } = require('../services/geocodingService');
let telemetry, logs, state;
beforeEach(() => {
  jest.useFakeTimers(); logs = []; state = { activeReservations: 2, configuration: 'closed', quota: 'closed', missingConfiguration: false };
  telemetry = createGeocodingTelemetry({ now: () => Date.now(), logger: entry => logs.push(entry) });
  telemetry.setStateProvider(() => state);
});
afterEach(() => { telemetry.dispose(); jest.useRealTimers(); });
test('lazy timer, one aggregate per minute, fixed counters and active state', async () => {
  expect(jest.getTimerCount()).toBe(0);
  telemetry.recordOperation(); telemetry.recordAttempt(); telemetry.recordAttempt();
  telemetry.recordAttemptOutcome({ outcome: 'network_failure' }); telemetry.recordAttemptOutcome({ outcome: 'resolved' });
  telemetry.recordOutcome({ outcome: 'resolved', durationMs: 300 });
  expect(telemetry.flush()).toBe(false); await jest.advanceTimersByTimeAsync(59999); expect(logs).toEqual([]);
  await jest.advanceTimersByTimeAsync(1);
  expect(logs[0]).toMatchObject({ event: 'summary', operations: 1, attempts: 2, activeReservations: 2,
    outcomes: { resolved: 1 }, attemptOutcomes: { network_failure: 1, resolved: 1 }, durations: { under1000ms: 1 } });
  expect(Object.keys(logs[0].outcomes)).toEqual(OUTCOMES);
  expect(Object.keys(logs[0].durations)).toEqual(DURATIONS);
  expect(jest.getTimerCount()).toBe(0);
  await jest.advanceTimersByTimeAsync(600000); expect(logs).toHaveLength(1);
});
test('fixed duration boundaries and reference interfaces', async () => {
  for (const durationMs of [0, 249, 250, 999, 1000, 2499, 2500, 4999, 5000, 9000]) telemetry.recordOutcome({ outcome: 'timeout', durationMs });
  telemetry.recordReference('missing_country_reference'); telemetry.recordReference('country_reference_lookup_failure'); telemetry.recordReference('untrusted');
  await jest.advanceTimersByTimeAsync(60000);
  expect(Object.values(logs[0].durations)).toEqual([2, 2, 2, 2, 2]);
  expect(logs[0].outcomes).toMatchObject({ timeout: 10, missing_country_reference: 1, country_reference_lookup_failure: 1 });
});
test('every fixed outcome has its own counter', async () => {
  for (const outcome of OUTCOMES) telemetry.recordOutcome({ outcome, durationMs: 1 });
  await jest.advanceTimersByTimeAsync(60000);
  expect(Object.values(logs[0].outcomes).every(count => count === 1)).toBe(true);
});
test('transitions are immediately bounded, all counted, no per-event outage flooding', async () => {
  for (let i = 0; i < 1000; i++) {
    telemetry.recordTransition({ kind: 'configuration', transition: 'opened' });
    telemetry.recordOutcome({ outcome: 'authorization_denied', durationMs: 1 });
  }
  expect(logs).toHaveLength(1); expect(logs[0].event).toBe('cooldown_transition');
  await jest.advanceTimersByTimeAsync(60000);
  expect(logs).toHaveLength(2); expect(logs[1].transitions['configuration:opened']).toBe(1000);
  telemetry.recordTransition({ kind: 'quota', transition: 'opened' }); expect(logs).toHaveLength(3);
});
test('ongoing configuration reminders at most five minutes, stop after recovery', async () => {
  state.configuration = 'cooldown'; telemetry.recordTransition({ kind: 'configuration', transition: 'opened' });
  await jest.advanceTimersByTimeAsync(299999);
  expect(logs.filter(value => value.event === 'configuration_failure_reminder')).toHaveLength(0);
  await jest.advanceTimersByTimeAsync(1);
  expect(logs.filter(value => value.event === 'configuration_failure_reminder')).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(300000);
  expect(logs.filter(value => value.event === 'configuration_failure_reminder')).toHaveLength(2);
  state.configuration = 'closed'; await jest.advanceTimersByTimeAsync(60000);
  expect(jest.getTimerCount()).toBe(0);
  expect(logs.filter(value => value.event === 'summary')).toHaveLength(1);
});
test('missing configuration triggers reminders too', async () => {
  state.missingConfiguration = true; telemetry.recordOutcome({ outcome: 'missing_configuration' });
  await jest.advanceTimersByTimeAsync(300000);
  expect(logs.filter(value => value.event === 'configuration_failure_reminder')).toHaveLength(1);
});
test('logger and state provider failures are isolated without recursion', async () => {
  telemetry.dispose(); const logger = jest.fn(() => { throw new Error('private error'); });
  telemetry = createGeocodingTelemetry({ now: () => Date.now(), logger });
  telemetry.setStateProvider(() => { throw new Error('raw SQL private'); });
  expect(() => telemetry.recordTransition({ kind: 'configuration', transition: 'opened' })).not.toThrow();
  telemetry.recordOutcome({ outcome: 'resolved', durationMs: 5 });
  await jest.advanceTimersByTimeAsync(60000); expect(logger).toHaveBeenCalledTimes(2);
});
test('reset and dispose clear timers and all counters', async () => {
  telemetry.recordOperation(); expect(jest.getTimerCount()).toBe(1);
  telemetry.reset(); expect(jest.getTimerCount()).toBe(0);
  telemetry.recordOperation(); telemetry.recordOutcome({ outcome: 'resolved', durationMs: 1 });
  await jest.advanceTimersByTimeAsync(60000); expect(logs[0].operations).toBe(1);
  telemetry.recordOperation(); telemetry.dispose(); expect(jest.getTimerCount()).toBe(0);
  telemetry.recordOperation(); expect(jest.getTimerCount()).toBe(0);
});
test('timers unref and disposal works with injected scheduling', () => {
  telemetry.dispose(); const unref = jest.fn(), handle = { unref }, clear = jest.fn();
  telemetry = createGeocodingTelemetry({ setTimeout: () => handle, clearTimeout: clear, logger: () => {} });
  telemetry.recordOperation(); expect(unref).toHaveBeenCalledTimes(1);
  telemetry.dispose(); expect(clear).toHaveBeenCalledWith(handle);
});
test('allowlists prevent sensitive values and arbitrary label retention', async () => {
  const canary = 'https://canary?key=secret coords=1.25,36.5 uuid=user SELECT private';
  for (let i = 0; i < 1000; i++) {
    telemetry.recordOutcome({ outcome: `${canary}${i}`, durationMs: NaN, raw: canary });
    telemetry.recordAttemptOutcome({ outcome: `${canary}${i}` });
    telemetry.recordTransition({ kind: canary, transition: canary });
  }
  state = { activeReservations: canary, configuration: canary, quota: canary, missingConfiguration: canary, raw: canary };
  await jest.advanceTimersByTimeAsync(60000);
  expect(JSON.stringify(logs)).not.toMatch(/canary|secret|coords|uuid|SELECT|private/);
  expect(logs[0].outcomes.unexpected_error).toBe(1000);
  expect(Object.keys(logs[0].outcomes)).toHaveLength(OUTCOMES.length);
});
test('integrated counts include failed attempts, cooldown fallbacks and retained capacity', async () => {
  const protection = createGeocodingProtection({ now: () => Date.now(), onTransition: telemetry.recordTransition });
  telemetry.setStateProvider(protection.snapshot);
  const fetch = jest.fn().mockResolvedValue(new Response('{}', { status: 403 }));
  const service = createGeocodingService({ fetch, now: () => Date.now(), protection, telemetry, keyProvider: () => 'synthetic' });
  const input = { latitude: 0, longitude: 0 };
  await service.resolveCountry(input); await service.resolveCountry(input); await service.resolveCountry({});
  await jest.advanceTimersByTimeAsync(60000);
  const summary = logs.find(value => value.event === 'summary');
  expect(summary).toMatchObject({ operations: 3, attempts: 1, activeReservations: 0, configuration: 'cooldown',
    outcomes: { authorization_denied: 1, configuration_cooldown: 1, missing_coordinates: 1 }, attemptOutcomes: { authorization_denied: 1 } });
  expect(fetch).toHaveBeenCalledTimes(1);
});
