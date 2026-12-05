"use client";

import { SearchBar } from "@/components/search/search-bar";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "@/lib/toast";
import {
  Bell,
  Building2,
  CalendarDays,
  ChevronUp,
  Clock3,
  Compass,
  Home,
  LayoutDashboard,
  LogOut,
  MessageCircle,
  Moon,
  Newspaper,
  Plus,
  Search,
  Sparkles,
  Sun,
  Ticket,
  UserRound,
  Archive,
  Bookmark,
  Heart,
  UsersRound,
} from "lucide-react";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import { useTheme } from "@/context/ThemeContext";
import { initialsOf, useSessionUser } from "@/components/shell/use-session-user";
import { useLogout } from "@/components/shell/use-logout";
import { AccountMenu, AccountAvatar } from "@/components/shell/account-menu";
import { cn } from "@/lib/utils";
import { ComposerProvider, useComposer } from "@/components/post/composer-provider";
import { MessagesNavLink } from "@/components/shell/messages-link";
import { CommandBar, CommandBarFab, CommandBarTrigger } from "@/components/shell/command-bar";
import { OfflineBanner } from "@/components/shell/offline-banner";
import { UserAvatar } from "@/components/user-avatar";
import { api } from "@/utils/api";
import { useSignedIn } from "@/utils/session";

/* ──────────────────────────────────────────────────────────
   EventHub social application shell
   Desktop: left sidebar + top search bar
   Mobile:  top bar + bottom navigation
   Only links with real routes are enabled — unbuilt areas
   surface an honest "coming soon" state.
   ────────────────────────────────────────────────────────── */

type NavItem = {
  name: string;
  href: string | null;
  icon: React.ComponentType<{ className?: string }>;
  exact?: boolean;
  /** Needs an account. Hidden from guests so the sidebar only offers what works. */
  private?: boolean;
};

const MAIN_NAV: NavItem[] = [
  { name: "Home", href: "/", icon: Home, exact: true },
  { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard, private: true },
  { name: "Explore", href: "/explore", icon: Compass },
  { name: "Events", href: "/events", icon: CalendarDays },
  { name: "Communities", href: "/communities", icon: UsersRound },
  { name: "Messages", href: "/messages", icon: MessageCircle, private: true },
  { name: "Notifications", href: "/notifications", icon: Bell, private: true },
];

const MY_EVENTS_NAV = [
  { name: "Upcoming", href: "/user/registrations?tab=upcoming", icon: CalendarDays, match: "/user/registrations" },
  { name: "Past", href: "/user/registrations?tab=past", icon: Clock3, match: "/user/registrations" },
];


/**
 * The composer is hosted here, inside the shell, so every route that renders the
 * shell can open it — feed, messages, profile, communities, events. A surface
 * that did not want it simply is not inside the shell.
 */
export default function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <ComposerProvider>
      <ShellChrome>{children}</ShellChrome>
    </ComposerProvider>
  );
}


/* ── Create menu content — stable component type (never re-created per render)
   Previously CreateMenu was defined inside ShellChrome as a new function every
   render, causing React to see a new component type and unmount/remount the
   Radix DropdownMenu. That remount can confuse hook ordering in concurrent mode
   and was a suspect for #310. Now the outer component is stable. */
