"use client";

/**
 * The command bar (⌘K / Ctrl+K).
 *
 * Everything reachable in three keystrokes: jump to a page, run an action,
 * find an event, a person, an organization or a community. It exists because
 * the app has sixty-eight routes and two navigation surfaces, and neither of
 * them answers "where is the thing I want" for a user who already knows what
 * they want.
 *
 * What makes it a command bar rather than a search box:
 *   • keyboard throughout — ↑ ↓ move, Home/End jump, Enter runs, Esc closes,
 *     and the highlighted row is announced to assistive technology through
 *     aria-activedescendant, so the list is usable without ever touching a
 *     pointer;
 *   • commands and search results share one list, so "messages" can mean the
 *     page or a person called Messages;
 *   • the last five places opened from here are remembered on this device.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/utils/api";
import { useSessionUser } from "@/components/shell/use-session-user";
import { useLogout } from "@/components/shell/use-logout";
import { useTheme } from "@/context/ThemeContext";
import { cn } from "@/lib/utils";
import {
  ArrowRight,
  Bell,
  Bookmark,
  Building2,
  CalendarDays,
  Compass,
  Home,
  LayoutDashboard,
  Loader2,
  LogIn,
  LogOut,
  MessageCircle,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Ticket,
  User,
  Users,
} from "lucide-react";

type Icon = React.ComponentType<{ className?: string }>;

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: Icon;
  /** Navigate here. Mutually exclusive with `run`. */
  href?: string;
  /** Do this instead of navigating. */
  run?: () => void;
  /** Extra words a query may match — "logout" for "Sign out", and so on. */
  keywords?: string;
}

interface SearchResults {
  events: { _id: string; title: string; slug: string; venue?: string; startDate?: string }[];
  communities: { _id: string; name: string; slug: string; description?: string }[];
  people: { _id: string; firstName?: string; lastName?: string; username?: string }[];
  organizations: { _id: string; name: string; slug: string; handle?: string; city?: string }[];
}

const EMPTY_RESULTS: SearchResults = { events: [], communities: [], people: [], organizations: [] };
const RECENT_KEY = "eh.command-bar.recent";
const RECENT_LIMIT = 5;
/** A person's name is rarely typed in full; five rows per kind is plenty. */
const RESULT_LIMIT = 5;

function readRecents(): { label: string; href: string }[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r) => r && typeof r.label === "string" && typeof r.href === "string")
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

