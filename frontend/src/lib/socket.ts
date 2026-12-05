"use client";

/**
 * Socket.IO client singleton (Part 4, Phase 2).
 * - Identity from the in-memory access token (the same one the HTTP api util
 *   uses) — the server derives the user, the client NEVER sends a userId
 *   (spec §80). The token is short-lived, so it is supplied per connection
 *   attempt by a function: Socket.IO calls it before the first connect and
 *   before every reconnection, and `ensureToken()` refreshes it when it is
 *   missing or about to expire.
 * - Auto-reconnect is on; pages re-join rooms on reconnect (spec §51).
 * - If the server refuses the handshake (revoked session, expired token the
 *   refresh could not renew), the singleton is discarded so the next call
 *   starts clean.
 */
import { io, type Socket } from "socket.io-client";
import { API_ROOT } from "@/utils/api";
import { ensureToken, isSignedIn, refreshAccessToken } from "@/utils/session";

let socket: Socket | null = null;
let detachWindowListeners: (() => void) | null = null;
/** The token the last handshake attempt presented. */
let lastPresented: string | null = null;
let refreshingAfterRejection = false;

const isAuthFailure = (err: Error): boolean => {
  try {
    return JSON.parse(err.message)?.code === "AUTH_FAILED";
  } catch {
    return err.message?.includes("AUTH_FAILED") || false;
  }
};

/** Drop the singleton (used on logout / auth failure). */
export function resetSocket() {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  if (detachWindowListeners) {
    detachWindowListeners();
    detachWindowListeners = null;
  }
  lastPresented = null;
  refreshingAfterRejection = false;
}

export function getSocket(): Socket {
  if (socket) return socket;

  socket = io(API_ROOT || undefined, {
    // A function, not a value: it runs before every connection attempt.
    auth: async (cb: (data: { token: string | null }) => void) => {
      let token: string | null = null;
      // A guest has no session to refresh; presenting nothing is the honest
      // answer and costs one rejected handshake instead of a /auth/refresh call.
      if (isSignedIn()) {
        try {
          token = await ensureToken();
        } catch {
          token = null;
        }
      }
      lastPresented = token;
      cb({ token });
    },
    // Low-latency upgrade: prefer websocket, keep polling as fallback only for restrictive networks
    // but start with websocket to avoid initial polling upgrade latency.
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    // Exponential backoff with jitter: 500ms * 2^attempt + rand(0..500), capped 5s
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.5,
    timeout: 8000,
    // Reduce initial connection latency
    autoConnect: true,
  });

  socket.on("connect_error", (err: Error) => {
    if (!isAuthFailure(err) || !socket || refreshingAfterRejection) return;
    const rejected = lastPresented;
    refreshingAfterRejection = true;
    // The presented token may simply have expired while the socket was idle.
    // Force one rotation; the auth function above picks the new token up on
    // the next attempt. A refusal means the session really is over.
    void refreshAccessToken().then((fresh) => {
      refreshingAfterRejection = false;
      if (!socket) return;
      if (fresh && fresh !== rejected) {
        socket.connect();
        return;
      }
      resetSocket();
    });
  });

  // Visibility & network recovery: when tab becomes visible or online, ensure socket is connected
  if (typeof window !== "undefined") {
    const onVisibility = () => {
      if (document.visibilityState === "visible" && socket && !socket.connected) {
        socket.connect();
      }
    };
    const onOnline = () => {
      if (socket && !socket.connected) socket.connect();
    };
    window.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    detachWindowListeners = () => {
      window.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }

  return socket;
}
