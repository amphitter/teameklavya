/* Stage C in a real browser: the command bar, the dashboard, the offline
   banner and the phone layout, with an axe-core scan of the dashboard at both
   sizes. The API is mocked — this checks the interface, not the server.
   Run it through ./run.sh (which starts and stops `next start`). */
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
const SHOTS = process.env.SHOTS_DIR || path.join(os.tmpdir(), "eventhub-shots");
fs.mkdirSync(SHOTS, { recursive: true });

const iso = (days) => new Date(Date.now() + days * 86400000).toISOString();
const EVENTS = [
  { _id: "e1", slug: "design-summit", title: "Design Systems Summit", category: "Design", eventType: "offline", venue: "Bengaluru", startDate: iso(3), endDate: iso(3), bannerUrl: "", price: 0, participantCount: 412 },
  { _id: "e2", slug: "ai-hackathon", title: "48-Hour AI Hackathon", category: "Hackathon", eventType: "hybrid", venue: "Gurugram", startDate: iso(9), endDate: iso(10), bannerUrl: "", price: 499, participantCount: 318 },
  { _id: "e3", slug: "rust-workshop", title: "Rust for Backend Engineers", category: "Workshop", eventType: "online", venue: "", startDate: iso(14), endDate: iso(14), bannerUrl: "", price: 0, participantCount: 205 },
  { _id: "e4", slug: "campus-fest", title: "Aynam Campus Fest", category: "Fest", eventType: "offline", venue: "Delhi", startDate: iso(21), endDate: iso(22), bannerUrl: "", price: 199, participantCount: 96 },
  { _id: "e5", slug: "kubernetes-intro", title: "Intro to Kubernetes", category: "DevOps", eventType: "offline", venue: "Hyderabad", startDate: iso(25), endDate: iso(25), bannerUrl: "", price: 0, participantCount: 80 },
  { _id: "e6", slug: "standup-night", title: "Standup Comedy Night", category: "Entertainment", eventType: "offline", venue: "Mumbai", startDate: iso(28), endDate: iso(28), bannerUrl: "", price: 299, participantCount: 64 },
  { _id: "e7", slug: "design-critique-workshop", title: "Design Critique Workshop", category: "Design", eventType: "offline", venue: "Mumbai", startDate: iso(30), endDate: iso(30), bannerUrl: "", price: 0, participantCount: 40 },
  { _id: "e8", slug: "rust-async-workshop", title: "Rust Async Workshop", category: "Workshop", eventType: "online", venue: "", startDate: iso(35), endDate: iso(35), bannerUrl: "", price: 0, participantCount: 30 },
];

const USER = {
  _id: "u1",
  firstName: "Ana",
  lastName: "Roy",
  username: "ana_roy",
  email: "ana@example.com",
  emailVerified: true,
  verified: true,
  role: "user",
  isSuperAdmin: false,
  profile: { avatar: "", bio: "", institution: "Aynam University", course: "B.Tech", year: "3", interests: ["workshop", "design"] },
};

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

