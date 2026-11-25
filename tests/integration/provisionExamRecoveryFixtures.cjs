'use strict';

// One-shot synthetic DML only. Never imports app/server/routes or admin secrets.
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { QueryTypes, Transaction } = require('sequelize');
const { readConfig, assertFreshProcess } = require('./examRecoveryHarness.cjs');
const { EXPECTED, ALLOWED, buildPlan, verifySchema } = require('./initializeExamRecoverySchema.cjs');
const ROLES = require('../../utils/roles');
const normalize = value => path.win32.resolve(value).replace(/\\+$/, '').toLowerCase();
const QUESTIONS = Object.freeze([
  { order: 1, question_type: 'single', question_text: 'SYNTHETIC — Choose A. 健康 🩺',
    options: { a: 'Option A', b: 'Option B', c: 'Option C' }, correct_answers: ['a'] },
  { order: 2, question_type: 'multiple', question_text: 'SYNTHETIC — Choose A and C.',
    options: { a: 'First selection', b: 'Other selection', c: 'Second selection' }, correct_answers: ['a', 'c'] },
  { order: 3, question_type: 'single', question_text: 'SYNTHETIC — Choose C. Afya',
    options: { a: 'Français', b: 'Español', c: 'Kiswahili' }, correct_answers: ['c'] },
]);
const EXPECTED_COUNTS = Object.freeze(Object.fromEntries(ALLOWED.map(table => [table,
  ({ roles: 1, organizations: 1, users: 2, exam_templates: 1, exams: 1,
    exam_template_questions: 3, exam_user_access: 2 })[table] || 0])));
function fail(check) { throw new Error(`Exam fixture provisioning stopped: ${check}. No automatic retry/reset.`); }
function authorized(value) { if (value !== 'CREATE_SYNTHETIC_FIXTURES') fail('explicit authorization required'); }

async function verifyTesterIdentity(connection, config, transaction) {
  if (config.database !== EXPECTED.database || config.dbPort !== EXPECTED.port ||
      config.host !== '127.0.0.1' || config.username !== 'healthmap_exam_tester') fail('pinned tester configuration');
  const [identity] = await connection.query(
    'SELECT DATABASE() AS db, CURRENT_USER() AS account, @@port AS port, @@datadir AS data_dir, @@server_uuid AS uuid, VERSION() AS version, @@lower_case_table_names AS casing',
    { type: QueryTypes.SELECT, ...(transaction ? { transaction } : {}) }
  );
  if (identity?.db !== EXPECTED.database || identity.account !== 'healthmap_exam_tester@127.0.0.1' ||
      Number(identity.port) !== EXPECTED.port || identity.uuid !== EXPECTED.uuid ||
      identity.version !== '8.0.33' || Number(identity.casing) !== 1 ||
      normalize(identity.data_dir) !== normalize(config.dataDir)) fail('tester/server identity');
  if (normalize(await fs.realpath(config.dataDir)) !== normalize(config.dataDir)) fail('data-directory resolution');
}

async function counts(connection, transaction) {
  const result = {};
  for (const table of ALLOWED) {
    const [row] = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``,
      { type: QueryTypes.SELECT, ...(transaction ? { transaction } : {}) });
    result[table] = Number(row.count);
  }
  return result;
}

