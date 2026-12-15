// Do not cross-fallback between dedicated consumers. Explicitly present but
// unusable replacements disable that consumer rather than silently using legacy.
function selectKey(environment, replacement) {
  const value = Object.hasOwn(environment, replacement) ? environment[replacement] : environment.GOOGLE_API_KEY;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function selectBrowserKey(environment = process.env) {
  return selectKey(environment, 'GOOGLE_MAPS_BROWSER_API_KEY');
}

function selectGeocodingKey(environment = process.env) {
  return selectKey(environment, 'GOOGLE_GEOCODING_API_KEY');
}

module.exports = { selectBrowserKey, selectGeocodingKey };
