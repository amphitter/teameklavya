"use client";

import { useEffect } from "react";

/**
 * Registers the service worker that keeps QR tickets available offline.
 *
 * This used to be an inline <script> that waited for the window load event.
 * next/script injects an afterInteractive script once React has hydrated, and
 * on a fast page that is after load has already fired — the listener was added
 * too late, so the worker never registered and the failure was invisible (the
 * catch was empty). An effect has no such race, and it is not an inline script,
 * so it needs no nonce and does not depend on the Content-Security-Policy.
 */
export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // Offline tickets are a progressive enhancement: a browser or a
        // connection that refuses the worker must not see an error.
      });
    };

    if (document.readyState === "complete") {
      register();
      return;
    }
    window.addEventListener("load", register, { once: true });
    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}
