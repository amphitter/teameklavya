"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  Building2,
  CalendarDays,
  ExternalLink,
  LayoutDashboard,
  Mail,
  Plus,
  Users,
  Flag,
  ShieldAlert,
  ServerCog,
  Activity,
} from "lucide-react";
import { toast } from "@/lib/toast";
import { Logo } from "@/components/logo";
import { PageLoader } from "@/components/states";
import { useSessionUser, updateSessionUser } from "@/components/shell/use-session-user";
import { useSignedIn } from "@/utils/session";
import { queryCache, dedupedFetch, keyToString, useQuery } from "@/lib/query";
import { cn } from "@/lib/utils";

const NAV = [
  { name: "Overview", href: "/admin/dashboard", icon: LayoutDashboard },
  { name: "Events", href: "/admin/events", icon: CalendarDays },
  { name: "Communications", href: "/admin/communications", icon: Mail },
  { name: "Create Event", href: "/admin/events/create", icon: Plus },
  { name: "Communities", href: "/admin/organizations", icon: Building2 },
  { name: "Org Requests", href: "/admin/organizations/requests", icon: Building2 },
  { name: "Users", href: "/admin/users", icon: Users },
  { name: "Claims", href: "/admin/claims", icon: Flag },
  { name: "Moderation", href: "/admin/moderation", icon: ShieldAlert },
  { name: "Trust & Safety", href: "/admin/trust-safety", icon: ShieldAlert },
  { name: "Infrastructure", href: "/admin/infrastructure", icon: ServerCog },
  { name: "Observability", href: "/admin/observability", icon: Activity },
];

/**
 * Write the role hints back into the cached session — but only when they
 * actually differ.
 *
 * `updateSessionUser()` rewrites `localStorage.user`, replaces the ["session"]
 * cache entry with a NEW object and dispatches SESSION_EVENT. Each of those
 * hands the hooks below a new object, so calling it unconditionally from the
 * guard effect made the effect re-run itself forever (React: "Maximum update
 * depth exceeded"). That saturated the main thread and starved the low-priority
 * transition React uses for client-side navigation — which is why normal
 * clicks on links and buttons in the dashboard did nothing while
 * "Open in new tab" (a plain browser navigation, no JS) still worked.
 */
function persistRoleHints(role: string | undefined, isSuperAdmin: boolean) {
  try {
    const raw = localStorage.getItem("user");
    const stored = raw ? JSON.parse(raw) : null;
    if (stored && stored.role === role && stored.isSuperAdmin === isSuperAdmin) return;
    updateSessionUser({ role, isSuperAdmin });
  } catch {
    /* storage unavailable — the hint is a convenience, not a requirement */
  }
}

