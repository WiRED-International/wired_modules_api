jest.mock('../models/examModels/exams', () => ({ findByPk: jest.fn() }));
jest.mock('../models/examModels/examQuestions', () => ({ findAll: jest.fn() }));
jest.mock('../models/examModels/examTemplateQuestions', () => ({ findAll: jest.fn() }));

const Exams = require('../models/examModels/exams');
const LegacyQuestions = require('../models/examModels/examQuestions');
const TemplateQuestions = require('../models/examModels/examTemplateQuestions');
const { calculateScore } = require('../utils/examUtils');
const question = (overrides = {}) => ({
  id: 1, question_type: 'single', options: { a: 'First', b: 'Second' },
  correct_answers: ['a'], toJSON() { return {}; }, ...overrides,
});

describe.each([false, true])('grading (template=%s)', template => {
  let source;
  beforeEach(() => {
    jest.resetAllMocks();
    source = template ? TemplateQuestions : LegacyQuestions;
    Exams.findByPk.mockResolvedValue({ exam_template_id: template ? 9 : null });
    source.findAll.mockResolvedValue([question()]);
  });

  test.each([[], [{ question_id: 1, selected_option_ids: ['b'] }]].map(answers => ({ answers })))
  ('a legitimate zero remains valid: $answers', async ({ answers }) => {
    await expect(calculateScore(answers, 7)).resolves.toEqual({ score: 0, correctCount: 0, total: 1 });
  });

  test.each(['selected_option_ids', 'selected_options', 'selected_option_id', 'selected_option'])
  ('preserves %s and case/whitespace normalization', async field => {
    const selected = field === 'selected_option_ids' || field === 'selected_options' ? [' A '] : ' A ';
    await expect(calculateScore([{ question_id: '1', [field]: selected }], 7))
      .resolves.toEqual({ score: 100, correctCount: 1, total: 1 });
    expect(source.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: template ? { exam_template_id: 9 } : { exam_id: 7 },
    }));
    expect((template ? LegacyQuestions : TemplateQuestions).findAll).not.toHaveBeenCalled();
  });

  test('preserves scalar text keys, multiple exact-set scoring, and unanswered denominator', async () => {
    source.findAll.mockResolvedValue([
      question({ correct_answers: ' First ' }),
      question({ id: 2, question_type: 'multiple', correct_answers: ['a', 'b'] }),
      question({ id: 3 }), question({ id: 4 }),
    ]);
    await expect(calculateScore([
      { question_id: 1, selected_option: 'first' },
      { question_id: 2, selected_option_ids: ['b', 'a', 'a'] },
      { question_id: 3, selected_options: ['a', 'b'] },
    ], 7)).resolves.toEqual({ score: 50, correctCount: 2, total: 4 });
  });

  test('preserves numeric option IDs in answer-key arrays', async () => {
    source.findAll.mockResolvedValue([question({ options: { 1: 'First', 2: 'Second' }, correct_answers: [1] })]);
    await expect(calculateScore([{ question_id: 1, selected_option_ids: [1] }], 7))
      .resolves.toEqual({ score: 100, correctCount: 1, total: 1 });
  });

  test('missing exam fails explicitly', async () => {
    Exams.findByPk.mockResolvedValue(null);
    await expect(calculateScore([], 7)).rejects.toMatchObject({ code: 'EXAM_GRADING_FAILED' });
  });

  test('uses the submission transaction for exam and grading-source reads', async () => {
    const transaction = { id: 'submission-transaction' };
    await calculateScore([], 7, { transaction });
    expect(Exams.findByPk).toHaveBeenCalledWith(7, { transaction });
    expect(source.findAll).toHaveBeenCalledWith(expect.objectContaining({ transaction }));
  });

  test.each([[], null, undefined].map(rows => ({ rows })))('missing grading source fails: $rows', async ({ rows }) => {
    source.findAll.mockResolvedValue(rows);
    await expect(calculateScore([], 7)).rejects.toMatchObject({ code: 'EXAM_GRADING_FAILED' });
  });

  test.each(['exam', 'questions'])('query failure at %s fails explicitly', async stage => {
    (stage === 'exam' ? Exams.findByPk : source.findAll).mockRejectedValue(new Error('private database details'));
    await expect(calculateScore([], 7)).rejects.toMatchObject({
      code: 'EXAM_GRADING_FAILED', message: 'Exam grading failed',
    });
  });

  test('unexpected grading exception fails explicitly', async () => {
    const row = question();
    Object.defineProperty(row, 'correct_answers', { get() { throw new Error('unexpected failure'); } });
    source.findAll.mockResolvedValue([row]);
    await expect(calculateScore([], 7)).rejects.toMatchObject({ code: 'EXAM_GRADING_FAILED' });
  });

  test.each([undefined, null, [], {}].map(options => ({ options })))
  ('answer keys without usable options fail: $options', async ({ options }) => {
    source.findAll.mockResolvedValue([question({ options })]);
    await expect(calculateScore([], 7)).rejects.toMatchObject({ code: 'EXAM_GRADING_FAILED' });
  });

  test.each([undefined, null, [], '', ' ', [''], ['a', ' '], {}, 1, [null], [{}], 'unknown'].map(key => ({ key })))
  ('unusable answer key fails even on unanswered questions: $key', async ({ key }) => {
    source.findAll.mockResolvedValue([question(), question({ id: 2, correct_answers: key })]);
    await expect(calculateScore([{ question_id: 1, selected_option: 'a' }], 7))
      .rejects.toMatchObject({ code: 'EXAM_GRADING_FAILED' });
  });
});
