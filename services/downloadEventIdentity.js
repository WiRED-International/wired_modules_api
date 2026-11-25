const { createHash } = require('crypto');
const { UniqueConstraintError } = require('sequelize');
const { Downloads } = require('../models');

const fields = ['module_id', 'package_id', 'user_id', 'latitude', 'longitude', 'country_id', 'country_code'];
// RFC UUID versions 1–8, standard variant; nil/max sentinel IDs are not events.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function countryCode(value) {
  return typeof value === 'string' ? value.toUpperCase() : value;
}

function coordinate(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return value;
  const text = String(value).trim();
  const match = /^([+-]?)(\d+\.?\d*|\.\d+)(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || !Number.isFinite(Number(text))) return value;
  if (Number(text) === 0) return '0.00000000';
  const [whole, fraction = ''] = match[2].split('.');
  const digits = BigInt((whole || '0') + fraction);
  const shift = 8 + Number(match[3] || 0) - fraction.length;
  let scaled;
  if (shift >= 0) scaled = digits * (10n ** BigInt(shift));
  else {
    const divisor = 10n ** BigInt(-shift);
    // MySQL exact DECIMAL assignment rounds halfway away from zero. Work on
    // decimal digits, avoiding binary toFixed/Math.round errors at ties.
    scaled = digits / divisor + (digits % divisor * 2n >= divisor ? 1n : 0n);
  }
  const fixed = scaled.toString().padStart(9, '0');
  return (match[1] === '-' && scaled !== 0n ? '-' : '') + fixed.slice(0, -8) + '.' + fixed.slice(-8);
}

function canonicalize(body) {
  return { ...body, country_code: countryCode(body.country_code),
    latitude: coordinate(body.latitude), longitude: coordinate(body.longitude) };
}

function identify(body) {
  if (body.event_id === undefined || body.event_id === null) return null;
  if (typeof body.event_id !== 'string' || !uuid.test(body.event_id)) {
    const error = new Error('event_id must be a valid UUID.');
    error.status = 400;
    throw error;
  }
  // Hash submitted event data, before country enrichment. Omitted/null optional
  // values are equivalent. Numeric strings and numbers compare equivalently;
  // preserve all other values so invalid data still takes the existing validator path.
  const canonical = canonicalize(body);
  const payload = fields.map(field => {
    const value = canonical[field];
    if (value == null) return null;
    if (field !== 'country_code' && (typeof value === 'number' ||
        (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value))) {
      return String(Number(value));
    }
    return value;
  });
  return { event_id: body.event_id.toLowerCase(),
    event_payload_hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
}

async function accepted(identity) {
  const previous = await Downloads.findOne({ where: { event_id: identity.event_id },
    // The fingerprint is internal and excluded from normal reporting reads.
    attributes: { include: ['event_payload_hash'] } });
  if (!previous) return null;
  if (previous.event_payload_hash !== identity.event_payload_hash) {
    const error = new Error('event_id was already used with different event data.');
    error.status = 409;
    throw error;
  }
  return previous;
}

async function insert(values, identity) {
  try { return await Downloads.create({ ...values, ...identity }); }
  catch (error) {
    if (!(error instanceof UniqueConstraintError)) throw error;
    // The database arbitrates races across processes. Read the winner only after
    // the losing autocommit INSERT fails; never suppress unrelated unique errors.
    const previous = await accepted(identity);
    if (!previous) throw error;
    return previous;
  }
}

function response(row) {
  const { event_payload_hash, ...publicRow } = row.toJSON();
  return publicRow;
}

module.exports = { identify, accepted, insert, response, canonicalize, countryCode };
