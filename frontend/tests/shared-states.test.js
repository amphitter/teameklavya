#!/usr/bin/env node
/**
 * Stage C's two pure modules: the toast entry point and the device-local
 * "recently viewed" list.
 *
 *   node tests/shared-states.test.js
 *
 * Both are transpiled standalone (toast's sonner import is swapped for a
 * recorder) so they can be tested without a DOM, a renderer or a framework.
 *
 * Why these assertions exist:
 *   · `errorMessage` is the one place that decides what a failure says. Its
 *     job is to never leak a raw axios string ("Request failed with status
 *     code 500") and never invent a sentence when the server wrote a better
 *     one — and to still say something useful when the server said nothing.
 *   · `toast.run` must always end in a toast AND always re-throw, so a caller
 *     can branch on failure without the rejection disappearing into the toast.
 *   · The recently-viewed list is localStorage: it must survive junk in the
 *     key, a full or disabled store, and a server render — and it must not
 *     become a copy of the event payload it was handed.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const work = path.join(__dirname, ".shared-states-build");

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

function transpile(source, target, replacements) {
  let code = fs.readFileSync(path.join(root, source), "utf8");
  for (const [from, to] of replacements) {
    if (!code.includes(from)) throw new Error(`${source}: expected to find ${JSON.stringify(from)}`);
    code = code.replace(from, to);
  }
  fs.writeFileSync(path.join(work, target), code);
}

transpile("src/lib/toast.ts", "toast.ts", [
  ['"use client";', ""],
  ['import { toast as sonner } from "sonner";', "const sonner: any = (globalThis as any).__sonner;"],
  ['export { Toaster, type ExternalToast } from "sonner";', "export const Toaster: any = null;\nexport type ExternalToast = any;"],
]);
transpile("src/lib/recently-viewed.ts", "recently-viewed.ts", [['"use client";', ""]]);

execFileSync(
  path.join(root, "node_modules/.bin/tsc"),
  [
    path.join(work, "toast.ts"),
    path.join(work, "recently-viewed.ts"),
    "--outDir",
    path.join(work, "out"),
    "--module",
    "commonjs",
    "--target",
    "es2020",
    "--skipLibCheck",
  ],
  { stdio: "inherit" }
);

/* A recorder in sonner's place. It has to be in place before the module is
   required: the module captures it at import time. */
const calls = [];
const record = (kind) => (message, options) => {
  calls.push({ kind, message, options });
  return calls.length;
};
globalThis.__sonner = { loading: record("loading"), success: record("success"), error: record("error") };

const { toast, errorMessage } = require(path.join(work, "out", "toast.js"));
const recent = require(path.join(work, "out", "recently-viewed.js"));

const KEY = "eh.recently-viewed";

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
const section = (title) => console.log(`\n── ${title} ──`);

function makeStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
    _data: data,
  };
}
const useStorage = (store) => {
  globalThis.window = { localStorage: store };
};
const event = (n, extra = {}) => ({ _id: `e${n}`, slug: `event-${n}`, title: `Event ${n}`, ...extra });

