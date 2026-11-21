const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const { parseDocxExamTemplate } = require('../services/exams/parseDocxExamTemplate');
const { readDocxParts } = require('../services/exams/docxArchive');
const { isValidLearnerQuestionSnapshot } = require('../utils/learnerQuestionSnapshot');

const fixture = path.join(__dirname, 'fixtures', 'Exam Template Example.docx');
const fixturePresent = fs.existsSync(fixture);
const realDocumentTest = fixturePresent ? test : test.skip;
const testName = fixturePresent
  ? 'private real DOCX: complete source-cell comparison, ordering, types, keys and excluded content'
  : 'private real DOCX (skipped: tests/fixtures/Exam Template Example.docx is absent; private fixture is intentionally Git-ignored)';

// Read the actual OOXML cells independently of the production text/question
// extraction functions. Never include private source strings in assertions,
// snapshots or failure messages: a failing comparison must not disclose an exam.
const tag = node => Object.keys(node).find(key => key !== ':@' && !key.startsWith('?'));
const local = name => (name || '').split(':').pop();
const content = node => node[tag(node)];
const direct = (nodes, name) => nodes.filter(node => local(tag(node)) === name);
const normalizedLines = text => text.replace(/\r/g, '').replace(/\u00a0/g, ' ')
  .split('\n').map(line => line.trim()).join('\n').trim();

function cellText(cell) {
  const pieces = [];
  function visit(nodes) {
    for (const node of nodes) {
      const name = local(tag(node));
      if (name === 't') {
        for (const text of content(node)) {
          if (Object.hasOwn(text, '#text')) pieces.push(text['#text']);
        }
      } else if (name === 'br' || name === 'cr') pieces.push('\n');
      else if (name === 'tab') pieces.push('\t');
      else if (Array.isArray(content(node))) visit(content(node));
      if (name === 'p') pieces.push('\n');
    }
  }
  visit(content(cell));
  return normalizedLines(pieces.join(''));
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

realDocumentTest(testName, async () => {
  const buffer = fs.readFileSync(fixture);
  const result = await parseDocxExamTemplate(buffer);
  const parts = await readDocxParts(buffer);
  const tree = new XMLParser({ preserveOrder: true, ignoreAttributes: false,
    parseTagValue: false, trimValues: false, maxNestedTags: 64 })
    .parse(parts.get('word/document.xml').toString('utf8'), true);
  const document = direct(tree, 'document')[0];
  const body = direct(content(document), 'body')[0];
  const sourceTitles = direct(content(body), 'p').map(cellText)
    .filter(text => /^Template\s+Title\s*:/i.test(text))
    .map(text => text.replace(/^Template\s+Title\s*:\s*/i, '').trim());
  check(sourceTitles.length === 1 && sourceTitles[0] === result.title, 'Title does not match the Word paragraph.');
  expect(result.title).toBe('Exam Template Example');
  expect(result.valid).toBe(true);
  expect(result.errors).toEqual([]);
  expect(result.warnings).toEqual([]);
  expect(result.questions).toHaveLength(6);

  const sourceRows = [];
  direct(content(body), 'tbl').forEach((table, tableIndex) => {
    let englishQuestion, englishAnswer, translated;
    direct(content(table), 'tr').forEach((row, rowIndex) => {
      const cells = direct(content(row), 'tc').map(cellText);
      const headers = cells.map(text => text.toLowerCase().replace(/\s+/g, ' ').trim());
      if (headers.includes('english question') && headers.includes('english answer')) {
        englishQuestion = headers.indexOf('english question');
        englishAnswer = headers.indexOf('english answer');
        translated = headers.flatMap((text, index) => text.startsWith('translated ') ? [index] : []);
      } else if (cells.some(Boolean)) {
        check(englishQuestion !== undefined && cells.length === 4, 'Unexpected source table structure.');
        sourceRows.push({ question: cells[englishQuestion], answer: cells[englishAnswer],
          translations: translated.map(index => cells[index]).filter(Boolean),
          source: { table: tableIndex + 1, row: rowIndex + 1 } });
      }
    });
  });
  expect(sourceRows).toHaveLength(6);
  expect(result.questions.map(q => q.question_type)).toEqual(['single', 'single', 'true_false', 'single', 'single', 'single']);
  expect(result.questions.map(q => q.correct_answers)).toEqual([['d'], ['c'], ['b'], ['a'], ['d'], ['d']]);
  const expectedMarkers = ['D', 'C', 'False', 'A', 'D', 'D'];

  result.questions.forEach((question, index) => {
    const source = sourceRows[index];
    expect(question.order).toBe(index + 1);
    expect(question.source).toEqual(source.source);
    expect(question.errors).toEqual([]);
    expect(question.warnings.map(warning => warning.code)).toEqual(['EXPLANATION_IGNORED']);
    // Reconstruct the entire English question cell, not just its first line or
    // a substring. This checks every option and every continuation line.
    const sourceHasChoices = /(?:^|\n)[A-Z]\.\s/.test(source.question);
    const reconstructed = [question.question_text, ...(sourceHasChoices
      ? Object.entries(question.options).map(([id, text]) => `${id.toUpperCase()}. ${text}`) : [])].join('\n');
    const normalizedSource = source.question.replace(/^([A-Z])\.[ \t]+/gm, '$1. ');
    check(normalizedLines(reconstructed) === normalizedLines(normalizedSource), `Question ${index + 1}: full English question/choice comparison failed.`);
    const marker = /^Answer:\s*(True|False|[A-Z])\b/i.exec(source.answer);
    check(marker && marker[1].toLowerCase() === expectedMarkers[index].toLowerCase(), `Question ${index + 1}: source answer marker mismatch.`);
    if (question.question_type === 'true_false') {
      expect(question.options).toEqual({ a: 'True', b: 'False' });
      expect(question.options[question.correct_answers[0]]).toBe('False');
    } else expect(Object.keys(question.options)).toEqual(['a', 'b', 'c', 'd']);

    const payload = JSON.stringify({ question_text: question.question_text, options: question.options });
    const explanation = source.answer.slice(marker[0].length).trim();
    check(explanation.length > 0 && !payload.includes(explanation), `Question ${index + 1}: explanation exclusion failed.`);
    for (const translation of source.translations) {
      check(!payload.includes(translation), `Question ${index + 1}: translated content was included.`);
    }
  });
  expect(isValidLearnerQuestionSnapshot(result.questions.map((q, index) => ({
    id: index + 1, order: q.order, question_type: q.question_type, question_text: q.question_text,
    options: q.options, option_order: Object.keys(q.options),
  })))).toBe(true);
});
