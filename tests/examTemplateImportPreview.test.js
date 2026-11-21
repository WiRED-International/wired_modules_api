const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const { docx, table, paragraph, zip, packageEntries } = require('./helpers/docxFixtures');
const mockUploadStarted = jest.fn();

// Preserve real Multer parsing, while observing whether auth allowed it to run.
jest.mock('multer', () => {
  const actual = jest.requireActual('multer');
  return Object.assign(options => {
    const upload = actual(options);
    return { single: field => {
      const process = upload.single(field);
      return (req, res, next) => { mockUploadStarted(); process(req, res, next); };
    } };
  }, actual);
});
jest.mock('../models', () => {
  const model = () => ({ create: jest.fn(), bulkCreate: jest.fn(), update: jest.fn(), destroy: jest.fn(),
    findAll: jest.fn(), findByPk: jest.fn(), findOne: jest.fn(), count: jest.fn(), max: jest.fn() });
  return { ExamTemplates: model(), ExamTemplateQuestions: model(), Exams: model(), ExamSessions: model() };
});
jest.mock('../services/exams/parseDocxExamTemplate', () => {
  const actual = jest.requireActual('../services/exams/parseDocxExamTemplate');
  return { ...actual, parseDocxExamTemplate: jest.fn(actual.parseDocxExamTemplate) };
});
const models = require('../models');
const { parseDocxExamTemplate, DocxParseError } = require('../services/exams/parseDocxExamTemplate');
const { LIMITS } = require('../services/exams/docxArchive');
const app = express();
app.use(express.json());
// Same prefix and router as controllers/api/index.js, without importing other
// application routes, cron jobs, or the configured database connection.
app.use('/api/admin/exams', require('../controllers/api/examRoutes/adminExamTemplatesRoutes'));
const endpoint = '/api/admin/exams/templates/import/preview';
const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const tokenFor = claims => jwt.sign({ id: 101, ...claims }, process.env.SECRET);
const superToken = tokenFor({ roleId: 3 });
const controlled = () => docx(paragraph('Template Title: Controlled import') +
  table([['Which option?\nA. First\nB. Second', 'Answer: B\nExplanation: Controlled text to exclude.', 'Translated text to ignore', 'Answer: A']]));
const post = (token = superToken) => {
  const req = request(app).post(endpoint);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};
const attach = (req, buffer = controlled(), filename = 'exam.docx', contentType = mime) =>
  req.attach('file', buffer, { filename, contentType });

beforeEach(() => {
  jest.clearAllMocks();
  parseDocxExamTemplate.mockReset().mockImplementation(jest.requireActual('../services/exams/parseDocxExamTemplate').parseDocxExamTemplate);
});
afterEach(() => {
  // Stronger than write-only checks: this endpoint must not touch these models
  // at all. Real parsing is used in normal tests, with no database connection.
  for (const model of Object.values(models)) {
    for (const method of Object.values(model)) expect(method).not.toHaveBeenCalled();
  }
});

test('super-admin receives complete preview diagnostics and no-store response', async () => {
  const buffer = controlled();
  const expected = await jest.requireActual('../services/exams/parseDocxExamTemplate').parseDocxExamTemplate(buffer);
  const response = await attach(post(), buffer);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toMatch(/application\/json/);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual(expected);
  expect(response.body).toMatchObject({ title: 'Controlled import', valid: true, errors: [], warnings: [],
    questions: [{ question_type: 'single', correct_answers: ['b'], order: 1,
      options: { a: 'First', b: 'Second' }, errors: [], warnings: [{ code: 'EXPLANATION_IGNORED' }] }] });
  expect(JSON.stringify(response.body)).not.toMatch(/Controlled text to exclude|Translated text to ignore/);
  expect(mockUploadStarted).toHaveBeenCalledTimes(1);
  expect(parseDocxExamTemplate).toHaveBeenCalledTimes(1);
});

