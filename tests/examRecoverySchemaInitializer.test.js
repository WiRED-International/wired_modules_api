'use strict';
const fs = require('fs/promises');
const path = require('path');
const { execFileSync } = require('child_process');
const initializer = require('./integration/initializeExamRecoverySchema.cjs');

function fixture() {
  const connection = { models: {}, query: jest.fn() };
  const names = {
    roles: 'Roles', countries: 'Countries', cities: 'Cities', organizations: 'Organizations', users: 'Users',
    programs: 'Programs', locations: 'Locations', classes: 'Classes', class_enrollments: 'ClassEnrollments',
    exam_templates: 'ExamTemplates', exams: 'Exams', exam_questions: 'ExamQuestions',
    exam_template_questions: 'ExamTemplateQuestions', exam_class: 'ExamClass',
    exam_user_access: 'ExamUserAccess', exam_sessions: 'ExamSessions',
  };
  const models = {};
  for (const [table, name] of Object.entries(names)) {
    const model = { sequelize: connection, getTableName: () => table,
      rawAttributes: { id: { type: { key: 'INTEGER' }, primaryKey: true, allowNull: false } },
      associations: {}, options: { indexes: [] }, uniqueKeys: {}, sync: jest.fn().mockResolvedValue() };
    models[name] = connection.models[name] = model;
  }
  const dependencies = {
    Cities: ['Countries'], Organizations: ['Cities'], Users: ['Roles', 'Countries', 'Organizations'],
    Locations: ['Countries', 'Locations'], Classes: ['Locations', 'Programs', 'Users', 'Organizations'],
    ClassEnrollments: ['Classes', 'Users'], Exams: ['ExamTemplates'], ExamQuestions: ['Exams'],
    ExamTemplateQuestions: ['ExamTemplates'], ExamClass: ['Exams', 'Classes'],
    ExamUserAccess: ['Exams', 'Users'], ExamSessions: ['Exams', 'Users', 'Classes'],
  };
  for (const [name, targets] of Object.entries(dependencies)) for (const target of targets) {
    models[name].rawAttributes[`${target}_id`] = { type: { key: 'INTEGER' }, allowNull: true,
      references: { model: models[target].getTableName(), key: 'id' } };
  }
  models.Exams.associations.classes = { through: { model: models.ExamClass } };
  models.Classes.associations.exams = { through: { model: models.ExamClass } };
  models.Users.associations.class_enrollments = {};
  models.ExamSessions.associations.users = {};
  models.ExamSessions.rawAttributes.questions_snapshot = { type: { key: 'JSON' }, allowNull: true };
  return { connection, models };
}
afterEach(() => jest.restoreAllMocks());

test('plans complete FK closure, through model, and self-reference without DDL', () => {
  const { connection, models } = fixture();
  const plan = initializer.buildPlan(connection, models);
  expect(plan).toHaveLength(16);
  expect(new Set(plan.map(m => m.getTableName()))).toEqual(new Set(initializer.ALLOWED));
  for (const model of plan) for (const attr of Object.values(model.rawAttributes)) {
    if (attr.references && attr.references.model !== model.getTableName()) {
      expect(plan.findIndex(m => m.getTableName() === attr.references.model)).toBeLessThan(plan.indexOf(model));
    }
  }
  expect(connection.query).not.toHaveBeenCalled();
  for (const model of plan) expect(model.sync).not.toHaveBeenCalled();
});

test.each(['foreign table', 'cycle', 'missing association', 'snapshot', 'connection'])
('refuses unsafe model metadata before I/O: %s', reason => {
  const { connection, models } = fixture();
  if (reason === 'foreign table') models.Users.rawAttributes.extra = { type: { key: 'INTEGER' }, references: { model: 'production', key: 'id' } };
  if (reason === 'cycle') models.Roles.rawAttributes.extra = { type: { key: 'INTEGER' }, references: { model: 'users', key: 'id' } };
  if (reason === 'missing association') delete models.Exams.associations.classes;
  if (reason === 'snapshot') models.ExamSessions.rawAttributes.questions_snapshot.allowNull = false;
  if (reason === 'connection') models.Users.sequelize = {};
  expect(() => initializer.buildPlan(connection, models)).toThrow();
  expect(connection.query).not.toHaveBeenCalled();
  Object.values(models).forEach(model => expect(model.sync).not.toHaveBeenCalled());
});

const config = { database: initializer.EXPECTED.database, dbPort: 33317,
  dataDir: 'C:\\temporary\\exam-recovery-mysql-fixture\\data' };
