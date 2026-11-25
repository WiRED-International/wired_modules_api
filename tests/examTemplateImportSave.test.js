const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { UniqueConstraintError } = require('sequelize');
jest.mock('../models', () => ({
  ExamTemplates: { create: jest.fn(), sequelize: { transaction: jest.fn() } },
  ExamTemplateQuestions: { bulkCreate: jest.fn() },
  ExamTemplateImports: { create: jest.fn(), findOne: jest.fn() },
}));
const { ExamTemplates, ExamTemplateQuestions, ExamTemplateImports } = require('../models');
const { validateExamTemplateImport, MAX_QUESTIONS } = require('../services/exams/validateExamTemplateImport');
const saveExamTemplateImport = require('../services/exams/saveExamTemplateImport');
const app = express();
app.use(require('../middleware/jsonBodyParser'));
app.use('/api/admin/exams', require('../controllers/api/examRoutes/adminExamTemplatesRoutes'));
const url = '/api/admin/exams/templates/import/save';
const token = claims => jwt.sign({ id: 101, roleId: 3, ...claims }, process.env.SECRET);
const payload = () => ({ title: 'Reviewed exam', description: 'Description', program: 'Basic Training', exam_type: 'basic_qualifying',
  idempotency_key: '11111111-1111-4111-8111-111111111111', questions: [
    { question_text: 'Single?', question_type: 'single', options: { A: 'Yes', B: 'No' }, correct_answers: [' A '], order: 12 },
    { question_text: 'Multiple?', question_type: 'multiple', options: { a: 'First', b: 'Second', c: 'Third' }, correct_answers: ['c', 'a'] },
    { question_text: 'Statement.', question_type: 'true_false', options: { a: 'True', b: 'False' }, correct_answers: ['B'] },
  ] });
const post = (body = payload(), authToken = token()) => {
  const req = request(app).post(url);
  if (authToken) req.set('Authorization', `Bearer ${authToken}`);
  return req.send(body);
};
let events, transaction, claimUpdate;
beforeEach(() => {
  jest.resetAllMocks(); events = []; transaction = { id: 'test-transaction' };
  claimUpdate = jest.fn(async () => { events.push('record-response'); });
  ExamTemplates.sequelize.transaction.mockImplementation(async callback => {
    try { const outcome = await callback(transaction); events.push('commit'); return outcome; }
    catch (error) { events.push('rollback'); throw error; }
  });
  ExamTemplateImports.create.mockResolvedValue({ update: claimUpdate });
  ExamTemplates.create.mockImplementation(async () => { events.push('template'); return { id: 77 }; });
  ExamTemplateQuestions.bulkCreate.mockImplementation(async rows => { events.push('questions'); return rows; });
});

