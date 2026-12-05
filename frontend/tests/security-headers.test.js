/**
 * The security headers this app sends.
 *
 *   node tests/run-security-headers-tests.js
 *
 * What is checked here is the POLICY, not the browser's enforcement of it
 * (there is no browser in this test): the real src/lib/security-headers.ts
 * and the real src/middleware.ts, driven with a real NextRequest.
 *
 * The property that matters most: under `enforce`, the only scripts a page may
 * run are its own bundles and the ones carrying this request's nonce. An
 * injected `<script>`, an `onerror=` attribute, a `javascript:` URL — none of
 * them has a nonce, so none of them runs.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");

const root = path.resolve(__dirname, "..");
const SRC = path.join(root, "src");

/* ── TypeScript through Next's own compiler, with the "@/…" alias ─────────── */
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request.startsWith("@/")) return originalResolve.call(this, path.join(SRC, request.slice(2)), parent, ...rest);
  return originalResolve.call(this, request, parent, ...rest);
};
const swc = require(path.join(root, "node_modules/next/dist/build/swc"));
for (const ext of [".ts", ".tsx"]) {
  require.extensions[ext] = (module, filename) => {
    const out = swc.transformSync(fs.readFileSync(filename, "utf8"), {
      filename,
      jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } }, target: "es2020" },
      module: { type: "commonjs" },
    });
    module._compile(out.code, filename);
  };
}

const { buildCsp, cspMode, framingAllowed, securityHeaders, apiOriginFor } = require("@/lib/security-headers");
const { NextRequest } = require("next/server");
const { middleware } = require("@/middleware");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
  }
}

/** "script-src 'self' 'nonce-x'" → { "script-src": ["'self'", "'nonce-x'"] } */
const directivesOf = (policy) =>
  Object.fromEntries(
    policy
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...sources] = part.split(/\s+/);
        return [name, sources];
      })
  );

const withEnv = (values, fn) => {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const request = (url = "https://eventhub.aynam.in/events") => new NextRequest(url);

console.log("\n═══ The enforced policy ═══\n");

test("only this app's own scripts, and the ones carrying this request's nonce, may run", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123" }));
  assert.deepStrictEqual(d["script-src"], ["'self'", "'nonce-abc123'", "https://maps.googleapis.com"]);
  assert.ok(!d["script-src"].includes("'unsafe-inline'"), "no inline scripts without the nonce");
  assert.ok(!d["script-src"].includes("'unsafe-eval'"), "no eval in a production build");
  assert.ok(!d["script-src"].includes("'strict-dynamic'"), "the Maps loader is inserted by an event handler, not by a trusted script");
});

test("nothing may be framed in, plugged in, or re-based", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123" }));
  assert.deepStrictEqual(d["object-src"], ["'none'"]);
  assert.deepStrictEqual(d["base-uri"], ["'self'"]);
  assert.deepStrictEqual(d["form-action"], ["'self'"]);
  assert.deepStrictEqual(d["frame-ancestors"], ["'self'"]);
  assert.deepStrictEqual(d["default-src"], ["'self'"]);
});

test("the browser may talk to the API over HTTP and WebSocket, and to nothing else", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123", apiOrigin: "https://api.eventhub.aynam.in" }));
  assert.deepStrictEqual(d["connect-src"], [
    "'self'",
    "https://api.eventhub.aynam.in",
    "wss://api.eventhub.aynam.in",
    "https://maps.googleapis.com",
  ]);
});

test("in same-origin mode the connection is allowed on the origin the page came from", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123", apiOrigin: null, selfOrigin: "https://3000-sandbox.e2b.app" }));
  assert.deepStrictEqual(d["connect-src"], ["'self'", "wss://3000-sandbox.e2b.app", "https://maps.googleapis.com"]);
  const plain = directivesOf(buildCsp({ nonce: "abc123", selfOrigin: "http://localhost:3000" }));
  assert.ok(plain["connect-src"].includes("ws://localhost:3000"));
  assert.ok(!plain["connect-src"].includes("http://localhost:3000"), "'self' already says that");
});

test("images and video come from anywhere on HTTPS, a blob or a data URL — and nowhere else", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123" }));
  assert.deepStrictEqual(d["img-src"], ["'self'", "data:", "blob:", "https:"]);
  assert.deepStrictEqual(d["media-src"], ["'self'", "blob:", "https:"]);
  assert.ok(!d["img-src"].includes("http:"), "no plaintext image sources");
});

test("map embeds are limited to Google, unless an operator widens the list", () => {
  assert.deepStrictEqual(directivesOf(buildCsp({ nonce: "x" }))["frame-src"], [
    "https://www.google.com",
    "https://maps.google.com",
  ]);
  assert.deepStrictEqual(directivesOf(buildCsp({ nonce: "x", frameOrigins: "https://www.google.com, https://maps.example.edu" }))["frame-src"], [
    "https://www.google.com",
    "https://maps.example.edu",
  ]);
});

test("inline styles are allowed (React sets style attributes); inline scripts are not", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123" }));
  assert.ok(d["style-src"].includes("'unsafe-inline'"));
  assert.ok(!d["script-src"].includes("'unsafe-inline'"));
});

console.log("\n═══ Modes ═══\n");

