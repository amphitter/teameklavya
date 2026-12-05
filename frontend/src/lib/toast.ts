"use client";

/**
 * Toasts — one entry point.
 *
 * Seventy-one files imported `toast` straight from sonner. That works, but
 * every call site then decided for itself what a failure looks like, and the
 * app drifted: some errors are silent, some are sentences written by whoever
 * was nearest, some promise toasts never resolve. This module is the pattern:
 *
 *   toast.success("Saved")
 *   toast.error("Couldn't save", { description: "Check your connection and try again." })
 *   try {
 *     await toast.run(saveProfile(), {
 *       loading: "Saving…",
 *       success: "Profile saved",
 *       error: (e) => errorMessage(e, "Couldn't save your profile"),
 *     });
 *   } catch {
 *     // the toast already said it; branch here if the UI must change too
 *   }
 *
 * Everything sonner exposes is re-exported, so existing calls keep working.
 * What this adds is `run` (a promise that always ends in a toast) and
 * `errorMessage` (a sentence a user can act on — never a stack trace, never a
 * raw axios string).
 */
import { toast as sonner } from "sonner";

export { Toaster, type ExternalToast } from "sonner";

type ServerError = {
  response?: {
    status?: number;
    data?: { message?: unknown; error?: { message?: unknown } };
  };
  message?: string;
};

/**
 * The sentence to show for a failed request.
 *
 * A server message is used when it has one — it is the most specific thing
 * available. Otherwise the status is translated, because "Request failed with
 * status code 500" tells a user nothing. The fallback is the caller's, which
 * should name the action that failed ("Couldn't save your profile"), not the
 * mechanism.
 */
export function errorMessage(error: unknown, fallback: string): string {
  const e = error as ServerError | undefined;
  const server = e?.response?.data?.message ?? e?.response?.data?.error?.message;
  if (typeof server === "string" && server.trim()) return server;

  const status = e?.response?.status;
  if (status === 401) return "Your session has expired. Sign in again to continue.";
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That no longer exists.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status && status >= 500) return "The server had a problem. Try again in a moment.";
  if (e?.message && /network|fetch|offline/i.test(e.message)) {
    return "You're offline. Check your connection and try again.";
  }
  return fallback;
}

export const toast = Object.assign(sonner, {
  /**
   * A promise that shows loading → success or error, and re-throws so the
   * caller can still branch on failure. Always catch it: an unhandled
   * rejection here would be a bug in the caller, not in the toast.
   */
  async run<T>(
    promise: Promise<T>,
    messages: {
      loading: string;
      success: string | ((value: T) => string);
      error: string | ((error: unknown) => string);
    }
  ): Promise<T> {
    const id = sonner.loading(messages.loading);
    try {
      const value = await promise;
      sonner.success(typeof messages.success === "function" ? messages.success(value) : messages.success, { id });
      return value;
    } catch (error) {
      sonner.error(typeof messages.error === "function" ? messages.error(error) : messages.error, { id });
      throw error;
    }
  },
});
