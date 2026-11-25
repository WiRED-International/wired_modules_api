'use strict';

// Standalone test infrastructure only. Importing this module performs no I/O.
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const crypto = require('crypto');

const repo = path.resolve(__dirname, '../..');
const connectionPath = require.resolve('../../config/connection');
const localPath = value => path.resolve(value).toLowerCase();
function refuse() { throw new Error('Isolated exam harness configuration or identity validation failed.'); }

function readConfig(env) {
  if (env.EXAM_RECOVERY_TEST_MODE !== 'ISOLATED') refuse();
  // Do not silently ignore an inherited application/remote database target.
  if (['CLEARDB_DATABASE_URL', 'DATABASE_URL', 'DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASS',
    'AWS_DB_HOST', 'AWS_DB_NAME', 'AWS_DB_USER', 'AWS_DB_PASS'].some(key => env[key])) refuse();
  if (env.EXAM_RECOVERY_TEST_DB_HOST !== '127.0.0.1') refuse();
  const port = value => {
    if (!/^[1-9]\d*$/.test(value || '')) refuse();
    const result = Number(value);
    if (!Number.isInteger(result) || result < 1024 || result > 65535) refuse();
    return result;
  };
  const dbPort = port(env.EXAM_RECOVERY_TEST_DB_PORT);
  const listenPort = port(env.EXAM_RECOVERY_TEST_HTTP_PORT || '3101');
  if ([3000, 3306, 33060].includes(dbPort) || [3000, 3306, 33060].includes(listenPort) || dbPort === listenPort) refuse();
  const database = env.EXAM_RECOVERY_TEST_DB_NAME;
  if (!/^healthmap_exam_test_[a-z0-9]{8,32}$/.test(database || '')) refuse();
  const username = env.EXAM_RECOVERY_TEST_DB_USER;
  if (username !== 'healthmap_exam_tester') refuse();
  const password = env.EXAM_RECOVERY_TEST_DB_PASSWORD;
  if (typeof password !== 'string' || !password.trim()) refuse();
  const dataDir = env.EXAM_RECOVERY_TEST_DB_DATADIR;
  if (!dataDir || !path.isAbsolute(dataDir)) refuse();
  const relative = path.relative(os.tmpdir(), path.resolve(dataDir));
  if (relative.startsWith('..') || path.isAbsolute(relative) ||
      !/^exam-recovery-mysql-[a-z0-9-]+[\\/]data$/i.test(relative)) refuse();
  return Object.freeze({ host: '127.0.0.1', dbPort, database, username, password,
    dataDir: path.resolve(dataDir), listenPort });
}

function assertFreshProcess() {
  const directories = ['models', 'controllers', 'services', 'middleware']
    .map(name => path.join(repo, name) + path.sep);
  if (Object.keys(require.cache).some(file => file === connectionPath ||
      [path.join(repo, 'app.js'), path.join(repo, 'server.js')].includes(file) ||
      directories.some(directory => file.startsWith(directory)))) {
    throw new Error('Run the isolated exam harness in a fresh process.');
  }
}

function loadExamApplication(connection, secret) {
  assertFreshProcess();
  // The real connection module (and its dotenv loader) must never execute.
  require.cache[connectionPath] = {
    id: connectionPath, filename: connectionPath, loaded: true, exports: connection,
  };
  process.env.SECRET = secret;
  const express = require('express');
  const models = require('../../models');
  if (Object.values(models).some(model => model.sequelize !== connection)) refuse();
  const app = express();
  app.use(express.json());
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 'ready', environment: 'isolated-exam-test' });
  });
  app.use('/exams', require('../../controllers/api/examRoutes/examsRoutes'));
  return app;
}

async function verifyIdentity(connection, config) {
  // Paths must resolve to the declared private directory, not a symlink target
  // outside it. The real server identity can only be read after connecting.
  const actualDir = await fs.realpath(config.dataDir);
  if (localPath(actualDir) !== localPath(config.dataDir)) refuse();
  const { QueryTypes } = require('sequelize');
  const rows = await connection.query(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS data_dir',
    { type: QueryTypes.SELECT }
  );
  const identity = rows[0];
  if (rows.length !== 1 || identity.db !== config.database ||
      identity.account !== `${config.username}@127.0.0.1` ||
      Number(identity.port) !== config.dbPort ||
      localPath(identity.data_dir) !== localPath(actualDir)) refuse();
}

function listen(app, port) {
  return new Promise((resolve, reject) => {
    // Binding is the atomic unused-port check. Never switch to another port or
    // touch the process that already owns it.
    const server = app.listen(port, '127.0.0.1');
    server.once('error', reject);
    server.once('listening', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

async function closeListener(server) {
  if (!server) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), 5000);
    timer.unref();
    server.close(error => {
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    });
    server.closeIdleConnections?.();
  });
}

async function startHarness({ env = process.env, createConnection, verify = verifyIdentity,
  loadApplication = loadExamApplication, bind = listen } = {}) {
  const config = readConfig(env);
  assertFreshProcess();
  let connection;
  let server;
  let closing;
  const shutdown = () => {
    if (!closing) closing = (async () => {
      try { await closeListener(server); } finally { if (connection) await connection.close(); }
    })();
    return closing;
  };
  try {
    // Construction is lazy; validation above precedes any network operation.
    const Sequelize = require('sequelize');
    connection = createConnection ? createConnection(config) : new Sequelize(
      config.database, config.username, config.password, {
        host: config.host, port: config.dbPort, dialect: 'mysql', logging: false,
        dialectOptions: { connectTimeout: 5000 }, pool: { max: 8, min: 0, acquire: 10000 },
      }
    );
    await verify(connection, config);
    const secret = crypto.randomBytes(48).toString('hex');
    const app = loadApplication(connection, secret);
    server = await bind(app, config.listenPort);
    return {
      shutdown,
      // Local harness API only; never exposed over HTTP or logged. Tokens are
      // for separately provisioned synthetic IDs, not automatic fixture creation.
      signTestToken(userId) {
        if (!Number.isSafeInteger(userId) || userId <= 0) refuse();
        return require('jsonwebtoken').sign({ id: userId }, secret, { expiresIn: '30m' });
      },
    };
  } catch {
    await shutdown().catch(() => {});
    throw new Error('Isolated exam harness startup refused or failed; no fallback target was used.');
  }
}

module.exports = { readConfig, assertFreshProcess, loadExamApplication, verifyIdentity, listen, startHarness };

if (require.main === module) {
  let running;
  let stopping = false;
  const stop = async () => {
    stopping = true;
    if (running) await running.shutdown();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    stop().catch(() => { process.exitCode = 1; });
  });
  startHarness().then(async handle => {
    running = handle;
    if (stopping) await stop();
    else console.log('Isolated exam test listener ready; health check: /health');
  }).catch(() => {
    console.error('Isolated exam harness refused startup. Check explicit test configuration and server identity.');
    process.exitCode = 1;
  });
}
