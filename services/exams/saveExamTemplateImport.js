const { UniqueConstraintError } = require('sequelize');
const { ExamTemplates, ExamTemplateQuestions, ExamTemplateImports } = require('../../models');
const { validateExamTemplateImport, TemplateImportError } = require('./validateExamTemplateImport');

async function saveExamTemplateImport(body, userId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) {
    throw new TemplateImportError('INVALID_AUTHENTICATED_USER', 'Invalid authenticated user.', 401);
  }
  // Validate/canonicalize every question before opening a connection/transaction.
  const { payload, payloadHash, idempotencyKey } = validateExamTemplateImport(body);
  const where = { user_id: userId, idempotency_key: idempotencyKey };
  let duplicateClaim = false;
  try {
    return await ExamTemplates.sequelize.transaction(async transaction => {
      let claim;
      try {
        // InnoDB's composite PK arbitrates concurrent imports across processes.
        // A loser waits for commit; if the winner rolls back its INSERT can win.
        claim = await ExamTemplateImports.create({ ...where, payload_hash: payloadHash, response: null }, { transaction });
      } catch (error) {
        duplicateClaim = error instanceof UniqueConstraintError;
        throw error;
      }
      const { questions, ...metadata } = payload;
      const template = await ExamTemplates.create(metadata, { transaction });
      await ExamTemplateQuestions.bulkCreate(questions.map(question => ({ ...question, exam_template_id: template.id })),
        { transaction, validate: true });
      const response = { template: { id: template.id, ...metadata }, question_count: questions.length };
      await claim.update({ response }, { transaction });
      return { ...response, replayed: false };
    });
  } catch (error) {
    if (!duplicateClaim) throw error;
    // The losing transaction has rolled back before reading the committed
    // result, avoiding stale transaction snapshots and MySQL aborted state.
    const previous = await ExamTemplateImports.findOne({ where });
    if (!previous || !previous.response) throw error;
    if (previous.payload_hash !== payloadHash) {
      throw new TemplateImportError('IDEMPOTENCY_KEY_CONFLICT', 'This idempotency key was already used with a different payload.', 409);
    }
    return { ...previous.response, replayed: true };
  }
}

module.exports = saveExamTemplateImport;
