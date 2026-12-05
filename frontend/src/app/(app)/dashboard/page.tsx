"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CalendarDays,
  Check,
  Circle,
  Clock,
  MapPin,
  QrCode,
  Sparkles,
  Ticket,
  TrendingUp,
  Wand2,
  UserCheck,
  X,
} from "lucide-react";
import { api } from "@/utils/api";
import { useSessionUser, type SessionUser } from "@/components/shell/use-session-user";
import { EventCard, type EventCardData } from "@/components/event-card";
import { EmptyState, ErrorState, EventCardSkeleton, SignInRequired, Skeleton } from "@/components/states";
import { Button } from "@/components/ui/button";
import { fetchEventsWithCounts } from "@/lib/events";
import { clearRecentlyViewed, readRecentlyViewed, type RecentEvent } from "@/lib/recently-viewed";
import { cn } from "@/lib/utils";

/**
 * Participant home (/dashboard).
 *
 * The feed at / is what the product is for; this is the answer to "what do I
 * need right now" — the next ticket, how complete the profile is, what is
 * popular, and what they were just looking at. It reads four things in
 * parallel and degrades one section at a time: a failed request must not turn
 * the whole page into an error, because three of the four are still useful.
 */

interface TicketRow {
  _id: string;
  checkedIn?: boolean;
  eventId?: { _id: string; slug?: string; title?: string; startDate?: string; endDate?: string; venue?: string; bannerUrl?: string } | null;
}

const DISMISS_KEY = "eh.onboarding.dismissed";
/** How many upcoming events are considered when ranking by registrations. */
const TRENDING_POOL = 24;
const TRENDING_SHOWN = 6;
/** "For you" is a nudge, not a catalogue: three cards, and only real matches. */
const RECOMMENDED_SHOWN = 3;

/** "AI_ML", "ai-ml" and "AI ML" are the same topic. */
function normalizeTopic(value?: string): string {
  return (value ?? "").toLowerCase().replace(/[_-]+/g, " ").trim();
}

/**
 * Does an event's category match one of the person's interests?
 *
 * Whole words only: an interest of "art" must not match a category of
 * "partner". Both sides are normalised, and a multi-word interest matches when
 * the category is one of its words and the other way round.
 */
function matchesInterest(category: string | undefined, interest: string): boolean {
  const c = normalizeTopic(category);
  if (!c) return false;
  return c === interest || c.split(" ").includes(interest) || interest.split(" ").includes(c);
}

