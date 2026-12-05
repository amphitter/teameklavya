"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { toast } from "@/lib/toast";
import { api } from "@/utils/api";
import { PageLoader, ErrorState, EmptyState, Skeleton } from "@/components/states";
import { EventTabs } from "@/components/admin/event-tabs";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  ChevronDown,
  ChevronLeft,
  Clock3,
  Download,
  Search,
  UserCheck,
  Users,
} from "lucide-react";

interface Answer {
  fieldLabel: string;
  fieldType: string;
  value: any;
}
interface ResponseItem {
  _id: string;
  userId?: { firstName?: string; lastName?: string; email?: string; profile?: any };
  answers: Answer[];
  status: "confirmed" | "pending";
  createdAt: string;
}

/** One exportable column, as described by …/export/columns. */
interface ExportColumn {
  key: string;
  label: string;
  group: string;
  default: boolean;
}

const EXPORT_GROUPS = [
  { id: "participant", title: "Participant", hint: "Who registered" },
  { id: "registration", title: "Registration", hint: "When, and how it came in" },
  { id: "profile", title: "Profile", hint: "From the participant's account" },
  { id: "ticket", title: "Ticket & check-in", hint: "QR ticket status and attendance" },
  { id: "form", title: "Form answers", hint: "Every question a participant answered" },
];

/**
 * Debounce a fast-changing value (Part 5, §39).
 *
 * The participant search is now SERVER-side. Typing "hackathon" used to fire
 * a request per keystroke; this collapses a burst into one request once the
 * user pauses, and `load()` aborts any superseded request.
 */
function useDebounced<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

