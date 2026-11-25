// Match the email lookup convention used by password recovery.
module.exports = function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
};
