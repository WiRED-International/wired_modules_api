'use strict';

// Deliberately one-shot: requires original fixtures and zero sessions. Never
// deletes test evidence or retries an HTTP request. Only this listener is owned.
const fs = require('fs/promises');
const path = require('path');
const { execFileSync } = require('child_process');
const { Sequelize, QueryTypes } = require('sequelize');
const harness = require('./examRecoveryHarness.cjs');
const { EXPECTED, ALLOWED } = require('./initializeExamRecoverySchema.cjs');
const { verifyTesterIdentity, EXPECTED_COUNTS } = require('./provisionExamRecoveryFixtures.cjs');

function check(condition, label) { if (!condition) throw new Error(label); }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function equal(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }
function listeners() {
  const lines = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8' }).split(/\r?\n/);
  const ports = {};
  for (const port of [3000, 3101, 3306, 33317]) {
    ports[port] = lines.filter(line => line.includes('LISTENING') && new RegExp(`:${port}\\s`).test(line))
      .map(line => ({ address: line.trim().split(/\s+/)[1], pid: Number(line.trim().split(/\s+/).pop()) }));
  }
  return ports;
}
async function tableCounts(connection) {
  const result = {};
  for (const table of ALLOWED) {
    const [row] = await connection.query(`SELECT COUNT(*) AS count FROM \`${table}\``, { type: QueryTypes.SELECT });
    result[table] = Number(row.count);
  }
  return result;
}
function safeRecovery(body) {
  check(equal(Object.keys(body).sort(), ['session_id', 'exam_id', 'class_id', 'attempt_number', 'started_at', 'exam', 'questions'].sort()), 'Recovery top-level allowlist');
  check(equal(Object.keys(body.exam).sort(), ['id', 'title', 'available_from', 'available_until', 'duration_minutes'].sort()), 'Exam metadata allowlist');
  check(Array.isArray(body.questions) && body.questions.length === 3, 'Question count');
  for (const [index, question] of body.questions.entries()) {
    check(equal(Object.keys(question).sort(), ['id', 'order', 'question_type', 'question_text', 'options', 'option_order'].sort()), 'Question allowlist');
    check(question.order === index + 1, 'Question display order');
    check(question.options && !Array.isArray(question.options) && Object.values(question.options).every(value => typeof value === 'string'), 'ID-to-text options');
    check(equal([...question.option_order].sort(), Object.keys(question.options).sort()) && new Set(question.option_order).size === question.option_order.length, 'Explicit option order');
  }
  const inspect = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      check(!/correct.?answers?|grading|password|secret|token|is_correct/i.test(key), 'No sensitive response fields');
      inspect(child);
    }
  };
  inspect(body);
}

