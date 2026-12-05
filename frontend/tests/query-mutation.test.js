/**
 * The mutation contract — a payload must survive the round trip.
 *
 *   node tests/run-query-tests.js
 *
 * Why this exists: profile save showed "Couldn't save your profile" under an
 * HTTP 200 response. The request resolved correctly, the backend was fine, and
 * the caller never saw the result. `useEditProfile` unwrapped the axios
 * response with `.then((r) => r.data)`, and `useMutation` then read `.data`
 * again — off the payload. Every mutation written in that (very reasonable)
 * style resolved `undefined`, and the one caller that inspects the resolved
 * value read `undefined` as failure.
 *
 * These assertions pin the two contract points that were missing:
 *   1. a request that already unwrapped returns the payload untouched
 *   2. a raw axios response is still unwrapped exactly once
 *   3. a payload that merely has a `data` field is NOT mistaken for a response
 *   4. `throwOnError` lets a caller distinguish failure from cancellation
 *
 * …and the retry policy: a 429 is transient, so it is retried — but never
 * sooner than the server's Retry-After, and not at all when that delay is
 * longer than a caller should be kept waiting.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const src = path.join(root, "src/lib/query.ts");
const work = path.join(__dirname, ".query-build");

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

let code = fs.readFileSync(src, "utf8");
// The module's React/axios surface is irrelevant to the two pure functions
// under test; strip the imports so the file transpiles standalone.
code = code
  // The React surface is not under test, but the file must still typecheck for
  // tsc to emit. Minimal stubs keep every hook signature satisfied without a
  // DOM, a renderer or a test framework.
  .replace(
    'import { useCallback, useEffect, useRef, useState } from "react";',
    [
      "const useCallback = <T,>(fn: T): T => fn;",
      "const useEffect = (_fn: () => void, _deps?: unknown[]) => {};",
      "const useRef = <T,>(initial: T) => ({ current: initial });",
      "const useState = <T,>(initial: T): [T, (v: T) => void] => [initial, () => {}];",
    ].join("\n")
  )
  .replace('import type { AxiosError, AxiosRequestConfig } from "axios";', "type AxiosError = any; type AxiosRequestConfig = any;")
  // The HTTP client is routed through a global the test can swap, so the
  // retry loop itself (not only its predicates) can be exercised.
  .replace(
    'import { api } from "@/utils/api";',
    "const api: any = { request: (...args: any[]) => (globalThis as any).__apiRequest(...args) };"
  )
  .replace('"use client";', "");
fs.writeFileSync(path.join(work, "query.ts"), code);

/* tsc reports type errors for the stubbed React surface above — expected, and
 * irrelevant here. What matters is that it EMITS, so tolerate a non-zero exit
 * and fail loudly only when the artifact is missing. */
let emitExit = 0;
try {
  execFileSync(
    path.join(root, "node_modules/.bin/tsc"),
    [path.join(work, "query.ts"), "--outDir", path.join(work, "out"), "--module", "commonjs", "--target", "es2020", "--skipLibCheck"],
    { stdio: "ignore" }
  );
} catch (e) {
  emitExit = e.status ?? 1;
}
const emitted = path.join(work, "out", "query.js");
if (!fs.existsSync(emitted)) {
  console.error(`FATAL: tsc emitted nothing (exit ${emitExit}) — cannot run the assertions`);
  process.exit(1);
}

const q = require(emitted);

