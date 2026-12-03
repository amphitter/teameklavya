/**
 * Last-good snapshots for screens that fan out into several requests at once.
 *
 * The admin screens load with plain `api.get` + local state, so every remount
 * (a tab switch, "back to dashboard") blanked the screen and re-ran every
 * request before anything could be shown. A snapshot lets such a screen paint
 * its previous payload immediately and refresh behind it — the same
 * stale-while-revalidate idea `lib/query.ts` applies to `useQuery`, for the
 * pages that have not been moved onto the query cache.
 *
 * Snapshots live in module scope, so they last as long as the browser tab and
 * are gone on reload. They are a paint shortcut, never a source of truth:
 *   • a snapshot older than `maxAgeMs` is ignored (default 5 minutes);
 *   • at most `MAX_ENTRIES` are kept, the oldest is dropped first;
 *   • nothing is read during server rendering, where the store is always empty.
 */

type Entry<T> = { at: number; data: T };

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 16;

const store = new Map<string, Entry<unknown>>();

/** The stored payload for `key`, or null when there is none or it is too old. */
export function readSnapshot<T>(key: string, maxAgeMs: number = DEFAULT_MAX_AGE_MS): T | null {
  if (typeof window === "undefined") return null;
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > maxAgeMs) {
    store.delete(key);
    return null;
  }
  return entry.data as T;
}

/** Store `data` as the latest payload for `key`. */
export function writeSnapshot<T>(key: string, data: T): void {
  // Delete first so Map iteration order stays oldest → newest for eviction.
  store.delete(key);
  store.set(key, { at: Date.now(), data });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}
