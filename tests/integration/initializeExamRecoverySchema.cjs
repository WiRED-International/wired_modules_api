'use strict';

// Explicit, one-shot DDL for this disposable instance only. No application boot.
const path = require('path');
const fs = require('fs/promises');
const { QueryTypes } = require('sequelize');
const { readConfig, assertFreshProcess } = require('./examRecoveryHarness.cjs');
const EXPECTED = Object.freeze({
  database: 'healthmap_exam_test_1c3388c69cf40afb', port: 33317,
  uuid: '5c8db55e-e269-11f1-b3ea-00a5548b5730', account: 'root@127.0.0.1',
});
const ALLOWED = Object.freeze(['roles', 'countries', 'cities', 'organizations', 'users',
  'programs', 'locations', 'classes', 'class_enrollments', 'exam_templates', 'exams',
  'exam_questions', 'exam_template_questions', 'exam_class', 'exam_user_access', 'exam_sessions']);
const TYPES = {
  INTEGER: /^INT(?:EGER)?(?:\(\d+\))?$/i, FLOAT: /^FLOAT(?:\(.*\))?$/i,
  DATE: /^DATETIME(?:\([0-6]\))?$/i, DATEONLY: /^DATE$/i,
  BOOLEAN: /^TINYINT\(1\)$/i, STRING: /^VARCHAR\(\d+\)$/i,
  TEXT: /^TEXT$/i, JSON: /^JSON$/i, ENUM: /^ENUM\(/i,
};
const inventorySql = 'SELECT TABLE_NAME AS name, TABLE_TYPE AS kind, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = :schema';
const normalize = value => path.win32.resolve(value).replace(/\\+$/, '').toLowerCase();
function fail(check) { throw new Error(`Exam schema initialization stopped: ${check}. No automatic retry/reset.`); }

function buildPlan(connection, models) {
  const registry = new Map(Object.values(connection.models).map(model => [String(model.getTableName()).toLowerCase(), model]));
  const through = models.Exams?.associations.classes?.through.model;
  if (!through || through.getTableName() !== 'exam_class' ||
      models.Classes?.associations.exams?.through.model !== through ||
      !models.Users?.associations.class_enrollments || !models.ExamSessions?.associations.users) fail('associations');
  const roots = [models.Users, models.Exams, models.ExamSessions, models.ExamUserAccess,
    models.ExamQuestions, models.ExamTemplateQuestions, models.ClassEnrollments, through];
  const visited = new Set();
  const visiting = new Set();
  const plan = [];
  function visit(model) {
    const table = model?.getTableName();
    if (!model || typeof table !== 'string' || !ALLOWED.includes(table) || model.sequelize !== connection) fail('model allowlist/connection');
    if (visited.has(table)) return;
    if (visiting.has(table)) fail('non-self foreign-key cycle');
    visiting.add(table);
    for (const attribute of Object.values(model.rawAttributes)) {
      if (!TYPES[attribute.type.key]) fail('unsupported column type');
      if (attribute.references) {
        const target = attribute.references.model;
        if (typeof target !== 'string' || !ALLOWED.includes(target.toLowerCase())) fail('foreign-key dependency outside allowlist');
        if (target.toLowerCase() !== table) visit(registry.get(target.toLowerCase()));
        if (!registry.get(target.toLowerCase())?.rawAttributes[attribute.references.key]) fail('foreign-key target column');
      }
    }
    visiting.delete(table);
    visited.add(table);
    plan.push(model);
  }
  roots.forEach(visit);
  if (visited.size !== ALLOWED.length || ALLOWED.some(table => !visited.has(table))) fail('incomplete dependency closure');
  const snapshot = models.ExamSessions.rawAttributes.questions_snapshot;
  if (snapshot?.type.key !== 'JSON' || snapshot.allowNull !== true) fail('snapshot metadata');
  return plan;
}

async function verifyIdentity(connection, config) {
  const [identity] = await connection.query(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS data_dir, @@server_uuid AS uuid, VERSION() AS version, @@lower_case_table_names AS casing',
    { type: QueryTypes.SELECT }
  );
  if (config.database !== EXPECTED.database || config.dbPort !== EXPECTED.port ||
      identity?.db !== EXPECTED.database || identity.account !== EXPECTED.account ||
      Number(identity.port) !== EXPECTED.port || identity.uuid !== EXPECTED.uuid ||
      identity.version !== '8.0.33' || normalize(identity.data_dir) !== normalize(config.dataDir)) fail('administrator/server identity');
  if (Number(identity.casing) !== 1) fail('lower_case_table_names compatibility');
  const realDir = await fs.realpath(config.dataDir);
  if (normalize(realDir) !== normalize(config.dataDir)) fail('data-directory resolution');
  return identity;
}

function fieldName(model, field) {
  const name = typeof field === 'string' ? field : field.attribute || field.name;
  return model.rawAttributes[name]?.field || name;
}

async function verifySchema(connection, plan, schema) {
  const queryOptions = { type: QueryTypes.SELECT, replacements: { schema } };
  const inventory = await connection.query(inventorySql, queryOptions);
  if (inventory.length !== plan.length || plan.some(model => !inventory.some(row =>
    row.name === model.getTableName() && row.kind === 'BASE TABLE' && row.engine === 'InnoDB'))) fail('table inventory/engines');
  const qi = connection.getQueryInterface();
  const results = [];
  for (const model of plan) {
    const table = model.getTableName();
    const columns = await qi.describeTable(table);
    const attributes = Object.entries(model.rawAttributes);
    if (Object.keys(columns).length !== attributes.length) fail(`column inventory ${table}`);
    for (const [name, attr] of attributes) {
      const column = columns[attr.field || name];
      const nullable = !attr.primaryKey && attr.allowNull !== false;
      if (!column || !TYPES[attr.type.key].test(column.type) || column.allowNull !== nullable ||
          Boolean(column.primaryKey) !== Boolean(attr.primaryKey)) fail(`column definition ${table}.${name}`);
      if (attr.type.key === 'STRING' && column.type.toUpperCase() !== attr.type.toSql().toUpperCase()) fail(`string length ${table}.${name}`);
      if (attr.type.key === 'ENUM' && column.type !==
          `ENUM(${attr.type.values.map(value => connection.escape(value)).join(',')})`) fail(`enum values ${table}.${name}`);
    }
    const fks = await qi.getForeignKeyReferencesForTable(table);
    const expectedFks = attributes.filter(([, attr]) => attr.references);
    if (fks.length !== expectedFks.length || expectedFks.some(([name, attr]) => !fks.some(fk =>
      fk.columnName === (attr.field || name) && fk.referencedTableSchema === schema &&
      fk.referencedTableName.toLowerCase() === attr.references.model.toLowerCase() &&
      fk.referencedColumnName === attr.references.key))) fail(`foreign keys ${table}`);
    const indexes = await qi.showIndex(table);
    const expectedIndexes = [...(model.options.indexes || []),
      ...Object.values(model.uniqueKeys || {}).map(key => ({ ...key, unique: true }))];
    const primary = attributes.filter(([, attr]) => attr.primaryKey).map(([name, attr]) => attr.field || name);
    if (primary.length) expectedIndexes.push({ unique: true, primary: true, fields: primary });
    for (const index of expectedIndexes) {
      const fields = index.fields.map(field => fieldName(model, field));
      if (!indexes.some(actual => Boolean(actual.unique) === Boolean(index.unique) &&
          (!index.primary || actual.primary) && actual.fields.length === fields.length &&
          actual.fields.every((field, i) => field.attribute === fields[i] && !field.length))) fail(`index ${table}`);
    }
    const counts = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``, { type: QueryTypes.SELECT });
    if (Number(counts[0].count) !== 0) fail(`unexpected records ${table}`);
    results.push({ table, columns: attributes.length, foreignKeys: fks.length, indexes: indexes.length, rows: 0 });
  }
  return results;
}

