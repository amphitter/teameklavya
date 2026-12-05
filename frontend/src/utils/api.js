import axios from "axios";
import { API_BASE, API_ORIGIN, API_ROOT, SAME_ORIGIN } from "@/utils/api-base";
import { getToken, refreshAccessToken, endSession } from "@/utils/session";

export { SAME_ORIGIN, API_ORIGIN, API_ROOT };

/**
 * The session module is client-only. A Server Component (the sitemap, route
 * metadata) may import this file to make a plain public request, so neither the
 * token lookup nor the refresh-and-replay may run there: on the server a
 * "use client" export is a reference that throws if it is called.
 */
const isBrowser = typeof window !== "undefined";

export const api = axios.create({
  baseURL: API_BASE,
  // The refresh cookie is sent to /api/auth only (its path), but credentials
  // must be enabled for the browser to attach it at all.
  withCredentials: true,
  headers: {
    "Content-Type": "application/json",
    // Required by the CSRF guard on the cookie-authenticated auth routes.
    "X-Requested-With": "XMLHttpRequest",
  },
});

// Attach the in-memory access token automatically
api.interceptors.request.use((config) => {
  if (!config.headers) config.headers = {};
  if (isBrowser) {
    const token = getToken();
    if (token) config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

/**
 * Endpoints that are reachable without a session (or that are the refresh /
 * logout calls themselves). A 401 from one of these is a real answer — a wrong
 * password, an expired link — and must never trigger a refresh-and-replay.
 * Everything else under /auth/ (/me, /me/profile, /sessions, …) is session
 * authenticated and is replayed like any other request.
 */
const NO_REFRESH_ON_401 = /^\/auth\/(?:signup|login|verify-email|resend-verification|password\/|refresh|logout|google\/)/;

/**
 * Response interceptor
 * - a 401 means the access token expired or the session was revoked: refresh
 *   once through the HttpOnly cookie and replay the request;
 * - canceled requests stay silent;
 * - everything else is surfaced with a readable message.
 */
api.interceptors.response.use(
  (r) => r,
  async (err) => {
    const isCanceled =
      axios.isCancel?.(err) ||
      err.code === "ERR_CANCELED" ||
      err.message === "canceled" ||
      err.message?.toLowerCase?.().includes("canceled");
    if (isCanceled) {
      // Silent — request was aborted due to navigation/unmount, not an error
      return Promise.reject(err);
    }

    const original = err.config;
    const status = err.response?.status;
    const path = typeof original?.url === "string" ? original.url.split("?")[0] : "";
    const isPublicAuthRoute = NO_REFRESH_ON_401.test(path);
    if (isBrowser && status === 401 && original && !original._retried && !isPublicAuthRoute) {
      original._retried = true;
      const token = await refreshAccessToken();
      if (token) {
        original.headers = original.headers || {};
        original.headers.Authorization = `Bearer ${token}`;
        return api.request(original);
      }
    }

    // A privileged action refused because this session never answered the
    // second factor. The session cannot do those actions at all, so it is
    // ended and the user signs in again — with their code this time.
    const data = err.response?.data;
    if (isBrowser && status === 403 && data?.error?.code === "MFA_REQUIRED" && data?.mfaEnrolled === true) {
      await endSession();
      window.location.assign("/login?reason=mfa");
      return Promise.reject(err);
    }

    console.error("API Error:", err.response?.data || err.message);
    return Promise.reject(err);
  }
);

export default api;
