'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    // No template FK: ordinary template deletion must remain unchanged, and a
    // retry must never recreate a deleted import under an already-used key.
    await queryInterface.createTable('exam_template_imports', {
      user_id: { type: Sequelize.INTEGER, allowNull: false, primaryKey: true },
      idempotency_key: { type: Sequelize.STRING(36), allowNull: false, primaryKey: true },
      payload_hash: { type: Sequelize.STRING(64), allowNull: false },
      response: { type: Sequelize.JSON, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, { engine: 'InnoDB' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('exam_template_imports');
  },
};
