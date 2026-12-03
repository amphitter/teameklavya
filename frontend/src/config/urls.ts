/**
 * Canonical public URLs.
 *
 * NEXT_PUBLIC_* variables are baked into the browser bundle at build time, so
 * a deploy that forgets them silently falls back to whatever is hard-coded
 * here. Those fallbacks are the PRODUCTION origins on purpose: a missing env
 * var should degrade to the live site, never to localhost and never to a
 * domain that no longer exists.
 *
 * Deploying somewhere else? Set NEXT_PUBLIC_SITE_URL / NEXT_PUBLIC_API_URL and
 * these are never used.
 */

/** Public site origin — canonical URLs, Open Graph, sitemap. No trailing slash. */
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://eventhub.ayanam.in"
).replace(/\/+$/, "");

/** API origin used only when NEXT_PUBLIC_API_URL is unset. No trailing slash. */
export const API_FALLBACK_ORIGIN = "https://api.eventhub.ayanam.in";
