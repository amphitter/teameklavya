#!/usr/bin/env node
/**
 * Domain configuration — unit tests (no DB, no HTTP).
 *
 * These cover the two pieces of code that decide which frontend origin the API
 * trusts and which origin it puts in links sent to users. Both broke silently
 * on the previous domain migration — the CORS allowlist had a hard-coded host,
 * and FRONTEND_URL was interpolated straight into email links — so they are
 * pinned here.
 *
 *   node tests/domain-config.selftest.js
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const { normalizeOrigin, expandOrigins } = require("../config/cors-origins");
const { frontendBaseUrl } = require("../utils/frontend-url");

let passed = 0;
let failed = 0;
const failures = [];

function sec(title) {
  console.log(`\n── ${title} ──`);
}
function ok(name, cond, detail = "") {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function has(list, value) {
  return list.includes(value);
}

// Set the given env vars for the duration of fn, then restore whatever was
// there before (including "was not set at all").
function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function run() {
  console.log("=== Domain Config Selftest ===");

  // ── 1. normalizeOrigin ────────────────────────────────────────────────
  sec("1. normalizeOrigin");
  ok("strips trailing slashes", normalizeOrigin("https://eventhub.ayanam.in/") === "https://eventhub.ayanam.in");
  ok("strips several trailing slashes", normalizeOrigin("https://eventhub.ayanam.in///") === "https://eventhub.ayanam.in");
  ok("trims whitespace", normalizeOrigin("  https://eventhub.ayanam.in  ") === "https://eventhub.ayanam.in");
  ok("rejects a bare host (no scheme)", normalizeOrigin("eventhub.ayanam.in") === null);
  ok("rejects non-http schemes", normalizeOrigin("javascript:alert(1)") === null);
  ok("rejects empty / null", normalizeOrigin("") === null && normalizeOrigin(null) === null);

  // ── 2. expandOrigins — apex ⇄ www for ANY domain ──────────────────────
  sec("2. expandOrigins (apex ⇄ www)");
  const apex = expandOrigins(["https://eventhub.ayanam.in"], { includeDev: false });
  ok("allows the configured origin", has(apex, "https://eventhub.ayanam.in"), apex.join(","));
  ok("also allows its www form", has(apex, "https://www.eventhub.ayanam.in"), apex.join(","));
  ok("exactly two origins, no extras", apex.length === 2, apex.join(","));

  const www = expandOrigins(["https://www.eventhub.ayanam.in"], { includeDev: false });
  ok("works in reverse (www → apex)", has(www, "https://eventhub.ayanam.in") && has(www, "https://www.eventhub.ayanam.in"), www.join(","));

  ok(
    "normalizes before expanding",
    has(expandOrigins(["https://eventhub.ayanam.in/"], { includeDev: false }), "https://www.eventhub.ayanam.in")
  );

  const multi = expandOrigins(["https://eventhub.ayanam.in", "https://eventhub-git-main.vercel.app"], { includeDev: false });
  ok("supports a comma-separated list", multi.length === 4, multi.join(","));

  // ── 3. expandOrigins — nothing else is trusted ────────────────────────
  sec("3. expandOrigins (least privilege)");
  ok("does NOT trust a sibling subdomain", !has(apex, "https://evil.ayanam.in"));
  ok("does NOT trust the API's own subdomain", !has(apex, "https://api.eventhub.ayanam.in"));
  ok("does NOT trust http when https is configured", !has(apex, "http://eventhub.ayanam.in"));
  ok("does NOT trust the apex zone", !has(apex, "https://ayanam.in"));
  ok("drops malformed entries instead of throwing", expandOrigins(["eventhub.ayanam.in", "", "ftp://x.y"], { includeDev: false }).length === 0);

  const local = expandOrigins(["http://localhost:3100", "http://127.0.0.1:3000"], { includeDev: false });
  ok("no www variant for localhost / IPs", local.length === 2, local.join(","));

  const dev = expandOrigins(["https://eventhub.ayanam.in"], { includeDev: true });
  ok("dev origins only when asked", has(dev, "http://localhost:3000") && !has(apex, "http://localhost:3000"));

  // ── 4. frontendBaseUrl — one origin for links ─────────────────────────
  sec("4. frontendBaseUrl");
  withEnv({ FRONTEND_URL: "https://eventhub.ayanam.in", NODE_ENV: "production" }, () => {
    ok("returns the configured origin", frontendBaseUrl() === "https://eventhub.ayanam.in");
  });
  withEnv({ FRONTEND_URL: "https://eventhub.ayanam.in/", NODE_ENV: "production" }, () => {
    ok("strips the trailing slash", frontendBaseUrl() === "https://eventhub.ayanam.in");
  });
  withEnv({ FRONTEND_URL: "https://eventhub.ayanam.in,https://www.eventhub.ayanam.in", NODE_ENV: "production" }, () => {
    ok("takes the FIRST origin of a comma list", frontendBaseUrl() === "https://eventhub.ayanam.in");
  });
  withEnv({ FRONTEND_URL: undefined, NODE_ENV: "test" }, () => {
    ok("returns '' when unset", frontendBaseUrl() === "");
  });
  withEnv({ FRONTEND_URL: "eventhub.ayanam.in", NODE_ENV: "test" }, () => {
    ok("returns '' when malformed", frontendBaseUrl() === "");
  });

  // ── 4b. Calendar export follows the same origin ───────────────────────
  sec("4b. ICS export");
  const { generateEventICS } = require("../utils/ics");
  const sampleEvent = {
    _id: "000000000000000000000001",
    slug: "demo-event",
    title: "Demo",
    startDate: new Date("2026-01-01T10:00:00Z"),
  };
  withEnv({ FRONTEND_URL: "https://eventhub.ayanam.in", NODE_ENV: "production" }, () => {
    const ics = generateEventICS(sampleEvent);
    ok("event link uses the configured frontend", ics.includes("URL:https://eventhub.ayanam.in/events/demo-event"), ics);
    ok("no hard-coded domain in the invite", !/eventhub\.app/.test(ics));
  });
  withEnv({ FRONTEND_URL: undefined, NODE_ENV: "test" }, () => {
    const ics = generateEventICS(sampleEvent);
    ok("link is omitted (not wrong) when FRONTEND_URL is unset", !ics.includes("URL:"));
  });

  // ── 5. server.js wiring ───────────────────────────────────────────────
  sec("5. server.js wiring");
  const serverSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  ok("uses the shared allowlist module", serverSrc.includes("require('./config/cors-origins')"));
  ok("no hard-coded domain left in the allowlist", !/teameklavya\.xyz/.test(serverSrc));
  ok("still logs the allowed origins", serverSrc.includes("[cors] Allowed origins"));

  const linkBuilders = [
    "controllers/auth.controller.js",
    "controllers/event.controller.js",
    "controllers/communication.controller.js",
    "routes/google.routes.js",
  ];
  for (const rel of linkBuilders) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    ok(`${rel} builds links via frontendBaseUrl()`, src.includes("frontendBaseUrl()"));
    ok(`${rel} never interpolates FRONTEND_URL into a link`, !/\$\{process\.env\.FRONTEND_URL\}/.test(src));
  }

  // ── 6. Google OAuth is optional — it must not block boot ──────────────
  sec("6. Google OAuth is optional");
  const { googleOAuthConfigured, missingGoogleOAuthVars } = require("../config/google-oauth");
  const NO_GOOGLE = {
    GOOGLE_CLIENT_ID: undefined,
    GOOGLE_CLIENT_SECRET: undefined,
    GOOGLE_CALLBACK_URL: undefined,
  };
  withEnv(NO_GOOGLE, () => {
    ok("reports not configured when all three are missing", googleOAuthConfigured() === false);
    ok("names every missing variable", missingGoogleOAuthVars().length === 3);
  });
  withEnv({ ...NO_GOOGLE, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" }, () => {
    ok("a missing callback URL still counts as not configured", googleOAuthConfigured() === false);
  });
  withEnv(
    {
      GOOGLE_CLIENT_ID: "id",
      GOOGLE_CLIENT_SECRET: "secret",
      GOOGLE_CALLBACK_URL: "https://api.eventhub.ayanam.in/api/auth/google/callback",
    },
    () => {
      ok("reports configured when all three are present", googleOAuthConfigured() === true);
    }
  );

  // The regression this pins: requiring the passport config with no Google
  // credentials used to throw "OAuth2Strategy requires a clientID option"
  // while server.js was loading, so the process died before binding a port.
  withEnv(NO_GOOGLE, () => {
    let thrown = null;
    try {
      delete require.cache[require.resolve("../config/passport")];
      require("../config/passport");
    } catch (err) {
      thrown = err;
    }
    ok("passport config loads with no Google credentials", !thrown, thrown && thrown.message);
  });
  withEnv(
    {
      GOOGLE_CLIENT_ID: "id",
      GOOGLE_CLIENT_SECRET: "secret",
      GOOGLE_CALLBACK_URL: "https://api.eventhub.ayanam.in/api/auth/google/callback",
    },
    () => {
      let thrown = null;
      try {
        delete require.cache[require.resolve("../config/passport")];
        require("../config/passport");
      } catch (err) {
        thrown = err;
      }
      ok("passport config loads with Google credentials", !thrown, thrown && thrown.message);
    }
  );
  delete require.cache[require.resolve("../config/passport")];

  const googleRoutesSrc = fs.readFileSync(path.join(ROOT, "routes/google.routes.js"), "utf8");
  ok("google routes guard on configuration", googleRoutesSrc.includes("requireGoogleOAuth"));
  ok("google failure redirect points at a real route", googleRoutesSrc.includes("failureRedirect: '/api/auth/google/fail'"));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log(`\nFailures:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
}

run();
