"use client";

/**
 * Admin → Observability (Stage C6, on top of F4).
 * ─────────────────────────────────────────────────
 * One page for "what is wrong, what happened, and what is running":
 *
 *   · Security alerts  — the things that need a human now: a required
 *                        dependency down, a budget at HIGH or CRITICAL, and
 *                        high-impact moderation actions in the last day.
 *   · System health    — the readiness checks, with latency and reason.
 *   · Errors           — what the error monitor captured, grouped by
 *                        fingerprint, with the stack behind a disclosure.
 *   · Audit log        — the ownership and moderation trails, filterable.
 *   · Jobs             — which schedulers run, and what drives them.
 *
 * Everything here is admin-only; each endpoint re-checks the role (and MFA)
 * server-side. Nothing on this page can change a record.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileSearch,
  RefreshCw,
  Server,
  ShieldAlert,
  Workflow,
} from "lucide-react";
import { useQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageLoader, ErrorState, EmptyState } from "@/components/states";
import { cn } from "@/lib/utils";

/* ── shapes ─────────────────────────────────────────────────────────────── */

type HealthStatus = "ok" | "degraded" | "down";

interface HealthCheck {
  name: string;
  required: boolean;
  status: HealthStatus;
  latencyMs: number;
  percent?: number;
  rssMb?: number;
  detail?: string;
}

interface CapturedError {
  id: string;
  at: string;
  fingerprint: string;
  count: number;
  name: string;
  message: string;
  stack: string;
  context: { requestId?: string; op?: string; status?: number; userId?: string };
}

interface ErrorSummary {
  total: number;
  distinct: number;
  buffered: number;
  capacity: number;
  lastAt: string | null;
  forwarding: { configured: boolean; circuitOpen: boolean; sent: number; failed: number; dropped: number };
  top: { fingerprint: string; count: number; name: string; message: string; lastSeen: string }[];
}

interface Scheduler {
  name: string;
  what: string;
  mode: "in-process" | "external-cron" | "disabled";
  intervalMin?: number;
  externalEndpoint?: string;
}

interface Overview {
  success: boolean;
  health: { status: HealthStatus; uptimeSec: number; timestamp: string; checks: HealthCheck[] };
  errors: ErrorSummary;
  recentErrors: CapturedError[];
  jobs: { schedulers: Scheduler[]; cronSecretConfigured: boolean; queues: unknown[]; note: string };
  log: { level: string };
}

interface InfraReport {
  status: "OK" | "WARNING" | "HIGH" | "CRITICAL";
  alerts: { section: string; level: string; percent: number | null; message: string }[];
}

interface AuditEntry {
  id: string;
  source: "ownership" | "moderation";
  at: string;
  action: string;
  actor: { id: string; name: string; username: string | null } | null;
  actorType?: string;
  targetType: string | null;
  targetId: string | null;
  reason: string;
  policyCategory?: string;
  details: string;
}

interface AuditPage {
  success: boolean;
  source: string;
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
  entries: AuditEntry[];
}

type AuditSource = "all" | "moderation" | "ownership";

/* ── presentation helpers ───────────────────────────────────────────────── */

const HEALTH_STYLE: Record<HealthStatus, string> = {
  ok: "bg-success-light text-success",
  degraded: "bg-warning-light text-warning",
  down: "bg-destructive/10 text-destructive",
};

const HEALTH_LABEL: Record<HealthStatus, string> = { ok: "Healthy", degraded: "Degraded", down: "Down" };

function StatusBadge({ status }: { status: HealthStatus }) {
  return (
    <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide", HEALTH_STYLE[status])}>
      {HEALTH_LABEL[status]}
    </span>
  );
}

