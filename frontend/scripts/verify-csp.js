#!/usr/bin/env node
/**
 * Check the pages a production build actually serves against the
 * Content-Security-Policy each response carries.
 *
 *   npm run build && npm run verify:csp
 *
 * Why this exists. The unit tests check the policy that is *built*; this checks
 * the policy that is *served*, against the page it was served with. A nonce
 * that is generated but never put on a script, a script added by a new
 * dependency, a page that slips out of the middleware's matcher — none of
 * those fail a unit test, and under an enforced policy each of them breaks the
 * site for every visitor silently: the browser simply refuses to run the
 * script and the page stays blank.
 *
 * So this starts `next start` on a free port, fetches every route in the build
 * (static routes as they are, dynamic ones with sample values), and for each
 * response checks:
 *
 *   - the policy is present and its nonce is a fresh 32-hex value
 *   - the fixed headers are the ones the policy was written for
 *   - every inline <script> carries exactly that page's nonce
 *   - every external script and stylesheet is same-origin or allowed by the
 *     policy's own script-src / style-src
 *   - no inline event-handler attribute, no javascript: URL, no <object>
 *   - any <iframe> points at an origin frame-src allows
 *   - static files (sw.js, manifest, icons, robots, sitemap) get the fixed
 *     headers and no page policy
 *
 * It does not judge the page's data: routes are fetched as they are, with
 * whatever the API returns (or fails to return).
 */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const BUILD = path.join(ROOT, ".next");
const REQUEST_TIMEOUT_MS = Number(process.env.VERIFY_TIMEOUT_MS || 20000);
const CONCURRENCY = Number(process.env.VERIFY_CONCURRENCY || 6);
const STARTUP_TIMEOUT_MS = 90000;