async function run(root, authorization) {
  check(authorization === 'RUN_FIRST_HTTP_TESTS', 'Explicit HTTP-test authorization required');
  const env = JSON.parse(await fs.readFile(path.join(root, 'harness-config.json'), 'utf8'));
  const config = harness.readConfig(env);
  check(config.database === EXPECTED.database && config.dbPort === EXPECTED.port && config.listenPort === 3101, 'Pinned database and HTTP ports');
  const fixture = JSON.parse(await fs.readFile(path.join(root, 'synthetic-fixtures.json'), 'utf8'));
  check(fixture.database === config.database && fixture.students.length === 2 && fixture.students[0].id !== fixture.students[1].id, 'Fixture manifest');
  const baseline = listeners();
  check(baseline[3101].length === 0, 'HTTP port 3101 must be unused');
  check(baseline[33317].length === 1 && baseline[33317][0].address === '127.0.0.1:33317', 'Disposable listener is loopback only');
  const report = { requests: [], preflightPassed: false, completed: false, fixtureCounts: null,
    beforeSessions: null, afterSessions: null, orderingPreserved: false, originalStartTimePreserved: false,
    noSensitiveFields: false, ownershipIsolated: false, duplicateStartPrevented: false, concurrentStartPrevented: false };
  const observer = new Sequelize(config.database, config.username, config.password, {
    host: config.host, port: config.dbPort, dialect: 'mysql', logging: false,
    retry: { max: 0 }, dialectOptions: { connectTimeout: 5000 },
  });
  let handle;
  let phase = 'preflight';
  let identityVerified = false;
  const readSessions = () => observer.query('SELECT id,user_id,exam_id,class_id,attempt_number,created_at,updated_at,submitted_at,active,questions_snapshot FROM exam_sessions ORDER BY id', { type: QueryTypes.SELECT });
  const request = async (label, method, suffix, token, statuses) => {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:3101${suffix}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const body = await response.json();
      report.requests.push({ label, method, status: response.status });
      check(statuses.includes(response.status), `Unexpected HTTP status: ${label}`);
      return { body, status: response.status, cache: response.headers.get('cache-control') };
    } catch (error) {
      if (!response) report.requests.push({ label, method, status: null, transportError: true });
      throw error;
    }
  };
  try {
    await verifyTesterIdentity(observer, config);
    identityVerified = true;
    const inventory = await observer.query('SELECT TABLE_NAME AS name,ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=:db',
      { type: QueryTypes.SELECT, replacements: { db: config.database } });
    check(inventory.length === 16 && inventory.every(row => ALLOWED.includes(row.name) && row.engine === 'InnoDB'), 'Verified table inventory');
    report.fixtureCounts = await tableCounts(observer);
    check(equal(report.fixtureCounts, EXPECTED_COUNTS) && equal(fixture.counts, EXPECTED_COUNTS), 'Original 11 fixtures and zero sessions required');
    report.beforeSessions = report.fixtureCounts.exam_sessions;
    const [exam] = await observer.query('SELECT id,exam_template_id,available_from,available_until,duration_minutes FROM exams WHERE id=:id',
      { type: QueryTypes.SELECT, replacements: { id: fixture.examId } });
    check(exam && exam.exam_template_id === fixture.templateId && new Date(exam.available_from) <= new Date() && new Date(exam.available_until) >= new Date(), 'Exam window/template');
    const access = await observer.query('SELECT user_id,max_attempts FROM exam_user_access WHERE exam_id=:id',
      { type: QueryTypes.SELECT, replacements: { id: fixture.examId } });
    check(access.length === 2 && fixture.students.every(student => access.some(row => row.user_id === student.id && row.max_attempts === 1)), 'Synthetic student access');
    report.preflightPassed = true;
    phase = 'harness startup';
    handle = await harness.startHarness({ env, verify: async (connection, target) => {
      await harness.verifyIdentity(connection, target);
      await verifyTesterIdentity(connection, target);
    } });
    const healthy = await request('isolated health', 'GET', '/health', null, [200]);
    check(equal(healthy.body, { status: 'ready', environment: 'isolated-exam-test' }), 'Isolated health response');
    const [studentA, studentB] = fixture.students;
    const tokenA = handle.signTestToken(studentA.id);
    const tokenB = handle.signTestToken(studentB.id);
    const endpoint = `/exams/${fixture.examId}`;
    phase = 'student A initial start';
    const initialA = await request('A initial start', 'POST', endpoint + '/start-session', tokenA, [201]);
    let sessions = await readSessions();
    check(sessions.length === 1 && sessions[0].user_id === studentA.id && sessions[0].id === initialA.body.session_id, 'A creates exactly one owned session');
    const storedA = sessions[0];
    check(equal(storedA.questions_snapshot, initialA.body.questions), 'Initial A payload equals persisted snapshot');
    const verifyRecovery = (response, initial, stored) => {
      check(response.cache === 'no-store', 'Recovery no-store cache');
      safeRecovery(response.body);
      check(response.body.session_id === stored.id && response.body.exam_id === fixture.examId && initial.body.exam.id === fixture.examId, 'Recovery session and exam identity');
      check(equal(response.body.questions, initial.body.questions) && equal(response.body.questions, stored.questions_snapshot), 'Exact original snapshot/order recovered');
      check(new Set(response.body.questions.map(q => q.id)).size === fixture.questions.length &&
        fixture.questions.every(q => response.body.questions.some(actual => actual.id === q.id)), 'Original question IDs');
      check(response.body.started_at === new Date(stored.created_at).toISOString(), 'Original persisted start time');
      check(response.body.attempt_number === 1 && response.body.class_id === null, 'Attempt/class unchanged');
    };
    phase = 'student A recovery';
    const recoveredA = await request('A recovery', 'GET', endpoint + '/active-session', tokenA, [200]);
    verifyRecovery(recoveredA, initialA, storedA);
    phase = 'student A duplicate start';
    const duplicateA = await request('A duplicate start', 'POST', endpoint + '/start-session', tokenA, [403]);
    check(duplicateA.body.session_id === storedA.id, 'Duplicate A returns existing ID');
    sessions = await readSessions();
    check(sessions.length === 1 && equal(sessions[0].questions_snapshot, storedA.questions_snapshot) &&
      new Date(sessions[0].created_at).getTime() === new Date(storedA.created_at).getTime() &&
      new Date(sessions[0].updated_at).getTime() === new Date(storedA.updated_at).getTime(), 'Duplicate start leaves original session unchanged');
    report.duplicateStartPrevented = true;
    phase = 'student B ownership before start';
    const unseen = await request('B cannot recover A session', 'GET', endpoint + `/active-session?user_id=${studentA.id}&session_id=${storedA.id}`, tokenB, [404]);
    check(!Object.hasOwn(unseen.body, 'session_id') && !Object.hasOwn(unseen.body, 'questions'), 'No A session leak to B');
    phase = 'student B simultaneous starts';
    // Both requests are sent once and fully settled. Unexpected status stops
    // subsequent requests; there is no retry or data cleanup.
    const concurrent = await Promise.allSettled([1, 2].map(index => request(`B simultaneous start ${index}`, 'POST', endpoint + '/start-session', tokenB, [201, 403])));
    check(concurrent.every(result => result.status === 'fulfilled'), 'Concurrent transport/status failure');
    const startsB = concurrent.map(result => result.value);
    check(equal(startsB.map(result => result.status).sort(), [201, 403]), 'Exactly one B start succeeds');
    const initialB = startsB.find(result => result.status === 201);
    const duplicateB = startsB.find(result => result.status === 403);
    check(duplicateB.body.session_id === initialB.body.session_id, 'Concurrent B loser returns winner ID');
    sessions = await readSessions();
    check(sessions.length === 2 && sessions.filter(row => row.user_id === studentA.id).length === 1 && sessions.filter(row => row.user_id === studentB.id).length === 1, 'One session per student');
    const storedB = sessions.find(row => row.user_id === studentB.id);
    check(storedB.id === initialB.body.session_id && storedB.attempt_number === 1, 'B attempt usage');
    report.concurrentStartPrevented = true;
    phase = 'ownership recovery after both starts';
    const recoveredB = await request('B recovery ignoring A IDs', 'GET', endpoint + `/active-session?user_id=${studentA.id}&session_id=${storedA.id}`, tokenB, [200]);
    verifyRecovery(recoveredB, initialB, storedB);
    const repeatedA = await request('A recovery ignoring B IDs', 'GET', endpoint + `/active-session?user_id=${studentB.id}&session_id=${storedB.id}`, tokenA, [200]);
    verifyRecovery(repeatedA, initialA, storedA);
    check(equal(recoveredA.body, repeatedA.body) && storedA.id !== storedB.id, 'Repeated recovery and separate ownership');
    report.ownershipIsolated = true;
    report.orderingPreserved = true;
    report.originalStartTimePreserved = true;
    report.noSensitiveFields = true;
    report.startTimeContractNote = 'POST start response has no started_at; GET started_at matched the original persisted created_at and remained unchanged.';
    const finalCounts = await tableCounts(observer);
    check(ALLOWED.every(table => finalCounts[table] === (table === 'exam_sessions' ? 2 : EXPECTED_COUNTS[table])), 'Only two session records added');
    check(sessions.every(row => row.exam_id === fixture.examId && row.class_id === null && row.attempt_number === 1 && Number(row.active) === 1 && row.submitted_at === null), 'Final active attempt usage');
    report.completed = true;
  } catch (error) {
    report.failure = { phase, check: error.message && !error.sql ? error.message : 'Database operation failed', code: error.code || null };
    // Driver errors and responses are not dumped: they could contain SQL or
    // unexpected sensitive fields. Database evidence remains untouched.
    if (error.sql || /password|token|secret|credential/i.test(report.failure.check)) report.failure.check = 'Sanitized operation failure';
  } finally {
    if (handle) {
      try { await handle.shutdown(); report.harnessShutdown = 'PASS'; }
      catch { report.harnessShutdown = 'FAIL'; report.completed = false; }
    }
    if (identityVerified) {
      try {
        const finalSessions = await readSessions();
        report.afterSessions = finalSessions.length;
        report.attemptUsage = finalSessions.map(row => ({ sessionId: row.id, studentId: row.user_id, examId: row.exam_id, attemptNumber: row.attempt_number }));
      } catch { report.finalEvidenceRead = 'FAIL'; report.completed = false; }
    }
    await observer.close();
    const finalPorts = listeners();
    report.existingServicesUnchanged = equal(finalPorts[3000], baseline[3000]) && equal(finalPorts[3306], baseline[3306]);
    report.disposableMysqlStillRunning = equal(finalPorts[33317], baseline[33317]);
    report.port3101Released = finalPorts[3101].length === 0;
    if (!report.existingServicesUnchanged || !report.disposableMysqlStillRunning || !report.port3101Released) report.completed = false;
    await fs.writeFile(path.join(root, 'http-recovery-evidence.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  }
  return report;
}

module.exports = { run };
if (require.main === module) {
  run(process.argv[2], process.argv[3]).then(report => {
    console.log(JSON.stringify(report));
    if (!report.completed) process.exitCode = 1;
  }).catch(() => {
    console.error('HTTP integration preflight/driver failed; no automatic retry. Preserve database evidence.');
    process.exitCode = 1;
  });
}
