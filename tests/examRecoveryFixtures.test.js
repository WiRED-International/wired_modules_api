'use strict';
const fs = require('fs/promises');
jest.mock('./integration/initializeExamRecoverySchema.cjs', () => ({
  ...jest.requireActual('./integration/initializeExamRecoverySchema.cjs'),
  buildPlan: jest.fn(() => []), verifySchema: jest.fn().mockResolvedValue([]),
}));
const schema = require('./integration/initializeExamRecoverySchema.cjs');
const fixtures = require('./integration/provisionExamRecoveryFixtures.cjs');
const config = { database: schema.EXPECTED.database, dbPort: 33317, host: '127.0.0.1',
  username: 'healthmap_exam_tester', dataDir: 'C:\\private\\exam-recovery-mysql-fixture\\data' };
const now = new Date('2026-11-17T12:00:00.123Z');
const authorization = 'CREATE_SYNTHETIC_FIXTURES';

function testEnvironment() {
  let state = Object.fromEntries(schema.ALLOWED.map(table => [table, []]));
  const ids = { roles: 1, organizations: 100, users: 200, exam_templates: 300, exams: 400,
    exam_template_questions: 500, exam_user_access: 600 };
  const transaction = {};
  const identity = { db: config.database, account: 'healthmap_exam_tester@127.0.0.1',
    port: 33317, data_dir: config.dataDir + '\\', uuid: schema.EXPECTED.uuid, version: '8.0.33', casing: 1 };
  const connection = {
    query: jest.fn(async sql => {
      if (sql.startsWith('SELECT DATABASE()')) return [identity];
      const table = /SELECT COUNT\(\*\) AS count FROM `([a-z_]+)`/.exec(sql)?.[1];
      if (!table || !state[table]) throw new Error('Unexpected query');
      return [{ count: state[table].length }];
    }),
    transaction: jest.fn(async (_options, callback) => {
      const backup = Object.fromEntries(Object.entries(state).map(([table, rows]) => [table, [...rows]]));
      try { return await callback(transaction); } catch (error) { state = backup; throw error; }
    }),
  };
  const models = {};
  for (const [name, table] of Object.entries({ Roles: 'roles', Organizations: 'organizations',
    Users: 'users', ExamTemplates: 'exam_templates', Exams: 'exams',
    ExamTemplateQuestions: 'exam_template_questions', ExamUserAccess: 'exam_user_access' })) {
    models[name] = {
      create: jest.fn(async (values, options) => {
        expect(options.transaction).toBe(transaction);
        const record = { id: ids[table]++, ...values };
        if (table === 'exams') record.getClasses = jest.fn().mockResolvedValue([]);
        state[table].push(record);
        return record;
      }),
      findAll: jest.fn(async options => {
        expect(options.transaction).toBe(transaction);
        return state[table].filter(row => !options.where || Object.entries(options.where).every(([k,v]) => row[k] === v));
      }),
      findByPk: jest.fn(async (id, options) => {
        expect(options.transaction).toBe(transaction);
        return state[table].find(row => row.id === id);
      }),
    };
  }
  models.ExamSessions = { create: jest.fn(() => { throw Error('Session creation forbidden'); }) };
  return { connection, models, identity, transaction, state: () => state };
}
beforeEach(() => {
  jest.clearAllMocks();
  schema.verifySchema.mockResolvedValue([]);
  jest.spyOn(fs, 'realpath').mockResolvedValue(config.dataDir);
});
afterEach(() => jest.restoreAllMocks());
const run = env => fixtures.provision({ ...env, config, now, authorization });

