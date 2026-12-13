'use strict';

// Only the existing, target-independent metadata verifier is reused. The exam
// initializer, pinned identity checks, schema creation and fixtures are not run.
const { verifySchema } = require('./initializeExamRecoverySchema.cjs');
const ALLOWED = Object.freeze([
  'roles', 'countries', 'cities', 'organizations', 'users', 'admin_permissions',
  'modules', 'quiz_scores', 'programs', 'specializations', 'program_modules',
  'module_specializations', 'cme_credit_awards', 'cme_credit_balances',
  'exam_templates', 'exams', 'exam_sessions', 'locations', 'classes',
  'class_enrollments', 'class_enrollment_specializations',
]);
function check(condition, label) {
  if (!condition) throw new Error(`Transcript check failed: ${label}`);
}
function buildPlan(connection, models) {
  const registry = new Map(Object.values(connection.models)
    .map(model => [String(model.getTableName()).toLowerCase(), model]));
  for (const [name, alias] of [
    ['Users', 'quizScores'], ['QuizScores', 'module'], ['Modules', 'programs'],
    ['Modules', 'specializations'], ['ExamSessions', 'exams'], ['Exams', 'exam_template'],
    ['ExamSessions', 'class'], ['Classes', 'program'], ['Classes', 'class_enrollments'],
    ['ClassEnrollments', 'specialization_selection'], ['ClassEnrollmentSpecializations', 'specialization'],
  ]) check(models[name]?.associations[alias], `association ${name}.${alias}`);
  check(models.Modules.associations.specializations.through.model.options.timestamps === false,
    'specialization through-table timestamps');
  for (const [name, type] of [['credited_score', 'FLOAT'], ['credited_date_taken', 'DATE']]) {
    const attr = models.CmeCreditAwards.rawAttributes[name];
    check(attr?.field === name && attr.type.key === type && attr.allowNull === true, `snapshot ${name}`);
  }
  check(models.QuizScores.rawAttributes.module_id.references.key === 'id', 'internal quiz module FK');
  check(models.CmeCreditAwards.rawAttributes.module_id.references.key === 'id', 'internal award module FK');
  const visited = new Set();
  const visiting = new Set();
  const plan = [];
  function visit(model) {
    const table = model?.getTableName();
    check(model?.sequelize === connection && ALLOWED.includes(table), 'schema allowlist');
    if (visited.has(table)) return;
    check(!visiting.has(table), 'foreign-key dependency cycle');
    visiting.add(table);
    for (const attr of Object.values(model.rawAttributes)) {
      if (!attr.references) continue;
      const target = String(attr.references.model).toLowerCase();
      check(ALLOWED.includes(target), 'foreign-key target allowlist');
      check(registry.get(target)?.rawAttributes[attr.references.key], 'foreign-key target column');
      if (target !== table) visit(registry.get(target));
    }
    visiting.delete(table);
    visited.add(table);
    plan.push(model);
  }
  ALLOWED.forEach(table => visit(registry.get(table)));
  check(plan.length === 21, 'complete schema');
  return plan;
}
async function initialize(connection, models, manifest, verify) {
  const plan = buildPlan(connection, models);
  await verify();
  const [tables] = await connection.query(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = :schema',
    { replacements: { schema: manifest.database } });
  check(tables.length === 0, 'schema must be empty; no reset or retry');
  for (const model of plan) {
    try { await model.sync({ engine: 'InnoDB' }); }
    catch (error) {
      const operation = String(error.original?.sql || '').split(/\s+/).slice(0, 2).join(' ');
      throw new Error(`Transcript check failed: create ${model.getTableName()} (${error.original?.code || error.name}; ${operation})`);
    }
  }
  const tablesReport = await verifySchema(connection, plan, manifest.database);
  return { verified: true, tableCount: plan.length, tables: tablesReport,
    compatibility: 'current models only; no migration replay' };
}
module.exports = { ALLOWED, check, buildPlan, initialize };
