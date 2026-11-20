'use strict';

// Opt-in only: node this-file <fresh Temp/exam-submit-mysql-* root>.
// Never imports the configured application connection or uses application data.
const assert = require('assert/strict');
const path = require('path');
const os = require('os');
const { randomBytes } = require('crypto');
const Sequelize = require('sequelize');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const root = path.resolve(process.argv[2] || '.');
const normalize = value => path.resolve(value).toLowerCase();
assert(normalize(root).startsWith(normalize(os.tmpdir()) + path.sep));
assert(path.basename(root).startsWith('exam-submit-mysql-'));
const database = `exam_submit_disposable_${randomBytes(6).toString('hex')}`;
const config = { host: '127.0.0.1', port: 33329, dialect: 'mysql', logging: false,
  pool: { max: 8, min: 0 }, define: { engine: 'InnoDB' }, retry: { max: 0 } };
const cache = (name, exports) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Submission integration barrier timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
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
  const Users = db.define('Users', { id: { type: Sequelize.INTEGER, primaryKey: true } }, { tableName: 'users', timestamps: false });
  const Classes = db.define('Classes', { id: { type: Sequelize.INTEGER, primaryKey: true } }, { tableName: 'classes', timestamps: false });
  const Exams = db.define('Exams', { id: { type: Sequelize.INTEGER, primaryKey: true }, exam_template_id: Sequelize.INTEGER },
    { tableName: 'exams', timestamps: false });
  const questionFields = { id: { type: Sequelize.INTEGER, primaryKey: true }, exam_id: Sequelize.INTEGER,
    exam_template_id: Sequelize.INTEGER, question_type: Sequelize.STRING, options: Sequelize.JSON,
    correct_answers: Sequelize.JSON, order: Sequelize.INTEGER };
  const ExamQuestions = db.define('Questions', questionFields, { tableName: 'exam_questions', timestamps: false });
  const ExamTemplateQuestions = db.define('TemplateQuestions', questionFields, { tableName: 'exam_template_questions', timestamps: false });
  cache('../../models/examModels/exams', Exams);
  cache('../../models/examModels/examQuestions', ExamQuestions);
  cache('../../models/examModels/examTemplateQuestions', ExamTemplateQuestions);
  const ExamSessions = require('../../models/examModels/examSessions');
  cache('../../models', { Users, Classes, Exams, ExamQuestions, ExamTemplateQuestions, ExamSessions });
  for (const model of [Users, Classes, Exams, ExamQuestions, ExamTemplateQuestions, ExamSessions]) await model.sync();
  const [engines] = await db.query('SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', { replacements: [database] });
  assert(engines.every(row => row.ENGINE === 'InnoDB'));
  await Users.bulkCreate([{ id: 101 }, { id: 202 }]);
  await Classes.create({ id: 12 });
  await Exams.create({ id: 7 });
  await ExamQuestions.create({ id: 1, exam_id: 7, question_type: 'single', options: { a: 'Yes', b: 'No' }, correct_answers: ['a'] });
  for (const id of [500, 501, 502]) await ExamSessions.create({ id, exam_id: 7, user_id: 101, class_id: 12, attempt_number: 1 });

  const actualUtils = require('../../utils/examUtils');
  let gradeCalls = 0, issued = 0, gradeTransaction, holdGrading = true;
  const entered = gate(), release = gate(), secondLock = gate();
  cache('../../utils/examUtils', { ...actualUtils, calculateScore: async (...args) => {
    gradeCalls++; gradeTransaction = args[2].transaction;
    assert(gradeTransaction && !gradeTransaction.finished);
    if (holdGrading) { entered.resolve(); await bounded(release.promise); }
    return actualUtils.calculateScore(...args);
  } });
  // Issuance is deliberately stubbed: assert real commit visibility without
  // creating credentials or changing eligibility rules.
  cache('../../services/credentials/issueCredential', async () => {
    assert.equal(gradeTransaction.finished, 'commit');
    const stored = await ExamSessions.findByPk(500);
    assert(stored.submitted_at); issued++;
  });
  process.env.SECRET = 'disposable-submit-test-only';
  process.env.NODE_ENV = 'production';
  const app = express(); app.use(express.json());
  app.use('/exam-sessions', require('../../controllers/api/examRoutes/examSessionsRoutes'));
  const answers = key => [{ question_id: 1, selected_option_ids: [key] }];
  const submit = (id, key = 'a', user = 101) => request(app).put(`/exam-sessions/${id}/submit`)
    .set('Authorization', `Bearer ${jwt.sign({ id: user }, process.env.SECRET)}`)
    .send({ answers: answers(key) }).then(response => response);
  let lockedReads = 0;
  ExamSessions.addHook('beforeFind', 'observe-lock', options => {
    if (options.transaction && options.lock && ++lockedReads === 2) secondLock.resolve();
  });
  const first = submit(500, 'a');
  await bounded(entered.promise);
  const second = submit(500, 'b');
  await bounded(secondLock.promise);
  assert.equal(gradeCalls, 1);
  const releaseTime = new Date();
  holdGrading = false; release.resolve();
  const [winner, loser] = await Promise.all([first, second]);
  assert.equal(winner.status, 200);
  assert.deepEqual(winner.body, { message: 'Exam submitted successfully', score: '100.00', correct_answers: 1,
    total_questions: 1, resolved_session_id: 500 });
  assert.equal(loser.status, 400);
  assert.deepEqual(loser.body, { message: 'Exam already submitted' });
  assert.equal(gradeCalls, 1); assert.equal(issued, 1);
  const accepted = (await ExamSessions.findByPk(500)).toJSON();
  assert.deepEqual(accepted.answers, answers('a')); assert.equal(accepted.score, 100);
  assert.equal(accepted.active, false); assert(accepted.submitted_at <= releaseTime);
  assert.equal((await submit(500, 'b')).status, 400);
  assert.deepEqual((await ExamSessions.findByPk(500)).toJSON(), accepted);
  assert.equal(gradeCalls, 1); assert.equal(issued, 1);
  assert.equal((await submit(500, 'a', 202)).status, 403);
  assert.equal((await submit(999)).status, 404);
  const unauthenticated = await request(app).put('/exam-sessions/500/submit').send({ answers: answers('a') });
  assert.equal(unauthenticated.status, 401);
  console.log('PASS real row contention, one grader, immutable winner, receipt timestamp, lost-ack retry, ownership/auth, post-commit issuance');

  for (const [id, failure] of [[501, 'grading'], [502, 'update']]) {
    const before = (await ExamSessions.findByPk(id)).toJSON();
    if (failure === 'grading') ExamQuestions.addHook('beforeFind', 'failure', () => { throw new Error('Injected grading query failure'); });
    else ExamSessions.addHook('afterUpdate', 'failure', () => { throw new Error('Injected failure after real UPDATE'); });
    const response = await submit(id);
    assert.equal(response.status, 500);
    if (failure === 'grading') assert.deepEqual(response.body, { code: 'EXAM_GRADING_FAILED', message: 'Exam grading failed' });
    ExamQuestions.removeHook('beforeFind', 'failure'); ExamSessions.removeHook('afterUpdate', 'failure');
    assert.equal(gradeTransaction.finished, 'rollback');
    assert.deepEqual((await ExamSessions.findByPk(id)).toJSON(), before);
    assert.equal(issued, 1);
    // Zero on retry proves rollback releases the lock and retains legitimate zeros.
    const retry = await submit(id, 'b');
    assert.equal(retry.status, 200); assert.equal(retry.body.score, '0.00');
    console.log(`PASS real ${failure} rollback, unchanged persisted state, and successful retry`);
  }
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { if (db) await db.close(); if (admin) await admin.close(); });