async function mockApi(context) {
  // A real cross-origin API: the app sends an Authorization header (so every
  // request is preflighted) and may send cookies. Answering with
  // "access-control-allow-origin: *" fails both, which looks exactly like a
  // server outage in the UI.
  const cors = (route) => {
    const origin = route.request().headers()["origin"] || "*";
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,authorization,x-requested-with,idempotency-key,x-cron-secret,x-device-id",
      "access-control-max-age": "600",
      vary: "Origin",
    };
  };
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", headers: cors(route), body: JSON.stringify(body) });

  // One handler, most specific path first. (Several route() registrations
  // would be matched last-registered-first, so a catch-all added last would
  // swallow everything.)
  await context.route("**/api/**", (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors(route), body: "" });
    const url = new URL(route.request().url());
    const p = url.pathname.replace(/^\/api/, "");

    if (p === "/auth/refresh") return json(route, { success: true, token: "test-token", accessToken: "test-token" });
    if (p === "/auth/me") return json(route, { success: true, user: USER });
    if (p === "/tickets/user-tickets") {
      return json(route, {
        success: true,
        tickets: [
          { _id: "t1", checkedIn: false, eventId: { _id: "e1", slug: "design-summit", title: "Design Systems Summit", startDate: iso(3), endDate: iso(3), venue: "Bengaluru" } },
          { _id: "t2", checkedIn: true, eventId: { _id: "e0", slug: "old-meetup", title: "Last Month's Meetup", startDate: iso(-40), endDate: iso(-40), venue: "Pune" } },
        ],
      });
    }
    if (p === "/registration/user/events") return json(route, { success: true, events: [{ _id: "r1" }, { _id: "r2" }] });
    if (p === "/registration/responses/counts/batch") {
      return json(route, { success: true, counts: Object.fromEntries(EVENTS.map((e) => [e._id, e.participantCount])) });
    }
    if (p.startsWith("/events/slug/")) return json(route, { success: true, event: EVENTS[0] });
    if (p === "/events") return json(route, { success: true, events: EVENTS, hasMore: false, nextCursor: null });
    if (p === "/search") {
      // Filter by the query, like the real endpoint: a mock that returns the
      // same rows for every query would let a broken search pass.
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const hit = (value) => String(value || "").toLowerCase().includes(q);
      return json(route, {
        success: true,
        events: EVENTS.filter((e) => hit(e.title) || hit(e.category) || hit(e.venue)).map((e) => ({ _id: e._id, title: e.title, slug: e.slug, venue: e.venue })),
        people: hit("Kai Shah") || hit("kai_shah") ? [{ _id: "p1", firstName: "Kai", lastName: "Shah", username: "kai_shah" }] : [],
        organizations: hit("Aynam") ? [{ _id: "o1", name: "Aynam", slug: "aynam", handle: "aynam" }] : [],
        communities: [],
        posts: [],
      });
    }
    if (p.startsWith("/messages")) return json(route, { success: true, unreadCount: 2, archivedUnreadCount: 0, conversations: [] });
    if (p.startsWith("/notifications")) return json(route, { success: true, notifications: [], unreadCount: 0, hasMore: false });
    if (p.startsWith("/posts")) return json(route, { success: true, posts: [], hasMore: false, nextCursor: null });
    if (p.startsWith("/communities")) return json(route, { success: true, communities: [] });
    if (p.startsWith("/organizations")) return json(route, { success: true, organizations: [] });
    return json(route, { success: true });
  });
}

async function axe(page, label) {
  // Not addScriptTag: an inline <script> is exactly what the app's enforced
  // policy refuses. Evaluating the source through the debugger is not a page
  // script and is not subject to the policy.
  await page.evaluate(AXE);
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    return await axe.run(document, { resultTypes: ["violations"], runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] } });
  });
  const serious = result.violations.filter((v) => ["critical", "serious"].includes(v.impact));
  console.log(`  axe ${label}: ${result.violations.length} rule(s) violated, ${serious.length} serious or critical`);
  for (const v of result.violations.slice(0, 8)) {
    console.log(`    · [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} node${v.nodes.length === 1 ? "" : "s"})`);
    for (const node of v.nodes.slice(0, 8)) {
      console.log(`        ${(node.html || "").slice(0, 150)}`);
      if (node.failureSummary) console.log(`          → ${node.failureSummary.split("\n").filter(Boolean).join(" | ").slice(0, 420)}`);
    }
  }
  return result.violations;
}