const SAMPLES = { slug: "sample", id: "1", eventId: "1", token: "token" };
const STATIC_FILES = ["/sw.js", "/manifest.json", "/favicon.ico", "/robots.txt", "/sitemap.xml"];
const FIXED_HEADERS = [
  ["strict-transport-security", "max-age=63072000; includeSubDomains; preload"],
  ["x-content-type-options", "nosniff"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
];

function sampleRoute(route) {
  return route
    .replace(/\[\.\.\.([^\]]+)\]/g, "sample")
    .replace(/\[([^\]]+)\]/g, (_, name) => SAMPLES[name] || "sample");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const directive = (csp, name) =>
  (csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `)) || "")
    .split(/\s+/)
    .slice(1);

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "")
    .replace(/&newline;/gi, "");
}

function sourceAllows(source, url, selfOrigin) {
  if (source === "'self'") return url.origin === selfOrigin;
  if (source === "*") return true;
  const wildcard = /^(\w+):\/\/\*\.([^/]+)$/.exec(source);
  if (wildcard) {
    return url.protocol === `${wildcard[1]}:` && (url.hostname === wildcard[2] || url.hostname.endsWith(`.${wildcard[2]}`));
  }
  if (/^\w+:\/\//.test(source)) {
    try {
      return new URL(source).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false; // 'nonce-…', 'sha256-…', 'unsafe-inline', data:, blob: — none is an origin
}

function allowedBy(sources, raw, base, selfOrigin) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return false;
  }
  return sources.some((source) => sourceAllows(source, url, selfOrigin));
}

const problems = [];
const stats = { routes: 0, html: 0, inline: 0, external: 0, dataBlocks: 0, iframes: 0, nonces: new Set(), policies: 0 };

function checkPage(route, res, html, base) {
  const csp = res.headers.get("content-security-policy");
  if (!csp) return problems.push(`${route}: no Content-Security-Policy (status ${res.status})`);

  const nonceSource = directive(csp, "script-src").find((source) => source.startsWith("'nonce-"));
  if (!nonceSource) return problems.push(`${route}: the policy has no nonce in script-src`);
  const nonce = nonceSource.slice(7, -1);
  if (!/^[0-9a-f]{32}$/.test(nonce)) problems.push(`${route}: nonce is not 32 hex characters`);
  stats.nonces.add(nonce);
  stats.policies += 1;

  for (const [header, expected] of FIXED_HEADERS) {
    if (res.headers.get(header) !== expected) problems.push(`${route}: ${header} is ${JSON.stringify(res.headers.get(header))}`);
  }
  if (res.headers.get("x-frame-options") !== "SAMEORIGIN" && !/frame-ancestors \*/.test(csp)) {
    problems.push(`${route}: x-frame-options is ${JSON.stringify(res.headers.get("x-frame-options"))}`);
  }

  if (res.status !== 200 || !html) return; // an error page still has to carry the policy; there is no HTML to read
  stats.html += 1;

  const scriptSrc = directive(csp, "script-src");
  const styleSrc = directive(csp, "style-src");
  const frameSrc = directive(csp, "frame-src");

  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = match[1];
    const src = /\bsrc\s*=\s*"([^"]*)"/.exec(attrs);
    if (src) {
      stats.external += 1;
      if (!allowedBy(scriptSrc, decodeEntities(src[1]), base, base)) {
        problems.push(`${route}: script from an origin script-src does not allow — ${src[1]}`);
      }
      continue;
    }
    if (/type\s*=\s*"application\/ld\+json"/i.test(attrs)) {
      stats.dataBlocks += 1; // structured data: never executed
      continue;
    }
    stats.inline += 1;
    const tagNonce = /\bnonce\s*=\s*"([^"]*)"/.exec(attrs);
    if (!tagNonce) problems.push(`${route}: inline script WITHOUT a nonce — ${match[2].trim().slice(0, 60)}…`);
    else if (tagNonce[1] !== nonce) problems.push(`${route}: inline script nonce does not match the policy on the same response`);
  }

  for (const match of html.matchAll(/<link\b[^>]*rel\s*=\s*"stylesheet"[^>]*>/gi)) {
    const href = /\bhref\s*=\s*"([^"]*)"/.exec(match[0]);
    if (href && !allowedBy(styleSrc, decodeEntities(href[1]), base, base)) {
      problems.push(`${route}: stylesheet from an origin style-src does not allow — ${href[1]}`);
    }
  }

  // Attributes: inline event handlers and javascript: URLs. Scanned per tag so
  // that page text which merely looks like an attribute is not a finding.
  const withoutScripts = html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<style\b[\s\S]*?<\/style>/gi, "");
  for (const tag of withoutScripts.matchAll(/<[a-zA-Z][^>]*>/g)) {
    const text = tag[0];
    if (/^<iframe\b/i.test(text)) {
      const src = /\bsrc\s*=\s*"([^"]*)"/.exec(text);
      if (src) {
        stats.iframes += 1;
        if (!allowedBy(frameSrc, decodeEntities(src[1]), base, base)) {
          problems.push(`${route}: iframe src is not allowed by frame-src — ${src[1]}`);
        }
      }
      continue;
    }
    if (/^<(object|embed|applet)\b/i.test(text)) problems.push(`${route}: <${/^<(\w+)/.exec(text)[1]}> — object-src is 'none'`);
    for (const attr of text.matchAll(/\s([a-zA-Z][\w-]*)\s*=\s*"([^"]*)"/g)) {
      const name = attr[1].toLowerCase();
      if (name.startsWith("on")) problems.push(`${route}: inline event handler ${name}=`);
      if (["href", "src", "action", "formaction", "xlink:href"].includes(name)) {
        const value = decodeEntities(attr[2]).replace(/[\s\u0000-\u001f]+/g, "");
        if (/^javascript:/i.test(value)) problems.push(`${route}: javascript: URL in ${name}`);
      }
    }
  }
}

async function checkStaticFile(route, base) {
  let res;
  try {
    res = await fetch(base + route, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    return problems.push(`${route}: ${error.message}`);
  }
  if (res.headers.get("content-security-policy")) problems.push(`${route}: a static file was given a page policy`);
  for (const [header, expected] of FIXED_HEADERS) {
    if (res.headers.get(header) !== expected) problems.push(`${route}: ${header} is ${JSON.stringify(res.headers.get(header))}`);
  }
}

async function main() {
  const manifestPath = path.join(BUILD, "app-path-routes-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    console.error("verify-csp: no production build found — run `npm run build` first.");
    process.exit(2);
  }

  const pageRoutes = Object.values(JSON.parse(fs.readFileSync(manifestPath, "utf8")))
    .filter((route) => !/\.(xml|txt|ico|json|png|jpe?g|svg|webp|css|js|map)$/.test(route))
    .map(sampleRoute);
  const routes = [...new Set([...pageRoutes, "/does-not-exist"])];

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [require.resolve("next/dist/bin/next"), "start", "-p", String(port), "-H", "127.0.0.1"],
    { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_ENV: "production" } },
  );
  let serverLog = "";
  child.stdout.on("data", (chunk) => (serverLog += chunk));
  child.stderr.on("data", (chunk) => (serverLog += chunk));
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  };
  process.on("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

  let exited = false;
  child.on("exit", () => (exited = true));

  const started = Date.now();
  let ready = false;
  while (!ready && !exited && Date.now() - started < STARTUP_TIMEOUT_MS) {
    try {
      await fetch(`${base}/does-not-exist`, { signal: AbortSignal.timeout(2000) });
      ready = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!ready) {
    console.error(`verify-csp: the server did not answer within ${STARTUP_TIMEOUT_MS / 1000}s\n${serverLog}`);
    process.exit(1);
  }

  let next = 0;
  async function worker() {
    while (next < routes.length) {
      const route = routes[next++];
      stats.routes += 1;
      let res;
      try {
        res = await fetch(base + route, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (error) {
        problems.push(`${route}: ${error.message}`);
        continue;
      }
      const type = res.headers.get("content-type") || "";
      const html = type.includes("text/html") ? await res.text() : "";
      checkPage(route, res, html, base);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await Promise.all(STATIC_FILES.map((route) => checkStaticFile(route, base)));

  stop();

  if (stats.policies > 1 && stats.nonces.size !== stats.policies) {
    problems.push(`only ${stats.nonces.size} distinct nonces across ${stats.policies} responses — a nonce must be fresh per response`);
  }

  console.log(
    `verify-csp: ${stats.routes} routes, ${stats.html} HTML pages, ${stats.inline} inline scripts, ${stats.external} external scripts, ` +
      `${stats.dataBlocks} data blocks, ${stats.iframes} iframes, ${stats.nonces.size} distinct nonces`,
  );

  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const problem of problems.slice(0, 60)) console.error(`  - ${problem}`);
    if (problems.length > 60) console.error(`  … and ${problems.length - 60} more`);
    process.exit(1);
  }
  console.log("every page's inline scripts carry that page's nonce; nothing is loaded from an origin the policy does not allow");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
