'use strict';

const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const fs = require('fs/promises');
const { execFileSync } = require('child_process');
const harness = require('./integration/examRecoveryHarness.cjs');

const env = () => ({
  EXAM_RECOVERY_TEST_MODE: 'ISOLATED',
  EXAM_RECOVERY_TEST_DB_HOST: '127.0.0.1',
  EXAM_RECOVERY_TEST_DB_PORT: '33319',
  EXAM_RECOVERY_TEST_DB_NAME: 'healthmap_exam_test_fixture00',
  EXAM_RECOVERY_TEST_DB_USER: 'healthmap_exam_tester',
  EXAM_RECOVERY_TEST_DB_PASSWORD: 'synthetic-only-password',
  EXAM_RECOVERY_TEST_DB_DATADIR: path.join(os.tmpdir(), 'exam-recovery-mysql-fixture00', 'data'),
});
afterEach(() => jest.restoreAllMocks());

test('explicit isolated config defaults only the listener port; never imports dotenv', () => {
  const config = harness.readConfig(env());
  expect(config).toMatchObject({ host: '127.0.0.1', dbPort: 33319,
    database: 'healthmap_exam_test_fixture00', username: 'healthmap_exam_tester', listenPort: 3101 });
});

test.each([
  ['EXAM_RECOVERY_TEST_MODE', undefined], ['EXAM_RECOVERY_TEST_DB_HOST', 'localhost'],
  ['EXAM_RECOVERY_TEST_DB_HOST', 'remote.invalid'], ['EXAM_RECOVERY_TEST_DB_PORT', undefined],
  ['EXAM_RECOVERY_TEST_DB_PORT', '3306'], ['EXAM_RECOVERY_TEST_DB_PORT', '33319x'],
  ['EXAM_RECOVERY_TEST_DB_PORT', '0'], ['EXAM_RECOVERY_TEST_DB_PORT', '65536'],
  ['EXAM_RECOVERY_TEST_DB_NAME', 'wired_modules'], ['EXAM_RECOVERY_TEST_DB_NAME', 'healthmap_cme_test'],
  ['EXAM_RECOVERY_TEST_DB_NAME', 'healthmap_exam_test_x;DROP'],
  ['EXAM_RECOVERY_TEST_DB_USER', 'root'], ['EXAM_RECOVERY_TEST_DB_USER', undefined],
  ['EXAM_RECOVERY_TEST_DB_PASSWORD', ''], ['EXAM_RECOVERY_TEST_DB_PASSWORD', undefined],
  ['EXAM_RECOVERY_TEST_DB_DATADIR', os.tmpdir()], ['EXAM_RECOVERY_TEST_DB_DATADIR', './data'],
  ['EXAM_RECOVERY_TEST_DB_DATADIR', path.join(os.tmpdir(), '..', 'outside', 'data')],
  ['EXAM_RECOVERY_TEST_HTTP_PORT', '3000'], ['EXAM_RECOVERY_TEST_HTTP_PORT', '33319'],
  ['EXAM_RECOVERY_TEST_HTTP_PORT', '03101'], ['EXAM_RECOVERY_TEST_HTTP_PORT', '0'],
  ['CLEARDB_DATABASE_URL', 'mysql://synthetic:secret@remote.invalid/production'],
  ['DATABASE_URL', 'mysql://synthetic:secret@remote.invalid/production'],
  ['DB_NAME', 'wired_modules'], ['DB_HOST', 'localhost'], ['AWS_DB_HOST', 'remote.invalid'],
])('rejects unsafe or ambiguous %s before connection construction', async (key, value) => {
  const candidate = env();
  if (value === undefined) delete candidate[key]; else candidate[key] = value;
  const construct = jest.fn();
  await expect(harness.startHarness({ env: candidate, createConnection: construct })).rejects.toThrow();
  expect(construct).not.toHaveBeenCalled();
});

test.each(['db', 'account', 'port', 'data_dir'])('refuses mismatching live %s identity', async field => {
  const config = harness.readConfig(env());
  jest.spyOn(fs, 'realpath').mockResolvedValue(config.dataDir);
  const identity = { db: config.database, account: `${config.username}@127.0.0.1`,
    port: config.dbPort, data_dir: config.dataDir };
  identity[field] = 'unexpected';
  const connection = { query: jest.fn().mockResolvedValue([identity]) };
  await expect(harness.verifyIdentity(connection, config)).rejects.toThrow();
});