(async () => {
  const executablePath = await pkg.default.executablePath();
  const libs = await pkg.inflate(path.join(BIN, "al2023.tar.br"));
  const browser = await pw.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    env: { ...process.env, LD_LIBRARY_PATH: path.join(libs, "lib") },
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await mockApi(context);
  await context.addInitScript((user) => {
    try {
      localStorage.setItem("user", JSON.stringify(user));
      localStorage.setItem("role", "user");
    } catch {}
  }, USER);

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error.message).split("\n")[0]));

  console.log("\n── Command bar ──");
  await page.goto(BASE + "/", { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.keyboard.press("Control+k");
  await page.waitForSelector("#command-bar-input", { timeout: 5000 });
  ok(await page.isVisible("#command-bar-input"), "Ctrl+K opens the bar and focuses the input");
  ok((await page.getAttribute("#command-bar-input", "aria-activedescendant")) === "command-bar-option-0", "the first row is active and announced");
  await page.keyboard.press("ArrowDown");
  ok((await page.getAttribute("#command-bar-input", "aria-activedescendant")) === "command-bar-option-1", "↓ moves the highlight");
  await page.keyboard.press("ArrowUp");
  ok((await page.getAttribute("#command-bar-input", "aria-activedescendant")) === "command-bar-option-0", "↑ moves it back");
  await page.keyboard.press("End");
  const endId = await page.getAttribute("#command-bar-input", "aria-activedescendant");
  ok(endId !== "command-bar-option-0", "End jumps to the last row", endId || "");
  await page.keyboard.press("Home");
  await page.screenshot({ path: path.join(SHOTS, "command-bar-open.png") });

  await page.fill("#command-bar-input", "registrations");
  await page.waitForTimeout(400);
  const labels = await page.$$eval('#command-bar-list [role="option"]', (nodes) => nodes.map((n) => n.textContent.trim()));
  ok(labels.some((l) => /My registrations/i.test(l)), "typing filters the commands", labels.join(" | ").slice(0, 160));
  await page.keyboard.press("Enter");
  await page.waitForURL("**/user/registrations**", { timeout: 8000 }).catch(() => {});
  ok(/\/user\/registrations/.test(page.url()), "Enter runs the highlighted command", page.url());

  await page.goto(BASE + "/", { waitUntil: "load" });
  await page.waitForTimeout(800);
  await page.keyboard.press("Control+k");
  await page.waitForSelector("#command-bar-input");
  await page.fill("#command-bar-input", "hackathon");
  await page.waitForTimeout(900);
  const resultLabels = await page.$$eval('#command-bar-list [role="option"]', (nodes) => nodes.map((n) => n.textContent.trim()));
  ok(resultLabels.some((l) => /48-Hour AI Hackathon/.test(l)), "search results appear alongside commands", resultLabels.join(" | ").slice(0, 200));
  ok(resultLabels.some((l) => /See all results/.test(l)), "and there is a way to see everything");
  await page.screenshot({ path: path.join(SHOTS, "command-bar-search.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  ok(!(await page.isVisible("#command-bar-input")), "Esc closes it");

  console.log("\n── Dashboard ──");
  await page.goto(BASE + "/dashboard", { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(2000);
  const text = await page.textContent("main");
  ok(/Good (morning|afternoon|evening), Ana/.test(text), "greets the signed-in user by name");
  ok(/Design Systems Summit/.test(text), "shows the next upcoming ticket");
  ok(!/Last Month's Meetup/.test(text), "and leaves out the past one");
  ok(/Getting started/.test(text), "shows the onboarding checklist");
  ok(/Finish your profile/.test(text), "shows profile completion");
  ok(/Most registered right now/.test(text), "shows trending events");
  const order = await page.$$eval("section[aria-labelledby='trending'] a[href^='/events/']", (nodes) => nodes.map((n) => n.getAttribute("href")));
  ok(order.length === 6 && order[0] === "/events/design-summit" && order[1] === "/events/ai-hackathon", "trending is the six most registered, in order", order.join(", "));

  const forYou = await page.$$eval("section[aria-labelledby='for-you'] a[href^='/events/']", (nodes) => nodes.map((n) => n.getAttribute("href")));
  ok(
    forYou.length === 2 && forYou.includes("/events/design-critique-workshop") && forYou.includes("/events/rust-async-workshop"),
    "For you shows only events in the chosen interests",
    forYou.join(", ")
  );
  ok(forYou.every((href) => !order.includes(href)), "…and none that trending already lists");
  ok(/Because you picked (workshop, design|design, workshop)/.test(text), "…and says which interests it used");
  await page.screenshot({ path: path.join(SHOTS, "dashboard.png"), fullPage: true });

  // Visiting an event records it; coming back shows it.
  await page.goto(BASE + "/events/design-summit", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  await page.goto(BASE + "/dashboard", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  const afterVisit = await page.textContent("main");
  ok(/Recently viewed/.test(afterVisit), "an event just opened appears under Recently viewed");

  await page.goto(BASE + "/dashboard", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  const violations = await axe(page, "/dashboard");
  const critical = violations.filter((v) => ["critical", "serious"].includes(v.impact));
  ok(critical.length === 0, "no serious or critical accessibility violation on the dashboard", critical.map((v) => v.id).join(", "));

  console.log("\n── Offline banner ──");
  await context.setOffline(true);
  await page.waitForTimeout(600);
  ok(await page.isVisible('[role="status"]:has-text("offline")'), "going offline shows the banner");
  await context.setOffline(false);
  await page.waitForTimeout(600);
  ok(!(await page.isVisible('[role="status"]:has-text("offline")')), "and it goes away when the connection returns");

  console.log("\n── Phone ──");
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await mockApi(phone);
  await phone.addInitScript((user) => {
    try {
      localStorage.setItem("user", JSON.stringify(user));
      localStorage.setItem("role", "user");
    } catch {}
  }, USER);
  const phonePage = await phone.newPage();
  phonePage.on("pageerror", (error) => pageErrors.push(`phone: ${String(error.message).split("\n")[0]}`));

  await phonePage.goto(BASE + "/dashboard", { waitUntil: "load", timeout: 30000 });
  await phonePage.waitForTimeout(2000);
  ok(await phonePage.isVisible('button[aria-label="Open quick jump"]'), "the phone has a quick-jump button");
  ok(!(await phonePage.isVisible('button[aria-label^="Jump to…"]')), "and no desktop-only ⌘K trigger");
  const box = await phonePage.locator('button[aria-label="Open quick jump"]').boundingBox();
  ok(box && box.width >= 44 && box.height >= 44, "which is at least 44×44", box ? `${box.width}×${box.height}` : "not laid out");
  const noHorizontalScroll = await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  ok(noHorizontalScroll, "the dashboard does not scroll sideways on a phone");
  await phonePage.screenshot({ path: path.join(SHOTS, "dashboard-phone.png"), fullPage: true });

  await phonePage.tap('button[aria-label="Open quick jump"]');
  await phonePage.waitForSelector("#command-bar-input", { timeout: 5000 });
  ok(await phonePage.isVisible("#command-bar-input"), "tapping it opens the command bar");
  await phonePage.fill("#command-bar-input", "rust");
  await phonePage.waitForTimeout(900);
  const phoneResults = await phonePage.$$eval('#command-bar-list [role="option"]', (nodes) => nodes.map((n) => n.textContent.trim()));
  ok(phoneResults.some((l) => /Rust for Backend Engineers/.test(l)), "search works there too", phoneResults.join(" | ").slice(0, 160));
  await phonePage.screenshot({ path: path.join(SHOTS, "command-bar-phone.png") });
  await phonePage.keyboard.press("Escape");
  await phonePage.waitForTimeout(300);

  const phoneViolations = await axe(phonePage, "/dashboard (phone)");
  const phoneCritical = phoneViolations.filter((v) => ["critical", "serious"].includes(v.impact));
  ok(phoneCritical.length === 0, "no serious or critical accessibility violation on the phone", phoneCritical.map((v) => v.id).join(", "));

  // Inside an open conversation the composer owns the bottom edge.
  await phonePage.goto(BASE + "/messages/conv-1", { waitUntil: "load" });
  await phonePage.waitForTimeout(1500);
  ok(!(await phonePage.isVisible('button[aria-label="Open quick jump"]')), "the button is hidden inside an open conversation");

  ok(pageErrors.length === 0, "no uncaught page errors", pageErrors.slice(0, 3).join(" | "));

  await browser.close();
  console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FAILED:", String(error && error.stack).split("\n").slice(0, 10).join("\n"));
  process.exit(1);
});
