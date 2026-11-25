const { createHash } = require('crypto');
const { isValidLearnerQuestionSnapshot } = require('../../utils/learnerQuestionSnapshot');

const MAX_QUESTIONS = 1000;
const TYPE_PROGRAMS = {
  basic_qualifying: 'Basic Training', act_final: 'ACT', specialization_final: 'Specialization',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

class TemplateImportError extends Error {
  constructor(code, message, status = 400, errors = []) {
    super(message); this.name = 'TemplateImportError'; this.code = code; this.status = status; this.errors = errors;
  }
}

function validateExamTemplateImport(body) {
  const errors = [];
  const fail = (path, message) => { if (errors.length < 100) errors.push({ path, message }); };
  const fields = (value, allowed, path) => {
    if (!plain(value)) { fail(path, 'Must be an object.'); return false; }
    if (Object.keys(value).some(key => !allowed.includes(key))) fail(path, 'Contains unsupported fields; IDs, ownership and preview diagnostics must be omitted.');
    return true;
  };
  const text = (value, path, maxBytes) => {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value.trim(), 'utf8') > maxBytes) {
      fail(path, `Must be nonempty text of at most ${maxBytes} UTF-8 bytes.`); return '';
    }
    return value.trim();
  };
  if (!fields(body, ['title', 'description', 'program', 'exam_type', 'questions', 'idempotency_key'], 'payload')) {
    throw new TemplateImportError('INVALID_TEMPLATE_IMPORT', 'Invalid template import.', 400, errors);
  }
  const title = text(body.title, 'title', 1020);
  if (Array.from(title).length > 255) fail('title', 'Must not exceed 255 characters.');
  const description = body.description == null ? null : typeof body.description === 'string' ? body.description.trim() : '';
  if (body.description != null && (typeof body.description !== 'string' || Buffer.byteLength(description, 'utf8') > 65535)) fail('description', 'Must be text of at most 65535 UTF-8 bytes or null.');
  const program = text(body.program, 'program', 1020);
  if (Array.from(program).length > 255) fail('program', 'Must not exceed 255 characters.');
  const exam_type = body.exam_type;
  if (!['general', 'practice', ...Object.keys(TYPE_PROGRAMS)].includes(exam_type)) fail('exam_type', 'A supported exam type is required.');
  else if (TYPE_PROGRAMS[exam_type] && TYPE_PROGRAMS[exam_type] !== program) fail('program', 'Program does not match the selected exam type.');
  if (typeof body.idempotency_key !== 'string' || !UUID.test(body.idempotency_key)) fail('idempotency_key', 'A client-generated UUID v4 is required.');
  if (!Array.isArray(body.questions) || !body.questions.length || body.questions.length > MAX_QUESTIONS) {
    fail('questions', `Provide between 1 and ${MAX_QUESTIONS} questions.`);
    throw new TemplateImportError('INVALID_TEMPLATE_IMPORT', 'Invalid template import.', 400, errors);
  }
  const questions = body.questions.map((question, index) => {
    const path = `questions[${index}]`;
    if (!fields(question, ['question_text', 'question_type', 'options', 'correct_answers', 'order'], path)) return null;
    const question_text = text(question.question_text, `${path}.question_text`, 65535);
    const question_type = question.question_type;
    if (!['single', 'multiple', 'true_false'].includes(question_type)) fail(`${path}.question_type`, 'Unsupported question type.');
    if (question.order !== undefined && (!Number.isSafeInteger(question.order) || question.order < 1)) fail(`${path}.order`, 'If supplied, order must be a positive integer; array position determines saved order.');
    const options = {};
    if (!plain(question.options) || Object.keys(question.options).length < 2 || Object.keys(question.options).length > 26) {
      fail(`${path}.options`, 'Provide an option map with 2 to 26 choices.');
    } else {
      for (const [rawId, value] of Object.entries(question.options)) {
        const id = rawId.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) || Object.hasOwn(options, id)) {
          fail(`${path}.options`, 'Option IDs must be unique after lowercase/whitespace normalization and use letters, digits, hyphens or underscores.');
          continue;
        }
        options[id] = text(value, `${path}.options.${id}`, 32000);
      }
    }
    // Stable key ordering makes JSON object insertion order irrelevant to retries.
    const orderedOptions = Object.fromEntries(Object.entries(options).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    let correct_answers = [];
    if (!Array.isArray(question.correct_answers) || !question.correct_answers.length || question.correct_answers.length > 26 ||
        question.correct_answers.some(id => typeof id !== 'string' || !id.trim())) {
      fail(`${path}.correct_answers`, 'Provide a nonempty array of option ID strings.');
    } else {
      correct_answers = question.correct_answers.map(id => id.trim().toLowerCase()).sort();
      if (new Set(correct_answers).size !== correct_answers.length) fail(`${path}.correct_answers`, 'Answer IDs must not repeat.');
      if (correct_answers.some(id => !Object.hasOwn(options, id))) fail(`${path}.correct_answers`, 'Answer IDs must reference existing options.');
      if (question_type === 'multiple' ? correct_answers.length < 2 : correct_answers.length !== 1) fail(`${path}.correct_answers`, 'Single and true/false require one answer; multiple requires at least two.');
    }
    if (question_type === 'true_false' && (Object.keys(options).length !== 2 ||
        new Set(Object.values(options).map(value => value.toLowerCase())).size !== 2 ||
        !Object.values(options).every(value => /^(true|false)$/i.test(value)))) {
      fail(`${path}.options`, 'True/false requires exactly one True and one False option.');
    }
    const normalized = { question_text, question_type, options: orderedOptions, correct_answers, order: index + 1 };
    if (!isValidLearnerQuestionSnapshot([{ id: 1, order: 1, question_text, question_type,
      options: orderedOptions, option_order: Object.keys(orderedOptions) }])) fail(path, 'Question options are incompatible with learner snapshots.');
    return normalized;
  });
  if (errors.length) throw new TemplateImportError('INVALID_TEMPLATE_IMPORT', 'Invalid template import.', 400, errors);
  const payload = { title, description, program, exam_type, questions };
  return { payload, idempotencyKey: body.idempotency_key.toLowerCase(),
    payloadHash: createHash('sha256').update(JSON.stringify({ version: 1, ...payload })).digest('hex') };
}

module.exports = { validateExamTemplateImport, TemplateImportError, MAX_QUESTIONS };
