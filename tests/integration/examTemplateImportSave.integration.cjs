'use strict';

// Opt-in: node this-file <fresh Temp/exam-import-mysql-* root>.
// Verify the disposable instance before any schema changes. Never loads .env or
// the configured application connection. Credentials and exam content are synthetic.
const assert = require('assert/strict');
const path = require('path');
const os = require('os');
const { randomUUID, randomBytes } = require('crypto');
const Sequelize = require('sequelize');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const root = path.resolve(process.argv[2] || '.');
const normalize = value => path.resolve(value).toLowerCase();
assert(normalize(root).startsWith(normalize(os.tmpdir()) + path.sep));
assert(path.basename(root).startsWith('exam-import-mysql-'));
const database = `exam_import_disposable_${randomBytes(6).toString('hex')}`;
const config = { host: '127.0.0.1', port: 33330, dialect: 'mysql', logging: false,
  pool: { max: 12, min: 0 }, retry: { max: 0 }, define: { engine: 'InnoDB' } };
const cache = (name, exports) => {
  const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports };
};
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Integration barrier timed out')), 8000);
  })]); } finally { clearTimeout(timer); }
}
const payload = () => ({ title: 'Synthetic reviewed exam', program: 'ACT', exam_type: 'act_final',
  idempotency_key: randomUUID(), questions: [
    { question_text: 'Single?', question_type: 'single', options: { a: 'Yes', b: 'No' }, correct_answers: ['a'] },
    { question_text: 'Multiple?', question_type: 'multiple', options: { a: 'First', b: 'Second', c: 'Third' }, correct_answers: ['c', 'a'] },
    { question_text: 'Statement.', question_type: 'true_false', options: { a: 'True', b: 'False' }, correct_answers: ['b'] },
  ] });
