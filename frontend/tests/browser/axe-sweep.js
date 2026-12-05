/* axe-core sweep over the main surfaces (Stage C1's "AA contrast" claim).
   The API is mocked, so this checks the chrome and the empty/loaded states the
   mock produces — not live data. Prints one line per route and a sample of
   each serious/critical rule.

     ./run.sh axe-sweep.js            light theme
     THEME=dark ./run.sh axe-sweep.js dark theme
   It exits 0 either way: read the per-route lines. */
const path = require("path");
const fs = require("fs");
const os = require("os");

/* The browser packages are deliberately NOT dependencies of the frontend (a
   Chromium binary in `npm ci` would slow every CI job). Point BROWSER_DEPS at
   a scratch directory whose node_modules/ holds playwright-core,
   @sparticuz/chromium and axe-core; see README.md. */
const DEPS = path.join(process.env.BROWSER_DEPS || __dirname, "node_modules");
/* Resolved from inside the scratch directory, so package `exports` apply —
   an absolute path to the package folder would not find its ESM entry. */
const { createRequire } = require("module");
const requireFromDeps = createRequire(path.join(DEPS, "noop.js"));
const pkg = requireFromDeps("@sparticuz/chromium");
const { chromium: pw } = requireFromDeps("playwright-core");

const BIN = path.join(DEPS, "@sparticuz", "chromium", "bin");
const BASE = `http://127.0.0.1:${process.env.PORT}`;
const AXE = fs.readFileSync(path.join(DEPS, "axe-core", "axe.min.js"), "utf8");

const iso = (days) => new Date(Date.now() + days * 86400000).toISOString();
const EVENT = { _id: "e1", slug: "design-summit", title: "Design Systems Summit", category: "Design", eventType: "offline", venue: "Bengaluru", startDate: iso(3), endDate: iso(3), bannerUrl: "", price: 0, participantCount: 412, description: "A day of talks.", organizer: { _id: "o1", name: "Aynam" } };
const USER = {
  _id: "u1", firstName: "Ana", lastName: "Roy", username: "ana_roy", email: "ana@example.com", emailVerified: true, verified: true, role: "user", isSuperAdmin: false,
  profile: { avatar: "", bio: "", institution: "Aynam University", course: "B.Tech", year: "3", interests: ["design"] },
};

const THEME = process.env.THEME || "";
const ROUTES = ["/", "/explore", "/events", "/events/design-summit", "/search", "/dashboard", "/messages", "/notifications", "/communities", "/profile/u1", "/saved", "/user/registrations", "/user/profile", "/user/settings", "/organizations", "/join", "/login", "/signup"];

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
    if (p === "/auth/refresh") return json(route, { success: true, token: "t", accessToken: "t" });
    if (p === "/auth/me") return json(route, { success: true, user: USER });
    if (p.startsWith("/events/slug/")) return json(route, { success: true, event: EVENT });
    if (p === "/events") return json(route, { success: true, events: [EVENT], hasMore: false, nextCursor: null });
    if (p === "/search") return json(route, { success: true, events: [EVENT], people: [], organizations: [], communities: [], posts: [] });
    if (p.startsWith("/messages")) return json(route, { success: true, unreadCount: 2, archivedUnreadCount: 0, conversations: [] });
    if (p.startsWith("/notifications")) return json(route, { success: true, notifications: [], unreadCount: 0, hasMore: false });
    if (p.startsWith("/posts")) return json(route, { success: true, posts: [], hasMore: false, nextCursor: null });
    if (p.startsWith("/communities")) return json(route, { success: true, communities: [] });
    if (p.startsWith("/organizations")) return json(route, { success: true, organizations: [] });
    if (p.startsWith("/tickets")) return json(route, { success: true, tickets: [] });
    if (p.startsWith("/registration")) return json(route, { success: true, events: [], registrations: [] });
    if (p.startsWith("/users")) return json(route, { success: true, user: USER });
    return json(route, { success: true });
  });
}

(async () => {
  const executablePath = await pkg.default.executablePath();
  const libs = await pkg.inflate(path.join(BIN, "al2023.tar.br"));
  const browser = await pw.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"], env: { ...process.env, LD_LIBRARY_PATH: path.join(libs, "lib") } });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await mockApi(context);
  await context.addInitScript(([user, theme]) => {
    try {
      localStorage.setItem("user", JSON.stringify(user));
      localStorage.setItem("role", "user");
      if (theme) localStorage.setItem("theme", theme);
    } catch {}
  }, [USER, THEME]);

  const page = await context.newPage();
  const samples = new Map(); // rule id -> Set of sample lines
  const totals = new Map(); // rule id -> node count
  let seriousTotal = 0;

  for (const route of ROUTES) {
    await page.goto(BASE + route, { waitUntil: "load", timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1800);
    await page.evaluate(AXE);
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line no-undef
      return await axe.run(document, { resultTypes: ["violations"], runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] } });
    });
    const serious = result.violations.filter((v) => ["critical", "serious"].includes(v.impact));
    const nodes = serious.reduce((n, v) => n + v.nodes.length, 0);
    seriousTotal += nodes;
    if (THEME) {
      const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
      if (!isDark) console.log(`  (${route}: the dark class is NOT set)`);
    }
    console.log(`${serious.length === 0 ? "✔" : "✖"} ${route.padEnd(26)} ${serious.map((v) => `${v.id}×${v.nodes.length}`).join("  ") || "clean"}`);
    for (const v of serious) {
      totals.set(v.id, (totals.get(v.id) || 0) + v.nodes.length);
      if (!samples.has(v.id)) samples.set(v.id, new Map());
      const bucket = samples.get(v.id);
      for (const node of v.nodes) {
        const summary = (node.failureSummary || "").split("\n").filter(Boolean).slice(1).join(" ").trim();
        const key = `${(node.html || "").replace(/\s+/g, " ").slice(0, 130)} :: ${summary.slice(0, 200)}`;
        bucket.set(key, (bucket.get(key) || 0) + 1);
      }
    }
  }

  console.log(`\nserious/critical nodes across ${ROUTES.length} routes: ${seriousTotal}`);
  for (const [id, count] of [...totals].sort((a, b) => b[1] - a[1])) {
    console.log(`\n■ ${id} — ${count} node(s)`);
    const bucket = samples.get(id);
    const sorted = [...bucket].sort((a, b) => b[1] - a[1]).slice(0, Number(process.env.SAMPLES || 6));
    for (const [key, n] of sorted) console.log(`   ×${n} ${key}`);
  }

  await browser.close();
})().catch((error) => {
  console.error("FAILED:", String(error && error.stack).split("\n").slice(0, 8).join("\n"));
  process.exit(1);
});