test('creates all types atomically and responds only after commit', async () => {
  const response = await post();
  expect(response.status).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({ template: { id: 77, title: 'Reviewed exam', description: 'Description',
    program: 'Basic Training', exam_type: 'basic_qualifying' }, question_count: 3, replayed: false });
  expect(events).toEqual(['template', 'questions', 'record-response', 'commit']);
  expect(ExamTemplateQuestions.bulkCreate).toHaveBeenCalledWith([
    expect.objectContaining({ exam_template_id: 77, order: 1, options: { a: 'Yes', b: 'No' }, correct_answers: ['a'] }),
    expect.objectContaining({ order: 2, correct_answers: ['a', 'c'] }),
    expect.objectContaining({ order: 3, correct_answers: ['b'] }),
  ], { transaction, validate: true });
  expect(ExamTemplates.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reviewed exam' }), { transaction });
  expect(ExamTemplateImports.create).toHaveBeenCalledWith(expect.objectContaining({ user_id: 101,
    idempotency_key: payload().idempotency_key, payload_hash: expect.stringMatching(/^[a-f0-9]{64}$/), response: null }), { transaction });
  expect(claimUpdate).toHaveBeenCalledWith({ response: { ...response.body, replayed: undefined } }, { transaction });
});

test.each([
  ['empty title', p => { p.title = ' '; }], ['long title', p => { p.title = 'a'.repeat(256); }],
  ['description type', p => { p.description = {}; }], ['blank program', p => { p.program = ''; }],
  ['invalid exam type', p => { p.exam_type = 'unknown'; }], ['mismatched program', p => { p.program = 'ACT'; }],
  ['missing key', p => { delete p.idempotency_key; }], ['bad key', p => { p.idempotency_key = 'retry'; }],
  ['empty questions', p => { p.questions = []; }], ['too many questions', p => { p.questions = Array(MAX_QUESTIONS + 1).fill(p.questions[0]); }],
  ['top-level id', p => { p.id = 99; }], ['owner injection', p => { p.user_id = 202; }],
  ['question id', p => { p.questions[0].id = 99; }], ['template id', p => { p.questions[0].exam_template_id = 12; }],
  ['explanation', p => { p.questions[0].explanation = 'Do not store'; }], ['preview diagnostics', p => { p.questions[0].errors = []; }],
  ['empty question', p => { p.questions[0].question_text = ' '; }], ['unsupported type', p => { p.questions[0].question_type = 'essay'; }],
  ['array options', p => { p.questions[0].options = ['Yes', 'No']; }], ['empty option', p => { p.questions[0].options.A = ' '; }],
  ['nontext option', p => { p.questions[0].options.A = true; }], ['one option', p => { p.questions[0].options = { a: 'Only' }; }],
  ['colliding option IDs', p => { p.questions[0].options.a = 'Collision'; }], ['reserved option IDs', p => { p.questions[0].options.grading_key = 'Private'; }],
  ['unknown answer ID', p => { p.questions[0].correct_answers = ['z']; }], ['empty answers', p => { p.questions[0].correct_answers = []; }],
  ['nonarray answers', p => { p.questions[0].correct_answers = 'A'; }], ['duplicate answers', p => { p.questions[1].correct_answers = ['A', 'a']; }],
  ['multiple single answers', p => { p.questions[0].correct_answers = ['a', 'b']; }], ['single multiple answer', p => { p.questions[1].correct_answers = ['a']; }],
  ['bad true false options', p => { p.questions[2].options = { a: 'Yes', b: 'No' }; }], ['bad order', p => { p.questions[0].order = 0; }],
])('rejects %s before starting a transaction', async (_label, alter) => {
  const body = payload(); alter(body);
  const response = await post(body);
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('INVALID_TEMPLATE_IMPORT');
  expect(response.body.errors.length).toBeGreaterThan(0);
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test.each([null, [], 1])('rejects non-object payload %j before a transaction', async value => {
  await expect(saveExamTemplateImport(value, 101)).rejects.toMatchObject({ code: 'INVALID_TEMPLATE_IMPORT' });
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test.each([['ACT', 'act_final'], ['Specialization', 'specialization_final'], ['Custom program', 'general'], ['Basic Training', 'practice'], ['ACT', 'practice'], ['Specialization', 'practice'], ['Custom program', 'practice']])
('preserves the existing %s / %s mapping', async (program, exam_type) => {
  const response = await post({ ...payload(), program, exam_type });
  expect(response.status).toBe(201);
});

test('canonical hash tolerates object/answer ordering, whitespace and case-normalized IDs', () => {
  const first = payload(), second = payload();
  second.title = ' Reviewed exam '; second.questions[0].order = 99;
  second.questions[0].options = { b: 'No', a: 'Yes' };
  second.questions[0].correct_answers = ['a']; second.questions[1].correct_answers = ['A', 'C'];
  expect(validateExamTemplateImport(first).payloadHash).toBe(validateExamTemplateImport(second).payloadHash);
});

test.each(['template', 'questions', 'response'])('%s failure rolls back and exposes no internal error', async failure => {
  const error = new Error('private SQL /server/path');
  if (failure === 'template') ExamTemplates.create.mockRejectedValue(error);
  if (failure === 'questions') ExamTemplateQuestions.bulkCreate.mockRejectedValue(error);
  if (failure === 'response') claimUpdate.mockRejectedValue(error);
  const response = await post();
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ code: 'TEMPLATE_IMPORT_FAILED', message: 'Unable to save the exam template. Retry with the same idempotency key.' });
  expect(events).toContain('rollback'); expect(events).not.toContain('commit');
});

test('successful retry returns the original saved response after rollback of duplicate claim', async () => {
  const body = payload(), normalized = validateExamTemplateImport(body);
  const saved = { template: { id: 44, title: 'Original saved title' }, question_count: 3 };
  ExamTemplateImports.create.mockRejectedValue(new UniqueConstraintError({}));
  ExamTemplateImports.findOne.mockImplementation(async () => {
    expect(events).toEqual(['rollback']); return { payload_hash: normalized.payloadHash, response: saved };
  });
  const response = await post(body);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ ...saved, replayed: true });
  expect(ExamTemplates.create).not.toHaveBeenCalled(); expect(ExamTemplateQuestions.bulkCreate).not.toHaveBeenCalled();
});

test('same key and different payload returns 409 without creating a template', async () => {
  ExamTemplateImports.create.mockRejectedValue(new UniqueConstraintError({}));
  ExamTemplateImports.findOne.mockResolvedValue({ payload_hash: 'different', response: { template: { id: 44 } } });
  const response = await post();
  expect(response.status).toBe(409); expect(response.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  expect(ExamTemplates.create).not.toHaveBeenCalled();
});

test('a unique failure after claim does not masquerade as a replay', async () => {
  ExamTemplateQuestions.bulkCreate.mockRejectedValue(new UniqueConstraintError({}));
  expect((await post()).status).toBe(500);
  expect(ExamTemplateImports.findOne).not.toHaveBeenCalled();
});

test('a commit failure cannot acknowledge success', async () => {
  ExamTemplates.sequelize.transaction.mockImplementation(async callback => { await callback(transaction); throw new Error('commit failed'); });
  expect((await post()).status).toBe(500);
});

test.each([null, 'bad-token', token({ exp: 1 }), token({ roleId: 2 }), token({ roleId: 1 }), token({ roleId: 4 })])
('authorization failure does not start persistence (%#)', async authToken => {
  const response = await post(payload(), authToken);
  expect([401, 403]).toContain(response.status);
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test('invalid authenticated user and non-JSON requests fail without persistence', async () => {
  expect((await post(payload(), token({ id: '101' }))).status).toBe(401);
  const response = await request(app).post(url).set('Authorization', `Bearer ${token()}`).type('form').send({ title: 'Invalid' });
  expect(response.status).toBe(400);
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test('oversized and malformed JSON have sanitized errors without persistence', async () => {
  const oversized = await post({ ...payload(), description: 'x'.repeat(2 * 1024 * 1024) });
  expect(oversized.status).toBe(413); expect(oversized.body.code).toBe('TEMPLATE_IMPORT_TOO_LARGE');
  const malformed = await request(app).post(url).set('Authorization', `Bearer ${token()}`)
    .set('Content-Type', 'application/json').send('{private malformed content');
  expect(malformed.status).toBe(400); expect(malformed.body).toEqual({ code: 'INVALID_TEMPLATE_IMPORT', message: 'Invalid JSON import payload.' });
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test('authorization runs before JSON parsing even for malformed save payloads', async () => {
  const response = await request(app).post(url).set('Content-Type', 'application/json').send('{malformed');
  expect(response.status).toBe(401);
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
});

test('existing endpoints keep their original global JSON size limit', async () => {
  const response = await request(app).post('/api/admin/exams/templates').set('Authorization', `Bearer ${token()}`)
    .send({ title: 'x'.repeat(101 * 1024) });
  expect(response.status).toBe(413);
  expect(ExamTemplates.sequelize.transaction).not.toHaveBeenCalled();
  expect(ExamTemplates.create).not.toHaveBeenCalled();
});
