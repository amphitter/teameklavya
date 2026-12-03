'use strict';

/**
 * Origin allowlist shared by CORS and Socket.IO.
 *
 * FRONTEND_URL may hold several comma-separated origins. Each one is
 * normalised (trailing slashes stripped, must be http/https) and then paired
 * with its `www.` counterpart, so configuring either form of a host is enough:
 *
 *   FRONTEND_URL=https://eventhub.ayanam.in
 *     → https://eventhub.ayanam.in
 *     → https://www.eventhub.ayanam.in
 *
 * This used to be hard-coded to a single domain (teameklavya.xyz). A domain
 * migration therefore dropped the www origin from the allowlist with no code
 * change to blame, and every request from it failed CORS. Only the `www.`
 * label is ever added or removed — no other subdomain is ever trusted.
 *
 * Kept in its own module (instead of inline in server.js) so it can be unit
 * tested without booting the HTTP server.
 */

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function normalizeOrigin(o) {
  if (!o) return null;
  const s = String(o).trim().replace(/\/+$/, '');
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) return null;
  return s;
}

function expandOrigins(origins, { includeDev = process.env.NODE_ENV !== 'production' } = {}) {
  const set = new Set();

  for (const raw of origins || []) {
    const norm = normalizeOrigin(raw);
    if (!norm) continue;
    set.add(norm);

    let url;
    try {
      url = new URL(norm);
    } catch {
      continue;
    }

    const host = url.hostname;
    const port = url.port ? `:${url.port}` : '';

    // IP literals and single-label hosts (localhost) have no www counterpart.
    if (IPV4.test(host) || !host.includes('.')) continue;

    if (host.startsWith('www.')) {
      set.add(`${url.protocol}//${host.slice(4)}${port}`);
    } else {
      set.add(`${url.protocol}//www.${host}${port}`);
    }
  }

  if (includeDev) {
    set.add('http://localhost:3000');
    set.add('http://localhost:3100');
    set.add('http://127.0.0.1:3000');
  }

  return Array.from(set);
}

module.exports = { normalizeOrigin, expandOrigins };
