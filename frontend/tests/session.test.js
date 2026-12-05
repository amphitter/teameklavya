/**
 * The client session contract.
 *
 *   node tests/run-session-tests.js
 *
 * Why this exists: the access token moved out of localStorage into memory, with
 * an HttpOnly refresh cookie behind it. That makes the browser unable to read
 * its own credential, so every path that used to be a one-line
 * `localStorage.getItem("token")` now depends on behaviour that is easy to get
 * wrong and impossible to see in a type check:
 *
 *   - a cold load has no token, and must not be mistaken for a signed-out one
 *   - a 401 must refresh once and replay, and concurrent 401s must share one
 *     refresh so the rotating token is not spent twice
 *   - a login/reset 401 is an answer, not an expired session
 *   - only an explicit refusal from the server may sign the user out; being
 *     offline must not
 *   - two tabs refreshing at once must not log each other out
 *
 * The real `src/utils/session.ts`, `src/utils/api.js`, `src/utils/api-base.js`
 * and `src/lib/socket.ts` are loaded and driven against a scripted transport —
 * no DOM, no framework and no network.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");

const root = path.resolve(__dirname, "..");
const SRC = path.join(root, "src");
process.env.NEXT_PUBLIC_API_URL = "http://api.test";

/* ── a browser, minus the browser ────────────────────────────────────────── */
const store = new Map();
const storage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => void store.set(key, String(value)),
  removeItem: (key) => void store.delete(key),
  clear: () => store.clear(),
};
const listeners = new Map();
const win = {
  localStorage: storage,
  location: { origin: "https://preview.example" },
  addEventListener: (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  },
  removeEventListener: (type, fn) => void listeners.get(type)?.delete(fn),
  dispatchEvent: (event) => {
    for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
    return true;
  },
};
global.window = win;
global.localStorage = storage;
global.Event = class Event {
  constructor(type) {
    this.type = type;
  }
};

/* ── module loading: "@/…" alias + TypeScript through Next's own compiler ── */
const REACT_PATH = require.resolve("react", { paths: [root] });
const AXIOS_PATH = require.resolve("axios", { paths: [root] });
const PKG_PATHS = {
  react: REACT_PATH,
  axios: AXIOS_PATH,
  "socket.io-client": path.join(__dirname, "stubs", "socket.io-client.js"),
};
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request.startsWith("@/")) return originalResolve.call(this, path.join(SRC, request.slice(2)), parent, ...rest);
  if (PKG_PATHS[request]) return PKG_PATHS[request];
  return originalResolve.call(this, request, parent, ...rest);
};
const swc = require(path.join(root, "node_modules/next/dist/build/swc"));
for (const ext of [".ts", ".tsx", ".js", ".jsx"]) {
  require.extensions[ext] = (module, filename) => {
    if (!filename.startsWith(SRC)) return module._compile(fs.readFileSync(filename, "utf8"), filename);
    const out = swc.transformSync(fs.readFileSync(filename, "utf8"), {
      filename,
      jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } }, target: "es2020" },
      module: { type: "commonjs" },
    });
    module._compile(out.code, filename);
  };
}
const freshLoad = () => {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(path.join(SRC, "utils") + path.sep) || key === path.join(SRC, "lib", "socket.ts")) {
      delete require.cache[key];
    }
  }
  return {
    session: require("@/utils/session"),
    api: require("@/utils/api").api,
    socket: require("@/lib/socket"),
  };
};

/* ── scripted transport ──────────────────────────────────────────────────── */
const axios = require(AXIOS_PATH);
let calls = [];
let handler = async () => ({ status: 200, data: {} });
axios.defaults.adapter = async (config) => {
  const headers = config.headers || {};
  const get = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]);
  const entry = {
    url: String(config.url || "").replace(/^https?:\/\/[^/]+/, ""),
    method: (config.method || "get").toUpperCase(),
    auth: get("Authorization") || null,
    xrw: get("X-Requested-With") || null,
    withCredentials: config.withCredentials === true,
  };
  calls.push(entry);
  const res = await handler(entry);
  const response = { status: res.status, data: res.data ?? {}, headers: res.headers || {}, config };
  if (res.status >= 200 && res.status < 300) return response;
  const error = new Error("Request failed with status code " + res.status);
  error.config = config;
  error.response = response;
  error.isAxiosError = true;
  throw error;
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
  }
}
const urls = () => calls.map((c) => `${c.method} ${c.url}`).join(",");

