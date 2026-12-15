'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const env = require('./downloadEnvironment.cjs');
let db, models, app, manifest, country, moduleRow, packageRow, user;
let geocodeCalls = 0, outcome = { outcome: 'no_usable_country', countryCode: null };
let race = null, uniqueViolations = 0;
before(async () => {
  const root = process.env.DOWNLOAD_TEST_ROOT;
  manifest = await env.readManifest(root); await env.verifyHost(manifest);
  const credential = await env.credential(root, 'tester');
  assert.equal(credential.username, 'healthmap_download_tester');
  db = env.connection(manifest, credential);
  await env.verifyIdentity(db, manifest, credential.username);
  models = env.loadModels(db);
  const servicePath = require.resolve('../../services/geocodingService');
  require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true,
    exports: { getSharedGeocodingService: () => ({ resolveCountry: async () => { geocodeCalls++; return { ...outcome }; } }) } };
  const telemetryPath = require.resolve('../../services/geocodingTelemetry');
  require.cache[telemetryPath] = { id: telemetryPath, filename: telemetryPath, loaded: true,
    exports: { getDefaultTelemetry: () => ({ recordReference() {} }) } };
  global.fetch = () => { throw new Error('External requests prohibited'); };
  const net = require('node:net'), connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = net._normalizeArgs(args)[0];
    assert.ok(!options.path && ['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'].includes(options.host || 'localhost'));
    assert.notEqual(Number(options.port), 3306);
    return connect.apply(this, args);
  };
  const role = await models.Roles.create({ name: 'Synthetic download role' });
  country = await models.Countries.create({ name: 'Synthetic country', code: 'KE' });
  moduleRow = await models.Modules.create({ name: 'Synthetic module' });
  packageRow = await models.Packages.create({ name: 'Synthetic package', letters: 'synthetic' });
  user = await models.Users.create({ first_name: 'Synthetic', last_name: 'Learner', email: 'download@example.invalid', password: randomUUID(), role_id: role.id });
  process.env.SECRET = randomUUID();
  app = require('express')(); app.use(require('express').json());
  app.use('/api/downloads', require('../../controllers/api/moduleRoutes/downloadsRoutes'));
  const query = db.query.bind(db);
  db.query = async (...args) => {
    try { return await query(...args); }
    catch (error) { if (error instanceof require('sequelize').UniqueConstraintError) uniqueViolations++; throw error; }
  };
  db.addHook('beforeQuery', async (options, queryObject) => {
    if (race && options.type === 'INSERT' && options.model === models.Downloads) {
      race.connections.add(queryObject.connection.threadId);
      if (++race.arrivals === 2) race.release();
      await race.gate;
    }
  });
}, { timeout: 30000 });
after(async () => { if (db) await db.close(); });
const post = body => require('supertest')(app).post('/api/downloads').send(body).timeout({ response: 10000, deadline: 15000 });
const payload = () => ({ module_id: moduleRow.id, package_id: null, user_id: null, event_id: randomUUID(), latitude: '1.234567895', longitude: 36.5 });
async function stored(id) { return models.Downloads.findOne({ where: { event_id: id } }); }

