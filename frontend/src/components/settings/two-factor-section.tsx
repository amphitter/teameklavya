"use client";

/**
 * Two-factor authentication — enrolment, recovery codes, turning it off.
 *
 * Every control here is a call the server enforces: the secret is only active
 * once a code from it has been proven, the recovery codes are shown exactly
 * once, and turning it off needs the password AND a current code. Nothing on
 * this screen is a client-side preference.
 */

import { useCallback, useEffect, useState } from "react";
import { toast } from "@/lib/toast";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy, KeyRound, Loader2, ShieldCheck, ShieldOff } from "lucide-react";
import { api } from "@/utils/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  backupCodesRemaining: number;
  recommended: boolean;
  sessionVerified: boolean;
}

type Phase = "loading" | "off" | "setup" | "codes" | "on";
type Action = null | "regenerate" | "disable";

const CODE_HINT = "Enter the 6-digit code from your authenticator app, or a recovery code.";

function messageOf(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { message?: string; errors?: { msg?: string }[] } } })?.response?.data;
  return data?.errors?.[0]?.msg || data?.message || fallback;
}

function CodeGrid({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Could not copy. Write them down instead.");
    }
  };
  return (
    <div className="space-y-2.5">
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-2 gap-2 rounded-xl border border-border bg-muted/30 p-3 font-mono text-[13px] tracking-wider text-foreground"
      >
        {codes.map((code) => (
          <li key={code} className="select-all text-center">
            {code}
          </li>
        ))}
      </ul>
      <Button type="button" variant="outline" size="sm" onClick={copy} className="gap-1.5">
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        {copied ? "Copied" : "Copy all"}
      </Button>
    </div>
  );
}