(async () => {
  console.log("\n═══ Sign-in ═══\n");
  let { session, api } = freshLoad();

  await test("sign-in keeps the token in memory and removes the legacy stored one", () => {
    storage.setItem("token", "legacy-token-from-an-older-build");
    session.setSession("tok1", { _id: "u1", firstName: "Ada" }, "Participant");
    assert.strictEqual(session.getToken(), "tok1");
    assert.strictEqual(storage.getItem("token"), null, "no token may be left in localStorage");
    assert.strictEqual(JSON.parse(storage.getItem("user")).firstName, "Ada");
    assert.strictEqual(storage.getItem("role"), "participant");
    assert.ok(session.isSignedIn() && session.isSessionResolved());
  });

  await test("every request carries the token, the cookie and the CSRF header", async () => {
    calls = [];
    handler = async () => ({ status: 200, data: { ok: true } });
    await api.get("/auth/me");
    assert.strictEqual(calls[0].auth, "Bearer tok1");
    assert.strictEqual(calls[0].withCredentials, true);
    assert.strictEqual(calls[0].xrw, "XMLHttpRequest");
  });

  console.log("\n═══ 401 → refresh → replay ═══\n");

  await test("a 401 refreshes once through the cookie and replays the request", async () => {
    calls = [];
    handler = async (req) => {
      if (req.url === "/auth/refresh") return { status: 200, data: { token: "tok2", expiresIn: 900 } };
      if (req.auth === "Bearer tok2") return { status: 200, data: { user: { _id: "u1" } } };
      return { status: 401, data: { message: "Session expired" } };
    };
    const me = await api.get("/auth/me");
    assert.strictEqual(me.data.user._id, "u1");
    assert.strictEqual(urls(), "GET /auth/me,POST /auth/refresh,GET /auth/me");
    assert.ok(calls[1].withCredentials && calls[1].xrw === "XMLHttpRequest" && calls[1].auth === null, "the refresh is cookie-only");
    assert.strictEqual(session.getToken(), "tok2");
  });

  await test("two requests that fail together share one refresh", async () => {
    session.setSession("tok3", { _id: "u1" }, "participant");
    calls = [];
    handler = async (req) => {
      if (req.url === "/auth/refresh") return { status: 200, data: { token: "tok4" } };
      if (req.auth === "Bearer tok4") return { status: 200, data: { ok: req.url } };
      return { status: 401, data: {} };
    };
    const [a, b] = await Promise.all([api.get("/notifications"), api.get("/tickets/user-tickets")]);
    assert.strictEqual(a.data.ok, "/notifications");
    assert.strictEqual(b.data.ok, "/tickets/user-tickets");
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1, "the rotating token must not be spent twice");
  });

  await test("a refused refresh ends the session and the original call still rejects", async () => {
    calls = [];
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 401, data: { code: "SESSION_REVOKED" } } : { status: 401, data: {} });
    await assert.rejects(() => api.get("/auth/me"));
    assert.strictEqual(session.getToken(), null);
    assert.ok(!session.isSignedIn());
    assert.strictEqual(storage.getItem("user"), null);
    assert.strictEqual(storage.getItem("role"), null);
    assert.strictEqual(calls.filter((c) => c.url === "/auth/me").length, 1, "no retry loop");
  });

  await test("a 401 from a public auth route is an answer, not an expired session", async () => {
    calls = [];
    handler = async () => ({ status: 401, data: { message: "Invalid credentials" } });
    await assert.rejects(() => api.post("/auth/login", { email: "a@b.c", password: "x" }));
    await assert.rejects(() => api.post("/auth/password/reset", { token: "x" }));
    await assert.rejects(() => api.post("/auth/signup", { email: "a@b.c" }));
    assert.deepStrictEqual(calls.map((c) => c.url), ["/auth/login", "/auth/password/reset", "/auth/signup"]);
  });

  console.log("\n═══ Cold load ═══\n");

  storage.setItem("user", JSON.stringify({ _id: "u1", firstName: "Ada" }));
  storage.setItem("role", "participant");
  ({ session, api } = freshLoad());

  await test("a reload is provisionally signed in and not yet resolved", () => {
    assert.ok(session.isSignedIn(), "the stored profile must not flash the guest state");
    assert.ok(!session.isSessionResolved());
    assert.strictEqual(session.getToken(), null);
  });

  await test("the first request of a cold load goes out without a bearer token", async () => {
    calls = [];
    handler = async () => ({ status: 200, data: { ok: true } });
    await api.get("/auth/me");
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].auth, null);
  });

  await test("being offline does not sign the user out", async () => {
    calls = [];
    handler = async (req) => {
      if (req.url === "/auth/refresh") throw Object.assign(new Error("Network Error"), { isAxiosError: true });
      return { status: 200, data: {} };
    };
    assert.strictEqual(await session.ensureToken(), null);
    assert.ok(session.isSignedIn(), "the stored profile survives");
    assert.ok(session.isSessionResolved(), "pages that wait for the answer stop waiting");
    assert.strictEqual(storage.getItem("user") !== null, true);
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1);
  });

  await test("a 5xx during refresh does not sign the user out either", async () => {
    calls = [];
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 503, data: {} } : { status: 200, data: {} });
    assert.strictEqual(await session.refreshAccessToken(), null);
    assert.ok(session.isSignedIn());
    assert.strictEqual(storage.getItem("user") !== null, true);
  });

  await test("a visitor known to be signed out spends no further refresh", async () => {
    ({ session } = freshLoad());
    storage.clear();
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 401, data: { code: "NO_REFRESH_TOKEN" } } : { status: 200, data: {} });
    assert.strictEqual(await session.ensureToken(), null);
    calls = [];
    assert.strictEqual(await session.ensureToken(), null);
    assert.strictEqual(await session.ensureToken(), null);
    assert.strictEqual(calls.length, 0, "the answer is already known");
  });

  console.log("\n═══ Two tabs ═══\n");

  await test("the tab that loses the rotation race retries once and succeeds", async () => {
    ({ session } = freshLoad());
    calls = [];
    let refreshes = 0;
    handler = async (req) => {
      if (req.url !== "/auth/refresh") return { status: 200, data: {} };
      refreshes += 1;
      return refreshes === 1
        ? { status: 409, data: { code: "REFRESH_SUPERSEDED" } }
        : { status: 200, data: { token: "tok5" } };
    };
    assert.strictEqual(await session.ensureToken(), "tok5");
    assert.strictEqual(refreshes, 2);
    assert.strictEqual(session.getToken(), "tok5");
  });

  await test("a refresh the server refuses clears the profile", async () => {
    calls = [];
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 401, data: { code: "SESSION_REVOKED" } } : { status: 200, data: {} });
    assert.strictEqual(await session.refreshAccessToken(), null);
    assert.ok(!session.isSignedIn());
    assert.strictEqual(storage.getItem("user"), null);
    assert.strictEqual(storage.getItem("role"), null);
  });

  console.log("\n═══ Logout and change events ═══\n");

  await test("logout revokes on the server, then clears locally", async () => {
    ({ session } = freshLoad());
    storage.setItem("user", JSON.stringify({ _id: "u1" }));
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 200, data: { token: "tok6" } } : { status: 200, data: { success: true, revoked: true } });
    await session.ensureToken();
    calls = [];
    await session.endSession();
    assert.strictEqual(calls[0].url, "/auth/logout");
    assert.ok(calls[0].withCredentials && calls[0].xrw === "XMLHttpRequest");
    assert.strictEqual(session.getToken(), null);
    assert.ok(!session.isSignedIn());
    assert.strictEqual(storage.getItem("user"), null);
  });

  await test("logout still clears locally when the server cannot be reached", async () => {
    handler = async () => {
      throw Object.assign(new Error("Network Error"), { isAxiosError: true });
    };
    await session.endSession();
    assert.ok(!session.isSignedIn());
    assert.strictEqual(storage.getItem("user"), null);
  });

  await test("every transition announces itself so subscribers re-render", async () => {
    ({ session } = freshLoad());
    let announced = 0;
    const onChange = () => (announced += 1);
    win.addEventListener(session.SESSION_EVENT, onChange);
    session.setSession("tok7", { _id: "u1" }, "participant");
    session.clearSession();
    await session.endSession();
    win.removeEventListener(session.SESSION_EVENT, onChange);
    assert.strictEqual(announced, 3);
  });

  console.log("\n═══ Token lifetime ═══\n");

  await test("ensureToken keeps a comfortable token and renews one about to expire", async () => {
    ({ session } = freshLoad());
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 200, data: { token: "fresh", expiresIn: 900 } } : { status: 200, data: {} });
    session.setSession("good", { _id: "u1" }, "participant", 900);
    calls = [];
    assert.strictEqual(await session.ensureToken(), "good");
    assert.strictEqual(calls.length, 0, "a token with 15 minutes left is used as-is");

    session.setSession("stale", { _id: "u1" }, "participant", 30); // inside the 60s margin
    assert.strictEqual(await session.ensureToken(), "fresh");
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1);
    assert.strictEqual(await session.ensureToken(), "fresh");
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1, "the renewed token is reused");
  });

  await test("the expiry is read from the token itself when the server does not say", async () => {
    ({ session } = freshLoad());
    const jwt = (exp) => {
      const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      return `${part({ alg: "HS256" })}.${part({ exp })}.sig`;
    };
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 200, data: { token: "fresh" } } : { status: 200, data: {} });
    calls = [];
    session.setSession(jwt(Math.floor(Date.now() / 1000) + 900), { _id: "u1" }, "participant");
    const kept = await session.ensureToken();
    assert.ok(kept.startsWith("eyJ"), "a JWT with 15 minutes left is used as-is");
    assert.strictEqual(calls.length, 0);
    calls = [];
    session.setSession(jwt(Math.floor(Date.now() / 1000) + 10), { _id: "u1" }, "participant");
    await session.ensureToken();
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1, "a JWT 10s from expiry is renewed");
  });

  console.log("\n═══ Socket handshake ═══\n");

  const fakeSockets = [];
  const installFakeIo = () => {
    fakeSockets.length = 0;
    global.__eventhubSocketIo = (url, opts) => {
      const fake = {
        url,
        opts,
        listeners: {},
        connectCalls: 0,
        disconnected: false,
        on(type, fn) {
          (this.listeners[type] = this.listeners[type] || []).push(fn);
          return this;
        },
        removeAllListeners() {
          this.listeners = {};
          return this;
        },
        connect() {
          this.connectCalls += 1;
          return this;
        },
        disconnect() {
          this.disconnected = true;
          return this;
        },
        fire(type, ...args) {
          for (const fn of this.listeners[type] || []) fn(...args);
        },
      };
      fakeSockets.push(fake);
      return fake;
    };
  };
  const handshake = (fake) => new Promise((resolve) => fake.opts.auth((data) => resolve(data)));
  const authFailure = () => new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Invalid or expired token" }));

  await test("the handshake presents the in-memory token and renews it when stale", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 200, data: { token: "socket-fresh", expiresIn: 900 } } : { status: 200, data: {} });
    session.setSession("socket-good", { _id: "u1" }, "participant", 900);
    calls = [];
    const first = socket.getSocket();
    assert.strictEqual(socket.getSocket(), first, "one singleton");
    assert.strictEqual(typeof first.opts.auth, "function", "auth must be a function so it runs on every reconnect");
    assert.deepStrictEqual(await handshake(first), { token: "socket-good" });
    assert.strictEqual(calls.length, 0);

    session.setSession("socket-stale", { _id: "u1" }, "participant", 5);
    assert.deepStrictEqual(await handshake(first), { token: "socket-fresh" });
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1);
  });

  await test("a guest presents no token and costs no refresh call", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    storage.clear();
    handler = async () => ({ status: 200, data: {} });
    calls = [];
    const guest = socket.getSocket();
    assert.deepStrictEqual(await handshake(guest), { token: null });
    assert.strictEqual(calls.length, 0);
  });

  await test("a rejected handshake forces one rotation and reconnects", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    storage.clear();
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 200, data: { token: "rotated", expiresIn: 900 } } : { status: 200, data: {} });
    session.setSession("rejected-token", { _id: "u1" }, "participant", 900);
    const live = socket.getSocket();
    await handshake(live);
    calls = [];
    live.fire("connect_error", authFailure());
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(calls.filter((c) => c.url === "/auth/refresh").length, 1, "the token is rotated even though it looked valid");
    assert.strictEqual(live.connectCalls, 1, "and the socket reconnects with it");
    assert.strictEqual(live.disconnected, false);
    assert.deepStrictEqual(await handshake(live), { token: "rotated" });
  });

  await test("a transport error is left to the built-in reconnection", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    storage.clear();
    handler = async () => ({ status: 200, data: {} });
    session.setSession("fine", { _id: "u1" }, "participant", 900);
    const live = socket.getSocket();
    await handshake(live);
    calls = [];
    live.fire("connect_error", new Error("xhr poll error"));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(calls.length, 0, "an offline socket must not spend a refresh");
    assert.strictEqual(live.disconnected, false);
  });

  await test("a handshake the refresh cannot rescue discards the singleton", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    storage.clear();
    handler = async (req) => (req.url === "/auth/refresh" ? { status: 401, data: { code: "SESSION_REVOKED" } } : { status: 200, data: {} });
    session.setSession("doomed", { _id: "u1" }, "participant", 900);
    const doomed = socket.getSocket();
    const withDoomed = listeners.get("visibilitychange").size;
    await handshake(doomed);
    doomed.fire("connect_error", authFailure());
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(doomed.disconnected, true);
    assert.strictEqual(listeners.get("visibilitychange").size, withDoomed - 1, "the old socket's window listeners are gone");
    assert.strictEqual(socket.getSocket() !== doomed, true, "the next call starts a fresh socket");
    assert.strictEqual(fakeSockets.length, 2);
  });

  await test("logout drops the socket and its window listeners", async () => {
    installFakeIo();
    ({ session, socket } = freshLoad());
    const visibility = listeners.get("visibilitychange").size;
    const online = listeners.get("online").size;
    const live = socket.getSocket();
    assert.strictEqual(listeners.get("visibilitychange").size, visibility + 1, "a socket registers its recovery listeners");
    assert.strictEqual(listeners.get("online").size, online + 1);
    socket.resetSocket();
    assert.strictEqual(live.disconnected, true);
    assert.strictEqual(listeners.get("visibilitychange").size, visibility);
    assert.strictEqual(listeners.get("online").size, online);
  });

  console.log("\n═══ Where the API lives ═══\n");

  const loadBase = (value) => {
    if (value === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = value;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(SRC, "utils") + path.sep) || key.startsWith(path.join(SRC, "config") + path.sep)) delete require.cache[key];
    }
    return require("@/utils/api-base");
  };

  await test("an absolute NEXT_PUBLIC_API_URL is used as-is", () => {
    const base = loadBase("https://api.eventhub.aynam.in");
    assert.strictEqual(base.API_BASE, "https://api.eventhub.aynam.in/api");
    assert.strictEqual(base.API_ORIGIN, "https://api.eventhub.aynam.in");
    assert.strictEqual(base.SAME_ORIGIN, false);
  });

  await test("same-origin mode keeps requests and cookies on the page's own host", () => {
    const base = loadBase("same-origin");
    assert.strictEqual(base.SAME_ORIGIN, true);
    assert.strictEqual(base.API_BASE, "/api");
    assert.strictEqual(base.API_ROOT, "", "the socket URL must be relative too");
    assert.strictEqual(base.API_ORIGIN, "https://preview.example");
  });

  await test("an unset value falls back to the deployed backend", () => {
    const base = loadBase(undefined);
    assert.strictEqual(base.SAME_ORIGIN, false);
    assert.match(base.API_BASE, /^https?:\/\/.+\/api$/);
  });

  console.log(`\n  CLIENT SESSION: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("session test crashed:", err);
  process.exit(1);
});
