const { ExamTemplates } = require('../../models');

// Serialize scheduling, archiving and deletion on the same template row.
// No default model scope: historical exams must continue to load archived templates.
module.exports = async function withExamTemplate(id, activeOnly, callback) {
  return ExamTemplates.sequelize.transaction(async transaction => {
    const template = await ExamTemplates.findByPk(id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!template) {
      throw Object.assign(new Error('Template not found'), { status: 404 });
    }
    if (activeOnly && template.is_archived) {
      throw Object.assign(new Error('Archived templates cannot be used for new exams.'), {
        status: 409, code: 'EXAM_TEMPLATE_ARCHIVED',
      });
    }
    return callback(template, transaction);
  });
};