test.each([null, 'invalid-token', tokenFor({ roleId: 3, exp: 1 })])
('invalid authentication is rejected before multipart parsing (%s)', async token => {
  const response = await attach(post(token));
  expect(response.status).toBe(401);
  expect(mockUploadStarted).not.toHaveBeenCalled();
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test.each([{ roleId: 1 }, { roleId: 2 }, { roleId: 4 }, {}, { roleId: '3' }])
('non-super-admin is rejected before multipart parsing: %j', async claims => {
  const response = await attach(post(tokenFor(claims)));
  expect(response.status).toBe(403);
  expect(response.body).toEqual({ message: 'Super admin access required' });
  expect(mockUploadStarted).not.toHaveBeenCalled();
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test('missing file is a sanitized 400', async () => {
  const response = await post().set('Content-Type', 'multipart/form-data; boundary=preview-test')
    .send('--preview-test--\r\n');
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ code: 'MISSING_FILE', message: 'A DOCX file is required in the file field.' });
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test('requires multipart form data', async () => {
  const response = await post().send({ file: 'not an upload' });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('INVALID_UPLOAD');
  expect(mockUploadStarted).not.toHaveBeenCalled();
});

test.each([
  ['exam.pdf', mime], ['exam.doc', 'application/msword'], ['exam.docx', 'application/pdf'],
])('rejects incompatible upload metadata (%s, %s)', async (filename, contentType) => {
  const response = await attach(post(), controlled(), filename, contentType);
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('INVALID_UPLOAD');
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test.each(['application/octet-stream', 'application/zip'])('valid DOCX accepts fallback MIME %s', async contentType => {
  const response = await attach(post(), controlled(), 'exam.DOCX', contentType);
  expect(response.status).toBe(200);
  expect(response.body.valid).toBe(true);
});

test.each([Buffer.from('not a ZIP'), Buffer.from('%PDF-1.4 disguised document'), Buffer.alloc(0),
  zip([{ name: 'text.txt', data: 'ordinary ZIP' }])])
('actual structure is checked despite valid DOCX metadata (%#)', async buffer => {
  const response = await attach(post(), buffer);
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ code: 'INVALID_DOCX', message: 'The file is not a valid DOCX document.' });
});

test('oversized upload returns 413 before parsing the document', async () => {
  const response = await attach(post(), Buffer.alloc(LIMITS.inputBytes + 1));
  expect(response.status).toBe(413);
  expect(response.body.code).toBe('DOCX_LIMIT_EXCEEDED');
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test('a structurally valid DOCX at exactly 10 MiB is accepted', async () => {
  const entries = [...packageEntries(table([['Statement.', 'Answer: False', '', '']])),
    { name: 'padding.bin', data: '', method: 0 }];
  const overhead = zip(entries).length;
  entries[entries.length - 1].data = Buffer.alloc(LIMITS.inputBytes - overhead);
  const buffer = zip(entries);
  expect(buffer.length).toBe(LIMITS.inputBytes);
  const response = await attach(post(), buffer);
  expect(response.status).toBe(200);
  expect(response.body.valid).toBe(true);
});

test('archive processing limits also return 413', async () => {
  const buffer = zip([...packageEntries(''), { name: 'bomb', data: ' '.repeat(100000) }]);
  const response = await attach(post(), buffer);
  expect(response.status).toBe(413);
  expect(response.body.code).toBe('DOCX_LIMIT_EXCEEDED');
});

test('reviewable question and document errors preserve diagnostics with HTTP 200', async () => {
  const buffer = docx(table([['Which option?\nA. First\nB. Second', '', '', '']]));
  const response = await attach(post(), buffer);
  expect(response.status).toBe(200);
  expect(response.body.valid).toBe(false);
  expect(response.body.warnings).toEqual([{ code: 'MISSING_TITLE', message: 'No Template Title: paragraph was found.' }]);
  expect(response.body.questions[0]).toMatchObject({ correct_answers: [], order: 1,
    source: { table: 1, row: 2 }, errors: [{ code: 'MISSING_ANSWER' }] });
  const noQuestions = await attach(post(), docx(paragraph('Template Title: Empty')));
  expect(noQuestions.status).toBe(200);
  expect(noQuestions.body.valid).toBe(false);
  expect(noQuestions.body.errors.map(error => error.code)).toContain('NO_QUESTIONS');
});

test.each(['extra-file', 'wrong-field', 'extra-field', 'broken-multipart'])('invalid multipart upload: %s', async kind => {
  let req = post();
  if (kind === 'extra-file') req = attach(attach(req));
  if (kind === 'wrong-field') req = req.attach('document', controlled(), 'exam.docx');
  if (kind === 'extra-field') req = attach(req.field('unexpected', 'value'));
  if (kind === 'broken-multipart') req = req.set('Content-Type', 'multipart/form-data').send('broken');
  const response = await req;
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('INVALID_UPLOAD');
  expect(parseDocxExamTemplate).not.toHaveBeenCalled();
});

test('unsafe XML returns a sanitized 400', async () => {
  const entries = packageEntries('');
  entries[2].data = entries[2].data.replace('<w:document', '<!DOCTYPE document><w:document');
  const response = await attach(post(), zip(entries));
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('UNSAFE_XML');
});

test.each([new Error('secret database details /private/server/path'),
  new DocxParseError('INVALID_DOCX', 'secret source text /private/server/path')])
('unexpected/internal error messages never appear in responses (%#)', async error => {
  parseDocxExamTemplate.mockRejectedValueOnce(error);
  const response = await attach(post());
  expect(response.status).toBe(error instanceof DocxParseError ? 400 : 500);
  expect(response.body).toEqual(error instanceof DocxParseError
    ? { code: 'INVALID_DOCX', message: 'The file is not a valid DOCX document.' }
    : { code: 'DOCX_PREVIEW_FAILED', message: 'Unable to preview the exam template.' });
});

const privateFixture = path.join(__dirname, 'fixtures', 'Exam Template Example.docx');
const fixturePresent = fs.existsSync(privateFixture);
(fixturePresent ? test : test.skip)(fixturePresent
  ? 'private real document uploads successfully without persistence'
  : 'private real document preview (skipped: Git-ignored fixture is absent)', async () => {
  const response = await attach(post(), fs.readFileSync(privateFixture), 'Exam Template Example.docx');
  // Never print or snapshot the private document's question/option strings.
  expect(response.status).toBe(200);
  expect(response.body.valid).toBe(true);
  expect(response.body.title).toBe('Exam Template Example');
  expect(response.body.questions).toHaveLength(6);
  expect(response.body.questions.map(q => q.question_type)).toEqual(['single', 'single', 'true_false', 'single', 'single', 'single']);
  expect(response.body.questions.map(q => q.correct_answers)).toEqual([['d'], ['c'], ['b'], ['a'], ['d'], ['d']]);
  expect(response.body.questions.every(q => !q.errors.length && q.warnings.some(w => w.code === 'EXPLANATION_IGNORED'))).toBe(true);
});
