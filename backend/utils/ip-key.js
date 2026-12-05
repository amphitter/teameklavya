/**
 * One definition of "which network is this address in?".
 *
 * Every key that is derived from a client address — HTTP rate limits, socket
 * caps, abuse counters, IP restrictions — goes through here. Before, each
 * caller did its own thing: the HTTP limiters canonicalised IPv6, the socket
 * caps and the abuse counters did not, so a client with an IPv6 prefix could
 * rotate through billions of addresses inside one /64 and get a fresh budget
 * for each of them wherever the canonical form was missing.
 *
 *   IPv4            → the address itself
 *   IPv4-mapped     → the IPv4 address (`::ffff:203.0.113.5` → `203.0.113.5`)
 *   IPv6            → the /56 network (`2001:db8:abcd:1234::1` → `2001:db8:abcd:1200::/56`)
 *
 * A /56 is what a home or campus connection is typically handed, so this is
 * the same unit a network operator would name — it does not merge unrelated
 * customers the way a /32 would.
 *
 * Never throws. An address that cannot be parsed (a zone id, a unix-socket
 * path, a placeholder) is hashed instead, so it is still counted
 * consistently and a malformed value can never turn a limiter into a 500.
 */
const crypto = require("crypto");
const { ipKeyGenerator } = require("express-rate-limit");

const IPV6_PREFIX_BITS = 56;

/**
 * @param {unknown} address
 * @returns {string} a stable key for the network the address belongs to
 */
function ipKey(address) {
  if (typeof address !== "string") return "unknown";
  const value = address.trim();
  if (!value) return "unknown";
  try {
    return ipKeyGenerator(value, IPV6_PREFIX_BITS);
  } catch {
    return "raw:" + crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
  }
}

module.exports = { ipKey, IPV6_PREFIX_BITS };
