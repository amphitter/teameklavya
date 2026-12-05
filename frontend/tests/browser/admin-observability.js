/* Admin → Observability in a real browser (Stage C6).
   The API is mocked — this checks that the page shows what the endpoints
   return, that filters and paging reach the query, and that the result is
   accessible. Run it through ./run.sh admin-observability.js. */
const path = require("path");
const fs = require("fs");
const os = require("os");
const { createRequire } = require("module");

const DEPS = path.join(process.env.BROWSER_DEPS || __dirname, "node_modules");
const requireFromDeps = createRequire(path.join(DEPS, "noop.js"));
const pkg = requireFromDeps("@sparticuz/chromium");
const { chromium: pw } = requireFromDeps("playwright-core");

const BIN = path.join(DEPS, "@sparticuz", "chromium", "bin");
const BASE = `http://127.0.0.1:${process.env.PORT}`;
const AXE = fs.readFileSync(path.join(DEPS, "axe-core", "axe.min.js"), "utf8");
const SHOTS = process.env.SHOTS_DIR || path.join(os.tmpdir(), "eventhub-shots");
fs.mkdirSync(SHOTS, { recursive: true });

const iso = (days) => new Date(Date.now() + days * 86400000).toISOString();

const ADMIN = {
  _id: "admin1", firstName: "Ada", lastName: "Admin", username: "ada", email: "ada@example.com", emailVerified: true,
  role: "admin", isSuperAdmin: true, profile: { avatar: "", bio: "", institution: "", course: "", year: "", interests: [] },
};

const OVERVIEW = {
  success: true,
  health: {
    status: "degraded", service: "eventhub-api", timestamp: iso(0), uptimeSec: 3720,
    checks: [
      { name: "mongo", required: true, status: "ok", latencyMs: 4 },
      { name: "redis", required: false, status: "degraded", latencyMs: 1, detail: "circuit open, falling back to memory" },
      { name: "memory", required: false, status: "ok", latencyMs: 0, percent: 61, rssMb: 212 },
      { name: "eventLoop", required: false, status: "ok", latencyMs: 2 },
    ],
  },
  errors: {
    total: 14, distinct: 2, buffered: 14, capacity: 200, lastAt: iso(-0.01),
    forwarding: { configured: true, circuitOpen: true, sent: 12, failed: 5, dropped: 2 },
    top: [
      { fingerprint: "aaa", count: 12, name: "TypeError", message: "Cannot read properties of undefined", lastSeen: iso(-0.01) },
      { fingerprint: "bbb", count: 2, name: "Error", message: "SMTP timeout", lastSeen: iso(-0.2) },
    ],
  },
  recentErrors: [
    {
      id: "err1", at: iso(-0.01), fingerprint: "aaa", count: 12, name: "TypeError", message: "Cannot read properties of undefined",
      stack: "TypeError: Cannot read properties of undefined\n    at send (/app/services/email.service.js:42:13)",
      context: { requestId: "req-7", op: "POST /api/registration", status: 500, userId: "u1" },
    },
    { id: "err2", at: iso(-0.2), fingerprint: "bbb", count: 2, name: "Error", message: "SMTP timeout", stack: "", context: { op: "POST /api/cron/reminders", status: 500 } },
  ],
  jobs: {
    schedulers: [
      { name: "event-reminders", what: "e-mails attendees before their event starts", mode: "in-process", intervalMin: 15, externalEndpoint: "/api/cron/reminders" },
      { name: "enforcement-expiry", what: "lifts suspensions and IP restrictions when they end", mode: "in-process" },
      { name: "weekly-digest", what: "the weekly e-mail digest", mode: "external-cron", externalEndpoint: "/api/cron/weekly-digest" },
    ],
    cronSecretConfigured: true, queues: [], note: "Schedulers run inside the API process.",
  },
  log: { level: "info" },
};

const INFRA = {
  status: "WARNING",
  alerts: [{ section: "api", level: "WARNING", percent: 82, message: "API p95 latency 820ms against a 1000ms target" }],
};

/* Two trails, so the merged view, the filters and the paging all have
   something to do. */
const AUDIT = [
  { id: "m1", source: "moderation", at: iso(-0.1), action: "content_removed", actor: { id: "u2", name: "Kai Shah", username: "kai" }, actorType: "human", targetType: "post", targetId: "507f1f77bcf86cd799439011", reason: "Spam", policyCategory: "spam", details: "" },
  { id: "m2", source: "moderation", at: iso(-0.2), action: "user_suspended", actor: { id: "u2", name: "Kai Shah", username: "kai" }, actorType: "human", targetType: "user", targetId: "507f1f77bcf86cd799439012", reason: "Harassment", policyCategory: "harassment", details: "" },
  { id: "m3", source: "moderation", at: iso(-3), action: "content_quarantined", actor: null, actorType: "automated", targetType: "comment", targetId: "507f1f77bcf86cd799439013", reason: "Automated hold", policyCategory: "spam", details: "" },
  { id: "m4", source: "moderation", at: iso(-5), action: "report_submitted", actor: { id: "u3", name: "Ana Roy", username: "ana" }, actorType: "human", targetType: "report", targetId: "507f1f77bcf86cd799439014", reason: "", policyCategory: "", details: "" },
  { id: "o1", source: "ownership", at: iso(-0.3), action: "mfa_reset", actor: { id: "admin1", name: "Ada Admin", username: "ada" }, targetType: "platform", targetId: null, reason: "", details: '{"target":"u9"}' },
  { id: "o2", source: "ownership", at: iso(-4), action: "org_verified", actor: { id: "admin1", name: "Ada Admin", username: "ada" }, targetType: "organization", targetId: "507f1f77bcf86cd799439015", reason: "", details: "{}" },
];

