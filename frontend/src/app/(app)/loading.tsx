import { Skeleton } from "@/components/ui/skeleton";

/**
 * Route-level placeholder for every page inside the shell.
 *
 * It exists so a navigation never lands on a blank screen: the framework shows
 * this the moment a route starts loading, before the page's own data arrives.
 * It is deliberately generic — a heading, a row of controls, a grid of cards —
 * because it has to sit plausibly on a feed, a listing and a profile alike. A
 * page that needs a closer match renders its own skeletons once it mounts.
 *
 * It is a server component: nothing here depends on the browser.
 */
export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6" aria-busy="true">
      {/* Announced once, politely. The shapes below are decorative: a screen
          reader that read out "image, image, text" on every navigation would
          be noise. */}
      <span className="sr-only" role="status">
        Loading page
      </span>

      <div className="flex items-center gap-3" aria-hidden="true">
        <Skeleton className="h-10 w-10 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-56" />
        </div>
      </div>

      <div className="mt-6 flex gap-2" aria-hidden="true">
        <Skeleton className="h-8 w-20 rounded-full" />
        <Skeleton className="h-8 w-24 rounded-full" />
        <Skeleton className="h-8 w-16 rounded-full" />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="overflow-hidden rounded-[12px] border border-border bg-card">
            <Skeleton className="h-44 w-full rounded-none" />
            <div className="space-y-3 p-4">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
