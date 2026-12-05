"use client";

/**
 * Recently viewed events — on this device only.
 *
 * The dashboard shows the last few events a person opened so they can get
 * back to one without remembering its name. It is deliberately local: it
 * needs no account, no server round trip and no new collection, and it is
 * gone when the browser's storage is. Only the fields a card needs are kept,
 * so the list cannot become a copy of the event catalogue.
 */
export interface RecentEvent {
  _id: string;
  slug: string;
  title: string;
  bannerUrl?: string;
  startDate?: string;
  venue?: string;
  viewedAt: number;
}

const KEY = "eh.recently-viewed";
const LIMIT = 8;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // private mode, or storage disabled
  }
}

export function readRecentlyViewed(): RecentEvent[] {
  const store = storage();
  if (!store) return [];
  try {
    const parsed = JSON.parse(store.getItem(KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e && typeof e._id === "string" && typeof e.slug === "string" && typeof e.title === "string");
  } catch {
    return [];
  }
}

/** Move an event to the front of the list, keeping the newest `LIMIT`. */
export function rememberRecentlyViewed(event: Omit<RecentEvent, "viewedAt">): void {
  const store = storage();
  if (!store || !event._id || !event.slug || !event.title) return;
  try {
    // Field by field, not a spread: whatever else the caller happens to be
    // holding (an online link, an organizer's id, a description) must not end
    // up in localStorage.
    const entry: RecentEvent = {
      _id: event._id,
      slug: event.slug,
      title: event.title,
      viewedAt: Date.now(),
    };
    if (event.bannerUrl) entry.bannerUrl = event.bannerUrl;
    if (event.startDate) entry.startDate = event.startDate;
    if (event.venue) entry.venue = event.venue;

    const next = [entry, ...readRecentlyViewed().filter((e) => e._id !== event._id)].slice(0, LIMIT);
    store.setItem(KEY, JSON.stringify(next));
  } catch {
    /* quota or private mode: the list just does not grow */
  }
}

export function clearRecentlyViewed(): void {
  try {
    storage()?.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}
