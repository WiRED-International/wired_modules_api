const { TextDecoder } = require('util');
const { XMLParser } = require('fast-xml-parser');
const { readDocxParts, DocxParseError, LIMITS } = require('./docxArchive');

const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const MAIN_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const HEADERS = ['english question', 'english answer', 'translated question', 'translated answer'];
const MAX_QUESTIONS = 1000;
const local = name => name.split(':').pop();
const keyOf = node => Object.keys(node).find(key => key !== ':@' && !key.startsWith('?'));
const children = node => node[keyOf(node)] || [];
const named = (nodes, name) => nodes.filter(node => local(keyOf(node) || '') === name);
const issue = (code, message, source) => ({ code, message, ...(source ? { source } : {}) });
const headerText = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const clean = text => text.replace(/\r/g, '').replace(/\u00a0/g, ' ').split('\n').map(line => line.trim()).join('\n').trim();

function parseXml(buffer) {
  let xml;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { throw new DocxParseError('UNSUPPORTED_DOCX', 'Only UTF-8 document XML is supported.'); }
  // Never interpret DTDs or custom entities. Unused package parts are not parsed.
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new DocxParseError('UNSAFE_XML', 'DTD and entity declarations are not accepted.');
  }
  let nodes = 0;
  const parser = new XMLParser({
    preserveOrder: true, ignoreAttributes: false, parseTagValue: false,
    trimValues: false, maxNestedTags: 64,
    processEntities: { enabled: true, maxTotalExpansions: 100000, maxExpandedLength: LIMITS.xmlBytes },
    updateTag: tagName => {
      if (++nodes > 100000) throw new DocxParseError('DOCX_LIMIT_EXCEEDED', 'Too many XML elements.');
      return tagName;
    },
  });
  try { return parser.parse(xml, true); }
  catch (error) {
    if (error instanceof DocxParseError) throw error;
    throw new DocxParseError('INVALID_DOCX', 'Malformed or excessively nested document XML.');
  }
}

function descendants(nodes, names) {
  return nodes.some(node => names.includes(local(keyOf(node) || '')) ||
    (Array.isArray(children(node)) && descendants(children(node), names)));
}

function visibleText(nodes, inText = false) {
  return nodes.map(node => {
    const key = keyOf(node), name = local(key || '');
    if (name === '#text') return inText ? node[key] : '';
    if (name === 'br' || name === 'cr') return '\n';
    if (name === 'tab') return '\t';
    if (name === 't') return visibleText(children(node), true);
    // Property trees, deleted text, fields and drawing metadata are not text.
    if (['pPr', 'rPr', 'tcPr', 'tblPr', 'del', 'instrText', 'drawing', 'pict', 'object'].includes(name)) return '';
    if (!Array.isArray(children(node))) return '';
    return visibleText(children(node)) + (name === 'p' ? '\n' : '');
  }).join('');
}

function cellData(cell) {
  const nodes = children(cell);
  const unsupported = descendants(nodes, [
    'tbl', 'drawing', 'pict', 'object', 'altChunk', 'fldSimple', 'instrText',
    'numPr', 'del', 'ins', 'sdt', 'sym', 'oMath', 'oMathPara', 'AlternateContent',
    'footnoteReference', 'endnoteReference', 'commentReference', 'moveFrom', 'moveTo', 'subDoc',
  ]);
  const merged = descendants(nodes, ['gridSpan', 'vMerge', 'hMerge']);
  return { text: clean(visibleText(nodes)), unsupported, merged };
}

function parseAnswer(text, errors, warnings) {
  const lines = text.split('\n');
  const markers = lines.filter(line => /^\s*Answer\s*:/i.test(line));
  if (markers.length !== 1) {
    errors.push(issue(markers.length ? 'AMBIGUOUS_ANSWER' : 'MISSING_ANSWER',
      'Exactly one explicit Answer: marker is required.'));
    return null;
  }
  const markerIndex = lines.indexOf(markers[0]);
  if (lines.slice(0, markerIndex).some(line => line.trim())) {
    errors.push(issue('AMBIGUOUS_ANSWER', 'Unexpected content before the answer marker.'));
    return null;
  }
  const value = markers[0].replace(/^\s*Answer\s*:\s*/i, '').trim();
  const match = /^(true|false|[a-z](?:\s*(?:,|\band\b|&)\s*[a-z])*)(?=$|[\s.)\-–—:])/i.exec(value);
  if (!match) {
    errors.push(issue('AMBIGUOUS_ANSWER', 'Use an explicit option label/list or True/False.'));
    return null;
  }
  const tail = value.slice(match[0].length).trim();
  const answerContinues = lines.slice(markerIndex + 1).some(line =>
    /^\s*(?:[,/&]|and\b|or\b|[a-z](?:[.)]|\s*(?:[,/&]|and\b|or\b|$))|true\s*$|false\s*$|correct\s+answer\s*:)/i.test(line));
  const looksLikeMoreAnswers = /^(?:[.)\-–—]\s*)[a-z](?:$|[.)]|\s*(?:,|and\b|or\b|&))/i.test(tail);
  if (answerContinues || (tail && (looksLikeMoreAnswers || !/^(?:[.):\-–—]\s*|explanation\s*:|because\b)/i.test(tail)))) {
    errors.push(issue('AMBIGUOUS_ANSWER', 'Answer notation or explanation separator is ambiguous.'));
    return null;
  }
  if (tail || lines.slice(markerIndex + 1).some(line => line.trim())) {
    warnings.push(issue('EXPLANATION_IGNORED', 'Answer explanation was excluded.'));
  }
  const answer = match[0].toLowerCase();
  if (answer === 'true' || answer === 'false') return { boolean: answer };
  const labels = answer.split(/\s*(?:,|\band\b|&)\s*/);
  if (new Set(labels).size !== labels.length) {
    errors.push(issue('AMBIGUOUS_ANSWER', 'Correct answer labels must not repeat.'));
    return null;
  }
  return { labels };
}