const main = async () => {
  section("errorMessage — the server's own words win");
  ok(
    errorMessage({ response: { status: 400, data: { message: "Title is required" } } }, "Couldn't save") === "Title is required",
    "a message in the response body is used"
  );
  ok(
    errorMessage({ response: { status: 400, data: { error: { message: "Nested" } } } }, "Couldn't save") === "Nested",
    "so is one nested under error.message"
  );
  ok(
    errorMessage({ response: { status: 409, data: { message: "  " } } }, "Couldn't save") === "Couldn't save",
    "but a blank message is not a message"
  );
  ok(
    errorMessage({ response: { status: 400, data: { message: { text: "object" } } } }, "Couldn't save") === "Couldn't save",
    "and neither is a non-string"
  );
  ok(
    errorMessage({ response: { status: 400 } }, "Couldn't save your profile") === "Couldn't save your profile",
    "a 400 with nothing else falls back to the caller's sentence, not a raw status"
  );

  section("errorMessage — a status becomes a sentence");
  ok(/expired/i.test(errorMessage({ response: { status: 401 } }, "x")), "401 → the session expired");
  ok(/permission/i.test(errorMessage({ response: { status: 403 } }, "x")), "403 → not allowed");
  ok(/no longer exists/i.test(errorMessage({ response: { status: 404 } }, "x")), "404 → gone");
  ok(/too many requests/i.test(errorMessage({ response: { status: 429 } }, "x")), "429 → slow down");
  ok(/server had a problem/i.test(errorMessage({ response: { status: 500 } }, "x")), "500 → the server's fault");
  ok(/server had a problem/i.test(errorMessage({ response: { status: 503 } }, "x")), "503 → the same");
  ok(/offline/i.test(errorMessage({ message: "Network Error" }, "x")), "a network error → you are offline");
  ok(/offline/i.test(errorMessage({ message: "Failed to fetch" }, "x")), "so is a failed fetch");
  ok(errorMessage(new Error("boom"), "Couldn't save") === "Couldn't save", "anything else → the fallback");
  ok(errorMessage(null, "Couldn't save") === "Couldn't save", "null → the fallback");
  ok(errorMessage(undefined, "Couldn't save") === "Couldn't save", "undefined → the fallback");

  section("toast.run — always a toast, always re-thrown");
  calls.length = 0;
  const value = await toast.run(Promise.resolve(7), { loading: "Saving…", success: "Saved", error: "Nope" });
  ok(value === 7, "a resolved promise resolves with its value");
  ok(calls.length === 2 && calls[0].kind === "loading" && calls[0].message === "Saving…", "loading is shown first");
  ok(calls[1].kind === "success" && calls[1].message === "Saved", "then success");
  ok(calls[1].options && calls[1].options.id === 1, "the same toast is updated, not stacked", JSON.stringify(calls[1].options));

  calls.length = 0;
  const saved = await toast.run(Promise.resolve({ id: 3 }), {
    loading: "Saving…",
    success: (v) => `Saved #${v.id}`,
    error: "Nope",
  });
  ok(saved.id === 3 && calls[1].message === "Saved #3", "a success function receives the value");

  calls.length = 0;
  const boom = new Error("boom");
  let thrown = null;
  try {
    await toast.run(Promise.reject(boom), { loading: "Saving…", success: "Saved", error: "Couldn't save" });
  } catch (error) {
    thrown = error;
  }
  ok(thrown === boom, "a rejected promise re-throws the original error");
  ok(calls.length === 2 && calls[0].kind === "loading" && calls[1].kind === "error", "and the toast ends on the error");
  ok(calls[1].message === "Couldn't save", "with the caller's sentence");
  ok(calls[1].options && calls[1].options.id === 1, "updating the loading toast", JSON.stringify(calls[1].options));

  calls.length = 0;
  try {
    await toast.run(Promise.reject(boom), {
      loading: "Saving…",
      success: "Saved",
      error: (e) => errorMessage(e, "Couldn't save"),
    });
  } catch {
    /* expected */
  }
  ok(calls[1].message === "Couldn't save", "an error function receives the error");

  section("recently viewed — a small, well-formed list");
  useStorage(makeStorage());
  ok(recent.readRecentlyViewed().length === 0, "empty to begin with");

  recent.rememberRecentlyViewed(event(1, { venue: "Pune", startDate: "2026-12-10T10:00:00.000Z", bannerUrl: "https://img/b.jpg" }));
  const one = recent.readRecentlyViewed();
  ok(one.length === 1 && one[0].slug === "event-1" && one[0].venue === "Pune", "an event is remembered with the card's fields");
  ok(typeof one[0].viewedAt === "number", "and stamped with the time");

  recent.rememberRecentlyViewed(event(2, { onlineEventLink: "https://meet.example/secret", organizerId: "org-1", description: "x".repeat(50) }));
  const two = recent.readRecentlyViewed();
  ok(two.length === 2 && two[0]._id === "e2", "a newer event goes to the front");
  ok(
    !("onlineEventLink" in two[0]) && !("organizerId" in two[0]) && !("description" in two[0]),
    "fields a card does not need are not stored",
    JSON.stringify(two[0])
  );

  recent.rememberRecentlyViewed(event(1));
  const again = recent.readRecentlyViewed();
  ok(again.length === 2 && again[0]._id === "e1", "re-opening an event moves it to the front, without a duplicate");

  for (let n = 3; n <= 12; n += 1) recent.rememberRecentlyViewed(event(n));
  const capped = recent.readRecentlyViewed();
  ok(capped.length === 8, "the list is capped at eight", String(capped.length));
  ok(capped[0]._id === "e12" && capped[7]._id === "e5", "keeping the newest eight", `${capped[0]._id} … ${capped[7]._id}`);

  const before = recent.readRecentlyViewed().length;
  recent.rememberRecentlyViewed({ _id: "x", title: "No slug" });
  recent.rememberRecentlyViewed({ slug: "no-id", title: "No id" });
  recent.rememberRecentlyViewed({ _id: "y", slug: "no-title" });
  ok(recent.readRecentlyViewed().length === before, "an event without an id, slug or title is ignored");

  section("recently viewed — junk and hostile storage");
  const store = makeStorage();
  useStorage(store);
  store.setItem(KEY, "not json");
  ok(recent.readRecentlyViewed().length === 0, "invalid JSON reads as empty");
  store.setItem(KEY, JSON.stringify({ events: [] }));
  ok(recent.readRecentlyViewed().length === 0, "a JSON object reads as empty");
  store.setItem(KEY, JSON.stringify([null, 5, "x", { _id: "a" }, { _id: "b", slug: "b", title: "B" }]));
  const filtered = recent.readRecentlyViewed();
  ok(filtered.length === 1 && filtered[0]._id === "b", "malformed entries are dropped, valid ones kept");

  recent.rememberRecentlyViewed(event(9));
  const recovered = recent.readRecentlyViewed();
  ok(recovered.length === 2 && recovered[0]._id === "e9" && recovered[1]._id === "b", "the list works again once the key is valid", JSON.stringify(recovered.map((e) => e._id)));
  recent.clearRecentlyViewed();
  ok(recent.readRecentlyViewed().length === 0 && !store._data.has(KEY), "clear removes the key");

  useStorage({ getItem: () => { throw new Error("denied"); }, setItem: () => {}, removeItem: () => { throw new Error("denied"); } });
  let storageThrew = false;
  try {
    recent.rememberRecentlyViewed(event(1));
    recent.readRecentlyViewed();
    recent.clearRecentlyViewed();
  } catch {
    storageThrew = true;
  }
  ok(!storageThrew && recent.readRecentlyViewed().length === 0, "a store that throws on every call is survived");

  globalThis.window = {
    get localStorage() {
      throw new Error("SecurityError");
    },
  };
  let accessThrew = false;
  try {
    recent.rememberRecentlyViewed(event(1));
    recent.readRecentlyViewed();
    recent.clearRecentlyViewed();
  } catch {
    accessThrew = true;
  }
  ok(!accessThrew && recent.readRecentlyViewed().length === 0, "so is a store that cannot even be reached (private mode)");

  const full = makeStorage();
  const originalSet = full.setItem;
  full.setItem = (key, value) => {
    if (key === KEY) throw new Error("QuotaExceededError");
    originalSet(key, value);
  };
  useStorage(full);
  recent.rememberRecentlyViewed(event(1));
  ok(recent.readRecentlyViewed().length === 0, "a full store does not throw — the list simply does not grow");

  delete globalThis.window;
  let serverThrew = false;
  try {
    recent.rememberRecentlyViewed(event(1));
  } catch {
    serverThrew = true;
  }
  ok(!serverThrew && recent.readRecentlyViewed().length === 0, "on the server (no window) it is a no-op");

  console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
