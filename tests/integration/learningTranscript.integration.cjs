'use strict';

// Explicit Node --test runner. Not named *.test.js, so default Jest excludes it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const env = require('./transcriptEnvironment.cjs');
const { ALLOWED } = require('./transcriptSchema.cjs');
let db;
let manifest;
let fixtures;
let app;
let jwt;
const secret = crypto.randomBytes(48).toString('hex');
before(async () => {
  try {
    const root = process.env.TRANSCRIPT_TEST_ROOT;
    manifest = await env.readManifest(root);
    await env.verifyHost(manifest);
    const credentials = await env.credential(root, 'reader');
    assert.equal(credentials.username, 'healthmap_transcript_reader');
    db = env.connection(manifest, credentials);
    await env.verifyIdentity(db, manifest, credentials.username);
    const [rows] = await db.query('SHOW GRANTS FOR CURRENT_USER()');
    const grants = rows.map(row => Object.values(row)[0]);
    assert.equal(grants.length, 2);
    assert.ok(grants.some(grant => /^GRANT USAGE ON \*\.\* TO /.test(grant)));
    assert.ok(grants.some(grant => grant.startsWith('GRANT SELECT ON ') &&
      grant.includes(manifest.database.replace(/_/g, '\\_')) && !grant.includes('WITH GRANT OPTION')));
    env.loadModels(db);
    fixtures = JSON.parse(await fs.readFile(path.join(root, 'fixtures.json'), 'utf8'));
    assert.equal(fixtures.database, manifest.database);
    process.env.SECRET = secret;
    jwt = require('jsonwebtoken');
    app = require('express')();
    app.use('/users', require('../../controllers/api/userRoutes/userRoutes'));
  } catch {
    throw new Error('Transcript reader-only startup verification failed; no runtime fallback attempted');
  }
});
after(async () => { if (db) await db.close(); });
function get(target = 'baseline', query = '?cmeYear=2026', actor = 'superAdmin') {
  return require('supertest')(app).get(`/users/${fixtures.people[target].id}/transcript${query}`)
    .set('Authorization', `Bearer ${jwt.sign(fixtures.people[actor], secret, { expiresIn: '5m' })}`);
}
function moduleRow(body, index) {
  return body.transcript.find(row => row.type === 'Module' && row.displayId === fixtures.modules[index].displayId);
}
function summary(year, opening, awards) {
  return { status: 'available', year, openingCredits: opening, awardedCredits: awards,
    totalCredits: opening + awards, targetCredits: 50 };
}
function scenario(name, work) {
  test(name, async () => {
    try { await work(); } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error;
      throw new Error(`Transcript integration operation failed in ${name}; driver details withheld`);
    }
  });
}

scenario('ten real module completions yield 40 credits; historical opening balance yields 50', async () => {
  const current = await get();
  assert.equal(current.status, 200);
  assert.equal(current.body.transcript.length, 10);
  assert.deepEqual(current.body.cme.annualSummary, summary(2026, 0, 40));
  assert.deepEqual(current.body.cme.availableYears, [2026, 2025]);
  assert.equal(current.body.transcript.filter(row => row.cme.evidenceStatus === 'award_recorded').length, 8);
  assert.equal(current.body.transcript.reduce((sum, row) => sum + row.cme.selectedYearCredits, 0), 40);
  const historical = await get('baseline', '?cmeYear=2025');
  assert.equal(historical.status, 200);
  assert.deepEqual(historical.body.cme.annualSummary, summary(2025, 50, 0));
  assert.ok(historical.body.transcript.every(row => row.cme.selectedYearCredits === 0));
});

scenario('historical markers retain null snapshots; real credited snapshots differ from retained result', async () => {
  const { body } = await get();
  for (const index of [8, 9]) {
    const evidence = moduleRow(body, index).cme;
    assert.equal(evidence.evidenceStatus, 'historical_marker');
    assert.equal(evidence.selectedYearCredits, 0);
    assert.deepEqual(evidence.warnings, ['immutable_snapshot_unavailable']);
    assert.equal(evidence.records[0].year, 2025);
    assert.equal(evidence.records[0].creditsAwarded, 0);
    assert.equal(evidence.records[0].creditedScore, null);
    assert.equal(evidence.records[0].creditedCompletionAt, null);
  }
  const row = moduleRow(body, 0);
  assert.equal(row.score, 95);
  assert.equal(row.completedAt, '2026-06-01T12:00:00.000Z');
  assert.equal(row.cme.records[0].creditedScore, 85);
  assert.equal(row.cme.records[0].creditedCompletionAt, '2026-02-01T12:00:00.000Z');
  assert.equal(row.cme.records[0].recordedAt, '2026-03-01T12:00:00.000Z');
});

