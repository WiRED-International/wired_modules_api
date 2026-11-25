'use strict';

module.exports = {
  async up(queryInterface) {
    const [duplicates] = await queryInterface.sequelize.query(
      'SELECT TRIM(`module_id`) AS module_id, COUNT(*) AS total FROM `modules` ' +
      "WHERE `module_id` IS NOT NULL AND TRIM(`module_id`) <> '' " +
      'GROUP BY TRIM(`module_id`) HAVING COUNT(*) > 1'
    );
    if (duplicates.length) throw new Error('Duplicate external module IDs must be resolved before adding the unique index. No modules have been changed.');
    // Keep multiple legacy records without an external ID; MySQL allows multiple NULLs.
    await queryInterface.sequelize.query("UPDATE `modules` SET `module_id` = NULLIF(TRIM(`module_id`), '') WHERE `module_id` IS NOT NULL");
    await queryInterface.addIndex('modules', ['module_id'], { unique: true, name: 'modules_external_module_id_unique' });
  },
  async down(queryInterface) {
    await queryInterface.removeIndex('modules', 'modules_external_module_id_unique');
  },
};