function CreateMenuContent({
  children,
  placement = "bottom",
  align = "end",
  onCreateEvent,
  onCreatePost,
  onCreateStory,
  onCreateCommunity,
}: {
  children: React.ReactNode;
  placement?: "top" | "bottom";
  align?: "start" | "center" | "end";
  onCreateEvent: () => void;
  onCreatePost: () => void;
  onCreateStory: () => void;
  onCreateCommunity: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        side={placement}
        align={align}
        sideOffset={10}
        collisionPadding={8}
        className="w-52"
      >
        <DropdownMenuItem onClick={onCreateEvent} className="gap-2.5 py-2.5">
          <Sparkles className="h-4 w-4 text-primary" />
          <div>
            <div className="text-sm font-semibold">Create Event</div>
            <div className="text-[11px] text-muted-foreground">Set up a new event</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCreatePost} className="gap-2.5 py-2.5">
          <Newspaper className="h-4 w-4 text-muted-foreground" />
          <div>
            <div className="text-sm font-semibold">Create Post</div>
            <div className="text-[11px] text-muted-foreground">Share something with your followers</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCreateStory} className="gap-2.5 py-2.5">
          <span className="material-symbols-outlined text-[18px] leading-none text-foreground">add_photo_alternate</span>
          <div>
            <div className="text-sm font-semibold">Create Story</div>
            <div className="text-[11px] text-muted-foreground">Post a 9:16 photo or video for 24 hours</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCreateCommunity} className="gap-2.5 py-2.5">
          <UsersRound className="h-4 w-4 text-muted-foreground" />
          <div>
            <div className="text-sm font-semibold">Create Community</div>
            <div className="text-[11px] text-muted-foreground">Start a space for your people</div>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShellChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  /* Part 10 — /messages needs the shell to step aside (see the <main> and
   * <nav> comments below). Two distinct flags, because the inbox and an open
   * conversation need different treatment: the inbox keeps the bottom nav,
   * the conversation hides it. */
  const isMessagesRoute = pathname?.startsWith("/messages") ?? false;
  const isChatRoute = /^\/messages\/[^/]+$/.test(pathname ?? "");
  const router = useRouter();
  const { user, role, ready } = useSessionUser();
  const { open: openComposer, openStory } = useComposer();
  const { theme, toggleTheme } = useTheme();

  /* Account-only destinations (Messages, Notifications, My events, the account
     menu). Kept visible until the session has been read from storage so a
     signed-in user never sees the guest navigation flash in and out. */
  const showAccountNav = !ready || Boolean(user);

  /* Wake the API as soon as the app boots.
   *
   * The backend is hosted on Render, which suspends an idle instance; the
   * first request after a quiet period waits for a cold start. That delay was
   * landing on the user's first tap — opening Messages, of all things, which
   * is exactly where "chats load slowly" was reported. Pinging a cheap
   * endpoint while the user looks at the home screen means the instance is
   * usually warm before any real request is made.
   *
   * Deliberately once per page load, silent, and non-blocking. If it fails,
   * nothing is reported — the real request will surface any genuine problem. */
  const [communities, setCommunities] = useState<{ _id: string; name: string; slug: string; logoUrl?: string }[]>([]);

  /* Sign-out lives in one hook — the account menu and Settings must not be two
     different sign-outs (§13). The cache-clearing order is explained there. */
  const handleLogout = useLogout();

  useEffect(() => {
    api.get("/health").catch(() => {});
  }, []);

  // Communities = organizations the user follows (real follows only).
  // Keyed on the user id only: this list does not change between routes, and
  // refetching it on every navigation was one wasted request per page view.
  const signedIn = useSignedIn();

  useEffect(() => {
    if (!signedIn) {
      setCommunities([]);
      return;
    }
    api
      .get("/organizations/mine/followed")
      .then((res) => setCommunities(res.data?.organizations || []))
      .catch(() => setCommunities([]));
  }, [user?._id, signedIn]);

  const handleCreateEvent = () => {
    if (!role) {
      router.push("/login?returnUrl=%2Fadmin%2Fevents%2Fcreate");
      return;
    }
    if (role === "admin") {
      router.push("/admin/events/create");
    } else {
      toast.info("Organizer access is required to create events.", {
        description: "Ask the EventHub team to upgrade your account.",
      });
    }
  };

  const isActive = (item: NavItem) =>
    item.exact ? pathname === "/" : Boolean(item.href && pathname.startsWith(item.href));

  const CreateMenu = ({
    children,
    placement = "bottom",
    align = "end",
  }: {
    children: React.ReactNode;
    placement?: "top" | "bottom";
    align?: "start" | "center" | "end";
  }) => (
    <CreateMenuContent
      placement={placement}
      align={align}
      onCreateEvent={handleCreateEvent}
      onCreatePost={openComposer}
      onCreateStory={openStory}
      onCreateCommunity={() => router.push("/communities")}
    >
      {children}
    </CreateMenuContent>
  );

  return (
    /* `min-h-screen` is `min-height: 100vh` — and on a phone `100vh` is the
       viewport WITH the browser's toolbars hidden, i.e. TALLER than what the
       user can actually see. Every route whose content is exactly one visible
       viewport tall (the conversation page is `h-[100dvh]`) was therefore
       inside a box with a 100vh minimum: the document grew taller than the
       screen, the page itself became scrollable, and the chat composer could
       be pushed below the fold — the "chat doesn't fit the viewport" symptom.
       `min-h-[100dvh]` tracks the dynamic viewport instead, so the minimum
       matches the visible area. `min-h-screen` stays as the first declaration
       as the fallback for engines without `dvh`; on desktop the two are
       identical, so nothing changes there. */
    <div className="min-h-screen min-h-[100dvh] bg-background">
      {/* ══ Desktop sidebar ═════════════════════════════════ */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-border bg-card lg:flex">
        <div className="flex h-14 items-center border-b border-border px-5">
          <Link href="/" aria-label="EventHub home">
            <Logo size={40} />
          </Link>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4">
          <ul className="space-y-0.5">
            {MAIN_NAV.filter((item) => !item.private || showAccountNav).map((item) => (
              <li key={item.name}>
                <Link
                  href={item.href!}
                  className={cn(
                    "flex items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium transition-colors",
                    isActive(item)
                      ? "bg-primary/10 font-semibold text-[#1D4ED8] dark:text-primary"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  <item.icon className="h-[18px] w-[18px]" />
                  {item.name}
                </Link>
              </li>
            ))}
          </ul>

          {/* MY EVENTS — account-only, so guests are not sent to the login page
              by a sidebar link */}
          {showAccountNav && (
            <>
              <p className="mb-1.5 mt-6 px-3.5 text-[11px] font-bold uppercase tracking-widest text-muted-foreground">
                My events
              </p>
              <ul className="space-y-0.5">
                {MY_EVENTS_NAV.map((item) => (
                  <li key={item.name}>
                    <Link
                      href={item.href}
                      className={cn(
                        "flex items-center gap-3 rounded-lg px-3.5 py-2 text-[13px] font-medium transition-colors",
                        pathname.startsWith(item.match)
                          ? "bg-primary/10 font-semibold text-[#1D4ED8] dark:text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      <item.icon className="h-4 w-4" />
                      {item.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}

          {/* COMMUNITIES — only real follows */}
          {communities.length > 0 && (
            <>
              <p className="mb-1.5 mt-6 px-3.5 text-[11px] font-bold uppercase tracking-widest text-muted-foreground">
                Communities
              </p>
              <ul className="space-y-0.5">
                {communities.slice(0, 4).map((org) => (
                  <li key={org._id}>
                    <Link
                      href={`/organizations/${org.slug}`}
                      className={cn(
                        "flex items-center gap-3 rounded-lg px-3.5 py-2 text-[13px] font-medium transition-colors",
                        pathname === `/organizations/${org.slug}`
                          ? "bg-primary/10 font-semibold text-[#1D4ED8] dark:text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      {org.logoUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={org.logoUrl} alt="" className="h-6 w-6 rounded-md object-cover" />
                      ) : (
                        <Building2 className="h-4 w-4" />
                      )}
                      <span className="truncate">{org.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </nav>

        {/* Account */}
        <div className="border-t border-border p-3">
          {showAccountNav ? (
            <AccountMenu>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted"
              >
                <AccountAvatar />
                <span className="min-w-0 flex-1">
                  {/* Optional chaining: for the one render before the session is
                      read from storage this block is shown with no user yet. */}
                  <span className="block truncate text-sm font-semibold text-foreground">
                    {user?.firstName} {user?.lastName}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    @{user?.username || user?.email?.split("@")[0]}
                  </span>
                </span>
                <ChevronUp className="h-4 w-4 shrink-0 text-muted-foreground" />
              </button>
            </AccountMenu>
          ) : (
            <div className="flex gap-2">
              <Button asChild variant="outline" size="sm" className="flex-1">
                <Link href="/login">Sign in</Link>
              </Button>
              <Button asChild size="sm" className="flex-1">
                <Link href="/signup">Join</Link>
              </Button>
            </div>
          )}
        </div>
      </aside>

      {/* ══ Content column ══════════════════════════════════ */}
      <div className="lg:pl-60">
        {/* Top bar */}
        {/* ── Top bar — DESKTOP ONLY (lg and up) ──────────────────────────
         * On a phone this 56px row + the page's own header stacked into
         * ~110px of chrome above every screen, and on an open conversation it
         * pushed the composer down. Every control it held is reachable on
         * mobile without it:
         *   Messages      → bottom nav item, with its unread badge
         *   Notifications → the home header's bell (phone), this bar (desktop)
         *   Create        → the bottom nav's create button
         *   Search        → bottom nav item (the feed's own field was removed
         *                   in Part 14 §9), with trending on /search
         *   Theme         → the account menu
         *   Profile       → the bottom nav's Profile
         * Nothing is orphaned by removing it, which is the only reason this
         * is safe to do. */}
        <header className="sticky top-0 z-30 hidden border-b border-border bg-background/85 backdrop-blur-md lg:block">
          <div className="flex h-14 items-center gap-3 px-4 sm:px-6">
            {/* Global search (Phase 11) — live dropdown + full page */}
            <SearchBar />
            <CommandBarTrigger className="shrink-0" />

            <div className="ml-auto flex items-center gap-1 sm:ml-0">
              {/* Inbox at topmost right corner — replaces the alert/bell.
                  Bell now lives only in sidebar nav (Notifications) and inside
                  the account menu, not as a duplicate header icon. */}
              <ThemeToggle />

              <CreateMenu>
                <Button size="sm" className="ml-1 hidden gap-1.5 sm:inline-flex">
                  <Plus className="h-4 w-4" /> Create
                </Button>
              </CreateMenu>

              <MessagesNavLink />

              {/* Mobile search link */}
              <Link
                href="/search"
                aria-label="Search EventHub"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:hidden"
              >
                <Search className="h-5 w-5" />
              </Link>

              {/* Account (desktop). A guest gets a sign-in button rather than an
                  avatar opening a menu of pages they cannot use. */}
              <div className="hidden lg:block">
                {showAccountNav ? (
                  <AccountMenu>
                    <button
                      type="button"
                      /* Named by its content, not by aria-label: the avatar's
                         initials are visible text, and a voice-control user
                         says what they see. With aria-label="Account menu" the
                         name did not contain them (WCAG 2.5.3). */
                      className="ml-1 rounded-full ring-offset-2 transition-all hover:ring-2 hover:ring-primary/40"
                    >
                      <AccountAvatar />
                      <span className="sr-only">Account menu</span>
                    </button>
                  </AccountMenu>
                ) : (
                  <Button asChild size="sm" variant="outline" className="ml-1">
                    <Link href="/login">Sign in</Link>
                  </Button>
                )}
              </div>
            </div>
          </div>
        </header>

        {/* Part 10 §2, §30 — Messages owns its own viewport maths.
         *
         * Every other page is a document that scrolls, so the shell reserves
         * bottom space for the fixed nav and the document flows past it. A
         * chat cannot work that way: its composer must sit at the bottom of
         * the screen, and any reserved padding puts it below the fold. So on
         * /messages the shell contributes NO padding and the page computes
         * its own height against the real viewport. */}
        <main className={cn(isMessagesRoute ? "pb-0" : "pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:pb-10 lg:pb-12")}>
          <OfflineBanner />
          {children}
        </main>
      </div>

      {/* ══ Mobile bottom navigation ═══════════════════════ */}
      <nav
        aria-label="Primary"
        /* Inside an open conversation the nav is hidden: the composer needs
           the bottom edge of the screen, and Back is the way out (§30). On
           the inbox it stays, so the five destinations are always one tap
           away (§32). */
        className={cn(
          "fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card/95 backdrop-blur-md",
          isChatRoute ? "hidden" : "lg:hidden"
        )}
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        {/* Five destinations. The bell used to sit here as a sixth item labelled
            "Alerts"; it is now in the phone header next to the greeting, where a
            notification indicator belongs — one tap from the top of the screen,
            leaving the bottom row to navigation only. */}
        <div className="grid grid-cols-5">
          <MobileNavItem icon={Home} label="Home" href="/" active={pathname === "/"} />
          {/* Mobile: Search replaces Discover — Explore already in desktop sidebar, no need twice */}
          <MobileNavItem
            icon={Search}
            label="Search"
            href="/search"
            active={pathname.startsWith("/search")}
          />

          {/* Create — visually strongest */}
          <div className="relative flex items-end justify-center pb-1">
            <CreateMenu placement="top" align="center">
              <button
                type="button"
                aria-label="Create"
                className="-mt-6 flex h-12 w-12 items-center justify-center rounded-full bg-gradient-to-br from-[#0070f0] to-[#5030f0] text-white shadow-lg shadow-primary/30 transition-transform active:scale-95"
              >
                <Plus className="h-6 w-6" />
              </button>
            </CreateMenu>
          </div>

          {/* Tickets — one tap from anywhere on mobile (Claude #3).
              A guest gets Events here instead: the public listing is the thing
              they came for, and this slot used to be a second link to /login. */}
          {showAccountNav ? (
            <MobileNavItem
              icon={Ticket}
              label="Tickets"
              href="/user/registrations"
              active={pathname.startsWith("/user/registrations")}
            />
          ) : (
            <MobileNavItem
              icon={CalendarDays}
              label="Events"
              href="/events"
              active={pathname.startsWith("/events")}
            />
          )}

          {/* Profile — avatar with dropdown (replaces Inbox in bottom nav).
              Inbox now lives at topmost right corner (header), per latest ask.
              Tapping avatar opens the account menu: Your Profile, My Organizations,
              Organizer Dashboard, Saved, Liked, Notifications, etc. */}
          {showAccountNav ? (
            <AccountMenu>
              <button
                type="button"
                /* Named by its content ("AR Profile menu"), not by an
                   aria-label that left the avatar's initials out of the name
                   (WCAG 2.5.3) — same fix as the desktop account button. */
                className={cn(
                  "relative flex min-w-0 flex-col items-center justify-center gap-0.5 pb-1.5 pt-2 transition-colors",
                  pathname.startsWith("/user/profile") ||
                    pathname.startsWith("/user/organizations") ||
                    pathname.startsWith("/admin") ||
                    pathname.startsWith("/saved") ||
                    pathname.startsWith("/liked") ||
                    pathname.startsWith("/archived")
                    ? "text-primary"
                    : "text-muted-foreground"
                )}
              >
                <span className="flex h-5 w-5 items-center justify-center overflow-hidden rounded-full ring-1 ring-border">
                  <AccountAvatar size={20} />
                </span>
                <span className="max-w-full truncate px-0.5 text-[10px] font-semibold">Profile</span>
                <span className="sr-only">menu</span>
              </button>
            </AccountMenu>
          ) : (
            <MobileNavItem icon={UserRound} label="Sign in" href="/login" active={false} />
          )}
        </div>
      </nav>

      {/* ⌘K from any route. Mounted once, at the root of the chrome, so its
          shortcut listener is never duplicated by a page that re-renders. */}
      <CommandBar />
      {/* The phone's way into the same bar — except inside a conversation,
          where the composer sits at the bottom edge. */}
      <CommandBarFab className={isChatRoute ? "hidden" : undefined} />
    </div>
  );
}

function MobileNavItem({
  icon: Icon,
  label,
  href,
  active,
  soon,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  href?: string;
  active: boolean;
  soon?: boolean;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <Icon className="h-5 w-5" />
      {/* Six destinations on a 320px screen is ~53px each, so a long label
          must truncate rather than widen its cell and push the row out. */}
      <span className="max-w-full truncate px-0.5 text-[10px] font-semibold">{label}</span>
      {soon && <span className="absolute right-3 top-1.5 h-1.5 w-1.5 rounded-full bg-primary/70" />}
    </>
  );

  if (soon || !href) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "relative flex flex-col items-center justify-center gap-0.5 pb-1.5 pt-2 text-muted-foreground",
          soon && "opacity-80"
        )}
      >
        {inner}
      </button>
    );
  }

  return (
    <Link
      href={href}
      className={cn(
        "relative flex flex-col items-center justify-center gap-0.5 pb-1.5 pt-2 transition-colors",
        active ? "text-primary" : "text-muted-foreground"
      )}
    >
      {inner}
    </Link>
  );
}
