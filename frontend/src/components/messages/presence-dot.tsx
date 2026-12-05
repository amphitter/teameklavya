"use client";

/**
 * Presence UI (Part 11 §4)
 * ────────────────────────
 * Two small components, both fed by `usePresence` — which subscribes to ONE
 * user's presence slice, so a peer going online re-renders a dot, not a list.
 *
 * Deliberately absent: exact timestamps, "last seen 7 minutes and 12 seconds
 * ago", typing-in-a-typing-indicator-style noise. "Active now" or "Last seen
 * 5m ago" is what the user asked for and all a chat needs.
 */

import { useEffect, useState } from "react";
import { presenceLabel, usePresence } from "@/hooks/use-messages";
import { cn } from "@/lib/utils";

/**
 * Re-render when a relative label would actually change.
 *
 * This used to be a fixed one-minute interval: sixty wake-ups an hour for
 * every offline label on screen, fifty-nine of which changed nothing. One
 * timer is now set for the moment the label changes — the next minute for
 * "5m ago", the next hour for "5h ago", the next day for "3d ago" — and none
 * at all once it shows a date. A tab that comes back after an hour refreshes
 * at once rather than waiting for a timer that was paused with it.
 */
function useLabelBoundary(lastSeenAt: string | null | undefined, enabled: boolean) {
  const [, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || !lastSeenAt) return;
    const seen = new Date(lastSeenAt).getTime();
    if (Number.isNaN(seen)) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const schedule = () => {
      if (stopped) return;
      const elapsed = Date.now() - seen;
      const MINUTE = 60_000;
      const HOUR = 60 * MINUTE;
      const DAY = 24 * HOUR;
      const delay =
        elapsed < MINUTE
          ? MINUTE - elapsed
          : elapsed < HOUR
            ? MINUTE - (elapsed % MINUTE)
            : elapsed < DAY
              ? HOUR - (elapsed % HOUR)
              : elapsed < 7 * DAY
                ? DAY - (elapsed % DAY)
                : 0;
      // Past a week the label is a calendar date; it will not change again.
      if (delay <= 0) return;
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, delay + 50);
    };
    schedule();

    const onVisible = () => {
      if (!document.hidden) setNow(Date.now());
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [lastSeenAt, enabled]);
}

/**
 * The green "active now" dot that sits on the avatar's corner.
 * Renders nothing when the peer is offline — an offline dot is noise.
 */
export function PresenceDot({ userId, size = 12, ring = "surface" }: { userId?: string | null; size?: number; ring?: string }) {
  const p = usePresence(userId);
  if (!p?.online) return null;
  return (
    <span
      aria-label="Active now"
      title="Active now"
      /* `bg-success` is the design system's green (globals.css), used here
       * for the one thing green means in every chat app: online. */
      className={cn(
        "absolute -bottom-0.5 -right-0.5 block rounded-full bg-success",
        ring === "surface" && "border-2 border-surface-container-lowest"
      )}
      style={{ width: size, height: size }}
    />
  );
}

/**
 * "Active now" / "Last seen 5m ago".
 * Returns null when nothing is known, so callers render nothing rather than
 * a claim they cannot support.
 */
export function PresenceText({
  userId,
  onlineClassName = "text-primary",
  className,
}: {
  userId?: string | null;
  onlineClassName?: string;
  className?: string;
}) {
  const p = usePresence(userId);
  useLabelBoundary(p?.lastSeenAt, !p?.online && Boolean(p?.lastSeenAt));
  const label = presenceLabel(p);
  if (!label) return null;
  return (
    <span className={cn("truncate", p?.online ? onlineClassName : className)}>{label}</span>
  );
}
