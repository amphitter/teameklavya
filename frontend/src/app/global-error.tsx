"use client";

import { useEffect } from "react";

/**
 * The last line of defence: an error thrown while rendering the root layout
 * itself, or outside every other boundary.
 *
 * Next.js replaces the whole document with this, so the layout's stylesheet
 * and font are not guaranteed to be loaded — everything here is inline. The
 * "Go home" link is a real anchor on purpose: if the error was caused by a
 * script that never ran, a button that needs JavaScript would be dead too.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // Until an error monitor is wired (F4), the console is the only record.
    console.error("Unhandled error in the app shell:", error);
  }, [error]);

  const button: React.CSSProperties = {
    display: "inline-block",
    borderRadius: 12,
    padding: "10px 18px",
    fontSize: 14,
    fontWeight: 600,
    textDecoration: "none",
    cursor: "pointer",
  };

  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#f8faff", color: "#0b1235", fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
        <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}>
          <div style={{ maxWidth: 440, textAlign: "center" }}>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>EventHub hit an unexpected error</h1>
            <p style={{ marginTop: 10, fontSize: 14, lineHeight: 1.6, color: "#64709a" }}>
              The page could not finish loading. Trying again usually fixes it; your account and data are not affected.
            </p>
            <div style={{ marginTop: 22, display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" }}>
              <button type="button" onClick={() => reset()} style={{ ...button, border: 0, background: "#2563ff", color: "#fff" }}>
                Try again
              </button>
              <a href="/" style={{ ...button, border: "1px solid #e4e9f4", background: "#fff", color: "#0b1235" }}>
                Go home
              </a>
            </div>
            {error.digest ? (
              <p style={{ marginTop: 18, fontSize: 11, color: "#64709a" }}>Reference: {error.digest}</p>
            ) : null}
          </div>
        </main>
      </body>
    </html>
  );
}
