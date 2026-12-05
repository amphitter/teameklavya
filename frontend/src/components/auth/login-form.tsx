"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { jwtDecode } from "jwt-decode";
import { Eye, EyeOff, Loader2, Lock, Mail, MailCheck, ShieldCheck } from "lucide-react";
import { toast } from "@/lib/toast";
import { api, API_ORIGIN } from "@/utils/api";
import { isSignedIn, setSession } from "@/utils/session";
import { AuthSplit, GRADIENT_BTN, FIELD_CLS } from "@/components/auth/auth-split";
import { hasPlatformAdminAccess } from "@/lib/superAdmin";

/** Where the Google sign-in leaves a pending second-factor challenge. */
const MFA_CHALLENGE_KEY = "eh_mfa_challenge";

interface DecodedToken {
  id: string;
  role: string;
  exp: number;
}

function isSafeReturnUrl(url: string): boolean {
  if (!url) return false;
  // Must be relative, start with single /, not //, no protocol, no backslash
  if (!url.startsWith("/")) return false;
  if (url.startsWith("//")) return false;
  if (url.includes("://")) return false;
  if (url.includes("\\")) return false;
  // Prevent open redirect via // or javascript:
  if (/^\s*javascript:/i.test(url)) return false;
  // Allow only path, query, hash — no control chars
  if (/[\0-\x1f\x7f]/.test(url)) return false;
  return true;
}

