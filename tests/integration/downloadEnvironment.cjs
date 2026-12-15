'use strict';

const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFileSync, execFile } = require('child_process');
const { promisify } = require('util');
const runFile = promisify(execFile);
const { check } = require('./downloadSchema.cjs');
const EXE = 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe';
const PORT = 33322;
const RUNTIME = ['CLEARDB_DATABASE_URL', 'DATABASE_URL', 'DB_HOST', 'DB_NAME', 'DB_USER',
  'DB_PASS', 'AWS_DB_HOST', 'AWS_DB_NAME', 'AWS_DB_USER', 'AWS_DB_PASS'];
const preserved = ['controllers/api/userRoutes/userRoutes.js', 'services/learner/learnerTranscriptService.js', 'services/learner/transcriptCmeService.js', 'tests/learnerTranscriptCme.test.js', 'docs/phase2b-transcript-cme.md', 'docs/phase2b-transcript-cme-example.json'];
const normalize = value => path.resolve(value).replace(/\\+$/, '').toLowerCase();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function powershell(source) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', source],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
}
function listeners(port) {
  return execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    .split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(parts => parts[0] === 'TCP' && parts[3] === 'LISTENING' && parts[1].endsWith(`:${port}`))
    .map(parts => ({ address: parts[1], pid: Number(parts[4]) }));
}
function rejectRuntime() {
  check(process.versions.node === '22.24.0', 'verified Node runtime');
  check(!RUNTIME.some(key => process.env[key]), 'inherited runtime database configuration');
  check(!process.env.NODE_OPTIONS, 'unexpected inherited Node preload');
}
function cleanEnv(extra = {}) {
  const result = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
    'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'SystemDrive']) {
    if (process.env[key]) result[key] = process.env[key];
  }
  return { ...result, ...extra };
}
async function validateRoot(root) {
  check(path.isAbsolute(root) && path.basename(root).match(/^healthmap-download-mysql-[a-f0-9]{32}$/), 'temporary root name');
  check(normalize(path.dirname(root)) === normalize(os.tmpdir()), 'temporary root parent');
  check(normalize(await fs.realpath(root)) === normalize(root), 'canonical temporary root');
  check(normalize(await fs.realpath(path.dirname(root))) === normalize(path.dirname(root)), 'canonical temporary parent');
  check(!(await fs.lstat(root)).isSymbolicLink(), 'temporary root reparse point');
}
async function save(root, name, value) {
  await fs.writeFile(path.join(root, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
async function readManifest(root) {
  rejectRuntime();
  await validateRoot(root);
  const m = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  check(m.port === PORT && m.host === '127.0.0.1' && m.root === root && m.exe === EXE,
    'manifest target');
  check(m.database === `healthmap_download_test_${path.basename(root).slice(-32)}`,
    'manifest database');
  check(m.dataDir === path.join(root, 'data'), 'manifest data directory');
  check(m.ownerSid === powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'), 'current process owner');
  return m;
}
async function verifyHost(m) {
  check(powershell('(Get-Service -Name MySQL80).Status.ToString()') === m.existingService, 'existing MySQL80 service unchanged');
  await validateRoot(m.root);
  check(normalize(await fs.realpath(m.dataDir)) === normalize(m.dataDir), 'canonical data directory');
  check(hash(await fs.readFile(EXE)) === m.exeHash, 'executable hash');
  const processInfo = JSON.parse(powershell(
    `$taskProcess = Get-CimInstance Win32_Process -Filter "ProcessId=${m.pid}"; ` +
    `if (!$taskProcess) { throw 'Owned process absent' }; ` +
    `$taskOwner = Invoke-CimMethod -InputObject $taskProcess -MethodName GetOwnerSid; ` +
    `[pscustomobject]@{Path=$taskProcess.ExecutablePath;Command=$taskProcess.CommandLine;Sid=$taskOwner.Sid} | ConvertTo-Json -Compress`));
  check(normalize(processInfo.Path) === normalize(EXE) && processInfo.Sid === m.ownerSid, 'executable and process ownership');
  check(processInfo.Command.includes(path.join(m.root, 'my.ini')), 'owned process configuration');
  const actual = listeners(PORT);
  check(actual.length === 1 && actual[0].address === `127.0.0.1:${PORT}` && actual[0].pid === m.pid,
    'owned loopback listener');
  const uuid = (await fs.readFile(path.join(m.dataDir, 'auto.cnf'), 'utf8')).match(/^server-uuid=([a-f0-9-]+)$/m)?.[1];
  check(uuid === m.uuid, 'data-directory UUID');
  check(JSON.stringify(listeners(3306)) === JSON.stringify(m.existing3306), 'existing listener unchanged');
}
async function resolveServerPid(m) {
  // Windows MySQL may retain a launcher/watchdog and put the actual server in
  // a direct child. Never adopt a listener solely because its port matches.
  const serverPid = Number((await fs.readFile(path.join(m.root, 'mysql.pid'), 'utf8')).trim());
  check(Number.isSafeInteger(serverPid) && serverPid > 0, 'server PID file');
  const launcherPid = m.launcherPid || m.pid;
  const info = JSON.parse(powershell(
    `$taskProcess = Get-CimInstance Win32_Process -Filter "ProcessId=${serverPid}"; ` +
    `if (!$taskProcess) { throw 'Owned process absent' }; ` +
    `$taskOwner = Invoke-CimMethod -InputObject $taskProcess -MethodName GetOwnerSid; ` +
    `[pscustomobject]@{Path=$taskProcess.ExecutablePath;Command=$taskProcess.CommandLine;Sid=$taskOwner.Sid;Parent=$taskProcess.ParentProcessId} | ConvertTo-Json -Compress`));
  check((serverPid === launcherPid || info.Parent === launcherPid) &&
    normalize(info.Path) === normalize(EXE) && info.Sid === m.ownerSid &&
    info.Command.includes(path.join(m.root, 'my.ini')), 'owned server child identity');
  m.launcherPid = launcherPid;
  m.pid = serverPid;
  await verifyHost(m);
  await fs.writeFile(path.join(m.root, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
}
function connection(m, credentials, database = m.database) {
  const Sequelize = require('sequelize');
  return new Sequelize(database, credentials.username, credentials.password, {
    host: m.host, port: PORT, dialect: 'mysql', logging: false, retry: { max: 0 },
    dialectOptions: { connectTimeout: 5000 }, pool: { max: credentials.username === 'healthmap_download_tester' ? 4 : 1, min: 0, acquire: 10000 },
  });
}
async function credential(root, role) {
  check(['root', 'provisioner', 'tester'].includes(role), 'credential role');
  return JSON.parse(await fs.readFile(path.join(root, `${role}.json`), 'utf8'));
}
async function verifyIdentity(db, m, username, transaction, database = m.database) {
  await verifyHost(m);
  const [[identity]] = await db.query(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS dir, @@server_uuid AS uuid, VERSION() AS version, @@lower_case_table_names AS casing',
    { ...(transaction ? { transaction } : {}) });
  check(identity.db === database && identity.account === `${username}@127.0.0.1` &&
    Number(identity.port) === PORT && normalize(identity.dir) === normalize(m.dataDir) &&
    identity.uuid === m.uuid && identity.version === '8.0.33' && Number(identity.casing) === 1,
  'connected server/database/account identity');
}
async function verifyPermissions(rootDb, m) {
  for (const [username, expected] of [
    ['healthmap_download_tester', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
    ['healthmap_download_provisioner', ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'INDEX', 'REFERENCES']],
  ]) {
    const options = { replacements: { grantee: `'${username}'@'127.0.0.1'`, username } };
    const [global] = await rootDb.query('SELECT PRIVILEGE_TYPE AS privilege_type, IS_GRANTABLE AS grantable FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=:grantee', options);
    check(global.every(row => row.privilege_type === 'USAGE' && row.grantable === 'NO'), 'no global account privileges');
    const [grants] = await rootDb.query('SELECT TABLE_SCHEMA AS db, PRIVILEGE_TYPE AS privilege_type, IS_GRANTABLE AS grantable FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=:grantee', options);
    check(grants.length === expected.length && grants.every(row =>
      row.db.replace(/\\([_%])/g, '$1') === m.database && row.grantable === 'NO' && expected.includes(row.privilege_type)), 'exact scoped account permissions');
    for (const table of ['tables_priv', 'columns_priv', 'procs_priv', 'global_grants', 'proxies_priv']) {
      const [[row]] = await rootDb.query(`SELECT COUNT(*) AS n FROM mysql.${table} WHERE User=:username AND Host='127.0.0.1'`, options);
      check(Number(row.n) === 0, 'no indirect account privileges');
    }
    const [[roles]] = await rootDb.query("SELECT COUNT(*) AS n FROM mysql.role_edges WHERE TO_USER=:username AND TO_HOST='127.0.0.1'", options);
    check(Number(roles.n) === 0, 'no granted account roles');
  }
  const [[mandatory]] = await rootDb.query('SELECT @@mandatory_roles AS roles');
  check(!mandatory.roles || mandatory.roles === 'NONE', 'no mandatory account roles');
  return { tester: 'scoped SELECT/INSERT/UPDATE/DELETE', provisioner: 'scoped SELECT/INSERT/UPDATE/DELETE/CREATE/ALTER/INDEX/REFERENCES', globalPrivileges: false, roles: false, grantOption: false };
}
function loadModels(db) {
  const Module = require('module');
  const target = require.resolve('../../config/connection');
  check(!require.cache[target] && !Object.keys(require.cache).some(file => /[\\/]models[\\/]/.test(file)), 'fresh model process');
  require.cache[target] = { id: target, filename: target, loaded: true, exports: db };
  const original = Module._load;
  Module._load = function (name, ...args) {
    check(!/dotenv|[\\/](app|server)\.js$|^\.\.\/\.\.\/(app|server)$/.test(name), 'forbidden runtime startup import');
    return original.call(this, name, ...args);
  };
  const models = require('../../models');
  check(Object.values(models).every(model => model.sequelize === db), 'single verified model connection');
  return models;
}
async function createInstance(root) {
  rejectRuntime();
  check(listeners(PORT).length === 0, 'dedicated port must be unused');
  // Probe binding too; the real server must still bind successfully, with no fallback.
  await new Promise((resolve, reject) => {
    const probe = net.createServer(); probe.once('error', reject);
    probe.listen(PORT, '127.0.0.1', () => probe.close(resolve));
  });
  check(execFileSync(EXE, ['--no-defaults', '--version'], { encoding: 'utf8', windowsHide: true }).includes('Ver 8.0.33 '), 'MySQL version');
  check(path.isAbsolute(root) && normalize(path.dirname(root)) === normalize(os.tmpdir()) &&
    /^healthmap-download-mysql-[a-f0-9]{32}$/.test(path.basename(root)), 'new temporary root');
  await fs.mkdir(root); // No recursive creation or reuse.
  const ownerSid = powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
  execFileSync('icacls.exe', [root, '/inheritance:r', '/grant:r', `*${ownerSid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { windowsHide: true });
  await validateRoot(root);
  const m = { root, dataDir: path.join(root, 'data'), host: '127.0.0.1', port: PORT,
    database: `healthmap_download_test_${path.basename(root).slice(-32)}`, exe: EXE,
    exeHash: hash(await fs.readFile(EXE)), ownerSid, existing3306: listeners(3306), existingService: powershell('(Get-Service -Name MySQL80).Status.ToString()'),
    preserved: Object.fromEntries(await Promise.all(preserved.map(async file => [file, hash(await fs.readFile(path.resolve(__dirname, '../..', file)))]))) };
  await fs.mkdir(m.dataDir);
  await fs.mkdir(path.join(root, 'tmp'));
  const secret = () => crypto.randomBytes(32).toString('hex');
  const rootCredential = { username: 'root', password: secret() };
  const provisioner = { username: 'healthmap_download_provisioner', password: secret() };
  const reader = { username: 'healthmap_download_tester', password: secret() };
  for (const [name, value] of [['root', rootCredential], ['provisioner', provisioner], ['tester', reader]]) await save(root, `${name}.json`, value);
  const ini = `[mysqld]\nbasedir="${path.dirname(path.dirname(EXE)).replace(/\\/g, '/')}"\ndatadir="${m.dataDir.replace(/\\/g, '/')}"\ntmpdir="${path.join(root, 'tmp').replace(/\\/g, '/')}"\nport=${PORT}\nbind-address=127.0.0.1\nlower_case_table_names=1\nmysqlx=OFF\nlocal-infile=OFF\nsecure-file-priv=NULL\nskip-log-bin\nskip-name-resolve\nlog-error="${path.join(root, 'mysql.err').replace(/\\/g, '/')}"\npid-file="${path.join(root, 'mysql.pid').replace(/\\/g, '/')}"\n`;
  const config = path.join(root, 'my.ini');
  await fs.writeFile(config, ini, { flag: 'wx' });
  await runFile(EXE, [`--defaults-file=${config}`, '--initialize-insecure'], { windowsHide: true, timeout: 120000 });
  m.uuid = (await fs.readFile(path.join(m.dataDir, 'auto.cnf'), 'utf8')).match(/^server-uuid=([a-f0-9-]+)$/m)?.[1];
  check(/^[a-f0-9-]{36}$/.test(m.uuid || ''), 'initialized UUID');
  // Init-file runs only inside the new private data directory's owned process.
  // Root is secured before accepting clients; no credentials appear in argv.
  const grantDb = m.database.replace(/_/g, '\\_');
  const bootstrap = [
    `ALTER USER 'root'@'localhost' IDENTIFIED BY '${rootCredential.password}';`,
    `CREATE USER 'root'@'127.0.0.1' IDENTIFIED BY '${rootCredential.password}';`,
    "GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION;",
    `CREATE DATABASE \`${m.database}\` CHARACTER SET utf8mb4;`,
    `CREATE USER '${provisioner.username}'@'127.0.0.1' IDENTIFIED BY '${provisioner.password}';`,
    `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON \`${grantDb}\`.* TO '${provisioner.username}'@'127.0.0.1';`,
    `CREATE USER '${reader.username}'@'127.0.0.1' IDENTIFIED BY '${reader.password}';`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${grantDb}\`.* TO '${reader.username}'@'127.0.0.1';`,
  ].join('\n');
  const bootstrapFile = path.join(root, 'bootstrap.sql');
  await fs.writeFile(bootstrapFile, bootstrap, { flag: 'wx', mode: 0o600 });
  check(listeners(PORT).length === 0, 'port recheck immediately before startup');
  const child = spawn(EXE, [`--defaults-file=${config}`, `--init-file=${bootstrapFile}`, '--standalone'],
    { detached: true, stdio: 'ignore', windowsHide: true, env: cleanEnv() });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  m.pid = child.pid; m.launcherPid = child.pid; child.unref();
  await save(root, 'manifest.json', m);
  for (let i = 0; i < 100 && listeners(PORT).length === 0; i++) await delay(250);
  await resolveServerPid(m);
  const db = connection(m, rootCredential);
  try {
    await verifyIdentity(db, m, 'root');
    await verifyPermissions(db, m);
  } finally { await db.close(); }
  await fs.unlink(bootstrapFile);
  return m;
}
async function withVerified(root, work) {
  const m = await readManifest(root);
  await verifyHost(m); // Independently verify OS ownership before any connection.
  const admin = connection(m, await credential(root, 'root'));
  const provisionerCredential = await credential(root, 'provisioner');
  const db = connection(m, provisionerCredential);
  try {
    await verifyIdentity(admin, m, 'root');
    const permissions = await verifyPermissions(admin, m);
    await verifyIdentity(db, m, provisionerCredential.username);
    const verify = async transaction => {
      await verifyIdentity(db, m, provisionerCredential.username, transaction);
      await verifyPermissions(admin, m);
    };
    return await work({ m, db, verify, permissions });
  } finally { try { await db.close(); } finally { await admin.close(); } }
}
async function stop(root) {
  const m = await readManifest(root);
  await resolveServerPid(m);
  await verifyHost(m);
  const db = connection(m, await credential(root, 'root'));
  try { await verifyIdentity(db, m, 'root'); await db.query('SHUTDOWN'); }
  finally { await db.close().catch(() => {}); }
  for (let i = 0; i < 100; i++) {
    const alive = [m.pid, m.launcherPid].some(pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (!alive && listeners(PORT).length === 0) {
      check(JSON.stringify(listeners(3306)) === JSON.stringify(m.existing3306), 'existing listener preserved after shutdown');
      await save(root, 'stopped.json', { pid: m.pid, exited: true, portFree: true, existing3306Unchanged: true });
      return m;
    }
    await delay(250);
  }
  check(false, 'owned process failed to exit; evidence retained');
}
async function remove(root) {

  const m = await readManifest(root);
  const stopped = JSON.parse(await fs.readFile(path.join(root, 'stopped.json'), 'utf8'));
  check(stopped.pid === m.pid && stopped.exited && listeners(PORT).length === 0, 'cleanup requires verified shutdown');
  check(JSON.stringify(listeners(3306)) === JSON.stringify(m.existing3306), 'existing listener preserved before removal');
  async function checkTree(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      check(!entry.isSymbolicLink() && normalize(await fs.realpath(target)) === normalize(target), 'cleanup reparse point');
      if (entry.isDirectory()) await checkTree(target);
    }
  }
  check(powershell('(Get-Service -Name MySQL80).Status.ToString()') === m.existingService, 'existing service preserved before removal');
  for (const pid of [m.pid, m.launcherPid]) { let alive = false; try { process.kill(pid, 0); alive = true; } catch {} check(!alive, 'owned processes exited before removal'); }
  await checkTree(root);
  await fs.rm(root, { recursive: true }); // Validated absolute private root only.
  check(listeners(PORT).length === 0, 'port free after removal');
  return { removed: true, ownedPidExited: true, portFree: true, existing3306Unchanged: true };
}
async function execute(root) {
  let stage = 'create';
  try {
    const m = await createInstance(root);
    console.log(JSON.stringify({ stage: 'instance', verified: true, pid: m.pid, port: PORT, uuid: m.uuid }));
    stage = 'schema';
    const schema = await withVerified(root, async ({ m, db, verify }) =>
      require('./downloadSchema.cjs').initialize(db, loadModels(db), m, verify));
    await save(root, 'schema-report.json', schema);
    console.log(JSON.stringify({ stage, verified: true, tableCount: schema.tableCount }));
    // A fresh process is required for each model binding.
    stage = 'tests';
    await childMode(root, 'RUN_TESTS');
    for (const [file, digest] of Object.entries(m.preserved)) check(hash(await fs.readFile(path.resolve(__dirname, '../..', file))) === digest, 'Phase 2B file preservation');
    stage = 'cleanup';
    await stop(root);
    console.log(JSON.stringify({ stage, ...await remove(root), preservedPhase2BFiles: 6 }));
  } catch (error) {
    const report = { frames: String(error.stack).split('\n').slice(1, 5), failedStage: stage, code: error.original?.code || error.code || error.name,
      check: error.message.startsWith('Download check failed:') ? error.message : 'Operation failed; private diagnostics retained' };
    console.error(JSON.stringify(report));
    try { await save(root, 'failure.json', report); } catch { /* retain existing evidence */ }
    try { if (listeners(PORT).length) await stop(root); } catch {
      console.error('Owned shutdown could not be verified; no process was killed and evidence was retained.');
    }
    process.exitCode = 1;
  }
}
async function childMode(root, mode) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, root, mode], {
      windowsHide: true, env: cleanEnv(), stdio: 'inherit',
    });
    const deadline = setTimeout(() => child.kill(), 180000);
    child.once('exit', () => clearTimeout(deadline));
    child.once('error', error => { clearTimeout(deadline); reject(error); });
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Download check failed: child ${mode}`)));
  });
}
module.exports = { PORT, cleanEnv, readManifest, verifyHost, connection, credential,
  verifyIdentity, verifyPermissions, loadModels, withVerified, listeners };
if (require.main === module) {
  const [root, mode] = process.argv.slice(2);
  (async () => {
    rejectRuntime();
    if (mode === 'EXECUTE') return execute(root);
    if (mode === 'STOP_INSTANCE') return stop(root);
    if (mode === 'REMOVE_INSTANCE') return console.log(JSON.stringify(await remove(root)));
    if (mode === 'RUN_TESTS') {
      await withVerified(root, async ({ permissions }) => console.log(JSON.stringify({ stage: 'permissions', ...permissions })));
      const file = path.join(__dirname, 'downloadRecording.integration.cjs');
      const result = await runFile(process.execPath, ['--test', '--test-concurrency=1', file], {
        env: cleanEnv({ DOWNLOAD_TEST_ROOT: root }), windowsHide: true, timeout: 120000,
      }).catch(async error => {
        await fs.writeFile(path.join(root, 'tests.tap'), (error.stdout || '') + (error.stderr || ''));
        throw new Error('Download check failed: integration suite; private TAP retained');
      });
      await fs.writeFile(path.join(root, 'tests.tap'), result.stdout + result.stderr);
      process.stdout.write(result.stdout);
      return;
    }
    check(false, 'explicit lifecycle mode required');
  })().catch(error => {
    console.error(error.message.startsWith('Download check failed:') ? error.message :
      'Download lifecycle failed; driver details withheld; no fallback or reset attempted.');
    process.exitCode = 1;
  });
}
