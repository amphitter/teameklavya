"use client";

import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";

/**
 * "You're offline".
 *
 * Without it, losing the connection looks like the app is broken: every
 * request fails, toasts say "Network Error", and the feed keeps its old rows
 * with no explanation. This says what is actually true — the device has no
 * connection, what is already on screen still works, and new data will arrive
 * when the connection does.
 *
 * `navigator.onLine` is a hint, not a proof (it stays true behind a captive
 * portal or a dead router), so the wording claims only what it knows. The
 * banner is announced politely rather than as an alert: it is information,
 * not an emergency, and it must not interrupt a screen reader mid-sentence.
 */
export function OfflineBanner() {
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const sync = () => setOffline(!navigator.onLine);
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  if (!offline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center justify-center gap-2 border-b border-warning/30 bg-warning-light px-3 py-1.5 text-[12px] font-medium text-foreground"
    >
      <WifiOff className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
      <span>You&apos;re offline. What&apos;s already loaded still works; anything new will wait for your connection.</span>
    </div>
  );
}
