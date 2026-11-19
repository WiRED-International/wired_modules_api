'use strict';

// Standalone opt-in test. Never imports the configured application connection.
// Requires a freshly initialized private mysqld on port 33318; its data directory
// must match the supplied temporary root before any schema or records are made.
const path = require('path');
const assert = require('assert/strict');
const os = require('os');
const Sequelize = require('sequelize');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const repo = path.resolve(__dirname, '../..');
const root = path.resolve(process.argv[2] || '.');
const normalize = value => path.resolve(value).toLowerCase();
assert(normalize(root).startsWith(normalize(os.tmpdir()) + path.sep));
assert(path.basename(root).startsWith('exam-start-mysql-'));
const database = `exam_start_disposable_${require('crypto').randomBytes(6).toString('hex')}`;
const config = { host: '127.0.0.1', port: 33318, dialect: 'mysql', logging: false,
  pool: { max: 12, min: 0 }, define: { engine: 'InnoDB' } };
let admin;
let db;

(async () => {
  admin = new Sequelize('', 'root', '', config);
  const [info] = await admin.query('SELECT @@datadir AS dir, @@port AS port, VERSION() AS version');
  assert.equal(normalize(info[0].dir), normalize(path.join(root, 'data')));
  assert.equal(Number(info[0].port), 33318);
  console.log('Verified isolated MySQL', info[0].version, info[0].dir);
  // No IF NOT EXISTS: refuse to reuse a database from a previous run.
  await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4`);
  db = new Sequelize(database, 'root', '', config);
  const connectionPath = require.resolve(path.join(repo, 'config/connection'));
  require.cache[connectionPath] = { id: connectionPath, filename: connectionPath, loaded: true, exports: db };
  const Users = db.define('Users', { id: { type: Sequelize.INTEGER, primaryKey: true } },
    { tableName: 'users', timestamps: false });
  const Classes = db.define('Classes', { id: { type: Sequelize.INTEGER, primaryKey: true } },
    { tableName: 'classes', timestamps: false });
  const ExamTemplates = db.define('Templates', { id: { type: Sequelize.INTEGER, primaryKey: true } },
    { tableName: 'exam_templates', timestamps: false });
  const Exams = require('../../models/examModels/exams');
  const ExamQuestions = require('../../models/examModels/examQuestions');
  const ExamTemplateQuestions = require('../../models/examModels/examTemplateQuestions');
  const ExamSessions = require('../../models/examModels/examSessions');
  const ExamUserAccess = require('../../models/examModels/examUserAccess');
  // Standalone fixture uses explicitly assigned exams without class associations.
  Exams.prototype.getClasses = async () => [];
  const models = { Users, Exams, ExamQuestions, ExamTemplateQuestions, ExamSessions, ExamUserAccess,
    ClassEnrollments: {} };
  const modelsPath = require.resolve('../../models');
  require.cache[modelsPath] = { id: modelsPath, filename: modelsPath, loaded: true, exports: models };
  const syncPath = require.resolve('../../services/exams/syncClassExamAccess');
  require.cache[syncPath] = { id: syncPath, filename: syncPath, loaded: true,
    exports: { syncEnrolledClassesExamAccessForUser: async () => 0 } };
  for (const model of [Users, Classes, ExamTemplates, Exams, ExamQuestions,
    ExamTemplateQuestions, ExamSessions, ExamUserAccess]) await model.sync();
  const [engines] = await db.query('SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    { replacements: [database] });
  assert(engines.every(row => row.ENGINE === 'InnoDB'));
  await Users.bulkCreate([{ id: 1 }, { id: 2 }]);
  for (const id of [1, 2, 3, 4]) {
    await Exams.create({ id, title: `Fixture ${id}`, duration_minutes: 60,
      available_from: new Date(Date.now() - 60000), available_until: new Date(Date.now() + 3600000) });
    await ExamQuestions.create({ exam_id: id, question_text: 'Afya 健康',
      options: { a: 'Yes', b: 'No' }, correct_answers: ['a'] });
    for (const user_id of [1, 2]) await ExamUserAccess.create({ exam_id: id, user_id, max_attempts: id === 2 ? null : 2 });
  }
  process.env.SECRET = 'disposable-concurrency-test-only';
  const app = express();
  app.use('/exams', require('../../controllers/api/examRoutes/examsRoutes'));
  const start = (exam, user = 1) => request(app).post(`/exams/${exam}/start-session`)
    .set('Authorization', `Bearer ${jwt.sign({ id: user }, process.env.SECRET)}`).then(response => response);

  // Force two requests to reach the contested PK lock before releasing it.
  const blocker = await db.transaction();
  await Users.findByPk(1, { transaction: blocker, lock: blocker.LOCK.UPDATE });
  let arrivals = 0;
  let reached;
  const bothWaiting = new Promise(resolve => { reached = resolve; });
  ExamSessions.addHook('beforeFind', 'unexpected-session-read', () => {
    assert(arrivals >= 2, 'session decisions must wait for the user lock');
  });
  Users.addHook('beforeFind', 'observe-lock', options => {
    if (options.transaction && options.lock && options.where.id === 1 && ++arrivals >= 2) reached();
  });
  const contenders = [start(1), start(1)];
  let timer;
  try {
    await Promise.race([bothWaiting, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Requests did not reach row lock')), 5000);
    })]);
    // Different student must progress despite student 1's held lock.
    const unrelated = await start(1, 2);
    assert.equal(unrelated.status, 201);
  } finally {
    clearTimeout(timer);
    ExamSessions.removeHook('beforeFind', 'unexpected-session-read');
    Users.removeHook('beforeFind', 'observe-lock');
    await blocker.commit();
  }
  const responses = await Promise.all(contenders);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 403]);
  const winner = responses.find(r => r.status === 201);
  assert.equal(responses.find(r => r.status === 403).body.session_id, winner.body.session_id);
  assert.equal(await ExamSessions.count({ where: { exam_id: 1, user_id: 1 } }), 1);
  assert.deepEqual((await ExamSessions.findByPk(winner.body.session_id)).questions_snapshot, winner.body.questions);
  assert(!JSON.stringify(winner.body.questions).includes('correct_answers'));
  assert.equal((await start(1)).status, 403);
  console.log('PASS forced concurrent starts, sequential retry, persisted snapshot, unrelated student concurrency');

  // With no attempt ceiling, the active-session lock must still admit only one.
  const unlimited = await Promise.all(Array.from({ length: 6 }, () => start(2)));
  assert.equal(unlimited.filter(r => r.status === 201).length, 1);
  assert.equal(unlimited.filter(r => r.status === 403).length, 5);
  assert.equal(await ExamSessions.count({ where: { exam_id: 2, user_id: 1 } }), 1);

  await ExamSessions.create({ exam_id: 3, user_id: 1, attempt_number: 1, active: false, submitted_at: new Date() });
  const finalAttempt = await Promise.all(Array.from({ length: 6 }, () => start(3)));
  assert.equal(finalAttempt.filter(r => r.status === 201).length, 1);
  assert.equal(await ExamSessions.count({ where: { exam_id: 3, user_id: 1 } }), 2);
  await ExamSessions.update({ active: false, submitted_at: new Date() }, { where: { exam_id: 3, user_id: 1 } });
  const exhausted = await Promise.all([start(3), start(3)]);
  assert(exhausted.every(r => r.status === 403 && r.body.message === 'Maximum attempts (2) reached for this exam.'));
  console.log('PASS concurrent unlimited attempts and last allowed attempt; exhausted limit preserved');

  // Throw after the real INSERT, proving managed rollback removes the row.
  ExamSessions.addHook('afterCreate', 'force-failure', () => { throw new Error('Injected insert failure'); });
  assert.equal((await start(4)).status, 500);
  ExamSessions.removeHook('afterCreate', 'force-failure');
  assert.equal(await ExamSessions.count({ where: { exam_id: 4, user_id: 1 } }), 0);
  const retry = await start(4);
  assert.equal(retry.status, 201);
  assert.equal((await ExamSessions.findByPk(retry.body.session_id)).attempt_number, 1);
  console.log('PASS post-insert rollback and lock release; successful retry consumes only attempt 1');
})().catch(error => {
  console.error(error.name + ': ' + error.message);
  process.exitCode = 1;
}).finally(async () => {
  if (db) await db.close();
  if (admin) await admin.close();
});