let passed = 0;
let failed = 0;
const ok = (cond, label, detail = "") => {
  if (cond) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ""}`);
  }
};
const section = (t) => console.log(`\n── ${t} ──`);

section("a request that already unwrapped (the bug)");
const payload = { success: true, message: "Profile updated", user: { _id: "u1", username: "ana_roy" } };
ok(
  q.__testUnwrapAxios(payload) === payload,
  "the payload is returned unchanged, so the caller's success branch is reachable"
);
ok(
  q.__testUnwrapAxios(payload)?.success === true,
  "`res.success` is true where it used to be `undefined`"
);
ok(
  q.__testUnwrapAxios(payload)?.user?.username === "ana_roy",
  "the nested user survives, so the header can update from the save response"
);

section("a raw axios response is still unwrapped, exactly once");
const axiosResponse = { data: payload, status: 200, headers: {} };
ok(q.__testUnwrapAxios(axiosResponse) === payload, "response.data is returned");

section("a payload that merely contains `data` is not a response");
const tricky = { data: "some field", success: true };
ok(q.__testUnwrapAxios(tricky) === tricky, "no `status` + `headers` ⇒ treated as the payload itself");

section("primitives and null pass through");
ok(q.__testUnwrapAxios(null) === null, "null");
ok(q.__testUnwrapAxios(undefined) === undefined, "undefined");
ok(q.__testUnwrapAxios("ok") === "ok", "a string");

section("invalidate makes live queries refetch — and nothing else does");
/* The composer publishes a post from any surface and then invalidates the feed.
 * That only works if invalidation actually reaches the mounted list. It also
 * only works if a normal data write does NOT, because the refetch writes data,
 * and a listener that fired on that write would loop forever. */
{
  const key = q.keyToString(["feed", "for-you"]);
  let calls = 0;
  const off = q.queryCache.onInvalidate(key, () => calls++);

  q.queryCache.setData(key, { pages: [], ts: 1 });
  ok(calls === 0, "a data write does NOT schedule a refetch (no request loop)");
  q.queryCache.setError(key, new Error("nope"));
  ok(calls === 0, "an error write does not either");

  q.queryClient.invalidateQueries(["feed"]);
  ok(calls === 1, "invalidating the domain reaches the subscribed query", `calls=${calls}`);
  ok(q.queryCache.get(key)?.data === undefined, "the stale data is dropped, so nothing stale is rendered");

  /* The refetch that follows lands through setData — which must not re-enter
     the invalidation path, or the query would refetch forever. */
  q.queryCache.setData(key, { pages: [], ts: 2 });
  ok(calls === 1, "and exactly once — the refetch that lands does not re-trigger it");

  off();
  q.queryClient.invalidateQueries(["feed"]);
  ok(calls === 1, "after unsubscribing nothing fires — the listener does not leak");
}

const main = async () => {
  section("retry policy: what is transient, and how long to wait");
  {
    const httpError = (status, headers) => ({ response: { status, data: {}, headers: headers || {} } });

    ok(q.isRetryable(httpError(429)), "429 is transient — the server asked for a pause, not a refusal");
    ok(q.isRetryable(httpError(500)) && q.isRetryable(httpError(503)), "5xx is transient");
    ok(q.isRetryable(httpError(408)), "408 is transient");
    ok(!q.isRetryable(httpError(400)) && !q.isRetryable(httpError(401)) && !q.isRetryable(httpError(404)), "4xx is not");
    ok(q.isRetryable(new Error("Network Error")), "no response at all is transient");
    ok(!q.isRetryable(null), "no error is not");

    ok(q.retryAfterMs(httpError(429, { "retry-after": "3" })) === 3000, "Retry-After in seconds");
    ok(q.retryAfterMs(httpError(429, { "Retry-After": "2" })) === 2000, "the header name is case-insensitive");
    ok(q.retryAfterMs(httpError(429)) === 0, "no header means no stated delay");
    ok(q.retryAfterMs(httpError(429, { "retry-after": "soon" })) === 0, "an unparseable value is ignored");
    ok(q.retryAfterMs(httpError(429, { "retry-after": "-5" })) === 0, "a negative delay is clamped to zero");
    const dateDelay = q.retryAfterMs(httpError(429, { "retry-after": new Date(Date.now() + 5000).toUTCString() }));
    ok(dateDelay > 3000 && dateDelay <= 5000, "an HTTP date becomes a delay", `${dateDelay}ms`);

    /* The loop: a short Retry-After is waited out and the request is tried
       again; a long one is not sat out — the caller gets the 429 now, which is
       what the rate-limit UI needs. */
    const run = async (headers) => {
      let attempts = 0;
      globalThis.__apiRequest = async () => {
        attempts += 1;
        throw httpError(429, headers);
      };
      const started = Date.now();
      let threw = false;
      try {
        await q.fetchWithRetry("/limited", { retries: 2 });
      } catch {
        threw = true;
      }
      return { attempts, threw, elapsed: Date.now() - started };
    };

    const short = await run({ "retry-after": "0.05" });
    ok(short.threw && short.attempts === 3, "a 429 with a short Retry-After is retried (1 + 2)", `attempts=${short.attempts}`);
    ok(short.elapsed >= 50, "…but only after the delay the server named", `${short.elapsed}ms`);

    const long = await run({ "retry-after": "60" });
    ok(long.threw && long.attempts === 1, "a 429 that says 'come back in a minute' is surfaced at once", `attempts=${long.attempts}`);
    ok(long.elapsed < 1000, "…without holding the request open", `${long.elapsed}ms`);

    const none = await run({});
    ok(none.threw && none.attempts === 3, "with no Retry-After the ordinary backoff applies", `attempts=${none.attempts}`);
    delete globalThis.__apiRequest;
  }

  section("cancelled requests are recognised and never retried");
  ok(q.isCancelled({ code: "ERR_CANCELED" }), "axios ERR_CANCELED");
  ok(q.isCancelled({ name: "CanceledError" }), "CanceledError");
  ok(!q.isCancelled({ response: { status: 500 } }), "a 500 is NOT a cancellation — it must be reported");

  console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