function getSafeReturnUrl(raw: string | null, fallback = "/user/profile"): string {
  if (!raw) return fallback;
  try {
    const decoded = decodeURIComponent(raw);
    if (isSafeReturnUrl(decoded)) return decoded;
  } catch {}
  // Try raw without decode (in case already decoded)
  if (isSafeReturnUrl(raw)) return raw;
  return fallback;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawReturnUrl = searchParams.get("returnUrl");
  const returnUrl = getSafeReturnUrl(rawReturnUrl, "/user/profile");
  const justRegistered = searchParams.get("registered") === "1";

  const [form, setForm] = useState({ email: "", password: "" });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  /* Per-account throttling: after too many failures the server says how long
     to wait, and the button counts it down instead of inviting another try. */
  const [cooldown, setCooldown] = useState(0);

  /* Second factor: the password step hands over a short-lived challenge, and
     the session is only created once a code answers it. */
  const [step, setStep] = useState<"password" | "code">("password");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const needsSecondFactor = searchParams.get("reason") === "mfa";
  const pendingMfa = searchParams.get("mfa") === "1";

  useEffect(() => {
    if (isSignedIn()) {
      // Preserve existing session, but respect safe returnUrl
      router.replace(returnUrl);
    }
  }, [returnUrl, router]);

  // Arriving from "sign in with Google" on an account with a second factor.
  // Read once on mount: the challenge is single-use and short-lived.
  useEffect(() => {
    if (!pendingMfa) return;
    try {
      const stored = sessionStorage.getItem(MFA_CHALLENGE_KEY);
      sessionStorage.removeItem(MFA_CHALLENGE_KEY);
      if (stored) {
        setChallenge(stored);
        setStep("code");
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const messageOf = (err: any, fallback: string) =>
    err.response?.data?.errors?.[0]?.msg || err.response?.data?.message || fallback;

  /** Everything after a token exists — the same for both sign-in steps. */
  const finishSignIn = (token: string, user: any, expiresIn?: number) => {
    const decoded: DecodedToken = jwtDecode(token);
    const role = (decoded.role || "user").toLowerCase();
    setSession(token, user, role, expiresIn);
    toast.success(`Welcome back${user?.firstName ? `, ${user.firstName}` : ""}!`);
    const redirect =
      returnUrl !== "/user/profile"
        ? returnUrl
        : hasPlatformAdminAccess(role, user)
          ? "/admin/dashboard"
          : "/user/profile";
    router.push(redirect);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await api.post("/auth/login", form);
      if (res.data?.mfaRequired && res.data?.challengeToken) {
        // The password was right; no session exists yet.
        setChallenge(res.data.challengeToken);
        setCode("");
        setAttemptsLeft(null);
        setError(null);
        setStep("code");
        return;
      }
      const { token, user, expiresIn } = res.data;
      if (!token) throw new Error("Token not received");
      finishSignIn(token, user, expiresIn);
    } catch (err: any) {
      setError(messageOf(err, "Login failed — check credentials."));
      if (err.response?.status === 429) {
        const retryAfter = Number(err.response?.headers?.["retry-after"]);
        if (retryAfter > 0) setCooldown(Math.min(retryAfter, 300));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await api.post("/auth/mfa/login", { challengeToken: challenge, code: code.trim() });
      const { token, user, expiresIn } = res.data;
      if (!token) throw new Error("Token not received");
      finishSignIn(token, user, expiresIn);
    } catch (err: any) {
      const data = err.response?.data;
      if (data?.mfaExpired) {
        // The challenge is gone (expired, or too many guesses): start over.
        setStep("password");
        setChallenge(null);
        setCode("");
        setAttemptsLeft(null);
        setError(data.message || "That sign-in attempt expired. Please sign in again.");
      } else {
        setError(messageOf(err, "That code is not valid."));
        if (typeof data?.attemptsLeft === "number") setAttemptsLeft(data.attemptsLeft);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = () => {
    try {
      // Preserve returnUrl for OAuth flow — store in localStorage for callback
      if (isSafeReturnUrl(returnUrl) && returnUrl !== "/user/profile") {
        localStorage.setItem("oauth_returnUrl", returnUrl);
        // Also preserve registration intent if present in returnUrl
        if (returnUrl.includes("/events/")) {
          const existing = localStorage.getItem("pendingRegistration");
          let pending: any = {};
          try { pending = existing ? JSON.parse(existing) : {}; } catch {}
          pending.returnUrl = returnUrl;
          pending.timestamp = Date.now();
          localStorage.setItem("pendingRegistration", JSON.stringify(pending));
        }
      } else {
        localStorage.removeItem("oauth_returnUrl");
      }
    } catch {}
    window.location.href = `${API_ORIGIN}/api/auth/google`;
  };

  return (
    <AuthSplit mode="login" onGoogle={step === "password" ? handleGoogleLogin : undefined}>
      <div className="mb-6">
        <h1 className="text-[20px] font-semibold tracking-tight text-white">
          {step === "code" ? "Confirm it’s you" : "Welcome back"}
        </h1>
        <p className="mt-1 text-[13px] text-[#a1a1aa]">
          {step === "code" ? "Your password was accepted. One more step." : "Sign in to continue your journey."}
        </p>
      </div>

      {needsSecondFactor && step === "password" && (
        <div className="mb-4 flex items-start gap-2.5 rounded-[10px] border border-[#3b82f6]/20 bg-[#3b82f6]/10 px-4 py-3 text-[13px] text-[#93c5fd]">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Your account has two-factor authentication. Sign in again and enter your authenticator code to continue.</span>
        </div>
      )}

      {justRegistered && (
        <div className="mb-4 flex items-start gap-2.5 rounded-[10px] border border-[#3b82f6]/20 bg-[#3b82f6]/10 px-4 py-3 text-[13px] text-[#93c5fd]">
          <MailCheck className="mt-0.5 h-4 w-4 shrink-0" />
          <span><strong>Account created!</strong> Check your email to verify, then log in.</span>
        </div>
      )}

      {step === "code" ? (
        <form onSubmit={handleCodeSubmit} className="space-y-4">
          <div>
            <label htmlFor="mfa-code" className="mb-1.5 block text-[12px] font-medium text-[#a1a1aa]">Authentication code</label>
            <div className="relative">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-[#a1a1aa]">
                <ShieldCheck className="h-4 w-4" />
              </div>
              <input
                id="mfa-code"
                type="text"
                inputMode="text"
                autoComplete="one-time-code"
                autoFocus
                placeholder="6-digit code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
                className={FIELD_CLS}
              />
            </div>
            <p className="mt-1.5 text-[12px] text-[#a1a1aa]">
              From your authenticator app — or a recovery code if you lost it.
              {attemptsLeft !== null ? ` ${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} left.` : ""}
            </p>
          </div>

          {error && <p className="rounded-[10px] border border-[#ef4444]/20 bg-[#ef4444]/10 px-4 py-3 text-[13px] text-[#fca5a5]">{error}</p>}

          <button type="submit" disabled={loading || code.trim().length < 6} className={`mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-[10px] px-6 text-[13px] font-medium ${GRADIENT_BTN} disabled:opacity-70`}>
            {loading ? <><Loader2 className="h-4 w-4 animate-spin" /> Verifying…</> : "Verify →"}
          </button>

          <button
            type="button"
            onClick={() => { setStep("password"); setChallenge(null); setCode(""); setAttemptsLeft(null); setError(null); }}
            className="w-full text-center text-[12px] font-medium text-[#a1a1aa] hover:text-white"
          >
            ← Use a different account
          </button>
        </form>
      ) : (
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="email" className="mb-1.5 block text-[12px] font-medium text-[#a1a1aa]">Email address</label>
          <div className="relative">
            <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-[#a1a1aa]">
              <Mail className="h-4 w-4" />
            </div>
            <input id="email" type="email" autoComplete="email" placeholder="name@example.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required className={FIELD_CLS} />
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label htmlFor="password" className="block text-[12px] font-medium text-[#a1a1aa]">Password</label>
            <Link href="/auth/forgot-password" className="text-[12px] font-medium text-[#3b82f6] hover:text-[#60a5fa]">Forgot password?</Link>
          </div>
          <div className="relative">
            <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-[#a1a1aa]">
              <Lock className="h-4 w-4" />
            </div>
            <input id="password" type={showPassword ? "text" : "password"} autoComplete="current-password" placeholder="••••••••" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required className={FIELD_CLS + " pr-11"} />
            <button type="button" onClick={() => setShowPassword((s) => !s)} aria-label={showPassword ? "Hide password" : "Show password"} className="absolute inset-y-0 right-0 flex items-center pr-3.5 text-[#a1a1aa] hover:text-white">
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {error && <p className="rounded-[10px] border border-[#ef4444]/20 bg-[#ef4444]/10 px-4 py-3 text-[13px] text-[#fca5a5]">{error}</p>}

        <button type="submit" disabled={loading || cooldown > 0} className={`mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-[10px] px-6 text-[13px] font-medium ${GRADIENT_BTN} disabled:opacity-70`}>
          {loading ? <><Loader2 className="h-4 w-4 animate-spin" /> Signing in…</> : cooldown > 0 ? `Try again in ${cooldown}s` : "Sign In →"}
        </button>
      </form>
      )}
    </AuthSplit>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
