const { parseDocxExamTemplate } = require('../services/exams/parseDocxExamTemplate');
const { LIMITS } = require('../services/exams/docxArchive');
const { isValidLearnerQuestionSnapshot } = require('../utils/learnerQuestionSnapshot');
const { docx, zip, packageEntries, paragraph, row, table, headers, documentXml } = require('./helpers/docxFixtures');
const mc = 'Which choice?\nA. First\nB. Second\nC. Third\nD. Fourth';
const questionRow = (question = mc, answer = 'Answer: A') => [question, answer, 'Ignored translated question', 'Answer: D'];
const parse = (question = mc, answer = 'Answer: A') => parseDocxExamTemplate(docx(table([questionRow(question, answer)])));
const codes = diagnostics => diagnostics.map(item => item.code);

test('representative described layout, title, translated columns and explanations', async () => {
  const result = await parseDocxExamTemplate(docx(paragraph('Template Title: Exam Template Example') +
    table([questionRow(mc, 'Answer: B. Explanation: Do not save this.\nAdditional explanation.')] )));
  expect(result.valid).toBe(true);
  expect(result.title).toBe('Exam Template Example');
  expect(result.questions[0]).toMatchObject({ question_text: 'Which choice?', question_type: 'single',
    options: { a: 'First', b: 'Second', c: 'Third', d: 'Fourth' }, correct_answers: ['b'], order: 1,
    source: { table: 1, row: 2 }, errors: [] });
  expect(codes(result.questions[0].warnings)).toContain('EXPLANATION_IGNORED');
  expect(JSON.stringify(result.questions)).not.toMatch(/Do not save|Additional explanation|Ignored translated/);
});

test('normalized/reordered headers, multiple tables, repeated headers, contiguous ordering', async () => {
  const columns = ['Translated Answer', ' ENGLISH\n QUESTION ', 'Translated question', 'English Answer'];
  const body = table([['ignore', mc, 'ignore', 'Answer: C'], columns,
    ['ignore', mc, 'ignore', 'Answer: D']], columns) + table([questionRow('Statement.', 'Answer: False')]);
  const result = await parseDocxExamTemplate(docx(body));
  expect(result.valid).toBe(true);
  expect(result.questions.map(q => q.order)).toEqual([1, 2, 3]);
  expect(result.questions.map(q => q.correct_answers)).toEqual([['c'], ['d'], ['b']]);
});

test.each(['True', 'False'])('explicit %s marker creates compatible true/false options', async answer => {
  const result = await parse('A statement with no choices.', `Answer: ${answer}`);
  expect(result.valid).toBe(true);
  expect(result.questions[0]).toMatchObject({ question_type: 'true_false', options: { a: 'True', b: 'False' },
    correct_answers: [answer === 'True' ? 'a' : 'b'] });
});

test('true/false with reversed explicit options maps text to the actual ID', async () => {
  const result = await parse('Statement.\nA. False\nB. True', 'Answer: True');
  expect(result.questions[0]).toMatchObject({ question_type: 'true_false', correct_answers: ['b'] });
  expect(result.valid).toBe(true);
});

test.each(['A, C', 'A and C', 'A & C'])('unambiguous multiple notation %s', async answer => {
  const result = await parse(mc, `Answer: ${answer}`);
  expect(result.questions[0]).toMatchObject({ question_type: 'multiple', correct_answers: ['a', 'c'] });
  expect(result.valid).toBe(true);
});

test('multiline prompt/options and split Word runs preserve text and boundaries', async () => {
  const prompt = 'First line.\nSecond line.\nA. First choice\ncontinuation\nB. Second choice\ncontinued';
  const entries = packageEntries(table([questionRow(prompt)]));
  entries[2].data = entries[2].data.replace('First line.', 'First </w:t></w:r><w:r><w:t>line.')
    .replace('Second line.', 'Second<w:br/>line.');
  const result = await parseDocxExamTemplate(zip(entries));
  expect(result.questions[0].question_text).toBe('First line.\nSecond\nline.');
  expect(result.questions[0].options).toEqual({ a: 'First choice\ncontinuation', b: 'Second choice\ncontinued' });
});

test('all valid parsed questions can form learner snapshots', async () => {
  const result = await parse(mc, 'Answer: A and C');
  const snapshot = result.questions.map((q, index) => ({ id: index + 1, order: q.order,
    question_text: q.question_text, question_type: q.question_type, options: q.options, option_order: Object.keys(q.options) }));
  expect(isValidLearnerQuestionSnapshot(snapshot)).toBe(true);
});

