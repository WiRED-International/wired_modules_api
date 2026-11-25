const router = require('express').Router();
const { Op, fn, col, literal } = require('sequelize');
const { Downloads, Modules, Packages, Countries } = require('../../../models');
const auth = require('../../../middleware/auth');
const isSuperAdmin = require('../../../middleware/isSuperAdmin');

router.use(auth, isSuperAdmin);

function invalid(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function integer(value, name, maximum = 2147483647) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) ||
      !Number.isSafeInteger(Number(value)) || Number(value) > maximum) {
    throw invalid(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return Number(value);
}

function dateBoundary(value, name, end) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw invalid(`${name} must be a UTC calendar date (YYYY-MM-DD).`);
  }
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, 10) !== value) {
    throw invalid(`${name} must be a valid UTC calendar date.`);
  }
  return milliseconds / 1000 + (end ? 86400 : 0);
}

function filters(query) {
  const where = {};
  for (const name of ['module_id', 'package_id', 'country_id']) {
    if (query[name] !== undefined) where[name] = integer(query[name], name);
  }
  if (query.country_code !== undefined) {
    if (typeof query.country_code !== 'string' || !/^[A-Za-z]{2}$/.test(query.country_code)) {
      throw invalid('country_code must contain two letters.');
    }
    where.country_code = query.country_code.toUpperCase();
  }
  const start = query.start_date === undefined ? null : dateBoundary(query.start_date, 'start_date', false);
  const end = query.end_date === undefined ? null : dateBoundary(query.end_date, 'end_date', true);
  if (start !== null && end !== null && start >= end) throw invalid('start_date must not be after end_date.');
  if (start !== null || end !== null) {
    where.download_date = {};
    if (start !== null) where.download_date[Op.gte] = start;
    if (end !== null) where.download_date[Op.lt] = end;
  }
  return { where, period: { timezone: 'UTC', start_inclusive: start, end_exclusive: end } };
}

const include = () => [
  { model: Modules, as: 'module', attributes: ['id', 'name'], required: false },
  { model: Packages, as: 'package', attributes: ['id', 'name'], required: false },
  { model: Countries, as: 'country', attributes: ['id', 'code', 'name'], required: false },
];
const type = row => row.module_id != null ? (row.package_id != null ? 'module_and_package' : 'module') :
  row.package_id != null ? 'package' : 'unattributed';
const direction = query => {
  if (query.sort_dir === undefined) return 'ASC';
  if (typeof query.sort_dir !== 'string' || !/^(asc|desc)$/i.test(query.sort_dir)) throw invalid('sort_dir must be ASC or DESC.');
  return query.sort_dir.toUpperCase();
};
function handler(operation) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { return res.json(await operation(req.query)); }
    catch (error) {
      return res.status(error.status === 400 ? 400 : 500).json({
        message: error.status === 400 ? error.message : 'Unable to load download report.',
      });
    }
  };
}

router.get('/summary', handler(async query => {
  const { where, period } = filters(query);
  const sorts = { count: 'reported_download_events', country: 'country.name', module: 'module.name', package: 'package.name' };
  const sort = query.sort_by === undefined ? 'count' : query.sort_by;
  if (typeof sort !== 'string' || !Object.hasOwn(sorts, sort)) throw invalid('Unsupported summary sort_by.');
  const order = [[col(sorts[sort]), direction(query)],
    ['country_id', 'ASC'], ['country_code', 'ASC'], ['module_id', 'ASC'], ['package_id', 'ASC']];
  // Each event contributes to exactly one (country, module, package) tuple.
  // Rows with both resource IDs remain a distinct bucket, never two events.
  const rows = await Downloads.findAll({
    where, attributes: ['country_id', 'country_code', 'module_id', 'package_id',
      [fn('COUNT', col('Downloads.id')), 'reported_download_events'],
      [fn('SUM', literal('CASE WHEN Downloads.latitude IS NULL OR Downloads.longitude IS NULL THEN 1 ELSE 0 END')), 'missing_coordinates']],
    include: include(),
    group: ['Downloads.country_id', 'Downloads.country_code', 'Downloads.module_id', 'Downloads.package_id',
      'country.id', 'country.code', 'country.name', 'module.id', 'module.name', 'package.id', 'package.name'],
    order, raw: true,
  });
  let total = 0, unknownCountry = 0, missingCoordinates = 0;
  const groups = rows.map(row => {
    const count = Number(row.reported_download_events);
    total += count;
    if (row['country.id'] == null) unknownCountry += count;
    missingCoordinates += Number(row.missing_coordinates);
    return {
      event_type: type(row),
      country: { id: row.country_id, code: row['country.code'] ?? row.country_code, name: row['country.name'] ?? null,
        resolved: row['country.id'] != null },
      module: row.module_id == null ? null : { id: row.module_id, title: row['module.name'] ?? null },
      package: row.package_id == null ? null : { id: row.package_id, title: row['package.name'] ?? null },
      reported_download_events: count,
    };
  });
  return { metric: 'reported_download_events', period, total_records: total,
    unknown_country_events: unknownCountry, missing_coordinate_events: missingCoordinates, groups };
}));

router.get('/events', handler(async query => {
  const { where, period } = filters(query);
  const page = query.page === undefined ? 1 : integer(query.page, 'page', Number.MAX_SAFE_INTEGER);
  const pageSize = query.page_size === undefined ? 25 : integer(query.page_size, 'page_size', 100);
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw invalid('Pagination offset is too large.');
  const sorts = ['id', 'download_date', 'module_id', 'package_id', 'country_id'];
  const sort = query.sort_by === undefined ? 'download_date' : query.sort_by;
  if (typeof sort !== 'string' || !sorts.includes(sort)) throw invalid('Unsupported events sort_by.');
  const order = [[sort, direction(query)]];
  if (sort !== 'id') order.push(['id', 'ASC']);
  const { count, rows } = await Downloads.findAndCountAll({
    where, attributes: ['id', 'download_date', 'module_id', 'package_id', 'country_id', 'country_code'],
    include: include(), order, limit: pageSize, offset,
  });
  return { metric: 'reported_download_events', period, total_records: count,
    page, page_size: pageSize, total_pages: Math.ceil(count / pageSize),
    records: rows.map(instance => {
      const row = instance.get({ plain: true });
      return { id: row.id, download_date: row.download_date, event_type: type(row),
        country: { id: row.country_id, code: row.country?.code ?? row.country_code,
          name: row.country?.name ?? null, resolved: row.country != null },
        module: row.module_id == null ? null : { id: row.module_id, title: row.module?.name ?? null },
        package: row.package_id == null ? null : { id: row.package_id, title: row.package?.name ?? null } };
    }) };
}));

module.exports = router;
