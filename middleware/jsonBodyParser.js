const express = require('express');
const defaultJson = express.json();
const importJson = express.json({ limit: '2mb' });

// Preserve the existing global JSON limit everywhere except this exact route.
// Reviewed imports are parsed after auth, allowing bounded larger question sets.
function jsonBodyParser(req, res, next) {
  if (req.method === 'POST' && /^\/api\/admin\/exams\/templates\/import\/save\/?$/i.test(req.path)) return next();
  return defaultJson(req, res, next);
}

function parseTemplateImportJson(req, res, next) {
  res.set('Cache-Control', 'no-store');
  importJson(req, res, error => {
    if (!error) return next();
    const oversized = error.type === 'entity.too.large';
    return res.status(oversized ? 413 : 400).json({
      code: oversized ? 'TEMPLATE_IMPORT_TOO_LARGE' : 'INVALID_TEMPLATE_IMPORT',
      message: oversized ? 'Reviewed imports must not exceed 2 MiB.' : 'Invalid JSON import payload.',
    });
  });
}

module.exports = jsonBodyParser;
module.exports.parseTemplateImportJson = parseTemplateImportJson;
