// Route parameter validation.
//
// Without this, `/api/sites/abc` turned Number('abc') into NaN, handed NaN to
// Postgres as an integer, and the driver error surfaced as a 500. A typo in a
// URL is a client mistake, not a server failure, and it should not fill the
// logs with database errors either.

const numericParam = (label) => (req, res, next, val) => {
  if (!/^\d{1,10}$/.test(String(val))) {
    return res.status(400).json({ error: `"${val}" is not a valid ${label}.` });
  }
  return next();
};

/** Register validators for the numeric params a router uses. */
function guardIds(router) {
  router.param('id', numericParam('id'));
  router.param('stopId', numericParam('stop id'));
  return router;
}

module.exports = { numericParam, guardIds };
