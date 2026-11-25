'use strict';

const existingTypes = ['general', 'basic_qualifying', 'act_final', 'specialization_final'];

module.exports = {
  async up(queryInterface, Sequelize) {
    // Append the value so existing classifications and MySQL ENUM indexes remain intact.
    await queryInterface.changeColumn('exam_templates', 'exam_type', {
      type: Sequelize.ENUM(...existingTypes, 'practice'),
      allowNull: true,
      defaultValue: null,
    });
  },

  async down(queryInterface, Sequelize) {
    const rows = await queryInterface.sequelize.query(
      "SELECT COUNT(*) AS count FROM exam_templates WHERE exam_type = 'practice'",
      { type: Sequelize.QueryTypes.SELECT }
    );
    if (Number(rows[0].count) > 0) {
      throw new Error('Cannot remove practice exam type while practice templates exist. Preserve or explicitly reclassify them before rollback.');
    }
    await queryInterface.changeColumn('exam_templates', 'exam_type', {
      type: Sequelize.ENUM(...existingTypes),
      allowNull: true,
      defaultValue: null,
    });
  },
};
