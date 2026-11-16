const { isValidLocationTimeZone } = require('../utils/locationTimezone');

// Construct a Sequelize model without opening a database connection.
jest.mock('../config/connection', () => {
  const { Sequelize } = require('sequelize');
  return new Sequelize('timezone_validation_test', 'unused', 'unused', { dialect: 'mysql', logging: false });
});
const Locations = require('../models/userModels/locations');
function location(time_zone) {
  return Locations.build({
    name: 'Example', country_id: 1, location_type: 'city', time_zone,
    createdAt: new Date(), updatedAt: new Date(),
  });
}

describe('Explicit location timezone validation (no database)', () => {
  test.each(['Africa/Nairobi', 'America/Chicago', 'Asia/Yerevan', 'UTC', 'Etc/UTC',
    'America/Argentina/Buenos_Aires', 'Asia/Kathmandu'])(
    'accepts IANA identifier %s in the utility and model', async zone => {
      expect(isValidLocationTimeZone(zone)).toBe(true);
      await expect(location(zone).validate()).resolves.toBeInstanceOf(Locations);
    }
  );

  test.each(['Invalid/Zone', 'UTC+3', '+03:00', '-0800', 'Etc/GMT+3', 'Etc/GMT-8',
    'EST', '', 123, {}, ' Africa/Nairobi '])(
    'rejects invalid, offset, or abbreviation value %p', async zone => {
      expect(isValidLocationTimeZone(zone)).toBe(false);
      await expect(location(zone).validate()).rejects.toThrow();
    }
  );

  test('the model permits legacy null values and defines no timezone default', async () => {
    await expect(location(null).validate()).resolves.toBeInstanceOf(Locations);
    expect(Locations.rawAttributes.time_zone.allowNull).toBe(true);
    expect(Locations.rawAttributes.time_zone.defaultValue).toBeUndefined();
  });

  test('migration adds only a nullable column, without default or backfill', async () => {
    const migration = require('../migrations/20261115000000-add-time-zone-to-locations');
    const queryInterface = { addColumn: jest.fn(), removeColumn: jest.fn() };
    await migration.up(queryInterface, { STRING: 'STRING' });
    expect(queryInterface.addColumn).toHaveBeenCalledTimes(1);
    expect(queryInterface.addColumn).toHaveBeenCalledWith('locations', 'time_zone', { type: 'STRING', allowNull: true });
    await migration.down(queryInterface);
    expect(queryInterface.removeColumn).toHaveBeenCalledWith('locations', 'time_zone');
  });
});
