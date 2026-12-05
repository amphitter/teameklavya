"use client";

import { useEffect } from "react";
import Link from "next/link";
import { ErrorState } from "@/components/states";

/**
 * The boundary for every signed-in route.
 *
 * Before this, a render error in any page under (app) replaced the whole
 * document with Next's bare default — no shell, no navigation, no way back
 * except the browser's Back button. Now the sidebar, header and bottom nav
 * stay, and the content area says what happened and offers the one action
 * that helps.
 *
 * It deliberately does not show `error.message`: a render error can carry a
 * database or user-content string, and this page is not the place to print
 * it. The digest is enough to find it in the logs.
 */
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("Unhandled error in a route:", error);
  }, [error]);

  return (
    <div className="mx-auto max-w-2xl px-4 py-16">
      <ErrorState
        title="This page hit an error"
        description="It has been logged and nothing was changed. Try again, or head back to the feed."
        onRetry={reset}
      />
      <p className="mt-4 text-center text-[12px] text-muted-foreground">
        <Link href="/" className="underline underline-offset-4 hover:text-foreground">
          Back to the feed
        </Link>
        {error.digest ? <span className="ml-2">· Reference {error.digest}</span> : null}
      </p>
    </div>
  );
}
