/**
 * Where the API lives — shared by the axios instance and the session module.
 *
 * - a real URL  → that host, as before (production: Vercel → Render)
 * - "same-origin" → this app forwards /api and /socket.io to the backend
 *   itself (see BACKEND_PROXY_URL in next.config.ts). Used when the app is
 *   served from a single origin that is not the API's — a preview proxy, a
 *   reverse proxy, or a phone on the same host. Absolute URLs would break
 *   there: the second origin is either unreachable or gated.
 * - unset       → the deployed backend, as before
 */
import { API_FALLBACK_ORIGIN } from "@/config/urls";

export const SAME_ORIGIN = process.env.NEXT_PUBLIC_API_URL === "same-origin";

const RAW = process.env.NEXT_PUBLIC_API_URL;
const FALLBACK = API_FALLBACK_ORIGIN;

export const API_BASE = SAME_ORIGIN ? "/api" : RAW ? `${RAW}/api` : `${FALLBACK}/api`;

/** Absolute origin when one is required (OAuth redirects, /uploads paths). */
export const API_ORIGIN = SAME_ORIGIN
  ? typeof window !== "undefined"
    ? window.location.origin
    : ""
  : RAW || FALLBACK;

export const API_ROOT = SAME_ORIGIN ? "" : RAW || FALLBACK;