function rememberRecent(label: string, href: string) {
  try {
    const next = [{ label, href }, ...readRecents().filter((r) => r.href !== href)].slice(0, RECENT_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* private mode: the bar still works, it just forgets */
  }
}

/** Every whitespace-separated word must appear somewhere in the item. */
function matches(item: Item, query: string): boolean {
  const haystack = `${item.label} ${item.hint ?? ""} ${item.keywords ?? ""}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

export function CommandBar() {
  const router = useRouter();
  const { user, role } = useSessionUser();
  const logout = useLogout();
  const { theme, toggleTheme } = useTheme();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults>(EMPTY_RESULTS);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [recents, setRecents] = useState<{ label: string; href: string }[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  /* ⌘K / Ctrl+K from anywhere, plus a custom event so any button can open it. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((wasOpen) => !wasOpen);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("eventhub:command-bar", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("eventhub:command-bar", onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setResults(EMPTY_RESULTS);
    setActive(0);
    setRecents(readRecents());
  }, [open]);

  /* Debounced search. Two characters is where a query starts meaning
     something; one keystroke would ask the server about "a" and "ab". */
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) {
      setResults(EMPTY_RESULTS);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      api
        .get("/search", { params: { q, type: "all", limit: RESULT_LIMIT } })
        .then((response) => {
          if (cancelled) return;
          const data = response.data || {};
          setResults({
            events: (data.events || []).slice(0, RESULT_LIMIT),
            communities: (data.communities || []).slice(0, RESULT_LIMIT),
            people: (data.people || []).slice(0, RESULT_LIMIT),
            organizations: (data.organizations || []).slice(0, RESULT_LIMIT),
          });
        })
        .catch(() => {
          if (!cancelled) setResults(EMPTY_RESULTS);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, open]);

  const commands = useMemo<Item[]>(() => {
    const signedIn = Boolean(user);
    const go = (group: string, label: string, href: string, icon: Icon, keywords?: string): Item => ({
      id: `go:${href}`,
      group,
      label,
      icon,
      href,
      keywords,
    });

    const actions: Item[] = [
      {
        id: "action:theme",
        group: "Actions",
        label: theme === "dark" ? "Switch to light mode" : "Switch to dark mode",
        icon: theme === "dark" ? Sun : Moon,
        run: toggleTheme,
        keywords: "theme dark light appearance",
      },
      {
        id: "action:org",
        group: "Actions",
        label: "Register an organization",
        icon: Plus,
        href: "/organizations/register",
        keywords: "create host new",
      },
    ];
    if (role === "admin") {
      actions.push({
        id: "action:create-event",
        group: "Actions",
        label: "Create an event",
        icon: Plus,
        href: "/admin/events/create",
        keywords: "new publish",
      });
    }
    if (signedIn) {
      actions.push({
        id: "action:logout",
        group: "Actions",
        label: "Sign out",
        icon: LogOut,
        run: logout,
        keywords: "logout leave",
      });
    } else {
      actions.push({
        id: "action:login",
        group: "Actions",
        label: "Sign in",
        icon: LogIn,
        href: "/login",
        keywords: "login account",
      });
    }

    const navigate: Item[] = [
      go("Go to", "Home", "/", Home, "feed"),
      go("Go to", "Explore", "/explore", Compass, "discover"),
      go("Go to", "Events", "/events", CalendarDays, "discover calendar"),
      go("Go to", "Organizations", "/organizations", Building2),
      go("Go to", "Communities", "/communities", Users),
      go("Go to", "Search", "/search", Search, "find"),
    ];
    if (signedIn) {
      navigate.push(
        go("Go to", "Dashboard", "/dashboard", LayoutDashboard, "home overview tickets"),
        go("Go to", "Messages", "/messages", MessageCircle, "chat inbox dm"),
        go("Go to", "Notifications", "/notifications", Bell, "alerts"),
        go("Go to", "Saved", "/saved", Bookmark, "bookmarks"),
        go("Go to", "My registrations", "/user/registrations", Ticket, "tickets events"),
        go("Go to", "Profile", "/user/profile", User, "account me"),
        go("Go to", "Settings", "/user/settings", Settings, "preferences security")
      );
    }
    return [...actions, ...navigate];
  }, [user, role, theme, toggleTheme, logout]);

  const items = useMemo<Item[]>(() => {
    const q = query.trim();

    if (!q) {
      const recent: Item[] = recents.map((r) => ({
        id: `recent:${r.href}`,
        group: "Recent",
        label: r.label,
        icon: ArrowRight,
        href: r.href,
      }));
      return [...recent, ...commands];
    }

    const found: Item[] = [];
    for (const event of results.events) {
      found.push({
        id: `event:${event._id}`,
        group: "Events",
        label: event.title,
        hint: event.venue,
        icon: CalendarDays,
        href: `/events/${event.slug}`,
      });
    }
    for (const person of results.people) {
      const name = [person.firstName, person.lastName].filter(Boolean).join(" ") || person.username || "Someone";
      found.push({
        id: `person:${person._id}`,
        group: "People",
        label: name,
        hint: person.username ? `@${person.username}` : undefined,
        icon: User,
        href: `/profile/${person._id}`,
      });
    }
    for (const organization of results.organizations) {
      found.push({
        id: `org:${organization._id}`,
        group: "Organizations",
        label: organization.name,
        hint: organization.handle ? `@${organization.handle}` : organization.city,
        icon: Building2,
        href: `/organizations/${organization.slug}`,
      });
    }
    for (const community of results.communities) {
      found.push({
        id: `community:${community._id}`,
        group: "Communities",
        label: community.name,
        hint: community.description,
        icon: Users,
        href: `/communities/${community.slug}`,
      });
    }

    const everything = [...commands.filter((item) => matches(item, q)), ...found];
    /* "See all results" is the last row whenever there is a query, so the
       long tail is always one Enter away. */
    everything.push({
      id: `all:${q}`,
      group: "Search",
      label: `See all results for “${q}”`,
      icon: Search,
      href: `/search?q=${encodeURIComponent(q)}`,
    });
    return everything;
  }, [query, recents, commands, results]);

  /* A new list must start at the top, or Enter would run whatever happened to
     be highlighted in the previous one. */
  useEffect(() => {
    setActive(0);
  }, [query, results]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);

  const run = useCallback(
    (item: Item | undefined) => {
      if (!item) return;
      setOpen(false);
      if (item.href) {
        if (!item.id.startsWith("go:") && !item.id.startsWith("all:")) rememberRecent(item.label, item.href);
        router.push(item.href);
      } else {
        item.run?.();
      }
    },
    [router]
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActive(Math.max(0, items.length - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(items[active]);
    }
  };

  /* Render the list as groups, preserving the flat index for keyboard use. */
  const groups = useMemo(() => {
    const out: { name: string; rows: { item: Item; index: number }[] }[] = [];
    items.forEach((item, index) => {
      const last = out[out.length - 1];
      if (last && last.name === item.group) last.rows.push({ item, index });
      else out.push({ name: item.group, rows: [{ item, index }] });
    });
    return out;
  }, [items]);

  const nothingFound = query.trim().length >= 2 && !loading && groups.length === 1 && groups[0].name === "Search";

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          className="fixed left-1/2 top-[12vh] z-50 w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-[16px] border border-border bg-card text-card-foreground shadow-float focus:outline-none"
          onOpenAutoFocus={(event) => {
            // Radix focuses the first focusable element; make that the input.
            event.preventDefault();
            document.getElementById("command-bar-input")?.focus();
          }}
        >
          <DialogTitle className="sr-only">Command bar</DialogTitle>

          <div className="flex items-center gap-2.5 border-b border-border px-4">
            {loading ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            ) : (
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <input
              id="command-bar-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Search, jump to a page, or run an action…"
              aria-label="Search, jump to a page, or run an action"
              role="combobox"
              aria-expanded="true"
              aria-controls="command-bar-list"
              aria-autocomplete="list"
              aria-activedescendant={items[active] ? `command-bar-option-${active}` : undefined}
              autoComplete="off"
              spellCheck={false}
              className="h-12 w-full bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground"
            />
            <kbd className="hidden rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground sm:inline-block">
              Esc
            </kbd>
          </div>

          <div id="command-bar-list" ref={listRef} role="listbox" aria-label="Results" className="max-h-[56vh] overflow-y-auto p-2">
            {nothingFound ? (
              <p className="px-3 py-8 text-center text-[13px] text-muted-foreground">
                Nothing matched &ldquo;{query.trim()}&rdquo;.
              </p>
            ) : (
              groups.map((group) => (
                <div key={group.name} role="group" aria-label={group.name} className="mb-1 last:mb-0">
                  <div aria-hidden="true" className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                    {group.name}
                  </div>
                  {group.rows.map(({ item, index }) => {
                    const Icon = item.icon;
                    return (
                      <div
                        key={item.id}
                        id={`command-bar-option-${index}`}
                        role="option"
                        aria-selected={index === active}
                        data-index={index}
                        onMouseEnter={() => setActive(index)}
                        onClick={() => run(item)}
                        className={cn(
                          "flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-[13px]",
                          index === active ? "bg-muted text-foreground" : "text-foreground/90"
                        )}
                      >
                        <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-medium">{item.label}</span>
                          {item.hint ? <span className="ml-2 text-[12px] text-muted-foreground">{item.hint}</span> : null}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className="flex items-center gap-3 border-t border-border bg-muted/40 px-4 py-2 text-[11px] text-muted-foreground">
            <span>
              <kbd className="rounded border border-border bg-card px-1 py-0.5 text-[10px]">↑</kbd>{" "}
              <kbd className="rounded border border-border bg-card px-1 py-0.5 text-[10px]">↓</kbd> to move
            </span>
            <span>
              <kbd className="rounded border border-border bg-card px-1 py-0.5 text-[10px]">↵</kbd> to open
            </span>
            <span className="ml-auto hidden sm:inline">
              <kbd className="rounded border border-border bg-card px-1 py-0.5 text-[10px]">⌘K</kbd> anywhere
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

/** The header affordance: a search field that opens the bar. */
export function CommandBarTrigger({ className }: { className?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event("eventhub:command-bar"))}
      /* The visible text ("Jump to… ⌘K") has to be part of the accessible
         name, or someone using voice control cannot say what they see. */
      aria-label="Jump to… ⌘K — open the command bar"
      className={cn(
        "flex h-9 items-center gap-2 rounded-full border border-input bg-card px-3 text-[12px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground",
        className
      )}
    >
      <Search className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="hidden xl:inline">Jump to…</span>
      <kbd className="rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium">⌘K</kbd>
    </button>
  );
}

/**
 * The phone's way in.
 *
 * There is no ⌘K on a phone, and the desktop header that holds the trigger is
 * hidden below `lg`. Without this the bar was unreachable on a touch screen.
 * A floating button is the honest fix: 44×44 (the touch-target minimum), above
 * the bottom nav, and hidden inside an open conversation where the composer
 * owns the bottom edge.
 */
export function CommandBarFab({ className }: { className?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event("eventhub:command-bar"))}
      /* Icon only, so the accessible name is the whole name. */
      aria-label="Open quick jump"
      className={cn(
        "fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] right-4 z-30 flex h-11 w-11 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-lg transition-colors hover:border-primary/50 hover:text-foreground active:scale-95 lg:hidden",
        className
      )}
    >
      <Search className="h-5 w-5" aria-hidden="true" />
    </button>
  );
}
