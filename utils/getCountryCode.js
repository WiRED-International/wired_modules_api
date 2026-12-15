const { getSharedGeocodingService } = require('../services/geocodingService');

module.exports = async function getCountryCode(latitude, longitude) {
    const result = await getSharedGeocodingService().resolveCountry({ latitude, longitude });
    return result.outcome === 'resolved' ? result.countryCode : null;
};
