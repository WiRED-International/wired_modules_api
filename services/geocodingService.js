const { performance } = require('node:perf_hooks');
const { getDefaultProtection } = require('./geocodingProtection');
const { getDefaultTelemetry } = require('./geocodingTelemetry');
const { selectGeocodingKey } = require('../config/googleApiKeys');

const DEFAULT_POLICY = Object.freeze({ attemptTimeoutMs: 2000, totalBudgetMs: 5000,
  maxAttempts: 2, retryMinMs: 250, retryMaxMs: 500, maxBodyBytes: 256 * 1024,
  minAttemptBudgetMs: 250 });
const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const result = (outcome, extra = {}) => ({ outcome, countryCode: null, retryable: false,
  httpStatus: null, providerStatus: null, cooldownKind: null, ...extra });

function validateCoordinates({ latitude, longitude }) {
  if (latitude == null || longitude == null) return result('missing_coordinates');
  const parse = value => {
    if (typeof value === 'number') return value;
    if (typeof value !== 'string' || !decimal.test(value.trim())) return NaN;
    return Number(value.trim());
  };
  const lat = parse(latitude), lon = parse(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return result('invalid_coordinates');
  }
  return null;
}

function classifyHttp(status) {
  if (status >= 200 && status < 300) return null;
  if ([401, 403].includes(status)) return result('authorization_denied', { cooldownKind: 'configuration' });
  if (status === 429) return result('quota_limited', { cooldownKind: 'quota' });
  if ([408, 500, 502, 503, 504].includes(status)) return result('temporary_upstream_failure', { retryable: true });
  return result('http_failure');
}

function classifyGoogle(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.status !== 'string') return result('malformed_response');
  const statuses = {
    ZERO_RESULTS: result('no_usable_country'),
    REQUEST_DENIED: result('authorization_denied', { cooldownKind: 'configuration' }),
    OVER_QUERY_LIMIT: result('quota_limited', { cooldownKind: 'quota' }),
    OVER_DAILY_LIMIT: result('configuration_or_daily_limit', { cooldownKind: 'configuration' }),
    INVALID_REQUEST: result('invalid_request'),
    UNKNOWN_ERROR: result('temporary_upstream_failure', { retryable: true }),
  };
  if (Object.hasOwn(statuses, data.status)) return { ...statuses[data.status], providerStatus: data.status };
  if (data.status !== 'OK') return result('malformed_response');
  const finish = (outcome, extra) => result(outcome, { providerStatus: 'OK', ...extra });
  if (!Array.isArray(data.results)) return finish('malformed_response');
  const codes = new Set();
  for (const entry of data.results) {
    if (!entry || !Array.isArray(entry.address_components)) return finish('malformed_response');
    for (const component of entry.address_components) {
      if (!component || !Array.isArray(component.types) || component.types.some(type => typeof type !== 'string')) {
        return finish('malformed_response');
      }
      if (!component.types.includes('country')) continue;
      if (typeof component.short_name !== 'string' || !/^[a-z]{2}$/i.test(component.short_name)) {
        return finish('malformed_response');
      }
      codes.add(component.short_name.toUpperCase());
    }
  }
  if (codes.size > 1) return finish('geographic_conflict');
  return codes.size ? finish('resolved', { countryCode: [...codes][0] }) : finish('no_usable_country');
}

// Only errors from the fetch/stream boundary are mapped as network failures.
function networkError(error) {
  return error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name) ||
    ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(error?.code);
}

