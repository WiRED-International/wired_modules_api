const { ConnectionError, DatabaseError, TimeoutError } = require('sequelize');
const { getSharedGeocodingService } = require('./geocodingService');
const { getDefaultTelemetry } = require('./geocodingTelemetry');

const transientDatabaseCodes = new Set(['ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK', 'ER_SERVER_SHUTDOWN',
  'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ETIMEDOUT']);
function isOperationalLookupFailure(error) {
  return error instanceof ConnectionError || error instanceof TimeoutError ||
    (error instanceof DatabaseError && transientDatabaseCodes.has(error.parent?.code));
}

function createDownloadCountryAttribution({ countries, geocodingService, telemetry = {} }) {
  const recordReference = outcome => { try { telemetry.recordReference?.(outcome); } catch { /* best effort */ } };
  async function attributeDownloadCountry(submitted, { eventIdRequest = false } = {}) {
    let { latitude, longitude, country_id, country_code } = submitted;
    let geocoding = null, referenceOutcome = 'not_needed', source = country_code ? 'client' : 'none';
    if ([latitude, longitude, country_id, country_code].every(value => value == null)) {
      return { geography: { latitude: null, longitude: null, country_id: null, country_code: null },
        source, geocoding, referenceOutcome };
    }
    if (!country_code) {
      geocoding = await geocodingService.resolveCountry({ latitude, longitude });
      country_code = geocoding.outcome === 'resolved' ? geocoding.countryCode : null;
      if (country_code) source = 'google';
    }
    // The route has already canonicalized event-ID input. Preserve legacy input.
    if (eventIdRequest && typeof country_code === 'string') country_code = country_code.toUpperCase();
    if (!country_id) {
      country_id = null;
      if (country_code) {
        let country;
        try { country = await countries.findOne({ where: { code: country_code } }); }
        catch (error) {
          if (!isOperationalLookupFailure(error)) throw error;
          referenceOutcome = 'country_reference_lookup_failure';
          recordReference(referenceOutcome);
        }
        if (referenceOutcome !== 'country_reference_lookup_failure') {
          if (country) { country_id = country.id; referenceOutcome = 'resolved'; }
          else { referenceOutcome = 'missing_country_reference'; recordReference(referenceOutcome); }
        }
      }
    }
    // Geography is persistence data. Diagnostics contain only structured service
    // outcomes; never attach submitted payloads, SQL, or exception objects.
    return { geography: { latitude, longitude, country_code, country_id }, source, geocoding, referenceOutcome };
  }
  return { attributeDownloadCountry };
}

let sharedAttribution;
function attributeDownloadCountry(submitted, options) {
  if (!sharedAttribution) sharedAttribution = createDownloadCountryAttribution({
    countries: require('../models').Countries, geocodingService: getSharedGeocodingService(), telemetry: getDefaultTelemetry(),
  });
  return sharedAttribution.attributeDownloadCountry(submitted, options);
}
module.exports = { attributeDownloadCountry, createDownloadCountryAttribution, isOperationalLookupFailure };