function identityConnection() {
  const identity = { db: config.database, port: 33317, account: 'root@127.0.0.1',
    data_dir: config.dataDir + '\\', uuid: initializer.EXPECTED.uuid, version: '8.0.33', casing: 1 };
  const connection = { query: jest.fn().mockResolvedValue([identity]) };
  jest.spyOn(fs, 'realpath').mockResolvedValue(config.dataDir);
  return { identity, connection };
}
test.each(['db', 'account', 'port', 'uuid', 'data_dir', 'version', 'casing'])
('rejects wrong live identity: %s', async field => {
  const { identity, connection } = identityConnection();
  identity[field] = 'wrong';
  await expect(initializer.verifyIdentity(connection, config)).rejects.toThrow();
});
test('normalizes Windows path separators and trailing separator', async () => {
  const { identity, connection } = identityConnection();
  identity.data_dir = config.dataDir.replace(/\\/g, '/') + '/';
  await expect(initializer.verifyIdentity(connection, config)).resolves.toBe(identity);
});
test('authorization is required before any query', async () => {
  const { connection, models } = fixture();
  await expect(initializer.initializeExamRecoverySchema({ connection, models, config })).rejects.toThrow('authorization');
  expect(connection.query).not.toHaveBeenCalled();
});
test('nonempty database refuses all DDL', async () => {
  const { connection, models } = fixture();
  const { identity } = identityConnection();
  connection.query.mockResolvedValueOnce([identity]).mockResolvedValueOnce([{ name: 'existing' }]);
  await expect(initializer.initializeExamRecoverySchema({ connection, models, config, authorization: 'CREATE_EMPTY_SCHEMA' })).rejects.toThrow('not empty');
  Object.values(models).forEach(model => expect(model.sync).not.toHaveBeenCalled());
});
test('DDL failure stops once with no retries or reset', async () => {
  const { connection, models } = fixture();
  const { identity } = identityConnection();
  connection.query.mockResolvedValueOnce([identity]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ support: 'DEFAULT' }]);
  models.Roles.sync.mockRejectedValue(new Error('injected DDL failure'));
  await expect(initializer.initializeExamRecoverySchema({ connection, models, config, authorization: 'CREATE_EMPTY_SCHEMA' })).rejects.toThrow('injected DDL failure');
  expect(models.Roles.sync).toHaveBeenCalledTimes(1);
  expect(models.Roles.sync).toHaveBeenCalledWith({ engine: 'InnoDB' });
  Object.values(models).filter(model => model !== models.Roles).forEach(model => expect(model.sync).not.toHaveBeenCalled());
});
test('real model dependency audit remains offline and matches exact allowlist', () => {
  const source = `
    const Sequelize=require('sequelize');
    const db=new Sequelize('healthmap_exam_test_offline00','root','synthetic',{dialect:'mysql',logging:false});
    for(const key of ['query','sync','authenticate','transaction']) db[key]=()=>{throw Error('Offline audit forbids I/O')};
    const target=require.resolve('./config/connection');
    require.cache[target]={id:target,filename:target,loaded:true,exports:db};
    const models=require('./models');
    const initializer=require('./tests/integration/initializeExamRecoverySchema.cjs');
    const plan=initializer.buildPlan(db,models);
    console.log(JSON.stringify(plan.map(model=>({table:model.getTableName(),
      columns:Object.keys(model.rawAttributes), indexes:model.options.indexes,uniqueKeys:model.uniqueKeys,
      enumTypes:Object.values(model.rawAttributes).filter(a=>a.type.key==='ENUM').map(a=>a.type.values)}))));
  `;
  const output = execFileSync(process.execPath, ['-e', source], { cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 20000 });
  const plan = JSON.parse(output.trim());
  expect(new Set(plan.map(row => row.table))).toEqual(new Set(initializer.ALLOWED));
  expect(plan.find(row => row.table === 'exam_sessions').columns).toContain('questions_snapshot');
  expect(plan.find(row => row.table === 'exam_class').columns).toEqual(expect.arrayContaining(['exam_id', 'class_id']));
});

function schemaFixture() {
  const { connection, models } = fixture();
  const model = models.ExamSessions;
  const columns = Object.fromEntries(Object.entries(model.rawAttributes).map(([name, attr]) => [name, {
    type: attr.type.key === 'JSON' ? 'JSON' : 'INT', allowNull: attr.allowNull !== false,
    primaryKey: Boolean(attr.primaryKey),
  }]));
  const references = Object.entries(model.rawAttributes).filter(([,attr]) => attr.references).map(([name, attr]) => ({
    columnName: name, referencedTableSchema: config.database,
    referencedTableName: attr.references.model, referencedColumnName: 'id',
  }));
  const indexes = [{ unique: true, primary: true, fields: [{ attribute: 'id' }] }];
  const qi = { describeTable: jest.fn().mockResolvedValue(columns),
    getForeignKeyReferencesForTable: jest.fn().mockResolvedValue(references), showIndex: jest.fn().mockResolvedValue(indexes) };
  connection.getQueryInterface = () => qi;
  connection.query.mockResolvedValueOnce([{ name: 'exam_sessions', kind: 'BASE TABLE', engine: 'InnoDB' }]).mockResolvedValue([{ count: 0 }]);
  return { connection, model, columns, references, indexes };
}
test('verifies post-creation columns, nullable JSON, FKs, indexes, engine and zero rows', async () => {
  const { connection, model } = schemaFixture();
  await expect(initializer.verifySchema(connection, [model], config.database)).resolves.toEqual([
    { table: 'exam_sessions', columns: 5, foreignKeys: 3, indexes: 1, rows: 0 },
  ]);
});
test('uses rendered STRING default length, not the optional explicit length setting', async () => {
  const { connection, model, columns } = schemaFixture();
  model.rawAttributes.title = { type: { key: 'STRING', options: {}, toSql: () => 'VARCHAR(255)' }, allowNull: true };
  columns.title = { type: 'VARCHAR(255)', allowNull: true, primaryKey: false };
  await expect(initializer.verifySchema(connection, [model], config.database)).resolves.toBeDefined();
});
test.each(['snapshot nullability', 'snapshot type', 'missing FK', 'missing index', 'unexpected rows'])
('detects post-creation mismatch: %s', async reason => {
  const { connection, model, columns, references, indexes } = schemaFixture();
  if (reason === 'snapshot nullability') columns.questions_snapshot.allowNull = false;
  if (reason === 'snapshot type') columns.questions_snapshot.type = 'TEXT';
  if (reason === 'missing FK') references.pop();
  if (reason === 'missing index') indexes.pop();
  if (reason === 'unexpected rows') connection.query.mockResolvedValue([{ count: 1 }]);
  await expect(initializer.verifySchema(connection, [model], config.database)).rejects.toThrow('No automatic retry/reset');
});
