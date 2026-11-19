// Validate rather than repair historical/corrupt snapshots: recovery must not
// invent questions, reorder options, or expose unrecognized server fields.
function isValidLearnerQuestionSnapshot(snapshot) {
  if (!Array.isArray(snapshot) || snapshot.length === 0) return false;

  const fields = ['id', 'order', 'question_type', 'question_text', 'options', 'option_order'];
  const reservedOptionKeys = new Set(['correctanswer', 'correctanswers', 'gradingkey', 'answerkey', 'iscorrect', 'servermetadata']);
  const questionIds = new Set();
  return snapshot.every((question, index) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return false;
    if (Object.keys(question).length !== fields.length ||
        !fields.every(field => Object.hasOwn(question, field))) return false;
    if (!Number.isSafeInteger(question.id) || question.id <= 0 || questionIds.has(question.id)) return false;
    questionIds.add(question.id);
    if (question.order !== index + 1 ||
        typeof question.question_type !== 'string' || !question.question_type.trim() ||
        typeof question.question_text !== 'string') return false;
    const { options, option_order: optionOrder } = question;
    if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
    const keys = Object.keys(options);
    // The learner option schema is an ID-to-text map, not grading metadata.
    if (keys.length === 0 || !keys.every(key => typeof options[key] === 'string' &&
        !reservedOptionKeys.has(key.replace(/[^a-z]/gi, '').toLowerCase()))) return false;
    return Array.isArray(optionOrder) && optionOrder.length === keys.length &&
      new Set(optionOrder).size === keys.length &&
      optionOrder.every(key => typeof key === 'string' && Object.hasOwn(options, key));
  });
}

module.exports = { isValidLearnerQuestionSnapshot };
