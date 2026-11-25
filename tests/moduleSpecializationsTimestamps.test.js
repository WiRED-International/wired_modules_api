jest.mock('../config/connection', () => {
  const Sequelize = require('sequelize');
  const db = new Sequelize('unused', 'unused', 'unused', {
    dialect: 'mysql', logging: false,
  });
  // Generate real Sequelize SQL, but never allow execution against a database.
  db.query = jest.fn().mockResolvedValue([]);
  return db;
});

const db = require('../config/connection');
const { Modules, Specializations } = require('../models');
const fetchModuleList = require('../services/modules/fetchModuleList');

beforeEach(() => db.query.mockClear());
afterAll(() => db.close());

function sql() {
  return db.query.mock.calls.map(([query]) =>
    typeof query === 'string' ? query : query.query).join('\n');
}

test.each([[[]], [[7]]])('setSpecializations(%j) reads timestamp-free links', async ids => {
  const module = Modules.build({ id: 123 }, { isNewRecord: false });
  await module.setSpecializations(ids);
  expect(sql()).toContain('FROM `module_specializations`');
  expect(sql()).not.toMatch(/created_at|updated_at/);
  if (ids.length) {
    expect(sql()).toContain('INSERT INTO `module_specializations`');
  }
});

test('both directions share the timestamp-free table and preserve association keys', async () => {
  const forward = Modules.associations.specializations;
  const reverse = Specializations.associations.modules;
  expect(forward.through.model).toBe(reverse.through.model);
  expect(forward.through.model.tableName).toBe('module_specializations');
  expect(forward.through.model.options.timestamps).toBe(false);
  expect(forward.foreignKey).toBe('module_id');
  expect(forward.otherKey).toBe('specialization_id');
  expect(reverse.foreignKey).toBe('specialization_id');
  expect(reverse.otherKey).toBe('module_id');
  await Specializations.build({ id: 7 }, { isNewRecord: false }).setModules([]);
  expect(sql()).toContain('FROM `module_specializations`');
  expect(sql()).not.toMatch(/created_at|updated_at/);
});

test('clearing specializations still removes existing links', async () => {
  db.query.mockResolvedValueOnce([{ module_id: 123, specialization_id: 7 }]);
  await Modules.build({ id: 123 }, { isNewRecord: false }).setSpecializations([]);
  expect(sql()).toContain('DELETE FROM `module_specializations`');
  expect(sql()).not.toMatch(/created_at|updated_at/);
});

test('metadata save keeps its transaction and accepts an empty specialization list', async () => {
  const express = require('express');
  const request = require('supertest');
  const jwt = require('jsonwebtoken');
  const ROLES = require('../utils/roles');
  const module = Modules.build({ id: 123 }, { isNewRecord: false });
  const transaction = new (class MockTransaction {})();
  const find = jest.spyOn(Modules, 'findByPk').mockResolvedValue(module);
  const update = jest.spyOn(module, 'update').mockResolvedValue(module);
  const transact = jest.spyOn(db, 'transaction').mockImplementation(callback => callback(transaction));
  const app = express();
  app.use(express.json());
  app.use('/modules', require('../controllers/api/moduleRoutes/modulesRoutes'));
  try {
    const result = await request(app).put('/modules/123')
      .set('Authorization', `Bearer ${jwt.sign({ roleId: ROLES.SUPER_ADMIN }, process.env.SECRET)}`)
      .send({ version: '2.0', content_updated_at: '2026-11-21', specialization_ids: [] });
    expect(result.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      { version: '2.0', content_updated_at: '2026-11-21' }, { transaction });
    expect(db.query.mock.calls[0][1].transaction).toBe(transaction);
    expect(sql()).toContain('FROM `module_specializations`');
    expect(sql()).not.toMatch(/created_at|updated_at/);
  } finally {
    find.mockRestore();
    update.mockRestore();
    transact.mockRestore();
  }
});

test.each(['forward', 'reverse', 'include', 'list'])('%s reads omit link timestamps', async operation => {
  if (operation === 'forward') {
    await Modules.build({ id: 123 }, { isNewRecord: false }).getSpecializations();
  } else if (operation === 'reverse') {
    await Specializations.build({ id: 7 }, { isNewRecord: false }).getModules();
  } else if (operation === 'include') {
    await Modules.findAll({ include: [{ model: Specializations, as: 'specializations' }] });
  } else {
    await fetchModuleList({ includeArchived: true });
  }
  expect(sql()).toContain('`module_specializations`');
  // Entity timestamps remain valid; only the link table lacks timestamps.
  expect(sql()).not.toMatch(/`[^`]*module_specializations`\.`(?:created_at|updated_at)`/);
});

test('unrelated timestamped relationships and entities retain their configuration', () => {
  for (const name of ['programs', 'keywords', 'letters', 'subCategories']) {
    expect(Modules.associations[name].through.model.options.timestamps).toBe(true);
  }
  expect(Modules.options.timestamps).toBe(false);
  expect(Specializations.options.timestamps).toBe(true);
});