// onTransportStart({ settled }) is synchronous and receives a promise that always
// fulfills with undefined, including on unexpected transport errors. It exposes
// no request data. Defaults share process-local protection and telemetry.
// Injected delay(ms, signal) must honor abort and dispose its own listeners.
function createGeocodingService(dependencies = {}, policy = {}) {
  const p = { ...DEFAULT_POLICY, ...policy };
  for (const value of Object.values(p)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid geocoding policy');
  }
  if (p.retryMaxMs < p.retryMinMs) throw new TypeError('Invalid retry interval');
  const fetchRequest = dependencies.fetch || globalThis.fetch;
  const now = dependencies.now || (() => performance.now());
  const schedule = dependencies.setTimeout || setTimeout;
  const unschedule = dependencies.clearTimeout || clearTimeout;
  const random = dependencies.random || Math.random;
  const keyProvider = dependencies.keyProvider || (() => selectGeocodingKey(dependencies.environment));
  const protection = dependencies.protection || getDefaultProtection();
  const telemetry = dependencies.telemetry || getDefaultTelemetry();
  const report = (method, value) => { try { telemetry[method]?.(value); } catch { /* best effort */ } };
  const delay = dependencies.delay || ((ms, signal) => new Promise(resolve => {
    const done = () => { unschedule(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = schedule(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  }));

  async function attempt(url, timeoutMs, lease) {
    const controller = new AbortController();
    let settled = false, timer;
    const cancelBody = async body => {
      // Include cancellation settlement in the lifecycle reservation.
      if (body) await Promise.resolve(body.cancel()).catch(() => {});
    };
    const operation = (async () => {
      let response;
      try { response = await fetchRequest(url, { signal: controller.signal, redirect: 'manual' }); }
      catch (error) {
        if (!networkError(error)) throw error;
        return result('network_failure', { retryable: true });
      }
      if (controller.signal.aborted) { await cancelBody(response.body); return result('timeout', { retryable: true }); }
      const httpStatus = response.status;
      const http = classifyHttp(httpStatus);
      if (http) { await cancelBody(response.body); return { ...http, httpStatus }; }
      if (!response.body) return result('malformed_response', { httpStatus });
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) return result('timeout', { retryable: true, httpStatus });
          if (done) break;
          size += value.byteLength;
          if (size > p.maxBodyBytes) {
            await Promise.resolve(reader.cancel()).catch(() => {});
            return result('malformed_response', { httpStatus });
          }
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        if (!networkError(error)) throw error;
        return result('network_failure', { retryable: true, httpStatus });
      } finally {
        try {
          if (controller.signal.aborted && typeof reader.cancel === 'function') {
            await Promise.resolve(reader.cancel()).catch(() => {});
          }
        } finally { reader.releaseLock(); }
      }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; return result('malformed_response', { httpStatus }); }
      return { ...classifyGoogle(data), httpStatus };
    })();
    // The public settlement promise contains no upstream values or errors. Future
    // admission control must retain its reservation until this promise resolves.
    const settlement = operation.then(() => { settled = true; }, () => { settled = true; });
    lease.track({ settled: settlement });
    dependencies.onTransportStart?.({ settled: settlement });
    const timeout = new Promise(resolve => {
      timer = schedule(() => { controller.abort(); resolve(result('timeout', { retryable: true })); }, timeoutMs);
    });
    try {
      const value = await Promise.race([operation, timeout]);
      await Promise.resolve();
      return { value, settled };
    } finally { unschedule(timer); }
  }

  async function resolveCountry(input) {
    const start = now();
    let attempts = 0;
    let finalOutcome = 'unexpected_error';
    report('recordOperation');
    const finish = value => {
      finalOutcome = value.outcome;
      const resolved = { ...value, attempts, durationMs: Math.max(0, now() - start) };
      report('recordOutcome', resolved);
      return resolved;
    };
    const invalid = validateCoordinates(input);
    if (invalid) return finish(invalid);
    const key = keyProvider();
    protection.configure(typeof key === 'string' && Boolean(key.trim()));
    if (typeof key !== 'string' || !key.trim()) return finish(result('missing_configuration', { cooldownKind: 'configuration' }));
    const admission = protection.acquire();
    if (admission.fallback) return finish(result(admission.fallback.outcome, { cooldownKind: admission.fallback.cooldownKind }));
    const { lease } = admission;
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
      url.search = new URLSearchParams({ result_type: 'country', latlng: `${input.latitude},${input.longitude}`, key }).toString();
      let value;
      while (attempts < p.maxAttempts) {
        const remaining = p.totalBudgetMs - (now() - start);
        if (remaining < p.minAttemptBudgetMs) return finish(result('timeout', { retryable: true }));
        const denied = lease.beginAttempt();
        if (denied) return finish(result(denied.outcome, { cooldownKind: denied.cooldownKind }));
        attempts++;
        report('recordAttempt');
        const deadline = Math.min(p.attemptTimeoutMs, remaining);
        const began = now();
        const attempted = await attempt(url.toString(), deadline, lease);
        value = now() - began >= deadline ? result('timeout', { retryable: true }) : attempted.value;
        report('recordAttemptOutcome', value);
        if (!value.retryable || !attempted.settled || attempts === p.maxAttempts) return finish(value);
        const jitter = p.retryMinMs + Math.floor(random() * (p.retryMaxMs - p.retryMinMs + 1));
        const left = p.totalBudgetMs - (now() - start);
        if (left < jitter + p.minAttemptBudgetMs) return finish(value);
        const controller = new AbortController();
        const timer = schedule(() => controller.abort(), left);
        try { await delay(jitter, controller.signal); }
        finally { unschedule(timer); }
        if (controller.signal.aborted) return finish(result('timeout', { retryable: true }));
      }
      return finish(value);
    } catch (error) {
      report('recordOutcome', { outcome: 'unexpected_error', durationMs: Math.max(0, now() - start) });
      throw error;
    } finally { lease.finish(finalOutcome); }
  }
  return { resolveCountry };
}

let sharedService;
function getSharedGeocodingService() {
  if (!sharedService) sharedService = createGeocodingService();
  return sharedService;
}

module.exports = { createGeocodingService, getSharedGeocodingService, validateCoordinates, classifyHttp, classifyGoogle, DEFAULT_POLICY };