async function initializeExamRecoverySchema({ connection, models, config, authorization }) {
  if (authorization !== 'CREATE_EMPTY_SCHEMA') fail('explicit authorization required');
  // Resolve and validate the entire graph before any DDL.
  const plan = buildPlan(connection, models);
  await verifyIdentity(connection, config);
  const options = { type: QueryTypes.SELECT, replacements: { schema: config.database } };
  const inventory = await connection.query(inventorySql, options);
  if (inventory.length) fail('database is not empty');
  const [engine] = await connection.query("SELECT SUPPORT AS support FROM information_schema.ENGINES WHERE ENGINE='InnoDB'", { type: QueryTypes.SELECT });
  if (!['YES', 'DEFAULT'].includes(engine?.support)) fail('InnoDB availability');
  // Individual model sync only, no force/alter, no FK disabling, no migrations.
  for (const model of plan) await model.sync({ engine: 'InnoDB' });
  const tables = await verifySchema(connection, plan, config.database);
  return { database: config.database, verified: true, questionsSnapshot: 'nullable JSON', tables };
}

async function verifyTesterAccess(admin, tester, config, tables) {
  const [identity] = await tester.query(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS data_dir, @@server_uuid AS uuid',
    { type: QueryTypes.SELECT }
  );
  if (identity?.db !== EXPECTED.database || identity.account !== 'healthmap_exam_tester@127.0.0.1' ||
      Number(identity.port) !== EXPECTED.port || identity.uuid !== EXPECTED.uuid ||
      normalize(identity.data_dir) !== normalize(config.dataDir)) fail('tester identity');
  const options = { type: QueryTypes.SELECT, replacements: { grantee: "'healthmap_exam_tester'@'127.0.0.1'" } };
  const global = await admin.query('SELECT PRIVILEGE_TYPE AS privilege_type, IS_GRANTABLE AS grantable FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=:grantee', options);
  if (global.some(row => row.privilege_type !== 'USAGE' || row.grantable !== 'NO')) fail('tester global privileges');
  const grants = await admin.query('SELECT TABLE_SCHEMA AS db, PRIVILEGE_TYPE AS privilege_type, IS_GRANTABLE AS grantable FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=:grantee', options);
  const privileges = new Set(grants.map(row => row.privilege_type));
  if (grants.length !== 4 || ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].some(value => !privileges.has(value)) ||
      grants.some(row => row.db.replace(/\\([_%])/g, '$1') !== config.database || row.grantable !== 'NO')) fail('tester schema privileges');
  for (const table of ['tables_priv', 'columns_priv', 'procs_priv', 'global_grants', 'proxies_priv']) {
    const [count] = await admin.query(`SELECT COUNT(*) AS count FROM mysql.${table} WHERE User='healthmap_exam_tester' AND Host='127.0.0.1'`, { type: QueryTypes.SELECT });
    if (Number(count.count) !== 0) fail('unexpected tester indirect privileges');
  }
  const [roles] = await admin.query("SELECT COUNT(*) AS count FROM mysql.role_edges WHERE TO_USER='healthmap_exam_tester' AND TO_HOST='127.0.0.1'", { type: QueryTypes.SELECT });
  const [mandatory] = await admin.query('SELECT @@mandatory_roles AS roles', { type: QueryTypes.SELECT });
  if (Number(roles.count) || (mandatory.roles && mandatory.roles !== 'NONE')) fail('tester roles');
  for (const { table } of tables) {
    if (!ALLOWED.includes(table)) fail('tester table allowlist');
    await tester.query(`SELECT * FROM \`${table}\` LIMIT 0`, { type: QueryTypes.SELECT });
  }
  return { canReadAllTables: true, ddlPrivileges: false, grantOption: false, verification: 'read-only privilege metadata; no DDL attempted as tester' };
}

