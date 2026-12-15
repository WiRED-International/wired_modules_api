const { performance } = require('node:perf_hooks');

const DEFAULT_PROTECTION_POLICY = Object.freeze({ maxConcurrent: 5, refillPerSecond: 1,
  burstCapacity: 5, configurationCooldownMs: 300000, quotaCooldownMs: 60000, probeDelayMs: 5000 });

// Limits are per process, multiply across PM2 processes, and reset on restart.
// No queue: an unsettled canceled transport deliberately occupies capacity forever
// if necessary. Restart is the last resort for a permanently broken transport.
function createGeocodingProtection(dependencies = {}, policy = {}) {
  const p = { ...DEFAULT_PROTECTION_POLICY, ...policy };
  for (const value of Object.values(p)) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError('Invalid protection policy');
  }
  if (!Number.isSafeInteger(p.maxConcurrent) || !Number.isSafeInteger(p.burstCapacity)) {
    throw new TypeError('Invalid protection capacity');
  }
  const now = dependencies.now || (() => performance.now());
  const notify = event => { try { dependencies.onTransition?.(event); } catch { /* telemetry is optional */ } };
  let active = 0, tokens = p.burstCapacity, lastRefill = now(), missingConfiguration = false;
  const circuits = { configuration: { open: false, until: 0, generation: 0, probe: false },
    quota: { open: false, until: 0, generation: 0, probe: false } };
  const fallback = kind => ({ outcome: `${kind}_cooldown`, cooldownKind: kind });
  function blocked(lease) {
    // Both circuits must permit admission. Configuration wins ties; an expired
    // configuration circuit does not override a still-active quota circuit.
    for (const kind of ['configuration', 'quota']) {
      const state = circuits[kind];
      if (state.open && (now() < state.until || (state.probe && !lease?.probes.includes(kind)))) return fallback(kind);
    }
    return null;
  }
  function configure(available) {
    if (missingConfiguration === !available) return;
    missingConfiguration = !available;
    notify({ kind: 'configuration', transition: available ? 'configuration_available' : 'configuration_missing' });
  }
  function acquire() {
    const denied = blocked();
    if (denied) return { fallback: denied };
    if (active >= p.maxConcurrent) return { fallback: { outcome: 'concurrency_limited', cooldownKind: null } };
    active++;
    const generations = {}, probes = [];
    for (const [kind, state] of Object.entries(circuits)) {
      generations[kind] = state.generation;
      if (state.open) { state.probe = true; probes.push(kind); notify({ kind, transition: 'probe_started' }); }
    }
    let pending = 0, ended = false, released = false;
    const seen = new WeakSet();
    const release = () => {
      if (released || !ended || pending) return;
      released = true;
      active--;
      for (const kind of probes) circuits[kind].probe = false;
    };
    const lease = {
      probes,
      track({ settled }) {
        if (ended) throw new Error('Transport registered after operation completion');
        if (seen.has(settled)) return;
        seen.add(settled); pending++;
        const done = () => { pending--; release(); };
        // Handle both paths even for an incorrectly rejecting injected lifecycle.
        Promise.resolve(settled).then(done, done);
      },
      beginAttempt() {
        if (ended) throw new Error('Attempt after operation completion');
        const denied = blocked(lease);
        if (denied) return denied;
        const time = now();
        tokens = Math.min(p.burstCapacity, tokens + Math.max(0, time - lastRefill) * p.refillPerSecond / 1000);
        lastRefill = Math.max(lastRefill, time);
        if (tokens < 1) return { outcome: 'outbound_rate_limited', cooldownKind: null };
        tokens--;
        return null;
      },
      finish(outcome) {
        if (ended) return;
        ended = true;
        const failureKind = ['authorization_denied', 'configuration_or_daily_limit'].includes(outcome) ? 'configuration' :
          outcome === 'quota_limited' ? 'quota' : null;
        for (const [kind, state] of Object.entries(circuits)) {
          if (kind === failureKind) {
            state.open = true; state.generation++;
            state.until = Math.max(state.until, now() + (kind === 'configuration' ? p.configurationCooldownMs : p.quotaCooldownMs));
            notify({ kind, transition: 'opened' });
          } else if (probes.includes(kind) && state.generation === generations[kind]) {
            if (['resolved', 'no_usable_country'].includes(outcome)) {
              state.open = false; state.until = 0; state.generation++;
              notify({ kind, transition: 'closed' });
            } else {
              state.until = Math.max(state.until, now() + p.probeDelayMs);
              state.generation++;
              notify({ kind, transition: 'probe_deferred' });
            }
          }
        }
        release();
      },
    };
    return { lease };
  }
  function snapshot() {
    const state = value => !value.open ? 'closed' : value.probe ? 'probe' : now() < value.until ? 'cooldown' : 'ready';
    return { activeReservations: active, configuration: state(circuits.configuration), quota: state(circuits.quota), missingConfiguration };
  }
  // Reset is intentionally prohibited while a reservation can still settle.
  function reset() {
    if (active) throw new Error('Cannot reset active protection');
    tokens = p.burstCapacity; lastRefill = now(); missingConfiguration = false;
    for (const state of Object.values(circuits)) Object.assign(state, { open: false, until: 0, generation: 0, probe: false });
  }
  return { acquire, configure, snapshot, reset };
}

let shared;
function getDefaultProtection() {
  if (!shared) shared = createGeocodingProtection({ onTransition: event => {
    require('./geocodingTelemetry').getDefaultTelemetry().recordTransition(event);
  } });
  return shared;
}
module.exports = { createGeocodingProtection, getDefaultProtection, DEFAULT_PROTECTION_POLICY };
