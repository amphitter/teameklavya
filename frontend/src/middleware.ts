import { NextRequest, NextResponse } from "next/server";
import { apiOriginFor, buildCsp, cspMode, framingAllowed } from "@/lib/security-headers";

/**
 * Sets the Content-Security-Policy for every page.
 *
 * In `enforce` mode the policy carries a nonce. Next.js reads that nonce from
 * the REQUEST's Content-Security-Policy header and puts it on every script it
 * renders, so the policy is forwarded inward as well as sent outward. A page
 * without the nonce on its scripts would not run a single line of its own
 * code — which is why `enforce` also means "render pages per request" (see
 * app/layout.tsx): a prerendered page was rendered before any nonce existed.
 */
export function middleware(request: NextRequest) {
  const mode = cspMode();
  if (mode === "off") return NextResponse.next();

  const nonce = mode === "enforce" ? crypto.randomUUID().replace(/-/g, "") : undefined;
  const csp = buildCsp({
    nonce,
    isDev: process.env.NODE_ENV !== "production",
    apiOrigin: apiOriginFor(),
    selfOrigin: request.nextUrl.origin,
    frameOrigins: process.env.CSP_FRAME_ORIGINS,
    allowFraming: framingAllowed(),
  });

  if (mode === "report-only") {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy-Report-Only", csp);
    return response;
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce as string);
  requestHeaders.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  /*
   * Everything except the API routes, the build output and static files —
   * those carry no scripts. A file extension in the last path segment is a
   * static file (favicon.ico, sw.js, manifest.json, robots.txt), not a page.
   */
  matcher: ["/((?!api|_next/static|_next/image|.*\\.(?:png|jpg|jpeg|gif|webp|svg|ico|txt|xml|json|webmanifest|js|map|css|woff2?)$).*)"],
};
