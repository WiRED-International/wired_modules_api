const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Readable } = require('stream');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { zip } = require('./helpers/docxFixtures');

jest.mock('../models', () => ({
  Modules: { findByPk: jest.fn(), findOne: jest.fn(), create: jest.fn(), count: jest.fn() },
  CmeCreditAwards: { count: jest.fn() }, QuizScores: { count: jest.fn() },
}));
jest.mock('../services/s3/s3Client', () => ({ s3Client: { send: jest.fn() },
  healthMapBucket: 'test-bucket', region: 'test-region', moduleZipPrefix: 'zips/' }));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn().mockResolvedValue('https://signed.test/') }));

const { Modules, QuizScores, CmeCreditAwards } = require('../models');
const { s3Client } = require('../services/s3/s3Client');
const identity = require('../services/modules/packageIdentity');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const app = express(); app.use(express.json());
app.use('/admin/modules', require('../controllers/api/adminRoutes/adminModuleUploadRoutes'));
app.use('/modules', require('../controllers/api/moduleRoutes/modulesRoutes'));
const token = jwt.sign({ id: 1, roleId: 3 }, process.env.SECRET);
const link = key => `https://test-bucket.s3.test-region.amazonaws.com/${key}`;
const manifest = { module_id: '1558', module_title: 'Psychological First Aid' };
const packageZip = data => zip([{ name: 'module.json', data: JSON.stringify(data) }, { name: 'media/large.bin', data: 'media' }]);
let object, record;
beforeEach(() => {
  jest.clearAllMocks();
  object = packageZip(manifest);
  record = { id: 5, module_id: '1558', name: manifest.module_title, downloadLink: link('zips/original.zip'),
    has_quiz: true, credit_type: 'cme', cme_credits: 5, is_archived: false,
    save: jest.fn(), update: jest.fn(), sequelize: { transaction: callback => callback({}) } };
  Modules.findOne.mockResolvedValue(null); Modules.findByPk.mockResolvedValue(record);
  Modules.count.mockResolvedValue(0); Modules.create.mockImplementation(async data => ({ id: 6, ...data }));
  s3Client.send.mockImplementation(async command => {
    if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: object.length, Metadata: { uploadid: 'test-upload' }, ETag: 'immutable-etag' };
    if (command.constructor.name === 'GetObjectCommand') {
      const [, start, end] = command.input.Range.match(/bytes=(\d+)-(\d+)/);
      return { Body: Readable.from([object.subarray(Number(start), Number(end) + 1)]) };
    }
    return {};
  });
});
async function inspect(buffer) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'module-test-'));
  const file = path.join(directory, 'package.zip');
  try { await fs.writeFile(file, buffer); return await identity.inspectFile(file); }
  finally { await fs.rm(directory, { recursive: true, force: true }); }
}
function auth(req) { return req.set('Authorization', `Bearer ${token}`); }