scenario('cross-year failed retake and award without completion preserve authoritative 40', async () => {
  const response = await get('variant');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.cme.annualSummary, summary(2026, 0, 40));
  assert.deepEqual(response.body.cme.availableYears, [2027, 2026, 2025]);
  assert.equal(moduleRow(response.body, 7), undefined);
  const row = moduleRow(response.body, 0);
  assert.equal(row.completedAt, '2027-06-01T12:00:00.000Z');
  assert.equal(row.cme.latestResult, 'failed');
  assert.equal(row.cme.evidenceStatus, 'award_recorded');
  assert.equal(row.cme.records[0].creditedScore, 85);
  assert.equal(row.cme.selectedYearCredits, 5);
  assert.equal(response.body.transcript.reduce((sum, item) => sum + (item.cme.selectedYearCredits || 0), 0), 35);
  const retakeYear = await get('variant', '?cmeYear=2027');
  assert.deepEqual(retakeYear.body.cme.annualSummary, summary(2027, 0, 0));
  assert.equal(moduleRow(retakeYear.body, 0).cme.selectedYearCredits, 0);
});

scenario('archived modules and current non-CME metadata preserve historical awards and internal ID matching', async () => {
  const { body } = await get();
  const archived = moduleRow(body, 1);
  assert.equal(archived.cme.selectedYearCredits, 5);
  assert.ok(archived.cme.warnings.includes('module_archived'));
  const changed = moduleRow(body, 2);
  assert.equal(changed.cme.currentMetadataCreditType, 'none');
  assert.equal(changed.cme.applicability, 'cme');
  assert.equal(changed.cme.selectedYearCredits, 5);
  assert.ok(changed.cme.warnings.includes('current_metadata_not_cme'));
  assert.notEqual(String(fixtures.modules[0].id), fixtures.modules[0].displayId);
  assert.equal(moduleRow(body, 0).cme.records.length, 1);
  assert.equal(moduleRow(body, 0).training, fixtures.program);
  assert.deepEqual(moduleRow(body, 0).specializations, [fixtures.specialization]);
});

scenario('non-CME modules and real exam/class/specialization joins remain not applicable', async () => {
  const { body } = await get('variant');
  const nonCme = moduleRow(body, 11);
  assert.equal(nonCme.cme.applicability, 'not_applicable');
  assert.equal(nonCme.cme.selectedYearCredits, null);
  const exams = body.transcript.filter(row => row.type === 'Exam');
  assert.equal(exams.length, 2);
  for (const row of exams) {
    assert.equal(row.cme.evidenceStatus, 'not_applicable');
    assert.equal(row.cme.latestResult, 'not_applicable');
    assert.equal(row.cme.selectedYearCredits, null);
    assert.deepEqual(row.cme.records, []);
  }
  assert.equal(exams.find(row => row.attemptNumber === 1).training, fixtures.program);
  assert.deepEqual(exams.find(row => row.attemptNumber === 1).specializations, [fixtures.specialization]);
  assert.equal(exams.find(row => row.attemptNumber === 2).training, 'Advanced CHW Training (ACT)');
});

scenario('actual authorization enforces organization and role boundaries and preserves self/super access', async () => {
  assert.equal((await get('baseline', '', 'admin')).status, 200);
  assert.equal((await get('peer', '', 'admin')).status, 403);
  assert.equal((await get('baseline', '', 'otherAdmin')).status, 403);
  assert.equal((await get('otherAdmin', '', 'admin')).status, 403);
  assert.equal((await get('admin', '', 'admin')).status, 200);
  assert.equal((await get('peer', '', 'superAdmin')).status, 200);
  assert.equal((await get('baseline', '', 'baseline')).status, 403);
  assert.equal((await require('supertest')(app).get(`/users/${fixtures.people.baseline.id}/transcript`)).status, 401);
});

scenario('sequential target requests isolate evidence and totals with a shared SELECT-only pool', async () => {
  const first = await get();
  const second = await get('peer');
  const third = await get();
  assert.equal(first.body.cme.annualSummary.totalCredits, 40);
  assert.equal(second.body.cme.annualSummary.totalCredits, 9);
  assert.equal(second.body.transcript.length, 1);
  assert.equal(moduleRow(second.body, 0).cme.records[0].creditsAwarded, 9);
  assert.equal(moduleRow(third.body, 0).cme.records[0].creditsAwarded, 5);
});

scenario('no-year response retains existing fields and ordering and nulls selected-year information', async () => {
  const response = await get('baseline', '');
  assert.equal(response.status, 200);
  assert.equal(response.body.cme.selectedYear, null);
  assert.equal(response.body.cme.annualSummary, null);
  assert.equal(response.body.transcript.length, 10);
  for (const row of response.body.transcript) {
    for (const field of ['recordId', 'displayId', 'title', 'type', 'training', 'specializations',
      'completedAt', 'score', 'status']) assert.ok(Object.hasOwn(row, field), field);
    assert.equal(row.status, 'Completed');
    assert.equal(row.cme.selectedYearCredits, null);
  }
  const detailed = await get('baseline');
  const strip = rows => rows.map(({ cme, ...row }) => row);
  assert.deepEqual(strip(response.body.transcript), strip(detailed.body.transcript));
  const variant = await get('variant', '');
  const dates = variant.body.transcript.map(row => Date.parse(row.completedAt));
  assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
});

scenario('all endpoint requests succeeded with SELECT-only grants and left fixture counts unchanged', async () => {
  await env.verifyIdentity(db, manifest, 'healthmap_transcript_reader');
  for (const table of ALLOWED) {
    const [[row]] = await db.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
    assert.equal(Number(row.n), fixtures.counts[table], table);
  }
});
