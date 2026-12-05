"use client";

/**
 * The one sign-out path.
 *
 * Signing out is four steps in a fixed order, and one of them is a privacy
 * requirement rather than a convenience: the messages store and its IndexedDB
 * cache hold this user's conversations, so they are cleared BEFORE the token
 * goes away. Left behind, the next account to sign in on this device paints the
 * previous user's threads for a frame (Part 10 §23).
 *
 * It lives here because there are now two ways to sign out — the account menu
 * and Settings — and a second copy would be a second chance to forget the
 * cache.
 */

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/toast";
import { resetMessagesStore } from "@/lib/messages/store";
import { clearMessagesCache } from "@/lib/messages/cache";
import { resetSocket } from "@/lib/socket";
import { endSession } from "@/utils/session";

export function useLogout() {
  const router = useRouter();

  return useCallback(() => {
    // Revokes the refresh token on the server, then clears the local session.
    void endSession();
    resetMessagesStore();
    void clearMessagesCache();
    resetSocket();
    toast.success("Logged out");
    router.push("/");
    router.refresh();
  }, [router]);
}