/**
 * EventHub Organizer Dashboard shell.
 * Guards the whole /admin area client-side (UI behavior only —
 * the backend enforces authorization on every endpoint).
 * Uses shared deduped session query (Priority 2 fix) to avoid duplicate /auth/me calls.
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { user: sessionUser, ready: sessionReady } = useSessionUser();
  const [authState, setAuthState] = useState<"checking" | "ok" | "scoped">("checking");
  const [scopedEvent, setScopedEvent] = useState<any>(null);
  /* Provisional while the first refresh of a page load is in flight; sessionReady
     (below) is what says the answer is final. */
  const hasToken = useSignedIn();

  // Use shared query for session — deduped across all components.
  // Not enabled for a visitor with no token: the request could only 401, and
  // they are sent to the login page anyway.
  const sessionQuery = useQuery<{ user: any }>(["session"], "/auth/me", {
    staleTime: 5 * 60 * 1000, // 5 min fresh
    enabled: !!sessionReady && !!hasToken,
  });

  /* Primitive mirrors of the session. The guard effect must re-run when the
     identity or the route changes — never merely because a hook handed back a
     new object holding the same values. */
  const sessionRole = sessionQuery.data?.user?.role ?? sessionUser?.role;
  const sessionIsSuperAdmin =
    (sessionQuery.data?.user?.isSuperAdmin ?? sessionUser?.isSuperAdmin) === true;
  const sessionKnown = Boolean(sessionQuery.data?.user || sessionUser);
  const sessionLoading = sessionQuery.isLoading;

  useEffect(() => {
    let active = true;
    if (!sessionReady) return; // the refresh has not settled yet
    if (!hasToken) {
      router.replace("/login?returnUrl=" + encodeURIComponent(pathname));
      return;
    }

    if (!sessionKnown) {
      if (sessionLoading) {
        // Still loading session, keep checking state
        return;
      }

      // No session data and not loading — try to fetch via dedupedFetch (single in-flight).
      // Only the cache is written here: once the query's data lands, this effect
      // re-runs through `sessionKnown` and the branch below does the role check.
      const cacheKey = keyToString(["session"]);
      dedupedFetch<{ user?: any }>(cacheKey, "/auth/me")
        .then((data) => {
          if (!active) return;
          const fresh = (data as any)?.user || data;
          if (!fresh) throw new Error("Session profile unavailable");
          queryCache.setData(cacheKey, data);
          persistRoleHints(fresh.role, fresh.isSuperAdmin === true);
        })
        .catch((error: any) => {
          if (!active) return;
          if (error.response?.status === 401) {
            router.replace("/login?returnUrl=" + encodeURIComponent(pathname));
            return;
          }
          if (error.response?.status === 429) {
            toast.error("Too many requests, please wait");
            return;
          }
          /* No response at all means the request never reached the server
             (offline, DNS, a backend that is still waking up). Saying "you
             can't manage this event" there sends people hunting for a
             permissions problem that does not exist. */
          toast.error(
            error.response
              ? error.response.data?.message || "Couldn't verify your session"
              : "Couldn't reach the server — check your connection and try again"
          );
          router.replace("/");
        });
      /* This run started before the session was known. Once the effect re-runs
         (the stored session or the query answered) its answer is stale — and
         an uncancelled failure here would redirect a user the next run has
         already admitted. */
      return () => {
        active = false;
      };
    }

    // We have current user data
    persistRoleHints(sessionRole, sessionIsSuperAdmin);

    if (
      String(sessionRole || "").trim().toLowerCase() === "admin" ||
      sessionIsSuperAdmin
    ) {
      setAuthState("ok");
      return;
    }

    // Check scoped organizer access
    const match = pathname.match(/^\/admin\/events\/(?:edit\/)?([a-f0-9]{24})(?:\/|$)/i);
    if (!match) {
      toast.error("Organizer access required");
      router.replace("/");
      return;
    }
    // Same event as the last check? Reuse the cached copy instead of asking
    // the server again on every tab change.
    const eventCacheKey = keyToString(["event", match[1]]);
    const cachedEvent = queryCache.get<{ event: any }>(eventCacheKey)?.data?.event;
    if (cachedEvent?._id) {
      setScopedEvent(cachedEvent);
      setAuthState("scoped");
      return;
    }
    // Use deduped fetch for event check to avoid duplicate calls
    dedupedFetch<{ event: any }>(eventCacheKey, `/events/${match[1]}`)
      .then((response) => {
        if (!active) return;
        const event = (response as any)?.event || response;
        if (!event?._id) throw new Error("Event access unavailable");
        queryCache.setData(eventCacheKey, { event });
        setScopedEvent(event);
        setAuthState("scoped");
      })
      .catch((error: any) => {
        if (!active) return;
        if (error.response?.status === 401) {
          router.replace("/login?returnUrl=" + encodeURIComponent(pathname));
          return;
        }
        if (error.response?.status === 429) {
          toast.error("Too many requests, please wait");
          return;
        }
        toast.error(
          error.response
            ? error.response.data?.message || "You can't manage this event"
            : "Couldn't reach the server — check your connection and try again"
        );
        router.replace("/");
      });

    return () => {
      active = false;
    };
  }, [pathname, router, hasToken, sessionReady, sessionKnown, sessionRole, sessionIsSuperAdmin, sessionLoading]);

  if (authState === "checking" || !sessionReady) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <PageLoader label="Checking access…" />
      </div>
    );
  }

  const isActive = (href: string) =>
    href === "/admin/dashboard"
      ? pathname === "/admin/dashboard"
      : href === "/admin/events"
        ? pathname.startsWith("/admin/events") && !pathname.includes("/create") && !pathname.includes("/edit")
        : pathname.startsWith(href);

  const isScoped = authState === "scoped";
  const eventOrganization = scopedEvent?.organization;
  const scopedReturnTo = eventOrganization
    ? `/organizations/${encodeURIComponent(eventOrganization.handle || eventOrganization.slug)}/events/manage`
    : "/";

  return (
    <div className="min-h-screen bg-muted/40">
      {!isScoped && (<>
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-border bg-card lg:flex">
        <div className="border-b border-border p-5">
          <Link href="/admin/dashboard" aria-label="EventHub Organizer">
            <Logo size={38} />
          </Link>
          <p className="mt-2 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
            Organizer
          </p>
        </div>
        <nav className="flex-1 space-y-1 p-3">
          {NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium transition-colors",
                isActive(item.href)
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <item.icon className="h-[18px] w-[18px]" />
              {item.name}
            </Link>
          ))}
        </nav>
        <div className="border-t border-border p-3">
          <Link
            href="/"
            className="flex items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ExternalLink className="h-[18px] w-[18px]" /> View site
          </Link>
        </div>
      </aside>

      <div className="sticky top-0 z-40 border-b border-border bg-card/95 backdrop-blur-md lg:hidden">
        <div className="flex items-center justify-between px-4 py-3">
          <Link href="/admin/dashboard">
            <Logo size={32} />
          </Link>
          <Link
            href="/"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold text-muted-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" /> View site
          </Link>
        </div>
        <nav className="no-scrollbar flex w-full min-w-0 gap-1 overflow-x-auto px-3 pb-3">
          {NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex min-h-11 shrink-0 touch-manipulation items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors",
                isActive(item.href)
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground"
              )}
            >
              <item.icon className="h-3.5 w-3.5" />
              {item.name}
            </Link>
          ))}
        </nav>
      </div>
      </>)}

      <main className={cn("p-4 sm:p-6 lg:p-8", !isScoped && "lg:ml-60")}>
        {isScoped && (
          <div className="mx-auto mb-5 flex max-w-6xl items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
            <Link href={scopedReturnTo} className="text-sm font-semibold text-primary hover:underline">
              ← Back to {eventOrganization?.name || "site"}
            </Link>
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Scoped event access</span>
          </div>
        )}
        {children}
      </main>
    </div>
  );
}