export default function EventRegistrationsPage() {
  const { id } = useParams<{ id: string }>();

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [event, setEvent] = useState<any>(null);
  const [responses, setResponses] = useState<ResponseItem[]>([]);
  const [stats, setStats] = useState<any>(null);

  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query, 300);
  const [statusFilter, setStatusFilter] = useState<"all" | "confirmed" | "pending">("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  // Export options: the columns this event offers and the admin's selection.
  const [exportOpen, setExportOpen] = useState(false);
  const [columns, setColumns] = useState<ExportColumn[]>([]);
  const [columnsLoading, setColumnsLoading] = useState(false);
  const [columnsError, setColumnsError] = useState(false);
  const [hasTickets, setHasTickets] = useState(true);
  /* null until the options have loaded once — then the admin's own choice,
     kept for as long as the page stays open. */
  const [selectedKeys, setSelectedKeys] = useState<string[] | null>(null);

  // Cursor pagination state (§7) — matches the backend page envelope.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  // Aborts an in-flight request when filters change, so a slow response for
  // an old query can never overwrite a newer one (§39 request cancellation).
  const inFlight = useRef<AbortController | null>(null);

  const fetchPage = useCallback(
    async (cursor: string | null) => {
      if (inFlight.current) inFlight.current.abort();
      const ctrl = new AbortController();
      inFlight.current = ctrl;

      try {
        const params: Record<string, string> = { limit: "50" };
        if (debouncedQuery.trim()) params.q = debouncedQuery.trim();
        if (statusFilter !== "all") params.status = statusFilter;
        if (cursor) params.cursor = cursor;

        const res = await api.get(`/registration/responses/${id}`, {
          params,
          signal: ctrl.signal,
        });

        const rows: ResponseItem[] = res.data?.items ?? res.data?.responses ?? [];
        setResponses((prev) => (cursor ? [...prev, ...rows] : rows));
        setNextCursor(res.data?.nextCursor ?? null);
        setHasMore(Boolean(res.data?.hasMore));
        return true;
      } catch (err: any) {
        if (err?.name === "CanceledError" || err?.code === "ERR_CANCELED") return false;
        if (!cursor) setError("Failed to load registrations");
        else toast.error("Couldn't load more participants");
        return false;
      }
    },
    [id, debouncedQuery, statusFilter]
  );

  // Initial load + reload whenever the filters change.
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);

    Promise.all([
      api.get(`/events/${id}`).catch(() => null),
      api.get(`/registration/responses/${id}/stats`).catch(() => null),
      fetchPage(null),
    ]).then(([evRes, statRes]) => {
      if (!alive) return;
      if (evRes?.data?.event) setEvent(evRes.data.event);
      if (statRes?.data?.stats) setStats(statRes.data.stats);
      setLoading(false);
    });

    return () => {
      alive = false;
    };
  }, [id, fetchPage]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    await fetchPage(nextCursor);
    setLoadingMore(false);
  };

  /**
   * Open the export dialog. The column list is re-read on every open so a
   * question added or removed since the last visit shows up; a selection the
   * admin already made is kept, minus any column that no longer exists.
   */
  const openExport = async () => {
    setExportOpen(true);
    setColumnsLoading(true);
    setColumnsError(false);
    try {
      const res = await api.get(`/registration/responses/${id}/export/columns`);
      const cols: ExportColumn[] = res.data?.columns ?? [];
      const available = new Set(cols.map((c) => c.key));
      setColumns(cols);
      setHasTickets(res.data?.hasTickets !== false);
      setSelectedKeys((prev) =>
        prev === null ? cols.filter((c) => c.default).map((c) => c.key) : prev.filter((k) => available.has(k))
      );
    } catch {
      setColumnsError(true);
    } finally {
      setColumnsLoading(false);
    }
  };

  const selected = selectedKeys ?? [];

  const toggleColumn = (key: string) =>
    setSelectedKeys((prev) => {
      const current = prev ?? [];
      return current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
    });

  const toggleGroup = (group: string) => {
    const keys = columns.filter((c) => c.group === group).map((c) => c.key);
    const allPicked = keys.every((k) => selected.includes(k));
    setSelectedKeys((prev) => {
      const current = prev ?? [];
      return allPicked ? current.filter((k) => !keys.includes(k)) : [...new Set([...current, ...keys])];
    });
  };

  const resetColumns = () => setSelectedKeys(columns.filter((c) => c.default).map((c) => c.key));

  const exportCsv = async () => {
    if (!selected.length) return;
    setExporting(true);
    try {
      // Repeated `columns` parameters, not a comma-joined string: a question
      // label may itself contain a comma.
      const query = new URLSearchParams();
      selected.forEach((key) => query.append("columns", key));
      const res = await api.get(`/registration/responses/${id}/export?${query.toString()}`, { responseType: "blob" });
      const url = URL.createObjectURL(
        res.data instanceof Blob ? res.data : new Blob([res.data], { type: "text/csv" })
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = `registrations-${event?.slug || id}-${new Date().toISOString().split("T")[0]}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success("CSV downloaded");
      setExportOpen(false);
    } catch (err: any) {
      // A blob response carries the server's JSON error as its body.
      let message = "Export failed";
      const data = err?.response?.data;
      if (data instanceof Blob) {
        try {
          const parsed = JSON.parse(await data.text());
          if (parsed?.message) message = parsed.message;
        } catch {
          /* not JSON — keep the generic message */
        }
      } else if (data?.message) {
        message = data.message;
      }
      toast.error(message);
    } finally {
      setExporting(false);
    }
  };

  if (loading) return <PageLoader label="Loading registrations…" />;
  if (error)
    return (
      <div className="space-y-4">
        <BackLink />
        <ErrorState title="Couldn't load registrations" description={error} onRetry={() => window.location.reload()} />
      </div>
    );

  // Totals come from the aggregate stats endpoint (§40) — never from the
  // length of the loaded page, which is capped at 50 rows.
  const total = stats?.totalRegistrations ?? responses.length;
  const confirmed = stats?.confirmedRegistrations ?? 0;
  const pending = stats?.pendingRegistrations ?? 0;
  const isFiltered = Boolean(debouncedQuery.trim()) || statusFilter !== "all";

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <Link href={`/admin/events`} className="inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground">
            <ChevronLeft className="h-3.5 w-3.5" /> All events
          </Link>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-foreground">Registrations</h1>
          <p className="text-sm text-muted-foreground">{event?.title || "Event"}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild className="min-h-11">
            <Link href={`/admin/events/${id}/scan`}>Scan tickets</Link>
          </Button>
          <Button onClick={openExport} disabled={total === 0} className="min-h-11">
            <Download className="mr-2 h-4 w-4" /> Export CSV
          </Button>
        </div>
      </div>

      {/* What goes into the CSV. The default is the export as it has always
          been; everything else — ticket/check-in, the built-in fields, a
          single question — is one tick away. */}
      <Dialog open={exportOpen} onOpenChange={(open) => !exporting && setExportOpen(open)}>
        <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Export registrations</DialogTitle>
            <DialogDescription>
              Choose what to include in the CSV. All {total} registration{total === 1 ? "" : "s"} are exported —
              the search and status filters on this page do not apply.
            </DialogDescription>
          </DialogHeader>

          {columnsLoading ? (
            <div className="space-y-3 py-2">
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
            </div>
          ) : columnsError ? (
            <div className="py-6 text-center">
              <p className="text-sm text-muted-foreground">Couldn&apos;t load the export options.</p>
              <Button variant="outline" size="sm" className="mt-3" onClick={openExport}>
                Try again
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {EXPORT_GROUPS.map((group) => {
                const cols = columns.filter((c) => c.group === group.id);
                if (!cols.length) return null;
                const picked = cols.filter((c) => selected.includes(c.key)).length;
                return (
                  <section key={group.id} className="rounded-xl border border-border p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-bold text-foreground">{group.title}</h3>
                        <p className="text-xs text-muted-foreground">{group.hint}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.id)}
                        className="shrink-0 rounded-md px-1.5 py-1 text-xs font-semibold text-primary hover:underline"
                      >
                        {picked === cols.length ? "Clear" : "Select all"}
                      </button>
                    </div>
                    <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                      {cols.map((c) => {
                        /* A question label may contain spaces or punctuation,
                           which an id must not — so ids come from the index. */
                        const domId = `export-${columns.indexOf(c)}`;
                        return (
                          <div
                            key={c.key}
                            className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border px-3 py-2 hover:bg-muted/40"
                          >
                            <Checkbox
                              id={domId}
                              checked={selected.includes(c.key)}
                              onCheckedChange={() => toggleColumn(c.key)}
                            />
                            <label
                              htmlFor={domId}
                              className="min-w-0 flex-1 cursor-pointer break-words text-sm text-foreground"
                            >
                              {c.label}
                            </label>
                          </div>
                        );
                      })}
                    </div>
                    {group.id === "ticket" && !hasTickets && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        No tickets have been issued for this event yet.
                      </p>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          <DialogFooter className="gap-2 sm:justify-between">
            <Button variant="ghost" size="sm" onClick={resetColumns} disabled={columnsLoading || !!columnsError || exporting}>
              Reset to defaults
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setExportOpen(false)} disabled={exporting}>
                Cancel
              </Button>
              <Button onClick={exportCsv} disabled={exporting || columnsLoading || !!columnsError || selected.length === 0}>
                <Download className="mr-2 h-4 w-4" />
                {exporting ? "Exporting…" : `Download CSV (${selected.length})`}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <EventTabs active="registrations" />

      {/* Stats chips — aggregate counts, independent of the current filter */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3">
        {[
          { label: "Total", value: total, icon: Users, cls: "text-primary bg-brand-light" },
          { label: "Confirmed", value: confirmed, icon: UserCheck, cls: "text-success bg-success-light" },
          { label: "Pending", value: pending, icon: Clock3, cls: "text-warning bg-warning-light" },
        ].map((s) => (
          <div key={s.label} className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-card p-3 sm:gap-3 sm:p-4">
            <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg sm:h-10 sm:w-10", s.cls)}>
              <s.icon className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-lg font-bold text-foreground sm:text-xl">{s.value}</div>
              <div className="text-xs text-muted-foreground">{s.label}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Search + filter — now SERVER-side (§41) */}
      <div className="flex flex-col gap-2.5 sm:flex-row">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-4 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, email or answers…"
            className="min-h-11 pl-9 text-base sm:text-sm"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(["all", "confirmed", "pending"] as const).map((f) => (
            <button
              key={f}
              onClick={() => setStatusFilter(f)}
              className={cn(
                "min-h-11 touch-manipulation rounded-lg border px-3.5 py-2 text-xs font-semibold capitalize transition-colors",
                statusFilter === f
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:border-primary/40"
              )}
            >
              {f}
            </button>
          ))}
        </div>
      </div>

      {/* List */}
      {responses.length === 0 ? (
        <EmptyState
          title={isFiltered ? "No matches" : "No registrations yet"}
          description={
            isFiltered
              ? `No registrations match your current search.`
              : "When people register for this event, they'll appear here with their answers."
          }
        />
      ) : (
        <>
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="hidden grid-cols-[1.5fr_1fr_1.2fr_0.8fr_2rem] gap-3 border-b border-border bg-muted/50 px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-muted-foreground sm:grid">
              <span>Participant</span>
              <span>Status</span>
              <span>Registered</span>
              <span>Answers</span>
              <span />
            </div>
            {responses.map((r) => {
              const name = `${r.userId?.firstName ?? ""} ${r.userId?.lastName ?? ""}`.trim() || "Unknown";
              const isOpen = expanded === r._id;
              return (
                <div key={r._id} className="border-b border-border last:border-0">
                  <button
                    onClick={() => setExpanded(isOpen ? null : r._id)}
                    className="grid w-full grid-cols-[1fr_2rem] items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 sm:grid-cols-[1.5fr_1fr_1.2fr_0.8fr_2rem]"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-foreground">{name}</div>
                      <div className="truncate text-xs text-muted-foreground">{r.userId?.email}</div>
                    </div>
                    <span
                      className={cn(
                        "inline-flex w-fit items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold",
                        r.status === "confirmed"
                          ? "border-success/30 bg-success-light text-success"
                          : "border-warning/30 bg-warning-light text-warning"
                      )}
                    >
                      {r.status === "confirmed" ? <UserCheck className="h-3 w-3" /> : <Clock3 className="h-3 w-3" />}
                      {r.status}
                    </span>
                    <span className="hidden text-xs text-muted-foreground sm:block">
                      {new Date(r.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })} ·{" "}
                      {new Date(r.createdAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}
                    </span>
                    <span className="hidden text-xs text-muted-foreground sm:block">{r.answers?.length || 0} fields</span>
                    <ChevronDown
                      className={cn("hidden h-4 w-4 text-muted-foreground transition-transform sm:block", isOpen && "rotate-180")}
                    />
                  </button>
                  {isOpen && (
                    <div className="border-t border-border bg-muted/30 px-4 py-3.5">
                      {r.answers?.length ? (
                        <dl className="grid gap-2.5 sm:grid-cols-2">
                          {r.answers.map((a, i) => (
                            <div key={i} className="rounded-lg border border-border bg-background px-3 py-2.5">
                              <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                                {a.fieldLabel}
                              </dt>
                              <dd className="mt-0.5 break-words text-sm text-foreground">
                                {a.fieldType === "checkbox"
                                  ? a.value
                                    ? "Yes"
                                    : "No"
                                  : String(a.value ?? "—")}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      ) : (
                        <p className="text-sm text-muted-foreground">No custom answers — registered with name & email only.</p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Cursor "load more" instead of dumping every row into the DOM */}
          <div className="flex justify-center pt-1">
            {hasMore ? (
              <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                Showing {responses.length} of {total} registration{total === 1 ? "" : "s"}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link href="/admin/events" className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground">
      <ChevronLeft className="h-3.5 w-3.5" /> All events
    </Link>
  );
}