async function insertFixtures({ connection, models, now }) {
  return connection.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async transaction => {
    const before = await counts(connection, transaction);
    if (Object.values(before).some(count => count !== 0)) fail('records already exist');
    const options = { transaction };
    // Unique role name is inserted first: simultaneous provisioners cannot both
    // commit the fixture set. Generated IDs are used for all relationships.
    const role = await models.Roles.create({ name: 'User' }, options);
    if (role.id !== ROLES.USER) fail('generated learner role does not match application role semantics');
    const organization = await models.Organizations.create({
      name: 'SYNTHETIC Exam Recovery Organization', country_id: null, city_id: null,
    }, options);
    const students = [];
    for (const suffix of ['a', 'b']) {
      students.push(await models.Users.create({
        first_name: 'Synthetic', last_name: `Recovery ${suffix.toUpperCase()}`,
        email: `exam-recovery-${suffix}@example.invalid`,
        // Random test-only password is hashed by the real model hook and then
        // discarded. No registration/email flow and no plaintext password log.
        password: crypto.randomBytes(48).toString('hex'),
        role_id: role.id, organization_id: organization.id, country_id: null, city_id: null,
      }, options));
    }
    const template = await models.ExamTemplates.create({
      title: 'SYNTHETIC Recovery Template', program: 'Basic Training', exam_type: 'general',
    }, options);
    const start = new Date(now.getTime() - 60 * 60 * 1000);
    const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const exam = await models.Exams.create({
      title: 'SYNTHETIC HealthMAP Recovery Exam', description: 'Disposable integration fixture only',
      available_from: start, available_until: end, duration_minutes: 60,
      time_zone: 'UTC', exam_template_id: template.id,
    }, options);
    const insertedQuestions = [];
    for (const question of QUESTIONS) {
      insertedQuestions.push(await models.ExamTemplateQuestions.create({
        ...question, options: { ...question.options }, correct_answers: [...question.correct_answers],
        exam_template_id: template.id,
      }, options));
    }
    for (const student of students) {
      await models.ExamUserAccess.create({ user_id: student.id, exam_id: exam.id,
        max_attempts: 1, granted_by: null }, options);
    }

    const after = await counts(connection, transaction);
    if (ALLOWED.some(table => after[table] !== EXPECTED_COUNTS[table])) fail('fixture counts');
    const actualStudents = await models.Users.findAll({
      attributes: ['id', 'email', 'role_id', 'organization_id'], order: [['id', 'ASC']], transaction,
    });
    if (actualStudents.length !== 2 || actualStudents.some((student, index) =>
      student.id !== students[index].id || student.email !== `exam-recovery-${['a', 'b'][index]}@example.invalid` ||
      student.role_id !== role.id || student.organization_id !== organization.id)) fail('student relationships');
    const actualQuestions = await models.ExamTemplateQuestions.findAll({
      where: { exam_template_id: template.id }, order: [['order', 'ASC']], transaction,
    });
    if (actualQuestions.length !== QUESTIONS.length || actualQuestions.some((question, index) =>
      question.id !== insertedQuestions[index].id || question.order !== QUESTIONS[index].order ||
      question.question_text !== QUESTIONS[index].question_text || question.question_type !== QUESTIONS[index].question_type ||
      Object.keys(question.options).length !== 3 || ['a', 'b', 'c'].some(key => question.options[key] !== QUESTIONS[index].options[key]) ||
      question.correct_answers.length !== QUESTIONS[index].correct_answers.length ||
      question.correct_answers.some((answer, i) => answer !== QUESTIONS[index].correct_answers[i]))) fail('question content/order');
    const actualExam = await models.Exams.findByPk(exam.id, { transaction });
    if (!actualExam || actualExam.exam_template_id !== template.id || actualExam.duration_minutes !== 60 ||
        new Date(actualExam.available_from).getTime() !== start.getTime() ||
        new Date(actualExam.available_until).getTime() !== end.getTime()) fail('exam eligibility window/template');
    const assignedClasses = await actualExam.getClasses({ attributes: ['id'], transaction });
    if (assignedClasses.length !== 0) fail('unexpected class assignment');
    const access = await models.ExamUserAccess.findAll({ where: { exam_id: exam.id }, transaction });
    if (access.length !== 2 || students.some(student => access.filter(row =>
      row.user_id === student.id && row.max_attempts === 1 && row.granted_by == null).length !== 1)) fail('exam access');
    return {
      database: EXPECTED.database, verified: true, counts: after,
      roleId: role.id, organizationId: organization.id,
      students: students.map(student => ({ id: student.id, email: student.email })),
      examId: exam.id, templateId: template.id,
      questions: insertedQuestions.map(question => ({ id: question.id, order: question.order, optionIds: ['a', 'b', 'c'] })),
      availableFrom: start.toISOString(), availableUntil: end.toISOString(),
      durationMinutes: 60, maxAttempts: 1, classAssignment: 'none; explicit per-student exam_user_access',
      sessionsCreated: 0,
    };
  });
}

async function provision({ connection, models, config, authorization, now = new Date() }) {
  authorized(authorization);
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) fail('provisioning time');
  // MySQL DATE metadata uses second precision. Normalize only fixture creation
  // time; production timers, availability and shuffle logic remain unchanged.
  now = new Date(Math.floor(now.getTime() / 1000) * 1000);
  await verifyTesterIdentity(connection, config);
  const plan = buildPlan(connection, models);
  // Reuse exact initializer schema checks, including all zero-row preconditions.
  await verifySchema(connection, plan, config.database);
  return insertFixtures({ connection, models, now });
}

async function run(root, authorization) {
  authorized(authorization);
  const config = readConfig(JSON.parse(await fs.readFile(path.join(root, 'harness-config.json'), 'utf8')));
  if (config.database !== EXPECTED.database || config.dbPort !== EXPECTED.port ||
      normalize(path.join(root, 'data')) !== normalize(config.dataDir)) fail('pinned target configuration');
  const manifest = path.join(root, 'synthetic-fixtures.json');
  try { await fs.access(manifest); fail('fixture manifest already exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  assertFreshProcess();
  const Sequelize = require('sequelize');
  const connection = new Sequelize(config.database, config.username, config.password, {
    host: config.host, port: config.dbPort, dialect: 'mysql', logging: false,
    retry: { max: 0 }, dialectOptions: { connectTimeout: 5000 }, pool: { max: 1, min: 0 },
  });
  try {
    await verifyTesterIdentity(connection, config);
    const target = require.resolve('../../config/connection');
    require.cache[target] = { id: target, filename: target, loaded: true, exports: connection };
    const result = await provision({ connection, models: require('../../models'), config, authorization });
    await fs.writeFile(manifest, JSON.stringify(result, null, 2), { flag: 'wx' });
    return result;
  } finally { await connection.close(); }
}

module.exports = { QUESTIONS, EXPECTED_COUNTS, verifyTesterIdentity, counts, provision, run };
if (require.main === module) {
  run(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error.message.startsWith('Exam fixture provisioning stopped:') ? error.message :
      'Exam fixture provisioning failed. No automatic retry/reset; inspect database before any next run.');
    process.exitCode = 1;
  });
}