test.each([
  ['', 'MISSING_ANSWER'], ['A', 'MISSING_ANSWER'], ['Answer: E', 'INVALID_ANSWER'],
  ['Answer: A/B', 'AMBIGUOUS_ANSWER'], ['Answer: A or C', 'AMBIGUOUS_ANSWER'],
  ['Answer: A C', 'AMBIGUOUS_ANSWER'], ['Answer: A-C', 'AMBIGUOUS_ANSWER'],
  ['Answer: A. B.', 'AMBIGUOUS_ANSWER'], ['Answer: A - C', 'AMBIGUOUS_ANSWER'],
  ['Answer: A\nor C', 'AMBIGUOUS_ANSWER'], ['Answer: A\nC', 'AMBIGUOUS_ANSWER'],
  ['Answer: A, A', 'AMBIGUOUS_ANSWER'], ['Answer: A\nAnswer: B', 'AMBIGUOUS_ANSWER'],
  ['Answer: True', 'INVALID_ANSWER'],
])('bad answer %j never yields an answer key', async (answer, code) => {
  const result = await parse(mc, answer);
  expect(result.valid).toBe(false);
  expect(codes(result.questions[0].errors)).toContain(code);
  expect(result.questions[0].correct_answers).toEqual([]);
});

test.each([
  ['Prompt\nA. First\nA. Again\nB. Second', 'DUPLICATE_OPTION_LABEL'],
  ['Prompt A. First B. Second', 'AMBIGUOUS_CHOICES'],
  ['Prompt\nA) First\nB) Second', 'AMBIGUOUS_CHOICES'],
  ['Prompt\nA. First\nB.Second', 'AMBIGUOUS_CHOICES'],
  ['Prompt\nA. First', 'INVALID_OPTIONS'],
  ['A. First\nB. Second', 'MISSING_QUESTION'],
])('invalid question formatting: %s', async (question, code) => {
  const result = await parse(question);
  expect(result.valid).toBe(false);
  expect(codes(result.questions[0].errors)).toContain(code);
  expect(result.questions[0].correct_answers).toEqual([]);
});

test('malformed tables report row locations rather than silently disappearing', async () => {
  const result = await parseDocxExamTemplate(docx('<w:tbl>' + row(['Question', 'Answer']) +
    row([mc, 'Answer: A']) + '</w:tbl>' + table([[mc, 'Answer: A', 'only three cells']])));
  expect(result.valid).toBe(false);
  expect(result.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'MALFORMED_TABLE', source: { table: 1, row: 1 } }),
    expect.objectContaining({ code: 'MALFORMED_TABLE', source: { table: 2, row: 2 } }),
  ]));
});

test('duplicate/missing header columns are errors', async () => {
  const result = await parseDocxExamTemplate(docx(table([questionRow()], [...headers.slice(0, 3), 'English answer'])));
  expect(codes(result.errors)).toContain('MALFORMED_TABLE');
  expect(result.valid).toBe(false);
});

test('unsupported wrappers cannot silently hide entire questions', async () => {
  const body = table([questionRow()]).replace('</w:tbl>', `<w:sdt>${row(questionRow())}</w:sdt></w:tbl>`);
  const result = await parseDocxExamTemplate(docx(body));
  expect(result.valid).toBe(false);
  expect(codes(result.errors)).toContain('UNSUPPORTED_CONTENT');
});

test('Unicode and standard XML entities are preserved', async () => {
  const result = await parse('Café & health 🩺?\nA. Yes <always>\nB. No');
  expect(result.valid).toBe(true);
  expect(result.questions[0].question_text).toBe('Café & health 🩺?');
  expect(result.questions[0].options.a).toBe('Yes <always>');
});

test('explicit letter true/false answer and a choice continued on the next line', async () => {
  const result = await parse('Statement.\nA.\nTrue\nB. False', 'Answer: A');
  expect(result.valid).toBe(true);
  expect(result.questions[0]).toMatchObject({ question_type: 'true_false', correct_answers: ['a'], options: { a: 'True', b: 'False' } });
});

test.each(['drawing', 'numPr', 'instrText', 'ins', 'oMath'])('unsupported English content: %s', async tag => {
  const entries = packageEntries(table([questionRow()]));
  entries[2].data = entries[2].data.replace('Which choice?', `Which choice?<w:${tag}/>`);
  const result = await parseDocxExamTemplate(zip(entries));
  expect(codes(result.questions[0].errors)).toContain('UNSUPPORTED_CONTENT');
  expect(result.valid).toBe(false);
});

test('merged English cells are rejected', async () => {
  const entries = packageEntries(table([questionRow()]));
  entries[2].data = entries[2].data.replace('<w:t xml:space="preserve">Which', '<w:gridSpan w:val="2"/><w:t xml:space="preserve">Which');
  const result = await parseDocxExamTemplate(zip(entries));
  expect(codes(result.questions[0].errors)).toContain('MALFORMED_TABLE');
});

test('external hyperlinks are treated as visible text only, without fetching', async () => {
  const http = jest.spyOn(require('http'), 'request');
  const https = jest.spyOn(require('https'), 'request');
  try {
    const entries = packageEntries(table([questionRow()]));
    entries[2].data = entries[2].data.replace('<w:r><w:t xml:space="preserve">Which choice?</w:t></w:r>',
      '<w:hyperlink w:anchor="external"><w:r><w:t>Which choice?</w:t></w:r></w:hyperlink>');
    entries.push({ name: 'word/_rels/document.xml.rels', data: '<Relationships><Relationship TargetMode="External" Target="https://example.invalid/"/></Relationships>' });
    const result = await parseDocxExamTemplate(zip(entries));
    expect(result.valid).toBe(true);
    expect(result.questions[0].question_text).toBe('Which choice?');
    expect(http).not.toHaveBeenCalled(); expect(https).not.toHaveBeenCalled();
  } finally { http.mockRestore(); https.mockRestore(); }
});