test('extracts root compiler metadata from stored and deflated ZIPs, normalizing integer IDs', async () => {
  expect(await inspect(packageZip(manifest))).toEqual(manifest);
  expect(await inspect(zip([{ name: 'module.json', method: 0, data: JSON.stringify({ module_id: 1558, module_title: ' Title ' }) }]))).toEqual({ module_id: '1558', module_title: 'Title' });
});
test('legacy Storyline ZIP without root manifest retains manual entry; nested module.json is not authoritative', async () => {
  expect(await inspect(zip([{ name: 'story.html', data: 'html' }, { name: 'assets/module.json', data: '{}' }]))).toBeNull();
});
test.each(['{', '{}', 'null', '[]', '{"module_id":true,"module_title":"Title"}', '{"module_id":"1558","module_title":" "}'])('rejects invalid compiler manifest %s', async data => {
  await expect(inspect(zip([{ name: 'module.json', data }]))).rejects.toThrow(/Invalid compiler/);
});
test('rejects invalid ZIP, duplicate manifests, encryption and oversized manifests', async () => {
  await expect(inspect(Buffer.from('not a ZIP'))).rejects.toThrow(/Invalid module ZIP/);
  await expect(inspect(zip([{ name: 'module.json', data: JSON.stringify(manifest) }, { name: 'module.json', data: JSON.stringify(manifest) }]))).rejects.toThrow(/duplicate/);
  for (const entry of [{ flags: 1 }, { size: 8 * 1024 * 1024 + 1 }]) {
    await expect(inspect(zip([{ name: 'module.json', data: '{}', ...entry }]))).rejects.toThrow();
  }
});
test('S3 validation reads bounded ranges and pins them to the inspected ETag', async () => {
  expect(await identity.inspectObject(link('zips/package.zip'))).toEqual(manifest);
  const reads = s3Client.send.mock.calls.map(([command]) => command).filter(command => command.constructor.name === 'GetObjectCommand');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(command => command.input.Range && command.input.IfMatch === 'immutable-etag')).toBe(true);
});
test('rejects a corrupted manifest even when its JSON is still valid', async () => {
  const buffer = zip([{ name: 'module.json', method: 0, data: JSON.stringify(manifest) }]);
  const position = buffer.indexOf(Buffer.from('1558'));
  buffer[position] = '9'.charCodeAt(0);
  await expect(inspect(buffer)).rejects.toThrow(/checksum/);
});
test('inspection endpoint extracts before S3 upload and rejects duplicate IDs including archived records', async () => {
  let response = await auth(request(app).post('/admin/modules/inspect-package')).attach('file', object, 'package.zip');
  expect(response.status).toBe(200); expect(response.body.metadata).toEqual(manifest);
  expect(s3Client.send).not.toHaveBeenCalled();
  Modules.findOne.mockResolvedValue({ id: 90, is_archived: true });
  response = await auth(request(app).post('/admin/modules/inspect-package')).attach('file', object, 'package.zip');
  expect(response.status).toBe(409); expect(response.body.message).toMatch(/already exists/);
});
test('inspection is Super Admin only and validates replacement against persisted identity', async () => {
  const denied = await request(app).post('/admin/modules/inspect-package').set('Authorization', `Bearer ${jwt.sign({ roleId: 2 }, process.env.SECRET)}`).attach('file', object, 'package.zip');
  expect(denied.status).toBe(403);
  record.module_id = '9999';
  const response = await auth(request(app).post('/admin/modules/inspect-package')).field('moduleId', '5').attach('file', object, 'package.zip');
  expect(response.status).toBe(400); expect(response.body.message).toMatch(/Module ID/);
});
test('create rejects duplicate manual IDs before writing records or querying S3', async () => {
  Modules.findOne.mockResolvedValue({ id: 9 });
  const response = await auth(request(app).post('/modules')).send({ name: 'Legacy', module_id: ' 1558 ' });
  expect(response.status).toBe(409); expect(Modules.create).not.toHaveBeenCalled(); expect(s3Client.send).not.toHaveBeenCalled();
});
test('create verifies the actual stored manifest and blocks forged frontend identity', async () => {
  const response = await auth(request(app).post('/modules')).send({ name: 'Wrong', module_id: '1558', downloadLink: link('zips/package.zip') });
  expect(response.status).toBe(400); expect(response.body.message).toMatch(/Module Name/);
  expect(Modules.create).not.toHaveBeenCalled();
});
test.each([true, false])('create accepts valid compiler/legacy packages (compiler: %s)', async compiler => {
  if (!compiler) object = zip([{ name: 'story.html', data: 'html' }]);
  const response = await auth(request(app).post('/modules')).send({ name: manifest.module_title, module_id: ' 1558 ', downloadLink: link('zips/package.zip'), credit_type: 'cme', cme_credits: 5 });
  expect(response.status).toBe(201); expect(Modules.create.mock.calls[0][0].module_id).toBe('1558');
});
test.each(['module_id', 'name'])('edit cannot change compiler %s independently of its ZIP', async field => {
  const response = await auth(request(app).put('/modules/5')).send({ [field]: 'Changed' });
  expect(response.status).toBe(400); expect(record.update).not.toHaveBeenCalled();
});
test('CME settings still validate before any package inspection', async () => {
  const response = await auth(request(app).post('/modules')).send({ name: 'Name', module_id: '1558', credit_type: 'cme', cme_credits: 0 });
  expect(response.status).toBe(400); expect(response.body.message).toMatch(/positive whole/); expect(s3Client.send).not.toHaveBeenCalled();
});
const confirm = () => auth(request(app).post('/admin/modules/5/confirm-replacement')).send({ uploadId: 'test-upload', key: 'zips/new_test-upload.zip' });
test.each(['module_id', 'name'])('replacement mismatch in %s never changes the record or deletes the old ZIP', async field => {
  record[field] = 'Mismatch';
  const response = await confirm();
  expect(response.status).toBe(400); expect(record.save).not.toHaveBeenCalled();
  expect(s3Client.send.mock.calls.some(([command]) => command.constructor.name === 'DeleteObjectCommand')).toBe(false);
});
test('unfinished/unverified uploads remain unpublishable', async () => {
  s3Client.send.mockResolvedValueOnce({ ContentLength: object.length, Metadata: {} });
  expect((await confirm()).status).toBe(409);
  expect(record.save).not.toHaveBeenCalled();
});
test.each([true, false])('replacement retains identity, CME and history and deletes old ZIP only after save (compiler: %s)', async compiler => {
  if (!compiler) object = zip([{ name: 'story.html', data: 'legacy' }]);
  const events = [];
  record.save.mockImplementation(async () => events.push('save'));
  const send = s3Client.send.getMockImplementation();
  s3Client.send.mockImplementation(async command => {
    if (command.constructor.name === 'DeleteObjectCommand') events.push('delete');
    return send(command);
  });
  expect((await confirm()).status).toBe(200);
  expect(events).toEqual(['save', 'delete']);
  expect(record.module_id).toBe('1558'); expect(record.name).toBe(manifest.module_title);
  expect(record.has_quiz).toBe(true); expect(record.credit_type).toBe('cme');
  expect(record.cme_credits).toBe(5); expect(record.is_archived).toBe(false);
  expect(record.downloadLink).toBe(link('zips/new_test-upload.zip'));
  expect(QuizScores.count).not.toHaveBeenCalled(); expect(CmeCreditAwards.count).not.toHaveBeenCalled();
});
test('new upload URLs use unique keys and metadata instead of overwriting an existing filename', async () => {
  const response = await auth(request(app).post('/admin/modules/upload-url')).send({ fileName: 'existing.zip' });
  expect(response.status).toBe(200); expect(response.body.key).toMatch(/^zips\/existing_.+\.zip$/);
  expect(response.body.uploadId).toBeTruthy();
  expect(getSignedUrl.mock.calls[0][1].input.Metadata.uploadId).toBe(response.body.uploadId);
});
test('database uniqueness races return conflict instead of silently creating a duplicate', async () => {
  Modules.create.mockRejectedValueOnce(Object.assign(new Error('Validation error'), { name: 'SequelizeUniqueConstraintError', errors: [{ path: 'module_id' }] }));
  const response = await auth(request(app).post('/modules')).send({ name: 'Name', module_id: '1558' });
  expect(response.status).toBe(409);
  expect(response.body.message).toMatch(/external Module ID already exists/);
});
test('generic edit cannot bypass replacement confirmation or change identity alongside a new ZIP', async () => {
  const response = await auth(request(app).put('/modules/5')).send({ name: 'Changed', module_id: '9999', downloadLink: link('zips/new.zip') });
  expect(response.status).toBe(400); expect(response.body.message).toMatch(/replacement workflow/);
  expect(record.update).not.toHaveBeenCalled();
});
test('a database save failure during replacement never deletes the old ZIP', async () => {
  record.save.mockRejectedValueOnce(new Error('Database unavailable'));
  expect((await confirm()).status).toBe(500);
  expect(s3Client.send.mock.calls.some(([command]) => command.constructor.name === 'DeleteObjectCommand')).toBe(false);
});
test.each([[1, 0], [0, 1]])('historical awards (%s) or quiz scores (%s) still block deletion', async (awards, scores) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' }, rollback: jest.fn(), commit: jest.fn() };
  Modules.sequelize = { transaction: jest.fn().mockResolvedValue(transaction) };
  CmeCreditAwards.count.mockResolvedValue(awards); QuizScores.count.mockResolvedValue(scores);
  record.destroy = jest.fn();
  const response = await auth(request(app).delete('/admin/modules/5'));
  expect(response.status).toBe(409); expect(response.body.message).toMatch(/historical/);
  expect(record.destroy).not.toHaveBeenCalled(); expect(s3Client.send).not.toHaveBeenCalled();
  expect(transaction.rollback).toHaveBeenCalled();
});
test.each([['archive', false, true], ['restore', true, false]])('%s retains its existing behavior without ZIP publication', async (action, before, after) => {
  record.is_archived = before;
  const response = await auth(request(app).patch(`/admin/modules/5/${action}`));
  expect(response.status).toBe(200); expect(record.update).toHaveBeenCalledWith({ is_archived: after });
  expect(s3Client.send).not.toHaveBeenCalled();
});
test('unique-ID migration stops before changing existing duplicate data', async () => {
  const migration = require('../migrations/20261125000000-unique-module-external-id');
  const queryInterface = { sequelize: { query: jest.fn().mockResolvedValue([[{ module_id: '1558', total: 2 }]]) }, addIndex: jest.fn() };
  await expect(migration.up(queryInterface)).rejects.toThrow(/Duplicate external module IDs/);
  expect(queryInterface.sequelize.query).toHaveBeenCalledTimes(1); expect(queryInterface.addIndex).not.toHaveBeenCalled();
});
test('unique-ID migration normalizes empty legacy IDs to NULL and adds/removes the unique index', async () => {
  const migration = require('../migrations/20261125000000-unique-module-external-id');
  const queryInterface = { sequelize: { query: jest.fn().mockResolvedValue([[]]) }, addIndex: jest.fn(), removeIndex: jest.fn() };
  await migration.up(queryInterface);
  expect(queryInterface.sequelize.query.mock.calls[1][0]).toMatch(/NULLIF\(TRIM/);
  expect(queryInterface.addIndex).toHaveBeenCalledWith('modules', ['module_id'], { unique: true, name: 'modules_external_module_id_unique' });
  await migration.down(queryInterface);
  expect(queryInterface.removeIndex).toHaveBeenCalledWith('modules', 'modules_external_module_id_unique');
});