test('authorization required before I/O or fixture insertion', async () => {
  const env = testEnvironment();
  await expect(fixtures.provision({ ...env, config, now })).rejects.toThrow('authorization');
  expect(env.connection.query).not.toHaveBeenCalled();
  expect(env.connection.transaction).not.toHaveBeenCalled();
});
test.each(['db', 'account', 'port', 'data_dir', 'uuid', 'version', 'casing'])
('wrong tester/server %s prevents all writes', async field => {
  const env = testEnvironment();
  env.identity[field] = 'unexpected';
  await expect(run(env)).rejects.toThrow('identity');
  expect(env.connection.transaction).not.toHaveBeenCalled();
  Object.values(env.state()).forEach(rows => expect(rows).toHaveLength(0));
});
test('schema drift prevents transaction and inserts', async () => {
  const env = testEnvironment();
  schema.verifySchema.mockRejectedValueOnce(Error('schema drift'));
  await expect(run(env)).rejects.toThrow('schema drift');
  expect(env.connection.transaction).not.toHaveBeenCalled();
});
test('any existing row refuses provisioning before creates', async () => {
  const env = testEnvironment();
  env.state().countries.push({ id: 9 });
  await expect(run(env)).rejects.toThrow('records already exist');
  expect(env.models.Roles.create).not.toHaveBeenCalled();
});
test('creates exactly 11 records with generated FKs, explicit access, and zero sessions', async () => {
  const env = testEnvironment();
  const result = await run(env);
  expect(result.counts).toEqual(fixtures.EXPECTED_COUNTS);
  expect(Object.values(result.counts).reduce((a,b) => a+b,0)).toBe(11);
  expect(result.students.map(student => student.id)).toEqual([200, 201]);
  env.state().users.forEach(user => {
    expect(user.role_id).toBe(result.roleId);
    expect(user.organization_id).toBe(result.organizationId);
    expect(user.email).toMatch(/@example\.invalid$/);
    expect(user.password).toMatch(/^[a-f0-9]{96}$/);
  });
  expect(env.state().exams[0].exam_template_id).toBe(result.templateId);
  expect(env.state().exam_user_access.map(access => [access.exam_id, access.user_id, access.max_attempts]))
    .toEqual([[400,200,1],[400,201,1]]);
  expect(result.availableFrom).toBe('2026-11-17T11:00:00.000Z');
  expect(result.availableUntil).toBe('2026-11-24T12:00:00.000Z');
  expect(result.questions.map(q => q.order)).toEqual([1,2,3]);
  expect(result.questions.every(q => q.optionIds.join(',') === 'a,b,c')).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/password|correct_answers|secret/);
  expect(result.sessionsCreated).toBe(0);
  expect(env.models.ExamSessions.create).not.toHaveBeenCalled();
  expect(schema.verifySchema.mock.invocationCallOrder[0]).toBeLessThan(env.connection.transaction.mock.invocationCallOrder[0]);
});
test('real DB option-key ordering does not affect value-based question verification', async () => {
  const env = testEnvironment();
  env.models.ExamTemplateQuestions.findAll.mockImplementation(async () => env.state().exam_template_questions
    .map(q => ({ ...q, options: { c: q.options.c, b: q.options.b, a: q.options.a } })));
  await expect(run(env)).resolves.toMatchObject({ verified: true });
});
test.each(['insertion', 'verification'])('failure during %s rolls back the whole set', async phase => {
  const env = testEnvironment();
  if (phase === 'insertion') env.models.Exams.create.mockRejectedValueOnce(Error('injected failure'));
  else env.models.ExamUserAccess.findAll.mockResolvedValueOnce([]);
  await expect(run(env)).rejects.toThrow();
  Object.values(env.state()).forEach(rows => expect(rows).toHaveLength(0));
  expect(env.connection.transaction).toHaveBeenCalledTimes(1);
  expect(env.models.ExamSessions.create).not.toHaveBeenCalled();
});
test('second run refuses records and does not reseed', async () => {
  const env = testEnvironment();
  await run(env);
  const calls = env.models.Users.create.mock.calls.length;
  await expect(run(env)).rejects.toThrow('records already exist');
  expect(env.models.Users.create).toHaveBeenCalledTimes(calls);
  expect(env.state().users).toHaveLength(2);
});
