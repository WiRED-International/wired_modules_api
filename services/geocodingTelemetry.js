const { performance } = require('node:perf_hooks');

const OUTCOMES = Object.freeze(['resolved', 'missing_coordinates', 'invalid_coordinates', 'missing_configuration',
  'authorization_denied', 'quota_limited', 'configuration_or_daily_limit', 'invalid_request', 'network_failure',
  'timeout', 'temporary_upstream_failure', 'malformed_response', 'no_usable_country', 'geographic_conflict',
  'http_failure', 'concurrency_limited', 'outbound_rate_limited', 'configuration_cooldown', 'quota_cooldown',
  'missing_country_reference', 'country_reference_lookup_failure', 'unexpected_error']);
const TRANSITIONS = Object.freeze(['opened', 'closed', 'probe_started', 'probe_deferred', 'configuration_missing', 'configuration_available']);
const DURATIONS = Object.freeze(['under250ms', 'under1000ms', 'under2500ms', 'under5000ms', 'atLeast5000ms']);
const increment = (object, key) => { object[key] = Math.min(Number.MAX_SAFE_INTEGER, object[key] + 1); };
const empty = keys => Object.fromEntries(keys.map(key => [key, 0]));

function createGeocodingTelemetry(dependencies = {}) {
  const now = dependencies.now || (() => performance.now());
  const schedule = dependencies.setTimeout || setTimeout;
  const unschedule = dependencies.clearTimeout || clearTimeout;
  const logger = dependencies.logger || (entry => console.log(JSON.stringify(entry)));
  let timer = null, disposed = false, dirty = false, operations = 0, attempts = 0;
  let outcomes = empty(OUTCOMES), attemptOutcomes = empty(OUTCOMES), durations = empty(DURATIONS);
  let transitions = empty(['configuration', 'quota'].flatMap(kind => TRANSITIONS.map(value => `${kind}:${value}`)));
  let lastSummary = now(), lastTransition = -Infinity, lastReminder = now();
  let getState = () => ({});
  const emit = entry => { try { logger(entry); } catch { /* no recursive logging */ } };
  function state() {
    let raw;
    try { raw = getState() || {}; } catch { raw = {}; }
    const category = value => ['closed', 'cooldown', 'probe', 'ready'].includes(value) ? value : 'closed';
    return { activeReservations: Number.isSafeInteger(raw.activeReservations) && raw.activeReservations >= 0 ? raw.activeReservations : 0,
      configuration: category(raw.configuration), quota: category(raw.quota), missingConfiguration: raw.missingConfiguration === true };
  }
  function arm() {
    if (disposed || timer !== null) return;
    timer = schedule(tick, 60000);
    timer?.unref?.();
  }
  function tick() {
    timer = null;
    if (disposed) return;
    flush();
    const current = state();
    const configurationFailure = current.missingConfiguration || current.configuration !== 'closed';
    if (configurationFailure && now() - lastReminder >= 300000) {
      emit({ component: 'geocoding', event: 'configuration_failure_reminder', ...current });
      lastReminder = now();
    }
    if (dirty || configurationFailure) arm();
  }
  function flush() {
    if (disposed || !dirty || now() - lastSummary < 60000) return false;
    const entry = { component: 'geocoding', event: 'summary', intervalMs: Math.max(0, now() - lastSummary),
      operations, attempts, outcomes: { ...outcomes }, attemptOutcomes: { ...attemptOutcomes },
      durations: { ...durations }, transitions: { ...transitions }, ...state() };
    dirty = false; lastSummary = now(); operations = attempts = 0;
    outcomes = empty(OUTCOMES); attemptOutcomes = empty(OUTCOMES); durations = empty(DURATIONS);
    transitions = empty(Object.keys(transitions)); emit(entry); return true;
  }
  function activity() { dirty = true; arm(); }
  function recordOperation() { if (!disposed) { operations = Math.min(Number.MAX_SAFE_INTEGER, operations + 1); activity(); } }
  function recordAttempt() { if (!disposed) { attempts = Math.min(Number.MAX_SAFE_INTEGER, attempts + 1); activity(); } }
  function recordOutcome({ outcome, durationMs } = {}) {
    if (disposed) return;
    increment(outcomes, OUTCOMES.includes(outcome) ? outcome : 'unexpected_error');
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      const index = [250, 1000, 2500, 5000].findIndex(bound => durationMs < bound);
      increment(durations, DURATIONS[index < 0 ? 4 : index]);
    }
    activity();
  }
  function recordAttemptOutcome({ outcome } = {}) {
    if (disposed) return;
    increment(attemptOutcomes, OUTCOMES.includes(outcome) ? outcome : 'unexpected_error'); activity();
  }
  function recordReference(outcome) {
    if (['missing_country_reference', 'country_reference_lookup_failure'].includes(outcome)) recordOutcome({ outcome });
  }
  function recordTransition({ kind, transition } = {}) {
    if (disposed || !['configuration', 'quota'].includes(kind) || !TRANSITIONS.includes(transition)) return;
    increment(transitions, `${kind}:${transition}`); activity();
    // At most one immediate transition log per minute across both circuits.
    if (now() - lastTransition >= 60000) {
      emit({ component: 'geocoding', event: 'cooldown_transition', kind, transition }); lastTransition = now();
      if (kind === 'configuration') lastReminder = now();
    }
  }
  function dispose() { if (timer !== null) unschedule(timer); timer = null; disposed = true; }
  function reset() {
    dispose(); disposed = false; dirty = false; operations = attempts = 0;
    outcomes = empty(OUTCOMES); attemptOutcomes = empty(OUTCOMES); durations = empty(DURATIONS);
    transitions = empty(Object.keys(transitions)); lastSummary = lastReminder = now(); lastTransition = -Infinity;
  }
  function setStateProvider(provider) { getState = provider; }
  return { recordOperation, recordAttempt, recordOutcome, recordAttemptOutcome, recordReference, recordTransition,
    flush, dispose, reset, setStateProvider };
}
let shared;
function getDefaultTelemetry() {
  if (!shared) {
    shared = createGeocodingTelemetry();
    shared.setStateProvider(() => require('./geocodingProtection').getDefaultProtection().snapshot());
  }
  return shared;
}
module.exports = { createGeocodingTelemetry, getDefaultTelemetry, OUTCOMES, DURATIONS };