async function run(root, authorization) {
  if (!['CREATE_EMPTY_SCHEMA', 'VERIFY_EXISTING_SCHEMA'].includes(authorization)) fail('explicit authorization required');
  const config = readConfig(JSON.parse(await fs.readFile(path.join(root, 'harness-config.json'), 'utf8')));
  if (config.database !== EXPECTED.database || config.dbPort !== EXPECTED.port) fail('pinned target configuration');
  if (normalize(path.join(root, 'data')) !== normalize(config.dataDir)) fail('configuration directory');
  const credentials = JSON.parse(await fs.readFile(path.join(root, 'credentials.json'), 'utf8'));
  if (typeof credentials.loopbackAdministrator !== 'string' || !credentials.loopbackAdministrator) fail('administrator credential');
  assertFreshProcess();
  const Sequelize = require('sequelize');
  const connection = new Sequelize(config.database, 'root', credentials.loopbackAdministrator, {
    host: config.host, port: config.dbPort, dialect: 'mysql', logging: false,
    retry: { max: 0 }, dialectOptions: { connectTimeout: 5000 },
  });
  let tester;
  try {
    // Verify before importing real models; config/connection and dotenv never run.
    await verifyIdentity(connection, config);
    const target = require.resolve('../../config/connection');
    require.cache[target] = { id: target, filename: target, loaded: true, exports: connection };
    const models = require('../../models');
    const result = authorization === 'CREATE_EMPTY_SCHEMA'
      ? await initializeExamRecoverySchema({ connection, models, config, authorization })
      : { database: config.database, verified: true, questionsSnapshot: 'nullable JSON',
          tables: await verifySchema(connection, buildPlan(connection, models), config.database) };
    tester = new Sequelize(config.database, config.username, config.password, {
      host: config.host, port: config.dbPort, dialect: 'mysql', logging: false,
      retry: { max: 0 }, dialectOptions: { connectTimeout: 5000 },
    });
    result.tester = await verifyTesterAccess(connection, tester, config, result.tables);
    return result;
  } finally {
    try { if (tester) await tester.close(); } finally { await connection.close(); }
  }
}

module.exports = { EXPECTED, ALLOWED, buildPlan, verifyIdentity, verifySchema, verifyTesterAccess, initializeExamRecoverySchema, run };
if (require.main === module) {
  run(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Our own check labels contain no supplied secrets. Never print driver SQL.
    console.error(error.message.startsWith('Exam schema initialization stopped:') ? error.message :
      'Exam schema initialization failed. Partial schema may remain; no automatic retry/reset.');
    process.exitCode = 1;
  });
}