function when(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function ago(iso?: string | null): string {
  if (!iso) return "";
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

const CHECK_LABEL: Record<string, string> = {
  mongo: "Database",
  redis: "Redis",
  memory: "Memory",
  eventLoop: "Event loop",
};

/* Moderation actions that mean someone was stopped, something was hidden, or
   an administrator intervened. These are the entries an admin should see
   without searching for them. */
const HIGH_IMPACT_ACTIONS = new Set([
  "user_suspended",
  "user_banned",
  "ip_restricted",
  "content_removed",
  "content_quarantined",
  "account_disabled",
  "enforcement_created",
  "mfa_reset",
]);

const AUDIT_LIMIT = 25;

function auditUrl(source: AuditSource, filters: { action: string; targetType: string; from: string }, page: number): string {
  const params = new URLSearchParams({ source, limit: String(AUDIT_LIMIT), page: String(page) });
  if (filters.action.trim()) params.set("action", filters.action.trim());
  if (source !== "ownership" && filters.targetType) params.set("targetType", filters.targetType);
  if (filters.from) params.set("from", new Date(filters.from).toISOString());
  return `/admin/observability/audit?${params.toString()}`;
}

function SectionCard({
  title,
  icon: Icon,
  children,
  action,
}: {
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-card p-5" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-bold text-foreground">
          <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
          {title}
        </h2>
        {action}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/* ── page ───────────────────────────────────────────────────────────────── */

export default function AdminObservabilityPage() {
  const [source, setSource] = useState<AuditSource>("all");
  const [action, setAction] = useState("");
  const [targetType, setTargetType] = useState("");
  const [from, setFrom] = useState("");
  const [page, setPage] = useState(1);

  const overview = useQuery<Overview>(["admin", "observability", "overview"], "/admin/observability/overview", {
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
  const infra = useQuery<InfraReport>(["admin", "infrastructure"], "/admin/infrastructure", { staleTime: 30_000 });
  const audit = useQuery<AuditPage>(
    ["admin", "observability", "audit", source, action, targetType, from, page],
    auditUrl(source, { action, targetType, from }, page),
    { staleTime: 10_000 }
  );

  const data = overview.data;

  /* The tab title says whether anything is wrong, so a background tab is not
     silent about it. */
  useEffect(() => {
    if (!data) return;
    document.title =
      data.health.status === "ok" ? "Observability · EventHub" : `Observability · ${HEALTH_LABEL[data.health.status]} · EventHub`;
    return () => {
      document.title = "EventHub";
    };
  }, [data]);

  /* Security alerts: system problems first, then budget alerts, then the
     high-impact actions of the last day. Each is a fact with a source — no
     scoring, no invented severity. */
  const securityAlerts = useMemo(() => {
    const alerts: { key: string; level: "critical" | "warning"; text: string }[] = [];
    for (const check of data?.health.checks ?? []) {
      if (check.status === "ok") continue;
      const label = CHECK_LABEL[check.name] || check.name;
      const level = check.status === "down" && check.required ? "critical" : "warning";
      alerts.push({
        key: `health-${check.name}`,
        level,
        text: `${label} is ${check.status}${check.detail ? ` — ${check.detail}` : ""}${check.required ? "" : " (optional; traffic still served)"}`,
      });
    }
    for (const alert of infra.data?.alerts ?? []) {
      if (alert.level === "OK") continue;
      alerts.push({
        key: `infra-${alert.section}`,
        level: alert.level === "CRITICAL" || alert.level === "HIGH" ? "critical" : "warning",
        text: alert.message,
      });
    }
    const dayAgo = Date.now() - 86_400_000;
    const recent = (audit.data?.entries ?? []).filter(
      (entry) => HIGH_IMPACT_ACTIONS.has(entry.action) && new Date(entry.at).getTime() >= dayAgo
    );
    const byAction = new Map<string, number>();
    for (const entry of recent) byAction.set(entry.action, (byAction.get(entry.action) || 0) + 1);
    for (const [name, count] of byAction) {
      alerts.push({
        key: `audit-${name}`,
        level: "warning",
        text: `${count} × ${name.replace(/_/g, " ")} in the last 24 hours`,
      });
    }
    if (data?.errors.forwarding.circuitOpen) {
      alerts.push({ key: "monitor", level: "warning", text: "The error monitor's circuit is open — errors are being logged, not forwarded" });
    }
    return alerts;
  }, [data, infra.data, audit.data]);

  if (overview.isLoading) return <PageLoader label="Reading health, errors and jobs…" />;
  if (overview.error || !data) {
    return <ErrorState title="Couldn't load observability" description="The admin session may have expired, or the API is unreachable." onRetry={() => overview.refetch()} />;
  }

  const refreshAll = () => {
    void overview.refetch();
    void infra.refetch();
    void audit.refetch();
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-foreground">Observability</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Health, errors, the audit trail and what is running · up {Math.round(data.health.uptimeSec / 60)} min
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={data.health.status} />
          <Button variant="outline" size="sm" onClick={refreshAll} className="font-semibold">
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> Refresh
          </Button>
        </div>
      </div>

      {/* ── Security alerts ── */}
      <SectionCard title="Security alerts" icon={ShieldAlert}>
        {securityAlerts.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Nothing needs attention: every dependency is healthy, no budget is over its threshold, and no high-impact action was taken in the last 24 hours.
          </p>
        ) : (
          <ul className="space-y-2">
            {securityAlerts.map((alert) => (
              <li key={alert.key} className="flex items-start gap-2 text-xs">
                <AlertTriangle
                  className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", alert.level === "critical" ? "text-destructive" : "text-warning")}
                  aria-hidden="true"
                />
                <span className={cn("font-bold uppercase tracking-wide", alert.level === "critical" ? "text-destructive" : "text-warning")}>
                  {alert.level}
                </span>
                <span className="text-foreground">{alert.text}</span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      {/* ── System health ── */}
      <SectionCard title="System health" icon={Server}>
        <ul className="divide-y divide-border">
          {data.health.checks.map((check) => (
            <li key={check.name} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">
                  {CHECK_LABEL[check.name] || check.name}
                  <span className="ml-2 font-normal text-muted-foreground">{check.required ? "required" : "optional"}</span>
                </p>
                {check.detail ? <p className="mt-0.5 text-xs text-muted-foreground">{check.detail}</p> : null}
              </div>
              <div className="flex items-center gap-3">
                {typeof check.percent === "number" ? <span className="text-xs text-muted-foreground">{check.percent}% heap</span> : null}
                {typeof check.rssMb === "number" ? <span className="text-xs text-muted-foreground">{check.rssMb} MB RSS</span> : null}
                <span className="text-xs tabular-nums text-muted-foreground">{check.latencyMs} ms</span>
                <StatusBadge status={check.status} />
              </div>
            </li>
          ))}
        </ul>
      </SectionCard>

      {/* ── Errors ── */}
      <SectionCard
        title="Errors"
        icon={Activity}
        action={
          <p className="text-xs text-muted-foreground">
            {data.errors.total} captured · {data.errors.distinct} distinct · log level {data.log.level}
            {data.errors.forwarding.configured
              ? data.errors.forwarding.circuitOpen
                ? " · monitor circuit OPEN"
                : ` · forwarded ${data.errors.forwarding.sent}`
              : " · no monitor configured"}
          </p>
        }
      >
        {data.recentErrors.length === 0 ? (
          <EmptyState compact icon={Activity} title="No errors captured" description="Nothing has failed with a 5xx since this process started." />
        ) : (
          <ul className="space-y-2">
            {data.recentErrors.map((error) => (
              <li key={error.id} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-xs font-semibold text-foreground">
                    {error.name}: {error.message}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {error.count > 1 ? <span className="font-semibold text-foreground">×{error.count} · </span> : null}
                    {ago(error.at)}
                  </p>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {[error.context.op, error.context.status ? `status ${error.context.status}` : null, error.context.requestId ? `request ${error.context.requestId}` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {error.stack ? (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-[11px] font-medium text-primary">Stack</summary>
                    <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-[10px] leading-relaxed text-muted-foreground">
                      {error.stack}
                    </pre>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      {/* ── Audit log ── */}
      <SectionCard
        title="Audit log"
        icon={FileSearch}
        action={
          <p className="text-xs text-muted-foreground">
            {audit.data ? `${audit.data.total} matching entr${audit.data.total === 1 ? "y" : "ies"}` : "…"}
          </p>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="audit-source" className="mb-1 block text-[11px] font-semibold text-muted-foreground">
              Trail
            </label>
            <Select
              id="audit-source"
              value={source}
              onChange={(event) => {
                setSource(event.target.value as AuditSource);
                setPage(1);
              }}
              className="h-9 text-[13px]"
            >
              <option value="all">Both trails</option>
              <option value="moderation">Moderation</option>
              <option value="ownership">Ownership</option>
            </Select>
          </div>
          <div>
            <label htmlFor="audit-action" className="mb-1 block text-[11px] font-semibold text-muted-foreground">
              Action
            </label>
            <Input
              id="audit-action"
              value={action}
              onChange={(event) => {
                setAction(event.target.value);
                setPage(1);
              }}
              placeholder="e.g. content_removed"
              className="h-9 text-[13px]"
            />
          </div>
          <div>
            <label htmlFor="audit-target" className="mb-1 block text-[11px] font-semibold text-muted-foreground">
              Target
            </label>
            <Select
              id="audit-target"
              value={targetType}
              disabled={source === "ownership"}
              onChange={(event) => {
                setTargetType(event.target.value);
                setPage(1);
              }}
              className="h-9 text-[13px]"
            >
              <option value="">Any</option>
              <option value="user">User</option>
              <option value="post">Post</option>
              <option value="comment">Comment</option>
              <option value="report">Report</option>
              <option value="case">Case</option>
              <option value="enforcement">Enforcement</option>
              <option value="ip">IP</option>
            </Select>
          </div>
          <div>
            <label htmlFor="audit-from" className="mb-1 block text-[11px] font-semibold text-muted-foreground">
              Since
            </label>
            <Input
              id="audit-from"
              type="date"
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setPage(1);
              }}
              className="h-9 text-[13px]"
            />
          </div>
        </div>

        <div className="mt-4">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Trail</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Reason</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {audit.isLoading ? (
                <TableEmpty colSpan={6}>Loading the audit trail…</TableEmpty>
              ) : audit.error ? (
                <TableEmpty colSpan={6}>Could not read the audit trail. Try Refresh.</TableEmpty>
              ) : !audit.data || audit.data.entries.length === 0 ? (
                <TableEmpty colSpan={6}>No entries match these filters.</TableEmpty>
              ) : (
                audit.data.entries.map((entry) => (
                  <TableRow key={`${entry.source}-${entry.id}`}>
                    <TableCell className="whitespace-nowrap text-[12px] text-muted-foreground">{when(entry.at)}</TableCell>
                    <TableCell className="text-[12px] capitalize">{entry.source}</TableCell>
                    <TableCell className="text-[12px] font-medium">{entry.action.replace(/_/g, " ")}</TableCell>
                    <TableCell className="text-[12px]">
                      {entry.actor?.name ?? "Unknown"}
                      {entry.actorType && entry.actorType !== "human" ? (
                        <span className="ml-1 text-[10px] uppercase text-muted-foreground">({entry.actorType})</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-[12px] text-muted-foreground">
                      {[entry.targetType, entry.targetId ? entry.targetId.slice(-6) : null].filter(Boolean).join(" · ") || "—"}
                    </TableCell>
                    <TableCell className="max-w-[22rem] truncate text-[12px] text-muted-foreground" title={entry.reason || entry.details}>
                      {entry.reason || entry.details || "—"}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        <div className="mt-3 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            {source === "all"
              ? "Showing the most recent entries of both trails. Choose a trail to page further back."
              : `Page ${page}${audit.data ? ` of ${Math.max(1, Math.ceil(audit.data.total / AUDIT_LIMIT))}` : ""}`}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={source === "all" || page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label="Previous page"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={source === "all" || !audit.data?.hasMore}
              onClick={() => setPage((p) => p + 1)}
              aria-label="Next page"
            >
              Next <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </SectionCard>

      {/* ── Jobs ── */}
      <SectionCard title="Jobs" icon={Workflow}>
        <ul className="divide-y divide-border">
          {data.jobs.schedulers.map((job) => (
            <li key={job.name} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">{job.name.replace(/-/g, " ")}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{job.what}</p>
                {job.externalEndpoint ? (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    External trigger: <code className="rounded bg-muted px-1 py-0.5">POST {job.externalEndpoint}</code>
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {job.intervalMin ? (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <Clock className="h-3 w-3" aria-hidden="true" /> every {job.intervalMin} min
                  </span>
                ) : null}
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide",
                    /* #1D4ED8 on the brand tint is 6.2:1; the primary token on it is 4.47:1. */
                    job.mode === "disabled" ? "bg-muted text-muted-foreground" : "bg-brand-light text-[#1D4ED8] dark:text-primary"
                  )}
                >
                  {job.mode.replace("-", " ")}
                </span>
              </div>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-muted-foreground">
          {data.jobs.note} Cron secret: {data.jobs.cronSecretConfigured ? "configured" : "not set"}.
        </p>
      </SectionCard>
    </div>
  );
}