test("CSP_MODE is read as written, and defaults to enforce in production", () => {
  assert.strictEqual(cspMode({ NODE_ENV: "production" }), "enforce");
  assert.strictEqual(cspMode({ NODE_ENV: "development" }), "report-only");
  assert.strictEqual(cspMode({ NODE_ENV: "production", CSP_MODE: "off" }), "off");
  assert.strictEqual(cspMode({ NODE_ENV: "production", CSP_MODE: "report-only" }), "report-only");
  assert.strictEqual(cspMode({ NODE_ENV: "production", CSP_MODE: "ENFORCE" }), "enforce");
  assert.strictEqual(cspMode({ NODE_ENV: "production", CSP_MODE: "yes" }), "enforce", "a typo does not silently disable the policy");
});

test("without a nonce (report-only) the policy still describes the page, and blocks nothing", () => {
  const d = directivesOf(buildCsp({}));
  assert.ok(d["script-src"].includes("'unsafe-inline'"));
  assert.ok(!d["script-src"].some((source) => source.startsWith("'nonce-")));
});

test("a development build may evaluate generated code", () => {
  const d = directivesOf(buildCsp({ nonce: "abc123", isDev: true }));
  assert.ok(d["script-src"].includes("'unsafe-eval'"));
});

console.log("\n═══ What the middleware sends ═══\n");

test("enforce: a fresh nonce on every response, in a policy that requires it", () => {
  withEnv({ CSP_MODE: "enforce", NODE_ENV: "production", NEXT_PUBLIC_API_URL: "https://api.eventhub.aynam.in", ALLOW_FRAMING: undefined }, () => {
    const first = middleware(request());
    const second = middleware(request());
    const policy = first.headers.get("content-security-policy");
    assert.ok(policy, "the policy is on the response");
    const nonce = directivesOf(policy)["script-src"].find((source) => source.startsWith("'nonce-"));
    assert.match(nonce, /^'nonce-[0-9a-f]{32}'$/);
    const again = directivesOf(second.headers.get("content-security-policy"))["script-src"].find((source) => source.startsWith("'nonce-"));
    assert.notStrictEqual(nonce, again, "never the same nonce twice");
    // …and it is forwarded inward, which is where Next.js reads it from.
    const forwarded = first.headers.get("x-middleware-request-content-security-policy");
    assert.strictEqual(forwarded, policy);
    assert.strictEqual(first.headers.get("x-middleware-request-x-nonce"), nonce.slice(7, -1));
  });
});

test("report-only: the same policy under the report-only header, and nothing enforced", () => {
  withEnv({ CSP_MODE: "report-only", NODE_ENV: "production" }, () => {
    const response = middleware(request());
    assert.strictEqual(response.headers.get("content-security-policy"), null);
    assert.ok(response.headers.get("content-security-policy-report-only"));
    assert.strictEqual(response.headers.get("x-middleware-request-x-nonce"), null);
  });
});

test("off: no policy at all", () => {
  withEnv({ CSP_MODE: "off", NODE_ENV: "production" }, () => {
    const response = middleware(request());
    assert.strictEqual(response.headers.get("content-security-policy"), null);
    assert.strictEqual(response.headers.get("content-security-policy-report-only"), null);
  });
});

console.log("\n═══ The fixed headers ═══\n");

test("HSTS, nosniff, a referrer policy, a permissions policy and frame protection", () => {
  const headers = Object.fromEntries(securityHeaders().map(({ key, value }) => [key.toLowerCase(), value]));
  assert.match(headers["strict-transport-security"], /^max-age=63072000; includeSubDomains; preload$/);
  assert.strictEqual(headers["x-content-type-options"], "nosniff");
  assert.strictEqual(headers["referrer-policy"], "strict-origin-when-cross-origin");
  assert.strictEqual(headers["x-frame-options"], "SAMEORIGIN");
  assert.match(headers["permissions-policy"], /camera=\(self\)/);
  assert.match(headers["permissions-policy"], /microphone=\(\)/);
  assert.strictEqual(headers["cross-origin-opener-policy"], "same-origin-allow-popups");
  assert.strictEqual(headers["cross-origin-embedder-policy"], undefined, "third-party images must keep loading");
});

test("framing can be allowed for a preview — and only then", () => {
  assert.strictEqual(framingAllowed({}), false);
  assert.strictEqual(framingAllowed({ ALLOW_FRAMING: "1" }), true);
  const headers = Object.fromEntries(securityHeaders({ allowFraming: true }).map(({ key, value }) => [key.toLowerCase(), value]));
  assert.strictEqual(headers["x-frame-options"], undefined);
  assert.deepStrictEqual(directivesOf(buildCsp({ nonce: "x", allowFraming: true }))["frame-ancestors"], ["*"]);
});

test("the API origin is worked out the same way the app's own code works it out", () => {
  assert.strictEqual(apiOriginFor({ NEXT_PUBLIC_API_URL: "https://api.eventhub.aynam.in" }), "https://api.eventhub.aynam.in");
  assert.strictEqual(apiOriginFor({ NEXT_PUBLIC_API_URL: "https://api.eventhub.aynam.in/" }), "https://api.eventhub.aynam.in");
  assert.strictEqual(apiOriginFor({ NEXT_PUBLIC_API_URL: "same-origin" }), null);
  assert.strictEqual(apiOriginFor({}), "https://api.eventhub.aynam.in", "unset falls back to the deployed backend");
});

console.log(`\n  SECURITY HEADERS: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
