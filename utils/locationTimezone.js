const { IANAZone } = require('luxon');

function isValidLocationTimeZone(zone) {
  // Accept runtime-supported IANA identifiers, not offsets or abbreviations.
  // UTC is allowed explicitly; numeric Etc/GMT offset aliases are not.
  return typeof zone === 'string' && (zone === 'UTC' || zone.includes('/')) &&
    zone === zone.trim() && !/^Etc\/GMT[+-]\d+$/i.test(zone) && IANAZone.isValidZone(zone);
}

module.exports = { isValidLocationTimeZone };