function parseQuestion(questionCell, answerCell, source, order) {
  const errors = [], warnings = [], options = {};
  let current = null;
  const prompt = [];
  for (const line of questionCell.text.split('\n')) {
    const match = /^([a-z])\.(?:\s+(.*)|$)$/i.exec(line);
    if (match) {
      current = match[1].toLowerCase();
      if (Object.hasOwn(options, current)) errors.push(issue('DUPLICATE_OPTION_LABEL', `Option ${current.toUpperCase()} occurs more than once.`));
      else options[current] = match[2] || '';
      if (/\s+[a-z]\.\s+/i.test(match[2] || '')) errors.push(issue('AMBIGUOUS_CHOICES', 'Put each labeled choice on its own line.'));
    } else {
      if (/^(?:\(?[a-z][)\:]\s+|[a-z]\.|\d+[.)]\s+)/i.test(line) || /\S\s+[a-z]\.\s+/i.test(line)) {
        errors.push(issue('AMBIGUOUS_CHOICES', 'Only explicit A. style labels on separate lines are supported.'));
      }
      if (current) options[current] += `\n${line}`;
      else prompt.push(line);
    }
  }
  for (const key of Object.keys(options)) options[key] = clean(options[key]);
  const question_text = clean(prompt.join('\n'));
  if (!question_text) errors.push(issue('MISSING_QUESTION', 'Question text is required.'));
  if (questionCell.unsupported || answerCell.unsupported) {
    errors.push(issue('UNSUPPORTED_CONTENT', 'Images, fields, automatic lists, nested tables, equations and tracked content require manual conversion.'));
  }
  if (questionCell.merged || answerCell.merged) errors.push(issue('MALFORMED_TABLE', 'Merged English cells are unsupported.'));
  const answer = parseAnswer(answerCell.text, errors, warnings);
  let question_type = null, correct_answers = [];
  if (answer?.boolean && Object.keys(options).length === 0) {
    options.a = 'True'; options.b = 'False';
  }
  const keys = Object.keys(options);
  if (keys.length < 2 || keys.some(key => !options[key])) {
    errors.push(issue('INVALID_OPTIONS', 'At least two nonempty choices are required.'));
  }
  const isTrueFalse = keys.length === 2 &&
    new Set(Object.values(options).map(value => value.toLowerCase())).size === 2 &&
    Object.values(options).every(value => /^(true|false)$/i.test(value));
  if (answer) {
    if (answer.boolean) {
      const key = keys.find(id => options[id].toLowerCase() === answer.boolean);
      if (!isTrueFalse || !key) errors.push(issue('INVALID_ANSWER', 'True/False answer does not match explicit choices.'));
      else { question_type = 'true_false'; correct_answers = [key]; }
    } else if (answer.labels.some(key => !Object.hasOwn(options, key))) {
      errors.push(issue('INVALID_ANSWER', 'Correct answer refers to an absent choice.'));
    } else {
      question_type = isTrueFalse && answer.labels.length === 1 ? 'true_false' : answer.labels.length > 1 ? 'multiple' : 'single';
      if (isTrueFalse && answer.labels.length > 1) errors.push(issue('INVALID_ANSWER', 'A True/False question must have one correct answer.'));
      correct_answers = answer.labels;
    }
  }
  // Invalid rows are retained for review, but never carry a usable answer key.
  if (errors.length) correct_answers = [];
  return { question_text, question_type, options, correct_answers, order, source, errors, warnings };
}

