/**
 * Client IP normalisation.
 *
 * Express reports the raw socket address, which is why stored values look like
 * `::1` or `::ffff:203.0.113.9` rather than a plain IPv4 address:
 *
 *   - `::1`               IPv6 loopback - what localhost looks like
 *   - `::ffff:1.2.3.4`    an IPv4 address carried over an IPv6 socket
 *
 * Only the `::ffff:` wrapper is removed, which is lossless - the address either
 * side of it is the same IPv4 address, just written differently. No address is
 * substituted or invented: whatever the connection reports is what gets stored,
 * so `::1` stays `::1`.
 *
 * Getting the *real* client IP behind a reverse proxy additionally requires
 * `app.set('trust proxy', ...)`, which is configured in server.js. Without it
 * Express reports the proxy's own address for every request.
 */

/**
 * @param {string} raw - the address Express reported
 * @returns {string} a normalised address, or '' when nothing usable was given
 */
function normaliseIp(raw) {
  if (!raw || typeof raw !== 'string') return '';

  // X-Forwarded-For can be a comma-separated chain; the client is first.
  let ip = raw.split(',')[0].trim();
  if (!ip) return '';

  // IPv4-mapped IPv6, e.g. ::ffff:203.0.113.9
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }

  // '::1' is left exactly as reported. It is the IPv6 loopback - a genuine
  // address meaning "this machine" - and rewriting it would mean storing a
  // value the connection did not actually report.
  return ip;
}

/**
 * Read the normalised client IP off a request.
 * Prefers the value the request middleware already computed.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function getClientIp(req) {
  if (!req) return '';
  return normaliseIp(req.clientIp || req.ip || req.socket?.remoteAddress || '');
}

/**
 * Express middleware: normalises `req.ip` once per request so every existing
 * `req.ip` call site benefits without being edited, and exposes the same value
 * as `req.clientIp`.
 *
 * `req.ip` is a getter on the request prototype, so it is redefined per
 * request rather than assigned.
 */
function clientIpMiddleware(req, res, next) {
  const normalised = normaliseIp(req.ip || req.socket?.remoteAddress || '');
  req.clientIp = normalised;
  try {
    Object.defineProperty(req, 'ip', {
      get: () => normalised,
      configurable: true,
    });
  } catch (_) {
    // Older Express versions may not allow the redefinition; req.clientIp
    // still carries the normalised value.
  }
  next();
}

module.exports = { normaliseIp, getClientIp, clientIpMiddleware };
