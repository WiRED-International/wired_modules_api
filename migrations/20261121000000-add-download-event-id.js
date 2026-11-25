'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    // One ALTER: MySQL DDL is not transactionally rolled back. An inline unique
    // constraint avoids a partially deployed column/index pair.
    await queryInterface.sequelize.query(
      'ALTER TABLE `downloads` ' +
      'ADD COLUMN `event_id` VARCHAR(36) NULL, ' +
      'ADD COLUMN `event_payload_hash` VARCHAR(64) NULL, ' +
      'ADD UNIQUE INDEX `downloads_event_id_unique` (`event_id`)'
    );
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(
      'ALTER TABLE `downloads` DROP INDEX `downloads_event_id_unique`, ' +
      'DROP COLUMN `event_payload_hash`, DROP COLUMN `event_id`'
    );
  },
};
