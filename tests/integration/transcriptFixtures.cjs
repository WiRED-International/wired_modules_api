'use strict';

const crypto = require('crypto');
const { ALLOWED, check } = require('./transcriptSchema.cjs');
async function provision(connection, m, manifest, verify) {
  await verify();
  return connection.transaction(async transaction => {
    await verify(transaction);
    const options = { transaction };
    for (const table of ALLOWED) {
      const [[row]] = await connection.query(`SELECT COUNT(*) AS n FROM \`${table}\``, options);
      check(Number(row.n) === 0, 'fixtures require empty tables');
    }
    for (const [id, name] of [[1, 'User'], [2, 'Admin'], [3, 'Super Admin']]) {
      await m.Roles.create({ id, name }, options);
    }
    const orgA = await m.Organizations.create({ name: 'SYNTHETIC Transcript A' }, options);
    const orgB = await m.Organizations.create({ name: 'SYNTHETIC Transcript B' }, options);
    const people = {};
    for (const [key, role, org] of [
      ['baseline', 1, orgA], ['variant', 1, orgA], ['peer', 1, orgB],
      ['admin', 2, orgA], ['otherAdmin', 2, orgA], ['superAdmin', 3, orgB],
    ]) {
      people[key] = await m.Users.create({ first_name: 'Synthetic', last_name: key,
        email: `transcript-${key.toLowerCase()}@example.invalid`,
        password: crypto.randomBytes(32).toString('hex'), role_id: role,
        organization_id: org.id, cme_year: 2026, cme_credits: 0 }, options);
    }
    await m.AdminPermissions.create({ admin_id: people.admin.id, organization_id: orgA.id }, options);
    await m.AdminPermissions.create({ admin_id: people.otherAdmin.id, organization_id: orgB.id }, options);
    const program = await m.Programs.create({ name: 'SYNTHETIC Transcript Program', training_type: 'basic' }, options);
    const specialization = await m.Specializations.create({ name: 'SYNTHETIC Transcript Specialization' }, options);
    const modules = [];
    for (let i = 0; i < 12; i++) {
      const module = await m.Modules.create({ name: `SYNTHETIC Transcript Module ${i + 1}`,
        module_id: `external-transcript-${1001 + i}`, credit_type: i === 2 || i === 11 ? 'none' : 'cme',
        is_archived: i === 1, cme_credits: i === 11 ? null : 5 }, options);
      modules.push(module);
      await module.addProgram(program, options);
      if (i === 0) await module.addSpecialization(specialization, options);
    }
    const snapshotDate = new Date('2026-02-01T12:00:00Z');
    async function ledger(user, index, year, credits) {
      return m.CmeCreditAwards.create({ user_id: user.id, module_id: modules[index].id,
        year, credits_awarded: credits,
        awarded_at: new Date(`${year}-03-01T12:00:00Z`),
        credited_score: credits > 0 ? 85 : null,
        credited_date_taken: credits > 0 ? snapshotDate : null }, options);
    }
    for (const key of ['baseline', 'variant']) {
      await m.CmeCreditBalances.create({ user_id: people[key].id, year: 2025, opening_credits: 50 }, options);
      for (let i = 0; i < 10; i++) {
        if (key === 'variant' && i === 7) continue; // Positive award has no completion.
        await m.QuizScores.create({ user_id: people[key].id, module_id: modules[i].id,
          score: key === 'variant' && i === 0 ? 25 : 95,
          date_taken: new Date(key === 'variant' && i === 0
            ? '2027-06-01T12:00:00Z' : '2026-06-01T12:00:00Z') }, options);
      }
      for (let i = 0; i < 8; i++) await ledger(people[key], i, 2026, 5);
      for (let i = 8; i < 10; i++) await ledger(people[key], i, 2025, 0);
    }
    await m.QuizScores.create({ user_id: people.variant.id, module_id: modules[11].id,
      score: 91, date_taken: new Date('2026-07-01T12:00:00Z') }, options);
    await m.QuizScores.create({ user_id: people.peer.id, module_id: modules[0].id,
      score: 88, date_taken: new Date('2026-08-01T12:00:00Z') }, options);
    await ledger(people.peer, 0, 2026, 9);
    const course = await m.Classes.create({ name: 'SYNTHETIC Transcript Class',
      organization_id: orgA.id, program_id: program.id,
      start_date: '2026-01-01', end_date: '2026-12-31' }, options);
    const enrollment = await m.ClassEnrollments.create({ user_id: people.variant.id, class_id: course.id }, options);
    await m.ClassEnrollmentSpecializations.create({ class_enrollment_id: enrollment.id,
      specialization_id: specialization.id }, options);
    const template = await m.ExamTemplates.create({ title: 'SYNTHETIC Transcript Template', program: 'ACT' }, options);
    const exam = await m.Exams.create({ title: 'SYNTHETIC Transcript Exam', exam_template_id: template.id,
      available_from: new Date('2026-01-01T00:00:00Z'), available_until: new Date('2026-12-31T00:00:00Z'),
      duration_minutes: 60, time_zone: 'UTC' }, options);
    for (const classId of [course.id, null]) await m.ExamSessions.create({ user_id: people.variant.id,
      exam_id: exam.id, class_id: classId, attempt_number: classId ? 1 : 2,
      score: 90, submitted_at: new Date('2026-09-01T12:00:00Z') }, options);
    const counts = {};
    for (const table of ALLOWED) {
      const [[row]] = await connection.query(`SELECT COUNT(*) AS n FROM \`${table}\``, options);
      counts[table] = Number(row.n);
    }
    check(counts.cme_credit_awards === 21 && counts.quiz_scores === 21 && counts.exam_sessions === 2,
      'synthetic fixture counts');
    return { database: manifest.database, people: Object.fromEntries(Object.entries(people)
      .map(([key, user]) => [key, { id: user.id, roleId: user.role_id }])),
    modules: modules.map(module => ({ id: module.id, displayId: module.module_id, title: module.name })),
    program: program.name, specialization: specialization.name, counts };
  });
}
module.exports = { provision };