test('identity verification issues only an explicit read-only SELECT', async () => {
  const config = harness.readConfig(env());
  jest.spyOn(fs, 'realpath').mockResolvedValue(config.dataDir);
  const connection = { query: jest.fn().mockResolvedValue([{ db: config.database,
    account: `${config.username}@127.0.0.1`, port: config.dbPort, data_dir: config.dataDir }]) };
  await harness.verifyIdentity(connection, config);
  expect(connection.query).toHaveBeenCalledTimes(1);
  expect(connection.query.mock.calls[0][0]).toBe(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS data_dir');
});

test('symlink/junction escape is rejected before database I/O', async () => {
  jest.spyOn(fs, 'realpath').mockResolvedValue(path.join(os.tmpdir(), 'outside'));
  const connection = { query: jest.fn() };
  await expect(harness.verifyIdentity(connection, harness.readConfig(env()))).rejects.toThrow();
  expect(connection.query).not.toHaveBeenCalled();
});

function startupOptions() {
  const connection = { close: jest.fn().mockResolvedValue() };
  const server = { close: jest.fn(callback => callback()), closeIdleConnections: jest.fn(), closeAllConnections: jest.fn() };
  return { env: env(), connection, server, createConnection: jest.fn(() => connection),
    verify: jest.fn().mockResolvedValue(), loadApplication: jest.fn(() => ({})),
    bind: jest.fn().mockResolvedValue(server) };
}

test('checks identity before loading routes/binding; fresh secret and shutdown are test-only', async () => {
  const options = startupOptions();
  const handle = await harness.startHarness(options);
  expect(options.verify.mock.invocationCallOrder[0]).toBeLessThan(options.loadApplication.mock.invocationCallOrder[0]);
  expect(options.loadApplication.mock.invocationCallOrder[0]).toBeLessThan(options.bind.mock.invocationCallOrder[0]);
  expect(options.bind).toHaveBeenCalledWith({}, 3101);
  const secret = options.loadApplication.mock.calls[0][1];
  expect(secret).toMatch(/^[a-f0-9]{96}$/);
  const jwt = require('jsonwebtoken');
  expect(jwt.verify(handle.signTestToken(12), secret).id).toBe(12);
  expect(() => handle.signTestToken('12')).toThrow();
  await Promise.all([handle.shutdown(), handle.shutdown()]);
  expect(options.server.close).toHaveBeenCalledTimes(1);
  expect(options.connection.close).toHaveBeenCalledTimes(1);
  const second = startupOptions();
  const secondHandle = await harness.startHarness(second);
  expect(second.loadApplication.mock.calls[0][1]).not.toBe(secret);
  await secondHandle.shutdown();
});

test.each(['verify', 'loadApplication', 'bind'])('startup failure in %s closes pool without leaking details', async phase => {
  const options = startupOptions();
  options[phase].mockImplementation(() => { throw new Error('private credentials'); });
  await expect(harness.startHarness(options)).rejects.toThrow('no fallback target was used');
  expect(options.connection.close).toHaveBeenCalledTimes(1);
  if (phase === 'verify') expect(options.loadApplication).not.toHaveBeenCalled();
  if (phase !== 'bind') expect(options.bind).not.toHaveBeenCalled();
});

test('occupied port fails atomically without trying another port', async () => {
  const server = new EventEmitter();
  const app = { listen: jest.fn(() => server) };
  const listening = harness.listen(app, 3101);
  server.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }));
  await expect(listening).rejects.toMatchObject({ code: 'EADDRINUSE' });
  expect(app.listen).toHaveBeenCalledTimes(1);
  expect(app.listen).toHaveBeenCalledWith(3101, '127.0.0.1');
});

test('shutdown closes the pool even if closing the listener fails', async () => {
  const options = startupOptions();
  options.server.close.mockImplementation(callback => callback(new Error('close failed')));
  const handle = await harness.startHarness(options);
  await expect(handle.shutdown()).rejects.toThrow('close failed');
  expect(options.connection.close).toHaveBeenCalledTimes(1);
});

test('real model/router import audit performs no I/O, loads no external services, and retains associations', () => {
  // Native CommonJS injection must be audited outside Jest's module registry.
  // The child never connects, listens, or invokes an exam handler.
  const harnessPath = require.resolve('./integration/examRecoveryHarness.cjs');
  const source = `
    const assert = require('assert/strict');
    const Module = require('module');
    const Sequelize = require('sequelize');
    const db = new Sequelize('healthmap_exam_test_fixture00','healthmap_exam_tester','synthetic',
      {host:'127.0.0.1',port:33319,dialect:'mysql',logging:false});
    for(const method of ['query','authenticate','sync','transaction']) db[method] = () => { throw Error('Forbidden DB I/O'); };
    const load = Module._load;
    Module._load = function(name, ...args) {
      if (/dotenv|aws-sdk|nodemailer|node-cron|services[\\\\/]email|services[\\\\/]s3/.test(name)) throw Error('Forbidden import: ' + name);
      return load.call(this, name, ...args);
    };
    const h = require(${JSON.stringify(harnessPath)});
    const app = h.loadExamApplication(db, 'fresh-child-test-secret');
    const models = require('./models');
    assert(Object.values(models).every(m => m.sequelize === db));
    assert.equal(models.Exams.associations.classes.target, models.Classes);
    assert.equal(models.ExamSessions.associations.users.target, models.Users);
    assert.equal(typeof models.Exams.prototype.getClasses, 'function');
    const health = app._router.stack.find(layer => layer.route?.path === '/health');
    let body;
    health.route.stack[0].handle({}, {set(){},json(value){body=value;}});
    assert.deepEqual(body,{status:'ready',environment:'isolated-exam-test'});
    assert(app._router.stack.some(layer => layer.name === 'router'));
    assert.throws(() => h.assertFreshProcess(), /fresh process/);
    assert(!Object.keys(require.cache).some(file => /[\\\\/](app|server)\\.js$/.test(file) && file.includes('wired_modules_api')));
    console.log('IMPORT_AUDIT_PASSED');
  `;
  const output = execFileSync(process.execPath, ['-e', source], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  expect(output).toContain('IMPORT_AUDIT_PASSED');
});