let admin, db;
(async () => {
  admin = new Sequelize('', 'root', '', config);
  const [info] = await admin.query('SELECT @@datadir AS dir, @@port AS port, VERSION() AS version');
  assert.equal(normalize(info[0].dir), normalize(path.join(root, 'data')));
  assert.equal(Number(info[0].port), config.port);
  console.log('Verified disposable MySQL ' + info[0].version);
  await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4`);
  db = new Sequelize(database, 'root', '', config);
  cache('../../config/connection', db);
  const migrations = [
    '20260504083439-exam-templates.js', '20260504084746-exam-templates-questions.js',
    '20260717055235-add-program-to-exam-templates.js', '20260907040620-add-exam-type-to-exam-templates.js',
    '20261120000000-create-exam-template-imports.js',
  ];
  for (const migration of migrations) await require('../../migrations/' + migration).up(db.getQueryInterface(), Sequelize);
  const ExamTemplates = require('../../models/examModels/examTemplates');
  const ExamTemplateQuestions = require('../../models/examModels/examTemplateQuestions');
  const ExamTemplateImports = require('../../models/examModels/examTemplateImports');
  cache('../../models', { ExamTemplates, ExamTemplateQuestions, ExamTemplateImports, Exams: {}, ExamSessions: {} });
  const [engines] = await db.query('SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', { replacements: [database] });
  assert.equal(engines.length, 3); assert(engines.every(row => row.ENGINE === 'InnoDB'));
  const indexes = await db.getQueryInterface().showIndex('exam_template_imports');
  assert(indexes.some(index => index.primary && index.fields.map(field => field.attribute).join(',') === 'user_id,idempotency_key'));
  process.env.SECRET = 'disposable-import-only';
  const app = express(); app.use(require('../../middleware/jsonBodyParser'));
  app.use('/api/admin/exams', require('../../controllers/api/examRoutes/adminExamTemplatesRoutes'));
  const post = (body, user = 101) => request(app).post('/api/admin/exams/templates/import/save')
    .set('Authorization', `Bearer ${jwt.sign({ id: user, roleId: 3 }, process.env.SECRET)}`)
    .send(body).then(response => response);
  const counts = async () => Promise.all([ExamTemplates.count(), ExamTemplateQuestions.count(), ExamTemplateImports.count()]);

  // Keep the winner's unique claim uncommitted until all competing INSERTs
  // have arrived. There is no pre-read or process-local mutex in the service.
  const body = payload(), entered = gate(), release = gate(), contendersEntered = gate();
  let arrivals = 0;
  ExamTemplateImports.addHook('beforeCreate', 'observe', () => { if (++arrivals === 6) contendersEntered.resolve(); });
  ExamTemplateImports.addHook('afterCreate', 'hold', async () => { entered.resolve(); await bounded(release.promise); });
  const first = post(body); await bounded(entered.promise);
  const contenders = Array.from({ length: 5 }, () => post(body));
  try { await bounded(contendersEntered.promise); assert.deepEqual(await counts(), [0, 0, 0]); }
  finally { release.resolve(); }
  const responses = await Promise.all([first, ...contenders]);
  ExamTemplateImports.removeHook('beforeCreate', 'observe'); ExamTemplateImports.removeHook('afterCreate', 'hold');
  assert.equal(responses[0].status, 201);
  assert(responses.slice(1).every(response => response.status === 200 && response.body.replayed));
  const original = responses[0].body;
  assert(responses.every(response => response.body.template.id === original.template.id));
  assert.deepEqual(await counts(), [1, 3, 1]);
  const questions = await ExamTemplateQuestions.findAll({ where: { exam_template_id: original.template.id }, order: [['order', 'ASC']] });
  assert.deepEqual(questions.map(q => q.order), [1, 2, 3]);
  assert.deepEqual(questions.map(q => q.correct_answers), [['a'], ['a', 'c'], ['b']]);
  const { isValidLearnerQuestionSnapshot } = require('../../utils/learnerQuestionSnapshot');
  assert(isValidLearnerQuestionSnapshot(questions.map(q => ({ id: q.id, order: q.order,
    question_text: q.question_text, question_type: q.question_type, options: q.options, option_order: Object.keys(q.options) }))));
  console.log('PASS six overlapping requests: one template/claim, all questions, one 201 and five original-result replays');

  const changed = structuredClone(body); changed.questions[0].correct_answers = ['b'];
  assert.equal((await post(changed)).status, 409);
  assert.deepEqual(await counts(), [1, 3, 1]);
  const canonicalRetry = structuredClone(body);
  canonicalRetry.title = ' Synthetic reviewed exam ';
  canonicalRetry.questions[0].options = { B: 'No', A: 'Yes' };
  canonicalRetry.questions[1].correct_answers = ['A', 'C'];
  assert.equal((await post(canonicalRetry)).status, 200);
  // Reloading the service demonstrates that no process-local key state is used.
  const servicePath = require.resolve('../../services/exams/saveExamTemplateImport');
  delete require.cache[servicePath];
  const replay = await require(servicePath)(body, 101);
  assert.equal(replay.replayed, true); assert.deepEqual(replay.template, original.template);
  assert.equal((await post(body, 202)).status, 201); // Keys are scoped per authenticated user.
  console.log('PASS changed-payload conflict, canonical retry, service reload and per-user key scope');

  for (const failure of ['questions', 'response']) {
    const candidate = payload(), before = await counts();
    const model = failure === 'questions' ? ExamTemplateQuestions : ExamTemplateImports;
    const hook = failure === 'questions' ? 'afterBulkCreate' : 'afterUpdate';
    model.addHook(hook, 'fail', () => { throw new Error('Injected failure after real SQL write'); });
    const response = await post(candidate);
    model.removeHook(hook, 'fail');
    assert.equal(response.status, 500); assert.equal(response.body.code, 'TEMPLATE_IMPORT_FAILED');
    assert.deepEqual(await counts(), before);
    assert.equal((await post(candidate)).status, 201);
    console.log(`PASS ${failure} write failure rolls back template, questions and claim; retry succeeds`);
  }

  // A waiting request must acquire the same key if the first claimant rolls back.
  const candidate = payload(), claimed = gate(), failRelease = gate(), waiterEntered = gate();
  let claimAttempts = 0, firstClaim = true;
  ExamTemplateImports.addHook('beforeCreate', 'waiter', () => { if (++claimAttempts === 2) waiterEntered.resolve(); });
  ExamTemplateImports.addHook('afterCreate', 'fail-first', async () => {
    if (!firstClaim) return;
    firstClaim = false; claimed.resolve(); await bounded(failRelease.promise); throw new Error('Injected claimant rollback');
  });
  const before = await counts(), failed = post(candidate);
  await bounded(claimed.promise);
  const waiting = post(candidate);
  try { await bounded(waiterEntered.promise); } finally { failRelease.resolve(); }
  assert.equal((await failed).status, 500); assert.equal((await waiting).status, 201);
  ExamTemplateImports.removeHook('beforeCreate', 'waiter'); ExamTemplateImports.removeHook('afterCreate', 'fail-first');
  assert.deepEqual(await counts(), [before[0] + 1, before[1] + 3, before[2] + 1]);
  console.log('PASS failed concurrent claimant releases its key; waiter creates exactly one complete template');

  // Replays must preserve the saved result, even after ordinary CRUD edits or deletion.
  await ExamTemplates.update({ title: 'Edited later' }, { where: { id: original.template.id } });
  assert.deepEqual((await post(body)).body.template, original.template);
  await ExamTemplates.destroy({ where: { id: original.template.id } });
  const afterDelete = await counts();
  assert.deepEqual((await post(body)).body.template, original.template);
  assert.deepEqual(await counts(), afterDelete);
  const importMigration = require('../../migrations/20261120000000-create-exam-template-imports');
  await importMigration.down(db.getQueryInterface());
  assert.equal(await ExamTemplates.count(), afterDelete[0]);
  assert.equal(await ExamTemplateQuestions.count(), afterDelete[1]);
  console.log('PASS retained idempotency after CRUD deletion; migration down removes only the new ledger');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { if (db) await db.close(); if (admin) await admin.close(); });
