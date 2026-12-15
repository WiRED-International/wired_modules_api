const { Router } = require('express');
const isSuperAdmin = require('../../middleware/isSuperAdmin');
const auth = require('../../middleware/auth');
const { selectBrowserKey } = require('../../config/googleApiKeys');

function createGoogleAPIKeyRouter({ environment } = {}) {
    const router = Router();
    router.get('/', auth, isSuperAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const googleAPIKey = selectBrowserKey(environment);
            if (googleAPIKey) return res.status(200).json({ googleAPIKey });
        } catch {
            try { console.error({ component: 'browser_maps_configuration', event: 'configuration_failure' }); } catch { /* best effort */ }
        }
        return res.status(500).json({ message: 'Map configuration is unavailable.' });
    });
    return router;
}

module.exports = createGoogleAPIKeyRouter();
module.exports.createGoogleAPIKeyRouter = createGoogleAPIKeyRouter;