export function TwoFactorSection() {
  const [phase, setPhase] = useState<Phase>("loading");
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [action, setAction] = useState<Action>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get("/auth/mfa/status");
      const next = res.data as MfaStatus;
      setStatus(next);
      setPhase(next.enabled ? "on" : "off");
    } catch {
      // The section is optional chrome: a failure here must not blank the page.
      setPhase("off");
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const reset = () => {
    setCode("");
    setPassword("");
    setAction(null);
    setError(null);
  };

  const beginSetup = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post("/auth/mfa/setup", {});
      setSetup({ secret: res.data.secret, otpauthUrl: res.data.otpauthUrl });
      setCode("");
      setPhase("setup");
    } catch (err) {
      toast.error(messageOf(err, "Could not start setup."));
    } finally {
      setBusy(false);
    }
  };

  const confirmSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post("/auth/mfa/verify", { code: code.trim() });
      setCodes(res.data.backupCodes || []);
      setSetup(null);
      setCode("");
      setPhase("codes");
    } catch (err) {
      setError(messageOf(err, "That code is not valid."));
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post("/auth/mfa/backup-codes", { code: code.trim() });
      setCodes(res.data.backupCodes || []);
      reset();
      setPhase("codes");
    } catch (err) {
      setError(messageOf(err, "That code is not valid."));
    } finally {
      setBusy(false);
    }
  };

  const disable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/auth/mfa/disable", { password, code: code.trim() });
      toast.success("Two-factor authentication is off.");
      reset();
      await load();
    } catch (err) {
      setError(messageOf(err, "Could not turn it off."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="two-factor" className="rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-3 flex items-start gap-2.5">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <ShieldCheck className="h-4 w-4" />
        </span>
        <div>
          <h2 className="text-[15px] font-bold text-foreground">Two-factor authentication</h2>
          <p className="text-[12.5px] text-muted-foreground">
            A code from your authenticator app, as well as your password, when you sign in.
          </p>
        </div>
      </div>

      {phase === "loading" && (
        <p className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking…
        </p>
      )}

      {phase === "off" && (
        <div className="space-y-2.5">
          {status?.recommended && (
            <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">
              You manage events or the platform. A stolen password would be enough to act as you — turn this on.
            </p>
          )}
          <p className="text-[12.5px] text-muted-foreground">
            Not on. Anyone with your password can sign in.
          </p>
          <Button type="button" size="sm" onClick={beginSetup} disabled={busy} className="gap-1.5">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            Turn on
          </Button>
        </div>
      )}

      {phase === "setup" && setup && (
        <form onSubmit={confirmSetup} className="space-y-3">
          <ol className="list-decimal space-y-1 pl-4 text-[12.5px] text-muted-foreground">
            <li>Open your authenticator app and scan this code.</li>
            <li>Enter the 6-digit code it shows, to prove it worked.</li>
          </ol>
          <div className="flex justify-center rounded-xl border border-border bg-white p-3">
            <QRCodeSVG value={setup.otpauthUrl} size={176} level="M" includeMargin={false} />
          </div>
          <div>
            <p className="mb-1 text-[11.5px] text-muted-foreground">Can&apos;t scan it? Enter this key by hand:</p>
            <p className="select-all break-all rounded-xl border border-border bg-muted/30 px-3 py-2 font-mono text-[12.5px] tracking-wider text-foreground">
              {setup.secret}
            </p>
          </div>
          <div>
            <label htmlFor="mfa-setup-code" className="mb-1 block text-[12.5px] font-semibold text-foreground">
              Authentication code
            </label>
            <Input
              id="mfa-setup-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              required
            />
          </div>
          {error && <p role="alert" className="text-[12.5px] text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={busy || code.trim().length < 6} className="gap-1.5">
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Verify and turn on
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => { setSetup(null); setPhase("off"); reset(); }} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {phase === "codes" && (
        <div className="space-y-3">
          <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">
            Save these recovery codes now. Each works once if you lose your authenticator, and they are shown only this once.
          </p>
          <CodeGrid codes={codes} />
          <Button
            type="button"
            size="sm"
            onClick={async () => {
              setCodes([]);
              reset();
              await load();
            }}
          >
            I&apos;ve saved them
          </Button>
        </div>
      )}

      {phase === "on" && status && (
        <div className="space-y-3">
          <p className="flex items-center gap-1.5 text-[12.5px] text-foreground">
            <ShieldCheck className="h-4 w-4 text-emerald-500" />
            On{status.enabledAt ? ` since ${new Date(status.enabledAt).toLocaleDateString()}` : ""}.
            {" "}
            <span className="text-muted-foreground">
              {status.backupCodesRemaining} recovery code{status.backupCodesRemaining === 1 ? "" : "s"} left.
            </span>
          </p>

          {status.sessionVerified === false && (
            <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">
              This device signed in before two-factor was turned on. Sign out and sign in again to use admin and organizer actions.
            </p>
          )}

          {status.backupCodesRemaining <= 2 && (
            <p className="text-[12.5px] text-muted-foreground">
              You are nearly out of recovery codes. Make new ones while you still have your authenticator.
            </p>
          )}

          {action === null && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => { reset(); setAction("regenerate"); }} className="gap-1.5">
                <KeyRound className="h-3.5 w-3.5" /> New recovery codes
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => { reset(); setAction("disable"); }} className="gap-1.5 text-destructive hover:text-destructive">
                <ShieldOff className="h-3.5 w-3.5" /> Turn off
              </Button>
            </div>
          )}

          {action === "regenerate" && (
            <form onSubmit={regenerate} className="space-y-2.5">
              <p className="text-[12.5px] text-muted-foreground">
                Your old recovery codes stop working. A recovery code cannot be used for this — enter a code from your authenticator app.
              </p>
              <div>
                <label htmlFor="mfa-regen-code" className="mb-1 block text-[12.5px] font-semibold text-foreground">
                  Authentication code
                </label>
                <Input
                  id="mfa-regen-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  required
                />
              </div>
              {error && <p role="alert" className="text-[12.5px] text-destructive">{error}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" disabled={busy || code.trim().length < 6} className="gap-1.5">
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Make new codes
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={reset} disabled={busy}>
                  Cancel
                </Button>
              </div>
            </form>
          )}

          {action === "disable" && (
            <form onSubmit={disable} className="space-y-2.5">
              <p className="text-[12.5px] text-muted-foreground">
                Your account goes back to password-only sign-in, and your other devices are signed out. {CODE_HINT}
              </p>
              <div>
                <label htmlFor="mfa-disable-password" className="mb-1 block text-[12.5px] font-semibold text-foreground">
                  Password
                </label>
                <Input
                  id="mfa-disable-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                />
              </div>
              <div>
                <label htmlFor="mfa-disable-code" className="mb-1 block text-[12.5px] font-semibold text-foreground">
                  Authentication code
                </label>
                <Input
                  id="mfa-disable-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="one-time-code"
                  placeholder="123456"
                  required
                />
              </div>
              {error && <p role="alert" className="text-[12.5px] text-destructive">{error}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="destructive" size="sm" disabled={busy || !password || code.trim().length < 6} className="gap-1.5">
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Turn off two-factor
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={reset} disabled={busy}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
