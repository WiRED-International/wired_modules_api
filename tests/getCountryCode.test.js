jest.mock('../services/geocodingService', () => ({ getSharedGeocodingService: jest.fn() }));
const { getSharedGeocodingService } = require('../services/geocodingService');
const getCountryCode = require('../utils/getCountryCode');
const resolveCountry = jest.fn();
beforeEach(() => { jest.resetAllMocks(); getSharedGeocodingService.mockReturnValue({ resolveCountry }); });
test('wrapper returns resolved country from shared service', async () => {
  resolveCountry.mockResolvedValue({ outcome: 'resolved', countryCode: 'KE' });
  expect(await getCountryCode(0, 0)).toBe('KE');
  expect(resolveCountry).toHaveBeenCalledWith({ latitude: 0, longitude: 0 });
});
test.each(['missing_coordinates', 'invalid_coordinates', 'missing_configuration', 'authorization_denied', 'quota_limited',
  'configuration_or_daily_limit', 'network_failure', 'timeout', 'temporary_upstream_failure', 'malformed_response',
  'no_usable_country', 'geographic_conflict', 'concurrency_limited', 'outbound_rate_limited', 'configuration_cooldown', 'quota_cooldown'])('wrapper returns null for %s', async outcome => {
  resolveCountry.mockResolvedValue({ outcome, countryCode: null }); expect(await getCountryCode(0, 0)).toBeNull();
});
test('unexpected programming error propagates', async () => {
  resolveCountry.mockRejectedValue(new Error('bug')); await expect(getCountryCode(0, 0)).rejects.toThrow('bug');
});
test('loading wrapper never loads seed modules', () => {
  expect(Object.keys(require.cache).some(file => /[\\/]seeds[\\/]/.test(file))).toBe(false);
});