/**
 * Parse only. No routes, models, network requests, disk extraction or persistence.
 * Archive/XML failures reject with DocxParseError; content problems are returned
 * as diagnostics. Callers must check valid and review all rows before any save.
 */
async function parseDocxExamTemplate(buffer) {
  const parts = await readDocxParts(buffer);
  if (!parts.has('word/document.xml') || !parts.has('[Content_Types].xml')) {
    throw new DocxParseError('INVALID_DOCX', 'Required DOCX parts are missing.');
  }
  const types = parseXml(parts.get('[Content_Types].xml'));
  const typesRoot = named(types, 'Types')[0];
  const mainType = typesRoot && named(children(typesRoot), 'Override').find(node =>
    node[':@']?.['@_PartName'] === '/word/document.xml');
  if (mainType?.[':@']?.['@_ContentType'] !== MAIN_CONTENT_TYPE) {
    throw new DocxParseError('UNSUPPORTED_DOCX', 'Only non-macro Word documents are accepted.');
  }
  const document = named(parseXml(parts.get('word/document.xml')), 'document')[0];
  const rootName = document && keyOf(document);
  const namespaceAttribute = rootName?.includes(':') ? `@_xmlns:${rootName.split(':')[0]}` : '@_xmlns';
  if (!document || !WORD_NAMESPACES.has(document[':@']?.[namespaceAttribute])) {
    throw new DocxParseError('INVALID_DOCX', 'A WordprocessingML document is required.');
  }
  const body = named(children(document), 'body')[0];
  if (!body) throw new DocxParseError('INVALID_DOCX', 'Word document body is missing.');
  const result = { title: null, questions: [], errors: [], warnings: [], valid: false };
  let table = 0;
  for (const node of children(body)) {
    const name = local(keyOf(node) || '');
    if (name === '#text' && !String(node[keyOf(node)]).trim()) continue;
    if (name === 'p') {
      const text = clean(visibleText([node]));
      const match = /^Template\s+Title\s*:\s*([^]+)$/i.exec(text);
      if (match) {
        if (result.title !== null) result.errors.push(issue('AMBIGUOUS_TITLE', 'More than one template title was found.'));
        else result.title = match[1].trim();
      } else if (text) result.warnings.push(issue('TEXT_OUTSIDE_TABLE', 'Non-title text outside question tables was ignored.'));
    } else if (name === 'tbl') {
      table++;
      let columns = null, row = 0;
      if (children(node).some(child => !['tr', 'tblPr', 'tblGrid', '#text'].includes(local(keyOf(child) || '')))) {
        result.errors.push(issue('UNSUPPORTED_CONTENT', 'Unsupported wrapper or content in a question table.', { table }));
      }
      for (const rowNode of named(children(node), 'tr')) {
        row++;
        const source = { table, row };
        if (children(rowNode).some(child => !['tc', 'trPr', '#text'].includes(local(keyOf(child) || '')))) {
          result.errors.push(issue('UNSUPPORTED_CONTENT', 'Unsupported wrapper or content in a question row.', source));
        }
        const cells = named(children(rowNode), 'tc').map(cellData);
        if (cells.every(cell => !cell.text && !cell.unsupported && !cell.merged)) continue;
        const headers = cells.map(cell => headerText(cell.text));
        if (headers.some(header => HEADERS.includes(header))) {
          if (cells.length !== 4 || HEADERS.some(header => headers.filter(value => value === header).length !== 1) ||
              cells.some(cell => cell.merged || cell.unsupported)) {
            result.errors.push(issue('MALFORMED_TABLE', 'A header must identify all four columns exactly once.', source));
            columns = null;
          } else columns = { question: headers.indexOf('english question'), answer: headers.indexOf('english answer') };
          continue;
        }
        if (!columns || cells.length !== 4) {
          result.errors.push(issue('MALFORMED_TABLE', 'Each question row requires four cells and a recognized header.', source));
          continue;
        }
        if (result.questions.length >= MAX_QUESTIONS) throw new DocxParseError('DOCX_LIMIT_EXCEEDED', 'Too many questions.');
        result.questions.push(parseQuestion(cells[columns.question], cells[columns.answer], source, result.questions.length + 1));
      }
      if (!row) result.errors.push(issue('MALFORMED_TABLE', 'Empty question table.', { table }));
    } else if (name !== 'sectPr') result.errors.push(issue('UNSUPPORTED_CONTENT', 'Unsupported content outside question tables.'));
  }
  if (!result.title) result.warnings.push(issue('MISSING_TITLE', 'No Template Title: paragraph was found.'));
  if (!result.questions.length) result.errors.push(issue('NO_QUESTIONS', 'No question rows were found.'));
  result.valid = !result.errors.length && result.questions.length > 0 && result.questions.every(question => !question.errors.length);
  return result;
}

module.exports = { parseDocxExamTemplate, DocxParseError };
