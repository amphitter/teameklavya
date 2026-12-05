// A relative path, not "@/…": this module is also loaded by next.config.ts,
// whose compiler does not resolve the alias.
import { API_FALLBACK_ORIGIN } from "../config/urls";

/**
 * Security headers for the pages this app serves.
 *
 * Kept as plain functions with one import, so the same code runs in three
 * places: the Edge middleware that sets the policy, `next.config.ts` (which
 * adds the headers that do not change per request to every response, static
 * files included), and the tests.
 *
 * The Content-Security-Policy is the interesting part. A page is allowed to
 * run its own scripts (`'self'`, plus a per-request nonce for the inline
 * scripts Next.js emits) and nothing else, so a script injected into the page
 * — through a bug in a component, a poisoned third-party field, a crafted
 * link — has nowhere to run from and nowhere to send data to.
 *
 * Modes (CSP_MODE):
 *   enforce       the policy is enforced. Pages are rendered per request so
 *                 that every inline script can carry a nonce.
 *   report-only   the policy is sent as Content-Security-Policy-Report-Only and
 *                 pages stay statically rendered; nothing is blocked, the
 *                 browser console shows what would be.
 *   off           no policy at all.
 * The default is `enforce` in production and `report-only` in development.
 */

/** A CSP_MODE value, normalised. */
export type CspMode = "enforce" | "report-only" | "off";

export function cspMode(env: NodeJS.ProcessEnv = process.env): CspMode {
  const raw = String(env.CSP_MODE || "").toLowerCase();
  if (raw === "enforce" || raw === "report-only" || raw === "off") return raw;
  return env.NODE_ENV === "production" ? "enforce" : "report-only";
}

/**
 * Whether the app may be embedded in a frame on another site. Off by default;
 * ALLOW_FRAMING=1 exists for a preview that is shown inside a dashboard, where
 * a frame-ancestors policy would blank the preview.
 */
export function framingAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ALLOW_FRAMING === "1";
}

export interface CspOptions {
  /** Per-request nonce for inline scripts. Omitted in report-only mode. */
  nonce?: string;
  /** Development builds evaluate generated code; production builds do not. */
  isDev?: boolean;
  /** Origin the API is reached at, when it is not this app's own origin. */
  apiOrigin?: string | null;
  /** The origin of the request being answered. */
  selfOrigin?: string | null;
  /** Extra origins allowed in <iframe> (comma-separated env value). */
  frameOrigins?: string;
  /** Allow embedding anywhere (see framingAllowed). */
  allowFraming?: boolean;
}

const strip = (origin: string | null | undefined): string =>
  typeof origin === "string" ? origin.trim().replace(/\/+$/, "") : "";

/** ws:// or wss:// form of an http(s) origin — where the Socket.IO connection goes. */
function socketOrigin(origin: string): string | null {
  const match = /^(https?):\/\/([^/]+)$/i.exec(origin);
  if (!match) return null;
  return `${match[1].toLowerCase() === "https" ? "wss" : "ws"}://${match[2]}`;
}

const GOOGLE_MAPS = "https://maps.googleapis.com";
const DEFAULT_FRAMES = "https://www.google.com https://maps.google.com";

/**
 * Build the policy.
 *
 * The allow-lists are deliberately narrow and come from what the app actually
 * loads: its own bundles; the Google Maps script (admin event form); the
 * Material Symbols stylesheet and its font files; images and video from
 * Cloudinary or any https URL an organizer supplies; a map embed.
 */
export function buildCsp(options: CspOptions = {}): string {
  const { nonce, isDev = false, apiOrigin, selfOrigin, allowFraming = false } = options;

  const script = ["'self'"];
  if (nonce) script.push(`'nonce-${nonce}'`);
  else script.push("'unsafe-inline'"); // no nonce (report-only): inline scripts are not blocked
  script.push(GOOGLE_MAPS);
  if (isDev) script.push("'unsafe-eval'");

  const connect = ["'self'"];
  const add = (origin: string | null) => {
    if (origin && !connect.includes(origin)) connect.push(origin);
  };
  const api = strip(apiOrigin);
  if (api) {
    add(api);
    add(socketOrigin(api));
  }
  // 'self' already covers requests to this page's own origin. It does not
  // cover the WebSocket to it in every browser, so the socket form is named.
  const self = strip(selfOrigin);
  if (self && self !== api) add(socketOrigin(self));
  connect.push(GOOGLE_MAPS);

  const frames = (options.frameOrigins || DEFAULT_FRAMES)
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const directives: Array<[string, string[]]> = [
    ["default-src", ["'self'"]],
    ["script-src", script],
    // React and Radix set style attributes on elements; there is no nonce for
    // an attribute, so inline styles must be allowed. They cannot execute code.
    ["style-src", ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"]],
    ["img-src", ["'self'", "data:", "blob:", "https:"]],
    ["font-src", ["'self'", "data:", "https://fonts.gstatic.com"]],
    ["connect-src", connect],
    ["media-src", ["'self'", "blob:", "https:"]],
    ["frame-src", frames],
    ["worker-src", ["'self'", "blob:"]],
    ["manifest-src", ["'self'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", [allowFraming ? "*" : "'self'"]],
  ];

  return directives.map(([name, sources]) => `${name} ${sources.join(" ")}`).join("; ");
}

export interface SecurityHeader {
  key: string;
  value: string;
}

/**
 * Headers that are the same for every response. None of them changes what the
 * app does; all of them remove a class of attack from the browser's defaults.
 */
export function securityHeaders(options: { allowFraming?: boolean } = {}): SecurityHeader[] {
  const { allowFraming = false } = options;
  const headers: SecurityHeader[] = [
    // A page that was ever loaded over HTTPS is never loaded over HTTP again.
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
    // A script or style is only used as the type the server declared.
    { key: "X-Content-Type-Options", value: "nosniff" },
    // Links to other sites carry the origin, not the full URL (which can hold
    // a ticket token or a private path).
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      // The ticket scanner needs the camera; nothing here needs the rest.
      value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), clipboard-write=(self)",
    },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
    { key: "X-DNS-Prefetch-Control", value: "on" },
  ];
  if (!allowFraming) {
    // frame-ancestors is the modern control; this is for the browsers that
    // still only understand X-Frame-Options.
    headers.push({ key: "X-Frame-Options", value: "SAMEORIGIN" });
  }
  return headers;
}

/**
 * Where the API is, as the browser will reach it — the same rule as
 * utils/api-base.js. Null means "this app's own origin" (same-origin mode).
 */
export function apiOriginFor(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = strip(env.NEXT_PUBLIC_API_URL);
  if (raw === "same-origin") return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw) return null; // a relative base: same origin
  return strip(API_FALLBACK_ORIGIN) || null; // unset: the deployed backend
}