for (const failure of ['missing_configuration', 'network_failure', 'temporary_upstream_failure', 'no_usable_country']) {
  test(`actual insertion persists unresolved attribution after ${failure}`, { timeout: 15000 }, async () => {
    outcome = { outcome: failure, countryCode: null };
    const body = payload(), result = await post(body);
    assert.equal(result.status, 200); const row = await stored(body.event_id);
    assert.equal(row.id, result.body.id); assert.equal(row.country_id, null); assert.equal(row.country_code, null);
    assert.equal(row.latitude, '1.23456790'); assert.equal(row.longitude, '36.50000000');
    assert.ok(Number.isInteger(result.body.download_date)); assert.ok(!Object.hasOwn(result.body, 'event_payload_hash'));
  });
}
test('successful enrichment and supplied geography persist actual references', async () => {
  outcome = { outcome: 'resolved', countryCode: 'KE' };
  const result = await post({ ...payload(), user_id: user.id }); assert.equal(result.status, 200);
  assert.equal(result.body.country_id, country.id);
  const calls = geocodeCalls;
  const explicit = { ...payload(), country_id: country.id, country_code: 'ke', package_id: packageRow.id };
  const accepted = await post(explicit); assert.equal(accepted.status, 200);
  assert.equal(accepted.body.country_code, 'KE'); assert.equal(accepted.body.country_id, country.id);
  assert.equal(accepted.body.package_id, packageRow.id); assert.equal(geocodeCalls, calls);
});
test('no-location insertion and missing reference persist nullable geography', async () => {
  const a = await post({ module_id: moduleRow.id, event_id: randomUUID() });
  assert.equal(a.status, 200); assert.equal(a.body.latitude, null); assert.equal(a.body.country_id, null);
  const b = await post({ ...payload(), country_code: 'ZZ' });
  assert.equal(b.status, 200); assert.equal(b.body.country_code, 'ZZ'); assert.equal(b.body.country_id, null);
});
test('real unique index rejects direct duplicates', async () => {
  const event_id = randomUUID();
  await models.Downloads.create({ module_id: moduleRow.id, event_id });
  await assert.rejects(models.Downloads.create({ module_id: moduleRow.id, event_id }), require('sequelize').UniqueConstraintError);
});
for (const field of ['module_id', 'package_id', 'user_id', 'country_id']) {
  test(`actual ${field} foreign key failure yields sanitized HTTP 500`, async () => {
    const body = { ...payload(), country_code: 'KE', [field]: 2147483647 };
    const result = await post(body);
    assert.equal(result.status, 500); assert.deepEqual(result.body, { message: 'Unable to record download event.' });
    assert.equal(await stored(body.event_id), null);
  });
}
for (const conflict of [false, true]) {
  test(`overlapping separate-connection insert arbitration, conflict=${conflict}`, { timeout: 20000 }, async () => {
    let release, timer;
    const gate = new Promise((resolve, reject) => { release = resolve; timer = setTimeout(() => reject(new Error('Insertion synchronization deadline')), 7000); });
    race = { gate, release, arrivals: 0, connections: new Set() };
    const first = payload(), second = { ...first, ...(conflict ? { package_id: packageRow.id } : {}) };
    const before = uniqueViolations;
    try {
      const results = await Promise.all([post(first), post(second)]);
      assert.equal(race.arrivals, 2); assert.equal(race.connections.size, 2);
      assert.deepEqual(results.map(result => result.status).sort(), conflict ? [200, 409] : [200, 200]);
      assert.equal(uniqueViolations - before, 1);
      assert.equal(await models.Downloads.count({ where: { event_id: first.event_id } }), 1);
      const winner = results.find(result => result.status === 200).body;
      assert.equal((await stored(first.event_id)).id, winner.id);
      if (!conflict) assert.deepEqual(results[0].body, results[1].body);
      else assert.equal((await stored(first.event_id)).package_id, winner.package_id);
    } finally { clearTimeout(timer); release(); race = null; }
  });
}
test('unresolved accepted replay never calls enrichment or inserts again', async () => {
  outcome = { outcome: 'timeout', countryCode: null };
  const body = payload(), first = await post(body), calls = geocodeCalls;
  outcome = { outcome: 'resolved', countryCode: 'KE' };
  const replay = await post(body);
  assert.equal(first.status, 200); assert.deepEqual(replay.body, first.body); assert.equal(geocodeCalls, calls);
  assert.equal((await stored(body.event_id)).country_id, null);
  assert.equal(await models.Downloads.count({ where: { event_id: body.event_id } }), 1);
});
test('legacy deliveries remain distinct with MySQL decimal storage', async () => {
  const body = { module_id: moduleRow.id, country_code: 'ke', latitude: '1.234567895', longitude: 0 };
  const a = await post(body), b = await post(body);
  assert.equal(a.status, 200); assert.equal(b.status, 200); assert.notEqual(a.body.id, b.body.id);
  assert.equal(a.body.country_code, 'ke');
  const row = await models.Downloads.findByPk(a.body.id);
  assert.equal(row.event_id, null); assert.equal(row.latitude, '1.23456790');
});
test('omitted nullable fields become SQL NULL on read without changing accepted identity', async () => {
  const body = payload(); delete body.package_id; delete body.user_id;
  const first = await post(body), replay = await post({ ...body, package_id: null, user_id: null });
  assert.equal(first.status, 200); assert.equal(replay.status, 200);
  assert.equal(first.body.id, replay.body.id); assert.equal(first.body.download_date, replay.body.download_date);
  assert.equal(Object.hasOwn(first.body, 'package_id'), false); assert.equal(replay.body.package_id, null);
  assert.equal(Object.hasOwn(first.body, 'user_id'), false); assert.equal(replay.body.user_id, null);
  const { package_id, user_id, ...readFields } = replay.body;
  assert.deepEqual(readFields, first.body);
  assert.equal(await models.Downloads.count({ where: { event_id: body.event_id } }), 1);
});
