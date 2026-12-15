'use strict';
const ALLOWED = Object.freeze(['roles', 'countries', 'cities', 'organizations', 'users', 'modules', 'packages', 'downloads']);
function check(condition, label) { if (!condition) throw new Error(`Download check failed: ${label}`); }
async function verifySchema(db, plan, schema) {
  const qi = db.getQueryInterface();
  const [inventory] = await db.query('SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=:schema', { replacements: { schema } });
  check(inventory.length === plan.length && inventory.every(row => row.engine === 'InnoDB' && ALLOWED.includes(row.name)), 'exact InnoDB table inventory');
  const types = { INTEGER: /^INT(?:EGER)?(?:\(\d+\))?$/i, STRING: /^VARCHAR\(\d+\)$/i, TEXT: /^TEXT$/i,
    BOOLEAN: /^TINYINT\(1\)$/i, DATE: /^DATETIME(?:\(\d+\))?$/i, DATEONLY: /^DATE$/i,
    ENUM: /^ENUM\(/i, FLOAT: /^FLOAT(?:\(.*\))?$/i, JSON: /^JSON$/i, DECIMAL: /^DECIMAL\(\d+,\d+\)$/i };
  for (const model of plan) {
    const table = model.getTableName(), attributes = Object.entries(model.rawAttributes), columns = await qi.describeTable(table);
    check(Object.keys(columns).length === attributes.length, 'complete model column inventory');
    for (const [name, attr] of attributes) {
      const column = columns[attr.field || name];
      check(column && types[attr.type.key]?.test(column.type), `model column type ${table}.${name} (${attr.type.key}/${column?.type})`);
      check(column.allowNull === (!attr.primaryKey && attr.allowNull !== false) && Boolean(column.primaryKey) === Boolean(attr.primaryKey), 'column nullability and primary key');
      if (['STRING', 'DECIMAL'].includes(attr.type.key)) check(column.type.toUpperCase() === attr.type.toSql().toUpperCase(), 'exact string/decimal type');
      if (attr.type.key === 'ENUM') check(column.type === `ENUM(${attr.type.values.map(value => db.escape(value)).join(',')})`, 'exact enum values');
    }
    const keys = await qi.getForeignKeyReferencesForTable(table), expected = attributes.filter(([, attr]) => attr.references);
    check(keys.length === expected.length && expected.every(([name, attr]) => keys.some(key => key.columnName === (attr.field || name) && key.referencedTableSchema === schema && key.referencedTableName.toLowerCase() === String(attr.references.model).toLowerCase() && key.referencedColumnName === attr.references.key)), 'exact model FK definitions');
    const indexes = await qi.showIndex(table);
    for (const index of [...model.options.indexes, ...Object.values(model.uniqueKeys || {}).map(key => ({ ...key, unique: true }))]) {
      const fields = index.fields.map(field => typeof field === 'string' ? model.rawAttributes[field]?.field || field : field.attribute || field.name);
      check(indexes.some(actual => Boolean(actual.unique) === Boolean(index.unique) && actual.fields.length === fields.length && actual.fields.every((field, i) => field.attribute === fields[i])), 'model indexes');
    }
    const [[count]] = await db.query(`SELECT COUNT(*) AS n FROM ${qi.queryGenerator.quoteTable(table)}`);
    check(Number(count.n) === 0, 'empty initialized table');
  }
}
async function initialize(db, models, manifest, verify) {
  const registry = new Map(Object.values(db.models).map(model => [String(model.getTableName()).toLowerCase(), model]));
  const plan = [], visited = new Set();
  function visit(table) {
    if (visited.has(table)) return;
    const model = registry.get(table);
    check(model?.sequelize === db && ALLOWED.includes(table), 'allowlisted model');
    visited.add(table);
    for (const attr of Object.values(model.rawAttributes)) {
      if (!attr.references) continue;
      const target = String(attr.references.model).toLowerCase();
      check(ALLOWED.includes(target), 'FK closure');
      if (target !== table) visit(target);
    }
    plan.push(model);
  }
  visit('downloads'); check(plan.length === ALLOWED.length, 'complete eight-table closure');
  await verify();
  const [tables] = await db.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=:schema', { replacements: { schema: manifest.database } });
  check(tables.length === 0, 'empty schema required');
  for (const model of plan) await model.sync({ engine: 'InnoDB' });
  await verifySchema(db, plan, manifest.database);
  const [columns] = await db.query('SHOW COLUMNS FROM downloads');
  const column = name => columns.find(item => item.Field === name);
  check(column('latitude').Type === 'decimal(10,8)' && column('longitude').Type === 'decimal(11,8)', 'exact coordinate types');
  for (const name of ['latitude', 'longitude', 'country_code', 'country_id', 'event_id', 'event_payload_hash']) check(column(name).Null === 'YES', 'nullable geography and identity');
  const [indexes] = await db.query('SHOW INDEX FROM downloads');
  const unique = indexes.filter(index => index.Key_name === 'downloads_event_id_unique');
  check(unique.length === 1 && unique[0].Non_unique === 0 && unique[0].Column_name === 'event_id', 'event unique index');
  const [foreignKeys] = await db.query(`SELECT COLUMN_NAME, REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA=:schema AND TABLE_NAME='downloads' AND REFERENCED_TABLE_NAME IS NOT NULL`, { replacements: { schema: manifest.database } });
  check(foreignKeys.length === 4 && ['module_id', 'package_id', 'user_id', 'country_id'].every(name => foreignKeys.some(key => key.COLUMN_NAME === name)), 'four actual download foreign keys');
  return { verified: true, tableCount: plan.length, uniqueEventIndex: true, nullableGeography: true, coordinateTypes: true,
    compatibility: 'actual current models and associations; migration history not replayed' };
}
module.exports = { check, initialize, ALLOWED };
