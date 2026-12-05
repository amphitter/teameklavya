"use client";

/**
 * The client session.
 *
 * The access token (15 minutes) is kept in memory only — never in
 * localStorage, so it does not survive a reload and cannot be read by script
 * that runs later. The refresh token is an HttpOnly cookie the browser attaches
 * to /api/auth by itself; on a reload, or when a request comes back 401, the
 * app exchanges that cookie for a new access token.
 *
 * localStorage still holds the *profile* (`user`) and the `role` hint so the
 * shell can paint instantly. Neither is a credential and the server never
 * trusts them.
 */
import { useSyncExternalStore } from "react";
import axios from "axios";
import { API_BASE } from "@/utils/api-base";

export const SESSION_EVENT = "eventhub:session-changed";

type SessionState = "unknown" | "authenticated" | "anonymous";

let accessToken: string | null = null;
/** Epoch ms at which the current access token stops being usable (0 = unknown). */
let expiresAt = 0;
let state: SessionState = "unknown";
/** Has the first attempt to learn the session state finished? */
let settled = false;
let refreshInFlight: Promise<string | null> | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Refresh this long before the token expires, so a request never races the clock. */
const EXPIRY_MARGIN_MS = 60_000;

/** When a token stops being usable: the server's `expiresIn`, else the JWT's `exp`. */
function readExpiry(token: string, expiresIn?: unknown): number {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Date.now() + expiresIn * 1000;
  }
  try {
    const json = atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"));
    const exp = JSON.parse(json).exp;
    if (typeof exp === "number" && exp > 0) return exp * 1000;
  } catch {
    /* not a JWT, or unreadable — treated as "unknown" */
  }
  return 0;
}

const canUseStorage = () => typeof window !== "undefined" && !!window.localStorage;
const readStorage = (key: string): string | null => {
  if (!canUseStorage()) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const announce = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_EVENT));
};

/** The current access token, or null. Callers that need one should use ensureToken(). */
export function getToken(): string | null {
  return accessToken;
}

/**
 * Signed in as far as the UI is concerned. While the first refresh of a page
 * load is still in flight ("unknown") a stored profile counts as signed in, so
 * the shell does not flash the guest state.
 */
export function isSignedIn(): boolean {
  if (state === "authenticated") return true;
  if (state === "unknown") return readStorage("user") !== null;
  return false;
}

/**
 * True once the first attempt to learn the session state has finished — a
 * login, a logout, or the refresh after a page load. Note that "resolved" does
 * not promise a token: if the server could not be reached, the stored profile
 * still counts as signed in and the next request tries again.
 */
export function isSessionResolved(): boolean {
  return settled;
}

const subscribe = (onChange: () => void) => {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SESSION_EVENT, onChange);
  return () => window.removeEventListener(SESSION_EVENT, onChange);
};

/** React binding of isSignedIn(): re-renders when the session changes. */
export function useSignedIn(): boolean {
  return useSyncExternalStore(subscribe, isSignedIn, () => false);
}

/** React binding of isSessionResolved(). */
export function useSessionResolved(): boolean {
  return useSyncExternalStore(subscribe, isSessionResolved, () => false);
}

/**
 * Record a successful sign-in. `user`/`role` are display hints only.
 * `expiresIn` (seconds) comes from the login/refresh response when the caller
 * has it; otherwise the token's own `exp` is used.
 */
export function setSession(token: string | null, user?: unknown, role?: string, expiresIn?: number): void {
  accessToken = token && typeof token === "string" ? token : null;
  expiresAt = accessToken ? readExpiry(accessToken, expiresIn) : 0;
  state = accessToken ? "authenticated" : "anonymous";
  settled = true;
  if (canUseStorage()) {
    try {
      // A token written by an older build must not linger.
      window.localStorage.removeItem("token");
      if (accessToken) {
        if (user && typeof user === "object") window.localStorage.setItem("user", JSON.stringify(user));
        if (role) window.localStorage.setItem("role", String(role).toLowerCase());
      } else {
        window.localStorage.removeItem("user");
        window.localStorage.removeItem("role");
      }
    } catch {
      /* storage unavailable — the in-memory token still works */
    }
  }
  announce();
}

export function clearSession(): void {
  setSession(null);
}

const authClient = () =>
  axios.create({
    baseURL: API_BASE,
    withCredentials: true,
    timeout: 15000,
    headers: { "X-Requested-With": "XMLHttpRequest" },
  });

type RefreshOutcome =
  | { token: string; expiresIn?: unknown }
  /** Another tab rotated the cookie a moment ago; retry with the newer one. */
  | { retry: true }
  /** The server says this session is over. */
  | { rejected: true }
  /** The server could not be reached (offline, timeout, 5xx). */
  | { unreachable: true };

async function requestRefresh(): Promise<RefreshOutcome> {
  try {
    const res = await authClient().post("/auth/refresh", {});
    const token = res.data?.token;
    if (typeof token !== "string" || !token) return { rejected: true };
    return { token, expiresIn: res.data?.expiresIn };
  } catch (err) {
    const status = (err as { response?: { status?: number; data?: { code?: string } } })?.response?.status;
    const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
    if (status === 409 && code === "REFRESH_SUPERSEDED") return { retry: true };
    if (status === 401 || status === 403) return { rejected: true };
    return { unreachable: true };
  }
}

/**
 * Exchange the refresh cookie for a new access token. Concurrent callers share
 * one request, so two 401s never rotate the token twice.
 *
 * Only an explicit refusal from the server ends the session. A network error
 * or a 5xx leaves the stored profile in place so a flaky connection does not
 * sign the user out.
 */
export function refreshAccessToken(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      let outcome = await requestRefresh();
      if ("retry" in outcome) {
        await sleep(400 + Math.random() * 200);
        outcome = await requestRefresh();
      }
      if ("token" in outcome) {
        accessToken = outcome.token;
        expiresAt = readExpiry(outcome.token, outcome.expiresIn);
        state = "authenticated";
        settled = true;
        announce();
        return outcome.token;
      }
      if ("rejected" in outcome) {
        clearSession();
        return null;
      }
      // Unreachable: keep whatever is known and let the next request try again.
      settled = true;
      announce();
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

/**
 * A usable access token: the one in memory while it is comfortably valid,
 * otherwise a fresh one from the refresh cookie.
 */
export async function ensureToken(): Promise<string | null> {
  if (accessToken && (expiresAt === 0 || Date.now() < expiresAt - EXPIRY_MARGIN_MS)) return accessToken;
  // Known to be signed out: there is nothing to refresh, and asking again on
  // every page view would only spend the shared per-IP refresh budget.
  if (state === "anonymous") return null;
  return refreshAccessToken();
}

/** End the session on the server, then locally. Never throws. */
export async function endSession(): Promise<void> {
  try {
    await authClient().post("/auth/logout", {});
  } catch {
    /* the local session is cleared either way */
  }
  clearSession();
}