let passed = 0;
let failed = 0;
const ok = (condition, label, detail = "") => {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ""}`);
  }
};

const requests = [];

async function mockApi(context) {
  const cors = (route) => {
    const origin = route.request().headers()["origin"] || "*";
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,authorization,x-requested-with,idempotency-key,x-cron-secret,x-device-id",
      vary: "Origin",
    };
  };
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", headers: cors(route), body: JSON.stringify(body) });

  await context.route("**/api/**", (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors(route), body: "" });
    const url = new URL(route.request().url());
    const p = url.pathname.replace(/^\/api/, "");
    requests.push(`${p}?${url.searchParams.toString()}`);

    if (p === "/auth/refresh") return json(route, { success: true, token: "t", accessToken: "t" });
    if (p === "/auth/me") return json(route, { success: true, user: ADMIN });
    if (p === "/admin/observability/overview") return json(route, OVERVIEW);
    if (p === "/admin/infrastructure") return json(route, INFRA);
    if (p === "/admin/observability/audit") {
      // The mock applies the same filters the real endpoint does, so a filter
      // that never reaches the query shows up as a wrong result.
      const source = url.searchParams.get("source") || "all";
      const action = url.searchParams.get("action");
      const targetType = url.searchParams.get("targetType");
      const limit = Number(url.searchParams.get("limit") || 25);
      const page = Number(url.searchParams.get("page") || 1);
      const matches = (entry) =>
        (source === "all" || entry.source === source) &&
        (!action || entry.action === action) &&
        (!targetType || entry.targetType === targetType);
      const all = AUDIT.filter(matches).sort((a, b) => new Date(b.at) - new Date(a.at));
      let entries;
      let hasMore;
      if (source === "all") {
        entries = all.slice(0, limit);
        hasMore = false;
      } else {
        entries = all.slice((page - 1) * limit, page * limit);
        hasMore = page * limit < all.length;
      }
      return json(route, { success: true, source, page, limit, total: all.length, hasMore, entries });
    }
    return json(route, { success: true });
  });
}

(async () => {
  const executablePath = await pkg.default.executablePath();
  const libs = await pkg.inflate(path.join(BIN, "al2023.tar.br"));
  const browser = await pw.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"], env: { ...process.env, LD_LIBRARY_PATH: path.join(libs, "lib") } });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await mockApi(context);
  await context.addInitScript((user) => {
    try {
      localStorage.setItem("user", JSON.stringify(user));
      localStorage.setItem("role", "admin");
    } catch {}
  }, ADMIN);

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error.message).split("\n")[0]));

  await page.goto(BASE + "/admin/observability", { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("h1:has-text('Observability')", { timeout: 15000 });
  await page.waitForTimeout(1500);
  const text = await page.textContent("main");

  console.log("\n── Header and alerts ──");
  ok(/Observability/.test(text), "the page renders");
  ok(/Degraded/.test(text), "the overall status is shown, in words");
  ok(/Redis is degraded — circuit open, falling back to memory \(optional; traffic still served\)/.test(text), "an optional dependency that is degraded says so, and that traffic is still served");
  ok(/API p95 latency 820ms against a 1000ms target/.test(text), "a budget alert from the infrastructure report is included");
  ok(/1 × content removed in the last 24 hours/.test(text) && /1 × user suspended in the last 24 hours/.test(text), "high-impact moderation actions of the last day are counted");
  ok(!/content quarantined in the last 24 hours/.test(text), "and one that is three days old is not");
  ok(/1 × mfa reset in the last 24 hours/.test(text), "so is an administrator's break-glass reset");
  ok(!/report submitted in the last 24 hours/.test(text) && !/org verified in the last 24 hours/.test(text), "and routine entries are not");
  ok(/circuit is open/i.test(text), "a monitor that is not receiving errors is an alert too");

  console.log("\n── Health, errors, jobs ──");
  ok(/Database/.test(text) && /required/.test(text) && /Redis/.test(text) && /optional/.test(text), "every check is listed with whether it is required");
  ok(/61% heap/.test(text) && /212 MB RSS/.test(text), "memory is shown with its numbers");
  ok(/Cannot read properties of undefined/.test(text) && /×12/.test(text), "an error is shown with how many times it has happened");
  ok(/POST \/api\/registration · status 500 · request req-7/.test(text), "and with the operation, status and request id");
  ok(/14 captured · 2 distinct · log level info · monitor circuit OPEN/.test(text), "the summary says what the monitor is doing");
  await page.click("details summary");
  await page.waitForTimeout(200);
  ok(await page.isVisible("details pre"), "the stack is there when asked for");
  ok(/event reminders/.test(text) && /every 15 min/.test(text) && /in process/.test(text) && /external cron/.test(text), "the schedulers are listed with how they run");
  ok(/POST \/api\/cron\/reminders/.test(text), "and the external trigger is named");
  ok(/Cron secret: configured/.test(text), "the cron secret's presence is reported");

  console.log("\n── Audit log ──");
  const headers = await page.$$eval("table thead th", (nodes) => nodes.map((n) => n.textContent.trim()));
  ok(headers.join("|") === "When|Trail|Action|Actor|Target|Reason", "the table has its six columns", headers.join("|"));
  ok((await page.$$eval("table thead th", (nodes) => nodes.every((n) => n.getAttribute("scope") === "col"))), "each header cell is a column header");
  const firstRow = await page.$$eval("table tbody tr:first-child td", (nodes) => nodes.map((n) => n.textContent.trim()));
  ok(/content removed/i.test(firstRow[2]) && /Kai Shah/.test(firstRow[3]) && /post · 439011/.test(firstRow[4]) && /Spam/.test(firstRow[5]), "a row reads as a sentence: who did what to which target, and why", firstRow.join(" | "));
  ok(/Unknown/.test(text) && /\(automated\)/.test(text), "a deleted actor and an automated actor are both labelled");
  ok(/6 matching entries/.test(text), "the count is shown");

  const lastAudit = () => [...requests].reverse().find((r) => r.startsWith("/admin/observability/audit"));
  await page.selectOption("#audit-source", "moderation");
  await page.waitForTimeout(700);
  ok(/source=moderation/.test(lastAudit() || ""), "choosing a trail puts it in the query", lastAudit());
  const moderationRows = await page.$$eval("table tbody tr", (nodes) => nodes.length);
  ok(moderationRows === 4, "and shows only that trail", String(moderationRows));
  ok(/Page 1 of 1/.test(await page.textContent("main")), "with a page count");

  await page.fill("#audit-action", "content_removed");
  await page.waitForTimeout(700);
  ok(/action=content_removed/.test(lastAudit() || ""), "the action filter reaches the query", lastAudit());
  ok((await page.$$eval("table tbody tr", (nodes) => nodes.length)) === 1, "and narrows the table to one row");

  await page.fill("#audit-action", "");
  await page.selectOption("#audit-target", "user");
  await page.waitForTimeout(700);
  ok(/targetType=user/.test(lastAudit() || ""), "the target filter reaches the query", lastAudit());
  ok((await page.$$eval("table tbody tr", (nodes) => nodes.length)) === 1, "and narrows the table");

  await page.selectOption("#audit-source", "ownership");
  await page.waitForTimeout(700);
  ok(/source=ownership/.test(lastAudit() || "") && !/targetType=/.test(lastAudit() || ""), "the target filter is not sent for the ownership trail, which has no target type", lastAudit());
  ok(await page.isDisabled('button[aria-label="Next page"]'), "and there is no next page when everything fits");

  await page.selectOption("#audit-source", "moderation");
  await page.selectOption("#audit-target", "");
  await page.waitForTimeout(700);
  // Four moderation entries at 25 a page: one page. Paging needs a smaller page
  // to be exercised here, so assert the control's state rather than a click.
  ok(await page.isDisabled('button[aria-label="Previous page"]'), "Previous is disabled on the first page");

  await page.selectOption("#audit-source", "all");
  await page.waitForTimeout(700);
  ok(/Showing the most recent entries of both trails/.test(await page.textContent("main")), "the merged view says what it is");

  await page.screenshot({ path: path.join(SHOTS, "admin-observability.png"), fullPage: true });

  console.log("\n── Accessibility ──");
  await page.evaluate(AXE);
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    return await axe.run(document, { resultTypes: ["violations"], runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] } });
  });
  const serious = result.violations.filter((v) => ["critical", "serious"].includes(v.impact));
  for (const v of serious) {
    console.log(`    · [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length})`);
    for (const node of v.nodes.slice(0, 3)) {
      console.log(`        ${(node.html || "").replace(/\s+/g, " ").slice(0, 150)}`);
      if (node.failureSummary) console.log(`          → ${node.failureSummary.split("\n").filter(Boolean).slice(1).join(" | ").slice(0, 300)}`);
    }
  }
  ok(serious.length === 0, "no serious or critical accessibility violation", serious.map((v) => v.id).join(", "));
  ok(pageErrors.length === 0, "no uncaught page errors", pageErrors.slice(0, 3).join(" | "));

  await browser.close();
  console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FAILED:", String(error && error.stack).split("\n").slice(0, 10).join("\n"));
  process.exit(1);
});