function greeting(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function firstName(user: SessionUser | null): string {
  return user?.firstName?.trim() || user?.username?.trim() || "there";
}

/** The profile fields that make a profile useful to other people. */
function profileGaps(user: SessionUser | null): { label: string; done: boolean }[] {
  const p = user?.profile;
  return [
    { label: "Add a profile photo", done: Boolean(p?.avatar) },
    { label: "Write a short bio", done: Boolean(p?.bio?.trim()) },
    { label: "Add your institution", done: Boolean(p?.institution?.trim()) },
    { label: "Add your course and year", done: Boolean(p?.course?.trim() && p?.year?.trim()) },
    { label: "Pick a few interests", done: Boolean(p?.interests?.length) },
    { label: "Choose a username", done: Boolean(user?.username?.trim()) },
    { label: "Verify your email", done: Boolean(user?.emailVerified ?? user?.verified) },
  ];
}

function formatDay(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

export default function DashboardPage() {
  const { user, ready } = useSessionUser();

  const [tickets, setTickets] = useState<TicketRow[] | null>(null);
  const [registrations, setRegistrations] = useState<number | null>(null);
  const [pool, setPool] = useState<EventCardData[] | null>(null);
  const [recents, setRecents] = useState<RecentEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [checklistDismissed, setChecklistDismissed] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    const [ticketResult, registrationResult, eventResult] = await Promise.allSettled([
      api.get("/tickets/user-tickets"),
      api.get("/registration/user/events"),
      fetchEventsWithCounts({ type: "upcoming", limit: TRENDING_POOL }),
    ]);

    // The page is useful with any subset of these, so each failure only
    // empties its own section. `error` is for the case where nothing arrived.
    setTickets(ticketResult.status === "fulfilled" ? ticketResult.value.data?.tickets ?? [] : []);
    setRegistrations(registrationResult.status === "fulfilled" ? (registrationResult.value.data?.events ?? []).length : 0);
    setPool(eventResult.status === "fulfilled" ? eventResult.value.events : []);
    setError([ticketResult, registrationResult, eventResult].every((r) => r.status === "rejected"));
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!user) {
      setLoading(false);
      return;
    }
    setRecents(readRecentlyViewed());
    try {
      setChecklistDismissed(localStorage.getItem(DISMISS_KEY) === "1");
    } catch {
      setChecklistDismissed(false);
    }
    void load();
  }, [ready, user, load]);

  const gaps = useMemo(() => profileGaps(user), [user]);
  const completion = useMemo(() => Math.round((gaps.filter((g) => g.done).length / gaps.length) * 100), [gaps]);
  const missing = gaps.filter((g) => !g.done);

  const upcomingTickets = useMemo(() => {
    const now = Date.now();
    return (tickets ?? [])
      .filter((t) => t.eventId && new Date(t.eventId.endDate ?? t.eventId.startDate ?? 0).getTime() >= now)
      .sort((a, b) => new Date(a.eventId!.startDate ?? 0).getTime() - new Date(b.eventId!.startDate ?? 0).getTime());
  }, [tickets]);
  const nextTicket = upcomingTickets[0];

  const steps = useMemo(
    () => [
      { label: "Verify your email", done: Boolean(user?.emailVerified ?? user?.verified), href: "/verify-email" },
      { label: "Complete your profile", done: completion === 100, href: "/user/profile" },
      { label: "Register for an event", done: (registrations ?? 0) > 0, href: "/events" },
      { label: "Get your first ticket", done: (tickets?.length ?? 0) > 0, href: "/user/registrations" },
    ],
    [user, completion, registrations, tickets]
  );
  const checklistDone = steps.every((s) => s.done);

  /** Most registered first — the same pool the page fetched once. */
  const trending = useMemo(() => {
    if (!pool) return null;
    return [...pool]
      .sort((a, b) => (b.registrationCount ?? b.participantCount ?? 0) - (a.registrationCount ?? a.participantCount ?? 0))
      .slice(0, TRENDING_SHOWN);
  }, [pool]);

  const interests = useMemo(
    () => (user?.profile?.interests ?? []).map(normalizeTopic).filter(Boolean),
    [user]
  );

  /**
   * "For you": upcoming events in a category the person picked, that are not
   * already on the page (trending) and that they do not already hold a ticket
   * for. It is a filter over the same request — no second round trip, and no
   * ranking model pretending to know more than the interests they chose.
   */
  const recommended = useMemo(() => {
    if (!pool || interests.length === 0) return [];
    const shown = new Set((trending ?? []).map((e) => e._id));
    const ticketed = new Set((tickets ?? []).map((t) => t.eventId?._id).filter(Boolean));
    return pool
      .filter((e) => !shown.has(e._id) && !ticketed.has(e._id))
      .filter((e) => interests.some((interest) => matchesInterest(e.category, interest)))
      .slice(0, RECOMMENDED_SHOWN);
  }, [pool, interests, trending, tickets]);

  /** The interests that actually produced a match, for the section's subtitle. */
  const matchedInterests = useMemo(
    () => interests.filter((interest) => recommended.some((e) => matchesInterest(e.category, interest))),
    [interests, recommended]
  );

  if (ready && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16">
        <SignInRequired title="Your dashboard" description="Sign in to see your tickets, registrations and recommendations." />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 lg:py-8">
      <header className="mb-6">
        <h1 className="text-[24px] font-bold tracking-[-0.015em] text-foreground sm:text-[28px]">
          {greeting()}, {firstName(user)}
        </h1>
        <p className="mt-1 text-[13px] text-muted-foreground">Your tickets, your profile and what is coming up.</p>
      </header>

      {/* ── At a glance ── */}
      <div className="grid grid-cols-3 gap-3">
        <Stat label="Upcoming tickets" value={loading ? null : upcomingTickets.length} href="/user/registrations" icon={Ticket} />
        <Stat label="Registrations" value={loading ? null : registrations ?? 0} href="/user/registrations" icon={CalendarDays} />
        <Stat label="Profile complete" value={loading ? null : completion} suffix="%" href="/user/profile" icon={UserCheck} />
      </div>

      {error ? (
        <ErrorState className="mt-6" title="Couldn't load your dashboard" description="Check your connection and try again." onRetry={load} />
      ) : (
        <>
          {/* ── Next up ── */}
          <section className="mt-8" aria-labelledby="next-up">
            <h2 id="next-up" className="mb-3 text-[16px] font-semibold text-foreground">
              Next up
            </h2>
            {loading ? (
              <Skeleton className="h-28 w-full rounded-[16px]" />
            ) : nextTicket?.eventId ? (
              <div className="flex flex-col gap-4 rounded-[16px] border border-border bg-card p-4 shadow-card sm:flex-row sm:items-center sm:p-5">
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.04em] text-primary">You have a ticket</p>
                  <h3 className="mt-1 truncate text-[17px] font-semibold text-foreground">{nextTicket.eventId.title}</h3>
                  <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
                    {nextTicket.eventId.startDate ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {formatDay(nextTicket.eventId.startDate)}
                      </span>
                    ) : null}
                    {nextTicket.eventId.venue ? (
                      <span className="inline-flex items-center gap-1.5">
                        <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                        {nextTicket.eventId.venue}
                      </span>
                    ) : null}
                  </div>
                </div>
                <Button asChild size="sm" className="shrink-0">
                  <Link href={`/events/${nextTicket.eventId.slug ?? nextTicket.eventId._id}`}>
                    <QrCode className="mr-2 h-4 w-4" aria-hidden="true" />
                    Open ticket
                  </Link>
                </Button>
              </div>
            ) : (
              <EmptyState
                compact
                icon={Ticket}
                title="No upcoming tickets"
                description="Register for an event and the QR ticket shows up here."
                action={
                  <Link href="/events" className="text-[13px] font-semibold text-primary hover:underline">
                    Browse events →
                  </Link>
                }
              />
            )}
          </section>

          {/* ── Onboarding checklist ── */}
          {!checklistDismissed && !checklistDone ? (
            <section className="mt-8" aria-labelledby="getting-started">
              <div className="rounded-[16px] border border-border bg-card p-4 shadow-card sm:p-5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 id="getting-started" className="flex items-center gap-2 text-[16px] font-semibold text-foreground">
                      <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
                      Getting started
                    </h2>
                    <p className="mt-0.5 text-[12px] text-muted-foreground">
                      {steps.filter((s) => s.done).length} of {steps.length} done
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Dismiss the checklist"
                    onClick={() => {
                      setChecklistDismissed(true);
                      try {
                        localStorage.setItem(DISMISS_KEY, "1");
                      } catch {
                        /* it will simply be shown again next time */
                      }
                    }}
                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
                <ul className="mt-3 space-y-1">
                  {steps.map((step) => (
                    <li key={step.label}>
                      <Link
                        href={step.href}
                        className={cn(
                          "flex items-center gap-2.5 rounded-[10px] px-2 py-2 text-[13px] transition-colors hover:bg-muted",
                          step.done ? "text-muted-foreground" : "font-medium text-foreground"
                        )}
                      >
                        {step.done ? (
                          <Check className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
                        ) : (
                          <Circle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        )}
                        <span className={cn(step.done && "line-through")}>{step.label}</span>
                        {!step.done ? <ArrowRight className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" /> : null}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : null}

          {/* ── Profile completion ── */}
          {completion < 100 ? (
            <section className="mt-8" aria-labelledby="profile-completion">
              <div className="rounded-[16px] border border-border bg-card p-4 shadow-card sm:p-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 id="profile-completion" className="text-[16px] font-semibold text-foreground">
                    Finish your profile
                  </h2>
                  <span className="text-[12px] font-semibold text-muted-foreground">{completion}%</span>
                </div>
                <div
                  role="progressbar"
                  aria-valuenow={completion}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="Profile completion"
                  className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
                >
                  <div className="h-full rounded-full bg-primary transition-all duration-500" style={{ width: `${completion}%` }} />
                </div>
                <ul className="mt-3 flex flex-wrap gap-2">
                  {missing.slice(0, 3).map((gap) => (
                    <li key={gap.label}>
                      <Link
                        href="/user/profile"
                        className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-[12px] text-foreground transition-colors hover:border-primary/50 hover:bg-muted"
                      >
                        {gap.label}
                        <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : null}

          {/* ── For you ── */}
          {!loading && recommended.length > 0 ? (
            <section className="mt-8" aria-labelledby="for-you">
              <div className="mb-3 flex items-end justify-between">
                <div>
                  <h2 id="for-you" className="flex items-center gap-2 text-[16px] font-semibold text-foreground">
                    <Wand2 className="h-4 w-4 text-primary" aria-hidden="true" />
                    For you
                  </h2>
                  <p className="mt-0.5 text-[12px] text-muted-foreground">
                    Because you picked {matchedInterests.join(", ")}
                  </p>
                </div>
                <Link href="/user/profile" className="text-[12px] font-medium text-primary hover:underline">
                  Edit interests
                </Link>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {recommended.map((event) => (
                  <EventCard key={event._id} event={event} />
                ))}
              </div>
            </section>
          ) : null}

          {/* ── Trending ── */}
          <section className="mt-8" aria-labelledby="trending">
            <div className="mb-3 flex items-end justify-between">
              <h2 id="trending" className="flex items-center gap-2 text-[16px] font-semibold text-foreground">
                <TrendingUp className="h-4 w-4 text-primary" aria-hidden="true" />
                Most registered right now
              </h2>
              <Link href="/events" className="text-[12px] font-medium text-primary hover:underline">
                See all
              </Link>
            </div>
            {loading ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <EventCardSkeleton />
                <EventCardSkeleton />
                <EventCardSkeleton />
              </div>
            ) : trending && trending.length > 0 ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {trending.map((event) => (
                  <EventCard key={event._id} event={event} />
                ))}
              </div>
            ) : (
              <EmptyState compact icon={CalendarDays} title="Nothing upcoming yet" description="New events will appear here as organizers publish them." />
            )}
          </section>

          {/* ── Recently viewed ── */}
          {recents.length > 0 ? (
            <section className="mt-8" aria-labelledby="recently-viewed">
              <div className="mb-3 flex items-end justify-between">
                <h2 id="recently-viewed" className="text-[16px] font-semibold text-foreground">
                  Recently viewed
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    clearRecentlyViewed();
                    setRecents([]);
                  }}
                  className="text-[12px] text-muted-foreground hover:text-foreground"
                >
                  Clear
                </button>
              </div>
              <ul className="grid gap-2 sm:grid-cols-2">
                {recents.slice(0, 6).map((event) => (
                  <li key={event._id}>
                    <Link
                      href={`/events/${event.slug}`}
                      className="flex items-center gap-3 rounded-[12px] border border-border bg-card p-3 transition-colors hover:border-primary/40 hover:bg-muted/40"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-foreground">{event.title}</span>
                        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                          {[formatDay(event.startDate), event.venue].filter(Boolean).join(" · ") || "Event"}
                        </span>
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  suffix,
  href,
  icon: Icon,
}: {
  label: string;
  value: number | null;
  suffix?: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <Link
      href={href}
      className="rounded-[14px] border border-border bg-card p-3 shadow-card transition-colors hover:border-primary/40 sm:p-4"
    >
      <div className="flex items-center gap-2 text-muted-foreground">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate text-[11px] font-medium">{label}</span>
      </div>
      <p className="mt-1.5 text-[22px] font-bold tabular-nums leading-none text-foreground sm:text-[26px]">
        {value === null ? <span className="inline-block h-6 w-10 animate-pulse rounded bg-muted align-middle" /> : value}
        {value !== null && suffix ? <span className="ml-0.5 text-[14px] font-semibold text-muted-foreground">{suffix}</span> : null}
      </p>
    </Link>
  );
}