test('XML pretty printing does not add visible text; translated unsupported content is ignored', async () => {
  const entries = packageEntries(table([questionRow()]));
  entries[2].data = entries[2].data.replace('Ignored translated question', 'Ignored<w:drawing/> translated question')
    .replace(/></g, '>\n  <');
  const result = await parseDocxExamTemplate(zip(entries));
  expect(result.valid).toBe(true);
  expect(result.questions[0].question_text).toBe('Which choice?');
  expect(result.questions[0].options.a).toBe('First');
});

test('missing title is a warning; conflicting titles are errors', async () => {
  expect(codes((await parse()).warnings)).toContain('MISSING_TITLE');
  const result = await parseDocxExamTemplate(docx(paragraph('Template Title: One') + paragraph('Template Title: Two') + table([questionRow()])));
  expect(codes(result.errors)).toContain('AMBIGUOUS_TITLE');
  expect(result.valid).toBe(false);
});

test.each([null, 'not a buffer', Buffer.alloc(0), Buffer.from('not a ZIP')])('rejects malformed input %j', async input => {
  await expect(parseDocxExamTemplate(input)).rejects.toMatchObject({ code: 'INVALID_DOCX' });
});

test('rejects oversized input before ZIP processing', async () => {
  await expect(parseDocxExamTemplate(Buffer.alloc(LIMITS.inputBytes + 1))).rejects.toMatchObject({ code: 'DOCX_LIMIT_EXCEEDED' });
});

test.each(['<!DOCTYPE x [<!ENTITY e SYSTEM "https://example.invalid/">]>', '<!ENTITY e "expanded">'])
('rejects DTD/entities without fetching resources', async declaration => {
  const entries = packageEntries(table([questionRow()]));
  entries[2].data = entries[2].data.replace('<w:document', `${declaration}<w:document`);
  await expect(parseDocxExamTemplate(zip(entries))).rejects.toMatchObject({ code: 'UNSAFE_XML' });
});

test.each([
  { name: '../outside', data: 'x' }, { name: '/outside', data: 'x' },
  { name: 'word/document.xml', data: 'duplicate' }, { name: 'word/link', attributes: 0xa0000000, data: 'target' },
])('rejects duplicate/unsafe archive paths: $name', async entry => {
  await expect(parseDocxExamTemplate(zip([...packageEntries(''), entry]))).rejects.toMatchObject({ code: 'INVALID_DOCX' });
});

test.each([
  { name: 'word/vbaProject.bin', data: 'macro' }, { name: 'word/embeddings/object.bin', data: 'object' },
  { name: 'word/encrypted', data: 'data', flags: 1 }, { name: 'word/unsupported', data: 'data', method: 99 },
])('rejects unsafe or unsupported archive features: $name', async entry => {
  await expect(parseDocxExamTemplate(zip([...packageEntries(''), entry]))).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCX' });
});

test('rejects missing parts and wrong main document content type', async () => {
  await expect(parseDocxExamTemplate(zip([{ name: 'something.txt', data: 'x' }]))).rejects.toMatchObject({ code: 'INVALID_DOCX' });
  const entries = packageEntries(''); entries[0].data = entries[0].data.replace('wordprocessingml.document.main', 'wordprocessingml.template.main');
  await expect(parseDocxExamTemplate(zip(entries))).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCX' });
});

test('rejects malformed/deep XML', async () => {
  for (const content of ['<w:document>', documentXml('<w:p>'.repeat(80) + '</w:p>'.repeat(80))]) {
    const entries = packageEntries(''); entries[2].data = content;
    await expect(parseDocxExamTemplate(zip(entries))).rejects.toMatchObject({ code: 'INVALID_DOCX' });
  }
});

test('enforces entry count, compression ratio, and declared and actual expanded sizes', async () => {
  const attacks = [
    [...packageEntries(''), ...Array.from({ length: LIMITS.entries }, (_, i) => ({ name: `part${i}`, data: '' }))],
    [...packageEntries(''), { name: 'bomb', data: ' '.repeat(100000) }],
    [...packageEntries(''), { name: 'oversized', data: 'x', size: LIMITS.entryBytes + 1 }],
    [...packageEntries(''), { name: 'lying', data: 'not the declared size', size: 1 }],
  ];
  for (const entries of attacks) {
    await expect(parseDocxExamTemplate(zip(entries))).rejects.toMatchObject({ code: expect.stringMatching(/INVALID_DOCX|DOCX_LIMIT_EXCEEDED/) });
  }
});
